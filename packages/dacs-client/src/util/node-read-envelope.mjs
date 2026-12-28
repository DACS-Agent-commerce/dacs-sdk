import { OutboundError } from './http.mjs';

/** Return true when `answer` is an exact four-field Demos RPC envelope matching `result` and `extra`. */
export function rpcEnvelope(answer, result, extra) {
  return answer !== null && typeof answer === 'object' && !Array.isArray(answer)
    && Object.keys(answer).length === 4
    && ['result', 'response', 'require_reply', 'extra'].every((key) => Object.hasOwn(answer, key))
    && answer.result === result && answer.require_reply === false
    && (typeof extra === 'function' ? extra(answer.extra) : answer.extra === extra);
}

// Current nodes return null for unused metadata on these reads; older nodes return the empty string.
const NULLABLE_EXTRA_READS = ['getNetworkInfo', 'getNetworkParameters', 'getLastBlockNumber', 'getAddressInfo', 'getAddressNonce', 'getTransactionStatus'];

/** Return true when an unused RPC `extra` field is either `''` or `null`. */
export const emptyOrNull = (extra) => extra === '' || extra === null;

/**
 * Validate a rig node's 200 read reply envelope before a reader unwraps it.
 * Throws OutboundError('invalid') when the envelope shape or `extra` metadata is invalid.
 */
export function rigReadReply(message, answer) {
  if (answer?.result === 200) {
    const expected = NULLABLE_EXTRA_READS.includes(message) ? emptyOrNull
      : message === 'getChainIdentity' || message === 'getBlockByNumber' ? '' : undefined;
    if (expected !== undefined && !rpcEnvelope(answer, 200, expected)) {
      throw new OutboundError('invalid', 'Invalid rig node read envelope');
    }
  }
  return answer;
}
