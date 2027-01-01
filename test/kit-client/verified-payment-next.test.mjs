import assert from 'node:assert/strict';
import test from 'node:test';
import { relayedPayment, interruptTransfer, checkTransfer } from './verified-payment-fixture.mjs';

test('36 the next handoff needs the signed block of the recovered payment, exactly once', async t => {
  const { w, p, auth, request, finalResultFrom, released } = await relayedPayment(t, true);
  const proofEvents = () => w.history(p).filter(event => event.type === 'payment_in_signed_block');
  // A host that can recover the transfer but can't read the signed chain.
  const unproven = () => w.serviceWith(w.protocol, { purchaseChecks: { finalResultFrom } });
  const saved = await interruptTransfer(w.db, released(), auth, request.hash);
  for (let attempt = 0; attempt < 2; attempt++) {
    await w.restart();
    const { operation, verification } = await unproven().verifyDeal(auth);
    assert.equal(operation.status, 'settled_verified');
    assert.equal(verification.outcome, 'not-proven');
    assert.equal(checkTransfer(w.db, p.operationId, saved).stage, 'payment-observed');
    assert.deepEqual(proofEvents(), []);
    assert.equal(w.sends(), 0);
  }

  // Neither a visible payment nor its nonce frees the lane. The next purchase
  // is refused before the buyer is asked to approve anything.
  const next = await w.seedCommitted('TEST-waits-for-proof', { createNonce: p.expectedNonce });
  const { wallet: address } = w.operation(next).terms.buyer;
  await assert.rejects(w.service.issueApprovalChallenge({ operationId: next.operationId, token: next.token, address }), { code: 'unresolved_payment' });
  assert.equal(w.operation(next).status, 'awaiting_approval');
  assert.equal(w.coordinates.get(next.operationId), null);
  assert.deepEqual(proofEvents(), []);
  assert.equal(w.sends(), 0);

  // The host with the signed chain proves the payment in the same check. Only then does that purchase go on.
  await w.restart();
  const { verification } = await released().verifyDeal(auth);
  assert.equal(verification.outcome, 'verified');
  assert.equal(verification.txHash, saved.hash);
  const proof = [{ txHash: request.hash, height: saved.blockNumber, hash: w.native.block.hash }];
  assert.deepEqual(proofEvents().map(event => event.data), proof);
  await w.approve(next, p);
  assert.equal(w.operation(next).status, 'payment_handoff');
  assert.equal(w.coordinates.get(next.operationId).reportedTxHash, null);
  assert.equal(w.sends(), 0);
  await w.restart();
  assert.equal((await released().verifyDeal(auth)).verification.outcome, 'verified');
  checkTransfer(w.db, p.operationId, saved);
  assert.deepEqual(proofEvents().map(event => event.data), proof);
  assert.equal(w.sends(), 0);
});
