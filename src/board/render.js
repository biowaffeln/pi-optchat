// The board's markup side: turns the state from client.js into the page. client.js (data) and the server stay as they are; this
// file and skin.css are the look. Everything shown comes from GET /api/state; what the page keeps itself (the open thread, the
// pane width, which option is picked, drafts, when you last looked at a thread) lives in the URL hash and localStorage.
import { answer, connect, message, retry, subscribe } from './client.js';

const $ = (selector, root = document) => root.querySelector(selector);
const h = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const profile = $('meta[name="board-profile"]')?.content ?? '';
const mac = /Mac|iPhone|iPad/.test(navigator.platform);
const SEND_KEY = mac ? '⌘↵' : 'Ctrl ↵';
const local = {
  get(key, fallback) { try { const v = localStorage.getItem(`optchat-board:${profile}:${key}`); return v === null ? fallback : JSON.parse(v); } catch { return fallback; } },
  set(key, value) { try { localStorage.setItem(`optchat-board:${profile}:${key}`, JSON.stringify(value)); } catch { /* private window */ } },
};

// ---- words and times ----
const COLUMNS = [['needs-you', 'Needs you'], ['running', 'Running'], ['in-review', 'In review'], ['done', 'Done']];
const BOARD_ORDER = ['running', 'needs-you', 'in-review', 'done'];
const label = column => COLUMNS.find(c => c[0] === column)[1];
const ICON_OF_COLUMN = { running: 'running', 'needs-you': 'needs', 'in-review': 'review', done: 'done' };
const ICON_OF_STATUS = { running: 'running', 'needs-user': 'needs', 'in-review': 'review', done: 'done', parked: 'done' };
const STATUS_LABEL = { running: 'Running', 'needs-user': 'Needs you', 'in-review': 'In review', done: 'Done', parked: 'Parked' };
const minutes = (iso, now) => Math.max(0, Math.floor((Date.parse(now) - Date.parse(iso)) / 60000));
const span = m => m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d`;
const ago = (iso, now) => { const m = minutes(iso, now); return m < 1 ? 'just now' : `${span(m)} ago`; };
const stamp = (iso, now) => {
  const d = new Date(iso), days = (Date.parse(now) - d.getTime()) / 86400000;
  const clock = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (days < 6) return `${d.toLocaleDateString([], { weekday: 'short' })} ${clock}`;
  return d.toLocaleDateString([], { day: 'numeric', month: 'short', ...days > 300 && { year: 'numeric' } });
};
const folder = cwd => cwd ? cwd.replace(/[\\/]+$/, '').split(/[\\/]/).pop() : '';
const openOf = t => t.questions.filter(q => !q.answered);
const oldestAsk = t => openOf(t).map(q => q.asked).sort()[0];
const liveRun = r => (r.state === 'running' || r.state === 'paused') && !r.gone;
const lostRun = r => r.gone || r.state === 'interrupted';
/** A link that names a pull request: `#117`, a label like that, or a GitHub-style /pull/117 URL. */
const prNumber = l => /\/pull\/(\d+)/.exec(l.ref)?.[1] ?? /^#(\d+)$/.exec(l.ref)?.[1] ?? /^#?(\d+)$/.exec(l.label ?? '')?.[1];

const RING = '<circle cx="7" cy="7" r="5.75" fill="none" stroke="currentColor" stroke-width="1.5"/>';
const ST = {
  running: `<svg viewBox="0 0 14 14">${RING}<path d="M7 3.5a3.5 3.5 0 0 1 0 7z" fill="currentColor"/></svg>`,
  needs: `<svg viewBox="0 0 14 14">${RING}<circle cx="7" cy="7" r="2.4" fill="currentColor"/></svg>`,
  review: `<svg viewBox="0 0 14 14">${RING}<path d="M7 3.5a3.5 3.5 0 1 1-3.5 3.5H7z" fill="currentColor"/></svg>`,
  done: `<svg viewBox="0 0 14 14"><circle cx="7" cy="7" r="6.5" fill="currentColor"/><path class="ck" d="m4.4 7.2 1.8 1.8 3.4-3.7"/></svg>`,
  gone: `<svg viewBox="0 0 14 14">${RING}<path d="M4.5 7h5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>`,
};
const st = s => `<span class="st" data-s="${s}" aria-hidden="true">${ST[s]}</span>`;
const icon = {
  expand: '<svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg>',
  collapse: '<svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7"/></svg>',
  close: '<svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>',
  send: '<svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5M5 12l7-7 7 7"/></svg>',
  pr: '<svg class="i" viewBox="0 0 24 24" aria-hidden="true"><circle cx="6" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="18" r="2.5"/><path d="M6 8.5v7M18 15.5V9a3 3 0 0 0-3-3h-4"/></svg>',
  link: '<svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/></svg>',
  sent: '<svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12h12M12 6l6 6-6 6"/></svg>',
};

// ---- page state ----
const hash = new URLSearchParams(location.hash.slice(1));
let selected = hash.get('thread') ?? undefined, wide = hash.get('wide') === '1';
let current;
const choices = new Map(), drafts = new Map(), notes = new Map();
/** When you last looked at each thread (the newest log line you saw), and the value it had when the open thread was opened,
 * which is where its "since you last looked" line stays while it is open. */
const seen = local.get('seen', {});
let seenAtOpen = selected ? seen[selected] : undefined;

function remember(id) {
  const thread = current?.state?.threads.find(t => t.id === id), last = thread?.log.at(-1)?.at;
  if (!last) return;
  seen[id] = last; local.set('seen', seen);
}
function select(id) {
  if (id !== selected) { if (selected) remember(selected); seenAtOpen = id ? seen[id] : undefined; }
  selected = id;
  if (!id) wide = false;
  history.replaceState(null, '', id ? `#thread=${encodeURIComponent(id)}${wide ? '&wide=1' : ''}` : location.pathname);
  render({ force: true, top: true });
}
function setWide(value) { wide = value && !!selected; select(selected); }
addEventListener('pagehide', () => { if (selected) remember(selected); });
document.addEventListener('visibilitychange', () => { if (document.hidden && selected) remember(selected); });

// ---- board ----
function card(t, now) {
  const q = openOf(t)[0], live = t.runs.filter(liveRun).length, lost = t.runs.filter(lostRun).length;
  const meta = [];
  if (t.runs.length) meta.push(`<span class="ag">${live ? '<span class="dot"></span>' : ''}${t.runs.length} agent${t.runs.length > 1 ? 's' : ''}</span>`);
  if (lost) meta.push(`<span class="ag gone"><span class="dot"></span>${lost} interrupted</span>`);
  for (const l of t.links) { const n = prNumber(l); if (n) meta.push(`<span class="chip">#${h(n)}</span>`); }
  if (t.status === 'parked') meta.push('<span>parked</span>');
  if (t.awaitingAgent) meta.push('<span>answered, waiting for agent</span>');
  const age = q ? `<span class="age wait">waiting ${h(span(minutes(oldestAsk(t), now)))}</span>` : `<span class="age">${h(ago(t.updated, now))}</span>`;
  return `<li><button type="button" class="card" data-act="open" data-id="${h(t.id)}" aria-current="${t.id === selected}">
    <span class="c-top"><span class="proj">${h(folder(t.cwd) || t.id)}</span>${age}</span>
    <span class="c-title">${h(t.title)}</span>
    ${q ? `<span class="c-q">${h(q.text)}</span>` : ''}
    <span class="c-meta">${meta.join('')}</span></button></li>`;
}
function sorted(threads, column) {
  return threads.filter(t => t.column === column)
    .sort((a, b) => column === 'needs-you' ? (oldestAsk(a) ?? a.updated).localeCompare(oldestAsk(b) ?? b.updated) : b.updated.localeCompare(a.updated));
}
function board(state) {
  return BOARD_ORDER.map(column => {
    const list = sorted(state.threads, column);
    return `<section class="col" aria-label="${label(column)}"><h2 class="col-h">${st(ICON_OF_COLUMN[column])}<span>${label(column)}</span><span class="cn num">${list.length}</span></h2>
      ${list.length ? `<ol class="cards">${list.map(t => card(t, state.now)).join('')}</ol>` : '<p class="empty">Nothing here</p>'}</section>`;
  }).join('');
}
function strip(state) {
  const needs = sorted(state.threads, 'needs-you').length;
  let out = `<div class="strip-h"><span>Threads</span><span><b class="num">${needs}</b> need you</span></div>`;
  COLUMNS.forEach(([column], n) => {
    const list = sorted(state.threads, column);
    if (n && list.length) out += '<div class="s-gap"></div>';
    for (const t of list) out += `<button type="button" class="s-item" data-act="open" data-id="${h(t.id)}" aria-current="${t.id === selected}">${st(ICON_OF_COLUMN[column])}<span class="t">${h(t.title)}</span>${column === 'needs-you' ? `<span class="age wait">${h(span(minutes(oldestAsk(t), state.now)))}</span>` : ''}</button>`;
  });
  return out;
}

// ---- thread ----
function delivery(item) {
  if (!item) return 'Recorded.';
  if (item.state === 'recording') return 'Recording…';
  if (item.state === 'waiting') return item.toLive ? `Recorded, going to session ${item.to}.` : 'Recorded. It goes to the next session that opens.';
  if (item.state === 'delivering') return `Recorded, on its way to session ${item.by ?? item.to}.`;
  if (item.state === 'delivered') return `Delivered to session ${item.by}.`;
  if (item.state === 'undeliverable') return `Recorded, but not delivered: ${item.reason ?? 'Pi kept dropping it'}. Tell the agent in chat.`;
  return `Not sent: ${item.reason ?? 'refused'}.`;
}
const retryButton = item => item?.state === 'undeliverable' ? ` <button type="button" class="linkbtn" data-act="retry" data-id="${h(item.id)}">Try again</button>` : '';
function question(t, q, now) {
  const pick = choices.get(q.id) ?? (q.options.includes(q.recommendation) ? q.recommendation : undefined);
  const note = notes.get(q.id);
  const opts = q.options.map((o, i) => `<button type="button" class="opt" role="radio" data-act="pick" data-q="${h(q.id)}" data-label="${h(o)}" aria-checked="${o === pick}">
      <span class="radio"></span><span><span class="o-l">${h(o)}</span>${o === q.recommendation ? '<span class="rec">Recommended</span>' : ''}</span>${i < 9 ? `<kbd class="o-k">${i + 1}</kbd>` : '<span></span>'}</button>`).join('');
  const rec = q.recommendation && !q.options.includes(q.recommendation) ? ` · recommended: ${q.recommendation}` : '';
  return `<form class="q" data-q="${h(q.id)}">
    <p class="q-text">${h(q.text)}</p>
    <p class="q-ctx">${h(q.id)} · asked ${h(stamp(q.asked, now))}${h(rec)}</p>
    ${q.options.length ? `<div class="opts" role="radiogroup" aria-label="Options">${opts}</div>` : ''}
    <div class="q-reply"><textarea class="field" rows="1" name="answer" data-draft="${h(q.id)}" placeholder="${q.options.length ? 'Or reply in your own words' : 'Your answer'}" aria-label="Answer to ${h(q.id)}">${h(drafts.get(q.id) ?? '')}</textarea>
      <button type="submit" class="btn primary">Answer <kbd>${SEND_KEY}</kbd></button></div>
    <p class="q-status${note?.err ? ' err' : ''}" role="status">${h(note?.text ?? '')}</p></form>`;
}
function answered(t, now) {
  // An answer stays in view while it is on its way, and for a few minutes after, so the click has a visible result.
  return t.questions.filter(q => q.answered).flatMap(q => {
    const item = [...t.outbox].reverse().find(o => o.kind === 'answer' && o.question === q.id);
    const pending = item && item.state !== 'delivered' && item.state !== 'void';
    if (!pending && minutes(q.answered, now) > 10) return [];
    const who = q.answeredBy === 'user' ? 'You' : h(q.answeredBy ?? 'Someone');
    return [`<div class="q done">${who} answered <b>${h(q.answer)}</b> to “${h(q.text)}” · ${h(delivery(item))}${retryButton(item)}</div>`];
  }).join('');
}
function logLine(line, unseen, now) {
  const when = `<span class="w">${h(stamp(line.at, now))}</span>`;
  if (line.status) {
    const text = line.type === 'status' ? line.text.replace(/^status [\w-]+(?:: )?/, '') : line.type === 'close' ? line.text.replace(/^closed(?:: )?/, '') || 'closed' : 'created';
    return `<li class="divider">${st(ICON_OF_STATUS[line.status])}<span class="lab">${STATUS_LABEL[line.status]}</span>${text ? `<span class="txt" title="${h(text)}">${h(text)}</span>` : ''}<span class="ln"></span>${when}</li>`;
  }
  const you = line.by === 'user';
  return `<li class="ev${you ? ' you' : ''}${unseen ? ' unseen' : ''}"><span class="x">${you ? '<span class="who">You</span>' : ''}${h(line.text)}</span>${when}</li>`;
}
function activity(t, now) {
  const from = seenAtOpen ? t.log.findIndex(l => l.at > seenAtOpen) : -1, fresh = from < 0 ? 0 : t.log.length - from;
  return t.log.map((line, n) => (n === from ? `<li class="since"><span>Since you last looked · ${fresh} new</span><span class="ln"></span></li>` : '')
    + logLine(line, from >= 0 && n >= from, now)).join('');
}
function runRow(r, now) {
  const s = liveRun(r) ? 'running' : lostRun(r) ? 'gone' : r.state === 'completed' ? 'done' : 'gone';
  const as = r.gone ? 'interrupted, its session is gone' : r.state === 'running' ? `running ${span(minutes(r.started, now))}`
    : r.state === 'paused' ? 'paused' : `${r.state}${r.ended ? ` ${ago(r.ended, now)}` : ''}`;
  return `<div class="row">${st(s)}<span class="nm" title="${h(r.title ?? r.id)}">${h(r.title ?? r.id)}</span><span class="as">${h(as)}</span><span class="rep">${h(r.id)}</span></div>`;
}
function linkRow(l) {
  const n = prNumber(l), web = /^https?:\/\//.test(l.ref);
  const name = web ? `<a href="${h(l.ref)}" target="_blank" rel="noreferrer">${h(l.label ?? l.ref)}</a>` : h(l.label ? `${l.label} ${l.ref}` : l.ref);
  return `<div class="row">${n ? icon.pr : icon.link}<span class="nm" title="${h(l.ref)}">${n && !/^#?\d+$/.test(l.label ?? '') ? `<span class="n">#${h(n)}</span>` : ''}${name}</span><span></span></div>`;
}
function sentRow(o, now) {
  const what = o.kind === 'answer' ? `${o.question}: ${o.answer}` : o.text;
  return `<div class="row">${icon.sent}<span class="nm" title="${h(what)}">${h(what)}</span><span class="as">${h(ago(o.at, now))}</span><span class="rep">${h(delivery(o))}${retryButton(o)}</span></div>`;
}
function detail(t, state) {
  const now = state.now, open = openOf(t), oldest = oldestAsk(t);
  const props = [`<span class="prop">${st(ICON_OF_COLUMN[t.column])}${t.status === 'parked' ? 'Parked' : t.awaitingAgent ? 'Answered, waiting for agent' : label(t.column)}</span>`,
    t.cwd ? `<span class="prop" title="${h(t.cwd)}">${h(folder(t.cwd))}</span>` : '', `<span class="prop">${h(t.id)}</span>`,
    oldest ? `<span class="prop wait">waiting ${h(span(minutes(oldest, now)))}</span>` : ''].join('');
  const asks = open.length ? `<section class="sec"><h3 class="sec-h">Waiting on you<span class="aside">for ${h(span(minutes(oldest, now)))}</span></h3>${open.map(q => question(t, q, now)).join('')}</section>` : '';
  const done = answered(t, now), side = [
    t.runs.length ? `<section class="sec"><h3 class="sec-h">Agents</h3>${t.runs.map(r => runRow(r, now)).join('')}</section>` : '',
    t.links.length ? `<section class="sec"><h3 class="sec-h">Links</h3>${t.links.map(linkRow).join('')}</section>` : '',
    t.outbox.length ? `<section class="sec"><h3 class="sec-h">Sent from the board</h3>${t.outbox.slice(-8).map(o => sentRow(o, now)).join('')}</section>` : '',
  ].join('');
  const note = notes.get(`message:${t.id}`);
  return `<div class="d-head"><div class="d-head-in">
      <div class="d-bar"><div class="d-props">${props}</div>
        <button type="button" class="iconbtn" data-act="wide" aria-label="${wide ? 'Back to the board (Esc)' : 'Open full width (f)'}" title="${wide ? 'Back to the board (Esc)' : 'Full width (f)'}">${wide ? icon.collapse : icon.expand}</button>
        ${wide ? '' : `<button type="button" class="iconbtn" data-act="close" aria-label="Close (Esc)" title="Close (Esc)">${icon.close}</button>`}</div>
      <h2 class="d-title">${h(t.title)}</h2>
      <p class="d-sum">Updated ${h(ago(t.updated, now))}${t.created !== t.updated ? ` · started ${h(stamp(t.created, now))}` : ''}</p></div></div>
    <div class="d-body" data-slot="scroll"><div class="d-in">
      <div class="main-col">${asks}${done ? `<section class="sec">${done}</section>` : ''}
        <section class="sec"><h3 class="sec-h">Activity<span class="aside">oldest first</span></h3><ol class="tl">${activity(t, now)}</ol></section></div>
      <div class="side-col">${side}</div></div></div>
    <form class="composer" data-thread="${h(t.id)}"><div class="comp-in">
      <div class="cbox"><textarea name="text" rows="1" data-draft="message:${h(t.id)}" placeholder="Ask, redirect or add context" aria-label="Message to this thread's session">${h(drafts.get(`message:${t.id}`) ?? '')}</textarea>
        <button type="submit" class="send" aria-label="Send (${SEND_KEY})" title="Send (${SEND_KEY})">${icon.send}</button></div>
      <p class="c-status${note?.err ? ' err' : ''}" role="status">${h(note?.text ?? '')}</p></div></form>`;
}

// ---- render ----
let pending = false, shownThread;
const typing = () => !!document.activeElement?.closest?.('.detail') && document.activeElement.matches('textarea, input');
function render({ force = false, top = false } = {}) {
  const state = current?.state;
  if (!state) return;
  const thread = state.threads.find(t => t.id === selected);
  const bv = $('[data-slot="bv"]'), boardEl = $('[data-slot="board"]'), pane = $('[data-slot="detail"]'), handle = $('[data-slot="handle"]');
  bv.classList.toggle('open', !!thread && !wide); bv.classList.toggle('wide', !!thread && wide);
  boardEl.classList.toggle('strip', !!thread && wide); boardEl.classList.toggle('board', !(thread && wide));
  boardEl.innerHTML = thread && wide ? strip(state) : board(state);
  const needs = state.threads.filter(t => t.column === 'needs-you').length;
  $('[data-slot="needs"]').textContent = String(needs); $('.needpill').hidden = !needs;
  pane.hidden = handle.hidden = !thread;
  // Re-rendering the pane while the user types would drop the caret; it catches up once they leave the field.
  if (!force && typing()) { pending = true; return; }
  pending = false;
  if (!thread) { pane.replaceChildren(); shownThread = undefined; return; }
  const scroll = !top && shownThread === thread.id ? $('[data-slot="scroll"]', pane)?.scrollTop : 0;
  pane.innerHTML = detail(thread, state);
  shownThread = thread.id;
  const body = $('[data-slot="scroll"]', pane); if (body) body.scrollTop = scroll ?? 0;
}
document.addEventListener('focusout', () => setTimeout(() => { if (pending && !typing()) render(); }));

subscribe(next => {
  current = next;
  const conn = $('[data-slot="connection"]');
  conn.dataset.state = next.connection;
  const n = next.state?.sessions.length ?? 0;
  conn.textContent = next.connection === 'reconnecting' ? 'Reconnecting…' : next.connection !== 'live' ? 'Connecting…'
    : n ? `${n} session${n > 1 ? 's' : ''} open` : 'No session open, answers wait for one';
  render();
});
connect();

// ---- actions ----
async function send(form) {
  const id = form.dataset.q, thread = current.state.threads.find(t => t.questions.some(q => q.id === id)), q = thread?.questions.find(x => x.id === id);
  if (!q) return;
  const typed = form.elements.answer.value.trim();
  const value = typed || (choices.get(id) ?? (q.options.includes(q.recommendation) ? q.recommendation : ''));
  if (!value) { notes.set(id, { text: q.options.length ? 'Pick an option or write an answer.' : 'Write an answer first.', err: true }); return render({ force: true }); }
  for (const b of form.querySelectorAll('button')) b.disabled = true;
  notes.set(id, { text: 'Sending…' }); $('.q-status', form).textContent = 'Sending…';
  try {
    await answer(id, value);
    drafts.delete(id); notes.delete(id);
  } catch (error) {
    notes.set(id, { text: error.message, err: true });
  }
  document.activeElement?.blur?.();
  render({ force: true });
}
async function post(form) {
  const id = form.dataset.thread, area = form.elements.text, key = `message:${id}`, text = area.value.trim();
  if (!text) return;
  form.querySelector('button').disabled = true;
  try {
    const res = await message(id, text);
    drafts.delete(key);
    notes.set(key, { text: res.to ? `Sent to session ${res.to}.` : 'Recorded. It goes to the next session that opens.' });
  } catch (error) { notes.set(key, { text: error.message, err: true }); }
  document.activeElement?.blur?.();
  render({ force: true });
}

document.addEventListener('click', event => {
  const el = event.target.closest('[data-act]');
  if (!el) return;
  const act = el.dataset.act;
  if (act === 'open') select(el.dataset.id === selected && !wide ? undefined : el.dataset.id);
  else if (act === 'close') select(undefined);
  else if (act === 'wide') setWide(!wide);
  else if (act === 'next') nextNeeds();
  else if (act === 'retry') { el.disabled = true; retry(el.dataset.id).catch(error => { el.disabled = false; el.title = error.message; }); }
  else if (act === 'pick') {
    choices.set(el.dataset.q, el.dataset.label);
    for (const o of el.parentElement.querySelectorAll('.opt')) o.setAttribute('aria-checked', String(o === el));
  }
});
document.addEventListener('submit', event => {
  event.preventDefault();
  const form = event.target;
  if (form.matches('form.q')) void send(form); else if (form.matches('form.composer')) void post(form);
});
document.addEventListener('input', event => { const key = event.target.dataset?.draft; if (key) drafts.set(key, event.target.value); });

function nextNeeds() {
  const list = sorted(current?.state?.threads ?? [], 'needs-you');
  if (!list.length) return;
  select(list[(list.findIndex(t => t.id === selected) + 1) % list.length].id);
}
function firstQuestionForm() { return $('.detail form.q'); }
document.addEventListener('keydown', event => {
  const field = event.target.closest?.('textarea, input');
  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
    const form = field ? field.closest('form') : firstQuestionForm();
    if (form) { event.preventDefault(); form.requestSubmit(); }
    return;
  }
  if (field) { if (event.key === 'Escape') field.blur(); return; }
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  if (event.key === 'Escape') { if (wide) setWide(false); else if (selected) select(undefined); }
  else if (event.key === 'f' && selected) setWide(!wide);
  else if (event.key === 'n') nextNeeds();
  else if (/^[1-9]$/.test(event.key)) $(`.detail form.q .opt:nth-child(${event.key})`)?.click();
});

// ---- pane width ----
const bvEl = $('[data-slot="bv"]');
const setPane = px => bvEl.style.setProperty('--pane', `${px}px`);
setPane(local.get('pane', 480));
$('[data-slot="handle"]').addEventListener('pointerdown', event => {
  if (wide) return;
  event.preventDefault();
  const box = bvEl.getBoundingClientRect();
  document.body.classList.add('resizing');
  let width = local.get('pane', 480);
  const move = e => { width = Math.round(Math.min(Math.max(box.right - e.clientX, 360), Math.max(360, box.width - 560))); setPane(width); };
  const up = () => { document.body.classList.remove('resizing'); removeEventListener('pointermove', move); local.set('pane', width); };
  addEventListener('pointermove', move); addEventListener('pointerup', up, { once: true });
});
