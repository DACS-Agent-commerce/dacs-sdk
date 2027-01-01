import { generateKeyPairSync } from "node:crypto";
import { signComponentArtifact } from "../../src/artifacts/signatures.js";
import type { ComponentSignature } from "../../src/artifacts/types.js";
import { contentHash } from "../../src/canonical/index.js";
import { ed25519Sign, ed25519Verify, publicKeyFromRaw, rawPublicKey } from "../../src/crypto/ed25519.js";
import { signedBytes } from "../../src/crypto/signedBytes.js";
import type { RecipeDescriptor } from "../../src/registry/types.js";

export function listSigner() {
  const keys = generateKeyPairSync("ed25519");
  const publicKey = Uint8Array.from(rawPublicKey(keys.publicKey));
  const signer = `did:demos:agent:${Buffer.from(publicKey).toString("hex")}`;
  const sign = (bytes: Uint8Array) => ed25519Sign(bytes, keys.privateKey);
  const verify = (bytes: Uint8Array, value: Uint8Array, key: Uint8Array) =>
    ed25519Verify(bytes, value, publicKeyFromRaw(key));
  const recipe = (anchoring: RecipeDescriptor["governance"]["anchoring"] = "in-code", scheme = "did") =>
    signComponentArtifact<RecipeDescriptor>({
      recipeVersion: 1, scheme, defaultMethod: { kind: "self-signed" },
      defaultMaxAgeSec: 3600, parserRules: { format: "raw", matcher: "present" },
      retryClass: "permanent", availability: "live",
      governance: { proposedBy: signer, acceptedAt: 1, anchoring },
    }, "dacs-recipe:v1:", { algorithm: "ed25519", signer, sign });
  const signedList = (...entries: (RecipeDescriptor & { signature: ComponentSignature })[]) => {
    const bytes = signedBytes("dacs-x-recipe-list:v1:", contentHash({ entries }));
    const signature: ComponentSignature = {
      algorithm: "ed25519", signer, value: Buffer.from(sign(bytes)).toString("base64url"),
    };
    return { list: { entries, signature }, signerKey: { signer, publicKey }, verify };
  };
  return { recipe, signedList };
}
