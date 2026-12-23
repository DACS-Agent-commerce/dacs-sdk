// A second process on a purchase's wallet journal: it opens the journal file, runs one whole wallet attempt for the signed
// payment it was given and prints how that ended. With `killAt` it kills itself as soon as that dispatch record is durable.
// Input: one JSON argument, `{ journalPath, clock, request, killAt }`.
import { openPaymentRelay, sendPayment } from '../helpers/native-payment-relay.mjs';
import { openDurableWalletJournal } from '../../src/wallet/durable-journal.mjs';

const { journalPath, clock, request, killAt } = JSON.parse(process.argv[2]);
const journal = openDurableWalletJournal({ path: journalPath, mode: 'open' });
const relay = openPaymentRelay(journal, { now: () => clock, onWrite: (key, value) => { if (killAt && key.startsWith('eb/') && value.state === killAt) process.kill(process.pid, 'SIGKILL'); } });
const outcome = await sendPayment(relay, request).then(() => 'sent', (error) => error.code ?? error.message);
process.stdout.write(JSON.stringify({ outcome, confirms: relay.confirms, broadcasts: relay.broadcasts }));
await relay.transport.close();
journal.close();
