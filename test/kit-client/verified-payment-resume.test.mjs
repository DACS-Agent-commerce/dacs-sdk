import assert from 'node:assert/strict';
import test from 'node:test';
import { relayedPayment, interruptTransfer, checkTransfer } from './verified-payment-fixture.mjs';

for (const twoSided of [false, true]) {
  test(`36 ${twoSided ? 'two-sided' : 'ordinary'} buyer resumes a verified relay payment without a second send`, async t => {
    const { w, p, auth, request, finalResultFrom, released } = await relayedPayment(t, twoSided);
    const { operationId } = p;
    const saved = await interruptTransfer(w.db, released(), auth, request.hash);
    assert.ok(saved.blockNumber < finalResultFrom);
    assert.equal(w.sends(), 0);

    for (let restart = 0; restart < 2; restart++) {
      await w.restart();
      assert.equal(w.operation(p).terms.protocol.partyCheck === 'two-sided', twoSided);
      if (twoSided && restart === 0) {
        const before = w.rows();
        const { verification } = await w.service.verifyDeal(auth);
        assert.equal(verification.reason, 'payment_result_unproven');
        assert.ok(w.rows() === before, 'the buyer changed a saved row without a release rule');
      }
      // Only the settled branch's normal verification, with no supplied hash.
      const service = twoSided ? released() : w.service;
      const { operation, verification } = await service.verifyDeal(auth);
      assert.equal(verification.outcome, 'verified');
      assert.equal(verification.txHash, request.hash);
      assert.equal(verification.nativeNonceResolved, true);
      assert.equal(checkTransfer(w.db, operationId, saved).stage, 'payment-observed');
      assert.equal(operation.id, operationId);
      for (const type of ['payment_handoff', 'protocol_native_wallet_guard_issued', 'broadcast_reported', 'settled_verified']) {
        assert.equal(w.history(p).filter(event => event.type === type).length, 1, type);
      }
      assert.equal(w.sends(), 0);
    }
    if (twoSided) w.service = released();
    const next = await w.issue('TEST-next', { createNonce: p.expectedNonce }, p);
    if (twoSided) assert.equal(w.history(p).filter(event => event.type === 'payment_in_signed_block').length, 1);
    assert.notEqual(next.operationId, operationId);
    assert.equal(w.operation(next).status, 'payment_handoff');
    assert.equal(w.operation(next).state.protocol.transfer, undefined);
    assert.equal(w.coordinates.get(next.operationId).reportedTxHash, null);
    checkTransfer(w.db, operationId, saved);
    assert.equal(w.sends(), 0);
  });
}
