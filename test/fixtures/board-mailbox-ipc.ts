// A session's mailbox in its own process, driven over IPC (test/board.test.ts): {check} looks at the outbox once and replies
// with everything delivered so far; {exit} ends the process normally. Branch argv[3], grace argv[4] ms.
import { Mailbox } from '../../src/board/outbox.ts';
const delivered: string[] = [];
const memory: string[] = [];
// `has` is what OptChat passed before: this process's own memory. The fixed Mailbox ignores it.
const box = new Mailbox(process.argv[2], { branch: process.argv[3], grace: Number(process.argv[4] ?? 0), ready: () => true,
  deliver: text => { delivered.push(text); memory.push(text); }, has: (text: string) => memory.includes(text) } as ConstructorParameters<typeof Mailbox>[1]);
process.on('message', async (m: string) => {
  if (m === 'check') { await box.check(); process.send!(delivered); }
  if (m === 'exit') process.exit(0);
});
process.send!('ready');
