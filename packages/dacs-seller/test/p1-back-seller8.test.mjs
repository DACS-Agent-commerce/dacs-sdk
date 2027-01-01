import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import DatabaseSync from 'better-sqlite3';
import { contentHash } from '@kynesyslabs/dacs';
import { missingDeliveryRecords } from '../src/dacs/payment-phase.mjs';
import { deliverableAddress, deliveryEvidenceAddress } from '../src/dacs/purchase-protocol.mjs';
import { JOB } from './helpers/protocol-fixture.mjs';
import { NEXT, readySeller } from './helpers/delivery-ready-seller.mjs';

const { provenUnsignedAbsence } = await import('../src/dacs/native-dem-delivery-consumer.mjs');

test('payment receipt first, unjournaled delivery next, lost delivery evidence answer', async t => {
  const fx = await readySeller(t);
  const payment = await fx.purchase();
  // A short report fails preparation before submission. Only this Deliverable is proven unsigned.
  await fx.restart({ deliverableProducer: ({ agreement, settlementId }) =>
    ({ jobId: agreement.jobId, agreementHash: contentHash(agreement), settlementId }) });
  fx.local.controls.read = (row, address) => address === deliverableAddress(JOB) && row.status === 'absent'
    ? provenUnsignedAbsence('no delivery signed', address) : row;
  const first = await fx.agent.submitPayment(payment);
  assert.equal(first.delivery?.status, 'held', first.reason);
  const paid = fx.state.loadSession(JOB);
  assert.equal(paid.stage, 'native-payment-evidenced');
  assert.equal(paid.nativeEvidenceWork.evidenceDue, true);
  assert.ok(paid.nativeEvidenceWork.nativeReceipt && paid.nativeEvidenceWork.publicSignedProjectionJson);
  assert.equal(paid.nativeEvidenceWork.deliveredWithoutJournal, undefined);
  assert.equal(paid.deliveryReady, undefined);
  fx.checkCreates('SettlementEvidence');

  fx.local.controls.read = row => row;
  await fx.restart();
  // Observe the first committed delivery, before even the evidence intent can be saved.
  const db = new DatabaseSync(join(fx.dir, 'seller-state.sqlite'));
  t.after(() => db.close());
  db.exec(`CREATE TABLE delivery_saves (value TEXT);
    CREATE TRIGGER observe_delivery AFTER UPDATE ON seller_jobs
    WHEN json_extract(NEW.value, '$.payload.body.session.stage') = 'delivery-ready'
    BEGIN INSERT INTO delivery_saves VALUES (NEW.value); END`);
  const address = deliveryEvidenceAddress(JOB);
  fx.local.controls.failAfterWrite = address;
  const lost = await fx.agent.submitPayment(payment);
  assert.equal(lost.delivery?.reason, 'TEST lost anchor answer', lost.reason);
  const ready = JSON.parse(db.prepare('SELECT value FROM delivery_saves ORDER BY rowid LIMIT 1').get().value).payload.body.session;
  db.exec('DROP TRIGGER observe_delivery; DROP TABLE delivery_saves');
  assert.equal(ready.deliveryEvidenceWork, undefined);
  assert.equal(ready.deliveryWalletJournal, undefined);
  assert.deepEqual(ready.nativeEvidenceWork.nativeReceipt, paid.nativeEvidenceWork.nativeReceipt);
  const saved = fx.state.loadSession(JOB);
  assert.deepEqual(saved.deliveryReady, ready.deliveryReady);
  assert.equal(saved.deliveryEvidenceWork.receipt, undefined);
  assert.match(fx.agent.completedPaymentHold(JOB), /deliveryEvidenceWork/);
  fx.checkCreates('SettlementEvidence', 'Deliverable');

  await fx.restart();
  for (const retry of [() => fx.agent.resume({ jobId: JOB }), () => fx.agent.submitPayment(payment)]) {
    const answer = await retry();
    assert.equal(answer.delivery?.status, 'delivered', answer.reason ?? answer.delivery?.reason);
    assert.equal(answer.delivery.fulfilmentId, ready.deliveryReady.fulfilmentId);
    assert.deepEqual(answer.anchorReceipt, paid.nativeEvidenceWork.nativeReceipt);
    assert.equal(fx.agent.completedPaymentHold(JOB), null);
    assert.equal(fx.local.writes.filter(value => value === address).length, 1);
    fx.checkCreates('SettlementEvidence', 'Deliverable');
  }
  assert.equal(ready.nativeEvidenceWork.deliveredWithoutJournal, true);
  assert.deepEqual(missingDeliveryRecords(saved, true), ['deliveryEvidenceWork']);
  assert.equal(fx.state.loadSession(JOB).deliveryEvidenceWork.receipt.contentHash, ready.deliveryReady.evidenceHash);
  await fx.ordinaryPurchase();
  assert.equal(fx.state.loadSession(NEXT).nativeEvidenceWork.deliveredWithoutJournal, undefined);
  fx.checkCreates('SettlementEvidence', 'Deliverable', 'SettlementEvidence', 'Deliverable');
});
