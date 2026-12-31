// The read-only source of the chain stamps of a node wallet, and the failure of its calls.
import { selectedNodeEndpoint } from '../util/network-selection.mjs';
import { fail } from './approved-record-pins.mjs';

const RPC_FAILED = 'node_wallet_rpc_failed';

/**
 * Returns `{next(identity)}`: a stamp source whose stamps for one identity are strictly increasing
 * milliseconds, also when the clock repeats a millisecond or steps backward. `next` throws
 * OperationError(invalid_clock) when the clock gives a value that is not a positive safe integer.
 */
export function createRpcStampSource(clock) {
  const last = new Map();
  return Object.freeze({ next(identity) {
    const at = clock.now(), stamp = Math.max(at, (last.get(identity) ?? 0) + 1);
    if (!Number.isSafeInteger(at) || at < 1 || !Number.isSafeInteger(stamp)) fail('invalid_clock');
    last.set(identity, stamp);
    return stamp;
  } });
}

export function readCanonicalRoot(endpoint, chainIdentity) {
  const root = selectedNodeEndpoint(endpoint, { chainIdentity });
  if (root === null) fail('transport_mismatch');
  return new URL(root);
}

// A transport failure seen by the SDK: a closed public message, the transport's own error as `cause`,
// and whether the request reached the network (`stage`).
export class NodeRpcFailure extends Error {
  constructor(cause, stage) {
    super(RPC_FAILED, { cause });
    this.code = RPC_FAILED; this.stage = stage;
  }
}
