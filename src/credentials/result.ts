import { types as nodeTypes } from "node:util";

import type { AttestationRef, VerifyResult } from "../artifacts/types.js";
import { isCanonicalDomainHostname } from "../identity/domainHost.js";
import { deepFreeze } from "../internal/deepFreeze.js";
import { isRecord } from "../internal/isRecord.js";
import type { DomainRecipeDescriptor } from "./recipes.js";
import { CREDENTIAL_REASONS, type CheckedCredential } from "./types.js";

const HEX_32 = /^[0-9a-f]{64}$/;
const DECISIONS = new Set(["pass", "fail", "indeterminate", "error"]);
const REASONS = new Set<string>(CREDENTIAL_REASONS);
const ANCHOR_KINDS = new Set(["storage-program", "ipfs", "https"]);

function isSafeTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isLiveDomainRecipe(recipe: unknown): recipe is Readonly<DomainRecipeDescriptor> {
  if (!isRecord(recipe) || nodeTypes.isProxy(recipe)) return false;
  if (recipe.availability !== "live") return false;
  if (recipe.scheme !== "domain") return false;
  if (
    typeof recipe.recipeVersion !== "number" ||
    !Number.isSafeInteger(recipe.recipeVersion) ||
    recipe.recipeVersion < 1
  ) {
    return false;
  }
  const method = recipe.defaultMethod;
  if (!isRecord(method) || nodeTypes.isProxy(method) || method.kind !== "demos-gcr-domain") {
    return false;
  }
  const governance = recipe.governance;
  if (!isRecord(governance) || nodeTypes.isProxy(governance)) return false;
  if (governance.deprecated === true) return false;
  return (
    governance.anchoring === "in-code" ||
    governance.anchoring === "single-signer" ||
    governance.anchoring === "multisig"
  );
}

function cloneValidAttestation(value: unknown): AttestationRef | null {
  if (!isRecord(value) || nodeTypes.isProxy(value)) return null;
  const anchor = value.anchor;
  if (!isRecord(anchor) || nodeTypes.isProxy(anchor)) return null;
  if (
    typeof anchor.kind !== "string" ||
    !ANCHOR_KINDS.has(anchor.kind) ||
    typeof anchor.locator !== "string" ||
    anchor.locator.length === 0
  ) {
    return null;
  }
  if (typeof value.contentHash !== "string" || !HEX_32.test(value.contentHash)) {
    return null;
  }
  if (value.signer !== undefined && (typeof value.signer !== "string" || value.signer.length === 0)) {
    return null;
  }
  return {
    anchor: {
      kind: anchor.kind as AttestationRef["anchor"]["kind"],
      locator: anchor.locator,
    },
    contentHash: value.contentHash,
    ...(value.signer !== undefined ? { signer: value.signer } : {}),
  };
}

/** The unsigned result document for a credential that a requirement names. Null for "claimed only",
 *  and for a check under a recipe whose signature isn't good or whose availability isn't `live`. */
export function verifyResultOf(
  read: CheckedCredential,
  recipe: Readonly<DomainRecipeDescriptor>,
  attestation: AttestationRef,
): Omit<VerifyResult, "signature"> | null {
  if (!isRecord(read) || nodeTypes.isProxy(read)) return null;
  if (read.standing !== "checked") return null;
  if (typeof read.claim !== "string" || !read.claim.startsWith("domain:")) return null;
  const host = read.claim.slice("domain:".length);
  if (!isCanonicalDomainHostname(host)) return null;

  if (!isLiveDomainRecipe(recipe)) return null;

  const rules = read.rules;
  if (!isRecord(rules) || nodeTypes.isProxy(rules)) return null;
  if (rules.source !== "in-code" && rules.source !== "signed") return null;
  if (rules.version !== recipe.recipeVersion) return null;
  if (typeof rules.signedBy !== "string" || !HEX_32.test(rules.signedBy)) return null;
  if (rules.source === "in-code" && recipe.governance.anchoring !== "in-code") {
    return null;
  }
  if (
    rules.source === "signed" &&
    recipe.governance.anchoring !== "single-signer" &&
    recipe.governance.anchoring !== "multisig"
  ) {
    return null;
  }

  if (typeof read.decision !== "string" || !DECISIONS.has(read.decision)) return null;
  if (typeof read.reason !== "string" || !REASONS.has(read.reason)) return null;
  if (!isSafeTimestamp(read.fetchedAt)) return null;

  let verifiedAt: number;
  if (read.verifiedAt === null) {
    verifiedAt = read.fetchedAt;
  } else if (isSafeTimestamp(read.verifiedAt)) {
    verifiedAt = read.verifiedAt;
  } else {
    return null;
  }

  if (read.validUntil !== null && !isSafeTimestamp(read.validUntil)) {
    return null;
  }

  const validAttestation = cloneValidAttestation(attestation);
  if (validAttestation === null) return null;

  return deepFreeze({
    resultVersion: "1" as const,
    scheme: "domain",
    identifier: host,
    recipeVersion: recipe.recipeVersion,
    method: "demos-gcr-domain" as const,
    decision: read.decision,
    reason: read.reason,
    attestation: validAttestation,
    fetchedAt: read.fetchedAt,
    verifiedAt,
    ...(read.validUntil !== null ? { validUntil: read.validUntil } : {}),
  });
}
