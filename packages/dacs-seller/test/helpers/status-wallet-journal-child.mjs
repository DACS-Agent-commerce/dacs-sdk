// Unshipped test helper, run as a child: status-wallet-journal-child.mjs DATA_DIRECTORY ROWS. It creates the seller's transport and
// artifact journals in DATA_DIRECTORY through the client's own journal, stores ROWS (JSON `{ transport, artifacts, damage }`, the
// first two `[key, value]` lists) and prints `ready`. With `damage`, the bytes of that transport row then no longer match their
// digest. SIGTERM closes both journals as a clean stop does; any other end leaves them as they are.
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import { SELLER_ISSUANCE_JOURNALS } from '../../src/devnet-demo/operator-approval.mjs';

const [dataDirectory, rowsText] = process.argv.slice(2), { transport, artifacts, damage = null } = JSON.parse(rowsText);
const open = async (name, rows) => {
  const journal = openDurableWalletJournal({ path: join(dataDirectory, name), mode: 'create' });
  for (const [key, value] of rows) await journal.put(key, value);
  return journal;
};
const journals = [await open(SELLER_ISSUANCE_JOURNALS[0], transport), await open(SELLER_ISSUANCE_JOURNALS[1], artifacts)];
let second = null;
if (damage !== null) {
  second = new DatabaseSync(join(dataDirectory, SELLER_ISSUANCE_JOURNALS[0]));
  if (second.prepare('UPDATE records SET digest = ? WHERE key = ?').run('0'.repeat(64), damage).changes !== 1) throw new Error('TEST the row to damage is absent');
}
const alive = setInterval(() => {}, 60_000);
process.on('SIGTERM', async () => {
  clearInterval(alive);
  second?.close();
  for (const journal of journals) await journal.close();
});
process.stdout.write('ready\n');
