import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backup, DatabaseSync } from 'node:sqlite';
import { cpSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { openWorld } from './helpers/completed-purchase-world.mjs';

const { driveCompletedPublicPurchase: drive } = await import('../src/index.mjs');
const { checkBuyerStart } = await import('../src/dacs/buyer-start.mjs');
const { paths, directory, edit, inspect, refusal, openBuyerRefusal } = await import('./helpers/purchase-start-files.mjs');

async function snapshot(t, w) {
  const dir = directory(t), root = w.seller.dataDirectory;
  const [file, journal] = paths(dir);
  await backup(w.db, file);
  const source = new DatabaseSync(join(root, 'wallet.sqlite'), { readOnly: true });
  try { await backup(source, journal); } finally { source.close(); }
  for (const name of ['transport', 'seller', 'wire-journal']) cpSync(join(root, name), join(dir, name), { recursive: true });
  return dir;
}

test('a paid purchase stays open until the seller and buyer retain delivery', async t => {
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
  const { id } = w.operation();
  // The refusal names the saved Listing address of the order.
  const buyerRefusal = openBuyerRefusal(id, w.db.prepare('SELECT subject_id FROM operations WHERE id = ?').get(id).subject_id);
  for (const side of ['buyer', 'seller']) assert.throws(() => inspect(side, pending), side === 'buyer' ? buyerRefusal : refusal);

  const saved = w.snapshot();
  assert.throws(() => checkBuyerStart(w.db, undefined, Date.now, []), buyerRefusal);
  w.holdDelivery(false);
  await w.reopen();
  await drive(w.inputs);
  w.checkResume(proposed);
  w.checkResume(saved);
  assert.equal(w.events.signatures.length, 5);
  assert.equal(w.events.permits.length, 2);
  assert.equal(w.counts().payments, 1);
  assert.equal(w.events.attempts, 1);
  const done = await snapshot(t, w);
  for (const side of ['buyer', 'seller']) inspect(side, done);
  edit(paths(done)[0], db => db.exec("DELETE FROM operation_events WHERE type='broadcast_reported'"));
  rmSync(join(done, 'seller/sdk-receipts/seller-receipts.json'));
  for (const side of ['buyer', 'seller']) assert.throws(() => inspect(side, done), side === 'buyer' ? buyerRefusal : refusal);
});
