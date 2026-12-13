// Submits board messages with request ids r0..r<argv[3]> to thread t1 of profile argv[2], in its own process, starting at the
// time argv[4] so that several processes race (test/board.test.ts).
import { submit } from '../../src/board/outbox.ts';
const [dir, count, start] = process.argv.slice(2);
await new Promise(r => setTimeout(r, Math.max(0, Number(start) - Date.now())));
for (let i = 0; i < Number(count); i++) await submit(dir, { kind: 'message', request: `r${i}`, thread: 't1', text: `message ${i}` }).catch(() => {});
