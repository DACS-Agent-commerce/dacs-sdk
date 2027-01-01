import test from 'node:test';
import assert from 'node:assert/strict';
import { payOnce } from './helpers/ordinary-payment.mjs';
import { ordersForReview } from './helpers/order-review.mjs';
import { agreementCreateWorld } from './helpers/agreement-create-world.mjs';

test('ordinary Pay after wallet CREATE and restart survives an unreadable journal snapshot', async t => {
  const w = agreementCreateWorld(t), id = w.purchase();
  await w.submit(id);
  assert.equal((await w.planOf(id)).stage, 'verified');
  assert.deepEqual([w.wallet.requests, w.node.broadcasts], [1, 1]);
  const fetch = w.node.fetch;
  let unavailable = false;
  w.node.fetch = (...args) => {
    if (unavailable) throw new Error('TEST domain reader offline');
    return fetch(...args);
  };
  w.reopen();
  await w.submit(id);
  const check = w.protocol.nativePaymentTermsCancelled;
  w.protocol.nativePaymentTermsCancelled = async (...args) => {
    const cancelled = await check(...args);
    assert.equal(cancelled, false);
    unavailable = true;
    return cancelled;
  };
  const entries = w.journal.entriesSync;
  w.journal.entriesSync = () => {
    if (unavailable) throw new Error('TEST cannot read journal snapshot');
    return entries();
  };
  const transfers = await payOnce(w, id, () => {
    assert.equal(unavailable, true);
    unavailable = false;
  });
  assert.deepEqual([w.wallet.requests, w.node.broadcasts, transfers.length], [1, 1, 1]);
  const next = w.purchase();
  await assert.rejects(w.submit(next), { code: 'open_paid_order' });
  assert.equal(w.row(id).status, 'settled_verified');
  assert.deepEqual([w.wallet.requests, w.node.broadcasts, transfers.length], [1, 1, 1]);
  const review = { operationId: next, token: w.ops.handoffTokenFor(next), operationIds: [id] };
  await w.service.acknowledgePaidOrders(review, ordersForReview(w, next));
  await w.submit(next);
  assert.equal((await w.planOf(next)).stage, 'verified');
  assert.equal(w.row(id).status, 'settled_verified');
  assert.deepEqual([w.wallet.requests, w.node.broadcasts, transfers.length], [2, 2, 1]);
});
