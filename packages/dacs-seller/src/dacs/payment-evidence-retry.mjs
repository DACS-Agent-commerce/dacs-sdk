import { paymentAnchorError } from './payment-evidence-refusal.mjs';

// Eligibility to ask again. Payment, the original journal and every signing guard still have to agree.
// PROFILE-ACT-NOT-ALLOWED is left out on purpose: the saved code does not say whether a payment read failed briefly
// or the profile forbids the write. The operator reviews the payment evidence before a new attempt.
const temporary = new Set([
  'operator_closing', 'approval_ask_expired', 'approval_required',
  'signer_lane_busy', 'journal-busy', 'wallet_journal_busy',
  'wallet_signature_domain_unreadable', 'node_reply_invalid', 'paid_approval_height',
  'sign-authorization-open', 'hourly-write-limit', 'hourly-dem-limit', 'operator-fee-budget',
  'payment_readback_required', 'os_denomination_required', 'seller_stopped', 'peer_reconciliation_conflict',
]);

export function paymentEvidenceProblem(error) {
  if (error === undefined || temporary.has(error?.code)) return null;
  const code = typeof error?.code === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(error.code) ? error.code : 'unknown';
  return `${code}: review the payment evidence before retrying`;
}

export function saveAnchorError(work, error) {
  const latest = paymentAnchorError(error);
  // A buyer retry keeps a refusal that needs review until the wallet answers successfully.
  if (paymentEvidenceProblem(work.anchorError)) work.anchorRetryError = latest;
  else work.anchorError = latest;
  return latest.approvalWait ? `${latest.approvalWait}: payment evidence awaits approval` : paymentEvidenceProblem(latest);
}
