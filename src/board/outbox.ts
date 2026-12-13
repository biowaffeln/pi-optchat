import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { record } from '../cache.ts';
import { lockPath, withLock } from '../locks.ts';
import { machineId } from '../machine.ts';
import { appendJson } from '../store.ts';
import { AlreadyAnswered, answerChoice, answerMessage, Ledger, parseEvents, pidAlive, type Thread } from '../ledger.ts';

// The board's outbox (docs/board.md): what the browser sent, recorded in the ledger once and delivered into one session once.
// One append-only file per profile, written under the profile's `board` lock. The ledger stays the source of truth for answers;
// this file only says which of them still has to reach a session, and which session took it.

const VERSION = 1;
/** How long an item waits for the session it is meant for before any session on the profile takes it. */
export const GRACE_MS = 15_000;

type Line =
  | { type: 'answer'; id: string; request: string; thread: string; question: string; answer: string; to?: string; toPid?: number; machine?: string }
  | { type: 'message'; id: string; request: string; thread: string; text: string; to?: string; toPid?: number; machine?: string }
  | { type: 'recorded'; id: string; message: string }
  | { type: 'void'; id: string; reason: string }
  | { type: 'claim'; id: string; branch: string; pid: number; machine?: string; found?: true };
type Stamped = Line & { v: number; at: string };

export interface Claim { branch: string; pid: number; machine?: string; found?: true; at: string }
/** One answer or message from the board, folded from its lines. `message`: the exact text a session gets, fixed when recorded. */
export interface Item {
  id: string; kind: 'answer' | 'message'; request: string; thread: string; at: string;
  question?: string; answer?: string; text?: string; to?: string; toPid?: number; machine?: string;
  recorded?: string; message?: string; void?: string; claims: Claim[];
}
export type ItemState = 'recording' | 'waiting' | 'delivered' | 'void';

const str = (v: unknown): v is string => typeof v === 'string';
const optStr = (v: unknown) => v === undefined || str(v);
const optPid = (v: unknown) => v === undefined || Number.isInteger(v) && (v as number) > 0;
function isLine(v: unknown): v is Stamped {
  if (!record(v) || v.v !== VERSION || !str(v.at) || !str(v.id)) return false;
  switch (v.type) {
    case 'answer': return str(v.request) && str(v.thread) && str(v.question) && str(v.answer) && optStr(v.to) && optPid(v.toPid) && optStr(v.machine);
    case 'message': return str(v.request) && str(v.thread) && str(v.text) && optStr(v.to) && optPid(v.toPid) && optStr(v.machine);
    case 'recorded': return str(v.message);
    case 'void': return str(v.reason);
    case 'claim': return str(v.branch) && Number.isInteger(v.pid) && optStr(v.machine) && (v.found === undefined || v.found === true);
    default: return false;
  }
}

export const outboxFile = (profile: string) => join(profile, 'board', 'outbox.jsonl');
const outboxLock = (profile: string) => lockPath(profile, 'board');

/** The outbox's items in order. A line cut off by a crash, or one this version doesn't know, is skipped, so a read while a
 * session appends never fails. */
export function readOutbox(profile: string): Item[] {
  let text = '';
  try { text = readFileSync(outboxFile(profile), 'utf8'); } catch { return []; }
  const items = new Map<string, Item>();
  for (const raw of text.split('\n')) {
    if (!raw.trim()) continue;
    let line: unknown; try { line = JSON.parse(raw); } catch { continue; }
    if (!isLine(line)) continue;
    if (line.type === 'answer' || line.type === 'message') {
      if (items.has(line.id)) continue;
      const { type, v: _v, ...rest } = line;
      items.set(line.id, { ...rest, kind: type, claims: [] });
      continue;
    }
    const item = items.get(line.id);
    if (!item) continue;
    if (line.type === 'recorded') { if (!item.recorded && !item.void) { item.recorded = line.at; item.message = line.message; } }
    else if (line.type === 'void') { if (!item.recorded && !item.void) item.void = line.reason; }
    else item.claims.push({ branch: line.branch, pid: line.pid, ...line.machine && { machine: line.machine }, ...line.found && { found: true }, at: line.at });
  }
  return [...items.values()];
}

/** Whether a process recorded on `machine` still runs. One on another computer can't be checked, so it counts as running. */
export const processAlive = (pid: number | undefined, machine: string | undefined, alive: (pid: number) => boolean = pidAlive) =>
  pid !== undefined && (machine !== undefined && machine !== machineId() ? true : alive(pid));
/** A claim that still stands: the session took it and is alive, or found it in memory already. One whose process is gone may
 * have died before sending it, so it doesn't count. */
const standing = (c: Claim, alive?: (pid: number) => boolean) => c.found || processAlive(c.pid, c.machine, alive);
export function itemState(item: Item): ItemState {
  if (item.void) return 'void';
  if (!item.recorded) return 'recording';
  // A claim whose session is gone without a later one still reads as delivered: it was most likely sent. The next session
  // checks its memory and sends it again only if it isn't there.
  return item.claims.length ? 'delivered' : 'waiting';
}

function append(profile: string, line: Line, now: Date) {
  mkdirSync(join(profile, 'board'), { recursive: true, mode: 0o700 });
  appendJson(outboxFile(profile), { v: VERSION, at: now.toISOString(), ...line });
}

export class BoardError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

/** The text a session gets for a board message: like an answer, it names the thread and says the ledger has it. */
export function boardMessage(thread: Thread, text: string) {
  return [`[board message] On thread ${thread.id}${thread.status === 'done' ? ' (done)' : ''} "${thread.title.replace(/\s+/g, ' ').trim()}":`, text,
    '(Sent from the OptChat board; it is in the thread\'s log already, as a note by the user.)'].join('\n');
}
const noteText = (text: string) => `board message: ${text}`;
const flat = (text: string) => text.replace(/\s+/g, ' ').trim();

/** Records an item whose intent is written: the answer as the user's `resolve` (what /optchat answer writes), a message as a
 * note, then `recorded` with the exact text to deliver; or `void` when the ledger refuses it. Call under the outbox lock. An
 * intent left by a crash is finished the same way: if the ledger has a matching user event from after the intent, that was
 * this one's write and it is only marked. */
async function finish(profile: string, ledger: Ledger, item: Item, now: () => Date) {
  const events = parseEvents(existsSync(ledger.log) ? readFileSync(ledger.log, 'utf8') : '');
  const state = ledger.state(), thread = state.threads.find(t => t.id === item.thread);
  const voided = (reason: string) => { append(profile, { type: 'void', id: item.id, reason }, now()); item.void = reason; };
  const recorded = (message: string) => { append(profile, { type: 'recorded', id: item.id, message }, now()); item.recorded = now().toISOString(); item.message = message; };
  if (!thread) return voided(`No ledger thread ${item.thread}.`);
  if (item.kind === 'answer') {
    const question = thread.questions.find(q => q.id === item.question);
    if (!question) return voided(`No question ${item.question} on ${item.thread}.`);
    const ours = events.some(e => e.type === 'resolve' && e.question === item.question && e.by === 'user' && e.answer === flat(item.answer!) && e.at >= item.at);
    if (!question.answered) {
      try { await ledger.apply({ type: 'resolve', question: question.id, answer: item.answer! }, 'user'); }
      catch (error) { if (error instanceof AlreadyAnswered) return voided(error.message); throw error; }
    } else if (!ours) return voided(`${question.id} was already answered by ${question.answeredBy === 'user' ? 'you' : `the ${question.answeredBy ?? 'agent'}`}: ${question.answer}`);
    const after = ledger.thread(thread.id) ?? thread;
    return recorded(answerMessage(after, question, flat(item.answer!)));
  }
  const ours = events.some(e => e.type === 'note' && e.thread === item.thread && e.by === 'user' && e.text === flat(noteText(item.text!)) && e.at >= item.at);
  if (!ours) await ledger.apply({ type: 'note', thread: thread.id, text: noteText(item.text!) }, 'user');
  return recorded(boardMessage(thread, item.text!));
}

export type Request =
  | { kind: 'answer'; request: string; question: string; answer: string }
  | { kind: 'message'; request: string; thread: string; text: string };
export interface Target { to?: string; toPid?: number }

/** What the server does with a POST: writes the intent, records it in the ledger, returns the item. A request id seen before
 * returns the first request's item (finishing it if a crash left it half done), so a retry never records twice. */
export async function submit(profile: string, request: Request, target: Target = {}, now = () => new Date()): Promise<Item> {
  if (!request.request.trim() || request.request.length > 200) throw new BoardError(400, 'A request id is required.');
  const ledger = new Ledger(profile, now);
  return withLock(outboxLock(profile), () => `board outbox write by PID ${process.pid}`, async () => {
    const seen = readOutbox(profile).find(i => i.request === request.request);
    if (seen) {
      if (seen.kind !== request.kind) throw new BoardError(409, `Request ${request.request} was used for another ${seen.kind}.`);
      if (!seen.recorded && !seen.void) await finish(profile, ledger, seen, now);
      if (seen.void) throw new BoardError(409, seen.void);
      return seen;
    }
    const state = ledger.state();
    let line: Line;
    if (request.kind === 'answer') {
      const thread = state.threads.find(t => t.questions.some(q => q.id === request.question));
      const question = thread?.questions.find(q => q.id === request.question);
      if (!thread || !question) throw new BoardError(404, `No question ${request.question} in the ledger.`);
      if (question.answered) throw new BoardError(409, `${question.id} was already answered by ${question.answeredBy === 'user' ? 'you' : `the ${question.answeredBy ?? 'agent'}`}: ${question.answer}`);
      const answer = answerChoice(question, request.answer);
      if (!answer.trim()) throw new BoardError(400, 'The answer is empty.');
      line = { type: 'answer', id: randomUUID(), request: request.request, thread: thread.id, question: question.id, answer, ...target.to && { to: target.to }, ...target.toPid && { toPid: target.toPid, machine: machineId() } };
    } else {
      const thread = state.threads.find(t => t.id === request.thread);
      if (!thread) throw new BoardError(404, `No ledger thread ${request.thread}.`);
      if (!request.text.trim()) throw new BoardError(400, 'The message is empty.');
      line = { type: 'message', id: randomUUID(), request: request.request, thread: thread.id, text: request.text.trim(), ...target.to && { to: target.to }, ...target.toPid && { toPid: target.toPid, machine: machineId() } };
    }
    append(profile, line, now());
    const item = readOutbox(profile).find(i => i.id === line.id)!;
    await finish(profile, ledger, item, now);
    if (item.void) throw new BoardError(409, item.void);
    return item;
  });
}

/** Finishes every intent a crash left without `recorded` or `void`, older than `age` ms. The server runs it when it starts. */
export async function repair(profile: string, age = 0, now = () => new Date()) {
  const stale = (i: Item) => !i.recorded && !i.void && now().getTime() - Date.parse(i.at) >= age;
  if (!readOutbox(profile).some(stale)) return 0;
  const ledger = new Ledger(profile, now);
  return withLock(outboxLock(profile), () => `board outbox repair by PID ${process.pid}`, async () => {
    let count = 0;
    for (const item of readOutbox(profile).filter(stale)) { await finish(profile, ledger, item, now); count++; }
    return count;
  });
}

export interface MailboxOptions {
  /** This session's branch id. */
  branch: string;
  /** Sends the text into the session (pi.sendUserMessage, steered). */
  deliver: (text: string) => void;
  /** Whether the session's memory has a user message with exactly this text. */
  has: (text: string) => boolean;
  /** Whether the session can take input now (not closing, importing or undoing). */
  ready: () => boolean;
  warn?: (text: string) => void;
  grace?: number;
  interval?: number;
  now?: () => Date;
  alive?: (pid: number) => boolean;
}

/** The session side: watches the outbox and delivers what is meant for this session (or for nobody alive), exactly once
 * across sessions, by claiming it under the outbox lock before sending it. */
export class Mailbox {
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private closed = false;
  constructor(private readonly profile: string, private readonly options: MailboxOptions) {}
  start() {
    const interval = this.options.interval ?? 500;
    this.timer = setInterval(() => { void this.tick(); }, interval);
    this.timer.unref();
    void this.tick();
    return this;
  }
  private tick() {
    if (this.running || this.closed) return this.running;
    this.running = this.check().catch(error => this.options.warn?.(`OptChat could not deliver from the board: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => { this.running = undefined; });
    return this.running;
  }
  private now() { return this.options.now?.() ?? new Date(); }
  private eligible(item: Item) {
    const { branch, grace = GRACE_MS, alive } = this.options;
    if (item.to === branch || !item.to) return true;
    if (!processAlive(item.toPid, item.machine, alive)) return true;
    return this.now().getTime() - Date.parse(item.recorded ?? item.at) >= grace;
  }
  private open(item: Item) {
    return !!item.recorded && !item.void && !item.claims.some(c => standing(c, this.options.alive));
  }
  /** One look at the outbox: a read of a small file, and usually nothing to do. */
  async check() {
    if (this.closed || !this.options.ready()) return;
    const items = readOutbox(this.profile), grace = this.options.grace ?? GRACE_MS;
    // Half-done intents (a server that died mid-write) are finished by whoever sees them first once they are old enough.
    if (items.some(i => !i.recorded && !i.void && this.now().getTime() - Date.parse(i.at) >= grace)) await repair(this.profile, grace, () => this.now());
    const wanted = readOutbox(this.profile).filter(i => this.open(i) && this.eligible(i));
    if (!wanted.length) return;
    const send: string[] = [];
    await withLock(outboxLock(this.profile), () => `board delivery by PID ${process.pid}`, () => {
      if (this.closed || !this.options.ready()) return;
      for (const item of readOutbox(this.profile).filter(i => this.open(i) && this.eligible(i))) {
        // A session that sent it and then died left it in memory (its branch is merged when the next one opens): claim only.
        const found = this.options.has(item.message!);
        append(this.profile, { type: 'claim', id: item.id, branch: this.options.branch, pid: process.pid, machine: machineId(), ...found && { found: true as const } }, this.now());
        if (!found) send.push(item.message!);
      }
    });
    for (const text of send) this.options.deliver(text);
  }
  async close() {
    this.closed = true;
    clearInterval(this.timer);
    await this.running;
  }
}
