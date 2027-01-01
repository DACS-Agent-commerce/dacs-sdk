import './helpers/kit-guard-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { hasEveryPaymentRecord } from '../src/dacs/payment-phase.mjs';
const { nativePaymentWorld } = await import('./helpers/native-payment-wire-fixture.mjs');

test('public orders require an explicit payment receipt and all requested delivery records', () => {
  const work = { deliveryFirst: false, deliveryEvidenceRecord: 1, deliveryEvidenceRequired: true, nativeReceipt: {} };
  const full = { stage: 'delivered', nativeEvidenceWork: work, deliveryReady: {}, deliveryEvidenceWork: { receipt: {} } };
  assert.equal(hasEveryPaymentRecord(full), true);
  for (const change of [{ deliveryFirst: undefined }, { nativeReceipt: undefined }, { deliveryEvidenceRecord: undefined },
    { evidenceDiffers: true }, { deliveryEvidenceRequired: undefined }]) {
    assert.equal(hasEveryPaymentRecord({ ...full, nativeEvidenceWork: { ...work, ...change } }), false);
  }
  for (const change of [{ deliveryReady: undefined }, { deliveryEvidenceWork: {} }, { settlementCredit: 'indeterminate' }]) {
    assert.equal(hasEveryPaymentRecord({ ...full, ...change }), false);
  }
});

test('the public seller records payment before the deliverable and keeps the evidence signature on replay', { timeout: 240_000 }, async t => {
  const w = await nativePaymentWorld(t);
  const p = await w.purchase();
  const request = await p.sign(p.pay());
  const response = await p.post(request);
  assert.equal(response.status, 200);
  assert.equal(response.body.status, 'payment-evidenced');
  assert.equal(response.body.delivery?.status, 'delivered');
  const snapshot = w.snapshot(p);
  assert.deepEqual(snapshot.sources.map(a => a.length), [1, 1, 1]);
  const writes = w.node.applied.map(row => row.hash);
  const [payment, delivery, evidence] = snapshot.sources.map(([hash]) => writes.indexOf(hash));
  assert.ok(payment >= 0 && payment < delivery && delivery < evidence);
  const db = new DatabaseSync(join(w.dataDirectory, 'seller/seller-state.sqlite'), { readOnly: true });
  try {
    const row = db.prepare('SELECT value FROM seller_jobs WHERE job = ?').get(p.jobId);
    const { session } = JSON.parse(row.value).payload.body;
    assert.equal(session.nativeEvidenceWork.deliveryFirst, false);
    assert.equal(session.nativeEvidenceWork.deliveryEvidenceRecord, 1);
    assert.ok(session.deliveryEvidenceSigning?.bytesHash);
    assert.equal(hasEveryPaymentRecord(session), true);
  } finally { db.close(); }
  const signatures = w.counts.evidenceSignatures;
  const replay = await p.post(request);
  assert.deepEqual([replay.status, replay.body.error], [409, 'peer_request_replayed']);
  assert.equal(w.counts.evidenceSignatures, signatures);
  assert.deepEqual(w.snapshot(p), snapshot);
});
