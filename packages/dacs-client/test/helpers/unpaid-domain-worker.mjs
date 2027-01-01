import { writtenTransfers } from './unpaid-transport.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after } from 'node:test';
import { closeUnpaid, walletFactsSync } from '../../src/dacs/unpaid-closing.mjs';
import { accountId, claimsKey, intentFor, now, reopen } from './unpaid-world.mjs';

const { action, dir, wallet, id, row } = JSON.parse(readFileSync(0, 'utf8'));
const w = reopen(dir), { journal } = w;
const read = () => walletFactsSync(journal, { wallet, claimsKey: claimsKey(wallet), now: now() }).signed;
const close = () => closeUnpaid(w, { accountId, id, why: 'admission-ended', holds: () => true, journal, claimsKey, now });

if (action === 'save') await journal.put(intentFor(row), row);
assert.equal(read(), 'unknown');
if (action !== 'save') {
  if (action !== 'replay') assert.equal(close().closed, false);
  await writtenTransfers({ after }, 'native', 0, 'observed', { journal });
  assert.equal(read(), 'none');
  if (action !== 'read') assert.equal(close().closed, action === 'close');
  assert.deepEqual(await journal.get(intentFor(row)), row);
}
process.kill(process.pid, 'SIGKILL');
