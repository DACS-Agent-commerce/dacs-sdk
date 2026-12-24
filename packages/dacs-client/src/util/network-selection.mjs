// Resolve the active rig profile on every call so concurrent async scopes never
// share pins or permissions. Outside a rig scope every lookup yields TP-1 defaults.
import * as wire from '@kynesyslabs/dacs/wire';

const selection = () => wire.selectedRig?.();

/** Return the active verified rig profile, or undefined when unselected. */
export const activeRig = () => selection()?.profile;

/** Return true when the active rig confirms committed execution inclusion for `status` at `blockNumber`. */
export const committedRigInclusion = (status, blockNumber) => selection()?.committedInclusion?.(status, blockNumber) === true;

/** Validate a Demos node RPC endpoint under the active rig profile, or TP-1 when unselected. */
export const selectedNodeEndpoint = wire.selectedNodeEndpoint ?? wire.canonicalNodeEndpoint;

/** Return the active rig identity record, or the approved TP-1 identity record when unselected. */
export const networkIdentityRecord = () => activeRig()?.record ?? wire.TP1_APPROVED_IDENTITY_RECORD;

/** Return the approved identity record digests for the active rig, or TP-1 digests when unselected. */
export const networkIdentityDigests = () => {
  const rig = activeRig();
  return rig ? [rig.recordDigest] : wire.TP1_APPROVED_IDENTITY_RECORD_DIGESTS;
};

/** Return the canonical JSON network stamp for the active rig, or undefined when unselected. */
export const networkStamp = () => JSON.stringify(activeRig()?.stamp);

/** Verify that a live genesis hash and chain id belong to a private chain under the active selection. */
export const assertPrivateChain = (hash, id) => selection().assertPrivateChain(hash, id);

/** Return the signing message for a transaction hash under the active rig domain, or the bare hash under TP-1. */
export function selectedTransactionMessage(hash) {
  const rig = activeRig();
  return rig ? `demos-tx:v1:${rig.signatureChainId}:${hash}` : hash;
}

/** Return true when `info` matches the active rig's signature domain, or always true when unselected. */
export function matchesRigDomain(info) {
  const selected = selection();
  if (!selected) return true;
  try { selected.assertNetwork(info); return true; }
  catch { return false; }
}
