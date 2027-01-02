import { isHex64 } from '../seller-saved-request.mjs';

const nonEmpty = value => typeof value === 'string' && value.length > 0;
const refuse = (code, extra) => ({ ok: false, code, ...(extra ?? {}) });
const success = value => ({ ok: true, value });

/**
 * Post-commitment chain check: compares the saved verified commitment's chain identity
 * with the seller's live transport binding without calling talkAllowed. Both sourceBinding
 * and verifiedAgreementBinding resolve to the live binding on match.
 */
export function checkCommitmentChainBinding({ commitment, liveBinding, agreementHash, jobId }) {
  if (!nonEmpty(jobId) || !isHex64(agreementHash)) return refuse('invalid');
  if (!commitment || typeof commitment !== 'object' || commitment.verified !== true) {
    return refuse('commitment');
  }
  const savedChain = commitment.chain;
  if (!nonEmpty(savedChain) || !nonEmpty(liveBinding)) return refuse('commitment');
  if (commitment.jobId !== jobId || commitment.agreementHash !== agreementHash) return refuse('commitment');
  if (commitment.pattern !== 'rfq') return refuse('commitment');
  if (savedChain !== liveBinding) return refuse('commitment');
  if (!isHex64(commitment.commitmentHash)) return refuse('commitment');
  return success({
    sourceBinding: liveBinding,
    verifiedAgreementBinding: liveBinding,
    commitmentHash: commitment.commitmentHash,
  });
}

/**
 * Enforce the stop rules:
 * - Global stop (KILL) or unreadable KILL blocks every effect (signing and sending);
 *   signed reads, signed refusals and readback stay available.
 * - Purchase Stop blocks everything except delivery of an order already verified as paid,
 *   including the payment evidence and receipt needed for delivery.
 */
export function checkStopForPaidDelivery({ kill, purchaseStop, verifiedPaid }) {
  if (kill !== false) {
    return { allowed: false, readAvailable: true, code: kill === true ? 'seller_stopped' : 'store' };
  }
  if (purchaseStop !== false && purchaseStop !== true) {
    return { allowed: false, readAvailable: true, code: 'store' };
  }
  if (purchaseStop === true && verifiedPaid !== true) {
    return { allowed: false, readAvailable: true, code: 'stopped' };
  }
  return { allowed: true, readAvailable: true, code: null };
}
