import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
await import('../../../test/wire/privateProfile.mjs');
const { checkpoint, payee, wallet, world } = await import('./helpers/payment-proof-world.mjs');
const { HANDED_TO_WALLET } = await import('../src/dacs/unpaid-closing.mjs');

const { createPurchaseService: create } = await import('../src/purchases.mjs');
const accountId = 'account', consumedBy = 'd'.repeat(64);

function handoff(w, key, two = true) {
  const operationId = w.approved(key, wallet, two);
  const nonceFence = 5, expectedNonce = 6;
  w.store.transaction(w.db, () => {
    w.coordinates.save({ operationId, kind: 'dem-transfer', network: 'testnet', from: wallet, target: payee, amountOs: '100',
      nonceFence, expectedNonce, payload: { content: { nonce: expectedNonce }, key } });
    const { payloadHash } = w.coordinates.get(operationId);
    w.ops.transition(operationId, 'approved', 'payment_handoff', {
      state: { protocol: { ...w.ops.get(accountId, operationId).state.protocol, paymentRequest: HANDED_TO_WALLET } },
      data: { payloadHash, nonceFence, expectedNonce, ...(two && { proofStart: checkpoint(100) }) },
    });
  });
  return { accountId, operationId };
}

test('the owner cancellation event proves only the resolved payment across repeat, restart and the next purchase', async t => {
  for (const outcome of ['cancelled', 'consumed', 'ordinary']) {
    const dir = mkdtempSync(join(tmpdir(), 'display-cancel-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const first = world(t, dir), two = outcome !== 'ordinary', consumed = outcome === 'consumed';
    const request = handoff(first, 'first', two), id = request.operationId;
    const { payloadHash, nonceFence, expectedNonce } = first.coordinates.get(id);
    const service = first.service(options => {
      if (consumed) options.chain.getAddressNonce = () => expectedNonce;
      return create(options);
    });
    first.protocol.nativePaymentClaimed = () => false;
    first.protocol.cancelNativePayment = () => ({ cancelled: false });
    first.protocol.nativePaymentRefused = () => null;
    const pending = await service.cancel(request);
    assert.equal(pending.cancelled, false);
    assert.equal(first.get(id).status, 'payment_uncertain');
    assert.equal(first.ops.history(id).some(e => e.data?.sourceCancelProof), false);
    if (two) assert.equal(service.status(accountId, id, undefined, 'display').payment.state, 'possible');
    if (consumed) {
      first.protocol.nativePaymentRefused = () => ({ consumer: { hash: consumedBy, sameTerms: false } });
      first.protocol.nativeIntentsSupersededBy = () => [];
      assert.equal((await service.cancel(request)).cancelled, false);
      assert.equal(first.ops.history(id).some(e => e.data?.sourceCancelProof), false);
      first.protocol.nativeIntentsSupersededBy = () => [consumedBy];
    } else first.allowUnissuedCancel();
    assert.equal((await service.cancel(request)).cancelled, true);
    for (const w of [first, world(t, dir)]) {
      const reader = w.service();
      const show = () => reader.status(accountId, id, undefined, 'display');
      const ends = w.event(id, 'cancelled');
      assert.equal(ends.length, 1);
      const data = ends[0].data;
      if (!two) {
        assert.equal(Object.hasOwn(data, 'sourceCancelProof'), false);
        continue;
      }
      assert.deepEqual(data.sourceCancelProof, {
        kind: consumed ? 'operator-source-refused-consumed' : 'operator-source-cancelled', payloadHash, nonceFence, expectedNonce,
        chainNonce: consumed ? expectedNonce : nonceFence, ...(consumed && { consumedBy }),
      });
      for (let i = 0; i < 2; i++) {
        const d = show();
        assert.equal(d.payment.state, 'unpaid');
        assert.equal(d.payment.txHash, 'none yet');
        assert.equal(d.reason, 'the buyer cancelled');
        assert.equal(d.delivery, 'not due');
      }
      assert.equal(w.event(id, 'cancelled').length, 1);
      const change = w.db.prepare("UPDATE operation_events SET data=? WHERE operation_id=? AND type='cancelled'");
      change.run(JSON.stringify({ ...data, sourceCancelProof: { ...data.sourceCancelProof, payloadHash: '0'.repeat(64) } }), id);
      assert.equal(show().payment.state, 'unknown');
      change.run(JSON.stringify(data), id);
    }
    const next = handoff(first, 'next');
    assert.equal(service.status(accountId, next.operationId, undefined, 'display').payment.state, 'possible');
    assert.equal(first.event(next.operationId, 'cancelled').length, 0);
  }
});
