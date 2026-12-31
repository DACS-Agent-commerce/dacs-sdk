import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { inTransaction } from './helpers/sqlite-engine-floor.mjs';

// The private purchase clock and proof fixture is absent on phase0-completion.
const skip = !existsSync(new URL('./helpers/payment-time-world.mjs', import.meta.url)) && 'requires the private purchase service';
const { connect, world, START } = skip ? {} : await import('./helpers/payment-time-world.mjs');

// Configure both services before creating a purchase, so startup never sees an older open order.
async function setup(t, status, options, paired = false) {
  const { loadAdmissionDouble } = await import('./helpers/purchase-admission-hook.mjs');
  const { setPurchaseAdmission } = await loadAdmissionDouble();
  const w = connect(':memory:', START, paired);
  t.after(() => { w.db.close(); setPurchaseAdmission('held'); });
  const service = w.serviceFor(options(w));
  w.db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)')
    .run(w.accountId, 'TEST', w.accountId, new Date(START).toISOString());
  w.request = w.open(status, START + 3_600_000);
  return { w, service };
}

test('P1.5 unissued cancellation needs proof of nonpayment inside the closing transaction', { skip }, async t => {
  const checks = [];
  const { w, service } = await setup(t, 'approved', fixture => ({ purchaseChecks: {
    ...fixture.purchaseChecks,
    provenUnpaid(row) {
      checks.push({ id: row.id, transaction: inTransaction(fixture.db) });
      return false;
    },
  } }), true);
  assert.equal(w.row().terms.protocol.partyCheck, 'two-sided');
  const { operationId } = w.request;
  assert.equal(w.count(), 0);
  await assert.rejects(service.cancel({ accountId: w.accountId, operationId }), { code: 'unresolved_payment' });
  assert.deepEqual(checks, [{ id: operationId, transaction: true }]);
  assert.equal(w.row().status, 'approved');
});

test('P2.1 an unmeasured inclusion margin must leave the approval challenge unused', { skip }, async t => {
  const { w, service } = await setup(t, 'awaiting_approval', () => ({ paymentInclusionMarginMs: 0 }), true);
  assert.equal(w.row().terms.protocol.partyCheck, 'two-sided');
  const { challengeId } = await w.service.issueApprovalChallenge({ ...w.request, address: w.wallet });
  await assert.rejects(service.approve({ ...w.request, challengeId, signature: 'TEST-signature' }),
    { code: 'payment_margin_unmeasured' });
  assert.equal(w.consumed, 0);
  assert.equal(w.db.prepare('SELECT consumed_at FROM challenges WHERE id = ?').get(challengeId).consumed_at, null);
  assert.equal(w.row().status, 'awaiting_approval');
  assert.equal(w.count(), 0);
});

test('P2.2 an ordinary handoff omits payLeftMs and a two-sided handoff returns the time left at the coordinate write', { skip }, async t => {
  t.mock.method(performance, 'now', () => 0);
  const w = world(t, 'approved', START + 600_000);
  assert.notEqual(w.row().terms.protocol.partyCheck, 'two-sided');
  w.beforeSave = () => { w.time += 60_000; };
  const handoff = await w.offer();
  assert.ok(handoff.payload);
  assert.equal(w.count(), 1);
  assert.equal(w.time, START + 60_000);
  assert.equal(Object.hasOwn(handoff, 'payLeftMs'), false);

  const paired = world(t, 'approved', START + 600_000, true);
  assert.equal(paired.row().terms.protocol.partyCheck, 'two-sided');
  paired.beforeSave = () => { paired.time += 60_000; };
  const pairedHandoff = await paired.offer();
  assert.ok(pairedHandoff.payload);
  assert.equal(paired.count(), 1);
  assert.equal(paired.time, START + 60_000);
  assert.equal(pairedHandoff.payLeftMs, 360_000);
});
