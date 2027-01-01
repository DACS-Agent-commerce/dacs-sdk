import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backup, DatabaseSync } from 'node:sqlite';
import { cpSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { openWorld } from './helpers/completed-purchase-world.mjs';

const { driveCompletedPublicPurchase: drive } = await import('../src/index.mjs');
const { checkBuyerStart } = await import('../src/dacs/buyer-start.mjs');
const { paths, directory, edit, inspect, openBuyerRefusal } = await import('./helpers/purchase-start-files.mjs');

async function snapshot(t, w) {
  const dir = directory(t), root = w.seller.dataDirectory;
  const [file, journal] = paths(dir);
  await backup(w.db, file);
  const source = new DatabaseSync(join(root, 'wallet.sqlite'), { readOnly: true });
  try { await backup(source, journal); } finally { source.close(); }
  for (const name of ['transport', 'seller', 'wire-journal']) cpSync(join(root, name), join(dir, name), { recursive: true });
  return dir;
}

test('an ordinary seller can restart while the buyer still needs proof of delivery to change versions', async t => {
  const w = await openWorld(t);
  w.holdDelivery(true);
  w.loseAnswer(DACS_SELLER_HTTP_PATHS.proposals);
  await assert.rejects(drive(w.inputs), { code: 'agreement_create_unverified' });
  assert.equal(w.operation().status, 'agreement_pending');
  assert.equal(w.operation().state.protocol.stage, 'agreement-signing');
  assert.equal(w.events.permits.length, 0);
  assert.equal(await w.events.lostAnswer, 200);
  const proposed = w.snapshot();

  await assert.rejects(drive(w.inputs), { code: 'deliverable_unverified' });
  assert.equal(w.operation().status, 'settled_verified');
  const pending = await snapshot(t, w);
  const { id, terms } = w.operation();
  assert.equal(terms.protocol.wireProfile.revision, 'TP-1');
  assert.equal(terms.protocol.partyCheck, undefined);
  // The refusal names the saved Listing address of the order.
  const buyerRefusal = openBuyerRefusal(id, w.db.prepare('SELECT subject_id FROM operations WHERE id = ?').get(id).subject_id);
  assert.throws(() => inspect('buyer', pending), buyerRefusal);
  assert.deepEqual(inspect('seller', pending), new Set());

  const saved = w.snapshot();
  assert.throws(() => checkBuyerStart(w.db, undefined, Date.now, []), buyerRefusal);
  w.holdDelivery(false);
  await w.reopen();
  // The seller missed the payment report. Phase 0 only looks it up until the five-second reask gap ends.
  await assert.rejects(drive(w.inputs), { code: 'deliverable_unverified' });
  assert.equal(w.operation().state.protocol.stage, 'payment-observed');
  const paymentFlags = () => w.events.sent.filter(({ id }) =>
    w.operation().state.protocol.delegatedCommandHandoffs[id]?.route === DACS_SELLER_HTTP_PATHS.payments).map(row => row.replayOnly);
  assert.deepEqual(paymentFlags(), ['1']);
  assert.equal(w.counts().payments, 1);
  w.advanceTime(5_000);
  await w.reopen();
  await drive(w.inputs);
  assert.deepEqual(paymentFlags(), ['1', '1', undefined]);
  w.checkResume(proposed);
  w.checkResume(saved);
  assert.equal(w.events.signatures.length, 5);
  assert.equal(w.events.permits.length, 2);
  assert.equal(w.counts().payments, 1);
  assert.equal(w.events.attempts, 1);
  const done = await snapshot(t, w);
  inspect('buyer', done);
  assert.deepEqual(inspect('seller', done), new Set());
  edit(paths(done)[0], db => db.exec("DELETE FROM operation_events WHERE type='broadcast_reported'"));
  rmSync(join(done, 'seller/sdk-receipts/seller-receipts.json'));
  assert.throws(() => inspect('buyer', done), buyerRefusal);
  assert.deepEqual(inspect('seller', done), new Set());
});
