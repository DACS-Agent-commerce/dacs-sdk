// The seller's receipt fee ceilings: the most a buyer reserves above the price for the Pay and anchor fees. The host and the
// seller.json parser check them with this one rule.
import { OS_INTEGER } from './chain.mjs';

// The largest price this profile sells at (protocolSupport refuses a Listing above it). Ceilings whose sum with it is canonical OS
// text keep every receipt within OS_INTEGER.
const RECEIPT_PRICE_MAX_OS = BigInt(Number.MAX_SAFE_INTEGER);
const RECEIPT_FEE_CEILING_NAMES = Object.freeze(['anchorFeeCeilingOs', 'payFeeCeilingOs']);
/**
 * Checks the seller's explicit receipt fee ceilings, `{ payFeeCeilingOs, anchorFeeCeilingOs }`: each canonical decimal OS text (zero
 * allowed), and their sum with the largest supported price at most 78 digits. Returns a frozen copy, or null for null.
 * Throws a TypeError for anything else; nothing is defaulted or inferred.
 */
export function receiptFeeCeilingsConfig(value) {
  if (value === null) return null;
  const names = typeof value === 'object' && !Array.isArray(value) ? Object.keys(value).sort() : [];
  if (names.join() !== RECEIPT_FEE_CEILING_NAMES.join() || !names.every((name) => typeof value[name] === 'string' && OS_INTEGER.test(value[name])) ||
      !OS_INTEGER.test((RECEIPT_PRICE_MAX_OS + BigInt(value.payFeeCeilingOs) + BigInt(value.anchorFeeCeilingOs)).toString(10))) {
    throw new TypeError('receiptFeeCeilings must be exactly { payFeeCeilingOs, anchorFeeCeilingOs }, each canonical decimal OS text, whose sum with the largest supported price has at most 78 digits');
  }
  return Object.freeze({ payFeeCeilingOs: value.payFeeCeilingOs, anchorFeeCeilingOs: value.anchorFeeCeilingOs });
}
