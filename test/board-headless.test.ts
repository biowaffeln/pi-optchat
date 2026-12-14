import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type ExtensionFactory, type ExtensionUIContext } from '@earendil-works/pi-coding-agent';
import optchat from '../src/index.ts';
import { createProfile, loadConfig, profilePath, saveConfig } from '../src/profiles.ts';
import { textContent } from '../src/transcript.ts';
import { Ledger } from '../src/ledger.ts';
import { readOutbox } from '../src/board/outbox.ts';
import { boardConfigFile } from '../src/board/server.ts';
import { emptyUsage } from '../src/usage.ts';
import { removeDir } from './support.ts';

// The board end to end in a real (headless) Pi with OptChat: /optchat board serves it, an answer posted over HTTP is recorded
// as the user's and reaches the session as a turn. The harness is test/headless.test.ts's.

const root = mkdtempSync(process.platform === 'win32' ? join(tmpdir(), 'oc-board-') : '/tmp/oc-board-');
const oldHome = process.env.OPTCHAT_HOME, oldPort = process.env.OPTCHAT_BOARD_PORT;
process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
process.env.OPTCHAT_HOME = join(root, 'home');
after(() => {
  if (oldHome === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = oldHome;
  if (oldPort === undefined) delete process.env.OPTCHAT_BOARD_PORT; else process.env.OPTCHAT_BOARD_PORT = oldPort;
  removeDir(root);
});

/** A headless Pi (print or RPC) whose model answers "OK to: <prompt>" and records what each call was sent. */
async function headless(mode: 'print' | 'rpc', options: { flag?: string; bound?: string; later?: ExtensionFactory; delay?: () => number;
  reply?: (call: number) => AssistantMessage['content'] | Promise<AssistantMessage['content']> } = {}) {
  const dir = mkdtempSync(join(root, 's-'));
  const sent: string[] = [], errors: string[] = [];
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models.json'), refreshOnCreate: false });
  runtime.registerProvider('fixture', {
    baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
    models: [{ id: 'fixture', name: 'Fixture', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple(model, context) {
      sent.push(JSON.stringify(context.messages));
      const last = context.messages.at(-1);
      const prompt = textContent(last && 'content' in last ? last.content : ''), call = sent.length;
      const stream = createAssistantMessageEventStream();
      const reply = () => void (async () => {
        const content = options.reply ? await options.reply(call) : [{ type: 'text' as const, text: `OK to: ${prompt}` }];
        const message: AssistantMessage = { role: 'assistant', content, api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
          stopReason: content.some(c => c.type === 'toolCall') ? 'toolUse' : 'stop', usage: emptyUsage() };
        stream.push({ type: 'start', partial: message }); stream.push({ type: 'done', reason: message.stopReason as 'stop', message }); stream.end();
      })();
      const delay = options.delay?.() ?? 0;
      if (delay) setTimeout(reply, delay); else queueMicrotask(reply);
      return stream;
    },
  });
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: 'off', retry: { enabled: false } });
  const loader = new DefaultResourceLoader({ cwd: dir, agentDir: join(dir, 'agent'), settingsManager,
    noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, extensionFactories: [optchat, ...options.later ? [options.later] : []] });
  await loader.reload();
  const manager = SessionManager.create(dir, join(dir, 'sessions'));
  if (options.bound) manager.appendCustomEntry('optchat.profile', { name: options.bound });
  const { session } = await createAgentSession({ modelRuntime: runtime, model: runtime.getModel('fixture', 'fixture'), resourceLoader: loader, settingsManager, sessionManager: manager, tools: [] });
  if (options.flag) session.extensionRunner.setFlagValue('optchat-profile', options.flag);
  // RPC hosts have a real UI, but a dialog there can hang the host (pi-acp), so any select fails the test.
  const notes: string[] = [];
  const uiContext: ExtensionUIContext = { ...session.extensionRunner.getUIContext(), notify: message => { notes.push(message); },
    select: async () => { throw new Error('a headless session must not ask for a profile'); } };
  await session.bindExtensions({ uiContext, mode, onError: error => { errors.push(error.error); } });
  const ask = async (text: string) => {
    await session.prompt(text);
    const reply = session.state.messages.at(-1);
    return reply?.role === 'assistant' ? textContent(reply.content) : undefined;
  };
  const bindings = () => manager.getEntries().flatMap(e => e.type === 'custom' && e.customType === 'optchat.profile' ? [e.data] : []);
  const close = async () => { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose(); };
  return { ask, bindings, close, errors, notes, sent };
}


async function freePort() {
  const s = createServer(); await new Promise<void>(r => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as { port: number }).port; await new Promise(r => s.close(r)); return port;
}
function post(port: number, path: string, token: string, body: unknown) {
  return new Promise<{ status: number; body: string }>((done, fail) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'POST', agent: false, headers: { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json', 'x-board-token': token } }, res => {
      let text = ''; res.on('data', d => { text += d; }); res.on('end', () => done({ status: res.statusCode!, body: text }));
    });
    req.on('error', fail); req.end(JSON.stringify(body));
  });
}
const until = async (check: () => boolean, ms = 10_000) => { const deadline = Date.now() + ms; while (!check() && Date.now() < deadline) await new Promise(r => setTimeout(r, 20)); return check(); };
const fixture = (name: string) => {
  createProfile(name);
  saveConfig(profilePath(name), { ...loadConfig(profilePath(name)), compactor: { provider: 'fixture', model: 'fixture', thinking: 'off' }, subagent: { provider: 'fixture', model: 'fixture', thinking: 'off' } });
  return profilePath(name);
};

test('/optchat board serves the board; an answer from the browser is recorded once and starts a turn in the session', async () => {
  const dir = fixture('boarded'), port = await freePort();
  process.env.OPTCHAT_BOARD_PORT = String(port);
  const ledger = new Ledger(dir);
  await ledger.apply({ type: 'create', title: 'Board thread' });
  await ledger.apply({ type: 'ask', thread: 't1', text: 'Delete the old copy?', recommendation: 'Delete it', options: ['Delete it', 'Keep it'] });
  const pi = await headless('rpc', { flag: 'boarded' });
  try {
    await pi.ask('/optchat board');
    assert.match(pi.notes.at(-1) ?? '', new RegExp(`Board for boarded: http://127\\.0\\.0\\.1:${port}/ \\(served by this session\\)`));
    await pi.ask('/optchat board');
    assert.match(pi.notes.at(-1) ?? '', /served by this session/, 'a second start finds the first');
    const token = (JSON.parse(readFileSync(boardConfigFile(dir), 'utf8')) as { token: string }).token;
    const res = await post(port, '/api/answer', token, { request: 'browser-1', question: 'q1', answer: 'Keep it' });
    assert.equal(res.status, 200, res.body);
    const main = () => pi.sent.filter(m => m.includes('You are OptChat'));
    assert.ok(await until(() => main().some(m => m.includes('[board answer] My answer to q1 on thread t1'))), 'the answer reaches the model as a turn');
    const q = new Ledger(dir).state().threads[0].questions[0];
    assert.deepEqual([q.answer, q.answeredBy], ['Keep it', 'user']);
    const retry = await post(port, '/api/answer', token, { request: 'browser-1', question: 'q1', answer: 'Keep it' });
    assert.equal(retry.status, 200, 'a retried request gets its first result');
    await new Promise(r => setTimeout(r, 1500));
    assert.equal(main().filter(m => m.includes('[board answer]')).length >= 1, true);
    assert.equal(readOutbox(dir).length, 1); assert.equal(readOutbox(dir)[0].claims.length, 1, 'delivered once');
    const msg = await post(port, '/api/message', token, { request: 'browser-2', thread: 't1', text: 'also clean up the tmp folder' });
    assert.equal(msg.status, 200, msg.body);
    assert.ok(await until(() => main().some(m => m.includes('[board message] On thread t1'))), 'a message reaches it too');
    assert.deepEqual(pi.errors, []);
  } finally { await pi.close(); delete process.env.OPTCHAT_BOARD_PORT; }
});

test('an answer recorded while no session is open is delivered when the next one opens, once', async () => {
  const dir = fixture('later');
  const ledger = new Ledger(dir);
  await ledger.apply({ type: 'create', title: 'Waiting thread' });
  await ledger.apply({ type: 'ask', thread: 't1', text: 'Ship it?' });
  const { submit } = await import('../src/board/outbox.ts');
  await submit(dir, { kind: 'answer', request: 'r1', question: 'q1', answer: 'yes, ship it' });
  // Recorded before any session runs: the ledger has it as the user's, and the outbox holds it for the next session.
  const q = new Ledger(dir).state().threads[0].questions[0];
  assert.deepEqual([q.answer, q.answeredBy], ['yes, ship it', 'user']);
  assert.equal(readOutbox(dir)[0].delivered, undefined);
  const pi = await headless('rpc', { flag: 'later' });
  try {
    const main = () => pi.sent.filter(m => m.includes('You are OptChat') && m.includes('[board answer] My answer to q1'));
    assert.ok(await until(() => main().length > 0), 'delivered on open');
    // One plain user message: the thread, the quoted question, the answer, and that it is recorded already.
    const text = JSON.stringify('[board answer] My answer to q1 on thread t1 "Waiting thread":\n> Ship it?\nyes, ship it\n'
      + '(Sent from the OptChat board and already recorded in the ledger as resolved; no ledger resolve needed. Act on it.)').slice(1, -1);
    assert.ok(main()[0].includes(text), 'the agent gets the message as it was recorded');
    assert.equal(readOutbox(dir)[0].claims.length, 1);
    assert.ok(readOutbox(dir)[0].delivered, 'the outbox marks it delivered');
  } finally { await pi.close(); }
  const second = await headless('rpc', { flag: 'later' });
  try {
    await new Promise(r => setTimeout(r, 1500));
    assert.equal(second.sent.length, 0, 'the next session starts no turn: it was delivered already');
    // The first session logged it delivered once it was in its chat, so the second leaves it alone.
    assert.equal(readOutbox(dir)[0].claims.length, 1); assert.ok(readOutbox(dir)[0].delivered);
  } finally { await second.close(); }
});

test('a one-shot print run neither claims nor serves: a waiting answer stays for an interactive or RPC session', async () => {
  const dir = fixture('oneshot');
  const ledger = new Ledger(dir);
  await ledger.apply({ type: 'create', title: 'Print thread' });
  await ledger.apply({ type: 'ask', thread: 't1', text: 'Ship it?' });
  const { submit } = await import('../src/board/outbox.ts');
  await submit(dir, { kind: 'answer', request: 'r1', question: 'q1', answer: 'yes' });
  const pi = await headless('print', { flag: 'oneshot' });
  try {
    await pi.ask('hello');
    await new Promise(r => setTimeout(r, 1500));
    assert.ok(!pi.sent.some(m => m.includes('[board answer] My answer')), 'the answer is not run in the print session');
    assert.equal(readOutbox(dir)[0].claims.length, 0);
    await pi.ask('/optchat board');
    assert.match(pi.notes.at(-1) ?? '', /needs an interactive or RPC session/);
  } finally { await pi.close(); }
});

test('the same board message twice reaches the model twice', async () => {
  const dir = fixture('twice'), port = await freePort();
  process.env.OPTCHAT_BOARD_PORT = String(port);
  const ledger = new Ledger(dir);
  await ledger.apply({ type: 'create', title: 'Twice thread' });
  const pi = await headless('rpc', { flag: 'twice' });
  try {
    await pi.ask('/optchat board');
    const token = (JSON.parse(readFileSync(boardConfigFile(dir), 'utf8')) as { token: string }).token;
    const calls = () => pi.sent.filter(m => m.includes('You are OptChat') && m.includes('[board message] On thread t1')).length;
    for (const request of ['m1', 'm2']) {
      const before = calls();
      assert.equal((await post(port, '/api/message', token, { request, thread: 't1', text: 'continue' })).status, 200);
      assert.ok(await until(() => calls() > before), `${request} reaches the model`);
    }
  } finally { await pi.close(); delete process.env.OPTCHAT_BOARD_PORT; }
});

test('two answers waiting when a session opens both reach the model, one after the other', async () => {
  const dir = fixture('two');
  const ledger = new Ledger(dir);
  await ledger.apply({ type: 'create', title: 'Thread A' });
  await ledger.apply({ type: 'ask', thread: 't1', text: 'Ship it?' });
  await ledger.apply({ type: 'ask', thread: 't1', text: 'Tag it?' });
  const { submit } = await import('../src/board/outbox.ts');
  await submit(dir, { kind: 'answer', request: 'r1', question: 'q1', answer: 'ANSWER-ONE' });
  await submit(dir, { kind: 'answer', request: 'r2', question: 'q2', answer: 'ANSWER-TWO' });
  const pi = await headless('rpc', { flag: 'two' });
  try {
    const main = () => pi.sent.filter(m => m.includes('You are OptChat'));
    assert.ok(await until(() => main().some(m => m.includes('ANSWER-ONE')) && main().some(m => m.includes('ANSWER-TWO'))), 'both answers reach the model');
    assert.ok(await until(() => readOutbox(dir).every(i => i.delivered)), 'both are marked delivered once they are in the chat');
    assert.deepEqual(readOutbox(dir).map(i => i.claims.length), [1, 1]);
    assert.deepEqual(pi.errors, []);
  } finally { await pi.close(); }
});

test('an answer steered into a running turn and still queued when the session quits is delivered by the next session', async () => {
  const dir = fixture('quit');
  const ledger = new Ledger(dir);
  await ledger.apply({ type: 'create', title: 'Thread A' });
  await ledger.apply({ type: 'ask', thread: 't1', text: 'Ship it?' });
  const { submit } = await import('../src/board/outbox.ts');
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  const pi = await headless('rpc', { flag: 'quit', reply: async call => { if (call === 1) await gate; return [{ type: 'text', text: `reply ${call}` }]; } });
  const turn = pi.ask('TYPED-MESSAGE do something long').catch(() => undefined);
  assert.ok(await until(() => pi.sent.length >= 1), 'the turn is in its model step');
  await submit(dir, { kind: 'answer', request: 'r1', question: 'q1', answer: 'ANSWER-ONE' });
  assert.ok(await until(() => readOutbox(dir)[0].claims.length > 0), 'the session takes it mid-turn');
  assert.equal(readOutbox(dir)[0].delivered, undefined, 'not delivered while it only sits in Pi\'s queue');
  await pi.close();
  release(); await turn;
  assert.equal(readOutbox(dir)[0].claims.length, 0, 'released on quit');
  const next = await headless('rpc', { flag: 'quit' });
  try {
    assert.ok(await until(() => next.sent.some(m => m.includes('You are OptChat') && m.includes('[board answer] My answer to q1'))), 'the next session delivers it');
    assert.ok(await until(() => !!readOutbox(dir)[0].delivered));
  } finally { await next.close(); }
});

test('a board message Pi never takes is logged dropped after Pi sits idle, and a message the user types meanwhile does not count as it', async () => {
  const dir = fixture('swallowed');
  const ledger = new Ledger(dir);
  await ledger.apply({ type: 'create', title: 'Thread A' });
  await ledger.apply({ type: 'ask', thread: 't1', text: 'Ship it?' });
  const { submit } = await import('../src/board/outbox.ts');
  const old = process.env.OPTCHAT_BOARD_DROP_MS; process.env.OPTCHAT_BOARD_DROP_MS = '1500';
  // Another extension takes the board's input, as Pi does with a prompt that fails before the turn starts.
  const later: ExtensionFactory = pi => { pi.on('input', event => event.text.startsWith('[board answer]') ? { action: 'handled' } : { action: 'continue' }); };
  const pi = await headless('rpc', { flag: 'swallowed', later });
  try {
    await submit(dir, { kind: 'answer', request: 'r1', question: 'q1', answer: 'yes' });
    assert.ok(await until(() => readOutbox(dir)[0].claims.length > 0));
    await pi.ask('hello there');
    assert.equal(readOutbox(dir)[0].delivered, undefined, 'the user\'s own message is not the board\'s');
    assert.ok(await until(() => readOutbox(dir)[0].dropped >= 1), 'logged dropped once Pi sat idle without it');
    assert.equal(readOutbox(dir)[0].delivered, undefined);
  } finally { await pi.close(); if (old === undefined) delete process.env.OPTCHAT_BOARD_DROP_MS; else process.env.OPTCHAT_BOARD_DROP_MS = old; }
});

test('a board answer that arrives mid-turn is steered into that turn, not held until it ends', async () => {
  const dir = fixture('steer');
  const ledger = new Ledger(dir);
  await ledger.apply({ type: 'create', title: 'Steer thread' });
  await ledger.apply({ type: 'ask', thread: 't1', text: 'Ship it?' });
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  const reply = async (call: number): Promise<AssistantMessage['content']> => {
    if (call === 1) { await gate; return [{ type: 'toolCall', id: 'c1', name: 'peers', arguments: {} }]; }
    return [{ type: 'text', text: `reply ${call}` }];
  };
  const pi = await headless('rpc', { flag: 'steer', reply });
  try {
    const going = pi.ask('go');
    assert.ok(await until(() => pi.sent.length >= 1));
    const { submit } = await import('../src/board/outbox.ts');
    await submit(dir, { kind: 'answer', request: 'r1', question: 'q1', answer: 'yes' });
    assert.ok(await until(() => readOutbox(dir)[0].claims.length > 0), 'taken mid-turn');
    release(); await going;
    assert.ok(pi.sent[1]?.includes('[board answer] My answer to q1'), 'the call right after the tool call has it (steer, not follow-up)');
    assert.ok(await until(() => !!readOutbox(dir)[0].delivered));
  } finally { await pi.close(); }
});

test('a session with an import in progress takes nothing from the board', async () => {
  const dir = fixture('importing');
  const ledger = new Ledger(dir);
  await ledger.apply({ type: 'create', title: 'Import thread' });
  await ledger.apply({ type: 'ask', thread: 't1', text: 'Ship it?' });
  const { submit } = await import('../src/board/outbox.ts');
  await submit(dir, { kind: 'answer', request: 'r1', question: 'q1', answer: 'yes' });
  mkdirSync(join(dir, 'imports'), { recursive: true });
  const id = '00000000-0000-4000-8000-000000000000';
  writeFileSync(join(dir, 'imports', 'pending.json'), JSON.stringify({ id, mode: 'append', previous: '.', target: `memories/${id}`, created: '2026-12-09', added: 1, skipped: 0, total: 1, inputBytes: 1 }));
  const pi = await headless('rpc', { flag: 'importing' });
  try {
    await new Promise(r => setTimeout(r, 1500));
    assert.equal(readOutbox(dir)[0].claims.length, 0, 'nothing claimed while the import is open');
    assert.ok(!pi.sent.some(m => m.includes('[board answer]')));
  } finally { await pi.close(); rmSync(join(dir, 'imports'), { recursive: true }); }
});

test('a second copy of a delivered board answer (an old steer Pi kept, sent again) reaches the model only once', async () => {
  const dir = fixture('dupe');
  const ledger = new Ledger(dir);
  await ledger.apply({ type: 'create', title: 'Dupe thread' });
  await ledger.apply({ type: 'ask', thread: 't1', text: 'Ship it?' });
  const { submit } = await import('../src/board/outbox.ts');
  const copy = '[board answer] My answer to q1 on thread t1 "Dupe thread":\n> Ship it?\nyes\n(Sent from the OptChat board and already recorded in the ledger as resolved; no ledger resolve needed. Act on it.)';
  let send!: (text: string) => void;
  const later: ExtensionFactory = pi => { send = text => pi.sendUserMessage(text, { deliverAs: 'steer' }); };
  // In the next run's first step, Pi sends the old steer again (as after an abort), and the step makes a tool call so the
  // following call carries it.
  const reply = async (call: number): Promise<AssistantMessage['content']> => {
    if (call === 2) { send(copy); return [{ type: 'toolCall', id: 'c1', name: 'peers', arguments: {} }]; }
    return [{ type: 'text', text: `reply ${call}` }];
  };
  await submit(dir, { kind: 'answer', request: 'r1', question: 'q1', answer: 'yes' });
  const pi = await headless('rpc', { flag: 'dupe', later, reply });
  try {
    assert.ok(await until(() => !!readOutbox(dir)[0].delivered && pi.sent.length >= 1));
    await new Promise(r => setTimeout(r, 300));
    await pi.ask('next');
    assert.ok(await until(() => pi.sent.length >= 3));
    // The copy is dropped from the turn, as a duplicate report is: after "next", the model sees no board answer again.
    const tail = pi.sent[2].slice(pi.sent[2].indexOf('"text":"next"'));
    assert.ok(pi.sent[2].includes('"text":"next"') && pi.sent[2].includes('"toolName":"peers"'), 'the call after the tool call');
    assert.ok(!tail.includes('[board answer]'), 'the copy is not in the turn');
    assert.deepEqual(pi.errors, []);
  } finally { await pi.close(); }
});
