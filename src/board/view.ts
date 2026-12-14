import { openQuestions, pidAlive, seenRun, waited, type LedgerState, type Thread } from '../ledger.ts';
import { itemState, type Item } from './outbox.ts';

// What GET /api/state returns (docs/board.md): the ledger as the page needs it, with runs checked for dead sessions, waits
// worked out, and the board's own answers and messages per thread. Pure, so the page and tests see the same shape.

export type Column = 'running' | 'needs-you' | 'in-review' | 'done';
export interface Session { id: string; pid?: number; cwd?: string; created?: string; working?: boolean }

/** A needs-user thread whose questions the user has all answered since that status was set: its agent has the answer and owes
 * the next status, so the thread no longer waits on the user. Read from the log (the last status line, then a resolve after
 * it); a status line that fell off the capped log counts as older than any answer. */
export function awaitingAgent(thread: Thread) {
  if (thread.status !== 'needs-user' || openQuestions(thread).length) return false;
  const lastStatus = thread.log.findLastIndex(l => l.status !== undefined);
  return thread.log.slice(lastStatus + 1).some(l => l.type === 'resolve');
}

/** A thread with an open question needs the user whatever its status says, and so does a needs-user one, until the user has
 * answered (then it shows as running, waiting for its agent); parked threads sit with the done ones. */
export function column(thread: Thread): Column {
  if (openQuestions(thread).length) return 'needs-you';
  if (thread.status === 'needs-user') return awaitingAgent(thread) ? 'running' : 'needs-you';
  if (thread.status === 'in-review') return 'in-review';
  if (thread.status === 'running') return 'running';
  return 'done';
}

export function boardView(profile: string, state: LedgerState, outbox: Item[], sessions: Session[], { now = new Date(), alive = pidAlive }: { now?: Date; alive?: (pid: number) => boolean } = {}) {
  const live = new Set(sessions.map(s => s.id));
  return {
    profile, now: now.toISOString(), sessions,
    threads: state.threads.map(t => ({
      id: t.id, title: t.title, status: t.status, column: column(t), ...awaitingAgent(t) && { awaitingAgent: true as const }, ...t.cwd && { cwd: t.cwd }, created: t.created, updated: t.updated,
      questions: t.questions.map(q => ({ ...q, options: q.options ?? [], ...!q.answered && { waiting: waited(q.asked, now) } })),
      runs: t.runs.map(r => seenRun(r, alive)),
      links: t.links, log: t.log,
      outbox: outbox.filter(i => i.thread === t.id).map(i => ({
        id: i.id, kind: i.kind, at: i.at, state: itemState(i, alive), ...i.question && { question: i.question },
        ...i.kind === 'answer' ? { answer: i.answer } : { text: i.text },
        ...i.to && { to: i.to, toLive: live.has(i.to) }, ...i.deliveredBy ? { by: i.deliveredBy } : i.claims.length ? { by: i.claims.at(-1)!.branch } : {}, ...i.void && { reason: i.void },
      })),
    })),
  };
}
export type BoardView = ReturnType<typeof boardView>;
