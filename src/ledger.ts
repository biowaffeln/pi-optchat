import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { record } from './cache.ts';
import { lockPath, withLock } from './locks.ts';
import { appendJson, atomicWrite } from './store.ts';
import { runStates, type RunInfo, type RunState } from './runs.ts';
import { Type, type Static } from 'typebox';
import { StringEnum } from '@earendil-works/pi-ai';
import { result } from './tools.ts';
import { STATUS } from './prompts.ts';
import { machineId } from './machine.ts';

// The thread ledger (docs/ledger.md): open work as threads, kept in an append-only event log per profile, with the folded
// state beside it for readers that don't want to fold the log themselves.

export const THREAD_STATUSES = ['running', 'needs-user', 'in-review', 'done', 'parked'] as const;
export type ThreadStatus = typeof THREAD_STATUSES[number];
export const isThreadStatus = (value: unknown): value is ThreadStatus => THREAD_STATUSES.includes(value as ThreadStatus);
/** The run states a thread records; the passing ones (`waiting`, `stopping`) would only add noise. */
export const RECORDED_RUN_STATES: readonly RunState[] = ['running', 'paused', 'completed', 'failed', 'stopped', 'interrupted'];
/** How many log lines each thread keeps in the folded state; the event log keeps them all. */
export const LOG_LINES = 30;
const VERSION = 1;

/** `answeredBy`: the `by` of the resolve event, `user` for /optchat answer. Logs from before it was kept fold the same way, since every event has a `by`. */
export interface Question { id: string; text: string; recommendation?: string; options?: string[]; asked: string; answered?: string; answer?: string; answeredBy?: string }
export interface Link { ref: string; label?: string }
/** `pid`: the process whose session runs it, so a reader can tell a run whose session died from one still going. `machine`: the
 * computer that process runs on (see machineId), since a pid means nothing on another one; runs recorded without it are taken as this one's. */
export interface ThreadRun { id: string; title?: string; state: RunState; started: string; ended?: string; pid?: number; machine?: string }
export interface Thread {
  id: string; title: string; status: ThreadStatus; cwd?: string; created: string; updated: string;
  runs: ThreadRun[]; links: Link[]; questions: Question[]; log: { at: string; text: string }[];
}
/** `events`: the log's non-empty lines this state was folded from, skipped ones included, so a reader can compare it with the log's line count. */
export interface LedgerState { version: number; events: number; updated?: string; threads: Thread[] }

type Body =
  | { type: 'create'; title: string; status: ThreadStatus; cwd?: string }
  | { type: 'status'; status: ThreadStatus; note?: string }
  | { type: 'ask'; question: string; text: string; recommendation?: string; options?: string[] }
  | { type: 'resolve'; question: string; answer: string }
  | { type: 'link'; ref: string; label?: string }
  | { type: 'note'; text: string }
  | { type: 'run'; run: string; state: RunState; title?: string; pid?: number; machine?: string }
  | { type: 'close'; note?: string };
export type LedgerEvent = { v: number; at: string; by: string; thread: string } & Body;

const str = (value: unknown): value is string => typeof value === 'string';
const opt = (value: unknown) => value === undefined || str(value);
/** Whether a parsed line is an event this version understands; anything else is skipped when folding. */
export function isEvent(value: unknown): value is LedgerEvent {
  if (!record(value) || value.v !== VERSION || !str(value.at) || !str(value.by) || !str(value.thread)) return false;
  switch (value.type) {
    case 'create': return str(value.title) && isThreadStatus(value.status) && opt(value.cwd);
    case 'status': return isThreadStatus(value.status) && opt(value.note);
    case 'ask': return str(value.question) && str(value.text) && opt(value.recommendation)
      && (value.options === undefined || Array.isArray(value.options) && value.options.every(str));
    case 'resolve': return str(value.question) && str(value.answer);
    case 'link': return str(value.ref) && opt(value.label);
    case 'note': return str(value.text);
    case 'run': return str(value.run) && runStates.includes(value.state as RunState) && opt(value.title)
      && (value.pid === undefined || Number.isInteger(value.pid) && (value.pid as number) > 0) && opt(value.machine);
    case 'close': return opt(value.note);
    default: return false;
  }
}

/** Every well-formed event in a log's text, in order. A line cut off by a crash, or from a newer version, is skipped. */
export function parseEvents(text: string): LedgerEvent[] { return readLog(text).events; }
/** The log's events and how many non-empty lines it has, skipped ones included. */
function readLog(text: string) {
  let lines = 0;
  const events = text.split('\n').flatMap(line => {
    if (!line.trim()) return [];
    lines++;
    try { const value: unknown = JSON.parse(line); return isEvent(value) ? [value] : []; } catch { return []; }
  });
  return { events, lines };
}

const describe = (e: LedgerEvent, thread: Thread | undefined): string => {
  switch (e.type) {
    case 'create': return `created (${e.status})`;
    case 'status': return `status ${e.status}${e.note ? `: ${e.note}` : ''}`;
    case 'ask': return `asked ${e.question}: ${e.text}`;
    case 'resolve': return `${e.question} answered: ${e.answer}`;
    case 'link': return `link ${e.label ? `${e.label} ` : ''}${e.ref}`;
    case 'note': return e.text;
    case 'run': {
      const title = e.title ?? thread?.runs.find(r => r.id === e.run)?.title;
      return `agent ${e.run}${title ? ` (${title})` : ''} ${e.state}`;
    }
    case 'close': return `closed${e.note ? `: ${e.note}` : ''}`;
  }
};

/** The ledger as the events leave it. Events for threads or questions that don't exist change nothing. */
export function fold(events: readonly LedgerEvent[], lines = events.length): LedgerState {
  const threads = new Map<string, Thread>();
  let updated: string | undefined;
  for (const e of events) {
    let thread = threads.get(e.thread);
    if (e.type === 'create') {
      if (thread) continue;
      thread = { id: e.thread, title: e.title, status: e.status, ...e.cwd && { cwd: e.cwd }, created: e.at, updated: e.at, runs: [], links: [], questions: [], log: [] };
      threads.set(e.thread, thread);
    } else {
      if (!thread) continue;
      if (e.type === 'status') thread.status = e.status;
      else if (e.type === 'close') thread.status = 'done';
      else if (e.type === 'ask') {
        if (questionOf(threads.values(), e.question)) continue;
        thread.questions.push({ id: e.question, text: e.text, ...e.recommendation && { recommendation: e.recommendation }, ...e.options?.length && { options: e.options }, asked: e.at });
      } else if (e.type === 'resolve') {
        const question = thread.questions.find(q => q.id === e.question);
        if (!question || question.answered) continue;
        question.answered = e.at; question.answer = e.answer; question.answeredBy = e.by;
      } else if (e.type === 'link') {
        const link = thread.links.find(l => l.ref === e.ref);
        if (link) { if (e.label) link.label = e.label; } else thread.links.push({ ref: e.ref, ...e.label && { label: e.label } });
      } else if (e.type === 'run') {
        const run = thread.runs.find(r => r.id === e.run);
        const ended = e.state === 'running' || e.state === 'paused' ? undefined : e.at;
        if (run) {
          run.state = e.state; if (e.title) run.title = e.title; if (e.state === 'running') run.started = e.at; if (ended) run.ended = ended; else delete run.ended;
          if (e.pid) run.pid = e.pid; else delete run.pid;
          if (e.machine) run.machine = e.machine; else delete run.machine;
        } else thread.runs.push({ id: e.run, ...e.title && { title: e.title }, state: e.state, started: e.at, ...ended && { ended }, ...e.pid && { pid: e.pid }, ...e.machine && { machine: e.machine } });
      }
    }
    thread.updated = e.at; updated = e.at;
    thread.log.push({ at: e.at, text: describe(e, thread) });
    if (thread.log.length > LOG_LINES) thread.log.splice(0, thread.log.length - LOG_LINES);
  }
  return { version: VERSION, events: lines, ...updated && { updated }, threads: [...threads.values()] };
}
const questionOf = (threads: Iterable<Thread>, id: string) => { for (const t of threads) { const q = t.questions.find(q => q.id === id); if (q) return { thread: t, question: q }; } };

const nextId = (prefix: string, ids: Iterable<string>) => {
  let max = 0;
  for (const id of ids) { const n = new RegExp(`^${prefix}(\\d+)$`).exec(id); if (n) max = Math.max(max, Number(n[1])); }
  return `${prefix}${max + 1}`;
};

/** What the ledger tool and OptChat ask for; ids and dates are filled in under the lock. */
export type Change =
  | { type: 'create'; title: string; status?: ThreadStatus; cwd?: string }
  | { type: 'status'; thread: string; status: ThreadStatus; note?: string }
  | { type: 'ask'; thread: string; text: string; recommendation?: string; options?: string[] }
  | { type: 'resolve'; question: string; answer: string }
  | { type: 'link'; thread: string; ref: string; label?: string }
  | { type: 'note'; thread: string; text: string }
  | { type: 'run'; thread: string; run: string; state: RunState; title?: string; pid?: number; machine?: string }
  | { type: 'close'; thread: string; note?: string };

const clean = (text: string | undefined) => text?.replace(/\s+/g, ' ').trim() || undefined;

/** A resolve of a question that has its answer already: the tool turns it into a harmless reply, /optchat answer into an error. */
export class AlreadyAnswered extends Error {
  constructor(readonly question: Question) { super(`${question.id} was already answered${question.answeredBy ? ` by ${who(question.answeredBy)}` : ''}: ${question.answer}`); }
}
const who = (by: string) => by === 'user' ? 'the user (/optchat answer)' : by === 'optchat' ? 'OptChat' : `the ${by}`;

/** One profile's ledger. Writes go through one queue per process and the profile's ledger lock across processes. */
export class Ledger {
  readonly directory: string;
  readonly log: string;
  readonly snapshot: string;
  private queue: Promise<unknown> = Promise.resolve();
  private cache?: { size: number; mtime: number; state: LedgerState };
  constructor(private readonly profile: string, private readonly now = () => new Date()) {
    this.directory = join(profile, 'ledger');
    this.log = join(this.directory, 'events.jsonl');
    this.snapshot = join(this.directory, 'state.json');
  }
  private read() { return readLog(existsSync(this.log) ? readFileSync(this.log, 'utf8') : ''); }
  /** The current state, folded from the log; cached while the log's size and date stay the same. */
  state(): LedgerState {
    let stat; try { stat = statSync(this.log); } catch { return fold([]); }
    if (this.cache && this.cache.size === stat.size && this.cache.mtime === stat.mtimeMs) return this.cache.state;
    const { events, lines } = this.read(), state = fold(events, lines);
    this.cache = { size: stat.size, mtime: stat.mtimeMs, state };
    return state;
  }
  thread(id: string) { return this.state().threads.find(t => t.id === id); }
  /** Throws unless every id names a thread that is not done, so a spawn with a typo fails before anything starts. No ids, no read. */
  require(ids: Iterable<string>) {
    const wanted = [...new Set(ids)];
    if (!wanted.length) return;
    const threads = this.state().threads, known = new Set(threads.map(t => t.id)), missing = wanted.filter(id => !known.has(id));
    if (missing.length) throw new Error(`No ledger thread ${missing.join(', ')}. Create it with ledger first. Threads: ${[...known].join(', ') || 'none'}.`);
    const done = threads.filter(t => t.status === 'done' && wanted.includes(t.id)).map(t => t.id);
    if (done.length) throw new Error(`Ledger thread ${done.join(', ')} is done. Reopen it first (ledger status), or create a new one.`);
  }
  /** Applies one change and returns the thread it touched as it now stands. `by` says who made it. */
  apply(change: Change, by = 'agent'): Promise<Thread> {
    const next = this.queue.catch(() => {}).then(() => withLock(lockPath(this.profile, 'ledger'), () => `ledger write by PID ${process.pid}`, () => this.write(change, by)));
    this.queue = next;
    return next;
  }
  private write(change: Change, by: string): Thread {
    const { events, lines } = this.read(), state = fold(events, lines), at = this.now().toISOString();
    const find = (id: string) => { const t = state.threads.find(t => t.id === id); if (!t) throw new Error(`No ledger thread ${id}. Threads: ${state.threads.map(t => t.id).join(', ') || 'none'}.`); return t; };
    // Work added to a done thread would never show: the status block leaves done threads out. Reopening is a status change of its own.
    const open = (id: string, what: string) => { const t = find(id); if (t.status === 'done') throw new Error(`${id} is done, so ${what} would not show. Reopen it first (ledger status), or create a new thread.`); return t; };
    // Closing over an open question would hide it for good.
    const settled = (id: string) => { const left = openQuestions(find(id)); if (left.length) throw new Error(`${id} still has open questions: ${left.map(q => q.id).join(', ')}. Resolve them first (with the answer, or why they no longer apply).`); };
    const need = (text: string | undefined, what: string) => { const value = clean(text); if (!value) throw new Error(`${what} is required.`); return value; };
    let event: LedgerEvent;
    const base = { v: VERSION, at, by };
    switch (change.type) {
      case 'create': {
        event = { ...base, thread: nextId('t', state.threads.map(t => t.id)), type: 'create', title: need(change.title, 'A title'), status: change.status ?? 'running', ...clean(change.cwd) && { cwd: clean(change.cwd) } };
        break;
      }
      case 'status': if (change.status === 'done') settled(change.thread); else find(change.thread); event = { ...base, thread: change.thread, type: 'status', status: change.status, ...clean(change.note) && { note: clean(change.note) } }; break;
      case 'ask': {
        open(change.thread, 'a question');
        const options = change.options?.map(o => clean(o)).filter((o): o is string => !!o);
        event = { ...base, thread: change.thread, type: 'ask', question: nextId('q', state.threads.flatMap(t => t.questions.map(q => q.id))), text: need(change.text, 'The question'),
          ...clean(change.recommendation) && { recommendation: clean(change.recommendation) }, ...options?.length && { options } };
        break;
      }
      case 'resolve': {
        const found = questionOf(state.threads, change.question);
        if (!found) throw new Error(`No question ${change.question}.`);
        if (found.question.answered) throw new AlreadyAnswered(found.question);
        event = { ...base, thread: found.thread.id, type: 'resolve', question: change.question, answer: need(change.answer, 'The answer') };
        break;
      }
      case 'link': find(change.thread); event = { ...base, thread: change.thread, type: 'link', ref: need(change.ref, 'A ref'), ...clean(change.label) && { label: clean(change.label) } }; break;
      case 'note': find(change.thread); event = { ...base, thread: change.thread, type: 'note', text: need(change.text, 'The note') }; break;
      case 'run': find(change.thread); event = { ...base, thread: change.thread, type: 'run', run: change.run, state: change.state, ...clean(change.title) && { title: clean(change.title) }, ...change.pid && { pid: change.pid }, ...change.machine && { machine: change.machine } }; break;
      case 'close': settled(change.thread); event = { ...base, thread: change.thread, type: 'close', ...clean(change.note) && { note: clean(change.note) } }; break;
    }
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    // appendJson ends a line a crash cut off first, so this event starts a line of its own, and undoes a write cut short.
    appendJson(this.log, event);
    const after = fold([...events, event], lines + 1);
    atomicWrite(this.snapshot, JSON.stringify(after, null, 2) + '\n');
    return after.threads.find(t => t.id === event.thread)!;
  }
  /** Waits for this process's writes. */
  settle() { return this.queue.catch(() => {}); }
}

/** Records a run's new state on its thread, from this process; what OptChat passes Children as `onRun`. A failed write only warns. */
export function recordRun(ledger: Ledger, info: Pick<RunInfo, 'id' | 'state' | 'title' | 'thread'>, warn: (text: string) => void) {
  if (!info.thread) return;
  void ledger.apply({ type: 'run', thread: info.thread, run: info.id, state: info.state, title: info.title, pid: process.pid, machine: machineId() }, 'optchat')
    .catch((error: unknown) => warn(`OptChat could not record ${info.id} on ledger thread ${info.thread}: ${error instanceof Error ? error.message : String(error)}`));
}

// Rendering, for the status message, the tool's answers and /optchat ledger.

/** Whether process `pid` still runs. EPERM means it does, as someone else's. */
export function pidAlive(pid: number) {
  try { process.kill(pid, 0); return true; } catch (error) { return error instanceof Error && 'code' in error && error.code === 'EPERM'; }
}
interface Render { now?: Date; alive?: (pid: number) => boolean }
const day = (iso: string, now: Date) => {
  const date = new Date(iso), time = date.toTimeString().slice(0, 5);
  return date.toDateString() === now.toDateString() ? time : `${date.toDateString().slice(4, 10)} ${time}`;
};
const quote = (text: string, max: number) => { const flat = text.replace(/\s+/g, ' ').trim(); return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat; };
/** A run as a reader should see it: one recorded running or paused by a process that is gone was cut off with its session, and
 * no one is left to record that until the next session starts on the profile. Only a process on this machine can be checked: a
 * run another machine records (a profile shared across hosts or containers) is taken at its word, as branch.ts does. */
export function seenRun(run: ThreadRun, alive: (pid: number) => boolean = pidAlive): ThreadRun & { gone?: true } {
  if (run.machine !== undefined && run.machine !== machineId()) return run;
  return (run.state === 'running' || run.state === 'paused') && run.pid !== undefined && !alive(run.pid) ? { ...run, state: 'interrupted', gone: true } : run;
}
const isLive = (run: ThreadRun) => run.state === 'running' || run.state === 'paused';
export const openQuestions = (thread: Thread) => thread.questions.filter(q => !q.answered);
const OPTIONS = 4;
/** The command that answers an open question. By question id, since those are unique across the ledger. */
export const answerHint = (q: Question) => `/optchat answer ${q.id}`;
const questionLine = (q: Question, max: number, full: boolean) => {
  const options = q.options ?? [], shown = full ? options : options.slice(0, OPTIONS);
  return `${q.id}: ${quote(q.text, max)}${shown.length ? ` [${shown.map(o => quote(o, full ? 200 : 40)).join(' / ')}${shown.length < options.length ? ` / +${options.length - shown.length} more` : ''}]` : ''}${q.recommendation ? ` (rec: ${quote(q.recommendation, max)})` : ''}`;
};
const runLabel = (r: ThreadRun & { gone?: true }, now: Date, ended: boolean) =>
  `${r.id} ${r.state}${r.gone ? ' (its session is gone)' : ''}${ended && r.ended ? ` ${day(r.ended, now)}` : ''}${r.title ? ` "${quote(r.title, 60)}"` : ''}`;

/** A thread in a few lines: head, live agents, links, open questions. `full` adds every run, answered questions and the log. */
export function renderThread(thread: Thread, { full = false, now = new Date(), alive = pidAlive }: Render & { full?: boolean } = {}) {
  const max = full ? 1000 : 200;
  const lines = [`${thread.id} · ${thread.status} · ${quote(thread.title, max)}${thread.cwd ? ` · ${thread.cwd}` : ''} (updated ${day(thread.updated, now)})`];
  const runs = thread.runs.map(r => seenRun(r, alive)), live = runs.filter(isLive), ended = runs.filter(r => !isLive(r));
  if (live.length) lines.push(`  agents: ${live.map(r => runLabel(r, now, false)).join(', ')}`);
  if (ended.length) {
    const shown = full ? ended : ended.slice(-3);
    lines.push(`  ${full ? 'finished' : 'last finished'}: ${shown.map(r => runLabel(r, now, true)).join(', ')}${shown.length < ended.length ? ` (+${ended.length - shown.length} earlier)` : ''}`);
  }
  if (thread.links.length) {
    const shown = full ? thread.links : thread.links.slice(-5), ref = (text: string) => full ? text : quote(text, 80);
    lines.push(`  links: ${shown.map(l => l.label ? `${l.label} ${ref(l.ref)}` : ref(l.ref)).join(', ')}${shown.length < thread.links.length ? ` (+${thread.links.length - shown.length} earlier)` : ''}`);
  }
  for (const q of openQuestions(thread)) lines.push(`  open ${questionLine(q, max, full)} · ${answerHint(q)}`);
  if (full) {
    for (const q of thread.questions.filter(q => q.answered)) lines.push(`  answered ${q.id}: ${quote(q.text, max)} → ${q.answer}`);
    if (thread.log.length) lines.push('  log:', ...thread.log.map(l => `    ${day(l.at, now)} ${l.text}`));
  } else {
    const last = thread.log.at(-1);
    if (last) lines.push(`  last: ${day(last.at, now)} ${quote(last.text, max)}`);
  }
  return lines.join('\n');
}
/** Status order: what waits on the user first, parked last. */
const ORDER: Record<ThreadStatus, number> = { 'needs-user': 0, 'in-review': 1, running: 2, parked: 3, done: 4 };
/** Threads with an open question come first whatever their status says (an agent may ask without setting needs-user), then by
 * status, then the latest first. */
const sorted = (threads: Thread[]) => [...threads].sort((a, b) =>
  Number(!openQuestions(a).length) - Number(!openQuestions(b).length) || ORDER[a.status] - ORDER[b.status] || b.updated.localeCompare(a.updated));
/** A thread named in passing: its id, status and how many questions wait on the user. */
const brief = (t: Thread) => { const n = openQuestions(t).length; return `${t.id} (${t.status}${n ? `, ${n} open question${n === 1 ? '' : 's'}` : ''})`; };
const notDone = (state: LedgerState) => sorted(state.threads.filter(t => t.status !== 'done'));

/** Label of the ledger block in the status message (see AT_WORK). */
export const LEDGER_HEAD = `${STATUS} Ledger, open threads:`;
/** The status block's budget: it is sent with every new input, uncached. */
export const BLOCK_CHARS = 4000;
/** The ledger block that ends the main agent's request with new input: the threads that are not done, a few lines each, those
 * waiting on the user first, within BLOCK_CHARS. What doesn't fit is named by id, for `ledger list`. None if nothing is open. */
export function ledgerBlock(state: LedgerState, render: Render = {}) {
  const open = notDone(state);
  if (!open.length) return undefined;
  const parts = [LEDGER_HEAD];
  let size = LEDGER_HEAD.length, i = 0;
  for (; i < open.length; i++) {
    const text = renderThread(open[i], render);
    if (i && size + text.length + 1 > BLOCK_CHARS) break;
    parts.push(text); size += text.length + 1;
  }
  const rest = open.slice(i);
  if (rest.length) {
    // The pointer stays within the budget too: ids that don't fit are counted instead of named.
    const named: string[] = [], room = Math.max(200, BLOCK_CHARS - size - 60);
    for (const t of rest) { const id = brief(t); if (named.join(', ').length + id.length + 2 > room) break; named.push(id); }
    const others = rest.length - named.length;
    parts.push(`+${rest.length} more open: ${named.join(', ')}${others ? `${named.length ? ', ' : ''}and ${others} more` : ''}. ledger list shows them all.`);
  }
  return parts.join('\n');
}
/** Every open thread in short, then how many are done: the ledger tool's `list`. */
export function ledgerList(state: LedgerState, render: Render = {}) {
  const open = notDone(state), done = state.threads.length - open.length;
  if (!state.threads.length) return 'The ledger is empty.';
  return [open.length ? `Open threads (${open.length}):` : 'No open threads.', ...open.map(t => renderThread(t, render)),
    ...done ? [`${done} done: ${state.threads.filter(t => t.status === 'done').map(t => `${t.id} ${quote(t.title, 60)}`).join(', ')}.`] : []].join('\n');
}
/** What /optchat ledger shows: open threads in full, then done ones as a count, or in full with `all`. */
export function ledgerReport(state: LedgerState, { all = false, ...render }: Render & { all?: boolean } = {}) {
  const open = notDone(state), done = state.threads.filter(t => t.status === 'done');
  if (!state.threads.length) return 'The ledger is empty: the agent adds a thread when it starts work that outlives a turn.';
  const parts = [open.length ? `Open threads (${open.length}):` : 'No open threads.', ...open.map(t => renderThread(t, { ...render, full: true }))];
  if (done.length) parts.push(all ? `Done (${done.length}):` : `${done.length} done thread${done.length === 1 ? '' : 's'} (/optchat ledger all shows them).`);
  if (all) parts.push(...done.map(t => renderThread(t, { ...render, full: true })));
  return parts.join('\n\n');
}

// The main agent's tool.

export const LEDGER_ACTIONS = ['list', 'show', 'create', 'status', 'ask', 'resolve', 'link', 'note', 'close'] as const;
export const LEDGER_PARAMETERS = Type.Object({
  action: StringEnum(LEDGER_ACTIONS, { description: 'list the open threads (and the done ones by name); show one thread in full, with its log; create a thread; set its status (a done thread is reopened this way); ask a question for the user; resolve one with their answer; add a link; add a note; close it (done, once no question is open).' }),
  thread: Type.Optional(Type.String({ description: 'Thread id (t1, t2, …). Needed by every action except list, create and resolve.' })),
  title: Type.Optional(Type.String({ description: 'create: one line naming the work.' })),
  cwd: Type.Optional(Type.String({ description: 'create: the project directory it is about.' })),
  status: Type.Optional(StringEnum(THREAD_STATUSES, { description: 'create (default running) and status.' })),
  text: Type.Optional(Type.String({ description: 'ask: the question, complete on its own; note: the note; status and close: an optional reason.' })),
  recommendation: Type.Optional(Type.String({ description: 'ask: what you recommend and why, in a few words.' })),
  options: Type.Optional(Type.Array(Type.String(), { description: 'ask: the choices, if it is a choice.' })),
  question: Type.Optional(Type.String({ description: 'resolve: the question id (q1, q2, …).' })),
  answer: Type.Optional(Type.String({ description: 'resolve: the user\'s answer, or why the question no longer applies.' })),
  ref: Type.Optional(Type.String({ description: 'link: a PR URL or number, branch, file path or URL.' })),
  label: Type.Optional(Type.String({ description: 'link: a short label, such as "PR #117".' })),
});
export type LedgerArgs = Static<typeof LEDGER_PARAMETERS>;
type WriteAction = Exclude<LedgerArgs['action'], 'list' | 'show'>;

/** The tool's arguments as a change, refusing what an action needs and lacks. */
export function toChange(args: LedgerArgs & { action: WriteAction }): Change {
  const thread = () => { if (!args.thread) throw new Error(`${args.action} needs a thread id.`); return args.thread; };
  switch (args.action) {
    case 'create': return { type: 'create', title: args.title ?? args.text ?? '', status: args.status, cwd: args.cwd };
    case 'status': if (!args.status) throw new Error('status needs a status.'); return { type: 'status', thread: thread(), status: args.status, note: args.text };
    case 'ask': return { type: 'ask', thread: thread(), text: args.text ?? '', recommendation: args.recommendation, options: args.options };
    case 'resolve': if (!args.question) throw new Error('resolve needs a question id.'); return { type: 'resolve', question: args.question, answer: args.answer ?? args.text ?? '' };
    case 'link': return { type: 'link', thread: thread(), ref: args.ref ?? '', label: args.label };
    case 'note': return { type: 'note', thread: thread(), text: args.text ?? '' };
    case 'close': return { type: 'close', thread: thread(), note: args.text };
  }
}

export const ledgerTool = (ledger: () => Ledger) => ({ name: 'ledger', label: 'Thread ledger',
  description: 'Read and keep current the ledger of open work: threads (t1, t2, …), each with a status, its subagents, links and open questions for the user. list and show read it; every other action returns the thread as it now stands. Subagent runs are recorded on their thread by spawn\'s thread field; you never log them yourself.',
  parameters: LEDGER_PARAMETERS,
  async execute(_id: string, args: LedgerArgs) {
    const l = ledger();
    if (args.action === 'list') return result(ledgerList(l.state()));
    if (args.action === 'show') {
      if (!args.thread) throw new Error('show needs a thread id.');
      const thread = l.thread(args.thread);
      if (!thread) throw new Error(`No ledger thread ${args.thread}. Threads: ${l.state().threads.map(t => t.id).join(', ') || 'none'}.`);
      return result(renderThread(thread, { full: true }));
    }
    // A question the user answered with /optchat answer is resolved already; resolving it again changes nothing and is no error.
    try { return result(renderThread(await l.apply(toChange(args as LedgerArgs & { action: WriteAction }), 'agent'))); }
    catch (error) { if (error instanceof AlreadyAnswered && error.question.answeredBy === 'user') return result(`${error.message}. Nothing changed.`); throw error; }
  },
});

// /optchat answer: the user answers an open question directly.

/** How long since `iso`, roughly: "45m", "13h", "2d 4h". */
export function waited(iso: string, now = new Date()) {
  const minutes = Math.floor((now.getTime() - Date.parse(iso)) / 60_000);
  if (minutes < 1) return 'under a minute';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d${hours % 24 ? ` ${hours % 24}h` : ''}`;
}
export interface Pending { thread: Thread; question: Question }
/** Every open question, those on threads waiting on the user first (status order), oldest first within a thread. Done threads
 * come last: close refuses an open question, but another writer's log may leave one. */
export function pendingQuestions(state: LedgerState): Pending[] {
  return [...notDone(state), ...state.threads.filter(t => t.status === 'done')].flatMap(thread => openQuestions(thread).map(question => ({ thread, question })));
}
const numberedOptions = (q: Question) => q.options?.length ? ` [${q.options.map((o, i) => `${i + 1} ${quote(o, 60)}`).join(' / ')}]` : '';
/** One open question as /optchat answer lists it: the thread, the wait, the question with numbered options, the command. */
export function pendingLine({ thread, question: q }: Pending, now = new Date()) {
  return `${q.id} · ${thread.id} ${quote(thread.title, 80)} · waiting ${waited(q.asked, now)}\n  ${quote(q.text, 300)}${numberedOptions(q)}${q.recommendation ? ` (rec: ${quote(q.recommendation, 120)})` : ''}\n  ${answerHint(q)} <answer>`;
}
/** What /optchat answer prints where there is no picker (RPC, print). */
export function answerList(state: LedgerState, now = new Date()) {
  const pending = pendingQuestions(state);
  return pending.length ? [`Open questions (${pending.length}):`, ...pending.map(p => pendingLine(p, now))].join('\n') : 'No open questions in the ledger.';
}
/** An answer typed as an option's label (any case) or, failing that, its number is that option; anything else is the answer as
 * typed. The label goes first: with options 3, 5 and 10, "3" is the option "3", not the third one. */
export function answerChoice(q: Question, text: string) {
  const options = q.options ?? [], trimmed = text.trim();
  const label = options.find(o => o.toLowerCase() === trimmed.toLowerCase());
  if (label !== undefined) return label;
  if (/^\d+$/.test(trimmed) && Number(trimmed) >= 1 && Number(trimmed) <= options.length) return options[Number(trimmed) - 1];
  return trimmed;
}
const answeredText = (q: Question) => `${q.id} was already answered by ${q.answeredBy === 'user' ? 'you' : who(q.answeredBy ?? 'agent')}: ${q.answer}`;
/** `/optchat answer <thread|question> [question id] <answer>` against the ledger: which question, and the answer to record.
 * Throws a plain error for unknown ids, a missing answer, or a question with its answer already. */
export function findAnswer(state: LedgerState, args: string): Pending & { answer: string } {
  const [, given = '', rest = ''] = /^\s*(\S*)\s*([^]*)$/.exec(args) ?? [], first = given.toLowerCase();
  const finish = (pending: Pending, text: string) => {
    if (!text.trim()) throw new Error(`Give the answer after the id: ${answerHint(pending.question)} <answer>`);
    return { ...pending, answer: answerChoice(pending.question, text) };
  };
  if (/^q\d+$/.test(first)) {
    const found = questionOf(state.threads, first);
    if (!found) throw new Error(`No question ${first} in the ledger.`);
    if (found.question.answered) throw new Error(`${answeredText(found.question)}.`);
    return finish(found, rest);
  }
  if (!/^t\d+$/.test(first)) throw new Error('Start with a thread id or question id: /optchat answer t3 <answer>, or /optchat answer alone to pick a question.');
  const thread = state.threads.find(t => t.id === first);
  if (!thread) throw new Error(`No ledger thread ${first}. Threads: ${state.threads.map(t => t.id).join(', ') || 'none'}.`);
  const open = openQuestions(thread);
  if (!open.length) {
    const last = thread.questions.at(-1);
    throw new Error(`${thread.id}${thread.status === 'done' ? ' is done and' : ''} has no open question.${last ? ` ${answeredText(last)}.` : ''}`);
  }
  const [, typed = '', text = ''] = /^(\S*)\s*([^]*)$/.exec(rest) ?? [], selector = typed.toLowerCase();
  if (/^q\d+$/.test(selector)) {
    const found = questionOf(state.threads, selector);
    if (!found) throw new Error(`No question ${selector} in the ledger.`);
    if (found.thread.id !== thread.id) throw new Error(`${selector} is not on ${thread.id}: it is on ${found.thread.id}.`);
    if (found.question.answered) throw new Error(`${answeredText(found.question)}.`);
    return finish(found, text);
  }
  if (open.length === 1) return finish({ thread, question: open[0] }, rest);
  // No number as a selector: "/optchat answer t2 2 weeks" is an answer, and a guess would record it on the wrong question.
  throw new Error(`${thread.id} has ${open.length} open questions (${open.map(q => `${q.id}: ${quote(q.text, 80)}`).join('; ')}). Name one: ${answerHint(open[0])} <answer>.`);
}
/** The user message /optchat answer sends: it names the thread, quotes the question, and says the ledger has it already. */
/** The last line of an /optchat answer message: what tells the agent the ledger has it. Only a message that still ends with it
 * reads back as an answer; one rewritten to say it was not recorded doesn't. */
const RECORDED = '(Recorded in the ledger as resolved by /optchat answer; no ledger resolve needed. Act on it.)';
export function answerMessage(thread: Thread, q: Question, answer: string) {
  return [`[ledger answer] My answer to ${q.id} on thread ${thread.id}${thread.status === 'done' ? ' (done)' : ''} "${quote(thread.title, 120)}":`,
    ...q.text.split('\n').map(line => `> ${line}`), answer, RECORDED].join('\n');
}
/** The question and answer an /optchat answer message carries, read back against the ledger: the header names the question and
 * its thread, its quoted lines must match that question's text, and it must end with the RECORDED line. Anything else (typed
 * input, a question the ledger lacks, a rewritten message) is undefined. */
export function parseAnswerMessage(state: LedgerState, text: string): { question: string; answer: string } | undefined {
  const head = /^\[ledger answer\] My answer to (q\d+) on thread (t\d+)[^\n]*:\n/.exec(text);
  if (!head || !text.endsWith(`\n${RECORDED}`)) return undefined;
  const found = questionOf(state.threads, head[1]);
  if (!found || found.thread.id !== head[2]) return undefined;
  const quoted = found.question.text.split('\n').map(line => `> ${line}\n`).join(''), body = text.slice(head[0].length, -RECORDED.length - 1);
  if (!body.startsWith(quoted) || body.length === quoted.length) return undefined;
  return { question: head[1], answer: body.slice(quoted.length) };
}
const notRecorded = (text: string, why: string) => `${text.slice(0, -RECORDED.length)}(Not recorded: ${why})`;
export type Settled = { outcome: 'none' | 'recorded' | 'already' | 'beaten' | 'failed'; text: string; question?: string; detail?: string };
/** Decides an /optchat answer message from the ledger alone, as it reaches the agent or is recovered into memory: records it
 * (as the user's) if its question is still open, and otherwise returns the text rewritten so it never says "Recorded" for an
 * answer the ledger doesn't hold. `text` is what the agent (or memory) should get; `detail` says why, for the user. */
export async function settleAnswer(ledger: Pick<Ledger, 'state' | 'apply'>, text: string): Promise<Settled> {
  const found = parseAnswerMessage(ledger.state(), text);
  if (!found) return { outcome: 'none', text };
  const { question } = found;
  const decided = (q: Question): Settled => clean(found.answer) === q.answer ? { outcome: 'already', text, question }
    : { outcome: 'beaten', question, detail: `${question} had already been answered by ${answeredBy(q, 'user')} (${q.answer})`,
      text: notRecorded(text, `${question} had already been answered by ${answeredBy(q, 'agent')}: ${q.answer}. That answer stands in the ledger; ask the user which one counts.`) };
  const current = questionOf(ledger.state().threads, question)!.question;
  if (current.answered) return decided(current);
  try { await ledger.apply({ type: 'resolve', ...found }, 'user'); return { outcome: 'recorded', text, question }; }
  catch (error) {
    if (error instanceof AlreadyAnswered) return decided(error.question);
    const why = error instanceof Error ? error.message : String(error);
    return { outcome: 'failed', question, detail: `the ledger could not record it (${why})`, text: notRecorded(text, `the ledger could not record it (${why}). Record it with ledger resolve ${question}.`) };
  }
}
/** Settles journaled /optchat answer messages that are recovered into memory (a quit or crash before the agent took them), so
 * memory and the ledger agree: open questions are resolved, and the rest come back in `rewrites` (journaled text → text to log). */
export async function recoverAnswers(ledger: Pick<Ledger, 'state' | 'apply'>, texts: Iterable<string>, warn: (text: string) => void = () => {}) {
  let resolved = 0;
  const rewrites = new Map<string, string>();
  for (const text of texts) {
    const settled = await settleAnswer(ledger, text);
    if (settled.outcome === 'recorded') resolved++;
    if (settled.text !== text) {
      rewrites.set(text, settled.text);
      const answer = parseAnswerMessage(ledger.state(), text)?.answer ?? text.slice(0, -RECORDED.length - 1).split('\n').at(-1);
      warn(`A recovered answer to ${settled.question} (${answer}) was not recorded: ${settled.detail}.`);
    }
  }
  return { resolved, rewrites };
}
/** Who answered a question, for the user ("you") or the agent ("the user"). */
export const answeredBy = (q: Question, to: 'user' | 'agent') => q.answeredBy === 'user' ? (to === 'user' ? 'you' : 'the user') : who(q.answeredBy ?? 'agent');
