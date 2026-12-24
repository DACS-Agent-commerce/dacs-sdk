// The `@kynesyslabs/dacs/listing/read-only` entry: what a reader needs to
// validate a signed Listing, and nothing that creates or uses a private key.
import { activeRig, selectedRig } from "../internal/rig-context.js";

/** Return the active rig's committed-inclusion predicate, or undefined when unselected. */
export function selectedInclusionCheck(): ((status: unknown, blockNumber: number) => boolean) | undefined {
  return selectedRig()?.committedInclusion;
}

/** Return the read-only Directory and RPC pin policy for the active rig, or undefined when unselected. */
export function selectedDirectoryPolicy(): Readonly<{
  hash: string;
  directoryOrigins: readonly string[];
  rpcOrigins: readonly string[];
  chainIdentity: string;
}> | undefined {
  const rig = activeRig();
  return rig && Object.freeze({
    hash: rig.hash,
    directoryOrigins: rig.directoryOrigins,
    rpcOrigins: rig.rpcOrigins,
    chainIdentity: rig.chain.genesisHash,
  });
}

export { validateListingArtifact } from "../agent/listingValidation.js";
export { isIdentityBundle, isListingDraft, isRevocationBinding } from "../artifacts/validators.js";
export { canonicalize, contentHash } from "../canonical/index.js";
export { ed25519Verify, publicKeyFromRaw } from "../crypto/ed25519Verify.js";
export { signedBytes } from "../crypto/signedBytes.js";
export { identityBundleHash } from "../identity/bundle.js";
export { DACS_STANDARD_PIN, VERSION } from "../version.js";
