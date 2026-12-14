// The board's data side (docs/board.md): the token, the live state from the event stream, and the two write calls. No DOM
// here beyond reading the token, so a new skin can keep this file as it is.

const token = document.querySelector('meta[name="board-token"]')?.content ?? '';
const listeners = new Set();
let state, connection = 'connecting';

const emit = () => { for (const listener of listeners) listener({ state, connection }); };
/** Calls `listener({ state, connection })` now and on every change. Returns the unsubscribe. */
export function subscribe(listener) { listeners.add(listener); listener({ state, connection }); return () => listeners.delete(listener); }

/** Opens the event stream. When it drops, checks whether the token still works: a board that moved to another session has a
 * new token, and only a reload gets it. */
export function connect() {
  const source = new EventSource(`/api/events?token=${encodeURIComponent(token)}`);
  source.addEventListener('state', event => { state = JSON.parse(event.data); connection = 'live'; emit(); });
  source.addEventListener('error', async () => {
    connection = 'reconnecting'; emit();
    try {
      const res = await fetch('/api/state', { headers: { 'x-board-token': token } });
      if (res.status === 403) location.reload();
    } catch { /* the server is down: EventSource keeps retrying */ }
  });
  return source;
}

async function post(path, body) {
  const request = crypto.randomUUID();
  // A retry sends the same request id, so an answer whose reply was lost is never recorded twice.
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-board-token': token }, body: JSON.stringify({ ...body, request }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw Object.assign(new Error(data.error ?? `HTTP ${res.status}`), { final: true });
      return data;
    } catch (error) {
      if (error.final || attempt >= 2) throw error;
      await new Promise(done => setTimeout(done, 500 * (attempt + 1)));
    }
  }
}
/** Answers question `question` (an option's label or free text). Resolves to `{ id, thread, to? }`. */
export const answer = (question, text) => post('/api/answer', { question, answer: text });
/** Sends a plain message to a thread's session. */
export const message = (thread, text) => post('/api/message', { thread, text });
/** Gives an item that could not be delivered another round of tries. */
export const retry = id => post('/api/retry', { id });
