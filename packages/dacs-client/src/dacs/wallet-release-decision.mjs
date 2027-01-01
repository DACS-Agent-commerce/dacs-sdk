import { nodeProjectedNonce, OS_INTEGER } from './chain.mjs';
import { normalizeDemosAddress } from './read-only-address.mjs';
import { paymentRelease } from './payment-inclusion.mjs';

export const WALLET_RELEASE_REASONS = Object.freeze(['payment-malformed', 'not-proven']);

const HEX_64 = /^[0-9a-f]{64}$/;
const safeNonNeg = (value) => Number.isSafeInteger(value) && value >= 0;
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function sameAddress(left, right) {
  try {
    return normalizeDemosAddress(left) === normalizeDemosAddress(right);
  } catch {
    return false;
  }
}

function blockListsHash(block, hash, height) {
  return isPlainObject(block)
    && block.number === height
    && block.status === 'confirmed'
    && Array.isArray(block.content?.ordered_transactions)
    && block.content.ordered_transactions.includes(hash);
}

function txAmountMatches(content, expectedAmountOs) {
  const value = content.amount;
  if (typeof value === 'string' && OS_INTEGER.test(value)) return value === expectedAmountOs;
  return safeNonNeg(value) && String(value) === expectedAmountOs;
}

function isExecutedPayment(payment, tx, block) {
  if (!isPlainObject(tx) || tx.hash !== payment.txHash) return false;
  if (tx.status !== 'confirmed') return false;
  if (!safeNonNeg(tx.blockNumber)) return false;
  if (!blockListsHash(block, payment.txHash, tx.blockNumber)) return false;
  const content = tx.content;
  if (!isPlainObject(content) || content.type !== 'native') return false;
  const payer = content.from_ed25519_address === undefined ? content.from : content.from_ed25519_address;
  return sameAddress(payer, payment.from)
    && sameAddress(content.to, payment.to)
    && txAmountMatches(content, payment.amountOs)
    && nodeProjectedNonce(content.nonce) === payment.nonce;
}

/**
 * Decision for a signed payment, including a restarted buyer continuing the same purchase.
 * Handoff, uncertain or reported | no matching confirmed pair | locked
 * Restart after either journal write | same fresh proof required | locked until proved
 * Any of these states | matching execution in its confirmed block | paid
 * Already settled | keep the recorded payment without another decision.
 */
export function evaluateWalletRelease(input = {}, verified) {
  const { payment, executedTx = null, executedBlock = null, inclusion } = input;
  if (!isPlainObject(payment) || typeof payment.txHash !== 'string' || !HEX_64.test(payment.txHash)
    || !safeNonNeg(payment.nonce) || typeof payment.amountOs !== 'string' || !OS_INTEGER.test(payment.amountOs)) {
    return Object.freeze({ release: 'locked', reason: 'payment-malformed' });
  }
  const seen = isExecutedPayment(payment, executedTx, executedBlock);
  // paymentReading supplies the member even on its first, observation-only pass.
  if (Object.hasOwn(input, 'inclusion')) {
    const checked = verified?.has(inclusion) && inclusion.block.hash === executedBlock?.hash;
    return paymentRelease(payment, executedTx, seen, checked ? inclusion : null);
  }
  if (seen) {
    return Object.freeze({ release: 'executed', purchaseOutcome: 'paid', txHash: payment.txHash, blockNumber: executedTx.blockNumber });
  }
  return Object.freeze({ release: 'locked', reason: 'not-proven' });
}
