// The board's markup side: turns the state from client.js into the page's templates. Plain on purpose; a new skin replaces
// skin.css, and this file only if it needs other markup.
import { answer, connect, message, subscribe } from './client.js';

const $ = (selector, root = document) => root.querySelector(selector);
const clone = id => document.getElementById(id).content.firstElementChild.cloneNode(true);
const text = (el, value) => { el.textContent = value ?? ''; return el; };
const ago = (iso, now) => {
  const m = Math.floor((Date.parse(now) - Date.parse(iso)) / 60000);
  return m < 1 ? 'just now' : m < 60 ? `${m}m ago` : m < 1440 ? `${Math.floor(m / 60)}h ago` : `${Math.floor(m / 1440)}d ago`;
};
const time = iso => new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

let selected = new URLSearchParams(location.hash.slice(1)).get('thread') ?? undefined;
let current;
const drafts = new Map();

function select(id) {
  selected = id;
  history.replaceState(null, '', id ? `#thread=${id}` : '#');
  render();
}

function card(thread, now) {
  const el = clone('card');
  el.dataset.thread = thread.id;
  if (thread.id === selected) el.setAttribute('aria-current', 'true');
  text($('.card-id', el), thread.id);
  text($('.card-title', el), thread.title);
  const open = thread.questions.filter(q => !q.answered);
  const live = thread.runs.filter(r => r.state === 'running' || r.state === 'paused');
  text($('.card-meta', el), open.length ? `waiting ${open[0].waiting} · ${open.length} question${open.length > 1 ? 's' : ''}`
    : `${live.length ? `${live.length} agent${live.length > 1 ? 's' : ''} · ` : ''}${ago(thread.updated, now)}${thread.status === 'parked' ? ' · parked' : ''}`);
  $('.card-open', el).addEventListener('click', () => select(thread.id));
  return el;
}

function question(thread, q) {
  const el = clone('question');
  el.dataset.question = q.id;
  text($('.question-text', el), `${q.id}: ${q.text}`);
  text($('.question-meta', el), `waiting ${q.waiting}${q.recommendation ? ` · recommended: ${q.recommendation}` : ''}`);
  const status = $('.form-status', el), area = $('textarea', el);
  area.value = drafts.get(q.id) ?? '';
  area.addEventListener('input', () => drafts.set(q.id, area.value));
  const send = async value => {
    for (const b of el.querySelectorAll('button')) b.disabled = true;
    text(status, 'Sending…');
    try {
      const res = await answer(q.id, value);
      drafts.delete(q.id);
      text(status, res.to ? `Recorded; going to session ${res.to}.` : 'Recorded; delivered when a session opens.');
    } catch (error) {
      text(status, error.message);
      for (const b of el.querySelectorAll('button')) b.disabled = false;
    }
  };
  for (const option of q.options) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'option';
    b.textContent = option === q.recommendation ? `${option} (recommended)` : option;
    b.addEventListener('click', () => send(option));
    $('.options', el).append(b);
  }
  el.addEventListener('submit', event => { event.preventDefault(); if (area.value.trim()) send(area.value); });
  return el;
}

function detail(thread, now) {
  const el = clone('detail');
  text($('.thread-id', el), `${thread.id} · ${thread.status}${thread.cwd ? ` · ${thread.cwd}` : ''}`);
  text($('.thread-title', el), thread.title);
  text($('.thread-meta', el), `updated ${ago(thread.updated, now)}`);
  $('.thread-close', el).addEventListener('click', () => select(undefined));
  const open = thread.questions.filter(q => !q.answered);
  $('.questions', el).hidden = !open.length;
  for (const q of open) $('.question-list', el).append(question(thread, q));
  $('.runs', el).hidden = !thread.runs.length;
  for (const r of thread.runs) {
    const li = document.createElement('li');
    li.dataset.state = r.state;
    li.textContent = `${r.id} ${r.state}${r.gone ? ' (its session is gone)' : ''}${r.title ? ` · ${r.title}` : ''}${r.ended ? ` · ended ${time(r.ended)}` : ''}`;
    $('.run-list', el).append(li);
  }
  $('.links', el).hidden = !thread.links.length;
  for (const l of thread.links) {
    const li = document.createElement('li');
    if (/^https?:\/\//.test(l.ref)) { const a = document.createElement('a'); a.href = l.ref; a.rel = 'noreferrer'; a.target = '_blank'; a.textContent = l.label ?? l.ref; li.append(a); }
    else li.textContent = l.label ? `${l.label} ${l.ref}` : l.ref;
    $('.link-list', el).append(li);
  }
  $('.outbox', el).hidden = !thread.outbox.length;
  for (const o of thread.outbox) {
    const li = document.createElement('li');
    li.dataset.state = o.state;
    li.textContent = `${time(o.at)} ${o.kind === 'answer' ? `answer to ${o.question}: ${o.answer}` : `message: ${o.text}`} · ${o.state}${o.by ? ` (session ${o.by})` : ''}${o.reason ? ` · ${o.reason}` : ''}`;
    $('.outbox-list', el).append(li);
  }
  for (const line of [...thread.log].reverse()) {
    const li = document.createElement('li');
    li.textContent = `${time(line.at)} ${line.text}`;
    $('.log-list', el).append(li);
  }
  const form = $('form.message', el), area = $('textarea', form), status = $('.form-status', form), key = `message:${thread.id}`;
  area.value = drafts.get(key) ?? '';
  area.addEventListener('input', () => drafts.set(key, area.value));
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!area.value.trim()) return;
    text(status, 'Sending…');
    try { const res = await message(thread.id, area.value); drafts.delete(key); area.value = ''; text(status, res.to ? `Sent to session ${res.to}.` : 'Recorded; delivered when a session opens.'); }
    catch (error) { text(status, error.message); }
  });
  return el;
}

function render() {
  if (!current?.state) return;
  const { state } = current;
  // Re-rendering while the user types would drop the caret; a change shows once they leave the field.
  if (document.activeElement?.matches?.('textarea')) { pending = true; return; }
  for (const column of document.querySelectorAll('[data-column]')) {
    const threads = state.threads.filter(t => t.column === column.dataset.column)
      .sort((a, b) => column.dataset.column === 'needs-you' ? oldestQuestion(a).localeCompare(oldestQuestion(b)) : b.updated.localeCompare(a.updated));
    text($('.count', column), String(threads.length));
    $('.cards', column).replaceChildren(...threads.map(t => card(t, state.now)));
  }
  const thread = state.threads.find(t => t.id === selected), pane = $('[data-slot="detail"]');
  pane.hidden = !thread;
  pane.replaceChildren(...thread ? [detail(thread, state.now)] : []);
}
const oldestQuestion = t => t.questions.filter(q => !q.answered).map(q => q.asked).sort()[0] ?? t.updated;
let pending = false;
document.addEventListener('focusout', () => setTimeout(() => { if (pending && !document.activeElement?.matches?.('textarea')) { pending = false; render(); } }));

subscribe(next => {
  current = next;
  text($('[data-slot="connection"]'), next.connection === 'live' ? 'Live' : next.connection === 'reconnecting' ? 'Reconnecting…' : 'Connecting…');
  document.body.dataset.connection = next.connection;
  if (next.state) text($('[data-slot="sessions"]'), next.state.sessions.length ? `${next.state.sessions.length} session${next.state.sessions.length > 1 ? 's' : ''} open` : 'No session open: answers wait until one opens');
  render();
});
connect();
