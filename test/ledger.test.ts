import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import { createAgentSession, ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { fold, Ledger, ledgerBlock, LEDGER_HEAD, ledgerReport, ledgerTool, parseEvents, toChange, type LedgerEvent } from '../src/ledger.ts';
import { Children } from '../src/agents.ts';
import { Memory } from '../src/memory.ts';
import { cachePayload } from '../src/cache.ts';
import { buildContext } from '../src/transcript.ts';
import { emptyUsage } from '../src/usage.ts';
import { LEDGER_DOC, MASTER } from '../src/prompts.ts';
import type { RunInfo } from '../src/runs.ts';

const clock = (start = Date.parse('2026-12-09T10:00:00Z')) => { let t = start; return () => new Date(t += 60_000); };
const profile = () => mkdtempSync(join(tmpdir(), 'optchat-ledger-'));
async function until(condition: () => boolean) {
  const deadline = Date.now() + 10000;
  while (!condition()) { if (Date.now() > deadline) throw new Error('Timed out'); await new Promise(r => setTimeout(r, 10)); }
}

test('a thread is created, moved, asked, linked, noted and closed; the log and state.json say so', async () => {
  const dir = profile(), ledger = new Ledger(dir, clock());
  const t = await ledger.apply({ type: 'create', title: 'Live rebuild', cwd: '~/coding/caissa' });
  assert.equal(t.id, 't1'); assert.equal(t.status, 'running');
  assert.equal((await ledger.apply({ type: 'create', title: 'Second' })).id, 't2');
  await ledger.apply({ type: 'status', thread: 't1', status: 'in-review', note: 'PR #117 up' });
  const asked = await ledger.apply({ type: 'ask', thread: 't1', text: 'Swap Live after merge?', recommendation: 'yes, old kept', options: ['yes', 'no'] });
  assert.deepEqual(asked.questions.map(q => [q.id, q.text, q.recommendation, q.options]), [['q1', 'Swap Live after merge?', 'yes, old kept', ['yes', 'no']]]);
  await ledger.apply({ type: 'ask', thread: 't2', text: 'Another?' });
  await ledger.apply({ type: 'link', thread: 't1', ref: 'https://github.com/x/y/pull/117' });
  await ledger.apply({ type: 'link', thread: 't1', ref: 'https://github.com/x/y/pull/117', label: 'PR #117' });
  await ledger.apply({ type: 'note', thread: 't1', text: '1,198,383 games,\n order-identical' });
  const resolved = await ledger.apply({ type: 'resolve', question: 'q1', answer: 'yes' });
  assert.equal(resolved.questions[0].answer, 'yes');
  assert.deepEqual(resolved.links, [{ ref: 'https://github.com/x/y/pull/117', label: 'PR #117' }], 'one link per ref, the label updated');
  await assert.rejects(ledger.apply({ type: 'resolve', question: 'q1', answer: 'no' }), /already answered: yes/);
  await assert.rejects(ledger.apply({ type: 'note', thread: 't9', text: 'x' }), /No ledger thread t9/);
  await assert.rejects(ledger.apply({ type: 'note', thread: 't1', text: '  ' }), /The note is required/);
  const closed = await ledger.apply({ type: 'close', thread: 't1', note: 'swapped' });
  assert.equal(closed.status, 'done');
  assert.deepEqual(closed.log.map(l => l.text), ['created (running)', 'status in-review: PR #117 up', 'asked q1: Swap Live after merge?',
    'link https://github.com/x/y/pull/117', 'link PR #117 https://github.com/x/y/pull/117', '1,198,383 games, order-identical', 'q1 answered: yes', 'closed: swapped']);
  const events = parseEvents(readFileSync(ledger.log, 'utf8'));
  assert.equal(events.length, 10, 'refused changes write nothing');
  assert.ok(events.every(e => e.v === 1 && e.by === 'agent'));
  const snapshot = JSON.parse(readFileSync(ledger.snapshot, 'utf8'));
  assert.deepEqual(snapshot, ledger.state(), 'state.json is the folded log');
  assert.equal(snapshot.events, 10);
});

test('two processes (two Ledger objects) writing at once each get their own ids, and nothing is lost', async () => {
  const dir = profile(), a = new Ledger(dir), b = new Ledger(dir);
  const made = await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 ? a : b).apply({ type: 'create', title: `thread ${i}` })));
  assert.deepEqual(made.map(t => t.id).toSorted(), Array.from({ length: 10 }, (_, i) => `t${i + 1}`).toSorted());
  assert.equal(new Ledger(dir).state().threads.length, 10);
  assert.equal(JSON.parse(readFileSync(a.snapshot, 'utf8')).events, 10);
});

test('a torn last line, a newer event and a stray event are skipped, and the next write starts a fresh line', async () => {
  const dir = profile(), ledger = new Ledger(dir);
  await ledger.apply({ type: 'create', title: 'One' });
  appendFileSync(ledger.log, JSON.stringify({ v: 2, at: 'x', by: 'board', thread: 't1', type: 'note', text: 'from the future' }) + '\n');
  appendFileSync(ledger.log, JSON.stringify({ v: 1, at: '2026-12-09T10:00:00Z', by: 'board', thread: 't7', type: 'note', text: 'no such thread' }) + '\n');
  appendFileSync(ledger.log, '{"v":1,"at":"2026');
  assert.equal(ledger.state().threads.length, 1);
  await ledger.apply({ type: 'note', thread: 't1', text: 'after the tear' });
  assert.deepEqual(ledger.thread('t1')?.log.map(l => l.text), ['created (running)', 'after the tear']);
  assert.ok(readFileSync(ledger.log, 'utf8').includes('"2026\n{'), 'the torn line was ended before the new event');
});

test('fold keeps run states, the newest per run, and caps the per-thread log', () => {
  const at = (m: number) => new Date(Date.UTC(2026, 11, 9, 10, m)).toISOString();
  const events: LedgerEvent[] = [{ v: 1, at: at(0), by: 'agent', thread: 't1', type: 'create', title: 'T', status: 'running' },
    { v: 1, at: at(1), by: 'optchat', thread: 't1', type: 'run', run: 'abcd1234', state: 'running', title: 'Fix it' },
    { v: 1, at: at(2), by: 'optchat', thread: 't1', type: 'run', run: 'abcd1234', state: 'completed' },
    ...Array.from({ length: 40 }, (_, i): LedgerEvent => ({ v: 1, at: at(3 + i), by: 'agent', thread: 't1', type: 'note', text: `n${i}` }))];
  const [thread] = fold(events).threads;
  assert.deepEqual(thread.runs, [{ id: 'abcd1234', title: 'Fix it', state: 'completed', started: at(1), ended: at(2) }]);
  assert.equal(thread.log.length, 30); assert.equal(thread.log.at(-1)?.text, 'n39');
  assert.equal(fold(events.slice(0, 3)).threads[0].log[2].text, 'agent abcd1234 (Fix it) completed');
});

test('the status block lists every thread not done, what waits on the user first, with agents and open questions', async () => {
  const dir = profile(), ledger = new Ledger(dir, clock());
  assert.equal(ledgerBlock(ledger.state()), undefined, 'an empty ledger adds nothing');
  await ledger.apply({ type: 'create', title: 'Running one' });
  await ledger.apply({ type: 'create', title: 'Waiting one', status: 'needs-user' });
  await ledger.apply({ type: 'create', title: 'Finished one' });
  await ledger.apply({ type: 'close', thread: 't3' });
  await ledger.apply({ type: 'run', thread: 't1', run: 'r1', state: 'running', title: 'Build it' });
  await ledger.apply({ type: 'ask', thread: 't2', text: 'MIT or GPL?', recommendation: 'MIT', options: ['MIT', 'GPL'] });
  const block = ledgerBlock(ledger.state(), new Date('2026-12-09T12:00:00Z'))!;
  assert.ok(block.startsWith(LEDGER_HEAD));
  assert.ok(block.indexOf('t2 · needs-user') < block.indexOf('t1 · running'));
  assert.ok(!block.includes('Finished one'));
  assert.match(block, /agents: r1 running "Build it"/);
  assert.match(block, /open q1: MIT or GPL\? \[MIT \/ GPL\] \(rec: MIT\)/);
  const report = ledgerReport(ledger.state());
  assert.match(report, /Open threads \(2\)/); assert.match(report, /1 done thread \(\/optchat ledger all shows them\)/); assert.match(report, /log:/);
  assert.match(ledgerReport(ledger.state(), { all: true }), /Finished one/);
  assert.match(ledgerReport(new Ledger(profile()).state()), /The ledger is empty/);
});

test('the status block rides in the uncached status message, and the prompt tells the agent to keep the ledger', () => {
  const block = `${LEDGER_HEAD}\nt1 · running · X`;
  const user = { role: 'user' as const, content: 'hi', timestamp: 0 };
  const view = '<chat>\n' + '0+1|line\n'.repeat(100) + '</chat>';
  const messages = buildContext([user], [user], view, 'prompt', [], block);
  assert.deepEqual(messages.at(-1), { role: 'user', content: [{ type: 'text', text: block }], timestamp: 0 });
  const payload = { messages: [{ role: 'user', content: [{ type: 'text', text: view }, { type: 'text', text: 'hi' }] }, { role: 'user', content: [{ type: 'text', text: block }] }] };
  const output = cachePayload(payload) as typeof payload;
  assert.ok(!('cache_control' in output.messages[1].content[0]), 'never marked: it changes between calls');
  assert.match(LEDGER_DOC, /end it with the open questions from the ledger/);
  assert.match(MASTER, /what the ledger holds/);
});

test('the ledger tool turns its arguments into changes and refuses what an action lacks', async () => {
  assert.throws(() => toChange({ action: 'status', thread: 't1' }), /status needs a status/);
  assert.throws(() => toChange({ action: 'note', text: 'x' }), /note needs a thread id/);
  assert.throws(() => toChange({ action: 'resolve', answer: 'x' }), /resolve needs a question id/);
  const dir = profile(), ledger = new Ledger(dir), tool = ledgerTool(() => ledger);
  const made = await tool.execute('c', { action: 'create', title: 'Ship it', cwd: '~/x' });
  assert.match(made.content[0].text, /^t1 · running · Ship it · ~\/x/);
  const asked = await tool.execute('c', { action: 'ask', thread: 't1', text: 'Merge now?', recommendation: 'yes' });
  assert.match(asked.content[0].text, /open q1: Merge now\? \(rec: yes\)/);
  const answered = await tool.execute('c', { action: 'resolve', question: 'q1', answer: 'merged' });
  assert.ok(!answered.content[0].text.includes('open q1'));
});

test('a run spawned on a thread is recorded there when it starts and when it ends; require refuses unknown threads', async () => {
  const dir = profile(), ledger = new Ledger(dir);
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models-cache.json'), refreshOnCreate: false });
  runtime.registerProvider('optchat-test', {
    baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
    models: [{ id: 'child', name: 'Synthetic child', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple: model => {
      const stream = createAssistantMessageEventStream();
      const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: 'done' }], api: model.api, model: model.id, provider: model.provider, stopReason: 'stop', timestamp: Date.now(), usage: emptyUsage() };
      queueMicrotask(() => { stream.push({ type: 'done', reason: 'stop', message }); stream.end(); });
      return stream;
    },
  });
  const seen: string[] = [];
  const onRun = (info: RunInfo) => { seen.push(info.state); void ledger.apply({ type: 'run', thread: info.thread!, run: info.id, state: info.state, title: info.title }, 'optchat'); };
  const memory = new Memory(join(dir, 'memory'), async input => input.source.slice(0, 100), () => {});
  const children = new Children(memory, new ModelRegistry(runtime), () => ({ provider: 'optchat-test', model: 'child', thinking: 'minimal' }), () => '',
    async () => {}, () => {}, join(dir, 'branch'), { onRun, createSession: options => createAgentSession({ ...options, modelRuntime: runtime }) });
  await ledger.apply({ type: 'create', title: 'Work' });
  assert.throws(() => ledger.require(['t1', 't5']), /No ledger thread t5/);
  const [on, off] = await children.spawn([{ task: 'on a thread', title: 'Threaded', thread: 't1' }, { task: 'no thread' }], dir);
  await until(() => !children.active);
  await ledger.settle();
  assert.equal(children.history.records.get(on)?.thread, 't1', 'the run keeps its thread, so a resume records there too');
  assert.deepEqual(seen, ['running', 'completed'], 'only the threaded run, once per state');
  const [thread] = ledger.state().threads;
  assert.deepEqual(thread.runs.map(r => [r.id, r.state, r.title]), [[on, 'completed', 'Threaded']]);
  assert.ok(!thread.runs.some(r => r.id === off));
  assert.ok(thread.log.every(l => l.text !== ''));
  assert.equal(parseEvents(readFileSync(ledger.log, 'utf8')).filter(e => e.by === 'optchat').length, 2);
  await children.tell(on, 'Once more.');
  await until(() => !children.active);
  await ledger.settle();
  assert.deepEqual(seen, ['running', 'completed', 'running', 'completed'], 'a resume is recorded as running again');
  await children.close(); await memory.close();
});
