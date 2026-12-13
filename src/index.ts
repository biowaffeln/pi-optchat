import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { parseArgs, parseSkillBlock, type ExtensionAPI, type ExtensionContext, type ExtensionCommandContext } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { Memory, type Compressor } from './memory.ts';
import { atomicWrite } from './store.ts';
import { createCompressor, type ModelChoice } from './compactor.ts';
import { createProfile, instructions, isWindows, lastProfile, listProfiles, loadConfig, profilePath, rememberProfile, saveConfig, type ProfileConfig } from './profiles.ts';
import { allowSearch, CONTINUITY, IMPORT_GUIDANCE, LEDGER_DOC, MASTER, modelsHint, PEERS_DOC, SEARCH_DOC, TURN_REFRESHED, VIEW_DOC } from './prompts.ts';
import { cachePayload, record } from './cache.ts';
import { saveImages } from './images.ts';
import { asUser, boundedMessage, atWork, buildContext, logMessage, NOTE_TYPE, previousExchange, refreshedRun, refreshBudget, refreshFraction, refreshPoint, reportReceipt, REPORT_RECEIPT, REPORT_TYPE, RUN_BOUNDARY, textContent, typedText } from './transcript.ts';
import { registerNoteRenderer, registerReportRenderer, type NoteDetails, type ReportDetails } from './report-message.ts';
import { memoryTools, result, searchTool } from './tools.ts';
import { askPeer, livePeers, logNotes, notePeer, noteReceipt, notesText, peekNotes, peersText, publishTurn, publishView, turnLines, type Note } from './peers.ts';
import { Children, loadedBuiltins, MAIN_TASKS, modelsTool, refreshContextFiles } from './agents.ts';
import { AlreadyAnswered, answerChoice, answerList, answerMessage, answeredBy, findAnswer, Ledger, recoverAnswers, ledgerBlock, ledgerReport, ledgerTool, pendingLine, pendingQuestions, recordRun, seenRun, type Pending } from './ledger.ts';
import { machineId } from './machine.ts';
import { isActiveRun, type RunInfo } from './runs.ts';
import { exportBrowser } from './browser.ts';
import { Inbox } from './inbox.ts';
import { checkpoint } from './checkpoint.ts';
import { closeInfo, listBranches, liveStatus, mergeBranch, mergedLength, openBranchMemory, otherTranscript, recoverBranches, resetBranch, saveInfo, startBranch, trunkState, type BranchInfo, type MergeReason } from './branch.ts';
import { LockBusy, lockPath, takeLock } from './locks.ts';
import { memoryDirectory, pendingImport, prepareImport, runImport, discardImport } from './import/job.ts';
import { chooseImport, showProgress } from './import/ui.ts';
import { UsageLedger } from './usage.ts';
import { oneLine, showInspector, type InspectorPage } from './inspector.ts';
import { showAgentView } from './agent-view.ts';
import { inspectorShortcut, mountNavigation } from './navigation.ts';
import { mainTitle, TabTitle } from './title.ts';
import { showModelPicker, showSettings } from './settings-page.ts';
import { showMenu } from './menu.ts';
import { ALWAYS, canonical, folderEntry, folderItem, forgetFolder, setFolder, shortFolder } from './folders.ts';
import { planUndo, writeUndo } from './undo.ts';

const binding = 'optchat.profile';
const toggle = (prompt: string, line: string, on: boolean, after: string) => on === prompt.includes(line) ? prompt : on ? prompt.replace(after, after + line) : prompt.replace(line, '');
/** A report run while idle reuses the last built prompt, so Previous exchange and Memory search changes since then are applied here. */
const promptFor = (prompt: string, { previousExchange, memorySearch }: ProfileConfig) =>
  allowSearch(toggle(toggle(prompt, CONTINUITY, previousExchange, VIEW_DOC), SEARCH_DOC, memorySearch, previousExchange ? VIEW_DOC + CONTINUITY : VIEW_DOC), memorySearch);
/** This session's branch of the profile (src/branch.ts): its folder, its info, and the release of its live lock. `merged`: how much
 * of the branch's log the trunk has. `seen`: the view's batch merges already looked at for a rebase. `changed`: when the log last grew. */
interface Branch { dir: string; info: BranchInfo; release: () => Promise<void>; setStatus: (status: Record<string, unknown>) => void;
  merged: number; seen: number; length: number; changed: number }
interface Active { name: string; session: string; dir: string; config: ProfileConfig; memory: Memory; inbox: Inbox; children: Children; usage: UsageLedger;
  branch: Branch; compress: Compressor; ledger: Ledger }
/** How often an open session checks whether it has been idle long enough to merge. OPTCHAT_IDLE_MS (milliseconds) overrides
 * the Merge when idle setting, for tests. */
const idleMs = (config: ProfileConfig) => process.env.OPTCHAT_IDLE_MS ? Number(process.env.OPTCHAT_IDLE_MS) : config.idleMergeMinutes * 60_000;

/** OptChat's own version, read from the package.json beside src/ (in the checkout and the npm package alike); none if unreadable. */
export const version = ((): string | undefined => {
  try {
    const data: unknown = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    return data && typeof data === 'object' && 'version' in data && typeof data.version === 'string' ? data.version : undefined;
  } catch { return undefined; }
})();
const brand = version ? `OptChat v${version}` : 'OptChat';

export default function optchat(pi: ExtensionAPI) {
  let active: Active | undefined;
  let recovery: Promise<void> | undefined;
  let run: AgentMessage[] = [];
  let previous: AgentMessage[] = [];
  let logged = 0;
  /** After a mid-turn refresh (#146), the run is sent from here on, after its task; 0 sends it whole. */
  let keep = 0;
  let view: string | undefined;
  let prompt = '';
  let runStarted = false;
  /** The peers this run left a note: one each per turn, so a note can't turn into a chat. */
  let noted = new Set<string>();
  /** Notes from other sessions this run shows after its input (before_agent_start), until their message arrives. Each note
   * message in the run keeps its notes and the read mark past them, which moves only once memory has logged them. */
  let offered: { notes: Note[]; commit: () => void } | undefined;
  const noteMessages = new Map<AgentMessage, { notes: Note[]; commit: () => void }>();
  let fault: string | undefined;
  /** Reports not yet in memory. `count`: how many subagent reports the text joins. `batch`: held while the rest of that spawn runs, not sent yet.
   * `steered`: last sent into a running turn, where Esc or a dequeue can clear it from Pi's queue unseen. */
  let reports: { text: string; count?: number; batch?: string; steered?: boolean }[] = [];
  type Report = (typeof reports)[number];
  /** Reports that came in while /undo had memory closed: sent once it has opened again, so their turn starts on the new log. */
  const heldReports: Report[] = [];
  let idle = () => true;
  const receipts = new Map<AgentMessage, string>();
  /** /optchat answer messages sent but not yet taken by the agent, by text; recorded in the ledger when they arrive. */
  /** /optchat answer messages sent but not yet taken by the agent, by question id. `lost`: Pi dropped it, so a retry replaces it;
   * `waiting`: the command still waits for it (the settle sweep leaves those alone); `started`: a turn began with it. */
  const answers = new Map<string, { question: string; thread: string; answer: string; text: string; journal: string; lost: boolean; waiting: boolean; started: boolean; arrived: () => void }>();
  /** Texts of lost answers a retry replaced with a different one: if one arrives after all, the agent is told to ignore it. */
  const superseded = new Map<string, { question: string; journal: string }>();
  const answerFor = (text: string) => { for (const entry of answers.values()) if (entry.text === text) return entry; };
  const withText = <M extends { content: unknown }>(message: M, text: string): M => ({ ...message, content: [{ type: 'text', text }] });
  let checkpoints = Promise.resolve();
  let importing = false;
  let stopping = false;
  /** Set while /undo cuts the log, so an idle merge can't take the messages it is removing. */
  let undoing = false;
  let importController: AbortController | undefined;
  let importTask: Promise<void> | undefined;
  let unmountNavigation: (() => void) | undefined;
  let inspectorController: AbortController | undefined;
  const shortcut = inspectorShortcut();
  const title = new TabTitle();
  let working = false;
  let untitle: (() => void) | undefined;
  const showTitle = (ctx: ExtensionContext) => {
    const a = active;
    if (a) title.show(text => ctx.ui.setTitle(text), mainTitle(a.name, working, a.children.ids.length));
  };
  /** Journals written before batches held plain strings. */
  const isPendingReport = (s: unknown): s is string | { text: string; count?: number } =>
    typeof s === 'string' || record(s) && typeof s.text === 'string' && (s.count === undefined || typeof s.count === 'number');
  const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
  pi.registerFlag('optchat-profile', { description: 'OptChat profile (required for noninteractive sessions without a saved binding)', type: 'string' });
  // The main model follows the profile: each pick in Pi is saved to its config.json, and opening the profile picks it again.
  // `--model`/`--provider`/`--thinking` on Pi's command line win over the saved choice for as long as this Pi runs; `--models` only keeps a saved model inside its scope.
  const launch = parseArgs(process.argv.slice(2)), pinnedModel = launch.model !== undefined || launch.provider !== undefined;
  // `restored`: where the last restore left Pi. Pi fires thinking_level_select without awaiting it, so a handler may run after the restore; that state isn't a pick.
  let restoring = false, restored: ModelChoice | undefined;
  const sameChoice = (a: ModelChoice | undefined, b: ModelChoice) => a?.provider === b.provider && a.model === b.model && a.thinking === b.thinking;
  const mainChoice = ({ model }: ExtensionContext): ModelChoice | undefined => model && { provider: model.provider, model: model.id, thinking: pi.getThinkingLevel() };
  const rememberMain = (ctx: ExtensionContext) => {
    // Read Pi's state, not the event: a model switch reports its thinking level before the model, and a late handler sees where both ended up.
    const a = active, main = mainChoice(ctx);
    if (restoring || !a || !main || sameChoice(restored, main)) return;
    restored = undefined;
    if (sameChoice(a.config.main, main)) return;
    try { saveConfig(a.dir, { ...a.config, main }); a.config.main = main; }
    catch (error) { ctx.ui.notify(`Could not save the main model to ${a.name}: ${errorText(error)}`, 'error'); }
  };
  pi.on('model_select', (_event, ctx) => rememberMain(ctx));
  pi.on('thinking_level_select', (_event, ctx) => rememberMain(ctx));
  const restoreMain = async (ctx: ExtensionContext, { name, config: { main } }: Active) => {
    restored = undefined;
    if (!main || pinnedModel || launch.models && !ctx.scopedModels.some(({ model }) => model.provider === main.provider && model.id === main.model)) return;
    const model = ctx.modelRegistry.find(main.provider, main.model), thinking = launch.thinking ?? main.thinking;
    restoring = true;
    try {
      const current = ctx.model?.provider === main.provider && ctx.model.id === main.model;
      if (!model || !current && !await pi.setModel(model).catch(() => false)) {
        ctx.ui.notify(`${name}'s main model ${main.provider}/${main.model} is unavailable; keeping ${ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : 'Pi\'s default'}.`, 'warning');
        return;
      }
      pi.setThinkingLevel(thinking);
      restored = mainChoice(ctx);
    } finally { restoring = false; }
  };
  const required = () => { if (!active) throw new Error('Choose an OptChat profile first: /optchat profile'); return active; };
  const status = (ctx: ExtensionContext) => {
    const a = active;
    if (!a) { ctx.ui.setStatus('optchat', 'OptChat: choose profile'); return; }
    // A display only: a broken import journal is refused where it matters, never here.
    let note = '';
    try { note = importing ? ' · importing' : pendingImport(a.dir) ? ' · import paused: /optchat import' : ''; }
    catch { note = ' · import journal invalid'; }
    ctx.ui.setStatus('optchat', `OptChat: ${a.name} · branch ${a.branch.info.id} · ${a.memory.root.length} messages · ${a.memory.pending} pending · ${a.children.ids.length} agents${note}`);
  };
  // `steered` describes this process's Pi queue, so it is not journaled.
  const saveReports = () => { if (active) atomicWrite(join(active.branch.dir, 'pending-reports.json'), JSON.stringify(reports, (key, value: unknown) => key === 'steered' ? undefined : value)); };
  const flush = () => {
    if (!active) return;
    while (logged < run.length) {
      const message = run[logged];
      const receipt = receipts.get(message), notes = noteMessages.get(message);
      if (notes) { logNotes(active.memory, notes.notes); notes.commit(); noteMessages.delete(message); logged++; continue; }
      logMessage(active.memory, message, receipt); logged++;
      if (receipt && !receipt.startsWith(REPORT_RECEIPT)) active.inbox.acknowledge(receipt);
      receipts.delete(message);
      if (message.role === 'user') {
        const text = textContent(message.content), index = reports.findIndex(r => !r.batch && r.text === text);
        if (index >= 0) { reports.splice(index, 1); saveReports(); }
      }
    }
  };
  // Shown as a dark background box, not as the user's own message. Before this profile has run once there is no
  // built system prompt to reuse, so that rare case still goes through Pi's normal prompt path as a user message.
  const sendReport = (report: Report) => {
    if (undoing) { if (!heldReports.includes(report)) heldReports.push(report); return; }
    const { text, count } = report;
    report.steered = !idle();
    if (prompt) pi.sendMessage<ReportDetails>({ customType: REPORT_TYPE, content: text, display: true, details: { count } }, { triggerTurn: true, deliverAs: 'steer' });
    else pi.sendUserMessage(text, { deliverAs: 'steer', expandPromptTemplates: false });
  };
  const deliverReport = async (text: string, { once = false, count }: { once?: boolean; count?: number } = {}) => {
    if (once && (active?.memory.root.some(e => e.receipt === reportReceipt(text)) || reports.some(r => r.text === text))) return;
    const report = { text, count };
    reports.push(report); saveReports();
    if (!stopping) sendReport(report);
  };
  const holdReports = (batch: string, texts: string[]) => {
    reports = [...reports.filter(r => r.batch !== batch), ...texts.length ? [{ text: texts.join('\n\n'), count: texts.length, batch }] : []];
    saveReports();
  };
  /** Merges what the trunk doesn't have yet of this branch. One merge at a time; a failure only warns, and the next merge (or,
   * after a crash, the next Pi to open the profile) picks up the same messages. */
  let merging: Promise<unknown> = Promise.resolve();
  const merge = (a: Active, reason: MergeReason, warn: (text: string) => void) => {
    const next = merging.catch(() => {}).then(async () => {
      const { branch, memory } = a, length = memory.root.length;
      const result = await mergeBranch(a.dir, branch.dir, branch.info, memory.root, memory.tree.values(), reason, warn);
      branch.merged = Math.max(branch.merged, length);
      return result;
    });
    merging = next;
    return next;
  };
  /** Merges everything this branch said and marks it closed. */
  const closeBranch = async (a: Active) => {
    if (a.branch.info.closed) return;
    a.branch.info.closing = true; saveInfo(a.branch.dir, a.branch.info);
    await merge(a, 'close', () => {});
    closeInfo(a.branch.dir, a.branch.info);
  };
  const stop = async () => {
    inspectorController?.abort(); unmountNavigation?.(); unmountNavigation = undefined;
    stopping = true; importController?.abort(); await importTask?.catch(() => {});
    clearInterval(idleTimer); idleTimer = undefined;
    if (!active) return;
    const old = active;
    // Peers stop listing it and sending it notes from here on; the ones already sent go into its memory below.
    try { old.branch.setStatus({ cwd: old.branch.info.cwd, pid: process.pid, created: old.branch.info.created, closing: true }); } catch { /* a status is a courtesy */ }
    try {
      await recovery;
      // The runs close() stopped or cut off are recorded on their threads before Pi may exit.
      await old.children.close(); await old.ledger.settle(); flush();
      if (!pendingImport(old.dir)) {
        const inputs: string[] = [];
        old.inbox.recover(old.memory, text => inputs.push(text));
        // An /optchat answer still queued says it is recorded: make it so, if its question is still open.
        await recoverAnswers(old.ledger, inputs);
        // Reports this session never got to deliver go into its memory as they are, so the trunk has them: the next session
        // is another branch, with its own journal, and would never deliver them.
        const logged = new Set(old.memory.root.map(e => e.receipt));
        for (const r of reports) if (!logged.has(reportReceipt(r.text))) old.memory.append('work', r.text, undefined, reportReceipt(r.text));
        reports = []; saveReports();
        // So do notes from other sessions this one never logged.
        const { notes, commit } = peekNotes(old.branch.dir);
        logNotes(old.memory, notes);
        commit();
      }
      // No checkpoint here: a host may kill Pi a second after asking it to stop (#220). The next turn's checkpoint commits what this wrote.
      await old.memory.close(); await checkpoints;
      // The merge is a few file appends under the trunk lock. If Pi is killed before it ends, `closing` makes the next Pi on
      // this profile finish it as a close rather than as a crash.
      if (!pendingImport(old.dir)) await closeBranch(old);
    } finally {
      await old.memory.close(); await old.branch.release(); active = undefined;
      run = []; previous = []; logged = 0; keep = 0; view = undefined; runStarted = false; receipts.clear(); noteMessages.clear(); answers.clear(); superseded.clear(); offered = undefined; prompt = ''; idle = () => true;
      untitle?.(); untitle = undefined; title.clear(); working = false;
    }
  };
  const chooseProfile = async (ctx: ExtensionContext): Promise<string | undefined> => {
    // Outside the TUI (print, json, RPC hosts) never pick or create a profile: a dialog would hang the host, and a guess could write into the wrong memory.
    if (ctx.mode !== 'tui') return undefined;
    const names = listProfiles(), last = lastProfile();
    if (last) names.sort((a, b) => Number(b === last) - Number(a === last));
    const selected = await ctx.ui.select('OptChat profile', [...names, '+ Create profile']);
    if (selected !== '+ Create profile') return selected;
    const name = (await ctx.ui.input('New profile name', 'work or personal'))?.trim();
    if (!name) return undefined;
    createProfile(name); return name;
  };
  /** The profile a new, unbound session opens without a flag: OPTCHAT_PROFILE, then the folder map (~/.optchat/folders.json),
   * then the only profile there is, then the picker. Only the TUI goes past the map: headless sessions never guess or ask.
   * After the picker, the TUI asks whether to always use that profile in this folder, unless the folder says not to. */
  const startingProfile = async (ctx: ExtensionContext): Promise<string | undefined> => {
    const env = process.env.OPTCHAT_PROFILE?.trim();
    if (env) return env;
    const entry = folderEntry(ctx.cwd), profiles = listProfiles();
    if (entry && entry.choice !== false) {
      if (profiles.includes(entry.choice)) return entry.choice;
      ctx.ui.notify(`OptChat: ${shortFolder(entry.folder)} is set to open profile ${entry.choice}, which no longer exists.`, 'warning');
    }
    if (ctx.mode !== 'tui') return undefined;
    if (!entry && profiles.length === 1) return profiles[0];
    const name = await chooseProfile(ctx);
    if (!name || entry?.choice === false) return name;
    const here = canonical(ctx.cwd);
    const answer = await ctx.ui.select(`Always use ${name} in ${shortFolder(here)}?`, [ALWAYS.yes, ALWAYS.no, ALWAYS.never]);
    try {
      if (answer === ALWAYS.yes) setFolder(here, name);
      else if (answer === ALWAYS.never) setFolder(here, false);
    } catch (error) { ctx.ui.notify(`OptChat could not save this folder's profile: ${errorText(error)}`, 'warning'); }
    return name;
  };
  const mountNav = (ctx: ExtensionContext) => {
    unmountNavigation?.(); unmountNavigation = undefined;
    const a = active;
    if (a && ctx.mode === 'tui') unmountNavigation = mountNavigation(ctx, a.children, a.memory, shortcut, page => { void inspect(ctx, page); });
  };
  /** Every minute (or OPTCHAT_IDLE_MS / 2): once the log has stood still for the Merge when idle time, merge what's new. */
  let idleTimer: ReturnType<typeof setInterval> | undefined;
  const watchIdle = (ctx: ExtensionContext) => {
    clearInterval(idleTimer);
    const a = active;
    if (!a) return;
    idleTimer = setInterval(() => {
      const wait = idleMs(a.config), { branch, memory } = a;
      if (active !== a || !wait || stopping || importing || undoing) return;
      if (memory.root.length !== branch.length) { branch.length = memory.root.length; branch.changed = Date.now(); return; }
      if (runStarted || !idle() || memory.root.length <= branch.merged || Date.now() - branch.changed < wait) return;
      void merge(a, 'idle', warning => ctx.ui.notify(warning, 'warning'))
        .then(result => { if (result.added) ctx.ui.notify(`OptChat merged ${result.added} messages into ${a.name}'s shared memory (idle).`, 'info'); status(ctx); })
        .catch(error => ctx.ui.notify(`OptChat could not merge while idle: ${errorText(error)}`, 'warning'));
    }, Math.min(60_000, Math.max(50, (idleMs(a.config) || 60_000) / 2)));
    idleTimer.unref();
  };
  /** Once this branch's view has started a batch merge (its cached prefix is gone anyway) and another session has merged since
   * this one started, merge this one and start again from the trunk's end, so it sees what the others did. */
  const rebase = async (a: Active, ctx: ExtensionContext) => {
    const { branch } = a;
    if (a.memory.batches <= branch.seen) return;
    branch.seen = a.memory.batches;
    const warn = (warning: string) => ctx.ui.notify(warning, 'warning');
    const before = await trunkState(a.dir, warn);
    if (!before.foreign(branch.info.id, branch.info.base)) return;
    ctx.ui.setWorkingMessage('OptChat: catching up with the other sessions on this profile…');
    try {
      const old = a.memory;
      // A subagent can log a line while the merge waits for the lock; merge until nothing is left behind.
      for (let tries = 0; tries < 3 && branch.merged < old.root.length; tries++) await merge(a, 'rebase', warn);
      if (branch.merged < old.root.length) throw new Error('the log kept growing');
      await old.close();
      const trunk = await trunkState(a.dir, warn);
      resetBranch(branch.dir, branch.info, trunk.length, trunk.view);
      const memory = await openBranchMemory(a.dir, branch.dir, branch.info, a.compress, warning => ctx.ui.notify(warning, 'error'), undefined, a.config.jobs);
      a.memory = memory; a.children.memory = memory;
      Object.assign(branch, { merged: memory.root.length, seen: memory.batches, length: memory.root.length, changed: Date.now() });
      mountNav(ctx);
      ctx.ui.notify(`OptChat caught up with the other sessions on ${a.name}: this session now starts from message ${branch.info.base}.`, 'info');
    } catch (error) {
      // A memory left closed can't log the turn: stop it here rather than lose what it says.
      if (a.memory.closed) fault = `OptChat could not catch up with the other sessions: ${errorText(error)}. Restart Pi.`;
      ctx.ui.notify(`OptChat could not catch up with the other sessions: ${errorText(error)}`, 'warning');
    } finally { ctx.ui.setWorkingMessage(); }
  };
  const openProfile = async (name: string, ctx: ExtensionContext) => {
    const dir = profilePath(name);
    if (!existsSync(dir)) throw new Error(`Profile ${name} does not exist. Use /optchat profile to create it.`);
    // Pi's RPC mode binds extensions twice after new_session/switch_session/fork/clone (setRebindSession, then rebindSession()),
    // so session_start can arrive again for the session this profile already serves. Opening it again would start a second
    // branch and leave the first one live with nobody to close it. Only the same session is kept: another one is opened as usual.
    if (active?.name === name && active.session === ctx.sessionManager.getSessionId()) { await restoreMain(ctx, active); status(ctx); return; }
    const config = loadConfig(dir);
    const quiet = (warning: string) => ctx.ui.notify(warning, 'warning');
    // Sessions whose Pi crashed or was killed are merged first, so this one starts with what they said.
    const recovered = await recoverBranches(dir, quiet);
    if (recovered.length) ctx.ui.notify(`OptChat merged ${recovered.length} session${recovered.length === 1 ? '' : 's'} that ended without closing (${recovered.join(', ')}) into ${name}'s shared memory.`, 'info');
    const started = await startBranch(dir, ctx.cwd, quiet);
    let openingMemory: Memory | undefined;
    try {
      const sessionId = ctx.sessionManager.getSessionId();
      const usage = new UsageLedger(dir);
      usage.backfill(ctx.sessionManager.getEntries(), sessionId);
      const pending = join(started.dir, 'pending-reports.json');
      const saved: unknown = existsSync(pending) ? JSON.parse(readFileSync(pending, 'utf8')) : [];
      if (!Array.isArray(saved) || !saved.every(isPendingReport)) throw new Error('Invalid pending report journal.');
      const compress = createCompressor(ctx.modelRegistry, () => config.compactor, message => {
        usage.compression(message, 'compactor', sessionId);
        status(ctx);
      }, () => config.summaryAcceptBytes);
      const memory = await openBranchMemory(dir, started.dir, started.info, compress, warning => ctx.ui.notify(warning, 'error'), undefined, config.jobs);
      openingMemory = memory;
      const inbox = new Inbox(started.dir);
      const inputs: string[] = [];
      const recoveredInputs = pendingImport(dir) ? 0 : inbox.recover(memory, text => inputs.push(text));
      if (recoveredInputs) ctx.ui.notify(`Recovered ${recoveredInputs} unanswered inputs into ${name}'s memory. Ask to continue them when ready.`, 'info');
      const ledger = new Ledger(dir);
      await recoverAnswers(ledger, inputs, warning => ctx.ui.notify(warning, 'warning'));
      // Runs spawned on a ledger thread are recorded there as they start, pause and end; a failed write only warns.
      const onRun = (info: RunInfo) => recordRun(ledger, info, text => ctx.ui.notify(text, 'warning'));
      const children = new Children(memory, ctx.modelRegistry, () => config.subagent, () => `${instructions(dir)}\n\n${IMPORT_GUIDANCE}`,
        deliverReport, text => ctx.ui.notify(text, 'error'), started.dir, { parentSession: sessionId, usage, builtins: () => loadedBuiltins(pi), settings: () => config, roles: () => config.roles ?? {}, hold: holdReports, onRun });
      const loggedReports = new Set(memory.root.map(e => e.receipt));
      // Reports a crash held back with their unfinished siblings are delivered now, as they are.
      reports = saved.map(s => typeof s === 'string' ? { text: s } : { text: s.text, count: s.count })
        .filter(r => !loggedReports.has(reportReceipt(r.text)));
      atomicWrite(pending, JSON.stringify(reports));
      rememberProfile(name);
      const branch: Branch = { ...started, merged: memory.root.length, seen: memory.batches, length: memory.root.length, changed: Date.now() };
      active = { name, session: sessionId, dir, config, memory, inbox, children, usage, branch, compress, ledger }; fault = undefined; idle = () => ctx.isIdle();
      share(ctx);
      try { publishView(started.dir, memory.render()); } catch { /* published again after each turn */ }
      await restoreMain(ctx, active);
      mountNav(ctx);
      watchIdle(ctx);
      untitle = children.subscribe(() => showTitle(ctx)); showTitle(ctx);
      status(ctx);
      const others = (await Promise.all(listBranches(dir).filter(b => !b.closed && b.id !== started.info.id).map(b => liveStatus(dir, b.id)))).filter(Boolean).length;
      ctx.ui.notify(`${brand} · ${name} · branch ${started.info.id} · ${memory.root.length} messages${others ? ` · ${others} other session${others === 1 ? '' : 's'} open` : ''}\nCompactor: ${config.compactor.provider}/${config.compactor.model} (${config.compactor.thinking})`, 'info');
      const queuedReports = [...reports];
      // Only an interactive Pi picks cut-off subagents up: a one-shot headless run would stop them again as it exits.
      if (!pendingImport(dir) && ctx.mode === 'tui') recovery = children.resumeCutOff().catch(error => ctx.ui.notify(`Resuming subagents: ${errorText(error)}`, 'error'));
      setImmediate(() => { if (active?.memory === memory && !pendingImport(dir)) for (const r of queuedReports) sendReport(r); });
    } catch (error) {
      untitle?.(); untitle = undefined; title.clear();
      clearInterval(idleTimer); idleTimer = undefined;
      if (active && active.memory === openingMemory) {
        unmountNavigation?.(); unmountNavigation = undefined;
        await active.children.close(); active = undefined;
      }
      await openingMemory?.close();
      // A branch that never opened is closed as it is, if it holds nothing: no messages of its own, no journal it took over.
      // Otherwise it stays open, so the next start recovers it (or keeps failing on it, rather than drop what is in it).
      const journaled = ['pending-inputs.json', 'pending-reports.json'].some(file => {
        try { return readFileSync(join(started.dir, file), 'utf8').trim() !== '[]'; } catch (e) { return existsSync(join(started.dir, file)); }
      });
      const own = existsSync(join(started.dir, 'main')) && readdirSync(join(started.dir, 'main')).some(file => statSync(join(started.dir, 'main', file)).size > 0);
      if (!journaled && !own) try { closeInfo(started.dir, started.info); } catch { /* the next start recovers it */ }
      await started.release(); throw error;
    }
  };

  pi.on('session_start', async (_event, ctx) => {
    // A host can bind another session without a session_shutdown for the one still open here. Close that one first, as
    // session_shutdown would (merge and close its branch, release its lock), so its branch isn't left live with nobody to close it.
    // The same session starting again is Pi's RPC double bind, which openProfile keeps as it is.
    if (active && active.session !== ctx.sessionManager.getSessionId())
      await stop().catch(error => ctx.ui.notify(`OptChat could not close the previous session: ${errorText(error)}`, 'warning'));
    stopping = false;
    const entries = ctx.sessionManager.getEntries();
    const saved = entries.findLast(e => e.type === 'custom' && e.customType === binding);
    const boundName = saved?.type === 'custom' && record(saved.data) && typeof saved.data.name === 'string' ? saved.data.name : undefined;
    const flag = pi.getFlag('optchat-profile');
    try {
      if (boundName && typeof flag === 'string' && flag !== boundName) throw new Error(`Session belongs to ${boundName}; cannot resume it as ${flag}.`);
      const name = boundName ?? (typeof flag === 'string' ? flag : await startingProfile(ctx));
      if (!name) { status(ctx); return; }
      // A profile another Pi holds fails here (the older OptChat's lock) like any other profile that cannot open.
      await openProfile(name, ctx);
      if (name !== boundName) pi.appendEntry(binding, { name });
    } catch (error) {
      if (active) await stop().catch(() => {});
      fault = errorText(error);
      // Pi reports a throwing handler on stderr (print) or as an extension_error event (RPC); notify there is a no-op or easy to miss.
      if (ctx.mode !== 'tui') throw error;
      ctx.ui.notify(fault, 'error');
    }
    // Pi sets its own title once every session_start handler has finished, so put ours back afterwards.
    for (const ms of [0, 250, 1000]) setTimeout(() => title.reapply(), ms).unref();
  });
  pi.on('session_info_changed', () => title.reapply()); // Pi retitles the tab on session renames, just before this.
  pi.on('session_shutdown', stop);
  // Pi shows nothing when a switch is cancelled, so say why and what lets it through.
  const blockSwitch = (command: string, ctx: ExtensionContext) => {
    const children = active?.children, runs = children?.active ? children.ids.flatMap(id => children.live(id)?.info ?? []) : [];
    const label = (run: RunInfo) => !isActiveRun(run) ? 'finishing'
      : run.state === 'paused' ? 'interrupted, waiting for you' : run.state === 'stopping' ? 'stopping' : 'working';
    const it = runs.length === 1 ? 'it' : 'them';
    const how = runs.some(run => run.state === 'paused') ? `Open ${it} in /optchat agents and message ${it} to resume, or press Ctrl+X twice to stop.`
      : `Wait for ${it} to finish, or open ${it} in /optchat agents and press Ctrl+X twice.`;
    const why = importing ? 'while an import is open. Close the import dialog or pause the import (Escape), then try again.'
      : !children?.active ? undefined
      : !runs.length ? 'while agents are starting or finishing. Try again in a moment.'
      : `while ${runs.length === 1 ? '1 agent is' : `${runs.length} agents are`} active: ${runs.map(run => `${run.id} (${label(run)})`).join(', ')}. ${how}`;
    if (!why) return undefined;
    ctx.ui.notify(`${command} is blocked ${why}`, 'warning');
    return { cancel: true };
  };
  pi.on('session_before_switch', (event, ctx) => blockSwitch(event.reason === 'new' ? '/new' : '/resume', ctx));
  pi.on('session_before_fork', (event, ctx) => blockSwitch(event.position === 'at' ? '/clone' : '/fork', ctx));
  pi.on('input', async (event, ctx) => {
    if (!active) {
      // Without a profile or flag, a headless run is plain Pi. A requested profile that failed to open refuses instead of running without memory.
      if (ctx.mode !== 'tui' && !fault) return { action: 'continue' };
      ctx.ui.notify(fault ?? 'Select a profile with /optchat profile before chatting.', 'error'); return { action: 'handled' };
    }
    if (undoing) { ctx.ui.notify('Wait a moment: /undo is still taking back your last message.', 'info'); return { action: 'handled' }; }
    if (importing || pendingImport(active.dir)) { ctx.ui.notify('This profile has an import in progress. Use /optchat import to resume or discard it, or switch profiles.', 'info'); return { action: 'handled' }; }
    if (event.source !== 'extension') {
      try { active.inbox.record(event.text, event.streamingBehavior !== undefined); }
      catch (error) { ctx.ui.notify(`Could not save input: ${errorText(error)}`, 'error'); return { action: 'handled' }; }
    }
    return { action: 'continue' };
  });
  /** What this session's lock tells peers: where it runs, whether it works, and its latest lines. */
  const share = (ctx: ExtensionContext, { turn, closing }: { turn?: string[]; closing?: boolean } = {}) => {
    const a = active;
    if (!a) return;
    try {
      const lines = [...a.memory.lastLines(4), ...(turn ?? turnLines(a.branch.dir)).map(line => `(this turn) ${line}`)].slice(-4);
      a.branch.setStatus({ cwd: ctx.cwd, pid: process.pid, created: a.branch.info.created, working, lines, ...closing ? { closing } : {} });
    }
    catch { /* a status is a courtesy */ }
  };
  const startRun = (ctx: ExtensionContext) => {
    flush(); run = []; logged = 0; keep = 0; view = undefined; runStarted = true; noted = new Set(); offered = undefined;
    const config = active?.config;
    previous = config?.previousExchange ? previousExchange(ctx.sessionManager.getBranch(), config.previousExchangeKB * 1000) : [];
    pi.appendEntry(RUN_BOUNDARY, { state: 'start' });
  };
  // A report sent while Pi is idle starts its run without before_agent_start; it reuses the last built prompt.
  pi.on('agent_start', (_event, ctx) => {
    working = true; showTitle(ctx); share(ctx);
    if (active && !runStarted) startRun(ctx);
  });
  pi.on('before_agent_start', (event, ctx) => {
    if (!active) return; // Plain Pi run: leave Pi's own prompt untouched.
    startRun(ctx);
    const a = required();
    // Pi's own prompt sections (AGENTS.md files, skills, cwd) stay; the profile's instructions go last.
    syncSearch(a.config);
    event.systemPromptOptions.customPrompt = allowSearch(`${MASTER}\n\n${modelsHint(a.config.subagent, a.config.roles ?? {})}\n\n${PEERS_DOC}\n\n${LEDGER_DOC}\n\n${VIEW_DOC}${a.config.previousExchange ? CONTINUITY : ''}${a.config.memorySearch ? SEARCH_DOC : ''}`, a.config.memorySearch);
    event.systemPromptOptions.sections.instructions = `${instructions(a.dir)}\n\n${IMPORT_GUIDANCE}`;
    refreshContextFiles(event.systemPromptOptions);
    prompt = event.systemPrompt;
    return deliverNotes(a, event as { messageType?: string; prompt?: string }, ctx);
  });
  /** Notes other sessions left come with the next prompt the user sends, as a message of their own right after it: shown in
   * their own box, never as part of what the user typed, and they never start a turn. Pi adds the message after the prompt,
   * so the cached prefix is the same as without it. Not on a run a report started (that is no input of the user's) nor on
   * a prompt that is still a `/` command; a message queued while a run works never gets here, so Esc can't take a note back
   * with it. The read mark moves once memory has the notes (flush), so a crash before that shows them again rather than never. */
  const deliverNotes = (a: Active, trigger: { messageType?: string; prompt?: string }, ctx: ExtensionContext) => {
    if (trigger.messageType !== undefined && trigger.messageType !== 'user') return;
    if ((trigger.prompt ?? '').trimStart().startsWith('/')) return;
    try {
      const { notes, commit } = peekNotes(a.branch.dir, warning => ctx.ui.notify(warning, 'warning'));
      const known = new Set(a.memory.root.map(e => e.receipt)), fresh = notes.filter(n => !known.has(noteReceipt(n)));
      if (!fresh.length) { if (notes.length) commit(); return; }
      offered = { notes: fresh, commit };
      return { message: { customType: NOTE_TYPE, content: notesText(fresh), display: true, details: { notes: fresh } satisfies NoteDetails } };
    } catch (error) { ctx.ui.notify(`OptChat could not read notes from other sessions: ${errorText(error)}`, 'warning'); }
  };
  const DUPLICATE_REPORT = '(duplicate report, already delivered)';
  // An /optchat answer is recorded when the agent takes it, so the ledger never says resolved for an answer it never saw.
  // Registered before the handler that logs messages, so what it rewrites is what memory keeps. A rewritten message no longer
  // matches its journal entry, so that entry is let go here, and the logging handler journals the new text.
  pi.on('before_agent_start', event => { const entry = answerFor(event.prompt); if (entry) entry.started = true; });
  pi.on('message_end', async (event, ctx) => {
    const a = active, message = event.message;
    if (!a || message.role !== 'user') return;
    const text = textContent(message.content), letGo = (journal: string) => { try { a.inbox.acknowledge(journal); } catch { /* recovered as input at worst */ } };
    const old = superseded.get(text);
    if (old) {
      superseded.delete(text); letGo(old.journal);
      return { message: withText(message, `${text}\n(Superseded: a later /optchat answer to ${old.question} replaces this one. Ignore it.)`) };
    }
    const entry = answerFor(text);
    if (!entry) return;
    answers.delete(entry.question);
    try {
      await a.ledger.apply({ type: 'resolve', question: entry.question, answer: entry.answer }, 'user');
      ctx.ui.notify(`Recorded your answer to ${entry.question} on ${entry.thread}${entry.lost ? ': it reached the agent after all' : '; the agent has it'}.`, 'info');
    } catch (error) {
      if (!(error instanceof AlreadyAnswered)) { ctx.ui.notify(`The agent has your answer to ${entry.question}, but the ledger could not record it: ${errorText(error)}`, 'warning'); return; }
      // Someone answered first (another session, the board, the agent): the ledger keeps that answer, and both sides hear so.
      const q = error.question;
      ctx.ui.notify(`The agent got your answer to ${q.id}, but ${q.id} had already been answered by ${answeredBy(q, 'user')} (${q.answer}), and the ledger keeps that one. Tell the agent in chat if yours should count.`, 'warning');
      letGo(entry.journal);
      return { message: withText(message, text.replace(/\n\(Recorded in the ledger[^\n]*\)$/, `\n(Not recorded: ${q.id} had already been answered by ${answeredBy(q, 'agent')}: ${q.answer}. That answer stands in the ledger; ask the user which one counts.)`)) };
    } finally { entry.arrived(); }
  });
  pi.on('message_end', async (event, ctx) => {
    if (!active || !runStarted) return;
    const bounded = boundedMessage(event.message);
    const message = asUser(bounded);
    // Before the message is logged, so the image its text names is already there for zoom; zoom's own images are kept already.
    if (message.role === 'user' || message.role === 'toolResult' && message.toolName !== 'zoom') {
      try { await saveImages(active.memory.store, message.content); }
      catch (error) { ctx.ui.notify(`OptChat could not keep an image: ${errorText(error)}`, 'warning'); }
    }
    if (!active) return;
    if (bounded.role === 'custom' && bounded.customType === NOTE_TYPE) {
      // Logged as notes, not as the user's words; the details are the notes as they were offered, should `offered` be gone.
      const details = bounded.details as NoteDetails | undefined;
      noteMessages.set(message, offered ?? { notes: details?.notes ?? [], commit: () => {} });
      offered = undefined;
    } else if (message.role === 'user') {
      try {
        const text = textContent(message.content);
        // A report is shown as our custom message, or sent as plain text before the first run has a prompt to reuse.
        if (bounded.role === 'custom' && bounded.customType === REPORT_TYPE || reports.some(r => !r.batch && r.text === text)) {
          // A report sent again after a lost steer can still arrive twice (Pi kept the old steer after an abort): drop the extra copy.
          // Copies are counted, so a later report that happens to repeat an earlier text still arrives.
          const receipt = reportReceipt(text), copies = run.slice(logged).filter(m => receipts.get(m) === receipt).length;
          if (reports.filter(r => !r.batch && r.text === text).length <= copies && (copies > 0 || active.memory.root.some(e => e.receipt === receipt)))
            return { message: bounded.role === 'custom' ? { ...bounded, content: DUPLICATE_REPORT, display: false } : { ...message, content: DUPLICATE_REPORT } };
          receipts.set(message, receipt);
        } else {
          // The inbox journaled the typed input: match without image references or Pi's image notes.
          const typed = typedText(message.content), skill = parseSkillBlock(typed.bare);
          let receipt = active.inbox.claim(typed.text) ?? active.inbox.claim(typed.bare)
            ?? (skill ? active.inbox.claimSkill(skill.name, skill.userMessage) : undefined);
          if (!receipt) { active.inbox.record(text); receipt = active.inbox.claim(text); }
          if (receipt) receipts.set(message, receipt);
        }
      } catch (error) { ctx.abort(); fault = errorText(error); ctx.ui.notify(fault, 'error'); }
    }
    run.push(message);
    try { share(ctx, { turn: publishTurn(active.branch.dir, run).slice(-4) }); } catch { /* peers see less of this turn */ }
    if (view !== undefined) {
      try { flush(); } catch (error) { ctx.abort(); fault = errorText(error); ctx.ui.notify(fault, 'error'); }
    }
    if (bounded !== event.message) return { message: bounded };
  });
  pi.on('context_with_system', async (event, ctx) => {
    try {
      if (!active) return; // Plain Pi run: pass context through unmodified.
      const a = required();
      if (importing || pendingImport(a.dir)) throw new Error('Profile is unavailable while importing.');
      if (fault) throw new Error(fault);
      if (view === undefined) {
        // A misconfigured summarizer retries forever, so say why instead of spinning silently.
        let shown: string | undefined;
        const show = () => {
          const error = a.memory.lastError;
          const text = `Waiting for OptChat summaries…${error ? ` failing: ${oneLine(error)}${error.includes('/optchat') ? '' : ' (see /optchat model)'}` : ''}`;
          if (text !== shown) ctx.ui.setWorkingMessage(shown = text);
        };
        await rebase(a, ctx);
        if (fault) throw new Error(fault);
        show();
        const unsubscribe = a.memory.onChange(show);
        try { await a.memory.settle(ctx.signal); } finally { unsubscribe(); ctx.ui.setWorkingMessage(); }
        view = a.memory.render(); // Capture old history before logging the new input.
        flush();
      }
      // Extensions that run after ours (Pi's built-in MCP adds <mcp_servers>) still change the prompt; send what Pi has now.
      // A prompt without our preamble (a report run started while Pi was idle) keeps the last one we built.
      const current = ctx.getSystemPrompt();
      if (current.startsWith(MASTER.slice(0, 40))) prompt = current;
      // A turn past its budget moves its steps into the view, keeping the task and the last tool call whole (#146).
      const refresh = refreshPoint(run, keep, refreshBudget(ctx.model?.contextWindow, refreshFraction(a.config.refreshAt)));
      if (refresh) {
        const { cut, size } = refresh, began = Date.now();
        ctx.ui.setWorkingMessage(`OptChat: moving this turn's ${Math.round(size / 4000)}k tokens into memory…`);
        try { flush(); await a.memory.settle(ctx.signal); } finally { ctx.ui.setWorkingMessage(); }
        view = a.memory.render(); keep = cut;
        ctx.ui.notify(`OptChat moved ${Math.round(size / 4000)}k tokens of this turn into memory (${((Date.now() - began) / 1000).toFixed(1)}s).`, 'info');
      }
      // Built on every call, unlike the view, so it is never out of date; it goes last, after everything cached.
      return { messages: buildContext(event.messages, refreshedRun(run, keep, TURN_REFRESHED), view, promptFor(prompt, a.config), previous, statusLine(a)) };
    } catch (error) {
      // Pi catches extension errors. Explicitly abort so it cannot fall back to old context.
      ctx.abort();
      try { flush(); } catch (persistenceError) { fault = errorText(persistenceError); }
      ctx.ui.notify(errorText(error), 'error');
      return { messages: [{ role: 'system', content: 'OptChat context unavailable. Stop.', timestamp: 0 }] };
    }
  });
  /** The uncached status message that ends a request with new input: the agents at work, then the ledger's open threads. */
  const statusLine = (a: Active) => {
    let ledger: string | undefined;
    try { ledger = ledgerBlock(a.ledger.state()); } catch { /* the ledger is a help, never a reason to fail a turn */ }
    return [atWork(a.children.working), ledger].filter(Boolean).join('\n\n') || undefined;
  };
  pi.on('before_provider_request', (event, ctx) => ctx.model?.api === 'anthropic-messages' ? cachePayload(event.payload) : event.payload);
  pi.on('cache_warming_decision', () => ({ action: 'stop' }));
  pi.on('session_before_compact', (_event, ctx) => {
    ctx.ui.notify('OptChat manages history between turns. Pi compaction is disabled; an exceptionally long single run may require stopping and continuing in a new turn.', 'info');
    return { cancel: true };
  });
  const collectUsage = (ctx: ExtensionContext) => {
    try { active?.usage.backfill(ctx.sessionManager.getEntries(), ctx.sessionManager.getSessionId()); }
    catch (error) { ctx.ui.notify(`Could not save usage: ${errorText(error)}`, 'error'); }
  };
  pi.on('turn_end', (_event, ctx) => collectUsage(ctx));
  pi.on('agent_settled', async (_event, ctx) => {
    collectUsage(ctx);
    try { flush(); active?.inbox.dropReturned(); } catch (error) { fault = errorText(error); ctx.ui.notify(fault, 'error'); }
    // A report steered into this run that never reached it (Esc or a dequeue cleared Pi's queue) is sent again, now as its own turn.
    if (active && !fault && !stopping) for (const r of reports) if (r.steered && !r.batch) sendReport(r);
    // An /optchat answer steered into this run that never arrived was taken out of Pi's queue (Esc): its question is still open.
    for (const entry of [...answers.values()]) {
      if (entry.waiting) continue;
      answers.delete(entry.question);
      if (!entry.lost) ctx.ui.notify(`Your answer to ${entry.question} on ${entry.thread} never reached the agent (it left the queue, as with Esc), so ${entry.question} is still open. Run /optchat answer again to send it.`, 'warning');
    }
    superseded.clear();
    if (runStarted) pi.appendEntry(RUN_BOUNDARY, { state: 'end' });
    runStarted = false; status(ctx);
    working = false; showTitle(ctx);
    if (active) try { publishView(active.branch.dir, active.memory.render()); publishTurn(active.branch.dir, []); } catch { /* peers see the last one */ }
    share(ctx);
    if (active) {
      const dir = active.dir;
      // Sessions on the same profile take turns; one that finds another committing skips this checkpoint, and the next one covers it.
      checkpoints = checkpoints.then(async () => {
        let release: (() => Promise<void>) | undefined;
        try { release = await takeLock(lockPath(dir, 'checkpoint'), () => `checkpoint by PID ${process.pid}`); }
        catch (error) { if (error instanceof LockBusy) return; throw error; }
        try { await checkpoint(dir); } finally { await release(); }
      }).catch(error => ctx.ui.notify(`Local checkpoint failed: ${errorText(error)}`, 'error'));
      await checkpoints;
    }
  });
  registerReportRenderer(pi); registerNoteRenderer(pi);
  const [zoom, date] = memoryTools(() => required().memory, id => required().children.transcript(id) ?? otherTranscript(required().dir, id));
  pi.registerTool(zoom); pi.registerTool(date);
  pi.registerTool({ ...searchTool(() => required().memory), defaultActive: false });
  // The tool and its prompt line change together, once per toggle, so the cached prefix is otherwise stable.
  // Synced on save too: a report turn started while idle reuses the tool set without before_agent_start.
  const syncSearch = ({ memorySearch }: ProfileConfig) => {
    const tools = pi.getActiveTools();
    if (tools.includes('search') !== memorySearch) pi.setActiveTools(memorySearch ? [...tools, 'search'] : tools.filter(name => name !== 'search'));
  };
  pi.registerTool({ name: 'spawn', label: 'Spawn background agents',
    description: 'Start background subagents, returning IDs immediately. Use only when the user asks. Give each task the cwd of the project it works on, so the subagent starts there with that project\'s AGENTS.md. A task may pick a role from your instructions (it presets model, thinking, tools and memory); leave model and thinking unset otherwise, and name a model only when the user asks, with an id from models(). Each receives the current memory view and read-only zoom/date unless memory is false. tools "readonly" drops edit and write but keeps bash, so it is not a sandbox. isolation "worktree" runs the task in its own git worktree and branch. Whether children may delegate further, and how many agents may run at once, is set per profile. Completion reports arrive automatically; never poll or sleep waiting for them.',
    parameters: Type.Object({ tasks: MAIN_TASKS }),
    async execute(_id, args, signal, _update, ctx) {
      const a = required();
      a.ledger.require(args.tasks.flatMap(task => task.thread ?? []));
      const text = await a.children.start(args.tasks, ctx.cwd, signal); status(ctx);
      return result(text);
    },
  });
  pi.registerTool(modelsTool(() => required().children));
  pi.registerTool(ledgerTool(() => required().ledger));
  pi.registerTool({ name: 'peers', label: 'Other sessions', description: 'List the other Pi sessions open on this profile right now: id, working directory, whether they are working, and their latest memory lines.',
    parameters: Type.Object({}),
    async execute() { const a = required(); return result(peersText(await livePeers(a.dir, a.branch.info.id))); },
  });
  pi.registerTool({ name: 'ask_peer', label: 'Ask another session', description: 'Ask a question about another open session (an id from peers). A cheap model answers from that session\'s memory view only; the session itself is not interrupted and never sees the question.',
    parameters: Type.Object({ id: Type.String(), question: Type.String() }),
    async execute(_id, args, signal, _update, ctx) {
      const a = required();
      const answer = await askPeer(a.dir, a.branch.info.id, args.id, args.question, ctx.modelRegistry, a.config.compactor,
        message => { a.usage.compression(message, 'compactor', ctx.sessionManager.getSessionId()); }, signal);
      return result(answer);
    },
  });
  pi.registerTool({ name: 'note_peer', label: 'Note to another session', description: 'Leave a short note (at most 280 bytes) for another open session (an id from peers). That session sees it right after its next input from the user, marked as a note from this session; it never starts a turn there and gets no reply. One note per session per turn.',
    parameters: Type.Object({ id: Type.String(), text: Type.String() }),
    async execute(_id, args, _signal, _update, ctx) {
      const a = required();
      if (noted.has(args.id)) throw new Error(`You already left ${args.id} a note this turn. Put everything in one note.`);
      // Taken before the write: tool calls in one message run at once, and the second must already see the first.
      const turn = noted; turn.add(args.id);
      try { await notePeer(a.dir, { id: a.branch.info.id, cwd: ctx.cwd }, args.id, args.text); }
      catch (error) { turn.delete(args.id); throw error; }
      return result(`Noted. ${args.id} sees it with its next input.`);
    },
  });
  pi.registerTool({ name: 'tell', label: 'Tell background agent', description: 'Send a message to a subagent. A running one gets it at its next tool boundary. A finished one you started is resumed with its earlier conversation, and its new report arrives automatically.',
    parameters: Type.Object({ id: Type.String(), message: Type.String() }),
    async execute(_id, args) { return result(await required().children.tell(args.id, args.message)); },
  });

  /** The settings page's options: every model Pi is logged in to, with the thinking levels it takes, sorted so each provider's models sit together. */
  const settingsOptions = (ctx: ExtensionContext, a: Active) => ({ profile: a.name, config: a.config,
    models: ctx.modelRegistry.getAvailable().map(m => ({ name: `${m.provider}/${m.id}`, thinking: getSupportedThinkingLevels(m) })).sort((x, y) => x.name.localeCompare(y.name)),
    save: (config: ProfileConfig) => { saveConfig(a.dir, config); syncSearch(config); } });
  const pickModel = async (ctx: ExtensionContext, role: 'compactor' | 'subagent') => {
    const a = required();
    if (ctx.mode !== 'tui') throw new Error('Choosing a model requires interactive Pi. Edit config.json in the profile directory instead.');
    const choice = await showModelPicker(ctx, role, settingsOptions(ctx, a));
    if (choice) ctx.ui.notify(`${role}: ${choice.provider}/${choice.model} (${choice.thinking}); applies to new calls.`, 'info');
  };
  const inspect = async (ctx: ExtensionContext, page: InspectorPage) => {
    if (inspectorController) return;
    const controller = new AbortController();
    try {
      const a = required();
      if (ctx.mode !== 'tui') throw new Error('The inspector requires interactive Pi.');
      if (importing) throw new Error('Close the import dialog before opening the inspector.');
      inspectorController = controller;
      const signal = inspectorController.signal;
      const action = await showInspector(ctx, { profile: a.name, session: ctx.sessionManager.getSessionId(), children: a.children, usage: a.usage, memory: a.memory, page, signal,
        refreshUsage: () => { collectUsage(ctx); try { a.children.collectUsage(); } catch (error) { ctx.ui.notify(`Could not save child usage: ${errorText(error)}`, 'error'); } },
      });
      if (signal.aborted) return;
      if (action === 'model') await pickModel(ctx, 'subagent');
      else if (action) await showAgentView(ctx, { id: action.open, children: a.children, signal });
    } catch (error) { ctx.ui.notify(errorText(error), 'error'); }
    finally { if (inspectorController === controller) inspectorController = undefined; }
  };
  pi.registerShortcut(shortcut, { description: 'Inspect OptChat agents, usage and background activity', handler: ctx => inspect(ctx, 'agents') });
  const command = async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
    if (importing) throw new Error('Close the import dialog before changing profile settings.');
    let action = args.trim();
    if (!action) {
      const a = active;
      action = await showMenu(ctx, brand, a && { profile: a.name, messages: a.memory.root.length, pending: a.memory.pending,
        compactor: a.config.compactor, agents: a.config.subagent, error: a.memory.lastError }, folderItem(ctx.cwd)) ?? '';
    }
    if (action === 'import') {
      const a = required();
      if (!ctx.hasUI) throw new Error('/optchat import requires interactive Pi.');
      if (!ctx.isIdle() || a.children.active || reports.length) throw new Error('Finish active work and pending reports before importing.');
      // An import rebuilds the shared memory every session branches from, so it runs only with this session open.
      // Crashed sessions are merged first: one left unmerged could never merge into the new memory.
      await recoverBranches(a.dir, warning => ctx.ui.notify(warning, 'warning'));
      const others = listBranches(a.dir).filter(b => !b.closed && b.id !== a.branch.info.id).map(b => b.id);
      if (others.length) throw new Error(`Close the other sessions on ${a.name} first (${others.join(', ')}): an import rewrites the memory they share.`);
      importing = true; importController = new AbortController(); let closed = false;
      status(ctx);
      const signal = importController.signal;
      importTask = (async () => {
        let job = pendingImport(a.dir);
        if (job) {
          const selected = await ctx.ui.select(`Paused ${job.mode} import · ${job.added} new messages`, ['Resume import', 'Discard staged import', 'Cancel'], { signal });
          if (selected === 'Discard staged import') {
            if (await ctx.ui.confirm('Discard import?', 'Original memory stays unchanged. Staged summaries will be removed.', { signal })) { signal.throwIfAborted(); discardImport(a.dir); }
            return;
          }
          if (selected !== 'Resume import') return;
        } else {
          const plan = await chooseImport(ctx, a.name, a.memory, `${a.config.compactor.provider}/${a.config.compactor.model} (${a.config.compactor.thinking})`, signal);
          if (!plan) return;
          signal.throwIfAborted();
          flush(); const inputs: string[] = []; a.inbox.recover(a.memory, text => inputs.push(text));
          await recoverAnswers(a.ledger, inputs, warning => ctx.ui.notify(warning, 'warning')); await checkpoints; await a.memory.close(); closed = true;
          await closeBranch(a);
          signal.throwIfAborted();
          // The import builds on the trunk, which now has everything this session said.
          const trunk = new Memory(memoryDirectory(a.dir), () => Promise.reject(new Error('not summarizing')), warning => ctx.ui.notify(warning, 'warning'), undefined, 0);
          try { job = prepareImport(a.dir, trunk, plan.entries, plan.mode); } finally { await trunk.close(); }
          if (!job) return;
        }
        if (!closed) { await a.memory.close(); closed = true; await closeBranch(a); }
        const compress = createCompressor(ctx.modelRegistry, () => a.config.compactor, message => {
          a.usage.compression(message, 'import', ctx.sessionManager.getSessionId());
        }, () => a.config.summaryAcceptBytes);
        const completed = await showProgress(ctx, job, (signal, progress) => runImport(a.dir, compress, signal, a.config.jobs, progress), signal);
        ctx.ui.notify(completed ? `Imported ${job.added} messages into ${a.name}. Previous memory retained at ${job.previous === '.' ? a.dir : join(a.dir, job.previous)}.`
          : 'Import paused. Use /optchat import to resume. Other profiles remain available.', 'info');
      })();
      let failure: unknown;
      try { await importTask; } catch (error) { failure = error; }
      finally { importing = false; importTask = undefined; importController = undefined; ctx.ui.setWidget('optchat-import', undefined); }
      if (closed && !stopping) await ctx.newSession({ setup: async manager => { manager.appendCustomEntry(binding, { name: a.name }); } });
      else status(ctx);
      if (failure) throw failure;
      return;
    }
    const named = /^profile\s+(\S+)$/.exec(action)?.[1];
    if (ctx.mode !== 'tui' && (named || action === 'profile')) {
      // RPC and SDK hosts (Pi Web) have no picker and may not support ctx.newSession(), so a still-empty session binds in place.
      const first = `Run /optchat profile ${named ?? '<name>'} as the first message of a new session, or start Pi with --optchat-profile <name>.`;
      if (!named || active || ctx.sessionManager.getEntries().some(e => e.type === 'message' || e.type === 'custom_message')) throw new Error(first);
      // As with a requested profile: one that fails to open blocks prompts instead of running without memory.
      try { await openProfile(named, ctx); } catch (error) { fault = errorText(error); throw error; }
      pi.appendEntry(binding, { name: named });
      return;
    }
    if (action === 'profile') {
      if (!ctx.isIdle() || active?.children.active) throw new Error('Finish or stop active work before switching profiles.');
      const selected = await chooseProfile(ctx);
      if (!selected || selected === active?.name) return;
      await ctx.newSession({ setup: async manager => { manager.appendCustomEntry(binding, { name: selected }); } });
      return;
    }
    if (action === 'forget folder') {
      const entry = forgetFolder(ctx.cwd);
      ctx.ui.notify(entry ? `OptChat forgot ${shortFolder(entry.folder)} (${entry.choice === false ? 'don\'t ask again' : `always ${entry.choice}`}). New sessions here show the picker again.`
        : 'No folder entry applies here. Folder profiles are set when a new session asks "Always use … in this folder?".', 'info');
      return;
    }
    if (action === 'settings') {
      const a = required();
      if (ctx.mode !== 'tui') throw new Error('/optchat settings requires interactive Pi. Edit config.json in the profile directory instead.');
      return showSettings(ctx, settingsOptions(ctx, a));
    }
    if (action === 'undo') return undo(ctx);
    if (action === 'merge') {
      const a = required();
      // Same guards as the idle merge: never mid-turn, mid-import or mid-undo, so the trunk gets whole exchanges.
      if (!ctx.isIdle() || runStarted || importing || undoing) throw new Error('Wait for the current turn to finish, then run /optchat merge.');
      flush();
      const result = await merge(a, 'manual', warning => ctx.ui.notify(warning, 'warning'));
      ctx.ui.notify(result.added
        ? `OptChat merged ${result.added} messages into ${a.name}'s shared memory. New sessions on ${a.name} see them; /undo can no longer take them back.`
        : `Nothing new to merge: ${a.name}'s shared memory already has everything this session said.`, 'info');
      status(ctx); return;
    }
    if (action === 'ledger' || action === 'ledger all') {
      const a = required();
      ctx.ui.notify(ledgerReport(a.ledger.state(), { all: action === 'ledger all' }), 'info');
      return;
    }
    if (action === 'answer' || action.startsWith('answer ')) return answer(action.slice('answer'.length).trim(), ctx);
    if (action === 'model') return pickModel(ctx, 'compactor');
    if (action === 'agents model') return pickModel(ctx, 'subagent');
    if (action === 'agents' || action === 'usage' || action === 'activity') return inspect(ctx, action);
    if (action === 'instructions') {
      const a = required();
      const edited = await ctx.ui.editor(`${a.name} · AGENTS.md`, instructions(a.dir));
      if (edited !== undefined) { atomicWrite(join(a.dir, 'AGENTS.md'), edited); ctx.ui.notify('Saved. Applies to the next turn and newly spawned agents.', 'info'); }
      return;
    }
    if (action === 'browse') {
      const a = required(), file = exportBrowser(a.memory, a.name, a.dir);
      // explorer.exe exits 1 even when it opened the file, so only its launch failing counts there.
      if (ctx.hasUI) execFile(isWindows ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open', [file], error => { if (error && (!isWindows || error.code === 'ENOENT')) ctx.ui.notify(`Open ${file}`, 'info'); });
      ctx.ui.notify(file, 'info'); return;
    }
    if (action) throw new Error('Use /optchat [profile|settings|model|agents|usage|activity|ledger|answer|instructions|browse|import|undo|forget folder].');
  };
  /** /optchat answer: records the user's answer to an open ledger question, then sends it to the agent as a user message that
   * names the thread and quotes the question, starting a turn (or steering into the running one, as typed input does). */
  const answer = async (args: string, ctx: ExtensionCommandContext) => {
    const a = required();
    // Checked before anything is recorded: the input handler would swallow the answer, leaving it resolved but never delivered.
    if (undoing) throw new Error('/undo is still taking back your last message. Try again in a moment; nothing was recorded.');
    if (importing || pendingImport(a.dir)) throw new Error('This profile has an import in progress, so the agent can\'t take an answer now. Resume or discard it with /optchat import first; nothing was recorded.');
    let chosen: Pending & { answer: string };
    if (args) chosen = findAnswer(a.ledger.state(), args);
    else {
      const state = a.ledger.state(), pending = pendingQuestions(state);
      // RPC hosts have a UI, but a dialog there can hang the host, so only the TUI gets a picker; the rest get the commands.
      if (!pending.length || ctx.mode !== 'tui') { ctx.ui.notify(answerList(state), 'info'); return; }
      let picked = pending[0];
      if (pending.length > 1) {
        const labels = pending.map(p => pendingLine(p).split('\n').slice(0, 2).map(l => l.trim()).join(' — ').replace(/\s+/g, ' '));
        const label = await ctx.ui.select(`Open questions (${pending.length})`, labels);
        if (label === undefined) return;
        picked = pending[labels.indexOf(label)];
      }
      const { thread, question: q } = picked, title = `${thread.id} · ${q.id}: ${q.text.replace(/\s+/g, ' ')}`;
      // A picked option is recorded as itself; only typed text is matched against the options.
      let option: string | undefined, text: string | undefined;
      if (q.options?.length) {
        const other = 'Another answer…', labels = q.options.map((o, i) => `${i + 1}. ${o}${o === q.recommendation ? ' (recommended)' : ''}`);
        const label = await ctx.ui.select(`${title}${q.recommendation ? ` (rec: ${q.recommendation})` : ''}`, [...labels, other]);
        if (label === undefined) return;
        if (label === other) text = await ctx.ui.input(title, q.recommendation); else option = q.options[labels.indexOf(label)];
      } else text = await ctx.ui.input(title, q.recommendation ? `rec: ${q.recommendation}` : 'Your answer');
      const answer = option ?? (text?.trim() ? answerChoice(q, text) : undefined);
      if (answer === undefined) return;
      chosen = { thread, question: q, answer };
    }
    const { thread, question: q } = chosen, text = answerMessage(thread, q, chosen.answer);
    const prior = answers.get(q.id);
    if (prior && !prior.lost) throw new Error(`Your answer to ${q.id} (${prior.answer}) is already on its way to the agent; it is recorded when the agent takes it. To change it, tell the agent in chat once it has it.`);
    if (prior) { answers.delete(q.id); if (prior.text !== text) superseded.set(prior.text, { question: q.id, journal: prior.journal }); }
    // Journaled like typed input, so a crash or quit before the agent takes it still leaves it in memory (and recovery resolves
    // the question with it). Mid-turn it is queued input: Esc hands it back to the editor and the journal lets go of it.
    const busy = !ctx.isIdle(), journal = a.inbox.record(text, busy);
    let arrived = false, done!: () => void;
    const arrival = new Promise<void>(resolve => { done = resolve; });
    const entry = { question: q.id, thread: thread.id, answer: chosen.answer, text, journal, lost: false, waiting: !busy, started: false, arrived: () => { arrived = true; done(); } };
    answers.set(q.id, entry);
    // Steer, as typed input mid-turn is: the agent gets it at its next step, not after the whole turn. Idle, it starts a turn.
    pi.sendUserMessage(text, { deliverAs: 'steer', expandPromptTemplates: false });
    // Only a run with a live process of its own can be in another session; one recorded without a PID says nothing either way.
    const elsewhere = thread.runs.map(r => seenRun(r)).filter(r => (r.state === 'running' || r.state === 'paused') && r.pid !== undefined
      && (r.pid !== process.pid || (r.machine ?? machineId()) !== machineId()));
    if (elsewhere.length) ctx.ui.notify(`${thread.id}'s agent${elsewhere.length === 1 ? '' : 's'} ${elsewhere.map(r => r.id).join(', ')} run${elsewhere.length === 1 ? 's' : ''} in another session (PID ${elsewhere[0].pid}), which this session's agent can't message. Pass the answer on there too.`, 'warning');
    if (busy) { ctx.ui.notify(`Sent your answer to ${q.id} on ${thread.id} into the running turn. It is recorded in the ledger when the agent takes it, at its next step.`, 'info'); return; }
    // Idle: Pi starts a turn with it. Wait for the agent to take it. Pi stays "idle" through its preflight, so a turn that has
    // not begun after a short while was dropped (a failed login, another extension taking the input); one that began (our
    // before_agent_start saw it) gets much longer, for slow extensions. Either way a late arrival is still recorded.
    let idleSince = Date.now();
    while (!arrived) {
      await Promise.race([arrival, new Promise(r => setTimeout(r, 50))]);
      if (!ctx.isIdle()) idleSince = Date.now();
      else if (!arrived && Date.now() - idleSince > (entry.started ? 30_000 : 2000)) {
        entry.lost = true; entry.waiting = false;
        try { a.inbox.acknowledge(journal); } catch { /* recovered later as an input: harmless */ }
        ctx.ui.notify(`Your answer to ${q.id} on ${thread.id} has not reached the agent (Pi may have shown why), so ${q.id} is still open. Run the command again to send it; if it arrives after all, it is recorded then.`, 'error');
        return;
      }
    }
    // Print and JSON modes close Pi once the command returns: let the turn finish first.
    if (ctx.mode !== 'tui' && ctx.mode !== 'rpc') {
      await ctx.waitForIdle();
      while (!ctx.isIdle() || runStarted) await new Promise(r => setTimeout(r, 50));
      await checkpoints;
    }
  };
  /** Takes back the user's last message and the reply to it (src/undo.ts), and puts the message back in the editor. */
  const undo = async (ctx: ExtensionCommandContext) => {
    const a = required();
    if (importing || pendingImport(a.dir)) throw new Error('/undo is unavailable while an import is open.');
    if (!ctx.isIdle() || runStarted) throw new Error('/undo works once the reply has stopped. Press Esc to stop it, then run /undo again.');
    if (undoing) return;
    undoing = true;
    let reopened = false, taken: Exclude<ReturnType<typeof planUndo>, string> | undefined;
    try {
      // A merge already running decides what is shared; what it took stays. The trunk itself says how much that is: a merge
      // that wrote its messages and then failed leaves `branch.merged` behind.
      await merging.catch(() => {});
      flush();
      const shared = () => mergedLength(a.dir, a.branch.info, warning => ctx.ui.notify(warning, 'warning'));
      const first = planUndo(a.memory, Math.max(a.branch.merged, await shared()));
      if (typeof first === 'string') throw new Error(first);
      if (!ctx.isIdle() || runStarted) throw new Error('/undo works once the reply has stopped. Press Esc to stop it, then run /undo again.');
      const old = a.memory;
      await old.close();
      try {
        // Planned again on the closed log: a subagent may have logged a line since, and from here on its lines wait in Children.
        const plan = planUndo(old, Math.max(a.branch.merged, await shared()));
        if (typeof plan === 'string') throw new Error(plan);
        // Once written down, the cut happens: opening the branch's memory below carries it out (src/undo.ts).
        writeUndo(a.branch.dir, plan);
        taken = plan;
      } finally {
        // Opened again even when planning failed, so the session keeps a memory to log into.
        let memory: Memory | undefined;
        try { memory = await openBranchMemory(a.dir, a.branch.dir, a.branch.info, a.compress, warning => ctx.ui.notify(warning, 'error'), undefined, a.config.jobs); }
        catch (error) { fault = `OptChat could not reopen its memory after /undo: ${errorText(error)}. Restart Pi.`; ctx.ui.notify(fault, 'error'); }
        if (memory) {
          // Lines Children held while memory was closed go in now, after the kept ones, so the log stays in date order.
          a.memory = memory; a.children.memory = memory; reopened = true;
          Object.assign(a.branch, { seen: memory.batches, length: memory.root.length, changed: Date.now() });
          mountNav(ctx); status(ctx); share(ctx);
          try { publishView(a.branch.dir, memory.render()); } catch { /* published again after the next turn */ }
        }
      }
      if (taken && reopened) done(ctx, taken);
    } finally {
      undoing = false;
      if (reopened || !a.memory.closed) for (const r of heldReports.splice(0)) sendReport(r);
    }
  };
  /** After the cut: forget the taken-back run, mark it in Pi's session, and give the message back. */
  const done = (ctx: ExtensionCommandContext, plan: Exclude<ReturnType<typeof planUndo>, string>) => {
    run = []; logged = 0; keep = 0; view = undefined; previous = [];
    // The previous-exchange replay reads Pi's own session, which still has the exchange: this marks it as taken back.
    pi.appendEntry(RUN_BOUNDARY, { state: 'undo', since: Date.parse(plan.date) });
    const typedBack = typedFor(ctx, plan.date) ?? plan.text;
    const editor = ctx.hasUI && ctx.mode === 'tui' && !ctx.ui.getEditorText().trim();
    if (editor) ctx.ui.setEditorText(typedBack);
    const tools = plan.tools.length ? `\nIt ran ${plan.tools.join(', ')}: the log is cleaned, but what those tools changed (files, commands) was not undone.` : '';
    ctx.ui.notify(`OptChat took back your last message (${plan.removed} line${plan.removed === 1 ? '' : 's'} of the log).${editor ? ' It is back in the editor.' : `\nYou wrote:\n${typedBack}`}${tools}`, tools ? 'warning' : 'info');
  };
  /** What the user typed for the message logged at `date`, from Pi's session, without Pi's image notes; images can't go back. */
  const typedFor = (ctx: ExtensionContext, date: string) => {
    const at = Date.parse(date);
    const entry = ctx.sessionManager.getBranch().findLast(e => e.type === 'message' && e.message.role === 'user' && e.message.timestamp === at);
    return entry?.type === 'message' && entry.message.role === 'user' ? typedText(entry.message.content).bare : undefined;
  };
  pi.registerCommand('undo', { description: 'Take back your last message and the reply to it (only while it is not yet in the shared memory)',
    handler: async (_args, ctx) => { try { await undo(ctx); } catch (error) { ctx.ui.notify(errorText(error), 'error'); } },
  });
  pi.registerCommand('optchat', { description: 'OptChat profiles, settings, models, agents, ledger, instructions, memory browser, and imports',
    getArgumentCompletions: prefix => ['profile', 'settings', 'model', 'agents', 'agents model', 'usage', 'activity', 'ledger', 'ledger all', 'answer', 'instructions', 'browse', 'merge', 'import', 'undo', 'forget folder'].filter(s => s.startsWith(prefix)).map(value => ({ value, label: value })),
    handler: async (args, ctx) => { try { await command(args, ctx); } catch (error) { ctx.ui.notify(errorText(error), 'error'); } },
  });
}
