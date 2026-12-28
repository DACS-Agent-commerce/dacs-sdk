import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex } from '@kynesyslabs/dacs';
import { networkIdentityRecord } from '@kynesyslabs/dacs/rig';
import { readListingCreateHistory } from '../src/cli/seller-composition.mjs';

test('Listing history checks each wallet message lane from a single partition of the journal', async () => {
  const rows = [], bytes = Buffer.from('ab'.repeat(64)), artifactHash = sha256Hex(bytes);
  for (let i = 0; i < 32; i++) {
    const lane = 'wallet-message:38ebf47c-8e04-4ac7-8c39-' + String(i).padStart(12, '0');
    rows.push([`eb/${encodeURIComponent(lane)}/${artifactHash}/p1/signed`, {
      lane, operationId: lane, kind: 'signature', paidWrite: false, pinVersion: networkIdentityRecord().pinVersion,
      passId: 'p1', state: 'signed', artifactHash, bytes: bytes.toString('base64'),
    }]);
  }
  let reads = 0, visits = 0;
  const snapshot = new Proxy(rows, { get(target, key, receiver) {
    if (typeof key === 'string' && /^\d+$/.test(key)) visits++;
    return Reflect.get(target, key, receiver);
  } });
  const journal = { entries: async () => { reads++; return snapshot; } };
  const read = () => readListingCreateHistory({ transport: { journal }, address: 'TEST', logicalAddress: 'TEST' });
  assert.deepEqual(await read(), { signed: null, records: [], submission: null });
  assert.equal(reads, 1);
  assert.ok(visits <= 4 * rows.length, `${visits} visits for ${rows.length} messages`);
  rows.at(-1)[1].passId = 'p2';
  await assert.rejects(read(), { code: 'listing_publication_unresolved', detail: 'history-unavailable' });
});
