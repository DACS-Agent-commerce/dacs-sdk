// A second process on a purchase's wallet journal: it opens the journal file, runs one whole wallet attempt for the signed
// payment it was given and prints how that ended. With `killAt` it kills itself as soon as that dispatch record is durable, or
// as soon as the `nth` one of that state is. Input: one JSON argument, `{ journalPath, clock, request, killAt, nth }`.
import { openPaymentRelay, sendPayment } from '../helpers/native-payment-relay.mjs';
import { openDurableWalletJournal } from '../../src/wallet/durable-journal.mjs';

const { journalPath, clock, request, killAt, nth = 1 } = JSON.parse(process.argv[2]);
const journal = openDurableWalletJournal({ path: journalPath, mode: 'open' });
let saved = 0;
// The node here always answers. The longer wait keeps a slow start of this process from ending the attempt before its stop.
const relay = openPaymentRelay(journal, { now: () => clock, timeoutMs: 10_000, onWrite: (key, value) => { if (killAt && key.startsWith('eb/') && value.state === killAt && ++saved === nth) process.kill(process.pid, 'SIGKILL'); } });
const outcome = await sendPayment(relay, request).then(() => 'sent', (error) => error.code ?? error.message);
process.stdout.write(JSON.stringify({ outcome, confirms: relay.confirms, broadcasts: relay.broadcasts }));
await relay.transport.close();
journal.close();
