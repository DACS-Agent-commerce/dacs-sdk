import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { world } from './helpers/restart-world.mjs';
import { openDurableWalletJournal } from '../src/wallet/durable-journal.mjs';

function approved(t, paymentInclusionMarginMs) {
  const directory = mkdtempSync(join(tmpdir(), 'TEST-payment-window-'));
  const journal = openDurableWalletJournal({ path: join(directory, 'wallet.sqlite'), mode: 'create' });
  const clock = { paymentInclusionMarginMs, paymentDeadlineMs: 3600_000, journal };
  const w = world(join(directory, 'buyer.sqlite'), clock);
  t.after(() => { w.close(); journal.close(); rmSync(directory, { recursive: true, force: true }); });
  const request = w.seed('payment', null);
  return { w, request, clock };
}

for (const margin of [undefined, 180_000]) test('public payment can be handed out once after 15 minutes with margin ' + margin, async t => {
  const { w, request, clock } = approved(t, margin);
  clock.elapsed = 960_000;
  assert.equal(w.status(request).operation.status, 'approved');
  const first = await w.service.prepareHandoff(request);
  assert.ok(first.payload);
  assert.ok(first.payLeftMs > 0 && first.payLeftMs <= 3600_000 - clock.elapsed);
  assert.equal((await w.service.prepareHandoff(request)).payload, null);
  assert.equal(w.ops.history(request.operationId).filter(e => e.type === 'payment_handoff').length, 1);
});

test('an explicitly invalid margin cannot authorize a public handoff', async t => {
  const { w, request } = approved(t, 0);
  await assert.rejects(w.service.prepareHandoff(request), { code: 'payment_margin_unmeasured' });
  assert.equal(w.coordinates.get(request.operationId), null);
});

test('a public handoff still respects the agreement deadline', async t => {
  const { w, request, clock } = approved(t, undefined);
  clock.elapsed = 3400_000;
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

test('an account-only recheck returns retained settlement evidence without continuing the seller request', async t => {
  const { w, request } = approved(t);
  const { accountId, operationId } = request, txHash = 'f'.repeat(64);
  assert.ok((await w.service.prepareHandoff(request)).payload);
  w.coordinates.reportHash(operationId, txHash);
  w.ops.transition(operationId, 'payment_handoff', 'broadcast_reported', { data: { txHash } });
  w.coordinates.recordObservation(operationId, { txHash, blockNumber: 8, nativeNonceResolved: true }, true);
  w.ops.transition(operationId, 'broadcast_reported', 'settled_verified', { data: { txHash, blockNumber: 8 } });
  w.protocol.recheck = () => assert.fail('an account-only recheck cannot report payment');
  const result = await w.service.protocolRecheck({ accountId, operationId });
  assert.equal(result.verification.outcome, 'verified');
  assert.equal(result.verification.txHash, txHash);
  assert.equal(w.counted.sends, 0);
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
