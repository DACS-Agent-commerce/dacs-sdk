// The `@kynesyslabs/dacs/listing/read-only` entry: what a reader needs to
// validate a signed Listing, and nothing that creates or uses a private key.
import { activeRig } from "../internal/rig-context.js";

/** Only the pins needed by a read-only Directory client. */
export function selectedDirectoryPolicy(): Readonly<{ hash: string; directoryOrigins: readonly string[] }> | undefined {
  const rig = activeRig();
  return rig && Object.freeze({ hash: rig.hash, directoryOrigins: rig.directoryOrigins });
}

export { validateListingArtifact } from "../agent/listingValidation.js";
export { isIdentityBundle, isListingDraft, isRevocationBinding } from "../artifacts/validators.js";
export { canonicalize, contentHash } from "../canonical/index.js";
export { ed25519Verify, publicKeyFromRaw } from "../crypto/ed25519Verify.js";
export { signedBytes } from "../crypto/signedBytes.js";
export { identityBundleHash } from "../identity/bundle.js";
export { DACS_STANDARD_PIN, VERSION } from "../version.js";
