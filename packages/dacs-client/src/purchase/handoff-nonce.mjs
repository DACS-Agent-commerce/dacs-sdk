import { isHostStopRefusal } from '../host-stop.mjs';

// Only the saved number or a higher one can answer a question about this payment handoff.
export async function readHandoffNonce(chain, wallet, coords) {
  if (!coords) return { reason: 'The saved payment is missing from the purchase database. The payment remains unresolved. Do not pay again.' };
  const { nonceFence } = coords;
  let nonce;
  try { nonce = await chain.getAddressNonce(wallet); }
  catch (error) {
    if (error?.code === 'profile_not_admitted' || isHostStopRefusal(error)) throw error;
  }
  if (!Number.isSafeInteger(nonce) || nonce < 0 || !Number.isSafeInteger(nonceFence) || nonceFence < 0) {
    return { reason: 'The buyer account number cannot be read. The payment remains unresolved. Do not pay again.' };
  }
  if (nonce < nonceFence) return { reason: 'The node is behind the saved buyer account number. The payment remains unresolved. Do not pay again.' };
  return { nonce };
}
