// A session's mailbox in its own process: checks the outbox at argv[2] a few times as branch argv[3], sends what it delivered,
// and stays alive (its claims standing) until the parent says to exit (test/board.test.ts).
import { Mailbox } from '../../src/board/outbox.ts';
const delivered: string[] = [];
const box = new Mailbox(process.argv[2], { branch: process.argv[3], deliver: text => { delivered.push(text); }, has: () => false, ready: () => true, grace: 0 });
for (let i = 0; i < 5; i++) await Promise.all([box.check(), box.check()]);
process.send!(delivered);
process.on('message', () => process.exit(0));
