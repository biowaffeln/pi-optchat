import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Memory } from '../src/memory.ts';
import { exportBrowser } from '../src/browser.ts';
import { removeDir } from './support.ts';

test('memory browser embeds escaped data and a script that compiles', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-browser-'));
  const memory = new Memory(dir, async input => input.source.slice(0, 100), () => {});
  try {
    memory.append('user', 'Hello </script><img src=x onerror=alert(1)> $& $1');
    memory.append('talk', 'Reply\nwith lines');
    const html = readFileSync(exportBrowser(memory, 'test'), 'utf8');
    const [, json] = html.match(/<script type="application\/json" id="data">([\s\S]*?)<\/script>/) ?? [];
    assert.ok(json && !json.includes('<'));
    const data: unknown = JSON.parse(json);
    assert.ok(typeof data === 'object' && data !== null && 'root' in data && Array.isArray(data.root));
    assert.equal(data.root[0].text, 'Hello </script><img src=x onerror=alert(1)> $& $1');
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    assert.equal(scripts.length, 1);
    assert.doesNotThrow(() => new Function(scripts[0][1]));
    // The look is the board's, inlined: shared tokens, the theme toggle, the same top bar; no external requests.
    assert.ok(html.includes('--space-4') && html.includes('light-dark(') && html.includes('optchat-theme') && html.includes('class="top"'));
    assert.doesNotMatch(html, /<link |src="http|@import/);
  } finally { await memory.close(); removeDir(dir); }
});

test('memory browser shows a tagged background message as a report, not as the user', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-browser-'));
  const memory = new Memory(dir, async input => input.source.slice(0, 100), () => {});
  try {
    const html = readFileSync(exportBrowser(memory, 'test'), 'utf8');
    const [source] = html.match(/function who\(e\) \{[\s\S]*?\n\}/) ?? [];
    assert.ok(source);
    const who = new Function(`${source}\nreturn who;`)() as (e: { kind: string, text: string }) => string[];
    assert.equal(who({ kind: 'user', text: '[8964a512] Done.' })[0], 'Subagent');
    assert.equal(who({ kind: 'user', text: '[subagent_result] Sub-agent "Scout" completed.' })[0], 'Subagent');
    assert.equal(who({ kind: 'user', text: '[web-search-results] 3 results.' })[0], 'Subagent');
    assert.equal(who({ kind: 'user', text: 'Fix [the] bug.' })[0], 'You');
    assert.equal(who({ kind: 'user', text: '[Historical Claude Code message]\nHi' })[0], 'You');
  } finally { await memory.close(); removeDir(dir); }
});

test('memory browser links its Board tab to the board when the board was on at export, and not otherwise', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-browser-'));
  const memory = new Memory(dir, async input => input.source.slice(0, 100), () => {});
  const data = () => JSON.parse(readFileSync(exportBrowser(memory, 'test'), 'utf8').match(/<script type="application\/json" id="data">([\s\S]*?)<\/script>/)![1]);
  try {
    assert.equal(data().board, undefined);
    mkdirSync(join(dir, 'board'), { recursive: true });
    writeFileSync(join(dir, 'board', 'board.json'), JSON.stringify({ enabled: true, port: 4777 }));
    assert.equal(data().board, 'http://127.0.0.1:4777/');
    writeFileSync(join(dir, 'board', 'board.json'), JSON.stringify({ enabled: false, port: 4777 }));
    assert.equal(data().board, undefined);
  } finally { await memory.close(); removeDir(dir); }
});
