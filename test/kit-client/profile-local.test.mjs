import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { brotliDecompressSync } from 'node:zlib';
import { digest, directory, paths, state, transport } from '../../packages/dacs-client/test/helpers/purchase-start-files.mjs';
import { FIXTURE, readRows, writeRows } from './released-purchase.mjs';
import { buildWriter, program } from './profile-build.mjs';
import { checkStart } from './profile-start.mjs';

test('local stores from the pinned writer', async group => {
  const writer = buildWriter(group);
  await group.test('an empty buyer and a seller reservation without a commitment stay readable', t => {
    const root = directory(t), buyer = join(root, 'buyer'), host = join(root, 'seller');
    for (const stage of ['empty', 'reserved']) {
      program(writer, root, 'local', stage, true);
      checkStart('buyer', buyer, false);
      checkStart('seller', host, false);
      assert.ok(!readRows(paths(buyer)[0]).rows.operations);
      const transportRows = readRows(transport(host)).rows, retained = readRows(state(host)).rows;
      assert.equal(transportRows.kit_purchase_profiles?.length ?? 0, stage === 'reserved' ? 1 : 0);
      assert.ok(!transportRows.kit_payment_transactions && !retained.seller_jobs && !retained.seller_settlements);
    }
  });

  await group.test('a cancellation without the payment request record is proven unpaid across restarts', t => {
    const root = directory(t), buyer = join(root, 'buyer'), [file, wallet] = paths(buyer);
    const { database, journal } = JSON.parse(brotliDecompressSync(readFileSync(FIXTURE))).states['awaiting approval'];
    mkdirSync(buyer, { mode: 0o700 });
    writeRows(file, database);
    writeRows(wallet, journal);
    program(writer, root, 'cancel', 'awaiting approval', true);
    const before = digest(buyer);
    // An ordinary cancelled order without a handoff is proven unpaid by releasedUnmarked.
    checkStart('buyer', buyer, false);
    program(process.cwd(), root, 'read-cancelled', 'cancelled');
    assert.deepEqual(digest(buyer), before);
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const row = db.prepare('SELECT status, state FROM operations').get();
      assert.equal(row.status, 'cancelled');
      assert.equal(Object.hasOwn(JSON.parse(row.state).protocol, 'paymentRequest'), false);
    } finally { db.close(); }
    assert.deepEqual(readRows(wallet), journal);
  });
});
