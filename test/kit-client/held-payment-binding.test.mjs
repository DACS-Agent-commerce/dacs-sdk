import assert from 'node:assert/strict';
import test from 'node:test';
import { relayedPayment, interruptTransfer, checkTransfer } from './verified-payment-fixture.mjs';

const { nativeWalletLaneKey } = await import('../../packages/dacs-client/src/wallet/devnet-native-transport.mjs');

test('36 a different readback connection preserves the held dispatch until settlement resumes', async t => {
  const { w, p, auth, request, released } = await relayedPayment(t, true);
  const lane = nativeWalletLaneKey(w.native.source.pins, request.address);
  const intent = 'devnet/native-transfer/' + request.hash;
  const dispatch = await w.durable.get(lane);
  assert.deepEqual(await w.durable.get(intent), dispatch);
  assert.notEqual(dispatch.networkBinding.connectionId, (await w.native.source.observeBinding()).connectionId);

  // The node includes the transfer. Without a result rule the buyer cannot
  // settle it or advance the wallet lane, even after observing the intent.
  const held = await w.service.reportWalletResult({ ...auth, txHash: request.hash });
  assert.equal(held.verification.reason, 'payment_result_unproven');
  assert.equal(w.coordinates.get(p.operationId).verifiedAt, null);
  assert.equal(w.operation(p).state.protocol.transfer, undefined);
  assert.deepEqual(await w.durable.get(lane), dispatch);
  const observed = await w.durable.get(intent);
  assert.equal(observed.stage, 'observed');
  assert.equal(observed.receipt.hash, request.hash);
  assert.deepEqual(observed.networkBinding, dispatch.networkBinding);
  assert.deepEqual(observed.signedTransaction, dispatch.signedTransaction);
  assert.equal(w.sends(), 0);

  await w.restart();
  assert.deepEqual(await w.durable.get(intent), observed);
  assert.deepEqual(await w.durable.get(lane), dispatch);
  const saved = await interruptTransfer(w.db, released(), auth, request.hash);
  for (let i = 0; i < 2; i++) {
    await w.restart();
    const { verification } = await released().verifyDeal(auth);
    assert.equal(verification.outcome, 'verified');
    assert.equal(verification.nativeNonceResolved, true);
    assert.equal(checkTransfer(w.db, p.operationId, saved).stage, 'payment-observed');
    assert.equal(w.sends(), 0);
  }
  w.service = released();
  const next = await w.issue('TEST-next', { createNonce: p.expectedNonce }, p);
  assert.equal(w.history(p).filter(event => event.type === 'payment_in_signed_block').length, 1);
  assert.notEqual(next.operationId, p.operationId);
  assert.equal(w.operation(next).status, 'payment_handoff');
  assert.equal(w.coordinates.get(next.operationId).reportedTxHash, null);
  assert.equal(w.sends(), 0);
});
