import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardPort, readBoardConfig } from './board/server.ts';
import { atomicWrite } from './store.ts';
import { type Memory } from './memory.ts';

// One self-contained, read-only HTML snapshot of a profile's memory.
export function exportBrowser(memory: Memory, profile: string, directory = memory.directory) {
  const data = JSON.stringify({
    profile, budget: memory.budget, size: memory.size, view: memory.view,
    ...readBoardConfig(directory).enabled && { board: `http://127.0.0.1:${boardPort(directory)}/` },
    root: memory.root.map(({ i, kind, text, date, origin }) => ({ i, kind, text, date, ...(origin ? { origin: { source: origin.source, title: origin.title } } : {}) })),
    tree: [...memory.tree.values()].map(({ l, i, text }) => ({ l, i, text })),
  }).replace(/</g, '\\u003c');
  // The look is shared with the board (src/board/shell.css, theme.js) and inlined, so the file stands alone.
  const asset = (name: string) => readFileSync(fileURLToPath(new URL(`./board/${name}`, import.meta.url)), 'utf8');
  const html = PAGE.replace('__SHELL__', () => asset('shell.css')).replace('__THEME__', () => asset('theme.js')).replace('__DATA__', () => data);
  const path = join(directory, 'memory.html'); atomicWrite(path, html); return path;
}

// Client code avoids backticks and template placeholders so it can live in String.raw.
const PAGE = String.raw`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>OptChat memory</title>
<style>
__SHELL__
/* the memory browser: the shared shell, with a warm paper palette and serif reading type for the page under it */
body{--bg:light-dark(oklch(0.972 0.011 85),oklch(0.205 0.008 65));--surface:light-dark(oklch(0.993 0.005 85),oklch(0.235 0.009 65));--sunken:light-dark(oklch(0.945 0.013 82),oklch(0.27 0.01 65));
  --line:light-dark(oklch(0.895 0.015 80),oklch(0.31 0.01 65));--line-2:light-dark(oklch(0.82 0.02 75),oklch(0.38 0.012 65));
  --text:light-dark(oklch(0.27 0.015 60),oklch(0.92 0.012 80));--text-2:light-dark(oklch(0.47 0.017 60),oklch(0.74 0.014 75));--text-3:light-dark(oklch(0.6 0.017 65),oklch(0.58 0.014 70));
  --k-you:var(--accent-text);--k-work:light-dark(oklch(0.45 0.07 145),oklch(0.74 0.07 145));--k-note:light-dark(oklch(0.5 0.08 75),oklch(0.78 0.07 80));
  --bar:light-dark(oklch(0.84 0.03 80),oklch(0.38 0.02 70));--hl:color-mix(in oklch,var(--accent) 22%,transparent);
  --fs:13.5px;--fs-sm:12.5px;--fs-xs:11.5px;--lh:1.55;--read:16px;
  font-size:var(--fs);line-height:var(--lh)}
.top{position:sticky;top:0}
.wrap{max-width:720px;margin:0 auto;padding:var(--space-12) var(--space-6) var(--space-16)}
h1{font:400 36px/1.15 var(--font-serif);letter-spacing:-0.015em;margin:0}
h1 small{font:400 var(--fs) var(--font);color:var(--text-3);margin-inline-start:var(--space-1);letter-spacing:0}
.lede{color:var(--text-2);margin:var(--space-2) 0 0;max-width:64ch;text-wrap:pretty}
.explain{font-size:var(--fs-sm);color:var(--text-3);margin:var(--space-2) 0 0;max-width:64ch;text-wrap:pretty}
.shape{display:flex;align-items:flex-end;gap:1px;height:72px;margin:var(--space-8) 0 var(--space-1-5)}
.shape.dense{gap:0}
.shape button{flex:1 1 0;min-width:0;border:0;padding:0;background:var(--bar);border-radius:1px;cursor:pointer;transition-property:background-color;transition-duration:120ms}
.shape button:active:not(:disabled){scale:1}
.shape button:hover,.shape button:focus-visible{background:var(--accent);outline:none}
.axis{display:flex;justify-content:space-between;gap:var(--space-4);font-size:var(--fs-xs);color:var(--text-3)}
.tabs{display:flex;gap:var(--space-6);margin:var(--space-10) 0 0;box-shadow:inset 0 -1px 0 var(--line)}
.tabs button{padding:0 0 var(--space-2);color:var(--text-3);box-shadow:inset 0 -2px 0 transparent;transition-property:color,box-shadow;transition-duration:120ms}
.tabs button:hover{color:var(--text-2)}
.tabs button.on{color:var(--text);box-shadow:inset 0 -2px 0 var(--accent)}
.tabs button:active:not(:disabled){scale:1}
h2.day{font:italic 400 17px/1.3 var(--font-serif);color:var(--text-2);margin:var(--space-10) 0 0;padding-bottom:var(--space-2);box-shadow:inset 0 -1px 0 var(--line)}
.block,.msg{padding:var(--space-4) 0;box-shadow:inset 0 -1px 0 var(--line)}
.children .block,.children .msg{box-shadow:none;padding:var(--space-3) 0}
.meta,.who{display:flex;flex-wrap:wrap;gap:0 var(--space-1-5);font-size:var(--fs-sm);color:var(--text-3)}
.meta>*+*::before,.who>*+*::before{content:"·";margin-inline-end:var(--space-1-5)}
.who b{font-weight:600;letter-spacing:.04em;text-transform:uppercase;font-size:var(--fs-xs)}
.msg.you .who b{color:var(--k-you)}.msg.talk .who b{color:var(--text)}.msg.work .who b{color:var(--k-work)}.msg.tool .who b{color:var(--text-3)}.msg.note .who b{color:var(--k-note)}
.summary{margin:var(--space-1-5) 0 0;font:var(--read)/1.5 var(--font-serif);text-wrap:pretty;overflow-wrap:anywhere}
.pending{color:var(--text-3);font-style:italic}
.text{margin-top:var(--space-1);white-space:pre-wrap;overflow-wrap:anywhere;font:var(--read)/1.5 var(--font-serif)}
.msg.tool .text{font:var(--fs)/var(--lh) var(--font);color:var(--text-2)}
.clamp{display:-webkit-box;-webkit-line-clamp:7;-webkit-box-orient:vertical;overflow:hidden}
.children{margin:var(--space-2) 0 0;padding-inline-start:var(--space-5);box-shadow:inset 1px 0 0 var(--line)}
button.link{display:block;margin-top:var(--space-2);font-size:var(--fs-sm);color:var(--accent-text)}
button.link:hover{text-decoration:underline}
button.link:active:not(:disabled){scale:1}
.target{background:var(--hl);border-radius:var(--r);box-shadow:calc(-1 * var(--space-3)) 0 0 var(--hl),var(--space-3) 0 0 var(--hl)}
input[type=search]{display:block;width:100%;margin:var(--space-6) 0 0;height:calc(var(--ctl-h) + var(--space-3));padding-inline:var(--space-4);border:0;border-radius:var(--r);background:var(--surface);color:var(--text);box-shadow:inset 0 0 0 1px var(--line-2);outline:none}
input[type=search]:focus{box-shadow:inset 0 0 0 1.5px var(--accent)}
input[type=search]::placeholder{color:var(--text-3)}
.count{font-size:var(--fs-sm);color:var(--text-3);margin:var(--space-3) 0 0}
mark{background:var(--hl);color:inherit;border-radius:2px;padding:0 1px}
.path{margin-top:var(--space-2);font-size:var(--fs-sm);color:var(--text-3)}
.path button.link{display:inline;margin:0}
.path .steps{display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-1);margin-top:var(--space-1-5)}
.path .steps button:not(.link){font-size:var(--fs-xs);height:var(--space-6);padding-inline:var(--space-2);border-radius:var(--r-ctl);background:var(--surface);color:var(--text);box-shadow:inset 0 0 0 1px var(--line)}
.path .steps button.on{color:var(--accent-text);box-shadow:inset 0 0 0 1px var(--accent)}
.path .steps button.link{margin-inline-start:var(--space-2)}
.peek{margin:var(--space-2) 0 0;padding:var(--space-3) var(--space-4);background:var(--surface);box-shadow:inset 0 0 0 1px var(--line);border-radius:var(--r);font:var(--fs)/var(--lh) var(--font-serif);font-size:15px;color:var(--text)}
.empty{color:var(--text-3);margin-top:var(--space-10)}
</style>
<header class="top"><p class="brand">OptChat<span id="profile-top"></span></p>
<nav class="nav" aria-label="Views"><a id="nav-board">Board</a><a aria-current="page">Memory</a></nav><!--needs-->
<div class="spacer"></div>
<button type="button" class="iconbtn theme-toggle" aria-label="Switch theme"><svg class="i moon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg><svg class="i sun" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg></button></header>
<div class="wrap">
<header><h1>Memory <small id="profile"></small></h1><p class="lede" id="lede"></p>
<p class="explain">Recent messages are kept one by one. Older ones are folded into summaries of 2, 4, 8 or more messages, so the whole history fits in what the model reads each turn. Open a summary to see the two halves it was made from, down to the original messages.</p>
<div class="shape" id="shape"></div><div class="axis"><span id="from"></span><span>Each bar is one block the model sees. Taller bars fold more messages.</span><span>now</span></div></header>
<div class="tabs" role="tablist"><button type="button" id="tab-view" class="on">What the model sees</button><button type="button" id="tab-search">Search</button></div>
<main id="view"></main>
<main id="search" hidden><input type="search" id="q" placeholder="Search every message" autocomplete="off"><p class="count" id="count"></p><div id="hits"></div></main>
</div>
<script type="application/json" id="data">__DATA__</script>
<script>
__THEME__
const D = JSON.parse(document.getElementById('data').textContent);
const nodes = new Map(D.tree.map(n => [n.l + ':' + n.i, n]));
const $ = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const first = p => p.i * 2 ** p.l, count = p => 2 ** p.l;
const year = new Date().getFullYear();
const day = d => d.toLocaleDateString(undefined, Object.assign({ weekday: 'short', day: 'numeric', month: 'short' }, d.getFullYear() !== year ? { year: 'numeric' } : {}));
const time = d => d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
const times = D.root.map(e => new Date(e.date).getTime()), at = i => new Date(times[i]);
// Imported history is not always in date order, so a range shows its earliest and latest message.
function when(a, b) {
  let lo = times[a], hi = times[a];
  for (let k = a + 1; k <= b; k++) { lo = Math.min(lo, times[k]); hi = Math.max(hi, times[k]); }
  const x = new Date(lo), y = new Date(hi);
  if (lo === hi) return day(x) + ', ' + time(x);
  return x.toDateString() === y.toDateString() ? day(x) + ', ' + time(x) + '–' + time(y) : day(x) + ' ' + time(x) + ' – ' + day(y) + ' ' + time(y);
}
const SOURCE = { claude: 'Claude Code', 'claude-memory': 'Claude Code memory', codex: 'Codex', pi: 'Pi / OMP', chatgpt: 'ChatGPT' };
// Imported text starts with a "[Historical …]" line for the model; the meta line already says it.
const body = e => { const j = e.origin && e.text.startsWith('[Historical ') ? e.text.indexOf(']\n') : -1; return j < 0 ? e.text : e.text.slice(j + 2); };
const short = (s, n) => { s = s.replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
function who(e) {
  // Logs from before the work kind held reports as user messages starting "[id] "; another extension's shown custom message is tagged the same way.
  if (e.kind === 'work' || e.kind === 'user' && /^\[[\w.:-]+(?: · [^\]\n]*)?\] /.test(e.text)) return ['Subagent', 'work', 'subagent report'];
  if (e.kind === 'user') return ['You', 'you', 'from you'];
  if (e.kind === 'talk') return ['OptChat', 'talk', 'reply'];
  if (e.kind === 'tool') return ['Tool call', 'tool', 'tool step'];
  if (e.kind === 'echo') return ['Tool result', 'tool', 'tool step'];
  return ['Note', 'note', 'note'];
}
function mix(a, b) {
  const c = new Map();
  for (let k = a; k < b; k++) { const w = who(D.root[k])[2]; c.set(w, (c.get(w) || 0) + 1); }
  return [...c].map(([w, n]) => n.toLocaleString() + ' ' + (n === 1 || w === 'from you' ? w : w === 'reply' ? 'replies' : w + 's')).join(', ');
}
const meta = (...parts) => { const m = $('div', 'meta'); for (const part of parts) m.append($('span', null, part)); return m; };
function head(e) {
  const [label] = who(e), h = $('div', 'who');
  h.append($('b', null, label), $('span', null, when(e.i, e.i)));
  if (e.origin) h.append($('span', null, 'imported from ' + SOURCE[e.origin.source] + (e.origin.title ? ': ' + short(e.origin.title, 60) : '')));
  return h;
}
function message(e) {
  const text = body(e), el = $('div', 'msg ' + who(e)[1]), t = $('div', 'text clamp', text);
  el.dataset.k = '0:' + e.i; el.append(head(e), t);
  if (text.length > 600 || text.split('\n').length > 7) {
    const b = $('button', 'link', 'Show all');
    b.onclick = () => { b.textContent = t.classList.toggle('clamp') ? 'Show all' : 'Show less'; };
    el.append(b);
  } else t.classList.remove('clamp');
  return el;
}
// The model sees a large message as its shortened node, so the view shows that and keeps the original one click away.
function leaf(p) {
  const e = D.root[p.i], n = nodes.get('0:' + p.i);
  if (!n || n.text === e.text) return message(e);
  const el = $('article', 'block'), kids = $('div', 'children'), b = $('button', 'link', 'Show the original');
  el.dataset.k = '0:' + p.i; kids.hidden = true;
  el.append(meta(who(e)[0], when(p.i, p.i), 'shortened for the model'), $('p', 'summary', n.text), b, kids);
  b.onclick = () => { if (!kids.childElementCount) kids.append(message(e)); kids.hidden = !kids.hidden; b.textContent = kids.hidden ? 'Show the original' : 'Close'; };
  return el;
}
function block(p) {
  if (p.l === 0) return message(D.root[p.i]);
  const a = first(p), n = nodes.get(p.l + ':' + p.i), el = $('article', 'block');
  el.dataset.k = p.l + ':' + p.i;
  el.append(meta(when(a, a + count(p) - 1), count(p).toLocaleString() + ' messages', mix(a, a + count(p))));
  el.append(n ? $('p', 'summary', n.text) : $('p', 'summary pending', 'Not summarized yet.'));
  const b = $('button', 'link', 'Open the two halves'), kids = $('div', 'children');
  kids.hidden = true; b.onclick = () => open(el); el.append(b, kids);
  return el;
}
function open(el, force) {
  const [l, i] = el.dataset.k.split(':').map(Number), kids = el.querySelector(':scope > .children'), b = el.querySelector(':scope > button.link');
  if (!kids.childElementCount) kids.append(block({ l: l - 1, i: 2 * i }), block({ l: l - 1, i: 2 * i + 1 }));
  kids.hidden = force === undefined ? !kids.hidden : !force;
  b.textContent = kids.hidden ? 'Open the two halves' : 'Close';
  return kids;
}
const view = document.getElementById('view'), search = document.getElementById('search');
function show(tab) {
  view.hidden = tab !== 'view'; search.hidden = tab !== 'search';
  document.getElementById('tab-view').classList.toggle('on', tab === 'view');
  document.getElementById('tab-search').classList.toggle('on', tab === 'search');
  if (tab === 'search') document.getElementById('q').focus();
}
document.getElementById('tab-view').onclick = () => show('view');
document.getElementById('tab-search').onclick = () => show('search');
function target(el) { document.querySelectorAll('.target').forEach(x => x.classList.remove('target')); el.classList.add('target'); el.scrollIntoView({ block: 'center' }); }
const holder = m => D.view.find(p => first(p) <= m && m < first(p) + count(p));
function reveal(m) {
  show('view');
  const p = holder(m); let el = view.querySelector('[data-k="' + p.l + ':' + p.i + '"]');
  for (let k = p.l; k > 0; k--) el = open(el, true).querySelector(':scope > [data-k="' + (k - 1) + ':' + Math.floor(m / 2 ** (k - 1)) + '"]');
  if (el.matches('article')) { const b = el.querySelector(':scope > button.link'); if (b.textContent !== 'Close') b.click(); el = el.querySelector('.children > .msg'); }
  target(el);
}

document.getElementById('profile').textContent = D.profile;
document.getElementById('profile-top').textContent = D.profile;
// Served by the board, its own root is the board; opened as a file, the board's address when it was on at export.
const boardTab = document.getElementById('nav-board'), boardHref = /^https?:$/.test(location.protocol) ? '/' : D.board;
if (boardHref) boardTab.href = boardHref;
else { boardTab.setAttribute('aria-disabled', 'true'); boardTab.title = 'The board was off when this was saved. Turn it on with /optchat board.'; }
if (!D.root.length) { document.getElementById('lede').textContent = 'No messages yet.'; document.querySelector('.shape').remove(); document.querySelector('.axis').remove(); }
else {
  const kb = n => Math.round(n / 1000).toLocaleString() + ' KB';
  document.getElementById('lede').textContent = D.root.length.toLocaleString() + ' messages since ' + day(at(0)) + '. The model sees them as ' + D.view.length.toLocaleString() + ' blocks, using ' + kb(D.size) + ' of its ' + kb(D.budget) + ' memory view.';
  document.getElementById('from').textContent = day(at(0));
  const shape = document.getElementById('shape'), top = Math.max(1, ...D.view.map(p => p.l));
  shape.classList.toggle('dense', D.view.length > 250);
  for (const p of D.view) {
    const s = $('button'), a = first(p);
    s.style.height = (6 + 78 * p.l / top) + 'px';
    s.title = when(a, a + count(p) - 1) + ' · ' + count(p).toLocaleString() + (count(p) === 1 ? ' message' : ' messages');
    s.onclick = () => { show('view'); target(view.querySelector('[data-k="' + p.l + ':' + p.i + '"]')); };
    s.setAttribute('aria-label', s.title);
    shape.append(s);
  }
  let last = '';
  for (const p of D.view) {
    const d = at(first(p));
    if (d.toDateString() !== last) { view.append($('h2', 'day', day(d))); last = d.toDateString(); }
    view.append(p.l ? block(p) : leaf(p));
  }
}

const q = document.getElementById('q'), hits = document.getElementById('hits'), counter = document.getElementById('count');
const lower = D.root.map(e => body(e).toLowerCase());
function snippet(text, j, len) {
  const a = Math.max(0, j - 140), b = Math.min(text.length, j + len + 220), el = $('div', 'text');
  el.append((a ? '…' : '') + text.slice(a, j), $('mark', null, text.slice(j, j + len)), text.slice(j + len, b) + (b < text.length ? '…' : ''));
  return el;
}
function path(m) {
  const p = holder(m), wrap = $('div', 'path'), steps = $('div', 'steps'), peek = $('div', 'peek');
  wrap.append(p.l ? 'The model sees this inside a ' + count(p).toLocaleString() + '-message summary. Each step is one zoom:' : 'The model sees this message on its own.');
  const go = $('button', 'link', 'Show in memory'); go.onclick = () => reveal(m);
  if (!p.l) { wrap.append(' ', go); return wrap; }
  peek.hidden = true; go.style.marginLeft = '8px';
  for (let k = p.l; k >= 0; k--) {
    const i = Math.floor(m / 2 ** k), b = $('button', null, k ? (2 ** k).toLocaleString() + ' messages' : 'this message');
    b.onclick = () => {
      const on = !b.classList.contains('on'); steps.querySelectorAll('button').forEach(x => x.classList.remove('on'));
      b.classList.toggle('on', on); peek.hidden = !on;
      peek.textContent = (nodes.get(k + ':' + i) || { text: 'Not summarized yet.' }).text;
    };
    steps.append(b);
    if (k) steps.append('›');
  }
  steps.append(go);
  wrap.append(steps, peek);
  return wrap;
}
let timer;
q.oninput = () => { clearTimeout(timer); timer = setTimeout(find, 120); };
function find() {
  const s = q.value.trim().toLowerCase();
  hits.replaceChildren(); counter.textContent = '';
  if (s.length < 2) return;
  const found = [];
  for (let i = D.root.length - 1; i >= 0; i--) { const j = lower[i].indexOf(s); if (j >= 0) found.push([i, j]); }
  // Imported history is appended after native messages and may be out of date order, so sort by time.
  found.sort((x, y) => times[y[0]] - times[x[0]] || y[0] - x[0]);
  counter.textContent = found.length ? found.length.toLocaleString() + (found.length === 1 ? ' message' : ' messages') + ', newest first' + (found.length > 100 ? ' (showing 100)' : '') : 'No messages match.';
  for (const [i, j] of found.slice(0, 100)) {
    const e = D.root[i], el = $('div', 'msg ' + who(e)[1]);
    el.append(head(e), snippet(body(e), j, s.length), path(i));
    hits.append(el);
  }
}
</script></html>`;
