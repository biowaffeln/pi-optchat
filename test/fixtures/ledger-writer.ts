// Creates threads in the ledger at argv[2], argv[3] at once, and prints how many writes failed and why (test/ledger.test.ts).
import { Ledger } from '../../src/ledger.ts';
const ledger = new Ledger(process.argv[2]);
const errors: string[] = [];
await Promise.all(Array.from({ length: Number(process.argv[3]) }, (_, i) =>
  ledger.apply({ type: 'create', title: `${process.pid} ${i}` }).catch((error: unknown) => { errors.push(String(error)); })));
process.stdout.write(JSON.stringify(errors));
