import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { record } from './cache.ts';
import { lockPath, withLock } from './locks.ts';
import { atomicWrite } from './store.ts';
import { runStates, type RunState } from './runs.ts';
import { Type, type Static } from 'typebox';
import { StringEnum } from '@earendil-works/pi-ai';
import { result } from './tools.ts';
import { STATUS } from './prompts.ts';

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

export interface Question { id: string; text: string; recommendation?: string; options?: string[]; asked: string; answered?: string; answer?: string }
export interface Link { ref: string; label?: string }
export interface ThreadRun { id: string; title?: string; state: RunState; started: string; ended?: string }
export interface Thread {
  id: string; title: string; status: ThreadStatus; cwd?: string; created: string; updated: string;
  runs: ThreadRun[]; links: Link[]; questions: Question[]; log: { at: string; text: string }[];
}
export interface LedgerState { version: number; events: number; updated?: string; threads: Thread[] }

type Body =
  | { type: 'create'; title: string; status: ThreadStatus; cwd?: string }
  | { type: 'status'; status: ThreadStatus; note?: string }
  | { type: 'ask'; question: string; text: string; recommendation?: string; options?: string[] }
  | { type: 'resolve'; question: string; answer: string }
  | { type: 'link'; ref: string; label?: string }
  | { type: 'note'; text: string }
  | { type: 'run'; run: string; state: RunState; title?: string }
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
    case 'run': return str(value.run) && runStates.includes(value.state as RunState) && opt(value.title);
    case 'close': return opt(value.note);
    default: return false;
  }
}

/** Every well-formed event in a log's text, in order. A line cut off by a crash, or from a newer version, is skipped. */
export function parseEvents(text: string): LedgerEvent[] {
  return text.split('\n').flatMap(line => {
    if (!line.trim()) return [];
    try { const value: unknown = JSON.parse(line); return isEvent(value) ? [value] : []; } catch { return []; }
  });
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
export function fold(events: readonly LedgerEvent[]): LedgerState {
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
        question.answered = e.at; question.answer = e.answer;
      } else if (e.type === 'link') {
        const link = thread.links.find(l => l.ref === e.ref);
        if (link) { if (e.label) link.label = e.label; } else thread.links.push({ ref: e.ref, ...e.label && { label: e.label } });
      } else if (e.type === 'run') {
        const run = thread.runs.find(r => r.id === e.run);
        const ended = e.state === 'running' || e.state === 'paused' ? undefined : e.at;
        if (run) { run.state = e.state; if (e.title) run.title = e.title; if (e.state === 'running') run.started = e.at; if (ended) run.ended = ended; else delete run.ended; }
        else thread.runs.push({ id: e.run, ...e.title && { title: e.title }, state: e.state, started: e.at, ...ended && { ended } });
      }
    }
    thread.updated = e.at; updated = e.at;
    thread.log.push({ at: e.at, text: describe(e, thread) });
    if (thread.log.length > LOG_LINES) thread.log.splice(0, thread.log.length - LOG_LINES);
  }
  return { version: VERSION, events: events.length, ...updated && { updated }, threads: [...threads.values()] };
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
  | { type: 'run'; thread: string; run: string; state: RunState; title?: string }
  | { type: 'close'; thread: string; note?: string };

const clean = (text: string | undefined) => text?.replace(/\s+/g, ' ').trim() || undefined;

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
  private events() { return existsSync(this.log) ? parseEvents(readFileSync(this.log, 'utf8')) : []; }
  /** The current state, folded from the log; cached while the log's size and date stay the same. */
  state(): LedgerState {
    let stat; try { stat = statSync(this.log); } catch { return fold([]); }
    if (this.cache && this.cache.size === stat.size && this.cache.mtime === stat.mtimeMs) return this.cache.state;
    const state = fold(this.events());
    this.cache = { size: stat.size, mtime: stat.mtimeMs, state };
    return state;
  }
  thread(id: string) { return this.state().threads.find(t => t.id === id); }
  /** Throws unless every id names a thread, so a spawn with a typo fails before anything starts. */
  require(ids: Iterable<string>) {
    const known = new Set(this.state().threads.map(t => t.id)), missing = [...new Set(ids)].filter(id => !known.has(id));
    if (missing.length) throw new Error(`No ledger thread ${missing.join(', ')}. Create it with ledger first. Threads: ${[...known].join(', ') || 'none'}.`);
  }
  /** Applies one change and returns the thread it touched as it now stands. `by` says who made it. */
  apply(change: Change, by = 'agent'): Promise<Thread> {
    const next = this.queue.catch(() => {}).then(() => withLock(lockPath(this.profile, 'ledger'), () => `ledger write by PID ${process.pid}`, () => this.write(change, by)));
    this.queue = next;
    return next;
  }
  private write(change: Change, by: string): Thread {
    const events = this.events(), state = fold(events), at = this.now().toISOString();
    const find = (id: string) => { const t = state.threads.find(t => t.id === id); if (!t) throw new Error(`No ledger thread ${id}. Threads: ${state.threads.map(t => t.id).join(', ') || 'none'}.`); return t; };
    const need = (text: string | undefined, what: string) => { const value = clean(text); if (!value) throw new Error(`${what} is required.`); return value; };
    let event: LedgerEvent;
    const base = { v: VERSION, at, by };
    switch (change.type) {
      case 'create': {
        event = { ...base, thread: nextId('t', state.threads.map(t => t.id)), type: 'create', title: need(change.title, 'A title'), status: change.status ?? 'running', ...clean(change.cwd) && { cwd: clean(change.cwd) } };
        break;
      }
      case 'status': find(change.thread); event = { ...base, thread: change.thread, type: 'status', status: change.status, ...clean(change.note) && { note: clean(change.note) } }; break;
      case 'ask': {
        find(change.thread);
        const options = change.options?.map(o => clean(o)).filter((o): o is string => !!o);
        event = { ...base, thread: change.thread, type: 'ask', question: nextId('q', state.threads.flatMap(t => t.questions.map(q => q.id))), text: need(change.text, 'The question'),
          ...clean(change.recommendation) && { recommendation: clean(change.recommendation) }, ...options?.length && { options } };
        break;
      }
      case 'resolve': {
        const found = questionOf(state.threads, change.question);
        if (!found) throw new Error(`No question ${change.question}.`);
        if (found.question.answered) throw new Error(`${change.question} was already answered: ${found.question.answer}`);
        event = { ...base, thread: found.thread.id, type: 'resolve', question: change.question, answer: need(change.answer, 'The answer') };
        break;
      }
      case 'link': find(change.thread); event = { ...base, thread: change.thread, type: 'link', ref: need(change.ref, 'A ref'), ...clean(change.label) && { label: clean(change.label) } }; break;
      case 'note': find(change.thread); event = { ...base, thread: change.thread, type: 'note', text: need(change.text, 'The note') }; break;
      case 'run': find(change.thread); event = { ...base, thread: change.thread, type: 'run', run: change.run, state: change.state, ...clean(change.title) && { title: clean(change.title) } }; break;
      case 'close': find(change.thread); event = { ...base, thread: change.thread, type: 'close', ...clean(change.note) && { note: clean(change.note) } }; break;
    }
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    // A line a crash cut off is ended first, so this event starts a line of its own.
    const torn = existsSync(this.log) && !readFileSync(this.log, 'utf8').endsWith('\n') && statSync(this.log).size > 0;
    appendFileSync(this.log, `${torn ? '\n' : ''}${JSON.stringify(event)}\n`, { mode: 0o600 });
    const after = fold([...events, event]);
    atomicWrite(this.snapshot, JSON.stringify(after, null, 2) + '\n');
    return after.threads.find(t => t.id === event.thread)!;
  }
  /** Waits for this process's writes. */
  settle() { return this.queue.catch(() => {}); }
}

// Rendering, for the status message, the tool's answers and /optchat ledger.

const day = (iso: string, now: Date) => {
  const date = new Date(iso), time = date.toTimeString().slice(0, 5);
  return date.toDateString() === now.toDateString() ? time : `${date.toDateString().slice(4, 10)} ${time}`;
};
const quote = (text: string, max: number) => { const flat = text.replace(/\s+/g, ' ').trim(); return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat; };
const isLive = (run: ThreadRun) => run.state === 'running' || run.state === 'paused';
export const openQuestions = (thread: Thread) => thread.questions.filter(q => !q.answered);
const questionLine = (q: Question, max: number) => `${q.id}: ${quote(q.text, max)}${q.options?.length ? ` [${q.options.map(o => quote(o, 60)).join(' / ')}]` : ''}${q.recommendation ? ` (rec: ${quote(q.recommendation, max)})` : ''}`;

/** A thread in a few lines: head, live agents, links, open questions. `full` adds every run, answered questions and the log. */
export function renderThread(thread: Thread, { full = false, now = new Date() }: { full?: boolean; now?: Date } = {}) {
  const max = full ? 1000 : 200;
  const lines = [`${thread.id} · ${thread.status} · ${quote(thread.title, max)}${thread.cwd ? ` · ${thread.cwd}` : ''} (updated ${day(thread.updated, now)})`];
  const live = thread.runs.filter(isLive), ended = thread.runs.filter(r => !isLive(r));
  if (live.length) lines.push(`  agents: ${live.map(r => `${r.id} ${r.state}${r.title ? ` "${quote(r.title, 60)}"` : ''}`).join(', ')}`);
  if (ended.length) {
    const shown = full ? ended : ended.slice(-3);
    lines.push(`  ${full ? 'finished' : 'last finished'}: ${shown.map(r => `${r.id} ${r.state}${r.ended ? ` ${day(r.ended, now)}` : ''}${r.title ? ` "${quote(r.title, 60)}"` : ''}`).join(', ')}${shown.length < ended.length ? ` (+${ended.length - shown.length} earlier)` : ''}`);
  }
  if (thread.links.length) lines.push(`  links: ${thread.links.map(l => l.label ? `${l.label} ${l.ref}` : l.ref).join(', ')}`);
  for (const q of openQuestions(thread)) lines.push(`  open ${questionLine(q, max)}`);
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
const sorted = (threads: Thread[]) => [...threads].sort((a, b) => ORDER[a.status] - ORDER[b.status] || b.updated.localeCompare(a.updated));

/** Label of the ledger block in the status message (see AT_WORK). */
export const LEDGER_HEAD = `${STATUS} Ledger, every thread not done:`;
/** The ledger block that ends the main agent's request with new input: every thread not done, a few lines each. None if there is none. */
export function ledgerBlock(state: LedgerState, now = new Date()) {
  const open = sorted(state.threads.filter(t => t.status !== 'done'));
  if (!open.length) return undefined;
  return [LEDGER_HEAD, ...open.map(t => renderThread(t, { now }))].join('\n');
}
/** What /optchat ledger shows: open threads in full, then done ones as a count, or in full with `all`. */
export function ledgerReport(state: LedgerState, { all = false, now = new Date() }: { all?: boolean; now?: Date } = {}) {
  const open = sorted(state.threads.filter(t => t.status !== 'done')), done = state.threads.filter(t => t.status === 'done');
  if (!state.threads.length) return 'The ledger is empty: the agent adds a thread when it starts work that outlives a turn.';
  const parts = [open.length ? `Open threads (${open.length}):` : 'No open threads.', ...open.map(t => renderThread(t, { full: true, now }))];
  if (done.length) parts.push(all ? `Done (${done.length}):` : `${done.length} done thread${done.length === 1 ? '' : 's'} (/optchat ledger all shows them).`);
  if (all) parts.push(...done.map(t => renderThread(t, { full: true, now })));
  return parts.join('\n\n');
}

// The main agent's tool.

export const LEDGER_ACTIONS = ['create', 'status', 'ask', 'resolve', 'link', 'note', 'close'] as const;
export const LEDGER_PARAMETERS = Type.Object({
  action: StringEnum(LEDGER_ACTIONS, { description: 'create a thread; set its status; ask a question for the user; resolve one with their answer; add a link; add a note; close it (done).' }),
  thread: Type.Optional(Type.String({ description: 'Thread id (t1, t2, …). Needed by every action except create and resolve.' })),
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

/** The tool's arguments as a change, refusing what an action needs and lacks. */
export function toChange(args: LedgerArgs): Change {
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
  description: 'Keep the ledger of open work current: threads (t1, t2, …), each with a status, its subagents, links and open questions for the user. Returns the thread as it now stands. Subagent runs are recorded on their thread by spawn\'s thread field; you never log them yourself.',
  parameters: LEDGER_PARAMETERS,
  async execute(_id: string, args: LedgerArgs) {
    const thread = await ledger().apply(toChange(args), 'agent');
    return result(renderThread(thread));
  },
});
