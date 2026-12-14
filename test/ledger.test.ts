import { test } from 'node:test';
import { fork as forkProcess } from 'node:child_process';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import { createAgentSession, ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { BLOCK_CHARS, fold, Ledger, ledgerBlock, LEDGER_HEAD, ledgerReport, ledgerTool, parseEvents, pidAlive, recordRun, seenRun, toChange, type LedgerEvent } from '../src/ledger.ts';
import { Children } from '../src/agents.ts';
import { Memory } from '../src/memory.ts';
import { cachePayload } from '../src/cache.ts';
import { buildContext } from '../src/transcript.ts';
import { emptyUsage } from '../src/usage.ts';
import { LEDGER_DOC, MASTER } from '../src/prompts.ts';
import { lockPath } from '../src/locks.ts';
import type { RunInfo } from '../src/runs.ts';
import { machineId } from '../src/machine.ts';
import type { AgentMessage } from '@earendil-works/pi-agent-core';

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
  await assert.rejects(ledger.apply({ type: 'resolve', question: 'q1', answer: 'no' }), /already answered by the agent: yes/);
  await assert.rejects(ledger.apply({ type: 'note', thread: 't9', text: 'x' }), /No ledger thread t9/);
  await assert.rejects(ledger.apply({ type: 'note', thread: 't1', text: '  ' }), /The note is required/);
  const closed = await ledger.apply({ type: 'close', thread: 't1', note: 'swapped' });
  assert.equal(closed.status, 'done');
  assert.deepEqual(closed.log.map(l => l.text), ['created (running)', 'status in-review: PR #117 up', 'asked q1: Swap Live after merge?',
    'link https://github.com/x/y/pull/117', 'link PR #117 https://github.com/x/y/pull/117', '1,198,383 games, order-identical', 'q1 answered: yes', 'closed: swapped']);
  // Each log line also carries its event's type and author, and the status a create, status or close left, so the board can draw
  // status changes and the user's own lines without parsing the words.
  assert.deepEqual(closed.log.map(l => [l.type, l.by, l.status ?? '-']), [['create', 'agent', 'running'], ['status', 'agent', 'in-review'], ['ask', 'agent', '-'],
    ['link', 'agent', '-'], ['link', 'agent', '-'], ['note', 'agent', '-'], ['resolve', 'agent', '-'], ['close', 'agent', 'done']]);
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

test('real processes writing at once: no write fails and no id is handed out twice', async () => {
  const dir = profile(), processes = 6, each = 15;
  const outputs = await Promise.all(Array.from({ length: processes }, () => new Promise<string[]>((done, fail) => {
    const child = forkProcess(new URL('./fixtures/ledger-writer.ts', import.meta.url).pathname, [dir, String(each)], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'pipe', 'inherit', 'ipc'] });
    let out = ''; child.stdout!.on('data', d => { out += d; });
    child.on('error', fail); child.on('exit', code => code === 0 ? done(JSON.parse(out) as string[]) : fail(new Error(`writer exited ${code}`)));
  })));
  assert.deepEqual(outputs.flat(), [], 'every write succeeded');
  const ids = parseEvents(readFileSync(join(dir, 'ledger', 'events.jsonl'), 'utf8')).map(e => e.thread);
  assert.equal(ids.length, processes * each);
  assert.equal(new Set(ids).size, ids.length, 'no duplicate thread ids');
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
  const block = ledgerBlock(ledger.state(), { now: new Date('2026-12-09T12:00:00Z') })!;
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

const call: AgentMessage = { role: 'assistant', content: [{ type: 'toolCall', id: 'c', name: 'ledger', arguments: {} }], api: 'anthropic-messages', provider: 'p', model: 'm',
  stopReason: 'toolUse', usage: emptyUsage(), timestamp: 0 };
const toolResult: AgentMessage = { role: 'toolResult', toolCallId: 'c', toolName: 'ledger', content: [{ type: 'text', text: 'ok' }], isError: false, timestamp: 0 };

test('the status block rides in the uncached status message, and the prompt tells the agent to keep the ledger', () => {
  const block = `${LEDGER_HEAD}\nt1 · running · X`;
  const user = { role: 'user' as const, content: 'hi', timestamp: 0 };
  const view = '<chat>\n' + '0+1|line\n'.repeat(100) + '</chat>';
  const messages = buildContext([user], [user], view, 'prompt', [], block);
  assert.deepEqual(messages.at(-1), { role: 'user', content: [{ type: 'text', text: block }], timestamp: 0 });
  const payload = { messages: [{ role: 'user', content: [{ type: 'text', text: view }, { type: 'text', text: 'hi' }] }, { role: 'user', content: [{ type: 'text', text: block }] }] };
  const output = cachePayload(payload) as typeof payload;
  assert.ok(!('cache_control' in output.messages[1].content[0]), 'never marked: it changes between calls');
  assert.deepEqual(output.messages[0].content.at(-1), { type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } }, 'the turn\'s mark sits on the input before it');
  const afterTool = buildContext([user], [user, call, toolResult], view, 'prompt', [], block);
  assert.ok(!afterTool.some(m => m.role === 'user' && JSON.stringify(m.content).includes(LEDGER_HEAD)), 'not repeated after a tool result');
  assert.match(LEDGER_DOC, /gone from your context after your first\s+tool call in a turn[^]*use ledger list and ledger\s+show, which read the ledger as it is now/);
  assert.match(LEDGER_DOC, /the questions still open on the threads it is about/);
  assert.doesNotMatch(LEDGER_DOC, /every\s+thread that is not done/, 'the block can be cut short');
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

/** A Children whose synthetic model answers "done", fails a task that says "FAIL", and works on a task that says "HANG" until aborted.
 * Runs on a thread are recorded with recordRun, as OptChat does. */
async function harness(dir: string, ledger: Ledger, warnings: string[] = []) {
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models-cache.json'), refreshOnCreate: false });
  runtime.registerProvider('optchat-test', {
    baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
    models: [{ id: 'child', name: 'Synthetic child', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple: (model, context, options) => {
      const stream = createAssistantMessageEventStream();
      const task = JSON.stringify(context.messages.filter(m => m.role === 'user'));
      const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: 'done' }], api: model.api, model: model.id, provider: model.provider, stopReason: 'stop', timestamp: Date.now(), usage: emptyUsage() };
      void (async () => {
        stream.push({ type: 'start', partial: message });
        if (task.includes('HANG') && !context.messages.some(m => m.role === 'assistant')) await new Promise<void>(resolve => { options?.signal?.addEventListener('abort', () => resolve(), { once: true }); if (options?.signal?.aborted) resolve(); });
        if (options?.signal?.aborted) { message.stopReason = 'aborted'; stream.push({ type: 'error', reason: 'aborted', error: message }); }
        else if (task.includes('FAIL')) { message.stopReason = 'error'; message.errorMessage = 'synthetic failure'; stream.push({ type: 'error', reason: 'error', error: message }); }
        else stream.push({ type: 'done', reason: 'stop', message });
        stream.end();
      })();
      return stream;
    },
  });
  const memory = new Memory(join(dir, 'memory'), async input => input.source.slice(0, 100), () => {});
  const children = new Children(memory, new ModelRegistry(runtime), () => ({ provider: 'optchat-test', model: 'child', thinking: 'minimal' }), () => '',
    async () => {}, text => { warnings.push(text); }, join(dir, 'branch'), { onRun: info => recordRun(ledger, info, text => { warnings.push(text); }), createSession: options => createAgentSession({ ...options, modelRuntime: runtime }) });
  return { children, memory };
}

test('a thread records its runs failing, pausing, being stopped and being cut off by Pi closing', async () => {
  const dir = profile(), ledger = new Ledger(dir), warnings: string[] = [];
  await ledger.apply({ type: 'create', title: 'Work' });
  const { children, memory } = await harness(dir, ledger, warnings);
  const [paused, failed, cut] = await children.spawn([{ task: 'HANG one', thread: 't1' }, { task: 'FAIL', thread: 't1' }, { task: 'HANG two', thread: 't1' }], dir);
  await until(() => children.history.records.get(failed)?.state === 'failed');
  assert.equal(await children.interrupt(paused), 'paused');
  await until(() => children.history.records.get(paused)?.state === 'paused');
  await ledger.settle();
  assert.equal(ledger.thread('t1')?.runs.find(r => r.id === paused)?.state, 'paused');
  assert.equal(ledger.thread('t1')?.runs.find(r => r.id === paused)?.pid, process.pid, 'recorded with the process whose session runs it');
  assert.equal(ledger.thread('t1')?.runs.find(r => r.id === paused)?.machine, machineId(), 'and the machine that process runs on');
  await children.stop(paused);
  await until(() => children.history.records.get(paused)?.state === 'stopped');
  await children.close(); await ledger.settle(); await memory.close();
  const states = Object.fromEntries(ledger.thread('t1')!.runs.map(r => [r.id, r.state]));
  assert.deepEqual(states, { [paused]: 'stopped', [failed]: 'failed', [cut]: 'interrupted' });
  assert.ok(!ledger.thread('t1')!.log.some(l => l.text.includes(`${cut} stopped`)), 'a cut-off run is reported once, as interrupted');
  assert.deepEqual(warnings, []);
});

test('a session that was killed: the next start on its branch records its runs interrupted, and until then readers see them as gone', async () => {
  const dir = profile(), ledger = new Ledger(dir);
  await ledger.apply({ type: 'create', title: 'Work' });
  const first = await harness(dir, ledger);
  const [id] = await first.children.spawn([{ task: 'HANG', thread: 't1' }], dir);
  await until(() => first.children.history.records.get(id)?.state === 'running');
  await ledger.settle();
  // A kill: nothing is closed and nothing more is recorded. The run's metadata still says running, and so does the thread, from a process that is gone.
  const record = join(dir, 'branch', 'runs', `${id}.optchat.json`), saved = readFileSync(record, 'utf8');
  await first.children.close(); await ledger.settle(); await first.memory.close();
  writeFileSync(record, saved);
  const dead = 2 ** 22 + 12345;
  assert.equal(pidAlive(dead), false);
  await ledger.apply({ type: 'run', thread: 't1', run: id, state: 'running', pid: dead }, 'optchat');
  const block = ledgerBlock(ledger.state())!;
  assert.match(block, new RegExp(`last finished: ${id} interrupted \\(its session is gone\\)`), 'another session sees the run as gone, not running');
  assert.doesNotMatch(block, /agents:/);
  assert.equal(seenRun({ id: 'x', state: 'paused', started: '', pid: process.pid }).state, 'paused', 'a live session\'s paused run stays paused');
  assert.equal(seenRun({ id: 'x', state: 'running', started: '' }).state, 'running', 'a run recorded before pids were is taken at its word');
  const second = await harness(dir, ledger);
  await ledger.settle();
  assert.equal(ledger.thread('t1')?.runs[0].state, 'interrupted', 'the next start on the branch writes it down');
  assert.equal(ledger.thread('t1')?.runs[0].pid, process.pid);
  await second.children.close(); await second.memory.close();
});

test('the ledger tool reads with list and show; the status block is capped and points to list', async () => {
  const dir = profile(), ledger = new Ledger(dir, clock()), tool = ledgerTool(() => ledger);
  assert.match((await tool.execute('c', { action: 'list' })).content[0].text, /The ledger is empty/);
  for (let i = 1; i <= 30; i++) await ledger.apply({ type: 'create', title: `Thread number ${i} ${'with a long title '.repeat(5)}`, status: i === 30 ? 'needs-user' : 'running' });
  await ledger.apply({ type: 'link', thread: 't1', ref: `https://example.com/${'x'.repeat(300)}` });
  await ledger.apply({ type: 'ask', thread: 't30', text: 'Which?', options: ['a', 'b', 'c', 'd', 'e', 'f'] });
  await ledger.apply({ type: 'note', thread: 't1', text: 'first note' });
  await ledger.apply({ type: 'close', thread: 't2' });
  const block = ledgerBlock(ledger.state())!;
  assert.ok(block.length <= BLOCK_CHARS + 400, `capped (${block.length} chars)`);
  assert.match(block, /^t30 · needs-user/m, 'what waits on the user comes first');
  assert.match(block, /\[a \/ b \/ c \/ d \/ \+2 more\]/);
  assert.match(block, /\+\d+ more open: .*t3 \(running\)\. ledger list shows them all\./);
  const list = (await tool.execute('c', { action: 'list' })).content[0].text;
  assert.match(list, /Open threads \(29\)/); assert.match(list, /^t1 · running/m); assert.match(list, /1 done: t2 Thread number 2/);
  assert.match(list, /https:\/\/example\.com\/x+…/, 'link refs are cut short outside show');
  const shown = (await tool.execute('c', { action: 'show', thread: 't1' })).content[0].text;
  assert.match(shown, /log:\n.* created \(running\)/); assert.match(shown, /first note/); assert.ok(shown.includes('x'.repeat(300)));
  await assert.rejects(tool.execute('c', { action: 'show' }), /show needs a thread id/);
  await assert.rejects(tool.execute('c', { action: 'show', thread: 't99' }), /No ledger thread t99/);
});

test('a done thread takes no question or agent until reopened, and a thread with open questions does not close', async () => {
  const dir = profile(), ledger = new Ledger(dir);
  await ledger.apply({ type: 'create', title: 'Work' });
  await ledger.apply({ type: 'ask', thread: 't1', text: 'Merge?' });
  await assert.rejects(ledger.apply({ type: 'close', thread: 't1' }), /t1 still has open questions: q1/);
  await assert.rejects(ledger.apply({ type: 'status', thread: 't1', status: 'done' }), /still has open questions/);
  await ledger.apply({ type: 'resolve', question: 'q1', answer: 'merged' });
  await ledger.apply({ type: 'close', thread: 't1' });
  await assert.rejects(ledger.apply({ type: 'ask', thread: 't1', text: 'Again?' }), /t1 is done.*Reopen it first/);
  assert.throws(() => ledger.require(['t1']), /t1 is done/);
  await ledger.apply({ type: 'note', thread: 't1', text: 'a note on a done thread is fine' });
  await ledger.apply({ type: 'run', thread: 't1', run: 'late', state: 'completed' }, 'optchat');
  assert.equal(ledger.thread('t1')?.runs[0].state, 'completed', 'a run that ends after its thread closed is still recorded');
  await ledger.apply({ type: 'status', thread: 't1', status: 'running', note: 'reopened' });
  ledger.require(['t1']);
  await ledger.apply({ type: 'ask', thread: 't1', text: 'Again?' });
});

test('require with no thread never reads the log; state.events counts lines, skipped ones too', async () => {
  const dir = profile(), ledger = new Ledger(dir);
  mkdirSync(ledger.log, { recursive: true }); // unreadable as a file
  ledger.require([]);
  assert.throws(() => ledger.require(['t1']));
  const other = new Ledger(profile());
  await other.apply({ type: 'create', title: 'One' });
  appendFileSync(other.log, 'not json\n');
  await other.apply({ type: 'note', thread: 't1', text: 'two' });
  const lines = readFileSync(other.log, 'utf8').split('\n').filter(l => l.trim()).length;
  assert.equal(other.state().events, lines); assert.equal(JSON.parse(readFileSync(other.snapshot, 'utf8')).events, lines);
});

test('a run another machine records is not judged by this machine\'s processes; one recorded without a machine is taken as this machine\'s', async () => {
  const dir = profile(), ledger = new Ledger(dir), dead = 2 ** 22 + 12345;
  assert.equal(pidAlive(dead), false);
  assert.equal(seenRun({ id: 'x', state: 'running', started: '', pid: dead, machine: 'linux:another-box' }).state, 'running', 'its pid means nothing here');
  assert.equal(seenRun({ id: 'x', state: 'paused', started: '', pid: dead, machine: 'linux:another-box' }).state, 'paused');
  assert.equal(seenRun({ id: 'x', state: 'running', started: '', pid: dead, machine: machineId() }).state, 'interrupted', 'this machine\'s dead pid is gone');
  assert.equal(seenRun({ id: 'x', state: 'running', started: '', pid: dead }).state, 'interrupted', 'an older event with no machine is this machine\'s');
  await ledger.apply({ type: 'create', title: 'Shared' });
  await ledger.apply({ type: 'run', thread: 't1', run: 'r1', state: 'running', pid: dead, machine: 'linux:another-box' }, 'optchat');
  assert.equal(ledger.thread('t1')?.runs[0].machine, 'linux:another-box');
  assert.match(ledgerBlock(ledger.state())!, /agents: r1 running/, 'a live run on another host stays live in the block');
  // The same run picked up here (a resume) is this machine's from then on.
  await ledger.apply({ type: 'run', thread: 't1', run: 'r1', state: 'running', pid: dead }, 'optchat');
  assert.equal(ledger.thread('t1')?.runs[0].machine, undefined);
  assert.match(ledgerBlock(ledger.state())!, /r1 interrupted \(its session is gone\)/);
  // recordRun stamps this machine.
  recordRun(ledger, { id: 'r2', state: 'running', thread: 't1' }, () => assert.fail('no warning'));
  await ledger.settle();
  assert.deepEqual(ledger.thread('t1')?.runs.find(r => r.id === 'r2'), { id: 'r2', state: 'running', started: ledger.thread('t1')!.runs.find(r => r.id === 'r2')!.started, pid: process.pid, machine: machineId() });
});

test('the status block puts threads with open questions first and names them in the overflow line, whatever their status', async () => {
  const dir = profile(), ledger = new Ledger(dir, clock());
  for (let i = 1; i <= 30; i++) await ledger.apply({ type: 'create', title: `Thread number ${i} ${'with a long title '.repeat(5)}` });
  // t1 is the oldest and still says running: by status and date alone it would come last and be cut.
  await ledger.apply({ type: 'ask', thread: 't1', text: 'Merge it?' });
  for (let i = 2; i <= 30; i++) await ledger.apply({ type: 'note', thread: `t${i}`, text: 'moved' });
  const first = ledgerBlock(ledger.state())!.split('\n')[1];
  assert.match(first, /^t1 · running/, 'a thread waiting on the user leads even when its status was not set to needs-user');
  // Many waiting threads: the ones that don't fit still say they wait on the user.
  for (let i = 2; i <= 30; i++) await ledger.apply({ type: 'ask', thread: `t${i}`, text: `Question ${i} ${'long '.repeat(20)}` });
  const block = ledgerBlock(ledger.state())!, overflow = block.split('\n').at(-1)!;
  assert.match(overflow, /^\+\d+ more open: /);
  assert.match(overflow, /t\d+ \(running, 1 open question\)/, 'never reduced to "(running)" while a question waits');
  assert.doesNotMatch(overflow, /t\d+ \(running\)/);
});

test('a nested agent that names a thread in its spawn anyway does not put its child on the main agent\'s thread', async () => {
  const dir = profile(), runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models.json'), refreshOnCreate: false });
  runtime.registerProvider('optchat-test', {
    baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
    models: [{ id: 'child', name: 'Synthetic child', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple(m, context) {
      const delegating = JSON.stringify(context.messages.filter(x => x.role === 'user')).includes('delegate') && !context.messages.some(x => x.role === 'toolResult');
      const message: AssistantMessage = { role: 'assistant', api: m.api, provider: m.provider, model: m.id, timestamp: Date.now(), usage: emptyUsage(), stopReason: delegating ? 'toolUse' : 'stop',
        content: delegating ? [{ type: 'toolCall', id: 'spawn-1', name: 'spawn', arguments: { tasks: [{ task: 'grandchild', thread: 't1' }] } }] : [{ type: 'text', text: 'done' }] };
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => { stream.push({ type: 'done', reason: delegating ? 'toolUse' : 'stop', message }); stream.end(); });
      return stream;
    },
  });
  const ledger = new Ledger(dir), recorded: Pick<RunInfo, 'id' | 'thread'>[] = [];
  await ledger.apply({ type: 'create', title: 'Work' });
  const memory = new Memory(join(dir, 'memory'), async input => input.source.slice(0, 100), () => {});
  const children = new Children(memory, new ModelRegistry(runtime), () => ({ provider: 'optchat-test', model: 'child', thinking: 'minimal' }), () => '', async () => {}, () => {}, join(dir, 'branch'),
    { settings: () => ({ subagentLevels: 2, maxAgents: 4 }), onRun: info => { recorded.push({ id: info.id, thread: info.thread }); recordRun(ledger, info, () => {}); },
      createSession: options => createAgentSession({ ...options, modelRuntime: runtime }) });
  try {
    const [boss] = await children.spawn([{ task: 'delegate', thread: 't1' }], dir);
    await until(() => !children.active);
    await ledger.settle();
    const nested = [...children.history.records.values()].filter(r => r.parentId === boss);
    assert.equal(nested.length, 1, 'the nested spawn ran');
    assert.equal(nested[0].thread, undefined, 'its thread was dropped');
    assert.deepEqual(ledger.thread('t1')!.runs.map(r => r.id), [boss], 'only the main agent\'s run is on the thread');
    assert.ok(recorded.every(r => r.id === boss));
  } finally { await children.close(); await memory.close(); }
});

test('processes recovering a dead holder\'s lock at once: one takes it, the rest are told it is busy, none fails', { timeout: 60_000 }, async () => {
  const fixture = (name: string) => new URL(`./fixtures/${name}`, import.meta.url).pathname;
  const message = (child: ReturnType<typeof forkProcess>) => new Promise<string>(done => child.once('message', m => done(String(m))));
  for (let round = 0; round < 12; round++) {
    const path = lockPath(profile(), 'ledger');
    const holder = forkProcess(fixture('hold-lock.ts'), [path], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    assert.equal(await message(holder), 'held');
    holder.kill('SIGKILL'); await new Promise(r => holder.once('exit', r));
    const racers = Array.from({ length: 8 }, () => forkProcess(fixture('race-lock.ts'), [path], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] }));
    try {
      await Promise.all(racers.map(message));
      const results = await Promise.all(racers.map(r => { const m = message(r); r.send('go'); return m; }));
      assert.deepEqual(results.filter(r => r !== 'held' && r !== 'busy'), [], 'no racer fails with a raw error');
      assert.ok(results.filter(r => r === 'held').length <= 1, `one holder at most: ${results.join(', ')}`);
    } finally { for (const r of racers) r.kill('SIGKILL'); }
  }
});
