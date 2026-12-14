import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BLOCK_CHARS, answerChoice, answerMessage, fold, Ledger, ledgerBlock, ledgerReport, ledgerTool, parseEvents, waited } from '../src/ledger.ts';
import { LEDGER_DOC } from '../src/prompts.ts';

// The ledger side of answers the user gives on the board: resolves by `user`, option matching, the message a session gets.

const clock = (start = Date.parse('2026-12-09T10:00:00Z')) => { let t = start; return () => new Date(t += 60_000); };
const profile = () => mkdtempSync(join(tmpdir(), 'optchat-answer-'));
const now = new Date('2026-12-10T00:00:00Z');

async function sample() {
  const ledger = new Ledger(profile(), clock());
  await ledger.apply({ type: 'create', title: 'Live rebuild and swap' });
  await ledger.apply({ type: 'ask', thread: 't1', text: 'Delete Live-old-v5?', recommendation: 'Delete it', options: ['Delete it', 'Keep until launch'] });
  await ledger.apply({ type: 'create', title: 'Licence', status: 'needs-user' });
  await ledger.apply({ type: 'ask', thread: 't2', text: 'MIT or GPL?' });
  await ledger.apply({ type: 'ask', thread: 't2', text: 'Add a CLA?' });
  return ledger;
}

test('an option whose label is a number: the label wins over the index', async () => {
  const ledger = new Ledger(profile(), clock());
  await ledger.apply({ type: 'create', title: 'Threads' });
  await ledger.apply({ type: 'ask', thread: 't1', text: 'How many threads?', options: ['3', '5', '10'] });
  const q = ledger.state().threads[0].questions[0];
  assert.equal(answerChoice(q, '3'), '3', 'the label 3, not option 3 (10)');
  assert.equal(answerChoice(q, '10'), '10');
  assert.equal(answerChoice(q, '2'), '5', 'no label 2, so option 2');
});

test('an option number or label becomes the option; anything else is the answer as typed', async () => {
  const q = (await sample()).state().threads[0].questions[0];
  assert.equal(answerChoice(q, 'just delete it'), 'just delete it');
  assert.equal(answerChoice(q, '2'), 'Keep until launch', 'option number');
  assert.equal(answerChoice(q, ' keep until LAUNCH '), 'Keep until launch', 'option label, any case');
  assert.equal(answerChoice(q, '3'), '3', 'a number past the options is plain text');
  assert.equal(waited('2026-12-09T23:59:30Z', now), 'under a minute');
  assert.equal(waited('2026-12-09T23:15:00Z', now), '45m');
  assert.equal(waited('2026-12-07T20:00:00Z', now), '2d 4h');
});

test('a resolve by the user is folded as the user\'s; the first answer to a question wins', async () => {
  const ledger = await sample();
  await ledger.apply({ type: 'resolve', question: 'q1', answer: 'Delete it' }, 'user');
  assert.equal(ledger.state().threads[0].questions[0].answeredBy, 'user');
  await assert.rejects(ledger.apply({ type: 'resolve', question: 'q1', answer: 'again' }, 'user'), /q1 was already answered by the user: Delete it/);
  await ledger.apply({ type: 'resolve', question: 'q2', answer: 'MIT' }, 'agent');
  await assert.rejects(ledger.apply({ type: 'resolve', question: 'q2', answer: 'GPL' }, 'user'), /q2 was already answered by the agent: MIT/);
});

test('an old log without answeredBy folds as before, and its resolves read as the agent\'s', () => {
  const dir = profile();
  mkdirSync(join(dir, 'ledger'));
  const at = '2026-12-09T10:00:00Z';
  const lines = [
    { v: 1, at, by: 'agent', thread: 't1', type: 'create', title: 'Old', status: 'running' },
    { v: 1, at, by: 'agent', thread: 't1', type: 'ask', question: 'q1', text: 'Old question?' },
    { v: 1, at, by: 'agent', thread: 't1', type: 'resolve', question: 'q1', answer: 'old answer' },
    { v: 1, at, by: 'agent', thread: 't1', type: 'ask', question: 'q2', text: 'Open one?' },
  ];
  writeFileSync(join(dir, 'ledger', 'events.jsonl'), lines.map(l => JSON.stringify(l)).join('\n') + '\n');
  const ledger = new Ledger(dir), [thread] = ledger.state().threads;
  assert.equal(parseEvents(lines.map(l => JSON.stringify(l)).join('\n')).length, 4);
  assert.equal(thread.questions[0].answer, 'old answer'); assert.equal(thread.questions[0].answeredBy, 'agent');
  assert.equal(thread.questions[1].answered, undefined);
});

test('the delivered message names the thread, quotes the question, gives the answer and says it is recorded', async () => {
  const ledger = await sample(), [thread] = ledger.state().threads, [question] = thread.questions;
  assert.equal(answerMessage(thread, question, answerChoice(question, '2')),
    '[board answer] My answer to q1 on thread t1 "Live rebuild and swap":\n'
    + '> Delete Live-old-v5?\n'
    + 'Keep until launch\n'
    + '(Sent from the OptChat board and already recorded in the ledger as resolved; no ledger resolve needed. Act on it.)');
  const multi = answerMessage(thread, { ...question, text: 'line one\nline two' }, 'a\nb');
  assert.match(multi, /\n> line one\n> line two\na\nb\n\(Sent from/);
  // close refuses while a question is open, but a log from another writer may still hold one.
  const base = { v: 1, at: '2026-12-09T10:00:00Z', by: 'agent', thread: 't1' };
  const odd = fold([{ ...base, type: 'create', title: 'Odd', status: 'running' }, { ...base, type: 'ask', question: 'q1', text: 'Still?' }, { ...base, type: 'close' }]);
  assert.match(answerMessage(odd.threads[0], odd.threads[0].questions[0], 'yes'), /thread t1 \(done\)/);
});

test('open questions show in the status block and /optchat ledger without a command, and the pointer stays within the cap', async () => {
  const ledger = await sample(), state = ledger.state();
  const block = ledgerBlock(state)!;
  assert.match(block, /open q1: Delete Live-old-v5\?.*\(rec: Delete it\)$/m);
  assert.match(block, /open q2: MIT or GPL\?$/m);
  assert.match(ledgerReport(state), /open q3: Add a CLA\?$/m);
  for (let i = 0; i < 40; i++) {
    await ledger.apply({ type: 'create', title: `thread ${i} ${'x'.repeat(100)}` });
    await ledger.apply({ type: 'ask', thread: `t${i + 3}`, text: 'y'.repeat(150), recommendation: 'z'.repeat(100) });
  }
  const capped = ledgerBlock(ledger.state())!;
  assert.ok(capped.length <= BLOCK_CHARS + 400, `capped (${capped.length} chars)`); assert.match(capped, /more open: .*ledger list shows them all/);
});

test('the tool\'s resolve of a question the user already answered is harmless: it says so and writes nothing', async () => {
  const ledger = await sample(), tool = ledgerTool(() => ledger);
  await ledger.apply({ type: 'resolve', question: 'q1', answer: 'Delete it' }, 'user');
  const events = ledger.state().events;
  const again = await tool.execute('c', { action: 'resolve', question: 'q1', answer: 'Delete it' });
  assert.match(again.content[0].text, /^q1 was already answered by the user: Delete it\. Nothing changed\./);
  assert.equal(ledger.state().events, events);
  await ledger.apply({ type: 'resolve', question: 'q2', answer: 'MIT' }, 'agent');
  await assert.rejects(tool.execute('c', { action: 'resolve', question: 'q2', answer: 'GPL' }), /q2 was already answered by the agent: MIT$/, 'only the user\'s answer makes a second resolve harmless');
  await assert.rejects(tool.execute('c', { action: 'resolve', question: 'q9', answer: 'x' }), /No question q9/);
});

test('the prompt says a board answer is already resolved and a chat answer still needs ledger resolve', () => {
  assert.match(LEDGER_DOC, /\[board answer\]/);
  assert.match(LEDGER_DOC, /already\s+recorded as resolved/);
  assert.match(LEDGER_DOC, /plain chat still needs\s+ledger resolve/);
});
