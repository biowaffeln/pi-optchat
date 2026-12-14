import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fork as forkProcess, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { Ledger, parseEvents } from '../src/ledger.ts';
import { appendJson } from '../src/store.ts';
import { machineId } from '../src/machine.ts';
import { compact, finishItem, Mailbox, outboxFile, readOutbox, repair, submit, BoardError, type MailboxOptions } from '../src/board/outbox.ts';
import { BoardServer, BoardSession, boardConfigFile, inlineCsp, probe, readBoardConfig, target } from '../src/board/server.ts';
import { column } from '../src/board/view.ts';
import { checkpoint } from '../src/checkpoint.ts';

const until = async (check: () => boolean, ms = 5000) => { const deadline = Date.now() + ms; while (!check() && Date.now() < deadline) await new Promise(r => setTimeout(r, 10)); return check(); };

// Short paths: lock sockets have a ~103-byte limit on macOS.
const profile = () => mkdtempSync(join(process.platform === 'win32' ? process.env.TMPDIR ?? '.' : '/tmp', 'ob-'));
const events = (dir: string) => parseEvents(readFileSync(join(dir, 'ledger', 'events.jsonl'), 'utf8'));
/** A PID no process has any more. */
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid!;

async function sample() {
  const dir = profile(), ledger = new Ledger(dir);
  await ledger.apply({ type: 'create', title: 'Live rebuild' });
  await ledger.apply({ type: 'ask', thread: 't1', text: 'Delete the old copy?', recommendation: 'Delete it', options: ['Delete it', 'Keep it'] });
  return { dir, ledger };
}
function mailbox(dir: string, branch: string, extra: Partial<MailboxOptions> = {}) {
  const delivered: string[] = [];
  const box = new Mailbox(dir, { branch, deliver: text => { delivered.push(text); }, ready: () => true, ...extra });
  return { box, delivered };
}
const resolves = (dir: string) => events(dir).filter(e => e.type === 'resolve');

test('an answer is recorded once as the user\'s resolve; the same request again returns the first, another one is refused', async () => {
  const { dir, ledger } = await sample();
  const first = await submit(dir, { kind: 'answer', request: 'r1', question: 'q1', answer: '2' });
  assert.equal(first.answer, 'Keep it', 'an option number becomes the option');
  assert.ok(first.recorded);
  assert.match(first.message!, /^\[board answer\] My answer to q1 on thread t1 "Live rebuild":\n> Delete the old copy\?\nKeep it\n/);
  const again = await submit(dir, { kind: 'answer', request: 'r1', question: 'q1', answer: '2' });
  assert.equal(again.id, first.id, 'a retry gets the first request\'s item');
  await assert.rejects(submit(dir, { kind: 'answer', request: 'r2', question: 'q1', answer: 'Delete it' }), (e: unknown) => e instanceof BoardError && e.status === 409 && /already answered by you: Keep it/.test(e.message));
  await assert.rejects(submit(dir, { kind: 'answer', request: 'r3', question: 'q9', answer: 'x' }), (e: unknown) => e instanceof BoardError && e.status === 404);
  assert.equal(resolves(dir).length, 1);
  assert.deepEqual([resolves(dir)[0].by, ledger.state().threads[0].questions[0].answeredBy], ['user', 'user']);
  assert.equal(readOutbox(dir).length, 1, 'refused requests leave no item');
});

test('two answers racing for one question: one is recorded, the other refused', async () => {
  const { dir } = await sample();
  const results = await Promise.allSettled([1, 2, 3, 4].map(n => submit(dir, { kind: 'answer', request: `r${n}`, question: 'q1', answer: `answer ${n}` })));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(resolves(dir).length, 1);
});

test('with no session open the answer waits, and the next session to open delivers it exactly once', async () => {
  const { dir } = await sample();
  await submit(dir, { kind: 'answer', request: 'r1', question: 'q1', answer: 'Delete it' });
  const later = mailbox(dir, 'b-later');
  await later.box.check(); await later.box.check();
  assert.equal(later.delivered.length, 1);
  assert.match(later.delivered[0], /^\[board answer\] My answer to q1/);
  const another = mailbox(dir, 'b-other');
  await another.box.check();
  assert.equal(another.delivered.length, 0, 'a claim by a live session stands');
});

test('two sessions on the profile: exactly one delivers, and the one the item is meant for goes first', async () => {
  const { dir } = await sample();
  await submit(dir, { kind: 'answer', request: 'r1', question: 'q1', answer: 'Delete it' }, { to: 'b-owner', toPid: process.pid });
  const other = mailbox(dir, 'b-other'), owner = mailbox(dir, 'b-owner');
  await other.box.check();
  assert.equal(other.delivered.length, 0, 'another session waits for the owner while the owner is alive');
  await Promise.all([owner.box.check(), other.box.check(), owner.box.check()]);
  assert.equal(owner.delivered.length, 1); assert.equal(other.delivered.length, 0);
  // Meant for a session that never takes it (an older OptChat): after the grace period anyone may.
  const { dir: dir2 } = await sample();
  await submit(dir2, { kind: 'message', request: 'm1', thread: 't1', text: 'hello' }, { to: 'b-old', toPid: process.pid });
  const patient = mailbox(dir2, 'b-new', { grace: 60_000 }), late = mailbox(dir2, 'b-new', { grace: 0 });
  await patient.box.check(); assert.equal(patient.delivered.length, 0);
  await late.box.check(); assert.equal(late.delivered.length, 1);
  assert.match(late.delivered[0], /^\[board message\] On thread t1 "Live rebuild":\nhello\n/);
  assert.ok(events(dir2).some(e => e.type === 'note' && e.by === 'user' && e.text === 'board message: hello'), 'the message is in the thread\'s log');
  // Meant for a session whose process is gone: taken at once.
  const { dir: dir3 } = await sample();
  await submit(dir3, { kind: 'answer', request: 'r1', question: 'q1', answer: 'Keep it' }, { to: 'b-gone', toPid: deadPid() });
  const heir = mailbox(dir3, 'b-heir', { grace: 60_000 });
  await heir.box.check(); assert.equal(heir.delivered.length, 1);
});

test('mailboxes in several real processes deliver one item exactly once', async () => {
  const { dir } = await sample();
  await submit(dir, { kind: 'answer', request: 'r1', question: 'q1', answer: 'Delete it' });
  // Every process stays alive until all have checked: a claim whose process is gone is taken over, which is the crash case
  // below, not this one.
  const children = Array.from({ length: 6 }, (_, i) => forkProcess(new URL('./fixtures/board-mailbox.ts', import.meta.url).pathname, [dir, `b${i}`], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] }));
  const outputs = await Promise.all(children.map(child => new Promise<string[]>((done, fail) => {
    child.once('message', m => done(m as string[])); child.on('error', fail);
    child.on('exit', code => fail(new Error(`mailbox exited ${code} before reporting`)));
  })));
  for (const child of children) child.send('exit');
  assert.equal(outputs.flat().length, 1, 'one delivery across all processes');
  assert.equal(readOutbox(dir)[0].claims.length, 1);
});

test('a claim from another computer stands: its PID can\'t be checked here', async () => {
  const { dir } = await sample();
  const item = await submit(dir, { kind: 'answer', request: 'r1', question: 'q1', answer: 'Delete it' });
  appendJson(outboxFile(dir), { v: 1, at: new Date().toISOString(), type: 'claim', id: item.id, branch: 'b-far', pid: deadPid(), machine: 'elsewhere' });
  const here = mailbox(dir, 'b-here');
  await here.box.check();
  assert.equal(here.delivered.length, 0);
});

test('a server that died between intent and record: the intent is finished once, by a retry, a repair or a session', async () => {
  const intent = (dir: string, request: string, answer: string, at = new Date()) =>
    appendJson(outboxFile(dir), { v: 1, at: at.toISOString(), type: 'answer', id: `id-${request}`, request, thread: 't1', question: 'q1', answer });
  // Died before the ledger write: a retry with the same request id records it.
  { const { dir } = await sample(); mkdirSync(join(dir, 'board'));
    intent(dir, 'r1', 'Delete it');
    const item = await submit(dir, { kind: 'answer', request: 'r1', question: 'q1', answer: 'Delete it' });
    assert.equal(item.id, 'id-r1'); assert.ok(item.recorded); assert.equal(resolves(dir).length, 1); }
  // Died after the ledger write: repair sees the matching user resolve and only marks it.
  { const { dir, ledger } = await sample(); mkdirSync(join(dir, 'board'));
    intent(dir, 'r1', 'Delete it', new Date(Date.now() - 1000));
    await ledger.apply({ type: 'resolve', question: 'q1', answer: 'Delete it' }, 'user');
    assert.equal(await repair(dir), 1);
    assert.ok(readOutbox(dir)[0].recorded); assert.equal(resolves(dir).length, 1); }
  // Answered by the agent meanwhile: voided, never delivered.
  { const { dir, ledger } = await sample(); mkdirSync(join(dir, 'board'));
    intent(dir, 'r1', 'Delete it', new Date(Date.now() - 1000));
    await ledger.apply({ type: 'resolve', question: 'q1', answer: 'moot now' }, 'agent');
    const s = mailbox(dir, 'b1', { grace: 0 });
    await s.box.check();
    assert.match(readOutbox(dir)[0].void ?? '', /already answered by the agent: moot now/);
    assert.equal(s.delivered.length, 0); }
  // Nobody retries and no server starts: a session finishes it once it is older than the grace period, and delivers it.
  { const { dir } = await sample(); mkdirSync(join(dir, 'board'));
    intent(dir, 'r1', 'Keep it', new Date(Date.now() - 60_000));
    const s = mailbox(dir, 'b1');
    await s.box.check();
    assert.equal(resolves(dir).length, 1); assert.equal(s.delivered.length, 1); }
});

test('a session that is busy importing, undoing or closing claims nothing', async () => {
  const { dir } = await sample();
  await submit(dir, { kind: 'answer', request: 'r1', question: 'q1', answer: 'Delete it' });
  let ready = false;
  const s = mailbox(dir, 'b1', { ready: () => ready });
  await s.box.check();
  assert.equal(s.delivered.length, 0); assert.equal(readOutbox(dir)[0].claims.length, 0);
  ready = true; await s.box.check();
  assert.equal(s.delivered.length, 1);
});

test('targets: the session that ran the thread\'s latest run, else one in its folder, else the oldest', () => {
  const thread = { id: 't1', title: 'x', status: 'running' as const, cwd: '/b', created: '', updated: '', links: [], questions: [], log: [],
    runs: [{ id: 'r1', state: 'completed' as const, started: '', pid: 11 }, { id: 'r2', state: 'running' as const, started: '', pid: 22 }] };
  const sessions = [{ id: 'old', pid: 33, cwd: '/a' }, { id: 'folder', pid: 44, cwd: '/b' }, { id: 'runner', pid: 22, cwd: '/c' }];
  assert.deepEqual(target(thread, sessions), { to: 'runner', toPid: 22 });
  assert.deepEqual(target({ ...thread, runs: [] }, sessions), { to: 'folder', toPid: 44 });
  assert.deepEqual(target({ ...thread, runs: [], cwd: undefined }, sessions), { to: 'old', toPid: 33 });
  assert.deepEqual(target(thread, []), {});
  assert.deepEqual(target({ ...thread, runs: [{ id: 'r3', state: 'running' as const, started: '', pid: 22, machine: 'elsewhere' }] }, sessions), { to: 'folder', toPid: 44 }, 'a PID from another computer is no match');
  assert.equal(column({ ...thread, status: 'running', questions: [{ id: 'q1', text: '?', asked: '' }] }), 'needs-you', 'an open question puts a thread in Needs you');
  assert.equal(column({ ...thread, status: 'parked' }), 'done');
});

/** A port nothing listens on right now. */
async function freePort() {
  const s = createServer(); await new Promise<void>(r => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as { port: number }).port; await new Promise(r => s.close(r)); return port;
}
function call(port: number, path: string, { method = 'GET', headers = {}, body }: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  return new Promise<{ status: number; body: string }>((done, fail) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method, headers: { host: `127.0.0.1:${port}`, ...headers } }, res => {
      let text = ''; res.on('data', d => { text += d; }); res.on('end', () => done({ status: res.statusCode!, body: text }));
    });
    req.on('error', fail); req.end(body);
  });
}

test('the server refuses other hosts, other origins, a missing or wrong token, and form posts', async () => {
  const { dir } = await sample(), port = await freePort();
  const server = await new BoardServer(dir, { port, sessions: async () => [] }).start();
  try {
    const json = { 'content-type': 'application/json', 'x-board-token': server.token };
    const body = JSON.stringify({ request: 'r1', question: 'q1', answer: 'Delete it' });
    assert.equal((await call(port, '/', { headers: { host: 'evil.example' } })).status, 403, 'DNS rebinding: wrong Host');
    assert.equal((await call(port, '/api/state', { headers: { host: `evil.example:${port}`, 'x-board-token': server.token } })).status, 403);
    assert.equal((await call(port, '/api/state')).status, 403, 'no token');
    assert.equal((await call(port, '/api/state', { headers: { 'x-board-token': 'nope' } })).status, 403, 'wrong token');
    assert.equal((await call(port, '/api/answer', { method: 'POST', headers: { ...json, origin: 'https://evil.example' }, body })).status, 403, 'cross-origin');
    assert.equal((await call(port, '/api/answer', { method: 'POST', headers: { ...json, 'content-type': 'application/x-www-form-urlencoded' }, body })).status, 415, 'form post');
    assert.equal((await call(port, '/api/answer', { method: 'POST', headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${port}` }, body })).status, 403, 'right origin, no token');
    assert.equal(resolves(dir).length, 0, 'nothing refused was recorded');
    const page = await call(port, '/');
    assert.equal(page.status, 200); assert.ok(page.body.includes(server.token), 'the page carries the token');
    assert.equal((await call(port, '/api/hello')).status, 200, 'hello needs no token');
    const ok = await call(port, '/api/answer', { method: 'POST', headers: { ...json, origin: `http://localhost:${port}` }, body });
    assert.equal(ok.status, 200, ok.body);
    const again = await call(port, '/api/answer', { method: 'POST', headers: json, body: JSON.stringify({ request: 'r2', question: 'q1', answer: 'Keep it' }) });
    assert.equal(again.status, 409); assert.match(JSON.parse(again.body).error, /already answered by you: Delete it/);
    const state = JSON.parse((await call(port, '/api/state', { headers: { 'x-board-token': server.token } })).body);
    assert.equal(state.threads[0].questions[0].answer, 'Delete it');
    assert.equal(state.threads[0].outbox[0].state, 'waiting');
    for (const asset of ['client.js', 'render.js', 'theme.js', 'shell.css', 'skin.css']) assert.equal((await call(port, `/board/${asset}`)).status, 200);
  } finally { await server.close(); }
});

test('the board starts once: a second session finds the first, and takes over when it closes', async () => {
  const { dir } = await sample(), port = await freePort();
  mkdirSync(join(dir, 'board'), { recursive: true });
  writeFileSync(boardConfigFile(dir), JSON.stringify({ enabled: false, port }));
  const options = { deliver: () => {}, ready: () => true, keep: 60_000 };
  const a = new BoardSession(dir, { ...options, branch: 'a' }).start(), b = new BoardSession(dir, { ...options, branch: 'b' }).start();
  try {
    const [ra, rb] = await Promise.all([a.command(''), b.command('')]);
    assert.equal(ra.url, `http://127.0.0.1:${port}/`); assert.equal(rb.url, ra.url);
    assert.equal([a.serving, b.serving].filter(Boolean).length, 1, 'exactly one serves');
    const [host, other] = a.serving ? [a, b] : [b, a];
    assert.match((await other.command('')).text, /served by PID/);
    assert.equal(readBoardConfig(dir).token, host.serving!.token);
    await host.close();
    assert.equal((await probe(port)).kind, 'free');
    await other.keep();
    assert.ok(other.serving, 'the other session took over');
    assert.equal((await probe(port)).kind, 'board');
    await other.command('stop');
    assert.equal(other.serving, undefined);
    assert.equal(readBoardConfig(dir).enabled, false);
  } finally { await a.close(); await b.close(); }
});

test('reads never fail while real processes write the ledger', async () => {
  const dir = profile(), port = await freePort();
  await new Ledger(dir).apply({ type: 'create', title: 'seed' });
  const server = await new BoardServer(dir, { port, sessions: async () => [] }).start();
  try {
    const processes = 4, each = 15;
    const writers = Promise.all(Array.from({ length: processes }, () => new Promise<void>((done, fail) => {
      const child = forkProcess(new URL('./fixtures/ledger-writer.ts', import.meta.url).pathname, [dir, String(each)], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
      child.on('error', fail); child.on('exit', code => code === 0 ? done() : fail(new Error(`writer exited ${code}`)));
    })));
    let finished = false, reads = 0, last = 0;
    void writers.then(() => { finished = true; });
    while (!finished || reads < 5) {
      const res = await call(port, '/api/state', { headers: { 'x-board-token': server.token } });
      assert.equal(res.status, 200, res.body);
      const count = (JSON.parse(res.body) as { threads: unknown[] }).threads.length;
      assert.ok(count >= last, 'never goes backwards'); last = count; reads++;
    }
    await writers;
    const final = JSON.parse((await call(port, '/api/state', { headers: { 'x-board-token': server.token } })).body) as { threads: unknown[] };
    assert.equal(final.threads.length, 1 + processes * each);
    assert.ok(reads > 5);
  } finally { await server.close(); }
});

test('the event stream sends the state, then again when an answer changes it', async () => {
  const { dir } = await sample(), port = await freePort();
  const server = await new BoardServer(dir, { port, sessions: async () => [], poll: 50 }).start();
  try {
    const states: { threads: { questions: { answer?: string }[] }[] }[] = [];
    const req = httpRequest({ host: '127.0.0.1', port, path: `/api/events?token=${server.token}`, headers: { host: `127.0.0.1:${port}` } }, res => {
      let buffer = '';
      res.on('data', d => { buffer += d; let i; while ((i = buffer.indexOf('\n\n')) >= 0) { const block = buffer.slice(0, i); buffer = buffer.slice(i + 2); const data = /^data: (.*)$/m.exec(block)?.[1]; if (data) states.push(JSON.parse(data)); } });
    });
    req.on('error', () => {}); req.end();
    const until = async (check: () => boolean) => { const deadline = Date.now() + 5000; while (!check() && Date.now() < deadline) await new Promise(r => setTimeout(r, 20)); assert.ok(check()); };
    await until(() => states.length >= 1);
    await submit(dir, { kind: 'answer', request: 'r1', question: 'q1', answer: 'Keep it' });
    await until(() => states.at(-1)?.threads[0].questions[0].answer === 'Keep it');
    req.destroy();
  } finally { await server.close(); }
});

// Review fixes (65c1b116): each of these failed before its fix.

function mailboxProcess(dir: string, branch: string, grace = 0) {
  const child = forkProcess(new URL('./fixtures/board-mailbox-ipc.ts', import.meta.url).pathname, [dir, branch, String(grace)], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const next = () => new Promise<unknown>((done, fail) => { child.once('message', done); child.once('error', fail); });
  const ready = next();
  return {
    child, ready,
    check: async () => { const reply = next(); child.send('check'); return await reply as string[]; },
    exit: () => new Promise<void>(done => { child.once('exit', () => done()); child.send('exit'); }),
  };
}

test('a delivery stands after its session exits: a live session beside it never sends it again (real processes)', async () => {
  const { dir } = await sample();
  const a = mailboxProcess(dir, 'b-a'), c = mailboxProcess(dir, 'b-c');
  await Promise.all([a.ready, c.ready]);
  try {
    await submit(dir, { kind: 'answer', request: 'r1', question: 'q1', answer: 'Delete it' }, { to: 'b-a', toPid: a.child.pid });
    assert.equal((await a.check()).length, 1, 'A delivers it');
    assert.equal((await c.check()).length, 0, 'C leaves it while A lives');
    await a.exit();
    for (let i = 0; i < 3; i++) assert.equal((await c.check()).length, 0, 'C does not send it again once A has exited');
    const item = readOutbox(dir)[0];
    assert.equal(item.claims.length, 1); assert.ok(item.delivered, 'the delivery is logged');
  } finally { c.child.kill(); }
});

test('a claim that was never delivered (crash between claim and send) is taken over and sent', async () => {
  const { dir } = await sample();
  const item = await submit(dir, { kind: 'answer', request: 'r1', question: 'q1', answer: 'Delete it' });
  appendJson(outboxFile(dir), { v: 1, at: new Date().toISOString(), type: 'claim', id: item.id, branch: 'b-dead', pid: deadPid(), machine: machineId() });
  const next = mailbox(dir, 'b-next');
  await next.box.check(); await next.box.check();
  assert.equal(next.delivered.length, 1);
  assert.ok(readOutbox(dir)[0].delivered);
  const later = mailbox(dir, 'b-later'); await later.box.check();
  assert.equal(later.delivered.length, 0, 'delivered once');
});

test('the same message text twice, with two request ids, is delivered twice', async () => {
  const { dir } = await sample();
  const memory: string[] = [];
  const s = new Mailbox(dir, { branch: 'b1', ready: () => true, deliver: text => { memory.push(text); } });
  await submit(dir, { kind: 'message', request: 'm1', thread: 't1', text: 'continue' }); await s.check();
  await submit(dir, { kind: 'message', request: 'm2', thread: 't1', text: 'continue' }); await s.check();
  assert.equal(memory.length, 2);
  assert.deepEqual(readOutbox(dir).map(i => !!i.delivered), [true, true]);
});

test('the same request ids submitted from several processes at once are one item and one ledger write each', async () => {
  const { dir } = await sample(), count = 40, start = Date.now() + 2500;
  await Promise.all(Array.from({ length: 6 }, () => new Promise<void>((done, fail) => {
    const child = forkProcess(new URL('./fixtures/board-submit.ts', import.meta.url).pathname, [dir, String(count), String(start)], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    child.on('error', fail); child.on('exit', code => code === 0 ? done() : fail(new Error(`submit exited ${code}`)));
  })));
  assert.equal(readOutbox(dir).length, count);
  assert.equal(events(dir).filter(e => e.type === 'note').length, count);
  // The same request id retried while its first submit is still writing: one write.
  const { dir: dir2 } = await sample();
  await Promise.all(Array.from({ length: 5 }, () => submit(dir2, { kind: 'message', request: 'once', thread: 't1', text: 'hi' })));
  assert.equal(readOutbox(dir2).length, 1);
  assert.equal(events(dir2).filter(e => e.type === 'note').length, 1);
});

test('a reused request id with a different body is refused', async () => {
  const { dir } = await sample();
  await submit(dir, { kind: 'message', request: 'm1', thread: 't1', text: 'one thing' });
  await assert.rejects(submit(dir, { kind: 'message', request: 'm1', thread: 't1', text: 'another thing' }), (e: unknown) => e instanceof BoardError && e.status === 409);
  await submit(dir, { kind: 'answer', request: 'r1', question: 'q1', answer: 'Keep it' });
  await assert.rejects(submit(dir, { kind: 'answer', request: 'r1', question: 'q1', answer: 'Delete it' }), (e: unknown) => e instanceof BoardError && e.status === 409);
  assert.equal((await submit(dir, { kind: 'answer', request: 'r1', question: 'q1', answer: 'Keep it' })).request, 'r1', 'the same body again is a retry');
});

test('the ledger refusing the resolve (answered meanwhile by another writer) voids the item', async () => {
  const { dir, ledger } = await sample();
  const before = ledger.state();
  await ledger.apply({ type: 'resolve', question: 'q1', answer: 'agent says moot' }, 'agent');
  // A ledger whose read is from before the agent's resolve: finish tries to resolve and the ledger refuses.
  const stale = Object.assign(Object.create(Object.getPrototypeOf(ledger)), ledger, { state: () => before, thread: (id: string) => before.threads.find(t => t.id === id) }) as Ledger;
  mkdirSync(join(dir, 'board'), { recursive: true });
  appendJson(outboxFile(dir), { v: 1, at: new Date().toISOString(), type: 'answer', id: 'id-1', request: 'r1', thread: 't1', question: 'q1', answer: 'Delete it' });
  await finishItem(dir, stale, readOutbox(dir)[0]);
  assert.match(readOutbox(dir)[0].void ?? '', /already answered by the agent: agent says moot/);
  assert.equal(resolves(dir).length, 1);
});

test('finished items are compacted away; open ones and recent request ids stay', async () => {
  const { dir } = await sample();
  const ledger = new Ledger(dir);
  for (let i = 0; i < 30; i++) await submit(dir, { kind: 'message', request: `m${i}`, thread: 't1', text: `msg ${i}` });
  const s = mailbox(dir, 'b1');
  for (let i = 0; i < 30; i++) await s.box.check();
  assert.equal(s.delivered.length, 30, 'one item per check');
  await submit(dir, { kind: 'answer', request: 'r-open', question: 'q1', answer: 'Keep it' });
  const removed = await compact(dir, { keep: 5 });
  assert.equal(removed, 25);
  const items = readOutbox(dir);
  assert.equal(items.length, 6);
  assert.ok(items.some(i => i.request === 'r-open' && !i.delivered), 'the open item stays');
  await s.box.check();
  assert.equal(s.delivered.length, 31, 'and is still delivered');
  assert.ok(ledger.state());
});

test('a board port taken by another program is reported, not saved as on, and not grabbed later', async () => {
  const { dir } = await sample(), port = await freePort();
  mkdirSync(join(dir, 'board'), { recursive: true });
  writeFileSync(boardConfigFile(dir), JSON.stringify({ enabled: false, port }));
  const squatter = createServer((_, res) => res.end('hi')); await new Promise<void>(r => squatter.listen(port, '127.0.0.1', r));
  const s = new BoardSession(dir, { branch: 'a', deliver: () => {}, ready: () => true, keep: 60_000 }).start();
  try {
    await assert.rejects(s.command(''), /taken by another program/);
    assert.equal(readBoardConfig(dir).enabled, false);
    await new Promise(r => squatter.close(r));
    await s.keep();
    assert.equal(s.serving, undefined, 'the port freeing up later does not start the board');
  } finally { await s.close(); squatter.close(); }
});

test('POSTs refuse a token in the query string', async () => {
  const { dir } = await sample(), port = await freePort();
  const server = await new BoardServer(dir, { port, sessions: async () => [] }).start();
  try {
    const res = await call(port, `/api/answer?token=${server.token}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ request: 'r1', question: 'q1', answer: 'Keep it' }) });
    assert.equal(res.status, 403);
    assert.equal(resolves(dir).length, 0);
  } finally { await server.close(); }
});

test('the Memory tab serves the profile\'s memory browser snapshot under a CSP that allows only its own inline blocks', async () => {
  const { dir } = await sample(), port = await freePort();
  const server = await new BoardServer(dir, { port, sessions: async () => [] }).start();
  const get = (path: string) => new Promise<{ status: number; csp: string; body: string }>((done, fail) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, headers: { host: `127.0.0.1:${port}`, 'x-board-token': server.token } }, res => {
      let body = ''; res.on('data', d => { body += d; }); res.on('end', () => done({ status: res.statusCode!, csp: String(res.headers['content-security-policy'] ?? ''), body }));
    });
    req.on('error', fail); req.end();
  });
  try {
    assert.equal((await get('/memory')).status, 404, 'no snapshot yet');
    const html = '<style>p{}</style><p>x</p><script type="application/json" id="data">{"a":1}</script><script>console.log(1)</script>';
    writeFileSync(join(dir, 'memory.html'), html);
    const page = await get('/memory');
    assert.equal(page.status, 200); assert.equal(page.body, html);
    assert.ok(!page.body.includes(server.token), 'the snapshot carries no token');
    assert.equal(page.csp, inlineCsp(html));
    assert.match(page.csp, /default-src 'none'; script-src 'sha256-[^' ]+'; style-src 'sha256-[^' ]+';/, 'one hash each: the JSON block is data, not a script');
    assert.doesNotMatch(page.csp, /unsafe-inline|connect-src/);
    assert.equal((await call(port, '/memory', { headers: { host: 'evil.example' } })).status, 403, 'the host check holds here too');
  } finally { await server.close(); }
});

test('a log line from the user and a status change reach the board state with their type, author and status', async () => {
  const { dir, ledger } = await sample(), port = await freePort();
  await ledger.apply({ type: 'note', thread: 't1', text: 'from me' }, 'user');
  await ledger.apply({ type: 'status', thread: 't1', status: 'in-review', note: 'PR up' });
  const server = await new BoardServer(dir, { port, sessions: async () => [] }).start();
  try {
    const state = JSON.parse((await call(port, '/api/state', { headers: { 'x-board-token': server.token } })).body);
    const log = state.threads[0].log as { at: string; type: string; by: string; status?: string; text: string }[];
    assert.deepEqual(log.at(-2), { at: log.at(-2)!.at, text: 'from me', type: 'note', by: 'user' });
    assert.deepEqual(log.at(-1), { at: log.at(-1)!.at, text: 'status in-review: PR up', type: 'status', by: 'agent', status: 'in-review' });
    assert.ok(state.threads[0].questions[0].asked, 'when a question was asked is in the state');
  } finally { await server.close(); }
});

test('answering the last open question moves a needs-user thread to Running, marked as waiting for its agent, until it sets a status', async () => {
  const { dir, ledger } = await sample(), port = await freePort();
  await ledger.apply({ type: 'status', thread: 't1', status: 'needs-user' });
  await ledger.apply({ type: 'create', title: 'Asked without a question' });
  await ledger.apply({ type: 'status', thread: 't2', status: 'needs-user' });
  const server = await new BoardServer(dir, { port, sessions: async () => [] }).start();
  const state = async () => JSON.parse((await call(port, '/api/state', { headers: { 'x-board-token': server.token } })).body);
  const t = async (id: string) => (await state()).threads.find((x: { id: string }) => x.id === id);
  try {
    assert.equal((await t('t1')).column, 'needs-you');
    assert.equal((await t('t2')).column, 'needs-you', 'needs-user with nothing answered still needs the user');
    await ledger.apply({ type: 'resolve', question: 'q1', answer: 'Delete it' }, 'user');
    const answered = await t('t1');
    assert.equal(answered.column, 'running'); assert.equal(answered.awaitingAgent, true);
    assert.equal((await state()).threads.filter((x: { column: string }) => x.column === 'needs-you').length, 1, 'the count drops with it');
    await ledger.apply({ type: 'ask', thread: 't1', text: 'And the backup?' });
    assert.equal((await t('t1')).column, 'needs-you', 'a new question brings it back');
    await ledger.apply({ type: 'resolve', question: 'q2', answer: 'Keep it' }, 'user');
    await ledger.apply({ type: 'status', thread: 't1', status: 'needs-user', note: 'one more thing' });
    assert.equal((await t('t1')).column, 'needs-you', 'a needs-user status set after the answer stands');
    await ledger.apply({ type: 'status', thread: 't1', status: 'in-review' });
    const reviewed = await t('t1');
    assert.equal(reviewed.column, 'in-review'); assert.equal(reviewed.awaitingAgent, undefined);
  } finally { await server.close(); }
});

test('the Memory tab shows how many threads need the user, counted when it is served', async () => {
  const { dir } = await sample(), port = await freePort();
  writeFileSync(join(dir, 'memory.html'), '<header class="top"><!--needs--></header>');
  const server = await new BoardServer(dir, { port, sessions: async () => [] }).start();
  try {
    const token = { headers: { 'x-board-token': server.token } };
    assert.match((await call(port, '/memory', token)).body, /class="needpill"[^>]*><span><b class="num">1<\/b> need you/);
    await new Ledger(dir).apply({ type: 'resolve', question: 'q1', answer: 'Keep it' }, 'user');
    assert.doesNotMatch((await call(port, '/memory', token)).body, /needpill/);
  } finally { await server.close(); }
});

test('a deliver that throws releases its claim, so another session sends it', async () => {
  const { dir } = await sample();
  await submit(dir, { kind: 'answer', request: 'r1', question: 'q1', answer: 'Keep it' });
  let tries = 0;
  const bad = new Mailbox(dir, { branch: 'b-bad', ready: () => true, deliver: () => { tries++; throw new Error('stale ctx'); } });
  await assert.rejects(bad.check(), /stale ctx/);
  assert.equal(tries, 1); assert.equal(readOutbox(dir)[0].claims.length, 0, 'the claim is released');
  assert.equal(readOutbox(dir)[0].delivered, undefined, 'nothing is logged delivered before it is in the chat');
  const other = mailbox(dir, 'b-other');
  await other.box.check();
  assert.equal(other.delivered.length, 1);
});

test('a ledger write that fails voids the intent: a second answer is the only one recorded and delivered', async (t) => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return t.skip('needs file permissions');
  const { dir } = await sample(), log = join(dir, 'ledger', 'events.jsonl');
  chmodSync(log, 0o400);
  await assert.rejects(submit(dir, { kind: 'answer', request: 'r1', question: 'q1', answer: 'Keep it' }), (e: unknown) => e instanceof BoardError && e.status === 500 && /Nothing was recorded/.test(e.message));
  chmodSync(log, 0o600);
  assert.ok(readOutbox(dir)[0].void, 'the failed intent is voided at once');
  await assert.rejects(submit(dir, { kind: 'answer', request: 'r1', question: 'q1', answer: 'Keep it' }), (e: unknown) => e instanceof BoardError && e.status === 409, 'a retry of a voided request gets the refusal, not the item');
  assert.equal(new Ledger(dir).state().threads[0].questions[0].answered, undefined, 'and the question is still open');
  await submit(dir, { kind: 'answer', request: 'r2', question: 'q1', answer: 'Keep it' });
  const s = mailbox(dir, 'b1', { grace: 0 });
  await s.box.check(); await s.box.check(); await s.box.check();
  assert.equal(s.delivered.length, 1); assert.equal(resolves(dir).length, 1);
  // A crash left the first intent unfinished instead (no void): repair must not take the second answer's resolve for its own.
  const { dir: dir2 } = await sample();
  mkdirSync(join(dir2, 'board'));
  appendJson(outboxFile(dir2), { v: 1, at: new Date(Date.now() - 60_000).toISOString(), type: 'answer', id: 'id-r1', request: 'r1', thread: 't1', question: 'q1', answer: 'Keep it' });
  await submit(dir2, { kind: 'answer', request: 'r2', question: 'q1', answer: 'Keep it' });
  const s2 = mailbox(dir2, 'b1', { grace: 0 });
  await s2.box.check(); await s2.box.check(); await s2.box.check();
  assert.equal(s2.delivered.length, 1, 'delivered once');
  assert.ok(readOutbox(dir2).find(i => i.id === 'id-r1')?.void);
});

test('a message Pi drops is released and sent again later, and given up after a few drops, still recorded', async () => {
  const { dir } = await sample();
  await submit(dir, { kind: 'answer', request: 'r1', question: 'q1', answer: 'Keep it' });
  const sent: string[] = [], warnings: string[] = [];
  let now = Date.now();
  const box = new Mailbox(dir, { branch: 'b1', ready: () => true, backoff: 1000, now: () => new Date(now), warn: w => { warnings.push(w); }, deliver: text => { sent.push(text); return 'dropped'; } });
  await box.check();
  assert.equal(sent.length, 1); assert.equal(readOutbox(dir)[0].claims.length, 0); assert.equal(readOutbox(dir)[0].dropped, 1);
  await box.check();
  assert.equal(sent.length, 1, 'not again before the backoff');
  now += 1000; await box.check(); now += 2000; await box.check();
  assert.equal(sent.length, 3);
  assert.match(readOutbox(dir)[0].undeliverable ?? '', /dropped it 3 times/);
  assert.match(warnings.join('\n'), /could not be delivered after 3 tries\. It is recorded in the ledger/);
  const other = mailbox(dir, 'b2', { grace: 0 }); await other.box.check();
  assert.equal(other.delivered.length, 0, 'nobody tries an undeliverable item');
  assert.equal(new Ledger(dir).state().threads[0].questions[0].answer, 'Keep it', 'the answer stays recorded');
});

test('ready() is asked again under the lock: a session that turned busy meanwhile claims nothing', async () => {
  const { dir } = await sample();
  await submit(dir, { kind: 'answer', request: 'r1', question: 'q1', answer: 'Keep it' });
  let asked = 0;
  const s = mailbox(dir, 'b1', { ready: () => ++asked === 1 });
  await s.box.check();
  assert.ok(asked >= 2); assert.equal(s.delivered.length, 0); assert.equal(readOutbox(dir)[0].claims.length, 0);
});

test('a session that closes while its message waits in Pi\'s queue releases it, and the next session sends it', async () => {
  const { dir } = await sample();
  await submit(dir, { kind: 'answer', request: 'r1', question: 'q1', answer: 'Keep it' });
  const waiting = new Mailbox(dir, { branch: 'b1', ready: () => true, deliver: () => new Promise(() => {}) });
  const going = waiting.check();
  assert.ok(await until(() => readOutbox(dir)[0].claims.length === 1));
  await waiting.close(); await going;
  assert.equal(readOutbox(dir)[0].claims.length, 0); assert.equal(readOutbox(dir)[0].delivered, undefined);
  const next = mailbox(dir, 'b2'); await next.box.check();
  assert.equal(next.delivered.length, 1); assert.ok(readOutbox(dir)[0].delivered);
});

test('an answered needs-user thread stays with its agent after the resolve falls off the capped log', async () => {
  const { dir, ledger } = await sample();
  await ledger.apply({ type: 'status', thread: 't1', status: 'needs-user' });
  await ledger.apply({ type: 'resolve', question: 'q1', answer: 'Keep it' }, 'user');
  for (let i = 0; i < 35; i++) await ledger.apply({ type: 'note', thread: 't1', text: `n${i}` });
  const thread = new Ledger(dir).state().threads[0];
  assert.ok(!thread.log.some(l => l.type === 'resolve'), 'the resolve is off the log');
  assert.equal(column(thread), 'running');
  await ledger.apply({ type: 'status', thread: 't1', status: 'needs-user' });
  assert.equal(column(new Ledger(dir).state().threads[0]), 'needs-you', 'a new needs-user status stands');
});

test('the server folds the ledger once while it is unchanged', async () => {
  const { dir } = await sample();
  const server = new BoardServer(dir, { port: 0, sessions: async () => [] });
  const proto = Ledger.prototype as unknown as { read: (...a: unknown[]) => unknown };
  const read = proto.read;
  let reads = 0;
  proto.read = function (this: unknown, ...a: unknown[]) { reads++; return read.apply(this, a); };
  try {
    await server.view(); await server.view(); await server.view();
    assert.equal(reads, 1);
    await new Ledger(dir).apply({ type: 'note', thread: 't1', text: 'changed' });
    reads = 0; await server.view();
    assert.ok(reads >= 1, 'and again once it changed');
  } finally { proto.read = read; }
});

test('the server listens on 127.0.0.1 only, compares the whole token, finishes stale intents on start, and refuses a voided retry again', async () => {
  const { dir, ledger } = await sample(), port = await freePort();
  mkdirSync(join(dir, 'board'));
  appendJson(outboxFile(dir), { v: 1, at: new Date().toISOString(), type: 'answer', id: 'id-r0', request: 'r0', thread: 't1', question: 'q1', answer: 'Delete it' });
  const server = await new BoardServer(dir, { port, sessions: async () => [] }).start();
  try {
    assert.equal(server.address, '127.0.0.1');
    assert.ok(readOutbox(dir)[0].recorded, 'the half-done intent is finished before the board is up');
    const wrong = server.token.slice(0, -1) + (server.token.endsWith('A') ? 'B' : 'A');
    assert.equal((await call(port, '/api/state', { headers: { 'x-board-token': wrong } })).status, 403, 'same length, wrong token');
    await ledger.apply({ type: 'ask', thread: 't1', text: 'Another?' });
    await ledger.apply({ type: 'resolve', question: 'q2', answer: 'no' }, 'agent');
    const json = { 'content-type': 'application/json', 'x-board-token': server.token }, body = JSON.stringify({ request: 'rv', question: 'q2', answer: 'yes' });
    assert.equal((await call(port, '/api/answer', { method: 'POST', headers: json, body })).status, 409);
    assert.equal((await call(port, '/api/answer', { method: 'POST', headers: json, body })).status, 409, 'the retry gets the refusal again');
  } finally { await server.close(); }
});

test('the Memory tab needs the token like the rest: the page\'s cookie or the header', async () => {
  const { dir } = await sample(), port = await freePort();
  writeFileSync(join(dir, 'memory.html'), '<p>snapshot</p>');
  const server = await new BoardServer(dir, { port, sessions: async () => [] }).start();
  try {
    assert.equal((await call(port, '/memory')).status, 403, 'no token');
    assert.equal((await call(port, '/memory', { headers: { cookie: `optchat_board_${port}=nope` } })).status, 403);
    const cookie = await new Promise<string>((done, fail) => {
      httpRequest({ host: '127.0.0.1', port, path: '/', headers: { host: `127.0.0.1:${port}` } }, res => { res.resume(); done(String(res.headers['set-cookie'] ?? '')); }).on('error', fail).end();
    });
    assert.match(cookie, new RegExp(`^optchat_board_${port}=[^;]+; Path=/; HttpOnly; SameSite=Strict`));
    assert.equal((await call(port, '/memory', { headers: { cookie: cookie.split(';')[0] } })).status, 200);
    assert.equal((await call(port, '/memory', { headers: { 'x-board-token': server.token } })).status, 200);
  } finally { await server.close(); }
});

test('board.json, which holds the token, stays out of the profile\'s Git checkpoint', async () => {
  const { dir } = await sample();
  mkdirSync(join(dir, 'board'), { recursive: true });
  writeFileSync(join(dir, 'board', 'board.json'), '{"enabled":true,"token":"secret"}\n');
  await checkpoint(dir);
  const files = spawnSync('git', ['-C', dir, 'ls-files'], { encoding: 'utf8' }).stdout;
  assert.match(files, /ledger\/events\.jsonl/);
  assert.doesNotMatch(files, /board\.json/);
  // A profile that committed it before is cleaned up by the next checkpoint.
  spawnSync('git', ['-C', dir, 'add', '-f', 'board/board.json']);
  spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'old']);
  writeFileSync(join(dir, 'ledger', 'extra'), 'x');
  await checkpoint(dir);
  assert.doesNotMatch(spawnSync('git', ['-C', dir, 'ls-files'], { encoding: 'utf8' }).stdout, /board\.json/);
});

test('a second item for a session busy with the first waits for it: no other session takes it through the grace fallback', async () => {
  const { dir, ledger } = await sample();
  await ledger.apply({ type: 'ask', thread: 't1', text: 'And the backup?' });
  const owner = { to: 'b-a', toPid: process.pid };
  await submit(dir, { kind: 'answer', request: 'r1', question: 'q1', answer: 'Keep it' }, owner);
  await submit(dir, { kind: 'answer', request: 'r2', question: 'q2', answer: 'yes' }, owner);
  let arrive!: (outcome: 'arrived') => void;
  const sentA: string[] = [];
  const a = new Mailbox(dir, { branch: 'b-a', ready: () => true, deliver: text => { sentA.push(text); return new Promise(r => { arrive = r; }); } });
  const first = a.check();
  assert.ok(await until(() => sentA.length === 1), 'A sends the first and waits for its chat');
  const b = mailbox(dir, 'b-b', { grace: 0 });
  await b.box.check(); await b.box.check();
  assert.equal(b.delivered.length, 0, 'B leaves A\'s second answer alone while A is busy with the first');
  arrive('arrived'); await first;
  const second = a.check();
  assert.ok(await until(() => sentA.length === 2)); arrive('arrived'); await second;
  assert.deepEqual(readOutbox(dir).map(i => i.deliveredBy), ['b-a', 'b-a']);
});

test('a message logged dropped that lands later is marked delivered and not sent again; a second copy is a duplicate', async () => {
  const { dir } = await sample();
  await submit(dir, { kind: 'answer', request: 'r1', question: 'q1', answer: 'Keep it' });
  const sent: string[] = [];
  let now = Date.now();
  const box = new Mailbox(dir, { branch: 'b1', ready: () => true, backoff: 1000, now: () => new Date(now), deliver: text => { sent.push(text); return 'dropped'; } });
  await box.check();
  assert.equal(readOutbox(dir)[0].dropped, 1);
  assert.equal(box.arrived(sent[0]), 'board', 'the late copy is the board\'s');
  assert.ok(await until(() => !!readOutbox(dir)[0].delivered), 'and logged delivered');
  now += 60_000; await box.check(); await box.check();
  assert.equal(sent.length, 1, 'no retry after it landed');
  assert.equal(box.arrived(sent[0]), 'duplicate', 'a second copy (an old steer Pi kept) is a duplicate');
  assert.equal(box.arrived('something the user typed'), undefined);
});

test('the same text as two items arrives twice, neither a duplicate', async () => {
  const { dir } = await sample();
  const pending: ((o: 'arrived') => void)[] = [], sent: string[] = [];
  const box = new Mailbox(dir, { branch: 'b1', ready: () => true, deliver: text => { sent.push(text); return new Promise(r => { pending.push(r); }); } });
  for (const request of ['m1', 'm2']) {
    await submit(dir, { kind: 'message', request, thread: 't1', text: 'continue' });
    const going = box.check();
    assert.ok(await until(() => sent.length === pending.length && pending.length > 0 && sent.length === (request === 'm1' ? 1 : 2)));
    assert.equal(box.arrived(sent.at(-1)!), 'board'); await going;
  }
  assert.deepEqual(readOutbox(dir).map(i => !!i.delivered), [true, true]);
});

test('a deliver that keeps throwing is retried with backoff and given up after the limit', async () => {
  const { dir } = await sample();
  await submit(dir, { kind: 'answer', request: 'r1', question: 'q1', answer: 'Keep it' });
  let tries = 0, now = Date.now();
  const box = new Mailbox(dir, { branch: 'b1', ready: () => true, backoff: 1000, now: () => new Date(now), deliver: () => { tries++; throw new Error('stale ctx'); } });
  await assert.rejects(box.check(), /stale ctx/);
  await box.check(); assert.equal(tries, 1, 'not again before the backoff');
  now += 1000; await assert.rejects(box.check()); now += 2000; await assert.rejects(box.check());
  assert.equal(tries, 3); assert.match(readOutbox(dir)[0].undeliverable ?? '', /3 times/);
  now += 60_000; await box.check(); assert.equal(tries, 3, 'given up');
});

test('an undeliverable item is tried again when a session starts, or from the board', async () => {
  const { dir } = await sample();
  const item = await submit(dir, { kind: 'answer', request: 'r1', question: 'q1', answer: 'Keep it' });
  for (let i = 0; i < 3; i++) appendJson(outboxFile(dir), { v: 1, at: new Date().toISOString(), type: 'release', id: item.id, branch: 'b-old', pid: 1, reason: 'dropped' });
  appendJson(outboxFile(dir), { v: 1, at: new Date().toISOString(), type: 'undeliverable', id: item.id, reason: 'Pi dropped it 3 times' });
  const fresh = mailbox(dir, 'b-new');
  fresh.box.start(); await until(() => fresh.delivered.length === 1); await fresh.box.close();
  assert.equal(fresh.delivered.length, 1, 'a session that starts gives it another go');
  assert.ok(readOutbox(dir)[0].delivered);
  // From the board: POST /api/retry.
  const { dir: dir2 } = await sample(), port = await freePort();
  const other = await submit(dir2, { kind: 'answer', request: 'r1', question: 'q1', answer: 'Keep it' });
  appendJson(outboxFile(dir2), { v: 1, at: new Date().toISOString(), type: 'undeliverable', id: other.id, reason: 'x' });
  const server = await new BoardServer(dir2, { port, sessions: async () => [] }).start();
  try {
    const json = { 'content-type': 'application/json', 'x-board-token': server.token };
    assert.equal((await call(port, '/api/retry', { method: 'POST', headers: json, body: JSON.stringify({ request: 'x', id: other.id }) })).status, 200);
    assert.equal(readOutbox(dir2)[0].undeliverable, undefined);
    assert.equal((await call(port, '/api/retry', { method: 'POST', headers: json, body: JSON.stringify({ request: 'y', id: 'nope' }) })).status, 404);
  } finally { await server.close(); }
});

test('the ledger has the answer but the outbox could not note it: not voided, finished later', async (t) => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return t.skip('needs file permissions');
  const { dir } = await sample();
  const apply = Ledger.prototype.apply;
  Ledger.prototype.apply = async function (this: Ledger, ...args: Parameters<Ledger['apply']>) {
    const result = await apply.apply(this, args);
    chmodSync(outboxFile(dir), 0o400);
    return result;
  };
  let item;
  try { item = await submit(dir, { kind: 'answer', request: 'r1', question: 'q1', answer: 'Keep it' }); }
  finally { Ledger.prototype.apply = apply; chmodSync(outboxFile(dir), 0o600); }
  assert.ok(item, 'the answer is reported as recorded: the ledger has it');
  assert.equal(readOutbox(dir)[0].void, undefined, 'never voided');
  assert.equal(new Ledger(dir).state().threads[0].questions[0].answer, 'Keep it');
  const s = mailbox(dir, 'b1', { grace: 0 });
  await s.box.check(); await s.box.check();
  assert.equal(s.delivered.length, 1, 'repaired and delivered');
});

test('a checkpoint works when .git is a file (a separate git dir)', async () => {
  const dir = profile(), gitDir = profile();
  spawnSync('git', ['init', '-q', `--separate-git-dir=${gitDir}`, dir]);
  mkdirSync(join(dir, 'board')); writeFileSync(join(dir, 'board', 'board.json'), '{"token":"secret"}');
  writeFileSync(join(dir, 'note'), 'x');
  await checkpoint(dir);
  const files = spawnSync('git', ['-C', dir, 'ls-files'], { encoding: 'utf8' }).stdout;
  assert.match(files, /note/); assert.doesNotMatch(files, /board\.json/);
});
