// A session's mailbox in its own process, driven over IPC (test/board.test.ts): {check} looks at the outbox once and replies
// with everything delivered so far; {exit} ends the process normally. Branch argv[3], grace argv[4] ms.
import { Mailbox } from '../../src/board/outbox.ts';
const delivered: string[] = [];
const box = new Mailbox(process.argv[2], { branch: process.argv[3], grace: Number(process.argv[4] ?? 0), ready: () => true,
  deliver: text => { delivered.push(text); } });
process.on('message', async (m: string) => {
  if (m === 'check') { await box.check(); process.send!(delivered); }
  if (m === 'exit') process.exit(0);
});
process.send!('ready');
