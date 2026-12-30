import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex } from '@kynesyslabs/dacs';
import { settlement } from './helpers/settlement-readback.mjs';
import { withTransaction } from '../src/dacs/transfer-record.mjs';
import { purchaseNext } from '../src/purchases.mjs';

test('a two-sided alternate retains its warning through a hashless read and a refused correction', async t => {
  const { w, id, service, verify, own, other } = settlement(t);
  const alt = other();
  await verify(alt.hash);
  const status = service.status('account', id);
  assert.equal(status.operation.status, 'payment_uncertain');
  assert.match(status.next, new RegExp(alt.hash));
  assert.equal(purchaseNext(status.operation), status.next);
  const again = await verify();
  assert.equal(again.verification.outcome, 'hash_required');
  assert.equal(again.verification.message, status.next);
  assert.equal(again.verification.alternatePayment.txHash, alt.hash);
  const detached = w.coordinates.get(id);
  assert.equal(detached.reportedTxHash, null);
  await assert.rejects(verify(sha256Hex('TEST-never-signed')), { code: 'hash_conflict' });
  assert.deepEqual(w.coordinates.get(id), detached);
  assert.equal(w.stats.continuation, 0);
  const settled = await verify(own.hash);
  assert.equal(settled.operation.status, 'settled_verified');
  assert.equal(settled.verification.approvedTxHash, own.hash);
  assert.equal(settled.verification.bothPaymentsLanded, true);
  assert.equal(settled.verification.alternatePayment.txHash, alt.hash);
  for (const hash of [own.hash, alt.hash]) assert.match(settled.verification.message, new RegExp(hash));
  assert.equal(w.event(id, 'settled_verified').length, 1);
});

test('same-key journal and chain agree on a later timestamp than the approved handoff', async t => {
  const { w, id, verify, later } = settlement(t);
  const alt = later();
  w.protocol.readIssuedPaymentForHandoff = () => ({ status: 'issued', hash: alt.hash, signedTransaction: alt });
  const { operation, verification } = await verify(alt.hash);
  assert.deepEqual([operation.status, verification.outcome], ['broadcast_reported', 'transaction_unconfirmed']);
  assert.equal(verification.alternatePayment.txHash, alt.hash);
  assert.equal(verification.alternatePayment.signerDiffers, false);
  assert.equal(verification.message, purchaseNext(operation));
  assert.equal(w.coordinates.get(id).reportedTxHash, alt.hash);
  assert.equal(w.coordinates.get(id).verifiedAt, null);
  assert.equal(w.event(id, 'alternate_payment_observed').length, 1);
  assert.equal(w.stats.continuation, 0);
});

for (const two of [true, false]) {
  test(`contradictory observed payer stays unverified (${two ? 'two-sided' : 'ordinary'})`, async t => {
    const { w, id, verify, other } = settlement(t, { two });
    const alt = other();
    w.service(({ chain }) => {
      const read = chain.observeTransfer;
      chain.observeTransfer = hash => withTransaction({ ...read(hash), payer: alt.content.from }, alt);
    });
    for (const hash of [alt.hash, undefined]) {
      if (!hash && two) assert.equal(w.coordinates.reportHash(id, alt.hash), true);
      const { operation, verification } = await verify(hash);
      assert.equal(verification.outcome, two ? 'mismatch_unproven' : 'invalid_observation');
      assert.equal(operation.status, two ? 'payment_uncertain' : 'broadcast_reported');
      assert.equal(operation.state.alternatePayment, undefined);
      assert.equal(w.coordinates.get(id).reportedTxHash, two ? null : alt.hash);
      assert.equal(w.coordinates.get(id).verifiedAt, null);
      assert.equal(w.event(id, 'payment_uncertain').length, two ? 1 : 0);
      assert.equal(w.stats.continuation, 0);
    }
  });
}
