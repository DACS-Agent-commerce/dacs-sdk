import { types as nodeTypes } from "node:util";

import { isComponentSignature } from "../artifacts/signatures.js";
import type { ComponentSignature } from "../artifacts/types.js";
import { isExactJsonRecord } from "../artifacts/validators.js";
import { contentHash } from "../canonical/index.js";
import { signedBytes } from "../crypto/signedBytes.js";
import { DacsError } from "../errors.js";
import { isCanonicalClaimReference } from "../identity/claimReference.js";
import { deepFreeze } from "../internal/deepFreeze.js";
import {
  exactOwnDataKeys,
  validateRecipeRegistryEntryGraph,
  verifyStewardRecipe,
  type RecipeRegistrySelectionProvider,
} from "./recipeSelection.js";
import { isRecipeDescriptor } from "./resolve.js";
import type { RecipeDescriptor } from "./types.js";

interface SignedList {
  entries: (RecipeDescriptor & { signature: ComponentSignature })[];
  signature: ComponentSignature;
}

declare const authenticatedList: unique symbol;

export interface InCodeRecipeSnapshot {
  readonly kind: "in-code";
  readonly list: Readonly<SignedList>;
  readonly [authenticatedList]: true;
}

const snapshots = new WeakSet<object>();

/** @internal A copy must be authenticated again. */
export function isInCodeRecipeSnapshot(value: unknown): value is InCodeRecipeSnapshot {
  return typeof value === "object" && value !== null && snapshots.has(value);
}

/**
 * PA-1 only. The list signature covers the ordered signed entries, including
 * their RA-1 signatures, under the local SIG-4 domain dacs-x-recipe-list:v1:.
 * Both the signer claim and the Ed25519 key come from the caller.
 */
export async function authenticateInCodeRecipeSnapshot(input: {
  list: SignedList;
  signerKey: { signer: string; publicKey: Uint8Array };
  verify: RecipeRegistrySelectionProvider["verify"];
}): Promise<InCodeRecipeSnapshot> {
  if (!exactOwnDataKeys(input, ["list", "signerKey", "verify"]) ||
      !exactOwnDataKeys(input.signerKey, ["signer", "publicKey"])) {
    throw new DacsError("in-code recipe list requires a signer, public key and verifier");
  }
  const { signerKey: { signer, publicKey }, verify } = input;
  if (!isCanonicalClaimReference(signer) || nodeTypes.isProxy(publicKey) ||
      !(publicKey instanceof Uint8Array) || Object.getPrototypeOf(publicKey) !== Uint8Array.prototype ||
      Object.getPrototypeOf(publicKey.buffer) !== ArrayBuffer.prototype || publicKey.byteLength !== 32 ||
      Reflect.ownKeys(publicKey).some((key, index) => key !== String(index)) ||
      typeof verify !== "function" || nodeTypes.isProxy(verify)) {
    throw new DacsError("in-code recipe signing authority is malformed");
  }
  const key = Uint8Array.from(publicKey);
  if (!isExactJsonRecord(input.list) || !exactOwnDataKeys(input.list, ["entries", "signature"])) {
    throw new DacsError("in-code recipe list must be a closed signed document");
  }
  const list = deepFreeze(structuredClone(input.list));
  const { entries, signature } = list;
  if (!Array.isArray(entries) || entries.length === 0 ||
      !exactOwnDataKeys(signature, ["algorithm", "signer", "value"]) ||
      !isComponentSignature(signature) || signature.signer !== signer ||
      signature.algorithm !== "ed25519" || signature.value.length !== 86) {
    throw new DacsError("in-code recipe list or signer is invalid");
  }
  for (const recipe of entries) {
    if (!isExactJsonRecord(recipe) || !isRecipeDescriptor(recipe) ||
        recipe.governance.anchoring !== "in-code" || recipe.signature.value.length !== 86) {
      throw new DacsError("in-code recipe list contains an invalid entry or anchoring phase");
    }
  }
  validateRecipeRegistryEntryGraph(entries.map((recipe) => ({ recipe })));
  const bytes = signedBytes("dacs-x-recipe-list:v1:", contentHash({ entries }));
  if (await verify(bytes, Buffer.from(signature.value, "base64url"), key.slice()) !== true) {
    throw new DacsError("in-code recipe list signature is not valid");
  }
  for (const recipe of entries) {
    await verifyStewardRecipe(recipe, {
      stewardSigner: signer,
      stewardPublicKey: key,
      verify: (payload, value, authority) => verify(payload, value, authority),
    });
  }
  const snapshot = Object.freeze({ kind: "in-code", list }) as InCodeRecipeSnapshot;
  snapshots.add(snapshot);
  return snapshot;
}
