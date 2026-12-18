import { OutboundError } from './http.mjs';
import { activeRig } from './network-selection.mjs';

export function rpcEnvelope(answer, result, extra) {
  return answer !== null && typeof answer === 'object' && !Array.isArray(answer)
    && Object.keys(answer).length === 4
    && ['result', 'response', 'require_reply', 'extra'].every(key => Object.hasOwn(answer, key))
    && answer.result === result && answer.require_reply === false
    && (typeof extra === 'function' ? extra(answer.extra) : answer.extra === extra);
}

// b4f11efe returns null on these reads. Older nodes can send the empty string.
const nullable = ['getNetworkInfo', 'getNetworkParameters', 'getLastBlockNumber', 'getAddressInfo', 'getAddressNonce'];
export const emptyOrNull = extra => extra === '' || extra === null;

// Validate captured rig successes before a reader unwraps or relays them. Leave errors,
// writes and other messages to their own decoders (some carry structured metadata).
export function rigReadReply(message, answer) {
  if (activeRig() && answer?.result === 200) {
    const expected = nullable.includes(message) ? emptyOrNull
      : message === 'getChainIdentity' || message === 'getBlockByNumber' ? '' : undefined;
    if (expected !== undefined && !rpcEnvelope(answer, 200, expected)) {
      throw new OutboundError('invalid', 'Invalid rig node read envelope');
    }
  }
  return answer;
}
