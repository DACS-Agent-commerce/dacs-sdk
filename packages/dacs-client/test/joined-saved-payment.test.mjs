import assert from 'node:assert/strict';
import test from 'node:test';
import { settlement } from './helpers/settlement-readback.mjs';

for (const kind of ['other', 'later', 'unverified signer']) {
  test('a different confirmed payment stays open until the approved hash lands — ' + kind, async t => {
    const f = settlement(t), { w, id, own, verify } = f;
    const alternate = kind === 'later' ? f.later() : f.other();
    if (kind === 'unverified signer') alternate.signature = own.signature;
    const result = await verify(alternate.hash);
    assert.equal(result.operation.status, 'payment_uncertain');
    assert.equal(result.verification.outcome, 'mismatch_unproven');
    const saved = w.get(id).state.alternatePayment;
    assert.equal(saved.txHash, alternate.hash);
    assert.equal(saved.signerDiffers, kind === 'other');
    assert.equal(saved.eligible, true);
    assert.equal(w.coordinates.get(id).reportedTxHash, null);
    assert.equal(w.coordinates.get(id).verifiedAt, null);
    assert.throws(() => w.proofs.assertNoUnresolved(own.content.from), { code: 'unresolved_payment' });
    assert.equal((await verify()).verification.outcome, 'hash_required');
    assert.equal(w.stats.continuation, 0);
    const settled = await verify(own.hash);
    assert.equal(settled.operation.status, 'settled_verified');
    assert.equal(w.coordinates.get(id).reportedTxHash, own.hash);
    assert.deepEqual(settled.operation.state.alternatePayment, saved);
    assert.equal(w.event(id, 'payment_handoff').length, 1);
    assert.equal(w.event(id, 'settled_verified').length, 1);
    assert.equal(w.stats.nonce, 0);
  });
}

test('missing journal evidence cannot confirm a matching transfer or invent an alternate payment', async t => {
  const { w, id, own, verify } = settlement(t);
  const read = w.protocol.readIssuedPaymentForHandoff;
  w.protocol.readIssuedPaymentForHandoff = () => { throw new Error('unreadable'); };
  const result = await verify(own.hash);
  assert.equal(result.verification.outcome, 'transaction_unconfirmed');
  assert.equal(result.operation.status, 'broadcast_reported');
  assert.equal(result.operation.state.alternatePayment, undefined);
  assert.equal(w.coordinates.get(id).reportedTxHash, own.hash);
  w.protocol.readIssuedPaymentForHandoff = read;
  assert.equal((await verify()).operation.status, 'settled_verified');
});

test('ordinary TP-1 uses the existing node reads, observation and settlement without a new journal call', async t => {
  const { w, id, own, verify, reads } = settlement(t, { two: false });
  const start = w.ops.history(id).length;
  const answer = await verify(own.hash);
  assert.deepEqual(reads, [['observe', own.hash], ['body', own.hash]]);
  assert.equal(answer.verification.outcome, 'verified');
  assert.equal(answer.operation.status, 'settled_verified');
  assert.equal(w.coordinates.get(id).observation.txHash, own.hash);
  assert.deepEqual(w.ops.history(id).slice(start).map(e => e.type), ['broadcast_reported', 'settled_verified']);
  assert.equal(w.stats.continuation, 1);
  assert.equal(w.stats.reads, 0);
});

test('wallet error and recovery lookups call readIssuedPaymentForHandoff without a hash', async t => {
  const { w, id, service } = settlement(t, { proof: true });
  const calls = [];
  w.protocol.nativePaymentRefused = () => false;
  w.protocol.readIssuedPaymentForHandoff = (...args) => {
    calls.push(args);
    return { status: 'none' };
  };
  const token = w.ops.handoffTokenFor(id);
  const errorResult = await service.reportWalletResult({ operationId: id, token, walletError: 'declined' });
  assert.equal(errorResult.verification.outcome, 'no_transaction_reported');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].length, 1, 'noPaymentIssued must not pass a hash');
  assert.equal(calls[0][0].id, id);

  const recheckResult = await service.protocolRecheck({ operationId: id, token });
  assert.equal(recheckResult.verification.outcome, 'no_transaction_reported');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].slice(1), [{ recoverWithheld: true }], 'recoverFromRecords must not pass a hash');
  assert.equal(calls[1][0].id, id);
});
