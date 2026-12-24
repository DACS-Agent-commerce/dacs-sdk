// Resolve the active rig profile on every call so concurrent async scopes never
// share pins or permissions. Outside a rig scope every lookup yields TP-1 defaults.
import * as wire from '@kynesyslabs/dacs/wire';
import { networkStamp, readEvidence, stampEvidence } from '@kynesyslabs/dacs/rig';

/** Return the active rig selection for the current async context, or undefined when unselected. */
export const selectedRig = () => wire.selectedRig();

/** Remember the network selected now (active rig profile or unselected public testnet). */
export const rememberNetwork = () => wire.rememberNetwork();

export { networkStamp, readEvidence, stampEvidence };

/** Return the active verified rig profile, or undefined when unselected. */
export const activeRig = () => selectedRig()?.profile;

/** Return true when `status` proves committed inclusion at `blockNumber` under the active rig profile. */
export const committedRigInclusion = (status, blockNumber) => selectedRig()?.committedInclusion(status, blockNumber) === true;

/** Return true when `height` is a valid inclusion block height for the active network. */
export function validInclusionHeight(height) {
  const rig = activeRig();
  return Number.isSafeInteger(height) && height >= 0 && !Object.is(height, -0)
    && (!rig || height >= rig.signatureDomainActivationHeight);
}

/**
 * Run an async write or send under `guard` and the captured `selection`, refusing if the network changed,
 * the scope closed, or recovery mode is active, and tracking the promise so it cannot outlive its rig scope.
 */
export function trackNetworkWrite(guard, selection, write) {
  guard.assertWrite();
  if (!selection) return write();
  selection.assertWrite();
  const pending = Promise.resolve(write());
  selection.trackWrite(() => pending).catch(() => {});
  // A promise of its own: tracking handles only `pending`, so an error nobody awaits is still reported.
  return pending.then((value) => value);
}

/** Validate a Demos node RPC endpoint under the active rig profile, or TP-1 when unselected. */
export const selectedNodeEndpoint = wire.selectedNodeEndpoint;

/** Return the active rig identity record, or the approved TP-1 identity record when unselected. */
export const networkIdentityRecord = () => activeRig()?.record ?? wire.TP1_APPROVED_IDENTITY_RECORD;

/** Return the approved identity record digests for the active rig, or TP-1 digests when unselected. */
export const networkIdentityDigests = () => {
  const rig = activeRig();
  return rig ? [rig.recordDigest] : wire.TP1_APPROVED_IDENTITY_RECORD_DIGESTS;
};

/** Verify that a live genesis hash and chain id belong to a private chain under the active selection. */
export const assertPrivateChain = (hash, id) => selectedRig().assertPrivateChain(hash, id);

/** Return the signing message for a transaction hash under the active rig domain, or the bare hash under TP-1. */
export function selectedTransactionMessage(hash) {
  const rig = activeRig();
  return rig ? `demos-tx:v1:${rig.signatureChainId}:${hash}` : hash;
}

/** Return true when `info` matches the active rig's signature domain, or always true when unselected. */
export function matchesRigDomain(info) {
  const selected = selectedRig();
  if (!selected) return true;
  try { selected.assertNetwork(info); return true; }
  catch { return false; }
}

/** Read the node's chain through `observer` again; return whether it still reports the profile's signature domain. */
export async function rigNodeCurrent(observer, signal) {
  await observer.observe({ signal });
  return matchesRigDomain(await observer.readNodeInfo('getNetworkInfo', { signal }));
}
