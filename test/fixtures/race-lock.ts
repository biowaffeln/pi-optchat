// Waits for "go", tries once to take the lock at argv[2], reports held, busy or the error, and holds what it took until killed
// (test/ledger.test.ts: many processes recovering one dead holder's lock at once).
import { LockBusy, takeLock } from '../../src/locks.ts';
process.on('message', async () => {
  try { await takeLock(process.argv[2], () => 'racer'); process.send?.('held'); }
  catch (error) { process.send?.(error instanceof LockBusy ? 'busy' : `error: ${String(error)}`); }
});
process.send?.('ready');
setInterval(() => {}, 1000);
