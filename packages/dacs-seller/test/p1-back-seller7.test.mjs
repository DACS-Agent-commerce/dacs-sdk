import assert from 'node:assert/strict';
import test from 'node:test';
import { sha256Hex } from '@kynesyslabs/dacs';
import { missingDeliveryRecords } from '../src/dacs/payment-phase.mjs';
import { deliveryEvidenceAddress } from '../src/dacs/purchase-protocol.mjs';
import { JOB } from './helpers/protocol-fixture.mjs';
import { NEXT, readySeller } from './helpers/delivery-ready-seller.mjs';

const address = deliveryEvidenceAddress(JOB);
const creates = ['Deliverable', 'SettlementEvidence'];

async function lostAnswer(t) {
  const fx = await readySeller(t);
  const payment = await fx.purchase();
  fx.local.controls.failAfterWrite = address;
  const answer = await fx.agent.submitPayment(payment);
  assert.equal(answer.delivery.evidencePublication, 'held-readback-only');
  assert.equal(answer.delivery.reason, 'TEST lost anchor answer');
  const saved = fx.state.loadSession(JOB);
  assert.equal(saved.stage, 'delivery-ready');
  assert.equal(saved.nativeEvidenceWork.deliveredWithoutJournal, true);
  assert.ok(saved.nativeEvidenceWork.nativeReceipt && saved.nativeEvidenceWork.publicSignedProjectionJson);
  assert.equal(saved.deliveryEvidenceWork.receipt, undefined);
  assert.deepEqual(missingDeliveryRecords(saved, true), ['deliveryEvidenceWork']);
  assert.match(fx.agent.completedPaymentHold(JOB), /deliveryEvidenceWork/);
  fx.checkCreates(...creates);
  return { fx, payment, saved };
}

function delivered(fx, saved, answer) {
  assert.equal(answer.status, 'payment-evidenced', answer.reason);
  assert.equal(answer.delivery.status, 'delivered', answer.delivery.reason);
  assert.equal(answer.delivery.fulfilmentId, saved.deliveryReady.fulfilmentId);
  assert.deepEqual(answer.anchorReceipt, saved.nativeEvidenceWork.nativeReceipt);
  const current = fx.state.loadSession(JOB);
  assert.deepEqual(current.deliveryReady, saved.deliveryReady);
  assert.equal(current.deliveryEvidenceWork.receipt.contentHash, saved.deliveryReady.evidenceHash);
  assert.equal(fx.agent.completedPaymentHold(JOB), null);
  assert.equal(fx.local.writes.filter(value => value === address).length, 1);
  fx.checkCreates(...creates);
}

test('buyer retries after the unjournaled delivery evidence write loses its answer', async t => {
  const { fx, payment, saved } = await lostAnswer(t);
  delivered(fx, saved, await fx.agent.submitPayment(payment));
  await fx.restart();
  delivered(fx, saved, await fx.agent.submitPayment(payment));
  const next = await fx.purchase(NEXT);
  const answer = await fx.agent.submitPayment(next);
  assert.equal(answer.delivery.status, 'delivered');
  assert.notEqual(answer.delivery.fulfilmentId, saved.deliveryReady.fulfilmentId);
  assert.equal(fx.agent.completedPaymentHold(NEXT), null);
  fx.checkCreates(...creates, ...creates);
});

test('resume after restart between the payment receipt and the first delivery evidence attempt', async t => {
  const fx = await readySeller(t);
  const payment = await fx.purchase();
  const write = t.mock.method(fx.local, 'write', async () => { throw new Error('before write'); });
  const held = await fx.agent.submitPayment(payment);
  assert.equal(held.delivery.reason, 'before write');
  write.mock.restore();
  assert.equal(fx.local.rows.has(address), false);
  // Restore the preceding checkpoint, before the delivery evidence intent was saved.
  const saved = fx.state.loadSession(JOB);
  assert.ok(saved.nativeEvidenceWork.nativeReceipt);
  assert.equal(saved.deliveryEvidenceWork.address, address);
  delete saved.deliveryEvidenceWork;
  await fx.save(saved);
  await fx.restart();
  delivered(fx, saved, await fx.agent.resume({ jobId: JOB }));
  delivered(fx, saved, await fx.agent.submitPayment(payment));
  await fx.ordinaryPurchase();
  fx.checkCreates(...creates, 'SettlementEvidence', 'Deliverable');
});

test('transport can finish after the intact row and evidence readback return', async t => {
  const { fx, payment, saved } = await lostAnswer(t);
  const rawBody = Buffer.from(JSON.stringify(payment));
  const request = { method: 'POST', path: '/dacs/v1/payments', buyer: payment.payerPayingKey, jobId: JOB,
    seller: saved.transportIdentity.seller, agreementHash: saved.agreementHash,
    listingPin: saved.nativeEvidenceWork.listingPin, bodyHash: sha256Hex(rawBody) };
  await fx.restart();
  for (const damage of [
    row => { delete row.nativeEvidenceWork.deliveredWithoutJournal; },
    row => { delete row.nativeEvidenceWork.deliveryEvidenceRecord; },
    row => { delete row.deliveryAdapter; },
  ]) {
    const partial = structuredClone(saved);
    damage(partial);
    await fx.save(partial);
    assert.equal((await fx.agent.submitPayment(payment)).status, 'held');
    assert.equal(fx.state.loadSession(JOB).deliveryEvidenceWork.receipt, undefined);
    fx.checkCreates(...creates);
  }
  await fx.save(saved);
  const read = fx.local.controls.read;
  fx.local.controls.read = (row, key) => {
    if (key === address) throw new Error('delivery evidence offline');
    return read(row, key);
  };
  const held = await fx.agent.submitPayment(payment);
  assert.equal(held.delivery.evidencePublication, 'held-readback-only');
  assert.equal(fx.state.loadSession(JOB).deliveryEvidenceWork.receipt, undefined);
  fx.local.controls.read = read;
  await fx.restart();
  for (let i = 0; i < 2; i++) {
    const outcome = await fx.agent.reconcileTransport({ request, body: payment, rawBody });
    assert.equal(outcome.disposition, 'present', outcome.reason);
    delivered(fx, saved, outcome.value);
  }
});
