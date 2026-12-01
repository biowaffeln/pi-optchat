import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type ExtensionUIContext } from '@earendil-works/pi-coding-agent';
import type { Theme } from '@earendil-works/pi-coding-agent';
import optchat from '../src/index.ts';
import { canonical, folderEntry, folderItem, foldersFile, forgetFolder, readFolders, setFolder } from '../src/folders.ts';
import { optchatMenu, type MenuAction } from '../src/menu.ts';
import { createProfile, defaults, loadConfig, profilePath, saveConfig } from '../src/profiles.ts';
import { emptyUsage } from '../src/usage.ts';
import { removeDir } from './support.ts';

// Short paths: lock sockets have a ~103-byte limit on macOS.
const root = mkdtempSync(process.platform === 'win32' ? join(tmpdir(), 'oc-folders-') : '/tmp/oc-folders-');
const oldHome = process.env.OPTCHAT_HOME, oldEnv = process.env.OPTCHAT_PROFILE;
process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
after(() => {
  if (oldHome === undefined) delete process.env.OPTCHAT_HOME; else process.env.OPTCHAT_HOME = oldHome;
  if (oldEnv === undefined) delete process.env.OPTCHAT_PROFILE; else process.env.OPTCHAT_PROFILE = oldEnv;
  removeDir(root);
});

let homes = 0;
/** A fresh ~/.optchat with these profiles, and a project folder to start Pi in. */
function fresh(...profiles: string[]) {
  process.env.OPTCHAT_HOME = join(root, `h${++homes}`);
  delete process.env.OPTCHAT_PROFILE;
  for (const name of profiles) {
    createProfile(name);
    const fixture = { provider: 'fixture', model: 'fixture', thinking: 'off' as const };
    saveConfig(profilePath(name), { ...loadConfig(profilePath(name)), compactor: fixture, subagent: fixture });
  }
  const project = join(root, `p${homes}`);
  mkdirSync(join(project, 'sub', 'deeper'), { recursive: true });
  return canonical(project);
}

/** Starts Pi in `cwd`; `answers` reply to each select in turn, and `asked` records every select's title. */
async function start(cwd: string, answers: (string | undefined)[], options: { mode?: 'tui' | 'print'; flag?: string; bound?: string; input?: string } = {}) {
  const dir = mkdtempSync(join(root, 's-'));
  const runtime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, modelsStorePath: join(dir, 'models.json'), refreshOnCreate: false });
  runtime.registerProvider('fixture', {
    baseUrl: 'https://invalid.local', apiKey: 'synthetic', api: 'openai-completions',
    models: [{ id: 'fixture', name: 'Fixture', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 1000 }],
    streamSimple(model) {
      const message: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: 'ok' }],
        api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: 'stop', usage: emptyUsage() };
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => { stream.push({ type: 'done', reason: 'stop', message }); stream.end(); });
      return stream;
    },
  });
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: 'off', retry: { enabled: false } });
  const loader = new DefaultResourceLoader({ cwd, agentDir: join(dir, 'agent'), settingsManager,
    noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, extensionFactories: [optchat] });
  await loader.reload();
  const manager = SessionManager.create(cwd, join(dir, 'sessions'));
  if (options.bound) manager.appendCustomEntry('optchat.profile', { name: options.bound });
  const { session } = await createAgentSession({ modelRuntime: runtime, model: runtime.getModel('fixture', 'fixture'), resourceLoader: loader, settingsManager, sessionManager: manager, tools: [] });
  if (options.flag) session.extensionRunner.setFlagValue('optchat-profile', options.flag);
  const asked: { title: string; options: string[] }[] = [], notes: string[] = [], queue = [...answers];
  const uiContext: ExtensionUIContext = { ...session.extensionRunner.getUIContext(), notify: text => { notes.push(text); },
    select: async (title, choices) => {
      if (options.mode === 'print') throw new Error('a headless session must not ask');
      asked.push({ title, options: choices }); return queue.shift();
    },
    input: async () => options.input };
  await session.bindExtensions({ uiContext, mode: options.mode ?? 'tui' });
  const bound = () => manager.getEntries().flatMap(e => e.type === 'custom' && e.customType === 'optchat.profile' && typeof e.data === 'object' && e.data && 'name' in e.data ? [e.data.name] : []);
  const close = async () => { await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); session.dispose(); removeDir(dir); };
  return { session, asked, notes, bound, close };
}
const titles = (pi: { asked: { title: string }[] }) => pi.asked.map(a => a.title.replace(/ in .*\?$/, ' in …?'));

test('the deepest entry containing the folder wins, subfolders inherit, and a deeper "don\'t ask" overrides its parent', () => {
  const project = fresh();
  setFolder(project, 'work');
  assert.deepEqual(folderEntry(project), { folder: project, choice: 'work' });
  assert.deepEqual(folderEntry(join(project, 'sub', 'deeper')), { folder: project, choice: 'work' }, 'subfolders inherit');
  assert.equal(folderEntry(`${project}-sibling`), undefined, 'a sibling sharing the prefix is not inside');
  setFolder(join(project, 'sub'), false);
  assert.deepEqual(folderEntry(join(project, 'sub', 'deeper')), { folder: join(project, 'sub'), choice: false });
  setFolder(join(project, 'sub', 'deeper'), 'personal');
  assert.deepEqual(folderEntry(join(project, 'sub', 'deeper')), { folder: join(project, 'sub', 'deeper'), choice: 'personal' });
  assert.deepEqual(folderEntry(project), { folder: project, choice: 'work' });
  assert.deepEqual(JSON.parse(readFileSync(foldersFile(), 'utf8')), { [project]: 'work', [join(project, 'sub')]: false, [join(project, 'sub', 'deeper')]: 'personal' });
});

test('folders match through symlinks', { skip: process.platform === 'win32' }, () => {
  const project = fresh(), link = join(root, `link${homes}`);
  symlinkSync(project, link);
  setFolder(link, 'work');
  assert.deepEqual(readFolders(), new Map([[project, 'work']]), 'stored by its real path');
  assert.equal(folderEntry(join(link, 'sub'))?.choice, 'work');
});

test('a corrupt or malformed folders.json is an empty map, and bad entries are skipped', () => {
  const project = fresh();
  mkdirSync(process.env.OPTCHAT_HOME!, { recursive: true });
  writeFileSync(foldersFile(), '{ not json');
  assert.equal(folderEntry(project), undefined);
  writeFileSync(foldersFile(), '[1, 2]');
  assert.equal(folderEntry(project), undefined);
  writeFileSync(foldersFile(), JSON.stringify({ [project]: 7, relative: 'work', [join(project, 'sub')]: 'personal' }));
  assert.deepEqual(readFolders(), new Map([[join(project, 'sub'), 'personal']]));
  setFolder(project, 'work');
  assert.deepEqual(readFolders(), new Map<string, string>([[project, 'work'], [join(project, 'sub'), 'personal']]), 'writing over a bad file works');
});

test('forgetting removes the entry that applies here, and only that one', () => {
  const project = fresh();
  setFolder(project, 'work'); setFolder(join(project, 'sub'), false);
  assert.match(folderItem(join(project, 'sub', 'deeper')) ?? '', /skipping the question/);
  assert.deepEqual(forgetFolder(join(project, 'sub', 'deeper')), { folder: join(project, 'sub'), choice: false });
  assert.match(folderItem(join(project, 'sub')) ?? '', /opening work$/);
  assert.deepEqual(forgetFolder(join(project, 'sub')), { folder: project, choice: 'work' });
  assert.equal(forgetFolder(project), undefined);
  assert.equal(folderItem(project), undefined);
});

test('"Yes" saves the folder: the next session there or in a subfolder opens the profile without asking', async () => {
  const project = fresh('work', 'personal');
  const first = await start(project, ['work', 'Yes']);
  try {
    assert.deepEqual(titles(first), ['OptChat profile', 'Always use work in …?']);
    assert.deepEqual(first.asked[1].options, ['Yes', 'No', 'Don\'t ask again']);
    assert.deepEqual(first.bound(), ['work']);
  } finally { await first.close(); }
  assert.deepEqual(readFolders(), new Map([[project, 'work']]));
  const again = await start(join(project, 'sub'), []);
  try {
    assert.deepEqual(again.asked, [], 'no picker, no question');
    assert.deepEqual(again.bound(), ['work']);
  } finally { await again.close(); }
});

test('"No" saves nothing and asks again; "Don\'t ask again" leaves just the picker', async () => {
  const project = fresh('work', 'personal');
  for (const answer of ['No', undefined]) {
    const pi = await start(project, ['personal', answer]);
    try { assert.deepEqual(titles(pi), ['OptChat profile', 'Always use personal in …?']); } finally { await pi.close(); }
    assert.deepEqual(readFolders(), new Map(), `${answer ?? 'Escape'} saves nothing`);
  }
  const never = await start(project, ['personal', 'Don\'t ask again']);
  await never.close();
  assert.deepEqual(readFolders(), new Map([[project, false]]));
  const plain = await start(join(project, 'sub'), ['work']);
  try {
    assert.deepEqual(titles(plain), ['OptChat profile'], 'the picker only');
    assert.deepEqual(plain.bound(), ['work']);
  } finally { await plain.close(); }
});

test('a deeper "don\'t ask" entry shows the picker inside a folder mapped to a profile', async () => {
  const project = fresh('work', 'personal');
  setFolder(project, 'work'); setFolder(join(project, 'sub'), false);
  const pi = await start(join(project, 'sub', 'deeper'), ['personal']);
  try {
    assert.deepEqual(titles(pi), ['OptChat profile']);
    assert.deepEqual(pi.bound(), ['personal']);
  } finally { await pi.close(); }
});

test('a newly created profile from the picker gets the same question', async () => {
  const project = fresh('work', 'personal');
  const pi = await start(project, ['+ Create profile', 'Yes'], { input: 'side' });
  try {
    assert.deepEqual(titles(pi), ['OptChat profile', 'Always use side in …?']);
    assert.deepEqual(pi.bound(), ['side']);
  } finally { await pi.close(); }
  assert.deepEqual(readFolders(), new Map([[project, 'side']]));
});

test('a mapped profile that no longer exists says so, shows the picker and asks again', async () => {
  const project = fresh('work', 'personal');
  setFolder(project, 'gone');
  const pi = await start(project, ['personal', 'Yes']);
  try {
    assert.match(pi.notes.join('\n'), /set to open profile gone, which no longer exists/);
    assert.deepEqual(titles(pi), ['OptChat profile', 'Always use personal in …?']);
    assert.deepEqual(pi.bound(), ['personal']);
  } finally { await pi.close(); }
  assert.deepEqual(readFolders(), new Map([[project, 'personal']]));
});

test('with only one profile and no entry, it opens without asking', async () => {
  const project = fresh('solo');
  const pi = await start(project, []);
  try {
    assert.deepEqual(pi.asked, []);
    assert.deepEqual(pi.bound(), ['solo']);
  } finally { await pi.close(); }
  assert.deepEqual(readFolders(), new Map());
});

test('precedence: resumed binding > --optchat-profile > OPTCHAT_PROFILE > folder map', async () => {
  const project = fresh('work', 'personal', 'env', 'flag');
  setFolder(project, 'work');
  process.env.OPTCHAT_PROFILE = 'env';
  try {
    for (const [options, expected] of [[{}, 'env'], [{ flag: 'flag' }, 'flag'], [{ bound: 'personal' }, 'personal']] as const) {
      const pi = await start(project, [], options);
      try {
        assert.deepEqual(pi.asked, [], `${expected}: nothing asked`);
        assert.equal(pi.bound().at(-1), expected);
      } finally { await pi.close(); }
    }
  } finally { delete process.env.OPTCHAT_PROFILE; }
  const mapped = await start(project, []);
  try { assert.deepEqual(mapped.bound(), ['work']); } finally { await mapped.close(); }
});

test('headless sessions use OPTCHAT_PROFILE and the folder map but never ask', async () => {
  const project = fresh('work', 'personal');
  const unmapped = await start(project, [], { mode: 'print' });
  try { assert.deepEqual(unmapped.bound(), [], 'plain Pi, as before'); } finally { await unmapped.close(); }
  setFolder(project, 'personal');
  const mapped = await start(join(project, 'sub'), [], { mode: 'print' });
  try { assert.deepEqual(mapped.bound(), ['personal']); } finally { await mapped.close(); }
  process.env.OPTCHAT_PROFILE = 'work';
  try {
    const env = await start(project, [], { mode: 'print' });
    try { assert.deepEqual(env.bound(), ['work']); } finally { await env.close(); }
  } finally { delete process.env.OPTCHAT_PROFILE; }
});

test('/optchat forget folder removes the entry that applies here', async () => {
  const project = fresh('work', 'personal');
  setFolder(project, 'work');
  const pi = await start(join(project, 'sub'), []);
  try {
    await pi.session.prompt('/optchat forget folder');
    assert.match(pi.notes.at(-1) ?? '', /^OptChat forgot .* \(always work\)\./);
    assert.deepEqual(readFolders(), new Map());
    await pi.session.prompt('/optchat forget folder');
    assert.match(pi.notes.at(-1) ?? '', /^No folder entry applies here/);
  } finally { await pi.close(); }
});

test('the /optchat menu lists "forget folder" only when an entry applies, and returns it', () => {
  const plain = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as unknown as Theme;
  const status = { profile: 'work', messages: 1, pending: 0, compactor: defaults.compactor, agents: defaults.subagent };
  assert.ok(!optchatMenu(plain, 'OptChat', status, () => {}).render(100).some(line => line.includes('forget folder')));
  const chosen: (MenuAction | undefined)[] = [];
  const menu = optchatMenu(plain, 'OptChat', status, action => chosen.push(action), () => {}, 'Stop ~/p from opening work');
  assert.ok(menu.render(100).some(line => line.includes('forget folder') && line.includes('Stop ~/p from opening work')));
  for (let i = 0; i < 20; i++) menu.handleInput('j');
  menu.handleInput('\r');
  assert.deepEqual(chosen, ['forget folder']);
});
