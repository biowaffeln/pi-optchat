import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type ExtensionFactory, type ExtensionUIContext } from '@earendil-works/pi-coding-agent';
import optchat from '../src/index.ts';
import { createProfile, lastProfile, loadConfig, profilePath, rememberProfile, saveConfig } from '../src/profiles.ts';
import { lockPath, takeLock } from '../src/locks.ts';
import { textContent } from '../src/transcript.ts';
import { Ledger, LEDGER_HEAD } from '../src/ledger.ts';
import { emptyUsage } from '../src/usage.ts';
import { removeDir } from './support.ts';

// Short paths: lock sockets have a ~103-byte limit on macOS. Windows uses a hashed named pipe, so any directory fits.
const root = mkdtempSync(process.platform === 'win32' ? join(tmpdir(), 'oc-headless-') : '/tmp/oc-headless-');
const oldHome = process.env.OPTCHAT_HOME;
process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
process.env.OPTCHAT_HOME = join(root, 'home');
after(() => {
  if (oldHome === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = oldHome;
  removeDir(root);
});
for (const name of ['work', 'personal']) {
  createProfile(name);
  saveConfig(profilePath(name), { ...loadConfig(profilePath(name)), compactor: { provider: 'fixture', model: 'fixture', thinking: 'off' }, subagent: { provider: 'fixture', model: 'fixture', thinking: 'off' } });
}
rememberProfile('personal');

/** A headless Pi (print or RPC) whose model answers "OK to: <prompt>" and records what each call was sent. */
async function headless(mode: 'print' | 'rpc', options: { flag?: string; bound?: string; later?: ExtensionFactory } = {}) {
  const dir = mkdtempSync(join(root, 's-'));
  const sent: string[] = [], errors: string[] = [];
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models.json'), refreshOnCreate: false });
  runtime.registerProvider('fixture', {
    baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
    models: [{ id: 'fixture', name: 'Fixture', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple(model, context) {
      sent.push(JSON.stringify(context.messages));
      const last = context.messages.at(-1);
      const prompt = textContent(last && 'content' in last ? last.content : '');
      const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: `OK to: ${prompt}` }],
        api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: 'stop', usage: emptyUsage() };
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => { stream.push({ type: 'start', partial: message }); stream.push({ type: 'done', reason: 'stop', message }); stream.end(); });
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

test('a headless run without a binding or --optchat-profile is plain Pi: it answers, and no profile is picked or created', async () => {
  for (const mode of ['print', 'rpc'] as const) {
    const pi = await headless(mode);
    try {
      assert.equal(await pi.ask('Say OK'), 'OK to: Say OK', `${mode}: the prompt reaches the model`);
      assert.deepEqual(pi.errors, []);
      assert.deepEqual(pi.bindings(), [], `${mode}: the session stays unbound`);
      assert.doesNotMatch(pi.sent[0], /You are OptChat/, `${mode}: Pi's own prompt is untouched`);
    } finally { await pi.close(); }
  }
  assert.ok(!existsSync(profilePath('default')), 'no default profile is created');
  assert.equal(lastProfile(), 'personal', 'the last-used profile is unchanged');
});

test('--optchat-profile still opens that profile headlessly', async () => {
  const pi = await headless('print', { flag: 'work' });
  try {
    assert.match(await pi.ask('Say OK') ?? '', /^OK to: <chat>[^]*Say OK$/, 'the prompt runs with the OptChat view');
    assert.deepEqual(pi.errors, []);
    assert.deepEqual(pi.bindings(), [{ name: 'work' }]);
    assert.match(pi.sent[0], /You are OptChat/);
  } finally { await pi.close(); }
});

test('in an RPC host (Pi Web), /optchat profile <name> as the first message binds that session in place', async () => {
  // No commandContextActions are bound, so ctx.newSession() throws, as Pi Web's does.
  const pi = await headless('rpc');
  try {
    await pi.ask('/optchat profile work');
    assert.deepEqual(pi.bindings(), [{ name: 'work' }]);
    assert.match(await pi.ask('Say OK') ?? '', /^OK to: <chat>[^]*Say OK$/, 'the next prompt runs with the OptChat view');
    assert.match(pi.sent[0], /You are OptChat/);
    await pi.ask('/optchat profile personal');
    assert.deepEqual(pi.bindings(), [{ name: 'work' }], 'a session with messages keeps its profile');
    assert.match(pi.notes.at(-1) ?? '', /^Run \/optchat profile personal as the first message of a new session/);
    assert.deepEqual(pi.errors, []);
  } finally { await pi.close(); }
});

test('in an RPC host, /optchat profile <name> that cannot open saves no binding and blocks prompts instead of running without memory', async () => {
  // An OptChat from before branches holds the profile's legacy lock, expecting to be its only writer.
  const unlock = await takeLock(lockPath(profilePath('work'), 'lock'), () => 'work · PID 1 · elsewhere');
  try {
    for (const [why, name, error] of [['typo', 'wrok', /does not exist/], ['older OptChat', 'work', /open in an older OptChat \(work · PID 1 · elsewhere\)/]] as const) {
      const pi = await headless('rpc');
      try {
        await pi.ask(`/optchat profile ${name}`);
        assert.match(pi.notes.at(-1) ?? '', error, `${why}: the command says why`);
        assert.equal(await pi.ask('Say OK'), undefined, `${why}: the prompt is not answered`);
        assert.equal(pi.sent.length, 0, `${why}: nothing reaches the model`);
        assert.deepEqual(pi.bindings(), [], `${why}: no binding is saved`);
      } finally { await pi.close(); }
    }
  } finally { await unlock(); }
});

test('the model gets the system prompt Pi has now, with sections extensions loaded after OptChat add (Pi\'s built-in MCP)', async () => {
  const later: ExtensionFactory = pi => { pi.on('before_agent_start', event => { event.systemPromptOptions.sections.x = 'SECTION-FROM-LATER-EXTENSION'; }); };
  const pi = await headless('print', { flag: 'work', later });
  try {
    await pi.ask('Say OK');
    assert.match(pi.sent[0], /You are OptChat/);
    assert.match(pi.sent[0], /SECTION-FROM-LATER-EXTENSION/);
  } finally { await pi.close(); }
});

test('a requested profile that cannot open fails visibly and does not run without memory', async () => {
  const unlock = await takeLock(lockPath(profilePath('work'), 'lock'), () => 'work · PID 1 · elsewhere');
  try {
    for (const [why, options] of [['typo', { flag: 'wrok' }], ['older OptChat', { bound: 'work' }], ['deleted', { bound: 'gone' }]] as const) {
      const pi = await headless('print', options);
      try {
        assert.equal(pi.errors.length, 1, `${why}: Pi reports the error (stderr in print mode)`);
        if (why === 'older OptChat') assert.match(pi.errors[0], /Close that Pi first/);
        assert.equal(await pi.ask('Say OK'), undefined, `${why}: the prompt is not answered without memory`);
        assert.equal(pi.sent.length, 0);
      } finally { await pi.close(); }
    }
  } finally { await unlock(); }
});

test('OptChat wires the ledger in: the status message carries it, /optchat ledger shows it, and a dead session\'s run reads as gone', async () => {
  const ledger = new Ledger(profilePath('personal'));
  await ledger.apply({ type: 'create', title: 'Wired thread' });
  await ledger.apply({ type: 'ask', thread: 't1', text: 'Ship it?', recommendation: 'yes' });
  await ledger.apply({ type: 'run', thread: 't1', run: 'deadbeef', state: 'running', pid: 2 ** 22 + 12345 }, 'optchat');
  const pi = await headless('print', { flag: 'personal' });
  try {
    await pi.ask('Say OK');
    assert.deepEqual(pi.errors, []);
    const messages = JSON.parse(pi.sent[0]) as { role: string; content: unknown }[];
    const status = JSON.stringify(messages.at(-1)?.content);
    assert.ok(status.includes(LEDGER_HEAD), 'the last message is the status message with the ledger');
    assert.match(status, /t1 · running · Wired thread/); assert.match(status, /open q1: Ship it\? \(rec: yes\)/);
    assert.match(status, /deadbeef interrupted \(its session is gone\)/);
    assert.match(pi.sent[0], /The ledger holds the open work/, 'the system prompt explains it');
    await pi.ask('/optchat ledger');
    assert.match(pi.notes.at(-1) ?? '', /Open threads \(1\):[^]*Wired thread/);
  } finally { await pi.close(); }
});

test('/optchat answer records the answer as the user\'s and sends it to the agent as a turn; without a picker it lists the commands', async () => {
  createProfile('answers');
  saveConfig(profilePath('answers'), { ...loadConfig(profilePath('answers')), compactor: { provider: 'fixture', model: 'fixture', thinking: 'off' }, subagent: { provider: 'fixture', model: 'fixture', thinking: 'off' } });
  const ledger = new Ledger(profilePath('answers'));
  await ledger.apply({ type: 'create', title: 'Answer thread' });
  await ledger.apply({ type: 'ask', thread: 't1', text: 'Delete the old copy?', recommendation: 'Delete it', options: ['Delete it', 'Keep it'] });
  const pi = await headless('print', { flag: 'answers' });
  try {
    await pi.ask('/optchat answer');
    assert.match(pi.notes.at(-1) ?? '', /^Open questions \(1\):\nq1 · t1 Answer thread · waiting [^\n]+\n {2}Delete the old copy\? \[1 Delete it \/ 2 Keep it\] \(rec: Delete it\)\n {2}\/optchat answer t1 <answer>$/);
    await pi.ask('/optchat answer t9 yes');
    assert.match(pi.notes.at(-1) ?? '', /No ledger thread t9/);
    assert.equal(pi.sent.length, 0, 'listing and errors start no turn');
    await pi.ask('/optchat answer t1 2');
    const deadline = Date.now() + 10000;
    const main = () => pi.sent.filter(m => m.includes('You are OptChat'));
    while (!main().length && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
    assert.equal(main().length, 1, 'the answer starts a turn');
    const turn = main()[0];
    assert.ok(turn.includes(JSON.stringify('[ledger answer] My answer to q1 on thread t1 "Answer thread":\n> Delete the old copy?\nKeep it\n(Recorded').slice(1, -1)), 'the agent gets the message');
    const q = new Ledger(profilePath('answers')).state().threads[0].questions[0];
    assert.deepEqual([q.answer, q.answeredBy], ['Keep it', 'user']);
    // A prompt sent while Pi settles the turn waits for that, so this waits for the note.
    const notes = pi.notes.length;
    await pi.ask('/optchat answer t1 1');
    while (pi.notes.length === notes && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
    assert.match(pi.notes.at(-1) ?? '', /t1 has no open question\. q1 was already answered by you: Keep it/);
    assert.deepEqual(pi.errors, []);
  } finally { await pi.close(); }
});
