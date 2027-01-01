import assert from 'node:assert/strict';
import test from 'node:test';
import { paymentWorld } from './helpers/reopen-payment.mjs';

test('a second operation holding the payment makes two-sided eligibility unavailable until readback settles it', async t => {
  const { w, lane, seed, restart, next, refused } = await paymentWorld(t);
  const order = await seed(1);
  const { record, tx, row, intent } = order;
  const status = async () => (await w.transport().reopenEligibility({
    operationId: record.operationId, lane, hash: tx.hash })).status;
  assert.equal(await status(), 'never-transmitted');
  await w.history.append({ ...record, operationId: 'other', passId: 'p2', state: 'signed',
    bytes: Buffer.from(JSON.stringify(tx)).toString('base64') });
  assert.equal(await status(), 'unavailable');
  assert.equal(await status(), 'unavailable');
  await restart();
  assert.equal(await status(), 'unavailable');
  await refused(order);
  w.node.applied.set(tx.hash, tx);
  w.node.nonce = 1;
  assert.equal((await w.transport().binding({ phase: 'readback', address: w.address, hash: tx.hash })).disposition, 'included');
  assert.deepEqual((await w.journal().get(intent)).signedTransaction, row.signedTransaction);
  assert.equal(await status(), 'earlier-possible');
  await next();
});

test('unreadable saved two-sided evidence cannot fall back to ordinary history', async t => {
  const { w, lane, seed, store, refused, restart, next } = await paymentWorld(t);
  const order = await seed(1);
  const scope = { operationId: order.record.operationId, lane, hash: order.tx.hash };
  store().prepare('UPDATE operations SET terms_hash = ? WHERE id = ?').run('0'.repeat(64), scope.operationId);
  for (const attempt of [1, 2]) {
    if (attempt === 2) await restart();
    assert.equal((await w.transport().reopenEligibility(scope)).status, 'unavailable');
    await refused(order);
  }
  await next();
});
