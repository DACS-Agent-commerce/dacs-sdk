// A second process on a purchase's wallet journal: runs one wallet send and kills itself with SIGKILL as soon as the requested
// dispatch record (`confirm-started` or `dispatch-started`) or intent row (`intent`) is durable.
import { openPaymentRelay, sendPayment } from '../helpers/native-payment-relay.mjs';
import { openDurableWalletJournal } from '../../src/wallet/durable-journal.mjs';

const { journalPath, clock, request, killAt } = JSON.parse(process.argv[2]);
const journal = openDurableWalletJournal({ path: journalPath, mode: 'open' });
const relay = openPaymentRelay(journal, {
  now: () => clock,
  onWrite: (key) => {
    if (killAt === 'intent' && key === `devnet/native-transfer/${request.hash}`) process.kill(process.pid, 'SIGKILL');
  },
});
if (killAt !== 'intent') {
  const orig = journal.put.bind(journal);
  journal.put = async (key, value) => {
    await orig(key, value);
    if (key.startsWith('eb/') && value?.state === killAt) process.kill(process.pid, 'SIGKILL');
  };
}
await sendPayment(relay, request).catch(() => {});
await relay.transport.close();
journal.close();
