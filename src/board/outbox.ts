import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { record } from '../cache.ts';
import { lockPath, withLock } from '../locks.ts';
import { machineId } from '../machine.ts';
import { appendJson, atomicWrite } from '../store.ts';
import { statSync } from 'node:fs';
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
  | { type: 'claim'; id: string; branch: string; pid: number; machine?: string }
  | { type: 'delivered'; id: string; branch: string; pid: number }
  | { type: 'release'; id: string; branch: string; pid: number; reason: 'closed' | 'dropped' | 'failed' }
  | { type: 'undeliverable'; id: string; reason: string }
  | { type: 'retry'; id: string };
type Stamped = Line & { v: number; at: string };

export interface Claim { branch: string; pid: number; machine?: string; at: string }
/** One answer or message from the board, folded from its lines. `message`: the exact text a session gets, fixed when recorded. */
export interface Item {
  id: string; kind: 'answer' | 'message'; request: string; thread: string; at: string;
  question?: string; answer?: string; text?: string; to?: string; toPid?: number; machine?: string;
  recorded?: string; message?: string; void?: string; claims: Claim[];
  /** When it was in a session's chat, and which session: final, whatever happens to that session later. */
  delivered?: string; deliveredBy?: string;
  /** How many tries were lost: Pi took it and dropped it before it reached the chat, or sending it threw. */
  dropped: number;
  /** Set after DROP_LIMIT drops: no session tries again. The answer itself stays recorded in the ledger. */
  undeliverable?: string;
}
export type ItemState = 'recording' | 'waiting' | 'delivering' | 'delivered' | 'undeliverable' | 'void';
/** Drops after which an item is given up as undeliverable rather than sent again and again. */
export const DROP_LIMIT = 3;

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
    case 'claim': return str(v.branch) && Number.isInteger(v.pid) && optStr(v.machine);
    case 'delivered': return str(v.branch) && Number.isInteger(v.pid);
    case 'release': return str(v.branch) && Number.isInteger(v.pid) && (v.reason === 'closed' || v.reason === 'dropped' || v.reason === 'failed');
    case 'undeliverable': return str(v.reason);
    case 'retry': return true;
    default: return false;
  }
}

export const outboxFile = (profile: string) => join(profile, 'board', 'outbox.jsonl');
const outboxLock = (profile: string) => lockPath(profile, 'board');

/** The outbox's well-formed lines, in order. */
function readLines(profile: string): Stamped[] {
  let text = '';
  try { text = readFileSync(outboxFile(profile), 'utf8'); } catch { return []; }
  return text.split('\n').flatMap(raw => {
    if (!raw.trim()) return [];
    try { const line: unknown = JSON.parse(raw); return isLine(line) ? [line] : []; } catch { return []; }
  });
}
/** The outbox's items in order. A line cut off by a crash, or one this version doesn't know, is skipped, so a read while a
 * session appends never fails. */
export function readOutbox(profile: string): Item[] {
  const items = new Map<string, Item>();
  for (const line of readLines(profile)) {
    if (line.type === 'answer' || line.type === 'message') {
      if (items.has(line.id)) continue;
      const { type, v: _v, ...rest } = line;
      items.set(line.id, { ...rest, kind: type, claims: [], dropped: 0 });
      continue;
    }
    const item = items.get(line.id);
    if (!item) continue;
    if (line.type === 'recorded') { if (!item.recorded && !item.void) { item.recorded = line.at; item.message = line.message; } }
    else if (line.type === 'void') { if (!item.recorded && !item.void) item.void = line.reason; }
    else if (line.type === 'delivered') { if (!item.delivered) { item.delivered = line.at; item.deliveredBy = line.branch; } }
    else if (line.type === 'undeliverable') { if (!item.delivered) item.undeliverable ??= line.reason; }
    else if (line.type === 'retry') { if (item.undeliverable) { item.undeliverable = undefined; item.dropped = 0; } }
    else if (line.type === 'release') {
      // A session that let go of its claim: it quit before the message reached the chat, Pi dropped it, or sending failed.
      item.claims = item.claims.filter(c => !(c.branch === line.branch && c.pid === line.pid));
      if (line.reason !== 'closed') item.dropped++;
    }
    else item.claims.push({ branch: line.branch, pid: line.pid, ...line.machine && { machine: line.machine }, at: line.at });
  }
  return [...items.values()];
}

/** Whether a process recorded on `machine` still runs. One on another computer can't be checked, so it counts as running. */
export const processAlive = (pid: number | undefined, machine: string | undefined, alive: (pid: number) => boolean = pidAlive) =>
  pid !== undefined && (machine !== undefined && machine !== machineId() ? true : alive(pid));
/** A claim without a delivery is a session in the middle of sending it, waiting for the message to reach its chat; one whose
 * process is gone died before that, so another session may take it over. A delivery, once logged, is final. */
const standing = (c: Claim, alive?: (pid: number) => boolean) => processAlive(c.pid, c.machine, alive);
export function itemState(item: Item, alive?: (pid: number) => boolean): ItemState {
  if (item.void) return 'void';
  if (!item.recorded) return 'recording';
  if (item.delivered) return 'delivered';
  if (item.undeliverable) return 'undeliverable';
  return item.claims.some(c => standing(c, alive)) ? 'delivering' : 'waiting';
}
const finished = (i: Item) => !!(i.delivered || i.void || i.undeliverable);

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

/** Whether the ledger holds this item's own write: the user's resolve or note with its text, made after the intent. */
function inLedger(ledger: Ledger, item: Item) {
  let events: ReturnType<typeof parseEvents> = [];
  try { events = parseEvents(readFileSync(ledger.log, 'utf8')); } catch { return false; }
  if (item.kind === 'answer') return events.some(e => e.type === 'resolve' && e.question === item.question && e.by === 'user' && e.answer === flat(item.answer!) && e.at >= item.at);
  return events.some(e => e.type === 'note' && e.thread === item.thread && e.by === 'user' && e.text === flat(noteText(item.text!)) && e.at >= item.at);
}
/** Marks an undeliverable item for another round of tries (POST /api/retry). False when there is no such item, or it is not
 * undeliverable. */
export function retryItem(profile: string, id: string, now = () => new Date()) {
  return withLock(outboxLock(profile), () => `board retry by PID ${process.pid}`, () => {
    const item = readOutbox(profile).find(i => i.id === id);
    if (!item?.undeliverable) return false;
    append(profile, { type: 'retry', id }, now());
    return true;
  });
}

/** Records an item whose intent is written: the answer as the user's `resolve`, a message as a
 * note, then `recorded` with the exact text to deliver; or `void` when the ledger refuses it. Call under the outbox lock. An
 * intent left by a crash is finished the same way: if the ledger has a matching user event from after the intent, that was
 * this one's write and it is only marked. */
async function finish(profile: string, ledger: Ledger, item: Item, now: () => Date = () => new Date()) {
  const events = parseEvents(existsSync(ledger.log) ? readFileSync(ledger.log, 'utf8') : '');
  const state = ledger.state(), thread = state.threads.find(t => t.id === item.thread);
  const voided = (reason: string) => { append(profile, { type: 'void', id: item.id, reason }, now()); item.void = reason; };
  const recorded = (message: string) => { append(profile, { type: 'recorded', id: item.id, message }, now()); item.recorded = now().toISOString(); item.message = message; };
  if (!thread) return voided(`No ledger thread ${item.thread}.`);
  if (item.kind === 'answer') {
    const question = thread.questions.find(q => q.id === item.question);
    if (!question) return voided(`No question ${item.question} on ${item.thread}.`);
    // The user's resolve with this text, written after the intent, is this item's own write, unless another item for the same
    // question is recorded already: that one made it (this intent was left behind by a failed write, then answered again).
    const taken = readOutbox(profile).some(i => i.id !== item.id && i.kind === 'answer' && i.question === item.question && i.recorded);
    const ours = !taken && events.some(e => e.type === 'resolve' && e.question === item.question && e.by === 'user' && e.answer === flat(item.answer!) && e.at >= item.at);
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
      if (!sameBody(seen, request, ledger)) throw new BoardError(409, `Request id ${request.request} was already used for something else.`);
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
    try { await finish(profile, ledger, item, now); }
    catch (error) {
      // The ledger write failed (a full disk, a lock that timed out). If the event landed anyway (a failure after the append),
      // the item is finished as recorded, as a crash there would be. Otherwise the intent is voided now, so nothing can
      // deliver it later, and the question stays open for another try.
      try { await finish(profile, new Ledger(profile, now), item, now); } catch { /* still failing */ }
      if (item.recorded) return item;
      if (item.void) throw new BoardError(409, item.void);
      // The ledger has it but the outbox could not say so: never voided (that would drop a recorded answer), and the intent is
      // finished by the next repair, which marks it recorded and lets a session deliver it.
      if (inLedger(new Ledger(profile, now), item)) return item;
      const reason = `The ledger could not record it: ${error instanceof Error ? error.message : String(error)}`;
      append(profile, { type: 'void', id: item.id, reason }, now());
      throw new BoardError(500, `${reason}. Nothing was recorded; try again.`);
    }
    // Delivered and refused items only serve the page's history and retries; past COMPACT_AT they are trimmed.
    compactLocked(profile, COMPACT_KEEP, COMPACT_AT);
    if (item.void) throw new BoardError(409, item.void);
    return item;
  });
}
/** Whether a request repeats the one an item came from, so it is a retry rather than a reused id. */
function sameBody(item: Item, request: Request, ledger: Ledger) {
  if (item.kind !== request.kind) return false;
  if (request.kind === 'message') return item.thread === request.thread && item.text === request.text.trim();
  if (item.question !== request.question) return false;
  const question = ledger.state().threads.flatMap(t => t.questions).find(q => q.id === request.question);
  return item.answer === request.answer || item.answer === (question ? answerChoice(question, request.answer) : request.answer.trim());
}

/** How many finished items compaction keeps (the newest), and how many trigger it. */
export const COMPACT_KEEP = 200, COMPACT_AT = 400;
/** Rewrites the outbox without its oldest finished items beyond `keep`, when there are more than `at`. Items still on their way
 * are always kept. Call under the outbox lock: the rewrite is atomic, so readers without it see the old file or the new one. */
function compactLocked(profile: string, keep: number, at: number) {
  const items = readOutbox(profile), done = items.filter(finished);
  if (done.length <= at) return 0;
  const drop = new Set(done.slice(0, done.length - keep).map(i => i.id));
  const kept = readLines(profile).filter(l => !drop.has(l.id));
  atomicWrite(outboxFile(profile), kept.map(l => JSON.stringify(l) + '\n').join(''));
  return drop.size;
}
/** Trims finished items down to the newest `keep`. Returns how many it removed. */
export function compact(profile: string, { keep = COMPACT_KEEP } = {}) {
  return withLock(outboxLock(profile), () => `board outbox compaction by PID ${process.pid}`, () => compactLocked(profile, keep, keep));
}
/** Finishes one item's intent (exported for tests). */
export const finishItem = (profile: string, ledger: Ledger, item: Item) => finish(profile, ledger, item);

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

/** What `deliver` says happened to a message: it reached the session's chat, or Pi dropped it before it did. */
export type Delivery = 'arrived' | 'dropped';

export interface MailboxOptions {
  /** This session's branch id. */
  branch: string;
  /** Sends the text into the session (pi.sendUserMessage, steered). It may settle 'dropped' when Pi let go of it, or
   * 'arrived'; returning nothing means it is in the chat already. Otherwise the mailbox waits for `arrived(text)`. Throwing
   * means it was never sent. `signal` aborts once the mailbox stops waiting, so the caller can drop its own watch. */
  deliver: (text: string, signal: AbortSignal) => void | Delivery | Promise<Delivery>;
  /** Whether the session can take input now (not closing, importing or undoing). */
  ready: () => boolean;
  warn?: (text: string) => void;
  grace?: number;
  interval?: number;
  now?: () => Date;
  alive?: (pid: number) => boolean;
  /** How long this session waits before trying again an item whose try was lost: doubles per lost try from this. */
  backoff?: number;
}

/** The session side: watches the outbox and delivers what is meant for this session (or for nobody alive), exactly once
 * across sessions. One item at a time: it is claimed under the outbox lock, sent, and logged `delivered` only once it is in
 * the chat, so the next one is sent after the previous one really went in. A claim this session gives up (it closes first,
 * Pi drops the message, or sending throws) is released, and the item goes to the next session that looks. */
export class Mailbox {
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private closed = false;
  private stop!: () => void;
  private readonly stopped = new Promise<'closed'>(resolve => { this.stop = () => resolve('closed'); });
  /** Items this session lost a try of, and when it may try them again. */
  private readonly retryAt = new Map<string, number>();
  /** Items this session sent whose copy has not reached its chat yet, by text, oldest first; and how many copies arrived. */
  private readonly sent = new Map<string, string[]>();
  private readonly got = new Map<string, number>();
  /** The item being waited for now. */
  private waiting?: { id: string; arrive: () => void };
  constructor(private readonly profile: string, private readonly options: MailboxOptions) {}
  start() {
    // A new session gives items earlier sessions gave up on another round of tries.
    void this.revive().catch(() => {}).finally(() => { void this.tick(); });
    const interval = this.options.interval ?? 500;
    this.timer = setInterval(() => { void this.tick(); }, interval);
    this.timer.unref();
    return this;
  }
  private async revive() {
    if (!this.items().some(i => i.undeliverable)) return;
    await withLock(outboxLock(this.profile), () => `board retry by PID ${process.pid}`, () => {
      for (const item of readOutbox(this.profile).filter(i => i.undeliverable)) append(this.profile, { type: 'retry', id: item.id }, this.now());
    });
  }
  private tick() {
    if (this.running || this.closed) return this.running;
    this.running = this.check().catch(error => this.options.warn?.(`OptChat could not deliver from the board: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => { this.running = undefined; });
    return this.running;
  }
  private now() { return this.options.now?.() ?? new Date(); }
  private eligible(item: Item, items: Item[]) {
    const { branch, grace = GRACE_MS, alive } = this.options;
    if ((this.retryAt.get(item.id) ?? 0) > this.now().getTime()) return false;
    if (item.to === branch || !item.to) return true;
    if (!processAlive(item.toPid, item.machine, alive)) return true;
    // The session it is meant for is alive and busy delivering another item: it takes this one next. The grace fallback is
    // for a session that never claims (an older OptChat), not for one working through its queue.
    if (items.some(i => i.id !== item.id && !i.delivered && i.claims.some(c => c.branch === item.to && standing(c, alive)))) return false;
    return this.now().getTime() - Date.parse(item.recorded ?? item.at) >= grace;
  }
  private open(item: Item) {
    return !!item.recorded && !item.void && !item.delivered && !item.undeliverable && !item.claims.some(c => standing(c, this.options.alive));
  }
  /** The outbox, read again only when the file changed (size, date or inode, since compaction replaces it). */
  private cached?: { key: string; items: Item[] };
  private items() {
    let key = 'none';
    try { const s = statSync(outboxFile(this.profile)); key = `${s.size}:${s.mtimeMs}:${s.ino}`; } catch { /* no outbox yet */ }
    if (this.cached?.key !== key) this.cached = { key, items: key === 'none' ? [] : readOutbox(this.profile) };
    return this.cached.items;
  }
  private log(line: Line) { return withLock(outboxLock(this.profile), () => `board delivery by PID ${process.pid}`, () => append(this.profile, line, this.now())); }
  /** A user message reached this session's chat: 'board' when it is the copy of an item this session sent (the one being
   * waited for, or one whose try was given up and that landed late, which is then logged delivered), 'duplicate' when every
   * item sent with that text has arrived already (an old steer Pi kept after an abort, sent again), else undefined. */
  arrived(text: string): 'board' | 'duplicate' | undefined {
    const ids = this.sent.get(text);
    if (ids?.length) {
      const id = ids.shift()!;
      if (!ids.length) this.sent.delete(text);
      this.got.set(text, (this.got.get(text) ?? 0) + 1);
      if (this.waiting?.id === id) this.waiting.arrive();
      else void this.landed(id).catch(error => this.options.warn?.(`OptChat could not note a board delivery: ${error instanceof Error ? error.message : String(error)}`));
      return 'board';
    }
    return this.got.has(text) ? 'duplicate' : undefined;
  }
  /** A copy whose try was given up landed after all: logged delivered, so no session sends it again. */
  private async landed(id: string) {
    this.retryAt.delete(id);
    await withLock(outboxLock(this.profile), () => `board delivery by PID ${process.pid}`, () => {
      const item = readOutbox(this.profile).find(i => i.id === id);
      if (item && !item.delivered) append(this.profile, { type: 'delivered', id, branch: this.options.branch, pid: process.pid }, this.now());
    });
  }
  /** One look at the outbox (a stat, and a read only when it changed), then at most one item sent and waited for. */
  async check() {
    if (this.closed || !this.options.ready()) return;
    const grace = this.options.grace ?? GRACE_MS;
    // Half-done intents (a server that died mid-write) are finished by whoever sees them first once they are old enough.
    if (this.items().some(i => !i.recorded && !i.void && this.now().getTime() - Date.parse(i.at) >= grace)) await repair(this.profile, grace, () => this.now());
    const seen = this.items();
    if (!seen.some(i => this.open(i) && this.eligible(i, seen))) return;
    // Claimed under the lock after a fresh read, so two sessions never both take it; sent outside it, since the wait for the
    // chat can last a whole turn.
    const item = await withLock(outboxLock(this.profile), () => `board delivery by PID ${process.pid}`, () => {
      if (this.closed || !this.options.ready()) return undefined;
      const all = readOutbox(this.profile), next = all.find(i => this.open(i) && this.eligible(i, all));
      if (next) append(this.profile, { type: 'claim', id: next.id, branch: this.options.branch, pid: process.pid, machine: machineId() }, this.now());
      return next;
    });
    if (!item) return;
    const mine = { id: item.id, branch: this.options.branch, pid: process.pid }, text = item.message!;
    const ids = this.sent.get(text) ?? [];
    if (!ids.includes(item.id)) this.sent.set(text, [...ids, item.id]);
    const arrival = new Promise<'arrived'>(resolve => { this.waiting = { id: item.id, arrive: () => resolve('arrived') }; });
    const watch = new AbortController();
    let outcome: Delivery | 'closed';
    try {
      const result = this.options.deliver(text, watch.signal);
      // Nothing returned: it is in the chat already (a deliver that adds it directly).
      if (result === undefined || result === 'arrived') this.arrived(text);
      outcome = await Promise.race([arrival, Promise.resolve(result).then(r => r ?? 'arrived'), this.stopped]);
    } catch (error) {
      await this.lost(item, 'failed');
      throw error;
    } finally { watch.abort(); this.waiting = undefined; }
    if (outcome === 'arrived') return this.log({ type: 'delivered', ...mine });
    if (outcome === 'closed') return this.log({ type: 'release', ...mine, reason: 'closed' });
    await this.lost(item, 'dropped');
  }
  /** A try that was lost: released, tried again after a backoff, and given up after DROP_LIMIT lost tries (the answer itself
   * stays in the ledger). A copy that lands later is still logged delivered (`arrived`). */
  private async lost(item: Item, reason: 'dropped' | 'failed') {
    const tries = item.dropped + 1, backoff = this.options.backoff ?? 5000;
    await this.log({ type: 'release', id: item.id, branch: this.options.branch, pid: process.pid, reason });
    if (tries >= DROP_LIMIT) {
      await this.log({ type: 'undeliverable', id: item.id, reason: `${reason === 'dropped' ? 'Pi dropped it' : 'sending it failed'} ${tries} times before it reached the chat` });
      this.options.warn?.(`A board ${item.kind} for ${item.thread} could not be delivered after ${tries} tries.${item.kind === 'answer' ? ' It is recorded in the ledger; tell the agent in chat, or try again from the board.' : ''}`);
    } else this.retryAt.set(item.id, this.now().getTime() + backoff * 2 ** (tries - 1));
  }
  /** Stops looking. An item sent but not yet in the chat is released, so the next session sends it again. */
  async close() {
    this.closed = true;
    clearInterval(this.timer);
    this.stop();
    await this.running;
  }
}
