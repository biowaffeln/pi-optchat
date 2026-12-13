import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import optchat from '../src/index.ts';
import { Ledger } from '../src/ledger.ts';
import { lockPath, takeLock } from '../src/locks.ts';
import { createProfile, loadConfig, profilePath, saveConfig } from '../src/profiles.ts';
import { textContent } from '../src/transcript.ts';
import { COMPACT } from '../src/prompts.ts';
import { emptyUsage } from '../src/usage.ts';
import { removeDir } from './support.ts';

test('Pi closing while an agent works on a thread records it interrupted there before shutdown returns', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'optchat-ledger-quit-'));
  const oldHome = process.env.OPTCHAT_HOME;
  process.env.OPTCHAT_HOME = join(dir, 'home');
  let session: Awaited<ReturnType<typeof createAgentSession>>['session'] | undefined;
  try {
    createProfile('fixture');
    const profile = profilePath('fixture'), fixture = { provider: 'fixture', model: 'fixture', thinking: 'off' as const };
    saveConfig(profile, { ...loadConfig(profile), compactor: fixture, subagent: fixture });
    const ledger = new Ledger(profile);
    await ledger.apply({ type: 'create', title: 'Work' });
    const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models-cache.json'), refreshOnCreate: false });
    runtime.registerProvider('fixture', {
      baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
      models: [{ id: 'fixture', name: 'Fixture', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
      streamSimple(model, context, options) {
        const last = context.messages.at(-1), text = textContent(last && 'content' in last ? last.content : '');
        const compression = context.messages.some(m => m.role === 'system' && m.content === COMPACT), child = text.includes('\n\nYour task:\n');
        const reply: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: compression ? 'Summary.' : 'ok' }],
          timestamp: Date.now(), stopReason: 'stop', api: model.api, provider: model.provider, model: model.id, usage: emptyUsage() };
        // The ledger block ends the request after the input, so look for the input in any user message.
        const asked = context.messages.some(m => m.role === 'user' && textContent(m.content).includes('Spawn one.')) && !context.messages.some(m => m.role === 'toolResult');
        if (!compression && !child && asked) {
          reply.content = [{ type: 'toolCall', id: 'spawn-1', name: 'spawn', arguments: { tasks: [{ task: 'Work until stopped.', thread: 't1' }] } }]; reply.stopReason = 'toolUse';
        }
        const stream = createAssistantMessageEventStream();
        void (async () => {
          if (child) {
            stream.push({ type: 'start', partial: reply });
            await new Promise<void>(resolve => { options?.signal?.addEventListener('abort', () => resolve(), { once: true }); if (options?.signal?.aborted) resolve(); });
          }
          if (options?.signal?.aborted) { reply.stopReason = 'aborted'; stream.push({ type: 'error', reason: 'aborted', error: reply }); }
          else stream.push({ type: 'done', reason: reply.stopReason === 'toolUse' ? 'toolUse' : 'stop', message: reply });
          stream.end();
        })();
        return stream;
      },
    });
    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: 'off', retry: { enabled: false } });
    const loader = new DefaultResourceLoader({ cwd: dir, agentDir: join(dir, 'agent'), settingsManager,
      noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, extensionFactories: [optchat] });
    await loader.reload();
    const manager = SessionManager.create(dir, join(dir, 'sessions'));
    manager.appendCustomEntry('optchat.profile', { name: 'fixture' });
    session = (await createAgentSession({ modelRuntime: runtime, model: runtime.getModel('fixture', 'fixture'),
      resourceLoader: loader, settingsManager, sessionManager: manager, tools: ['zoom', 'date', 'spawn'] })).session;
    await session.bindExtensions({});
    await session.prompt('Spawn one.');
    for (let i = 0; i < 500 && ledger.thread('t1')?.runs[0]?.state !== 'running'; i++) await new Promise(r => setTimeout(r, 10));
    assert.equal(ledger.thread('t1')?.runs[0]?.state, 'running', 'the run is on the thread');
    // Another process holds the ledger a while, so the cut-off's write waits; shutdown must wait for it, not just start it.
    const release = await takeLock(lockPath(profile, 'ledger'), () => 'the test');
    let released = false;
    const timer = setTimeout(() => { released = true; void release(); }, 1500);
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    assert.ok(released, 'shutdown waited for the ledger');
    clearTimeout(timer);
    // A host may exit right after shutdown returns: the cut-off must already be in the log, read by a fresh reader.
    assert.equal(new Ledger(profile).thread('t1')?.runs[0]?.state, 'interrupted');
    session.dispose(); session = undefined;
  } finally {
    if (session) { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose(); }
    if (oldHome === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = oldHome;
    removeDir(dir);
  }
});
