// What the saved key row of one native payment says to a cancel, and the end of a key call whose exact bytes can never run.
import { isDeepStrictEqual as same } from 'node:util';
import { requestHashOf } from '../client-errors.mjs';
import { provedCreateEnd } from './create-end.mjs';
import { nativeTransferTerms, nativeWalletLaneKey } from './devnet-native-transport.mjs';
import { retireKeyCall, uncalledRequest } from './key-calls.mjs';

export const REFUSED = 'payment_refused_before_signature';
export const PAYMENT_KEY_PREFIX = 'devnet/payment-key/';

// Settlement identifies the transfer across encodings and timestamps. Only the exact prepared payload can own its key row.
export function paymentLane({ pins }, content) {
  const terms = nativeTransferTerms(content);
  if (!terms?.payer || !terms.to || !terms.amountOs || !Number.isSafeInteger(terms.nonce) || terms.nonce < 1) return null;
  const lane = nativeWalletLaneKey(pins, terms.payer);
  return { lane, key: PAYMENT_KEY_PREFIX + requestHashOf([lane, terms.nonce, terms.to, terms.amountOs]) };
}

const sameTransfer = (payload, content) => same(nativeTransferTerms(content), nativeTransferTerms(payload.content));

/**
 * 'uncalled' while the row shows that the key was never called for this payment, or that the bytes of its one call can never run.
 * 'called' after a key call without that proof. Any other row, or none for a guarded payment, is 'unreadable'.
 */
export function paymentKeyState(row, operation, payload) {
  const protocol = operation.state?.protocol ?? {};
  if (row === undefined || row === null) return Object.hasOwn(protocol, 'nativePaymentRequestHash') ? 'unreadable' : 'uncalled';
  const own = { operationId: operation.id, createHash: protocol.agreement?.anchorReceipt?.transactionRef?.value, requestHash: requestHashOf(payload), nonce: payload.content.nonce };
  const { stage, call, causeCode } = row;
  if (stage === 'key-called') {
    return Object.entries(own).every(([name, value]) => row[name] === value) && provedCreateEnd(row)
      && sameTransfer(payload, JSON.parse(row.contentJson)) ? 'uncalled' : 'called';
  }
  const uncalled = same(row, { ...own, stage: 'prepared' }) || (same(row, { ...own, call }) && uncalledRequest(call, own.requestHash, own.nonce))
    || (typeof causeCode === 'string' && same(row, { ...own, stage: 'key-closed', code: REFUSED, causeCode }));
  return uncalled ? 'uncalled' : 'unreadable';
}

/**
 * Takes the next step of the shared proof for a called payment key: the closing mark and block first, and in a later call the proof that
 * its own bytes never ran. True only with that proof. A row without the hash and reference block of its call stays held.
 */
export async function endPaymentKey(source, { from, payload }, signedCopy) {
  const { to, nonce } = payload.content, requestHash = requestHashOf(payload);
  try {
    await retireKeyCall(source.journal, source, paymentLane(source, payload.content).key,
      { type: 'native', from, to, nonce, requestHash, matches: content => sameTransfer(payload, content) }, signedCopy);
    return true;
  } catch { return false; }
}
