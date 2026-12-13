import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type ExtensionFactory, type ExtensionUIContext } from '@earendil-works/pi-coding-agent';
import optchat from '../src/index.ts';
import { createProfile, lastProfile, loadConfig, profilePath, rememberProfile, saveConfig } from '../src/profiles.ts';
import { lockPath, takeLock } from '../src/locks.ts';
import { textContent } from '../src/transcript.ts';
import { answerMessage, Ledger, LEDGER_HEAD } from '../src/ledger.ts';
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
type Content = AssistantMessage['content'];
async function headless(mode: 'print' | 'rpc' | 'tui', options: { flag?: string; bound?: string; later?: ExtensionFactory; ui?: Partial<ExtensionUIContext>;
  reply?: (call: number, prompt: string) => Content | Promise<Content> } = {}) {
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
      void (async () => {
        const content = options.reply ? await options.reply(call, prompt) : [{ type: 'text' as const, text: `OK to: ${prompt}` }];
        const message: AssistantMessage = { role: 'assistant', content, api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
          stopReason: content.some(c => c.type === 'toolCall') ? 'toolUse' : 'stop', usage: emptyUsage() };
        stream.push({ type: 'start', partial: message }); stream.push({ type: 'done', reason: message.stopReason as 'stop', message }); stream.end();
      })();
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
    select: async () => { throw new Error('a headless session must not ask for a profile'); }, ...options.ui };
  await session.bindExtensions({ uiContext, mode, onError: error => { errors.push(error.error); } });
  const ask = async (text: string) => {
    await session.prompt(text);
    const reply = session.state.messages.at(-1);
    return reply?.role === 'assistant' ? textContent(reply.content) : undefined;
  };
  const bindings = () => manager.getEntries().flatMap(e => e.type === 'custom' && e.customType === 'optchat.profile' ? [e.data] : []);
  const close = async () => { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose(); };
  return { ask, bindings, close, errors, notes, sent, session };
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

const answerProfile = async (name: string, options?: string[]) => {
  createProfile(name);
  saveConfig(profilePath(name), { ...loadConfig(profilePath(name)), compactor: { provider: 'fixture', model: 'fixture', thinking: 'off' }, subagent: { provider: 'fixture', model: 'fixture', thinking: 'off' } });
  const ledger = new Ledger(profilePath(name));
  await ledger.apply({ type: 'create', title: 'Answer thread' });
  await ledger.apply({ type: 'ask', thread: 't1', text: 'Delete the old copy?', recommendation: options ? undefined : 'Delete it', options: options ?? ['Delete it', 'Keep it'] });
  return ledger;
};
const question = (name: string) => new Ledger(profilePath(name)).state().threads[0].questions[0];
const ANSWER_HEAD = '[ledger answer] My answer to q1 on thread t1 \\"Answer thread\\":\\n> Delete the old copy?\\n';

test('/optchat answer in print mode: the turn runs before the command returns, the answer is the user\'s, and the notice says so', async () => {
  await answerProfile('answers');
  const pi = await headless('print', { flag: 'answers' });
  try {
    await pi.ask('/optchat answer');
    assert.match(pi.notes.at(-1) ?? '', /^Open questions \(1\):\nq1 · t1 Answer thread · waiting [^\n]+\n {2}Delete the old copy\? \[1 Delete it \/ 2 Keep it\] \(rec: Delete it\)\n {2}\/optchat answer q1 <answer>$/);
    await pi.ask('/optchat answer t9 yes');
    assert.match(pi.notes.at(-1) ?? '', /No ledger thread t9/);
    assert.equal(pi.sent.length, 0, 'listing and errors start no turn');
    await pi.ask('/optchat answer t1 2');
    // Print mode disposes Pi when the command returns, so the turn has run by then.
    const main = pi.sent.filter(m => m.includes('You are OptChat'));
    assert.equal(main.length, 1, 'the answer ran a turn before the command returned');
    assert.ok(main[0].includes(`${ANSWER_HEAD}Keep it\\n(Recorded`), 'the agent gets the message');
    assert.deepEqual([question('answers').answer, question('answers').answeredBy], ['Keep it', 'user']);
    assert.match(pi.notes.join('\n'), /Recorded your answer to q1 on t1; the agent has it\./);
    const notes = pi.notes.length;
    await pi.ask('/optchat answer t1 1');
    const deadline = Date.now() + 10000;
    while (pi.notes.length === notes && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
    assert.match(pi.notes.at(-1) ?? '', /t1 has no open question\. q1 was already answered by you: Keep it/);
    assert.deepEqual(pi.errors, []);
  } finally { await pi.close(); }
});

test('/optchat answer that never reaches the agent records nothing and says so; a paused import refuses it up front', async () => {
  await answerProfile('answers-lost');
  // Another extension swallows the message, as Pi does when a prompt fails before the turn starts.
  const later: ExtensionFactory = pi => { pi.on('input', event => event.text.startsWith('[ledger answer]') ? { action: 'handled' } : { action: 'continue' }); };
  const pi = await headless('print', { flag: 'answers-lost', later });
  try {
    await pi.ask('/optchat answer t1 keep it');
    assert.equal(question('answers-lost').answered, undefined, 'no resolve without delivery');
    assert.match(pi.notes.at(-1) ?? '', /has not reached the agent.*q1 is still open/);
    assert.doesNotMatch(pi.notes.join('\n'), /the agent has it/);
  } finally { await pi.close(); }
  const dir = profilePath('answers-lost');
  mkdirSync(join(dir, 'imports'), { recursive: true });
  const id = '00000000-0000-4000-8000-000000000000';
  writeFileSync(join(dir, 'imports', 'pending.json'), JSON.stringify({ id, mode: 'append', previous: '.', target: `memories/${id}`, created: '2026-12-09', added: 1, skipped: 0, total: 1, inputBytes: 1 }));
  const paused = await headless('print', { flag: 'answers-lost' });
  try {
    await paused.ask('/optchat answer t1 keep it');
    assert.match(paused.notes.at(-1) ?? '', /import in progress/);
    assert.equal(question('answers-lost').answered, undefined);
    assert.equal(paused.sent.length, 0);
  } finally { await paused.close(); rmSync(join(dir, 'imports'), { recursive: true }); }
});

test('/optchat answer mid-turn is steered into the running turn (not held for after it), and recorded when it arrives', async () => {
  await answerProfile('answers-busy');
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  const reply = async (call: number): Promise<Content> => {
    if (call === 1) { await gate; return [{ type: 'toolCall', id: 'c1', name: 'peers', arguments: {} }]; }
    return [{ type: 'text', text: `reply ${call}` }];
  };
  const pi = await headless('rpc', { flag: 'answers-busy', reply });
  try {
    const going = pi.ask('go');
    const deadline = Date.now() + 10000;
    while (pi.sent.length < 1 && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
    await pi.ask('/optchat answer t1 1');
    assert.equal(question('answers-busy').answered, undefined, 'not recorded before it reaches the agent');
    assert.doesNotMatch(pi.notes.join('\n'), /the agent has it/);
    release(); await going;
    assert.ok(pi.sent[1]?.includes(`${ANSWER_HEAD}Delete it`), 'the call right after the tool call has it (steer, not follow-up)');
    assert.equal(question('answers-busy').answeredBy, 'user');
    assert.match(pi.notes.at(-1) ?? '', /Recorded your answer to q1 on t1; the agent has it/);
  } finally { await pi.close(); }
});

test('/optchat answer in the TUI: the picked option is recorded as itself, and an empty answer sends nothing', async () => {
  await answerProfile('answers-tui', ['3', '5', '10']);
  const picks: string[][] = [];
  let input: string | undefined = '', choose = 0;
  const ui: Partial<ExtensionUIContext> = {
    select: async (_title, options) => { picks.push(options); return options[choose]; },
    input: async () => input,
  };
  const pi = await headless('tui', { flag: 'answers-tui', ui });
  try {
    await pi.ask('/optchat answer');
    assert.deepEqual(picks[0], ['1. 3', '2. 5', '3. 10', 'Another answer…']);
    assert.equal(question('answers-tui').answer, '3', 'option "3", not option 3 ("10")');
    await new Ledger(profilePath('answers-tui')).apply({ type: 'ask', thread: 't1', text: 'Free text?' });
    const sent = pi.sent.length;
    const notes = pi.notes.length;
    await pi.ask('/optchat answer');
    await new Promise(r => setTimeout(r, 300));
    assert.equal(pi.sent.length, sent, 'an empty answer sends nothing');
    assert.equal(pi.notes.length, notes, 'and says nothing');
    assert.equal(new Ledger(profilePath('answers-tui')).state().threads[0].questions[1].answered, undefined);
    input = 'some text';
    await pi.ask('/optchat answer');
    const second = () => new Ledger(profilePath('answers-tui')).state().threads[0].questions[1];
    const deadline = Date.now() + 10000;
    while (!second().answered && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
    assert.equal(second().answer, 'some text');
    // Options that differ only in case: the one picked is the one recorded, not the first that matches its text.
    await new Ledger(profilePath('answers-tui')).apply({ type: 'ask', thread: 't1', text: 'Which?', options: ['A', 'a'] });
    const pick = picks.length;
    choose = 1;
    await pi.ask('/optchat answer');
    const third = () => new Ledger(profilePath('answers-tui')).state().threads[0].questions[2];
    while (!third().answered && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
    assert.deepEqual(picks.slice(pick), [['1. A', '2. a', 'Another answer…']]);
    assert.equal(third().answer, 'a');
  } finally { await pi.close(); }
});

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const until = async (f: () => boolean, ms = 8000) => { const d = Date.now() + ms; while (!f() && Date.now() < d) await sleep(20); return f(); };
/** A model whose first call waits for `release`, so commands run mid-turn; `tool` makes that call a tool call, so a steer lands in the next one. */
const gated = (tool: boolean) => {
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  const reply = async (call: number): Promise<Content> => {
    if (call === 1) { await gate; return tool ? [{ type: 'toolCall', id: 'c1', name: 'peers', arguments: {} }] : [{ type: 'text', text: 'first' }]; }
    return [{ type: 'text', text: `reply ${call}` }];
  };
  return { reply, release: () => release() };
};

test('/optchat answer dropped before the turn starts (a failed login) can be retried at once, and the notice never says nothing was recorded', async () => {
  await answerProfile('answers-retry');
  const pi = await headless('print', { flag: 'answers-retry' });
  try {
    const runtime = (pi.session as unknown as { _modelRuntime: Record<string, unknown> })._modelRuntime;
    runtime.hasConfiguredAuth = () => false; runtime.checkAuth = async () => undefined;
    const began = Date.now();
    await pi.ask('/optchat answer q1 keep it');
    assert.ok(Date.now() - began < 6000, 'a turn that never starts is given up on within seconds');
    assert.equal(question('answers-retry').answered, undefined);
    assert.match(pi.notes.at(-1) ?? '', /has not reached the agent.*q1 is still open.*again/s);
    assert.doesNotMatch(pi.notes.join('\n'), /Nothing was recorded/);
    delete runtime.hasConfiguredAuth; delete runtime.checkAuth;
    await pi.ask('/optchat answer q1 keep it');
    assert.equal(question('answers-retry').answer, 'Keep it', 'the retry is not refused as "already on its way"');
  } finally { await pi.close(); }
});

test('/optchat answer with a slow start (another extension\'s before_agent_start) waits for it instead of calling it lost', async () => {
  await answerProfile('answers-slow');
  const later: ExtensionFactory = pi => { pi.on('before_agent_start', async () => { await sleep(2600); }); };
  const pi = await headless('print', { flag: 'answers-slow', later });
  try {
    await pi.ask('/optchat answer q1 1');
    assert.equal(question('answers-slow').answer, 'Delete it');
    assert.doesNotMatch(pi.notes.join('\n'), /not reached|did not reach/);
    assert.match(pi.notes.at(-1) ?? '', /Recorded your answer to q1/);
  } finally { await pi.close(); }
});

test('/optchat answer mid-turn: a second, different answer to the same question is sent too, and the agent is told the first one stands', async () => {
  await answerProfile('answers-twice');
  const { reply, release } = gated(true);
  const pi = await headless('rpc', { flag: 'answers-twice', reply });
  try {
    const going = pi.ask('go'); await until(() => pi.sent.length >= 1);
    await pi.ask('/optchat answer q1 1');
    await pi.ask('/optchat answer q1 2');
    assert.doesNotMatch(pi.notes.join('\n'), /already on its way/, 'a retry is never refused');
    release(); await going; await sleep(200);
    const all = pi.sent.join('\n');
    assert.match(all, /Delete it\\n\(Recorded in the ledger/);
    assert.match(all, /Keep it\\n\(Not recorded: q1 had already been answered by the user: Delete it/);
    assert.doesNotMatch(all, /Keep it\\n\(Recorded in the ledger/);
    assert.equal(question('answers-twice').answer, 'Delete it');
    assert.match(pi.notes.join('\n'), /q1 had already been answered by you \(Delete it\)/);
  } finally { await pi.close(); }
});

test('/optchat answer kept queued through an abort (RPC) is recorded when a later turn delivers it, and the notice says it is still queued', async () => {
  await answerProfile('answers-abort');
  const { reply, release } = gated(false);
  const pi = await headless('rpc', { flag: 'answers-abort', reply });
  try {
    const going = pi.ask('go'); await until(() => pi.sent.length >= 1);
    await pi.ask('/optchat answer q1 1');
    const aborting = pi.session.abort();
    release(); await going.catch(() => {}); await aborting; await sleep(300);
    // Pi either took it into the aborted run's messages (recorded now) or still holds it (recorded when it is delivered); the
    // notice must not say it left the queue in either case.
    if (pi.session.getSteeringMessages().length) assert.match(pi.notes.at(-1) ?? '', /still queued/);
    assert.doesNotMatch(pi.notes.join('\n'), /left the queue/);
    await pi.ask('next');
    assert.ok(await until(() => question('answers-abort').answer === 'Delete it'), 'recorded');
    const last = pi.sent.filter(m => m.includes('You are OptChat') && !m.includes('Compaction:')).at(-1)!;
    assert.ok(last.includes('Delete it\\n(Recorded in the ledger') || last.includes('Delete it (Recorded in the ledger'), 'the agent has it, as recorded');
  } finally { await pi.close(); }
});

test('/optchat answer that times out and arrives after the turn settles is still recorded', async () => {
  await answerProfile('answers-late');
  // An input handler that takes its time keeps the turn from starting past the 2s bound.
  const later: ExtensionFactory = pi => { pi.on('input', async () => { await sleep(2600); return { action: 'continue' }; }); };
  const pi = await headless('rpc', { flag: 'answers-late', later });
  try {
    await pi.ask('/optchat answer q1 2');
    assert.match(pi.notes.join('\n'), /has not reached the agent/);
    assert.ok(await until(() => question('answers-late').answer === 'Keep it'), 'the late arrival is recorded');
    assert.ok(await until(() => /Recorded your answer to q1/.test(pi.notes.at(-1) ?? '')));
  } finally { await pi.close(); }
});

test('/optchat answer dropped twice, then sent again: the last one is recorded, never marked superseded', async () => {
  await answerProfile('answers-aba');
  const pi = await headless('rpc', { flag: 'answers-aba' });
  try {
    const runtime = (pi.session as unknown as { _modelRuntime: Record<string, unknown> })._modelRuntime;
    runtime.hasConfiguredAuth = () => false; runtime.checkAuth = async () => undefined;
    await pi.ask('/optchat answer q1 1');
    await pi.ask('/optchat answer q1 2');
    delete runtime.hasConfiguredAuth; delete runtime.checkAuth;
    const began = Date.now();
    await pi.ask('/optchat answer q1 1');
    assert.ok(await until(() => question('answers-aba').answer === 'Delete it'));
    assert.ok(Date.now() - began < 10_000);
    assert.doesNotMatch(pi.sent.join('\n'), /Superseded|Not recorded/);
  } finally { await pi.close(); }
});

test('/optchat answer taken back without an abort (dequeue) can be sent again at once, and is not recorded if Pi quits first', async () => {
  await answerProfile('answers-dequeue');
  const { reply, release } = gated(true);
  const pi = await headless('rpc', { flag: 'answers-dequeue', reply });
  try {
    const going = pi.ask('go'); await until(() => pi.sent.length >= 1);
    await pi.ask('/optchat answer q1 1');
    pi.session.clearQueue();
    await pi.ask('/optchat answer q1 2');
    assert.doesNotMatch(pi.notes.join('\n'), /already on its way/);
    release(); await going; await sleep(200);
    assert.equal(question('answers-dequeue').answer, 'Keep it');
  } finally { await pi.close(); }
  await answerProfile('answers-dequeue-quit');
  const gate = gated(false);
  const quitting = await headless('rpc', { flag: 'answers-dequeue-quit', reply: gate.reply });
  const going = quitting.ask('go'); await until(() => quitting.sent.length >= 1);
  await quitting.ask('/optchat answer q1 1');
  quitting.session.clearQueue();
  const closing = quitting.close(); await sleep(500); gate.release();
  await Promise.race([going.catch(() => {}), sleep(3000)]); await Promise.race([closing, sleep(3000)]);
  assert.equal(question('answers-dequeue-quit').answered, undefined, 'the answer the user took back is not recorded');
});

test('/optchat answer whose ledger write fails on arrival: the agent is told it was not recorded', async () => {
  await answerProfile('answers-readonly');
  const { reply, release } = gated(true);
  const pi = await headless('rpc', { flag: 'answers-readonly', reply });
  const log = join(profilePath('answers-readonly'), 'ledger', 'events.jsonl');
  try {
    const going = pi.ask('go'); await until(() => pi.sent.length >= 1);
    await pi.ask('/optchat answer q1 1');
    chmodSync(log, 0o444);
    release(); await going; await sleep(200);
    assert.doesNotMatch(pi.sent[1], /Delete it\\n\(Recorded in the ledger/);
    assert.match(pi.sent[1], /Not recorded: the ledger could not record it/);
    assert.match(pi.notes.join('\n'), /could not record/);
  } finally { chmodSync(log, 0o644); await pi.close(); }
});

test('/optchat answer taken out of the queue (Esc) is reported lost when the turn ends, and can be sent again', async () => {
  await answerProfile('answers-esc');
  const { reply, release } = gated(false);
  const pi = await headless('rpc', { flag: 'answers-esc', reply });
  try {
    const going = pi.ask('go'); await until(() => pi.sent.length >= 1);
    await pi.ask('/optchat answer q1 1');
    pi.session.clearQueue();
    release(); await going;
    assert.ok(await until(() => /never reached the agent: it left the queue.*q1 is still open/s.test(pi.notes.at(-1) ?? '')), `told: ${pi.notes.at(-1)}`);
    await pi.ask('/optchat answer q1 1');
    assert.ok(await until(() => question('answers-esc').answer === 'Delete it'));
  } finally { await pi.close(); }
});

test('/optchat answer that another writer beats: the ledger keeps the first answer, and the agent and the user are told', async () => {
  await answerProfile('answers-beaten');
  const { reply, release } = gated(true);
  const pi = await headless('rpc', { flag: 'answers-beaten', reply });
  try {
    const going = pi.ask('go'); await until(() => pi.sent.length >= 1);
    await pi.ask('/optchat answer q1 1');
    await new Ledger(profilePath('answers-beaten')).apply({ type: 'resolve', question: 'q1', answer: 'Keep it' }, 'agent');
    release(); await going; await sleep(200);
    assert.equal(question('answers-beaten').answer, 'Keep it');
    assert.doesNotMatch(pi.sent[1], /Delete it\\n\(Recorded in the ledger/, 'the agent is not told it was recorded');
    assert.match(pi.sent[1], /Not recorded: q1 had already been answered by the agent: Keep it/);
    assert.match(pi.notes.join('\n'), /q1 had already been answered by the agent \(Keep it\)/);
    assert.doesNotMatch(pi.notes.join('\n'), /Recorded your answer/);
  } finally { await pi.close(); }
  // The rewritten message replaced its journal entry, so memory holds it once, not again as a recovered input.
  const next = await headless('print', { flag: 'answers-beaten' });
  try {
    await next.ask('what is open?');
    const view = next.sent.filter(m => m.includes('You are OptChat') && !m.includes('Compaction:')).at(-1)!;
    assert.equal((view.match(/\[ledger answer\] My answer to q1/g) ?? []).length, 1, 'once in memory');
  } finally { await next.close(); }
});

test('/optchat answer still queued when Pi quits: the journal brings it back and the question is resolved with it', async () => {
  await answerProfile('answers-quit');
  const { reply, release } = gated(false);
  const pi = await headless('rpc', { flag: 'answers-quit', reply });
  const going = pi.ask('go'); await until(() => pi.sent.length >= 1);
  await pi.ask('/optchat answer q1 2');
  const closing = pi.close(); await sleep(500); release();
  await Promise.race([going.catch(() => {}), sleep(3000)]); await Promise.race([closing, sleep(3000)]);
  const q = question('answers-quit');
  assert.deepEqual([q.answer, q.answeredBy], ['Keep it', 'user'], 'resolved from the recovered journal');
  const next = await headless('print', { flag: 'answers-quit' });
  try {
    await next.ask('what is open?');
    assert.ok(next.sent.at(-1)!.includes('[ledger answer] My answer to q1'), 'memory has the answer');
    assert.doesNotMatch(next.sent.at(-1)!, /open q1/);
  } finally { await next.close(); }
});

test('/optchat answer is refused while /undo runs, with nothing sent or recorded', async () => {
  await answerProfile('answers-undo');
  const pi = await headless('print', { flag: 'answers-undo' });
  try {
    await pi.ask('hello');
    const sent = pi.sent.length;
    const undoing = pi.ask('/undo');
    await pi.ask('/optchat answer q1 1');
    await undoing;
    assert.ok(pi.notes.some(n => /\/undo is still taking back your last message\. Try again in a moment; nothing was recorded/.test(n)), `notes: ${pi.notes.join(' | ')}`);
    assert.ok(!pi.notes.some(n => /has not reached the agent/.test(n)), 'refused before sending, not sent and swallowed');
    assert.equal(question('answers-undo').answered, undefined);
    assert.equal(pi.sent.length, sent);
  } finally { await pi.close(); }
});

test('/optchat answer warns when the thread\'s agents run in another live session, and only then', async () => {
  for (const [label, pid, warn] of [['another live process', process.ppid, true], ['this process', process.pid, false], ['no pid', undefined, false], ['a dead process', 2 ** 22 - 3, false]] as const) {
    const name = `answers-warn-${label.replace(/\W+/g, '-')}`;
    const ledger = await answerProfile(name);
    await ledger.apply({ type: 'run', thread: 't1', run: 'a1', state: 'running', title: 'worker', pid }, 'optchat');
    const pi = await headless('print', { flag: name });
    try {
      await pi.ask('/optchat answer q1 2');
      assert.equal(pi.notes.some(n => /another session/.test(n)), warn, label);
    } finally { await pi.close(); }
  }
});

test('/optchat answer still queued at quit that someone else beat: recovery warns, and memory says it was not recorded', async () => {
  await answerProfile('answers-quit-beaten');
  const { reply, release } = gated(false);
  const pi = await headless('rpc', { flag: 'answers-quit-beaten', reply });
  const going = pi.ask('go'); await until(() => pi.sent.length >= 1);
  await pi.ask('/optchat answer q1 2');
  await new Ledger(profilePath('answers-quit-beaten')).apply({ type: 'resolve', question: 'q1', answer: 'Delete it' }, 'agent');
  const closing = pi.close(); await sleep(500); release();
  await Promise.race([going.catch(() => {}), sleep(3000)]); await Promise.race([closing, sleep(3000)]);
  assert.equal(question('answers-quit-beaten').answer, 'Delete it');
  const next = await headless('print', { flag: 'answers-quit-beaten' });
  try {
    await next.ask('what is open?');
    const view = next.sent.filter(m => m.includes('You are OptChat') && !m.includes('Compaction:')).at(-1)!;
    assert.match(view, /Keep it \(Not recorded: q1 had already been answered by the agent: Delete it/);
    assert.doesNotMatch(view, /Keep it \(Recorded in the ledger/);
  } finally { await next.close(); }
});

test('an answer message that comes back as typed input (Esc, then Enter resends it) is decided from the ledger alone', async () => {
  const ledger = await answerProfile('answers-resent');
  const t1 = ledger.state().threads[0], text = answerMessage(t1, t1.questions[0], 'Keep it');
  const pi = await headless('print', { flag: 'answers-resent' });
  try {
    await pi.ask(text);
    assert.deepEqual([question('answers-resent').answer, question('answers-resent').answeredBy], ['Keep it', 'user']);
    const main = () => pi.sent.filter(m => m.includes('You are OptChat') && !m.includes('Compaction:')).at(-1)!;
    assert.ok(main().includes('Keep it\\n(Recorded in the ledger'));
    await pi.ask(answerMessage(t1, t1.questions[0], 'Delete it'));
    assert.match(main(), /Delete it\\n\(Not recorded: q1 had already been answered by the user: Keep it/);
    assert.doesNotMatch(main(), /Delete it\\n\(Recorded in the ledger/);
    assert.equal(question('answers-resent').answer, 'Keep it');
  } finally { await pi.close(); }
  // The rewritten one replaced its journal entry: memory holds each message once, the beaten one only as not recorded.
  const next = await headless('print', { flag: 'answers-resent' });
  try {
    await next.ask('what is open?');
    const view = next.sent.filter(m => m.includes('You are OptChat') && !m.includes('Compaction:')).at(-1)!;
    assert.equal((view.match(/\[ledger answer\] My answer to q1/g) ?? []).length, 2);
    assert.doesNotMatch(view, /Delete it \(Recorded in the ledger/);
  } finally { await next.close(); }
});
