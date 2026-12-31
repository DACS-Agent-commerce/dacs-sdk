import assert from 'node:assert/strict';
import { address, seller, buyer, pin, agreementHash, sourceBinding, artifactAuthority, JOBS, PAYMENT_TX_REF, deliveredHashFor, requestFor } from './d5-policy-fixtures.mjs';
import { FIXTURE_PROFILE } from './wire-authority-fixture.mjs';
import { createExactOperatorApproval } from '../../src/devnet-demo/operator-approval.mjs';

// Completed paid writes of other orders, recorded through the same policy ledger.
export function paidPolicy(host) {
  return createExactOperatorApproval({ evidencePath: host.ledgerPath, now: host.clock.now, maxTotalOs: '50000000000', sellerApproval: { mode: 'policy' },
    policy: { address, seller, sourceBinding, artifactAuthority, listingPin: () => pin, paymentPhaseIndex: () => 2, deliveryPhaseIndex: () => 3,
      deliveredPayloadHash: deliveredHashFor, purchaseProfile: () => FIXTURE_PROFILE, resolvePurchase: (jobId) => ({ jobId, seller, buyer, listingPin: pin, sourceBinding, verifiedAgreementBinding: sourceBinding,
        agreementHash, amountOs: '1000000000', paymentObserved: true, paymentTxRef: PAYMENT_TX_REF, prePaymentOpen: false }) } });
}

export async function spendPaidWrites(host, count) {
  const policy = paidPolicy(host);
  const steps = [{ artifactKind: 'SettlementEvidence', phase: 'pay-dem' }, { artifactKind: 'Deliverable' }, { artifactKind: 'SettlementEvidence' }];
  try {
    for (let i = 0; i < count; i++) {
      const request = requestFor({ ...steps[i % 3], job: JOBS[Math.floor(i / 3)], nonce: 100 + i });
      assert.deepEqual(await policy.decide(request), { outcome: 'approved' });
      await policy.settle(request, 'spent');
    }
  } finally { await policy.stop(); }
}
