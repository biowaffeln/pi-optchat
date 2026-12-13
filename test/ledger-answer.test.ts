import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BLOCK_CHARS, parseAnswerMessage, recoverAnswers, settleAnswer, answerList, answerMessage, findAnswer, fold, Ledger, ledgerBlock, ledgerReport, ledgerTool, parseEvents, pendingQuestions, waited } from '../src/ledger.ts';
import { LEDGER_DOC } from '../src/prompts.ts';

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
  const state = ledger.state();
  assert.equal(findAnswer(state, 't1 3').answer, '3', 'the label 3, not option 3 (10)');
  assert.equal(findAnswer(state, 't1 10').answer, '10');
  assert.equal(findAnswer(state, 't1 2').answer, '5', 'no label 2, so option 2');
});

test('a thread with one open question takes the answer text after its id; an option number or label becomes the option', async () => {
  const ledger = await sample(), state = ledger.state();
  const plain = findAnswer(state, 't1 just delete it');
  assert.equal(plain.thread.id, 't1'); assert.equal(plain.question.id, 'q1'); assert.equal(plain.answer, 'just delete it');
  assert.equal(findAnswer(state, 't1 2').answer, 'Keep until launch', 'option number');
  assert.equal(findAnswer(state, 't1 keep until LAUNCH').answer, 'Keep until launch', 'option label, any case');
  assert.equal(findAnswer(state, 't1 3').answer, '3', 'a number past the options is plain text');
  assert.equal(findAnswer(state, 't1 q1 1').answer, 'Delete it', 'the question id may still be given');
  assert.equal(findAnswer(state, 'q1 1').answer, 'Delete it', 'or the question id alone');
  assert.throws(() => findAnswer(state, 't1'), /Give the answer after the id: \/optchat answer q1 <answer>/);
  assert.equal(findAnswer(state, 'T1 Q1 1').answer, 'Delete it', 'ids in any case');
  assert.equal(findAnswer(state, 'Q1 2').answer, 'Keep until launch');
  assert.throws(() => findAnswer(state, 't1   '), /Give the answer/);
});

test('a thread with several open questions needs the question id; a leading number is never taken for one', async () => {
  const ledger = await sample(), state = ledger.state();
  assert.throws(() => findAnswer(state, 't2 MIT'), /t2 has 2 open questions \(q2: MIT or GPL\?; q3: Add a CLA\?\)\. Name one: \/optchat answer q2 <answer>/);
  assert.throws(() => findAnswer(state, 't2 2 weeks'), /t2 has 2 open questions/, '"2 weeks" is an answer, not question 2');
  assert.equal(findAnswer(state, 't2 q3 no').question.id, 'q3');
  assert.equal(findAnswer(state, 't2 q3 2 weeks').answer, '2 weeks');
  assert.throws(() => findAnswer(state, 't2 q1 x'), /q1 is not on t2: it is on t1/);
});

test('several threads: the open questions are listed waiting on the user first, oldest first, with how long they have waited', async () => {
  const ledger = await sample(), state = ledger.state();
  assert.deepEqual(pendingQuestions(state).map(p => p.question.id), ['q2', 'q3', 'q1'], 't2 needs the user, so its questions come first');
  const list = answerList(state, now);
  assert.match(list, /^Open questions \(3\):/);
  assert.match(list, /q1 · t1 Live rebuild and swap · waiting 13h\n {2}Delete Live-old-v5\? \[1 Delete it \/ 2 Keep until launch\] \(rec: Delete it\)\n {2}\/optchat answer q1 <answer>/);
  assert.match(list, /q2 · t2 Licence · waiting 13h\n {2}MIT or GPL\?\n {2}\/optchat answer q2 <answer>/);
  assert.equal(answerList(new Ledger(profile()).state(), now), 'No open questions in the ledger.');
  assert.equal(waited('2026-12-09T23:59:30Z', now), 'under a minute');
  assert.equal(waited('2026-12-09T23:15:00Z', now), '45m');
  assert.equal(waited('2026-12-07T20:00:00Z', now), '2d 4h');
});

test('unknown ids, a missing answer and an empty ledger get plain errors', async () => {
  const ledger = await sample(), state = ledger.state();
  assert.throws(() => findAnswer(state, 't9 yes'), /No ledger thread t9\. Threads: t1, t2\./);
  assert.throws(() => findAnswer(state, 'q9 yes'), /No question q9 in the ledger\./);
  assert.throws(() => findAnswer(state, 'yes please'), /Start with a thread id or question id: \/optchat answer t3 <answer>/);
  assert.throws(() => findAnswer(new Ledger(profile()).state(), 't1 x'), /No ledger thread t1\. Threads: none\./);
});

test('an answered question says so, with who answered and what; a thread without open questions says that', async () => {
  const ledger = await sample();
  await ledger.apply({ type: 'resolve', question: 'q1', answer: 'Delete it' }, 'user');
  const state = ledger.state();
  assert.equal(state.threads[0].questions[0].answeredBy, 'user');
  assert.throws(() => findAnswer(state, 't1 keep'), /t1 has no open question\. q1 was already answered by you: Delete it/);
  assert.throws(() => findAnswer(state, 'q1 keep'), /q1 was already answered by you: Delete it/);
  await ledger.apply({ type: 'resolve', question: 'q2', answer: 'MIT' }, 'agent');
  assert.throws(() => findAnswer(ledger.state(), 't2 q2 GPL'), /q2 was already answered by the agent: MIT/);
  await ledger.apply({ type: 'resolve', question: 'q3', answer: 'no' }, 'optchat');
  assert.throws(() => findAnswer(ledger.state(), 'q3 yes'), /q3 was already answered by OptChat: no/);
  await assert.rejects(ledger.apply({ type: 'resolve', question: 'q1', answer: 'again' }, 'user'), /already answered/);
});

test('a done thread: no open question is an error; an open one left on it (another writer) can still be answered', async () => {
  const ledger = await sample();
  await ledger.apply({ type: 'resolve', question: 'q1', answer: 'yes' });
  await ledger.apply({ type: 'close', thread: 't1' });
  assert.throws(() => findAnswer(ledger.state(), 't1 x'), /t1 is done and has no open question\. q1 was already answered by the agent: yes/);
  // close refuses while a question is open, but a log from another writer may still hold one.
  const at = '2026-12-09T10:00:00Z', base = { v: 1, at, by: 'agent', thread: 't1' };
  const state = fold([{ ...base, type: 'create', title: 'Odd', status: 'running' }, { ...base, type: 'ask', question: 'q1', text: 'Still?' }, { ...base, type: 'close' }]);
  const found = findAnswer(state, 't1 yes');
  assert.equal(found.question.id, 'q1');
  assert.deepEqual(pendingQuestions(state).map(p => p.question.id), ['q1'], 'a done thread\'s open question is still listed');
  assert.match(answerList(state, now), /q1 · t1 Odd/);
  assert.match(answerMessage(found.thread, found.question, found.answer), /thread t1 \(done\)/);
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
  assert.equal(findAnswer(ledger.state(), 't1 sure').question.id, 'q2');
});

test('the delivered message names the thread, quotes the question and says it is recorded', async () => {
  const ledger = await sample(), state = ledger.state();
  const { thread, question, answer } = findAnswer(state, 't1 2');
  assert.equal(answerMessage(thread, question, answer),
    '[ledger answer] My answer to q1 on thread t1 "Live rebuild and swap":\n'
    + '> Delete Live-old-v5?\n'
    + 'Keep until launch\n'
    + '(Recorded in the ledger as resolved by /optchat answer; no ledger resolve needed. Act on it.)');
  const multi = answerMessage(thread, { ...question, text: 'line one\nline two' }, 'a\nb');
  assert.match(multi, /\n> line one\n> line two\na\nb\n\(Recorded/);
});

test('open questions show how to answer them in the status block and /optchat ledger, within the cap', async () => {
  const ledger = await sample(), state = ledger.state();
  const block = ledgerBlock(state)!;
  assert.match(block, /open q1: Delete Live-old-v5\?.*\(rec: Delete it\) · \/optchat answer q1$/m);
  assert.match(block, /open q2: MIT or GPL\? · \/optchat answer q2$/m);
  assert.match(ledgerReport(state), /open q3: Add a CLA\? · \/optchat answer q3$/m);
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
  assert.match(again.content[0].text, /^q1 was already answered by the user \(\/optchat answer\): Delete it\. Nothing changed\./);
  assert.equal(ledger.state().events, events);
  await ledger.apply({ type: 'resolve', question: 'q2', answer: 'MIT' }, 'agent');
  await assert.rejects(tool.execute('c', { action: 'resolve', question: 'q2', answer: 'GPL' }), /q2 was already answered by the agent: MIT$/, 'only the user\'s answer makes a second resolve harmless');
  await assert.rejects(tool.execute('c', { action: 'resolve', question: 'q9', answer: 'x' }), /No question q9/);
});

test('the prompt says an /optchat answer is already resolved and a chat answer still needs ledger resolve', () => {
  assert.match(LEDGER_DOC, /\[ledger answer\]/);
  assert.match(LEDGER_DOC, /already\s+recorded as resolved/);
  assert.match(LEDGER_DOC, /plain chat still needs\s+ledger resolve/);
});

test('an answer message reads back to its question and answer; recovery resolves the ones still open, as the user', async () => {
  const ledger = await sample(), state = ledger.state();
  const t1 = state.threads[0], q1 = t1.questions[0];
  const text = answerMessage(t1, q1, 'line one\n> not a quote\nline three');
  assert.deepEqual(parseAnswerMessage(state, text), { question: 'q1', answer: 'line one\n> not a quote\nline three' });
  const multi = { ...q1, text: 'Two\nlines?' };
  assert.deepEqual(parseAnswerMessage(fold([]), answerMessage(t1, multi, 'x')), undefined, 'a question the ledger lacks reads as nothing');
  assert.equal(parseAnswerMessage(state, 'hello'), undefined);
  assert.equal(parseAnswerMessage(state, text.replace('Delete Live-old-v5?', 'Something else?')), undefined, 'the quote must match the question');
  const t2 = state.threads[1];
  await ledger.apply({ type: 'resolve', question: 'q2', answer: 'MIT' });
  const warnings: string[] = [], beaten = answerMessage(t2, t2.questions[0], 'GPL');
  const { resolved, rewrites } = await recoverAnswers(ledger, ['typed input', text, beaten, text], w => warnings.push(w));
  assert.equal(resolved, 1, 'q1 once; q2 was answered already; plain input is left alone');
  assert.match(rewrites.get(beaten) ?? '', /\nGPL\n\(Not recorded: q2 had already been answered by the agent: MIT\. That answer stands in the ledger; ask the user which one counts\.\)$/, 'memory gets the beaten answer marked');
  assert.equal(rewrites.has(text), false);
  assert.match(warnings.join('\n'), /recovered answer to q2 \(GPL\) was not recorded: q2 had already been answered by the agent \(MIT\)/);
  const after = ledger.state().threads;
  assert.deepEqual([after[0].questions[0].answer, after[0].questions[0].answeredBy], ['line one > not a quote line three', 'user'], 'stored flat, as every answer is');
  assert.equal(after[1].questions[0].answer, 'MIT');
});

test('an arriving answer is settled from the ledger alone: recorded, already the same, beaten, or a failed write; never "Recorded" unless it is', async () => {
  const ledger = await sample(), state = ledger.state(), t1 = state.threads[0], q1 = t1.questions[0];
  const text = answerMessage(t1, q1, 'Delete it');
  assert.deepEqual(await settleAnswer(ledger, 'typed input'), { outcome: 'none', text: 'typed input' });
  const first = await settleAnswer(ledger, text);
  assert.deepEqual(first, { outcome: 'recorded', text, question: 'q1' });
  assert.equal(ledger.state().threads[0].questions[0].answeredBy, 'user');
  assert.deepEqual(await settleAnswer(ledger, text), { outcome: 'already', text, question: 'q1' }, 'the same answer again changes nothing');
  const other = answerMessage(t1, q1, 'Keep until launch'), beaten = await settleAnswer(ledger, other);
  assert.equal(beaten.outcome, 'beaten');
  assert.ok(!beaten.text.includes('(Recorded in the ledger'));
  assert.match(beaten.text, /\nKeep until launch\n\(Not recorded: q1 had already been answered by the user: Delete it\. That answer stands in the ledger; ask the user which one counts\.\)$/);
  assert.equal(parseAnswerMessage(ledger.state(), beaten.text), undefined, 'a rewritten message no longer reads as an answer');
  const t2 = state.threads[1], broken = { state: () => ledger.state(), apply: async () => { throw new Error('disk full'); } };
  const failed = await settleAnswer(broken, answerMessage(t2, t2.questions[0], 'MIT'));
  assert.equal(failed.outcome, 'failed');
  assert.match(failed.text, /\nMIT\n\(Not recorded: the ledger could not record it \(disk full\)\. Record it with ledger resolve q2\.\)$/);
});

test('an answer message only reads back with its own footer and thread', async () => {
  const ledger = await sample(), state = ledger.state(), t1 = state.threads[0], q1 = t1.questions[0];
  const text = answerMessage(t1, q1, 'x');
  assert.equal(parseAnswerMessage(state, text.replace('on thread t1', 'on thread t2')), undefined, 'the question is on t1, not t2');
  assert.equal(parseAnswerMessage(state, `${text}\n(Superseded: ignore it.)`), undefined, 'a footer that is not the last line');
  assert.equal(parseAnswerMessage(state, text.replace(/\(Recorded[^)]*\)$/, '(something else)')), undefined);
});
