import test from 'node:test';
import DatabaseSync from 'better-sqlite3';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { sha256Hex } from '@kynesyslabs/dacs';
import { JOB } from './helpers/protocol-fixture.mjs';
import { hasEveryPaymentRecord } from '../src/dacs/payment-phase.mjs';
import { NEXT, readySeller } from './helpers/delivery-ready-seller.mjs';

const path = '/dacs/v1/payments';
const once = ['Deliverable', 'SettlementEvidence'];

function completed(answer, id, status = 'delivered') {
  assert.equal(answer.status, 'payment-evidenced', answer.reason);
  assert.equal(answer.delivery.status, status, answer.delivery.reason);
  assert.equal(answer.delivery.fulfilmentId, id);
}

async function nextPurchase(fx, firstId) {
  const next = await fx.purchase(NEXT);
  const answer = await fx.agent.submitPayment(next);
  const id = answer.delivery?.fulfilmentId;
  assert.ok(id && id !== firstId);
  completed(answer, id);
  await fx.restart();
  completed(await fx.agent.submitPayment(next), id);
  fx.checkCreates(...once, ...once);
  assert.equal(fx.agent.completedPaymentHold(NEXT), null);
}

for (const journal of [false, true]) {
  test(`buyer repeats an intact delivery-ready payment with journal=${journal}`, async t => {
    const fx = await readySeller(t, { journal });
    const { payment, id } = await fx.interrupt();
    completed(await fx.agent.submitPayment(payment), id);
    await fx.restart();
    completed(await fx.agent.submitPayment(payment), id);
    assert.equal(fx.agent.completedPaymentHold(JOB), null);
    assert.equal(hasEveryPaymentRecord(fx.state.loadSession(JOB)), true);
    fx.checkCreates(...once);
    await nextPurchase(fx, id);
  });
}

test('recoverTransport without ownRun resumes the same unjournaled delivery after restart', async t => {
  const fx = await readySeller(t);
  const { payment, saved, id } = await fx.interrupt();
  const rawBody = Buffer.from(JSON.stringify(payment));
  const request = { method: 'POST', path, buyer: payment.payerPayingKey, jobId: JOB, seller: saved.transportIdentity.seller,
    agreementHash: saved.agreementHash, listingPin: saved.nativeEvidenceWork.listingPin, bodyHash: sha256Hex(rawBody) };
  await fx.restart();
  const recover = () => fx.agent.reconcileTransport({ request, body: payment, rawBody });
  for (let i = 0; i < 2; i++) {
    const outcome = await recover();
    assert.equal(outcome.disposition, 'present', outcome.reason);
    completed(outcome.value, id);
  }
  fx.checkCreates(...once);
  await nextPurchase(fx, id);
});

test('two buyer retries after restart share one delivery without a Deliverable journal', async t => {
  const fx = await readySeller(t);
  const { payment, id } = await fx.interrupt();
  await fx.restart();
  const results = await Promise.allSettled([fx.agent.submitPayment(payment), fx.agent.submitPayment(payment)]);
  assert.ok(results.some(result => result.status === 'fulfilled'));
  for (const result of results) {
    if (result.status === 'fulfilled') completed(result.value, id);
    else assert.equal(result.reason.code, 'seller_state_busy');
  }
  completed(await fx.agent.submitPayment(payment), id);
  fx.checkCreates(...once);
});

test('a contested transfer stays blocked beside an ordinary purchase until its original claim is restored', async t => {
  const fx = await readySeller(t);
  const { saved, id, payment } = await fx.interrupt();
  const settlement = saved.nativeEvidenceWork.intake.settlementId;
  const claim = fx.state.keptSettlementClaim(settlement);
  const db = new DatabaseSync(join(fx.dir, 'seller-state.sqlite'));
  t.after(() => db.close());
  const original = db.prepare('SELECT value FROM seller_settlements WHERE id = ?').get(settlement);
  await fx.state.withJob(JOB, () => {
    assert.equal(fx.state.bindSettlement(settlement, JOB, { ...claim, phaseIndex: claim.phaseIndex + 1 }), false);
  });
  const blocked = async (...expected) => {
    assert.equal(fx.agent.durableSessionOf(JOB).settlementCredit, 'indeterminate');
    await assert.rejects(fx.agent.submitPayment(payment), { code: 'settlement_collision' });
    fx.checkCreates(...expected);
    assert.deepEqual(fx.state.loadSession(JOB), saved);
  };
  await blocked(...once);
  const next = await fx.ordinaryPurchase();
  assert.notEqual(next.txHash, payment.txHash);
  const both = [...once, 'SettlementEvidence', 'Deliverable'];
  await blocked(...both);
  db.prepare('UPDATE seller_settlements SET value = ? WHERE id = ?').run(original.value, settlement);
  completed(await fx.agent.resume({ jobId: JOB }), id);
  completed(await fx.agent.submitPayment(payment), id);
  fx.checkCreates(...both);
  assert.equal(fx.agent.completedPaymentHold(JOB), null);
});

test('resume holds a damaged ready delivery until the intact checkpoint returns', async t => {
  const fx = await readySeller(t, { evidence: false });
  const { payment, saved, paymentPhaseIndex, id } = await fx.interrupt();
  for (const damage of [
    row => { delete row.deliveryAdapter; },
    row => { row.phaseResults[paymentPhaseIndex].result.anchorReceipt = {}; },
    row => { row.nativeEvidenceWork.publicSignedProjectionJson = '{}'; },
  ]) {
    const partial = structuredClone(saved);
    damage(partial);
    await fx.save(partial);
    const held = await fx.agent.resume({ jobId: JOB });
    assert.equal(held.status, 'held');
    assert.equal(fx.state.loadSession(JOB).nativeEvidenceWork.nativeReceipt, undefined);
    fx.checkCreates(...once);
  }
  await fx.save(saved);
  await fx.restart();
  completed(await fx.agent.resume({ jobId: JOB }), id, 'delivery-ready');
  completed(await fx.agent.submitPayment(payment), id, 'delivery-ready');
  fx.checkCreates(...once);
});

test('an older delivery-ready answer cannot be revalidated without currently required evidence', async t => {
  const fx = await readySeller(t, { journal: true, evidence: false });
  const payment = await fx.purchase();
  const answer = await fx.agent.submitPayment(payment);
  const id = answer.delivery.fulfilmentId;
  completed(answer, id, 'delivery-ready');
  const outcome = { status: 200, text: JSON.stringify(answer) };
  const revalidate = () => fx.agent.revalidateCompletedAnswer({ jobId: JOB, path, outcome });
  await revalidate();
  const original = fx.state.loadSession(JOB);
  const older = structuredClone(original);
  delete older.nativeEvidenceWork.deliveryEvidenceRequired;
  assert.equal(older.deliveryEvidenceWork, undefined);
  for (const versioned of [true, false]) {
    if (!versioned) delete older.nativeEvidenceWork.deliveryEvidenceRecord;
    await fx.restart({ deliveryEvidenceEnabled: true });
    // Startup independently refuses missing flow flags. Exercise the live reader first.
    await fx.save(older);
    // A changed snapshot refuses independently until a fenced read authenticates it.
    await assert.rejects(revalidate(), { code: 'seller_source_unavailable', cause: 'unavailable' });
    await fx.agent.readCommitment({ jobId: JOB });
    const checked = fx.state.loadSession(JOB);
    assert.equal(checked.nativeEvidenceWork.deliveryEvidenceRequired, undefined);
    assert.equal(checked.deliveryEvidenceWork, undefined);
    await assert.rejects(revalidate(), { code: 'seller_source_unavailable', cause: 'absent' });
    await assert.rejects(revalidate(), { code: 'seller_source_unavailable', cause: 'absent' });
    assert.equal(hasEveryPaymentRecord(older, true), false);
    assert.match(fx.agent.completedPaymentHold(JOB), /deliveryEvidenceWork/);
    assert.deepEqual(fx.state.loadSession(JOB), checked);
    await assert.rejects(fx.restart(), { code: 'previous_purchase_open' });
    fx.checkCreates(...once);
    await fx.save(original);
  }
  await fx.restart();
  await revalidate();
  completed(await fx.agent.submitPayment(payment), id, 'delivery-ready');
  fx.checkCreates(...once);
  await fx.restart({ deliveryEvidenceEnabled: true });
  const next = await fx.purchase(NEXT);
  const result = await fx.agent.submitPayment(next);
  completed(result, result.delivery.fulfilmentId);
  assert.equal(hasEveryPaymentRecord(fx.state.loadSession(NEXT), true), true);
  fx.checkCreates(...once, ...once);
});
