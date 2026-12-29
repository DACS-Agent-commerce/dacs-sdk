import test from 'node:test';
import assert from 'node:assert/strict';
import { installPurchaseAdmissionHook, loadAdmissionDouble } from './helpers/purchase-admission-hook.mjs';

installPurchaseAdmissionHook();
const { setPurchaseAdmission } = await loadAdmissionDouble();
const { protocolView } = await import('@kynesyslabs/dacs-client');

test('only current verified delivery stages show service, independent of settlement or retained bytes', (t) => {
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  const delivery = { report: 'TEST retained bytes', anchorReceipt: { id: 'TEST-receipt' }, evidenceReceipt: { id: 'TEST-evidence' } };
  const verified = ['delivery-ready', 'delivered', 'awaiting-countersignature', 'completed', 'bundle-rejected'];
  for (const stage of ['native-payment-evidence-held', 'payment-evidenced', 'delivery-rejected', ...verified]) {
    const protocol = { stage, paymentEvidence: { ref: 'TEST-payment' }, nativeEvidence: { status: 'held' },
      ...(stage === 'native-payment-evidence-held' ? {} : { delivery }),
      ...(stage === 'completed' ? { bundle: { buyerCopyReadBack: true, buyerCopyRef: 'TEST-copy' } } : {}) };
    const operation = { status: 'settled_verified', terms: { protocol: {} }, state: { protocol }, settlement: { txHash: 'TEST-transfer' } };
    const before = structuredClone(operation);
    const view = protocolView(operation);
    assert.equal(view.stage, stage);
    assert.deepEqual(view.layers, {
      transfer: 'observed-by-one-rpc-tuple-only',
      dacsPurchase: stage === 'native-payment-evidence-held' ? 'not-evidenced' : 'payment-evidence-verified',
      service: verified.includes(stage) ? 'test-report-delivered-and-verified' : 'not-confirmed',
      completedCopies: stage === 'completed' ? 'both-copies-verified' : 'not-exchanged',
      humanAcceptance: 'not-recorded',
    }, stage);
    assert.deepEqual(view.paymentEvidence, protocol.paymentEvidence);
    assert.deepEqual(view.nativeEvidence, protocol.nativeEvidence);
    if (verified.includes(stage)) {
      assert.equal(view.delivery.report, delivery.report);
      assert.deepEqual(view.delivery.anchorReceipt, delivery.anchorReceipt);
      assert.deepEqual(view.delivery.evidenceReceipt, delivery.evidenceReceipt);
    } else assert.equal(view.delivery, null);
    assert.deepEqual(operation, before);
  }
});
