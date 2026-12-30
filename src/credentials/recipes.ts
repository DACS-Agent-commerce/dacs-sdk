import { types as nodeTypes } from "node:util";

import { isComponentSignature } from "../artifacts/signaturePredicates.js";
import type { ComponentSignature } from "../artifacts/types.js";
import { contentHash } from "../canonical/index.js";
import { ed25519Verify, publicKeyFromRaw } from "../crypto/ed25519Verify.js";
import { signedBytes } from "../crypto/signedBytes.js";
import { deepFreeze } from "../internal/deepFreeze.js";
import { isRecord } from "../internal/isRecord.js";

const HEX_32 = /^[0-9a-f]{64}$/;
const RECIPE_SEPARATOR = "dacs-recipe:v1:";

/** Who signed our own recipes: the public key, 64 lower-case hex digits, and one signature for each recipe.
 *  An input of the program, never a private key. `null` in its place: nobody has signed. */
export interface RecipeSigner {
  readonly key: string;
  readonly signatures: Readonly<{
    domain: ComponentSignature | null;
    lei: ComponentSignature | null;
  }>;
}

/** Structural subset of `RecipeDescriptor` for the domain recipe. */
export interface DomainRecipeDescriptor {
  readonly recipeVersion: number;
  readonly scheme: string;
  readonly defaultMethod: Readonly<{ readonly kind: string }>;
  readonly defaultMaxAgeSec: number;
  readonly parserRules: Readonly<{
    readonly format: "raw";
    readonly matcher: string;
  }>;
  readonly retryClass: "transient" | "permanent";
  readonly retryOnIndeterminate?: boolean;
  readonly retryBudget?: number;
  readonly availability:
    | "live"
    | "operator_gated"
    | "closed_data"
    | "bilateral"
    | "mocked"
    | "disabled"
    | "failed";
  readonly governance: Readonly<{
    readonly proposedBy: string;
    readonly acceptedAt: number;
    readonly anchoring: "in-code" | "single-signer" | "multisig";
    readonly supersedes?: number;
    readonly emergency?: Readonly<{
      readonly isEmergency: true;
      readonly failureObservation: string;
    }>;
    readonly deprecated?: boolean;
    readonly deprecationReason?: string;
  }>;
}

/** The rule that a domain check runs under. `signedBy` is the key whose signature was checked and is good,
 *  otherwise null. With null the recipe serves the screen only. */
export interface DomainRecipe {
  readonly source: "signed" | "in-code";
  readonly recipe: Readonly<DomainRecipeDescriptor>;
  readonly signedBy: string | null;
}

/** Our own recipes, marked `anchoring: "in-code"` (DACS-2 7.4.4 PA-1). Who signed them, with which public key,
 *  and the signatures are passed in as `RecipeSigner`; `null` while there is none. The signer isn't the registry
 *  steward. Without a signer whose signature is good, a demanded credential is refused (`recipe-not-usable`). */
export const IN_CODE_RECIPES: Readonly<{
  domain: Readonly<DomainRecipeDescriptor>;
}> = deepFreeze({
  domain: {
    recipeVersion: 1,
    scheme: "domain",
    defaultMethod: { kind: "demos-gcr-domain" },
    defaultMaxAgeSec: 31_536_000,
    parserRules: {
      format: "raw",
      matcher: "demos-gcr-domain",
    },
    retryClass: "transient",
    retryOnIndeterminate: false,
    retryBudget: 1,
    availability: "disabled",
    governance: {
      proposedBy: "did:demos:in-code",
      acceptedAt: 0,
      anchoring: "in-code",
    },
  },
});

function verifyRecipeSignature(
  recipe: Readonly<DomainRecipeDescriptor>,
  signer: RecipeSigner | null,
): string | null {
  if (signer === null || !isRecord(signer) || nodeTypes.isProxy(signer)) {
    return null;
  }
  const key = signer.key;
  if (typeof key !== "string" || !HEX_32.test(key)) {
    return null;
  }
  const signatures = signer.signatures;
  if (!isRecord(signatures) || nodeTypes.isProxy(signatures)) {
    return null;
  }
  const sig = signatures.domain;
  if (sig === null || !isComponentSignature(sig) || nodeTypes.isProxy(sig)) {
    return null;
  }
  if (sig.algorithm !== "ed25519" || sig.signer !== `did:demos:agent:${key}`) {
    return null;
  }
  try {
    const signatureBytes = Buffer.from(sig.value, "base64url");
    if (signatureBytes.length !== 64) return null;
    const payload = signedBytes(
      RECIPE_SEPARATOR,
      contentHash(recipe as unknown as Record<string, unknown>),
    );
    const publicKey = publicKeyFromRaw(Buffer.from(key, "hex"));
    return ed25519Verify(payload, signatureBytes, publicKey) ? key : null;
  } catch {
    return null;
  }
}

/** Our domain recipe with its signer. It checks the signature; one that isn't good counts as none. */
export function inCodeDomainRecipe(signer: RecipeSigner | null): DomainRecipe {
  const signedBy = verifyRecipeSignature(IN_CODE_RECIPES.domain, signer);
  return Object.freeze({
    source: "in-code" as const,
    recipe: IN_CODE_RECIPES.domain,
    signedBy,
  });
}

/** Said wherever a checked credential is shown in detail: the publishing phase (GOV-2) and who signed (GOV-1). */
export function recipePhaseSentence(signedBy: string | null): string {
  if (signedBy === null) {
    return "The rules for this check come with this program (in-code, phase PA-1). They weren't read from the public registry, and nobody has signed them yet.";
  }
  if (typeof signedBy !== "string" || !HEX_32.test(signedBy)) {
    throw new TypeError("signedBy must be 64 lower-case hex digits or null");
  }
  return `The rules for this check come with this program (in-code, phase PA-1), signed by ${signedBy}. They weren't read from the public registry.`;
}
