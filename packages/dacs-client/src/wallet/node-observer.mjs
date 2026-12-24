// The read-only observer of a node transport owner's connection, and the deadline every authority or node read runs under.
import { OperationError } from '../client-errors.mjs';
import { AUTHORITY_READ_DEADLINE_MS } from '../public-admission.mjs';
import { observeWithDeadline, OutboundError } from '../util/http.mjs';
import { activeRig, networkIdentityRecord, selectedNodeEndpoint } from '../util/network-selection.mjs';
import { rigReadReply } from '../util/node-read-envelope.mjs';
import { createSourceObserver, DEVNET_NODE2_BLOCK_LAYOUT, DEVNET_NODE2_BLOCK_ZERO_ERROR_ENVELOPE, TP1_REVIEWED_BLOCK_TWO_HASH } from './devnet-native-transport.mjs';

const NODE_INFO_MESSAGES = Object.freeze(['getNetworkInfo', 'getNetworkParameters']);
const refuse = (code, cause) => { throw new OperationError(code, code, undefined, cause === undefined ? undefined : { cause }); };

/** Returns a check that throws network_profile_mismatch while the active network is not the one active now. */
export function keepActiveNetwork() {
  const opened = activeRig()?.hash;
  return () => { if (activeRig()?.hash !== opened) refuse('network_profile_mismatch'); };
}

/**
 * Resolves `read({signal})` within the 10 s authority read deadline. Rejects tp1_authority_timeout with the timer's error as cause,
 * the caller's abort reason, or the read's own error.
 */
export async function withinAuthorityDeadline(read, signal) {
  try { return await observeWithDeadline(read, { timeoutMs: AUTHORITY_READ_DEADLINE_MS, signal }); }
  catch (error) {
    if (error instanceof OutboundError && error.kind === 'timeout') throw new OperationError('tp1_authority_timeout', 'the authority read did not answer within the deadline', undefined, { cause: error });
    throw error;
  }
}

/**
 * Returns the fence-free, read-only observer for a node owner: {observe({signal}),
 * readNodeInfo(message, {signal}), provenance()}. Its expected identity and block-one fallback
 * come only from TP1_APPROVED_IDENTITY_RECORD, or from the own-network profile it was made under. With `reviewedNodeReplies: true` (default false) it reads the node's
 * replies under the transport's reviewed Node2 policy: the four-field block-zero error, the block-one layout and the
 * reviewed block-two hash. Without it the observer applies no such policy, except under a profile, where it always does. It acquires no connection fence, takes no
 * journal lock and signs nothing, so it works while a fence is held and before any journal or
 * custody is opened. observe resolves {local, chainIdentity, provenance} for the owner's current
 * connection once the node's chain matches the record; readNodeInfo resolves the node's answer
 * to getNetworkInfo or getNetworkParameters and refuses every other message (readonly_only).
 * Every node reply is limited to 4 MiB before decoding and each call to one 10 s deadline
 * (tp1_authority_timeout, cause kept); a caller's abort rejects with its own reason and starts
 * no further read. A reader failure keeps its original error. provenance() names the connection
 * generation (the owner's connectionId) and throws transport_closed after close.
 * The observer belongs to the network it was made for: under another profile, or none, every call refuses with
 * network_profile_mismatch and nothing is read. Under a profile a node the profile does not list refuses with transport_mismatch.
 * Throws TypeError for an owner without currentLocal, getContext and fetchImpl.
 */
export function createNodeObserver({ owner, clock = { now: () => Date.now() }, reviewedNodeReplies = false } = {}) {
  const rig = activeRig(), provenancePrefix = `dacs-node-observer:${networkIdentityRecord().recordId}`;
  const nodeReplyPolicy = reviewedNodeReplies === true || rig
    ? { blockZeroErrorEnvelope: DEVNET_NODE2_BLOCK_ZERO_ERROR_ENVELOPE, blockOneLayout: DEVNET_NODE2_BLOCK_LAYOUT, reviewedBlockTwoHash: rig?.blockTwoHash ?? TP1_REVIEWED_BLOCK_TWO_HASH }
    : {};
  const source = createSourceObserver({ record: networkIdentityRecord(), owner, now: () => clock.now(), timeoutMs: AUTHORITY_READ_DEADLINE_MS, ...nodeReplyPolicy });
  // One source and one network for the observer's life: the source refuses a node whose reviewed blocks change between reads.
  const requireOwnNetwork = keepActiveNetwork();
  const provenanceOf = (connectionId) => { requireOwnNetwork(); return `${provenancePrefix}:${connectionId}`; };
  return Object.freeze({
    provenance: () => provenanceOf(owner.currentLocal().connectionId),
    observe: ({ signal } = {}) => withinAuthorityDeadline(async ({ signal: stop }) => {
      requireOwnNetwork();
      const { endpoint, transportAuthority, connectionId, chainIdentity } = await source.bind({ signal: stop });
      return { local: { endpoint, transportAuthority, connectionId }, chainIdentity, provenance: provenanceOf(connectionId) };
    }, signal),
    async readNodeInfo(message, { signal } = {}) {
      if (!NODE_INFO_MESSAGES.includes(message)) refuse('readonly_only');
      requireOwnNetwork();
      if (rig && selectedNodeEndpoint(owner.currentLocal().endpoint) === null) refuse('transport_mismatch');
      const answer = await withinAuthorityDeadline(({ signal: stop }) => source.post({ method: 'nodeCall', params: [{ message, data: {} }] }, {}, { signal: stop }), signal);
      if (answer?.result !== 200) refuse('upstream_unavailable');
      if (rig) {
        try { rigReadReply(message, answer); } catch (error) { refuse('upstream_unavailable', error); }
      }
      return answer.response;
    },
  });
}
