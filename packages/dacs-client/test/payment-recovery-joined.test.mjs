await import('../../../test/wire/privateProfile.mjs');
const { handoff } = await import('./helpers/two-sided-order.mjs');
import assert from 'node:assert/strict';
import test from 'node:test';
const { world } = await import('./helpers/payment-proof-world.mjs');
const { paymentDirectory } = await import('./helpers/settlement-readback.mjs');

test('a saved two-sided handoff refuses unreadable recovery answers across restart and holds the next purchase', async t => {
  const path = paymentDirectory(t);
  let id;
  for (const restart of [false, true]) {
    const w = world(null, path);
    try {
      if (!restart) {
        id = w.approved('held');
        const { buyer, seller, price, network } = w.get(id).terms;
        w.coordinates.save({ operationId: id, kind: 'dem-transfer', network, from: buyer.wallet, target: seller.payee,
          amountOs: price.amountOs, nonceFence: 5, expectedNonce: 6, payload: { content: { timestamp: Date.now() } } });
        w.ops.transition(id, 'approved', 'payment_handoff', handoff(w.get(id), { proofStart: w.checks.proofStart() }));
      }
      const service = w.service(), history = w.ops.history(id);
      const request = { accountId: 'account', operationId: id };
      for (const answer of [undefined, { status: 'unknown' }, { status: 'issued', hash: 'bad' }]) {
        w.protocol.readIssuedPaymentForHandoff = () => answer;
        await assert.rejects(service.protocolRecheck(request), {
          code: 'payment_recovery_uncertain',
          message: "the wallet's payment cannot be recovered: the journal returned an unreadable recovery answer; this step wrote and sent nothing, and the payment may have been sent: do not pay again",
        });
      }
      w.protocol.readIssuedPaymentForHandoff = () => ({ status: 'none' });
      assert.deepEqual((await service.protocolRecheck(request)).verification, { outcome: 'no_transaction_reported' });
      assert.deepEqual(w.ops.history(id), history);
      assert.equal(w.coordinates.get(id).reportedTxHash, null);
      await assert.rejects(service.prepare(w.prepare('next')), { code: 'unresolved_payment' });
      assert.equal(w.stats.continuation, 0);
      assert.equal(w.stats.reads, 0);
    } finally { w.db.close(); w.journal.close(); }
  }
});
