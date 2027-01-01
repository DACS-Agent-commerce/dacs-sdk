await import('../../../test/wire/privateProfile.mjs');
import test from 'node:test';
import assert from 'node:assert/strict';
const { approvedPayment } = await import('./helpers/restart-world.mjs');

function approved(t, paymentInclusionMarginMs, paymentDeadlineMs) {
  return approvedPayment(t, { twoSided: true, paymentDeadlineMs,
    paymentInclusionMarginMs: arguments.length < 2 ? 180_000 : paymentInclusionMarginMs });
}

for (const margin of [120_000, 180_000]) test('two-sided payment can be handed out once before the signing window ends with margin ' + margin, async t => {
  const { w, request, clock } = approved(t, margin);
  clock.elapsed = 300_000;
  assert.equal(w.status(request).operation.status, 'approved');
  const first = await w.service.prepareHandoff(request);
  assert.ok(first.payload);
  assert.ok(first.payLeftMs > 0 && first.payLeftMs <= 900_000 - clock.elapsed);
  assert.equal((await w.service.prepareHandoff(request)).payload, null);
  assert.equal(w.ops.history(request.operationId).filter(e => e.type === 'payment_handoff').length, 1);
});

test('a two-sided approval is expired after fifteen minutes even with a later Agreement deadline', async t => {
  const { w, request, clock } = approved(t);
  clock.elapsed = 960_000;
  assert.equal(w.status(request).operation.status, 'expired');
  await assert.rejects(w.service.prepareHandoff(request), { code: 'invalid_state', message: 'purchase is expired' });
  assert.equal(w.coordinates.get(request.operationId), null);
});

for (const margin of [undefined, 0]) test('an unmeasured margin cannot authorize a two-sided handoff: ' + margin, async t => {
  const { w, request } = approved(t, margin);
  await assert.rejects(w.service.prepareHandoff(request), { code: 'payment_margin_unmeasured' });
  assert.equal(w.coordinates.get(request.operationId), null);
});

test('a public handoff still respects the agreement deadline', async t => {
  const { w, request, clock } = approved(t, 180_000, 600_000);
  clock.elapsed = 400_000;
  const answer = await w.service.prepareHandoff(request);
  assert.equal(answer.payload, null);
  assert.equal(answer.refused, 'payment_time_too_short');
  assert.equal(w.coordinates.get(request.operationId), null);
});

test('a public handoff rechecks the remaining window in the transaction saving the coordinates', async t => {
  const { w, request, clock } = approved(t);
  clock.beforePayment = () => { clock.elapsed = 3_600_001; };
  const result = await w.service.prepareHandoff(request);
  assert.equal(result.payload, null);
  assert.equal(result.refused, 'pay_time_over');
  assert.equal(result.operation.status, 'expired');
  assert.equal(w.coordinates.get(request.operationId), null);
});

test('a missing nonpayment mark keeps a purchase with no coordinates open on cancel', async t => {
  const { w, request } = approved(t);
  w.db.prepare("UPDATE operations SET state = json_remove(state, '$.protocol.paymentRequest') WHERE id = ?").run(request.operationId);
  const { accountId, operationId } = request;
  await assert.rejects(w.service.cancel({ accountId, operationId }), { code: 'unresolved_payment' });
  assert.equal(w.ops.get(accountId, operationId).status, 'approved');
});

test('the margin is checked before consuming an approval challenge', async t => {
  const { w, request } = approved(t, 0);
  w.db.prepare("UPDATE operations SET status = 'awaiting_approval' WHERE id = ?").run(request.operationId);
  w.db.prepare('DELETE FROM approvals WHERE operation_id = ?').run(request.operationId);
  await assert.rejects(w.service.approve({ ...request, challengeId: 'unused', signature: 'unused' }), { code: 'payment_margin_unmeasured' });
  assert.equal(w.status(request).operation.status, 'awaiting_approval');
});

test('recovery requires the signed handout time or a block at or after the handout second', async () => {
  const { privateModule } = await import('../../dacs-seller/test/helpers/private-module.mjs');
  const { handoutTiming } = await privateModule(new URL('../src/purchases.mjs', import.meta.url), ['handoutTiming']);
  const handout = { at: 12_789, signedAt: 12_750 };
  const time = (timestamp, includedAt) => handoutTiming(handout, { timestamp }, { status: 'included', includedAt });
  assert.equal(time('12750', undefined), 'matched');
  assert.equal(time(12_749, undefined), 'unknown');
  assert.equal(time(12_749, 11_999), 'early');
  assert.equal(time(12_749, 12_000), 'matched');
});

test('an account-only recheck of a settled two-sided order without block proof calls it unproven and asks the seller nothing', async t => {
  const { w, request } = approved(t);
  const { accountId, operationId } = request, txHash = 'f'.repeat(64);
  assert.ok((await w.service.prepareHandoff(request)).payload);
  w.coordinates.reportHash(operationId, txHash);
  w.ops.transition(operationId, 'payment_handoff', 'broadcast_reported', { data: { txHash } });
  w.coordinates.recordObservation(operationId, { txHash, blockNumber: 8, nativeNonceResolved: true }, true);
  w.ops.transition(operationId, 'broadcast_reported', 'settled_verified', { data: { txHash, blockNumber: 8 } });
  w.protocol.recheck = () => assert.fail('an account-only recheck cannot report payment');
  const result = await w.service.protocolRecheck({ accountId, operationId });
  // This world gives no proof of the payment's block, so the saved settlement stands but is not called proven.
  assert.deepEqual(result.verification, { outcome: 'transaction_unconfirmed', reason: 'payment_result_unproven' });
  assert.equal(result.operation.status, 'settled_verified');
  assert.equal(w.counted.sends, 0);
});
