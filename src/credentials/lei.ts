import { tryNormalizeNfc } from "../canonical/combining.js";
import { types as nodeTypes } from "node:util";

import type { IdentityBundle, VerificationDecision } from "../artifacts/types.js";
import { deepFreeze } from "../internal/deepFreeze.js";
import { isRecord } from "../internal/isRecord.js";
import { formatFloorDuration } from "./ages.js";
import { formatUtcDate, isDisplayableTimestamp } from "./ownClaims.js";
import type { CredentialReadDeps, CredentialReadInput } from "./read.js";
import { usablePass } from "./saved.js";
import { LEI_REASONS, type LeiReason, type SavedPass } from "./types.js";

const LEI_CLAIM = /^lei:[0-9A-Z]{20}$/;
const STATUS_TEXT = /^[A-Z0-9_]{1,40}$/;
const LEI_REASON_SET = new Set<string>(LEI_REASONS);
const CURRENT_STATUSES = new Set(["ISSUED"]);
const NOT_CURRENT_STATUSES = new Set([
  "LAPSED",
  "RETIRED",
  "PENDING_TRANSFER",
  "PENDING_ARCHIVAL",
]);
const INVALID_STATUSES = new Set([
  "ANNULLED",
  "DUPLICATE",
  "MERGED",
  "CANCELLED",
]);
const NETWORK_READ_WARNING =
  "Read by the Demos network, not by us. Validators who agree to lie, or a false connection to the register, wouldn't show up here.";
const SIGNED_ANCHORING = new Set(["single-signer", "multisig"]);

export interface LeiRegisterData {
  readonly legalName: string | null;
  readonly registrationStatus: string | null;
  readonly jurisdiction: string | null;
}

export interface LeiCredential {
  readonly standing: "checked";
  readonly claim: string;
  readonly decision: VerificationDecision;
  readonly reason: LeiReason;
  readonly controlled: false;
  /** From the register. Null when the read gave none. */
  readonly register: Readonly<LeiRegisterData> | null;
  readonly fetchedAt: number;
  /** When the number was looked up. Its age counts from here. */
  readonly verifiedAt: number;
  /** `verifiedAt` plus the recipe's window. Null unless the result is a pass. */
  readonly validUntil: number | null;
  /** The limit of this purchase for an LEI, in seconds, and the last instant at which the pass counts in it. */
  readonly limitSec: number;
  readonly countsUntil: number | null;
  /** The purchase that looked it up. Another job than this one: a kept pass was used. */
  readonly readFor: string;
}

/** Structural subset of `RecipeDescriptor` accepted by `leiCredential`. */
export interface LeiRecipe {
  readonly recipeVersion: number;
  readonly scheme: string;
  readonly defaultMethod: { readonly kind: string };
  readonly defaultMaxAgeSec: number;
  readonly availability: string;
  readonly governance: {
    readonly anchoring: string;
    readonly deprecated?: boolean;
  };
  readonly negativeMatch?: boolean;
}

/** True only for a canonical `lei:` claim with 20 upper-case ASCII letters or digits and no parameters. */
export function isLeiClaim(value: unknown): value is string {
  return typeof value === "string" && LEI_CLAIM.test(value);
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function assertLeiClaim(claim: unknown): asserts claim is string {
  if (!isLeiClaim(claim)) {
    throw new TypeError("claim must be a canonical lei:<20 characters> reference");
  }
}

function assertLimitSec(limitSec: unknown): asserts limitSec is number {
  if (!isPositiveSafeInt(limitSec)) {
    throw new TypeError("limitSec must be a positive safe integer");
  }
}

function assertSide(side: unknown): asserts side is "seller" | "buyer" {
  if (side !== "seller" && side !== "buyer") {
    throw new TypeError("side must be 'seller' or 'buyer'");
  }
}

export function isUsableLeiRecipe(recipe: unknown): recipe is LeiRecipe {
  if (!isRecord(recipe) || nodeTypes.isProxy(recipe)) return false;
  if (recipe.scheme !== "lei") return false;
  if (!isRecord(recipe.defaultMethod) || nodeTypes.isProxy(recipe.defaultMethod)) return false;
  if (recipe.defaultMethod.kind !== "consensus-backed-proxy") return false;
  if (recipe.availability !== "live") return false;
  if (recipe.negativeMatch === true) return false;
  if (!isRecord(recipe.governance) || nodeTypes.isProxy(recipe.governance)) return false;
  if (!SIGNED_ANCHORING.has(String(recipe.governance.anchoring))) return false;
  if (recipe.governance.deprecated === true) return false;
  if (!isPositiveSafeInt(recipe.recipeVersion)) return false;
  if (!isPositiveSafeInt(recipe.defaultMaxAgeSec)) return false;
  return true;
}

function mapHttpStatus(status: number | null): VerificationDecision | null {
  if (
    status === null ||
    !Number.isSafeInteger(status) ||
    status < 100 ||
    status > 599
  ) {
    return "error";
  }
  if (status >= 200 && status < 300) return null;
  if (status === 404) return "fail";
  return "error";
}

function cleanText(value: unknown, normalizeNfc: boolean): string | null {
  if (typeof value !== "string") return null;
  const normalized = normalizeNfc ? tryNormalizeNfc(value) : value;
  if (normalized === null) return null;
  const trimmed = normalized.trim();
  if (trimmed.length === 0) return null;
  return trimmed;
}

function extractRegisterData(data: Readonly<Record<string, unknown>>): LeiRegisterData {
  return {
    legalName: cleanText(data.legalName, true),
    registrationStatus: cleanText(data.registrationStatus, false),
    jurisdiction: cleanText(data.jurisdiction, false),
  };
}

function displayStatus(status: string | null): string {
  return status !== null && STATUS_TEXT.test(status) ? status : "unknown";
}

function computePassDates(
  verifiedAt: number,
  defaultMaxAgeSec: number,
  limitSec: number,
): { validUntil: number; countsUntil: number } | null {
  const recipeWindowMs = defaultMaxAgeSec * 1_000;
  const limitMs = limitSec * 1_000;
  if (!Number.isSafeInteger(recipeWindowMs) || !Number.isSafeInteger(limitMs)) {
    return null;
  }
  const validUntil = verifiedAt + recipeWindowMs;
  const maxCountsUntil = verifiedAt + limitMs;
  if (!isDisplayableTimestamp(validUntil) || !isDisplayableTimestamp(maxCountsUntil)) {
    return null;
  }
  return {
    validUntil,
    countsUntil: Math.min(validUntil, maxCountsUntil),
  };
}

function checkedLei(
  claim: string,
  decision: VerificationDecision,
  reason: LeiReason,
  register: LeiRegisterData | null,
  fetchedAt: number,
  verifiedAt: number,
  validUntil: number | null,
  limitSec: number,
  countsUntil: number | null,
  readFor: string,
): LeiCredential {
  return deepFreeze({
    standing: "checked",
    claim,
    decision,
    reason,
    controlled: false,
    register,
    fetchedAt,
    verifiedAt,
    validUntil,
    limitSec,
    countsUntil,
    readFor,
  });
}

function hasValidPassDates(
  credential: LeiCredential,
  at: number,
): boolean {
  if (
    !isDisplayableTimestamp(credential.verifiedAt) ||
    !isDisplayableTimestamp(credential.validUntil) ||
    !isDisplayableTimestamp(credential.countsUntil) ||
    !isDisplayableTimestamp(credential.fetchedAt) ||
    !isDisplayableTimestamp(at) ||
    !isPositiveSafeInt(credential.limitSec)
  ) {
    return false;
  }
  const limitMs = credential.limitSec * 1_000;
  if (!Number.isSafeInteger(limitMs)) return false;
  const maxCountsUntil = credential.verifiedAt + limitMs;
  if (!Number.isSafeInteger(maxCountsUntil)) return false;
  return (
    credential.fetchedAt <= credential.verifiedAt &&
    credential.verifiedAt <= credential.validUntil &&
    credential.verifiedAt <= credential.countsUntil &&
    credential.countsUntil <= credential.validUntil &&
    credential.countsUntil <= maxCountsUntil
  );
}

/** The one LEI of a bundle, `"none"`, or `"several"`. */
export function leiOf(bundle: Readonly<IdentityBundle>): string | "none" | "several" {
  if (!isRecord(bundle) || nodeTypes.isProxy(bundle) || !Array.isArray(bundle.claims)) {
    return "none";
  }
  let found: string | null = null;
  for (const entry of bundle.claims) {
    if (!isRecord(entry) || nodeTypes.isProxy(entry)) continue;
    if (!isLeiClaim(entry.ref)) continue;
    if (found === null) {
      found = entry.ref;
    } else if (found !== entry.ref) {
      return "several";
    }
  }
  return found ?? "none";
}

/** The words for one LEI credential at one time. `side` is the party that presented it. */
export function leiWords(
  credential: LeiCredential,
  side: "seller" | "buyer",
  at: number,
): Readonly<{ words: string; detail: string }> {
  assertSide(side);
  if (
    !isRecord(credential) ||
    nodeTypes.isProxy(credential) ||
    credential.standing !== "checked" ||
    !isLeiClaim(credential.claim) ||
    credential.controlled !== false ||
    typeof credential.reason !== "string" ||
    !LEI_REASON_SET.has(credential.reason)
  ) {
    return Object.freeze({
      words: "Couldn't be checked now.",
      detail: NETWORK_READ_WARNING,
    });
  }

  const register =
    isRecord(credential.register) && !nodeTypes.isProxy(credential.register)
      ? credential.register
      : null;

  if (credential.decision === "pass") {
    if (credential.reason !== "current" || !hasValidPassDates(credential, at)) {
      return Object.freeze({
        words: "Couldn't be checked now.",
        detail: NETWORK_READ_WARNING,
      });
    }
    if (at > credential.validUntil! || at > credential.countsUntil!) {
      return Object.freeze({
        words: "Claimed only. It wasn't looked up.",
        detail: NETWORK_READ_WARNING,
      });
    }
    if (at < credential.verifiedAt) {
      return Object.freeze({
        words: "Couldn't be checked now.",
        detail: NETWORK_READ_WARNING,
      });
    }
    const lei = credential.claim.slice("lei:".length);
    const legalName = cleanText(register?.legalName, true) ?? "unknown legal name";
    const country = cleanText(register?.jurisdiction, false) ?? "unknown country";
    const readDate = formatUtcDate(credential.verifiedAt);
    const countsUntilDate = formatUtcDate(credential.countsUntil!);
    return Object.freeze({
      words: `Proven. The number ${lei} is current in the public company register, for ${legalName} (${country}), read on ${readDate}. This doesn't prove that the ${side} is that company.`,
      detail: `You accept checks up to ${formatFloorDuration(credential.limitSec)} old. This one counts until ${countsUntilDate}. If the entry changed since ${readDate}, it doesn't show here. ${NETWORK_READ_WARNING}`,
    });
  }

  if (credential.decision === "indeterminate" && credential.reason === "not-current") {
    const status = displayStatus(cleanText(register?.registrationStatus, false));
    return Object.freeze({
      words: `Couldn't be checked now. The number exists, but its entry isn't current (${status}).`,
      detail: NETWORK_READ_WARNING,
    });
  }

  if (credential.decision === "fail" && credential.reason === "invalid-or-replaced") {
    const status = displayStatus(cleanText(register?.registrationStatus, false));
    return Object.freeze({
      words: `Checked, and not right. The register says that this number is no longer valid (${status}).`,
      detail: NETWORK_READ_WARNING,
    });
  }

  if (credential.decision === "fail" && credential.reason === "not-in-register") {
    return Object.freeze({
      words: "Checked, and not right. The register doesn't have this number.",
      detail: NETWORK_READ_WARNING,
    });
  }

  if (credential.decision === "fail" && credential.reason === "status-unknown") {
    const status = displayStatus(cleanText(register?.registrationStatus, false));
    return Object.freeze({
      words: `Checked, and not right. The register returned a status this program doesn't know (${status}).`,
      detail: NETWORK_READ_WARNING,
    });
  }

  return Object.freeze({
    words: "Couldn't be checked now.",
    detail: NETWORK_READ_WARNING,
  });
}

/** Only a released signed rule can identify a saved lookup. No web request on a miss. */
export function savedLei(
  claim: string,
  recipeVersion: number | null,
  input: CredentialReadInput,
  deps: CredentialReadDeps,
): { pass: SavedPass; credential: LeiCredential } | null {
  if (recipeVersion === null) return null;
  const key = { checkedBy: input.checkedBy, claim, method: "consensus-backed-proxy" };
  try {
    const pass = usablePass(deps.savedPass(key), {
      ...key, recipeVersion, recipeSource: "signed", account: null, named: null,
      limitSec: input.limits.lei, at: input.evaluatedAt,
      // Even a display-only lookup needs a reference to its signed result.
      demanded: true,
    });
    return pass && { pass, credential: leiFromPass(pass, input.limits.lei) };
  } catch {
    // An unreadable row or an incomplete register answer supplies no evidence.
    return null;
  }
}

/** The credential for a kept pass that `usablePass` allows. Pure. */
export function leiFromPass(pass: SavedPass, limitSec: number): LeiCredential {
  assertLimitSec(limitSec);
  if (!isRecord(pass) || nodeTypes.isProxy(pass)) {
    throw new TypeError("pass must be a plain SavedPass object");
  }
  assertLeiClaim(pass.claim);
  if (pass.account !== null) {
    throw new TypeError("LEI saved pass must have account set to null");
  }
  if (pass.method !== "consensus-backed-proxy") {
    throw new TypeError("LEI saved pass must use consensus-backed-proxy");
  }
  if (
    !isDisplayableTimestamp(pass.fetchedAt) ||
    !isDisplayableTimestamp(pass.verifiedAt) ||
    !isDisplayableTimestamp(pass.validUntil) ||
    pass.fetchedAt > pass.verifiedAt ||
    pass.validUntil < pass.verifiedAt
  ) {
    throw new TypeError("LEI saved pass has invalid timestamps");
  }
  if (typeof pass.readFor !== "string" || pass.readFor.length === 0) {
    throw new TypeError("LEI saved pass must name readFor");
  }
  if (!isRecord(pass.data) || nodeTypes.isProxy(pass.data)) {
    throw new TypeError("LEI saved pass data must be an object");
  }
  if (Object.prototype.hasOwnProperty.call(pass.data, "errors")) {
    throw new TypeError("LEI saved pass data must not carry errors");
  }
  const register = extractRegisterData(pass.data);
  if (register.registrationStatus === null || !CURRENT_STATUSES.has(register.registrationStatus)) {
    throw new TypeError("LEI saved pass data must represent an ISSUED registration");
  }
  const limitMs = limitSec * 1_000;
  if (!Number.isSafeInteger(limitMs)) {
    throw new TypeError("limitSec overflows safe integer milliseconds");
  }
  const maxCountsUntil = pass.verifiedAt + limitMs;
  if (!isDisplayableTimestamp(maxCountsUntil)) {
    throw new TypeError("pass verifiedAt plus limitSec overflows displayable timestamp");
  }
  return checkedLei(
    pass.claim,
    "pass",
    "current",
    register,
    pass.fetchedAt,
    pass.verifiedAt,
    pass.validUntil,
    limitSec,
    Math.min(pass.validUntil, maxCountsUntil),
    pass.readFor,
  );
}

/** The credential for one finished LEI read. Pure. */
export function leiCredential(
  claim: string,
  outcome: {
    readonly decision: VerificationDecision;
    readonly status: number | null;
    readonly data: Readonly<Record<string, unknown>> | null;
    readonly provable: boolean;
    readonly fetchedAt: number;
    readonly verifiedAt: number;
    readonly readFor: string;
  },
  recipe: Readonly<LeiRecipe> | null,
  limitSec: number,
): LeiCredential {
  assertLeiClaim(claim);
  assertLimitSec(limitSec);
  if (!isRecord(outcome) || nodeTypes.isProxy(outcome)) {
    throw new TypeError("outcome must be an object");
  }
  if (
    !isDisplayableTimestamp(outcome.fetchedAt) ||
    !isDisplayableTimestamp(outcome.verifiedAt)
  ) {
    throw new TypeError("outcome timestamps must be displayable Unix milliseconds");
  }
  if (typeof outcome.readFor !== "string" || outcome.readFor.length === 0) {
    throw new TypeError("outcome.readFor must be a non-empty string");
  }

  if (!isUsableLeiRecipe(recipe)) {
    return checkedLei(
      claim,
      "error",
      "recipe-not-usable",
      null,
      outcome.fetchedAt,
      outcome.verifiedAt,
      null,
      limitSec,
      null,
      outcome.readFor,
    );
  }

  if (outcome.provable !== true) {
    return checkedLei(
      claim,
      "indeterminate",
      "read-not-provable",
      null,
      outcome.fetchedAt,
      outcome.verifiedAt,
      null,
      limitSec,
      null,
      outcome.readFor,
    );
  }

  const statusDecision = mapHttpStatus(outcome.status);
  if (statusDecision === "error") {
    return checkedLei(
      claim,
      "error",
      "register-unavailable",
      null,
      outcome.fetchedAt,
      outcome.verifiedAt,
      null,
      limitSec,
      null,
      outcome.readFor,
    );
  }
  if (statusDecision === "fail") {
    return checkedLei(
      claim,
      "fail",
      "not-in-register",
      null,
      outcome.fetchedAt,
      outcome.verifiedAt,
      null,
      limitSec,
      null,
      outcome.readFor,
    );
  }

  if (
    outcome.decision === "error" ||
    outcome.data === null ||
    !isRecord(outcome.data) ||
    nodeTypes.isProxy(outcome.data) ||
    Object.prototype.hasOwnProperty.call(outcome.data, "errors")
  ) {
    return checkedLei(
      claim,
      "error",
      "answer-unreadable",
      null,
      outcome.fetchedAt,
      outcome.verifiedAt,
      null,
      limitSec,
      null,
      outcome.readFor,
    );
  }

  const register = extractRegisterData(outcome.data);
  if (register.registrationStatus === null) {
    return checkedLei(
      claim,
      "error",
      "answer-unreadable",
      null,
      outcome.fetchedAt,
      outcome.verifiedAt,
      null,
      limitSec,
      null,
      outcome.readFor,
    );
  }

  if (NOT_CURRENT_STATUSES.has(register.registrationStatus)) {
    return checkedLei(
      claim,
      "indeterminate",
      "not-current",
      register,
      outcome.fetchedAt,
      outcome.verifiedAt,
      null,
      limitSec,
      null,
      outcome.readFor,
    );
  }

  if (INVALID_STATUSES.has(register.registrationStatus)) {
    return checkedLei(
      claim,
      "fail",
      "invalid-or-replaced",
      register,
      outcome.fetchedAt,
      outcome.verifiedAt,
      null,
      limitSec,
      null,
      outcome.readFor,
    );
  }

  if (CURRENT_STATUSES.has(register.registrationStatus)) {
    if (outcome.decision !== "pass") {
      return checkedLei(
        claim,
        "error",
        "answer-unreadable",
        null,
        outcome.fetchedAt,
        outcome.verifiedAt,
        null,
        limitSec,
        null,
        outcome.readFor,
      );
    }
    const dates = computePassDates(outcome.verifiedAt, recipe.defaultMaxAgeSec, limitSec);
    if (dates === null) {
      return checkedLei(
        claim,
        "error",
        "recipe-not-usable",
        null,
        outcome.fetchedAt,
        outcome.verifiedAt,
        null,
        limitSec,
        null,
        outcome.readFor,
      );
    }
    return checkedLei(
      claim,
      "pass",
      "current",
      register,
      outcome.fetchedAt,
      outcome.verifiedAt,
      dates.validUntil,
      limitSec,
      dates.countsUntil,
      outcome.readFor,
    );
  }

  return checkedLei(
    claim,
    "fail",
    "status-unknown",
    register,
    outcome.fetchedAt,
    outcome.verifiedAt,
    null,
    limitSec,
    null,
    outcome.readFor,
  );
}
