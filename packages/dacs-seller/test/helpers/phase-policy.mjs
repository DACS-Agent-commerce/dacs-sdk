import { address, seller, buyer, pin, agreementHash, sourceBinding, artifactAuthority, T0, PAYMENT_TX_REF, deliveredHashFor, confirmationFor } from './d5-policy-fixtures.mjs';
import { createExactOperatorApproval, createSellerContextAdmission, SELLER_POLICY_WINDOW_MS } from '../../src/devnet-demo/operator-approval.mjs';
import assert from 'node:assert/strict';

export function phasePolicy(t, evidencePath, limits = {}) {
  let paid = false, at = T0;
  const resolvePurchase = (jobId) => ({ jobId, seller, buyer, listingPin: pin, sourceBinding, verifiedAgreementBinding: sourceBinding,
    agreementHash, amountOs: '1000000000', paymentObserved: paid, paymentTxRef: paid ? { ...PAYMENT_TX_REF } : null, prePaymentOpen: paid ? null : true });
  const settings = { evidencePath, now: () => at, sellerApproval: { mode: 'policy', ...limits } };
  const admission = createSellerContextAdmission(settings);
  const policy = createExactOperatorApproval({ ...settings, maxTotalOs: '50000000000', policy: { address, seller, sourceBinding, artifactAuthority,
    listingPin: () => pin, resolvePurchase, paymentPhaseIndex: () => 2, deliveryPhaseIndex: () => 3, deliveredPayloadHash: deliveredHashFor } });
  t.after(() => policy.stop());
  const spend = async request => {
    assert.equal(await policy.prepare(request), true, request.content.artifactKind);
    assert.equal(await policy(request, confirmationFor(request)), true);
    await policy.settle(request, 'spent');
  };
  return { admission, policy, spend, pay() { paid = true; }, nextHour() { at += SELLER_POLICY_WINDOW_MS; } };
}
