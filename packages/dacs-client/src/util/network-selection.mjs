// The original alpha.1 wire has only the TP-1 exports. A newer core makes
// additional operations available inside a verified, explicit rig selection.
// Resolve per call so concurrent selections never share pins or permissions.
import * as wire from '@kynesyslabs/dacs/wire';

const selection = () => wire.selectedRig?.();
// A signed reference is usable from its height through the next nine blocks.
export const RIG_REFERENCE_WINDOW = 10;
export const activeRig = () => selection()?.profile;
export const selectedNodeEndpoint = wire.selectedNodeEndpoint ?? wire.canonicalNodeEndpoint;
export const networkIdentityRecord = () => activeRig()?.record ?? wire.TP1_APPROVED_IDENTITY_RECORD;
export const networkIdentityDigests = () => {
  const rig = activeRig();
  return rig ? [rig.recordDigest] : wire.TP1_APPROVED_IDENTITY_RECORD_DIGESTS;
};
export const networkStamp = () => JSON.stringify(activeRig()?.stamp);
export const assertRigWrite = () => selection()?.assertWrite();
export const assertPrivateChain = (hash, id) => selection().assertPrivateChain(hash, id);

// Only a selected rig changes the legacy bare-hash checks on locally issued transactions.
export function selectedTransactionMessage(hash) {
  const rig = activeRig();
  return rig ? `demos-tx:v1:${rig.signatureChainId}:${hash}` : hash;
}

export function matchesRigDomain(info) {
  const rig = activeRig();
  return !rig || (info?.chainId === rig.signatureChainId && info?.forks?.signatureDomain?.activated === true);
}

export function readEvidence(record) {
  const selected = selection();
  if (selected) return selected.readEvidence(record);
  if (record && Object.hasOwn(record, 'networkProfile')) throw new Error('network_profile_mismatch');
  return record;
}

export function stampEvidence(record) {
  const selected = selection();
  if (selected) return selected.stampEvidence(record);
  if (Object.hasOwn(record, 'networkProfile')) throw new Error('network_profile_conflict');
  return record;
}
