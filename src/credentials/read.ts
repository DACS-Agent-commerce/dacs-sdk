import { isDeepStrictEqual, types as nodeTypes } from "node:util";

import type { ClaimRequirement, IdentityBundle, VerificationDecision } from "../artifacts/types.js";
import { identityBundleHash } from "../identity/bundle.js";
import {
  verifyDemosGcrDomainClaims,
  type DemosGcrDomainVerification,
  type DemosGcrResolution,
  type DomainClaimDiagnostic,
} from "../identity/domainClaimVerification.js";
import {
  canonicalizeNativeDomainHostname,
  isCanonicalDomainHostname,
} from "../identity/domainHost.js";
import { deepFreeze } from "../internal/deepFreeze.js";
import { isRecord } from "../internal/isRecord.js";
import { readListedSocialLinks } from "./identityRecord.js";
import { isLeiClaim, savedLei } from "./lei.js";
import { demandedLei, lookupLei, type LeiRegistry } from "./leiLookup.js";
import { isDisplayableTimestamp } from "./ownClaims.js";
import { inCodeDomainRecipe, type DomainRecipe } from "./recipes.js";
import { RELEASE_RECIPES } from "./requirement.js";
import { credentialAt, usablePass } from "./saved.js";
import type {
  AgeLimits,
  CheckedCredential,
  ClaimedCredential,
  Credential,
  CredentialRead,
  CredentialReason,
  NodeNote,
  SavedPass,
} from "./types.js";

/** At most this many domains of one bundle are checked. */
export const MAX_DOMAINS = 4;

const HEX_32 = /^[0-9a-f]{64}$/;
const AGENT_DID = /^did:demos:agent:[0-9a-f]{64}$/;
const SOCIAL_REF = /^cci-web2:(twitter|github|discord|telegram):/;

export interface CredentialReadInput {
  readonly jobId: string;
  /** This program's own identity, the one that a signed result would carry. */
  readonly checkedBy: string;
  /** The accepted bundle, exactly as it was saved. */
  readonly bundle: Readonly<IdentityBundle>;
  /** The Ed25519 key that proved control of the presented identity, 64 lower-case hex digits. */
  readonly signedBy: string;
  /** The method that the requirement names for a domain, or null. */
  readonly requiredDomainMethod: string | null;
  /** The LEI member selected by this side's saved requirement. Omitted when not demanded. */
  readonly requiredLei?: Readonly<ClaimRequirement> | null;
  /** The limits saved with this purchase. For a demanded domain the member's own `maxAge`. */
  readonly limits: AgeLimits;
  /** This purchase's saved answer when only passes that have run out are to be read. Null at the check. */
  readonly earlier: CredentialRead | null;
  readonly evaluatedAt: number;
  /** Whether this party accepts `in-code` recipes when a domain is demanded (GOV-3). */
  readonly acceptInCode: boolean;
}

/**
 * External dependencies for reading credentials.
 * Both `listedLinks` and `provenLink` must settle on their own within the caller's deadline;
 * this reader imposes no timeout and waits indefinitely if a returned promise never settles.
 * When `listedLinks` rejects or returns an unreadable, cut, error, wrong-type, or wrong-account
 * answer, social entries stay `claimed` with `note: "not-read"`.
 * When `provenLink` rejects, the domain entry becomes `indeterminate` with `reason: "record-unavailable"`.
 */
export interface CredentialReadDeps {
  /** One node's list of this account's links, unproven. Must settle on its own.
   *  Rejects when no node answered (mapped to `note: "not-read"`). */
  readonly listedLinks: (account: string) => Promise<unknown>;
  /** The proven record behind one link. Must settle on its own.
   *  Rejects when the link could not be fetched (mapped to `indeterminate`, `record-unavailable`). */
  readonly provenLink: (source: {
    txHash: string;
    blockNumber: number;
  }) => Promise<DemosGcrResolution>;
  /** The kept pass for this program, claim and method, or null. Reads this installation's own table. */
  readonly savedPass: (key: {
    checkedBy: string;
    claim: string;
    method: string;
  }) => SavedPass | null;
  readonly domainRecipe: DomainRecipe;
  readonly leiRegistry?: LeiRegistry;
}

export interface CredentialAnswer {
  /** Saved with the purchase. */
  readonly read: CredentialRead;
  /** New passes to keep for later purchases, saved in the same commit as `read`. */
  readonly keep: readonly SavedPass[];
  /** Kept passes that this reading has proven wrong; deleted in the same commit. */
  readonly drop: readonly { readonly claim: string; readonly method: string }[];
  /** The kept passes that this answer uses, so a new record can name their signed results. */
  readonly reused: readonly SavedPass[];
}

type DomainEntry = {
  readonly kind: "domain";
  readonly claim: string;
  readonly canonical: string | null;
  hasMetadata: boolean;
  metadata: Record<string, unknown> | undefined;
  metadataConflict: boolean;
  noncanonicalSpelling: boolean;
};

type SocialEntry = {
  readonly kind: "social";
  readonly claim: string;
};

type LeiEntry = {
  readonly kind: "lei";
  readonly claim: string;
};

type SortedEntry = DomainEntry | SocialEntry | LeiEntry;

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isSafeUint(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function assertValidInput(input: CredentialReadInput): void {
  if (!isRecord(input) || nodeTypes.isProxy(input)) throw new TypeError("input must be a plain object");
  if (typeof input.jobId !== "string" || input.jobId.length === 0 || input.jobId.trim() !== input.jobId) {
    throw new TypeError("jobId must be a non-empty string");
  }
  if (typeof input.checkedBy !== "string" || !AGENT_DID.test(input.checkedBy)) {
    throw new TypeError("checkedBy must be a canonical did:demos:agent:<key>");
  }
  if (typeof input.signedBy !== "string" || !HEX_32.test(input.signedBy)) {
    throw new TypeError("signedBy must be 64 lower-case hex digits");
  }
  if (input.requiredDomainMethod !== null && (typeof input.requiredDomainMethod !== "string" || input.requiredDomainMethod.length === 0)) {
    throw new TypeError("requiredDomainMethod must be a non-empty string or null");
  }
  if (typeof input.acceptInCode !== "boolean") {
    throw new TypeError("acceptInCode must be a boolean");
  }
  if (!isRecord(input.limits) || nodeTypes.isProxy(input.limits) || !isPositiveSafeInt(input.limits.domain) || !isPositiveSafeInt(input.limits.lei)) {
    throw new TypeError("limits must contain positive safe integer seconds");
  }
  if (!isDisplayableTimestamp(input.evaluatedAt)) throw new TypeError("evaluatedAt must be a valid Unix timestamp in milliseconds");
  if (!isRecord(input.bundle) || nodeTypes.isProxy(input.bundle) || !Array.isArray(input.bundle.claims)) {
    throw new TypeError("bundle must be an object with a claims array");
  }
}

function hashBundle(input: CredentialReadInput): string {
  try {
    return identityBundleHash(input.bundle);
  } catch {
    throw new TypeError("bundle cannot be hashed");
  }
}

function canonicalDomainOf(ref: string): string | null {
  if (ref.startsWith("domain:")) {
    const host = ref.slice("domain:".length);
    const canonical = isCanonicalDomainHostname(host)
      ? host
      : canonicalizeNativeDomainHostname(host);
    return canonical === null ? null : `domain:${canonical}`;
  }
  if (ref.startsWith("web2:domain:")) {
    const canonical = canonicalizeNativeDomainHostname(ref.slice("web2:domain:".length));
    return canonical === null ? null : `domain:${canonical}`;
  }
  if (/^(?:domain|web2:domain):/i.test(ref)) {
    const colon = ref.toLowerCase().startsWith("web2:domain:")
      ? "web2:domain:".length
      : "domain:".length;
    const canonical = canonicalizeNativeDomainHostname(ref.slice(colon));
    return canonical === null ? null : `domain:${canonical}`;
  }
  return null;
}

function isDomainRef(ref: string): boolean {
  return /^(?:domain|web2:domain):/i.test(ref);
}

function isNonCanonicalDomainSpelling(ref: string): boolean {
  if (ref.startsWith("domain:")) {
    return !isCanonicalDomainHostname(ref.slice("domain:".length));
  }
  if (ref.startsWith("web2:domain:")) {
    return canonicalizeNativeDomainHostname(ref.slice("web2:domain:".length)) === null;
  }
  return true;
}

function sortBundleClaims(bundle: Readonly<IdentityBundle>): {
  entries: SortedEntry[];
  notGiven: CredentialRead["notGiven"];
} {
  const entries: SortedEntry[] = [];
  const domainsByCanonical = new Map<string, DomainEntry>();
  const seenSocial = new Set<string>();
  let hasDomain = false;
  let hasSocial = false;
  let hasLei = false;

  for (const claim of bundle.claims) {
    if (!isRecord(claim) || typeof claim.ref !== "string") continue;
    const ref = claim.ref;
    if (isDomainRef(ref)) {
      hasDomain = true;
      const canonical = canonicalDomainOf(ref);
      const claimMeta = isRecord(claim.metadata) ? claim.metadata : undefined;
      const hasMetaEntry =
        claimMeta !== undefined &&
        Object.prototype.hasOwnProperty.call(claimMeta, "demosGcrDomain") &&
        claimMeta.demosGcrDomain !== undefined;
      const rawMeta =
        hasMetaEntry && isRecord(claimMeta.demosGcrDomain)
          ? claimMeta.demosGcrDomain
          : undefined;
      const malformedMeta = hasMetaEntry && rawMeta === undefined;
      const noncanonicalSpelling = isNonCanonicalDomainSpelling(ref);
      if (canonical === null) {
        entries.push({
          kind: "domain",
          claim: ref,
          canonical: null,
          hasMetadata: rawMeta !== undefined,
          metadata: rawMeta,
          metadataConflict: malformedMeta,
          noncanonicalSpelling: true,
        });
        continue;
      }
      const existing = domainsByCanonical.get(canonical);
      if (existing === undefined) {
        const entry: DomainEntry = {
          kind: "domain",
          claim: canonical,
          canonical,
          hasMetadata: rawMeta !== undefined,
          metadata: rawMeta,
          metadataConflict: malformedMeta,
          noncanonicalSpelling,
        };
        domainsByCanonical.set(canonical, entry);
        entries.push(entry);
      } else {
        if (noncanonicalSpelling) {
          existing.noncanonicalSpelling = true;
        }
        if (malformedMeta) {
          existing.metadataConflict = true;
        } else if (rawMeta !== undefined) {
          if (!existing.hasMetadata) {
            existing.hasMetadata = true;
            existing.metadata = rawMeta;
          } else if (!isDeepStrictEqual(existing.metadata, rawMeta)) {
            existing.metadataConflict = true;
          }
        }
      }
    } else if (SOCIAL_REF.test(ref)) {
      hasSocial = true;
      if (!seenSocial.has(ref)) {
        seenSocial.add(ref);
        entries.push({ kind: "social", claim: ref });
      }
    } else if (!hasLei && isLeiClaim(ref)) {
      hasLei = true;
      entries.push({ kind: "lei", claim: ref });
    }
  }

  const notGiven: ("domain" | "social" | "lei")[] = [];
  if (!hasDomain) notGiven.push("domain");
  if (!hasSocial) notGiven.push("social");
  if (!hasLei) notGiven.push("lei");
  return { entries, notGiven };
}

function rulesFromRecipe(domainRecipe: DomainRecipe): CheckedCredential["rules"] {
  const source =
    domainRecipe.source === "signed" || domainRecipe.source === "in-code"
      ? domainRecipe.source
      : "in-code";
  const version = isPositiveSafeInt(domainRecipe.recipe.recipeVersion)
    ? domainRecipe.recipe.recipeVersion
    : 1;
  const signedBy =
    typeof domainRecipe.signedBy === "string" && HEX_32.test(domainRecipe.signedBy)
      ? domainRecipe.signedBy
      : null;
  return { source, version, signedBy };
}

function isRecipeUsableForDemand(
  domainRecipe: DomainRecipe,
  acceptInCode: boolean,
): boolean {
  const recipe = domainRecipe.recipe;
  if (domainRecipe.source !== "in-code" && domainRecipe.source !== "signed") {
    return false;
  }
  if (domainRecipe.source === "in-code" && !acceptInCode) return false;
  if (typeof domainRecipe.signedBy !== "string" || !HEX_32.test(domainRecipe.signedBy)) {
    return false;
  }
  if (recipe.scheme !== "domain") return false;
  if (!isRecord(recipe.defaultMethod) || recipe.defaultMethod.kind !== "demos-gcr-domain") {
    return false;
  }
  if (recipe.availability !== "live") return false;
  if (!isPositiveSafeInt(recipe.recipeVersion) || !isSafeUint(recipe.defaultMaxAgeSec)) {
    return false;
  }
  const governance = recipe.governance;
  if (!isRecord(governance) || governance.deprecated === true) return false;
  if (domainRecipe.source === "in-code" && governance.anchoring !== "in-code") {
    return false;
  }
  if (
    domainRecipe.source === "signed" &&
    governance.anchoring !== "single-signer" &&
    governance.anchoring !== "multisig"
  ) {
    return false;
  }
  return true;
}

function computeCountsUntil(
  verifiedAt: number,
  validUntil: number,
  limitSec: number,
): number | null {
  const limitMs = limitSec * 1_000;
  if (!Number.isSafeInteger(limitMs)) return null;
  const byLimit = verifiedAt + limitMs;
  if (!Number.isSafeInteger(byLimit)) return null;
  return Math.min(validUntil, byLimit);
}

function mapDiagnosticReason(
  code: DomainClaimDiagnostic["code"],
  linkNote: "none" | "no-longer-recorded" | "record-not-provable" | "rejected",
): CredentialReason {
  switch (code) {
    case "authenticated":
      return "authenticated";
    case "source-unavailable":
      if (linkNote === "no-longer-recorded") return "no-longer-recorded";
      if (linkNote === "record-not-provable") return "record-not-provable";
      return "record-unavailable";
    case "source-authentication-incomplete":
    case "writer-authorization-unavailable":
    case "validation-profile-unavailable":
      return "record-not-provable";
    case "source-record-mismatch":
    case "writer-authorization-mismatch":
      return "record-differs";
    case "validation-profile-mismatch":
    case "registration-proof-invalid":
      return "other-validation-rule";
    case "presentation-control-mismatch":
      return "other-account";
    case "persistent-evidence-expired":
      return "proof-out-of-date";
    case "current-domain-noncanonical":
    case "legacy-alias-forbidden":
    case "verification-method-mismatch":
    case "domain-reference-malformed":
    case "source-malformed":
    case "artifact-invalid":
    case "artifact-indeterminate":
    case "artifact-error":
    case "artifact-authentication-malformed":
    case "artifact-malformed":
    case "writer-authorization-malformed":
      return "claim-malformed";
    case "reported-result-malformed":
    case "reported-result-mismatch":
    case "presented-by-mismatch":
    case "presentation-control-indeterminate":
      return "check-failed";
    default:
      return "check-failed";
  }
}

function buildChecked(
  claim: string,
  decision: VerificationDecision,
  reason: CredentialReason,
  limitSec: number,
  fetchedAt: number,
  readFor: string,
  rules: CheckedCredential["rules"],
  extra?: { controlled?: boolean; method?: string; verifiedAt?: number | null; validUntil?: number | null; countsUntil?: number | null },
): CheckedCredential {
  return {
    standing: "checked", claim, decision, reason,
    controlled: extra?.controlled ?? false,
    ...(extra?.method === undefined ? {} : { method: extra.method }),
    verifiedAt: extra?.verifiedAt ?? null,
    validUntil: extra?.validUntil ?? null,
    limitSec,
    countsUntil: extra?.countsUntil ?? null,
    fetchedAt, readFor, rules,
  };
}

function readActiveEarlier(
  earlier: CredentialRead | null,
  jobId: string,
  bundleHash: string,
): {
  byClaim: Map<string, Credential>;
  expiredReused: Set<string>;
} | null {
  if (
    earlier === null ||
    !isRecord(earlier) ||
    nodeTypes.isProxy(earlier) ||
    earlier.jobId !== jobId ||
    earlier.bundleHash !== bundleHash ||
    !Array.isArray(earlier.credentials)
  ) {
    return null;
  }
  const byClaim = new Map<string, Credential>();
  for (const credential of earlier.credentials) {
    if (isRecord(credential) && typeof credential.claim === "string") {
      byClaim.set(credential.claim, credential as unknown as Credential);
    }
  }
  return { byClaim, expiredReused: new Set<string>() };
}

/** The claims whose reused pass has run out at `at` and whose source wasn't read in this purchase. Pure. */
export function runOut(read: CredentialRead, at: number): readonly string[] {
  if (
    !isRecord(read) ||
    nodeTypes.isProxy(read) ||
    typeof read.jobId !== "string" ||
    !Array.isArray(read.credentials) ||
    !isDisplayableTimestamp(at)
  ) {
    return Object.freeze([]);
  }
  const expired: string[] = [];
  const seen = new Set<string>();
  for (const credential of read.credentials) {
    if (!isRecord(credential) || nodeTypes.isProxy(credential)) continue;
    if (credential.standing !== "checked") continue;
    if (typeof credential.claim !== "string" || seen.has(credential.claim)) continue;
    if (credential.readFor === read.jobId) continue;
    if (credential.decision !== "pass") continue;
    if (typeof credential.reason !== "string") continue;
    const validUntil = typeof credential.validUntil === "number" ? credential.validUntil : null;
    const countsUntil = typeof credential.countsUntil === "number" ? credential.countsUntil : null;
    const standing = credentialAt(
      {
        decision: credential.decision,
        reason: credential.reason,
        validUntil,
        countsUntil,
      },
      at,
    );
    if (standing.decision !== "pass") {
      seen.add(credential.claim);
      expired.push(credential.claim);
    }
  }
  return Object.freeze(expired);
}

/** A read that broke off. Social accounts have only a listing note. No cache changes are justified. */
export function indeterminateCredentials(input: CredentialReadInput, domainRecipe = inCodeDomainRecipe(null)): CredentialAnswer {
  assertValidInput(input);
  const bundleHash = hashBundle(input);
  const { entries, notGiven } = sortBundleClaims(input.bundle);
  const { jobId, evaluatedAt: judgedAt, limits } = input;
  const rules = rulesFromRecipe(domainRecipe);
  const wantedLei = demandedLei(input);
  const credentials = entries.map(({ kind, claim }): Credential => {
    if (kind === "social") return { standing: "claimed", claim, note: "not-read" };
    if (kind === "lei") {
      if (claim !== wantedLei) return { standing: "claimed", claim, note: "not-read" };
      return { standing: "checked", claim, decision: "indeterminate", reason: "register-unavailable", controlled: false,
        register: null, fetchedAt: judgedAt, verifiedAt: judgedAt, validUntil: null, limitSec: limits.lei, countsUntil: null, readFor: jobId };
    }
    return buildChecked(claim, "indeterminate", "record-unavailable", limits.domain, judgedAt, jobId, rules);
  });
  return deepFreeze({ read: { jobId, bundleHash, credentials, notGiven, judgedAt }, keep: [], drop: [], reused: [] });
}

/** One answer for each domain and linked account of an accepted bundle. It never throws on parsed input. */
export async function readCredentials(
  input: CredentialReadInput,
  deps: CredentialReadDeps,
): Promise<CredentialAnswer> {
  assertValidInput(input);
  if (
    !isRecord(deps) || nodeTypes.isProxy(deps) ||
    typeof deps.listedLinks !== "function" || typeof deps.provenLink !== "function" ||
    typeof deps.savedPass !== "function" || !isRecord(deps.domainRecipe) || !isRecord(deps.domainRecipe.recipe)
  ) {
    throw new TypeError("deps must provide listedLinks, provenLink, savedPass and domainRecipe");
  }
  const bundleHash = hashBundle(input);
  const { entries, notGiven } = sortBundleClaims(input.bundle);
  const activeEarlier = readActiveEarlier(input.earlier, input.jobId, bundleHash);
  if (activeEarlier !== null && input.earlier !== null) {
    for (const claim of runOut(input.earlier, input.evaluatedAt)) {
      activeEarlier.expiredReused.add(claim);
    }
  }

  const demanded = input.requiredDomainMethod !== null;
  const wantedLei = demandedLei(input);
  const acceptInCode = input.acceptInCode;
  const rules = rulesFromRecipe(deps.domainRecipe);
  const recipe = deps.domainRecipe.recipe;
  const recipeWindowValid =
    isPositiveSafeInt(recipe.recipeVersion) && isSafeUint(recipe.defaultMaxAgeSec);

  const keep: SavedPass[] = [];
  const drop: { claim: string; method: string }[] = [];
  const reused: SavedPass[] = [];
  const credentials: Credential[] = [];

  const socialClaimsToRead: string[] = [];
  for (const entry of entries) {
    if (entry.kind === "social" && !(activeEarlier?.byClaim.has(entry.claim))) {
      socialClaimsToRead.push(entry.claim);
    }
  }

  let listedSocial: ReadonlySet<string> | null = null;
  if (socialClaimsToRead.length > 0) {
    try {
      const rawList = await deps.listedLinks(input.signedBy);
      listedSocial = readListedSocialLinks(input.signedBy, rawList);
    } catch {
      listedSocial = null;
    }
  }

  let checkedDomainCount = 0;

  for (const entry of entries) {
    if (entry.kind === "lei") {
      if (entry.claim === wantedLei) {
        // Only a new read or a qualified saved pass answers a demand, never an earlier screen answer.
        credentials.push(await lookupLei(entry.claim, input, deps, keep, reused));
        continue;
      }
      const prior = activeEarlier?.byClaim.get(entry.claim);
      const kept = prior ? null : savedLei(entry.claim, RELEASE_RECIPES.lei, input, deps);
      if (kept) reused.push(kept.pass);
      const previous = prior && !activeEarlier?.expiredReused.has(entry.claim) ? prior : null;
      credentials.push(previous ?? kept?.credential ?? { standing: "claimed", claim: entry.claim, note: "not-read" });
      continue;
    }

    if (entry.kind === "social") {
      const earlierCredential = activeEarlier?.byClaim.get(entry.claim);
      if (earlierCredential && earlierCredential.standing === "claimed") {
        credentials.push(earlierCredential);
        continue;
      }
      const note: NodeNote =
        listedSocial === null
          ? "not-read"
          : listedSocial.has(entry.claim)
            ? "listed"
            : "not-listed";
      const claimed: ClaimedCredential = {
        standing: "claimed",
        claim: entry.claim,
        note,
      };
      credentials.push(claimed);
      continue;
    }

    // Domain entry.
    if (!entry.hasMetadata && !demanded) {
      credentials.push({
        standing: "claimed",
        claim: entry.claim,
        note: "not-read",
      });
      continue;
    }

    if (checkedDomainCount >= MAX_DOMAINS) {
      credentials.push(buildChecked(entry.claim, "error", "too-many-claims", input.limits.domain, input.evaluatedAt, input.jobId, rules));
      continue;
    }
    checkedDomainCount += 1;

    if (entry.canonical === null) {
      credentials.push(buildChecked(entry.claim, "error", "claim-malformed", input.limits.domain, input.evaluatedAt, input.jobId, rules));
      continue;
    }

    if (entry.noncanonicalSpelling) {
      credentials.push(buildChecked(entry.canonical, "fail", "claim-malformed", input.limits.domain, input.evaluatedAt, input.jobId, rules));
      continue;
    }

    const earlierCredential = activeEarlier?.byClaim.get(entry.canonical);
    if (earlierCredential?.standing === "checked" && !activeEarlier!.expiredReused.has(entry.canonical)) {
      credentials.push(earlierCredential);
      continue;
    }

    if ((demanded && input.requiredDomainMethod !== "demos-gcr-domain") || (demanded && !isRecipeUsableForDemand(deps.domainRecipe, acceptInCode)) || !recipeWindowValid) {
      credentials.push(buildChecked(entry.canonical, "error", "recipe-not-usable", input.limits.domain, input.evaluatedAt, input.jobId, rules));
      continue;
    }

    let rawSaved: SavedPass | null;
    try {
      rawSaved = deps.savedPass({ checkedBy: input.checkedBy, claim: entry.canonical, method: "demos-gcr-domain" });
    } catch {
      rawSaved = null;
    }

    const skipSaved = activeEarlier?.expiredReused.has(entry.canonical) ?? false;
    if (!skipSaved && rawSaved !== null && entry.hasMetadata && !entry.metadataConflict && entry.metadata) {
      const candidate = usablePass(rawSaved, {
        checkedBy: input.checkedBy,
        claim: entry.canonical,
        method: "demos-gcr-domain",
        recipeVersion: recipe.recipeVersion,
        recipeSource: rules.source,
        account: input.signedBy,
        named: entry.metadata,
        limitSec: input.limits.domain,
        demanded,
        at: input.evaluatedAt,
      });
      if (candidate !== null) {
        const countsUntil = computeCountsUntil(candidate.verifiedAt, candidate.validUntil, input.limits.domain);
        reused.push(candidate);
        credentials.push(
          buildChecked(entry.canonical, "pass", "authenticated", input.limits.domain, candidate.fetchedAt, candidate.readFor, rules, {
            controlled: true,
            method: candidate.method,
            verifiedAt: candidate.verifiedAt,
            validUntil: candidate.validUntil,
            countsUntil,
          }),
        );
        continue;
      }
    }

    let linkNote: "none" | "no-longer-recorded" | "record-not-provable" | "rejected" = "none";
    let provenLinkCalled = false;
    let provenAccount: string | null = null;
    const method = "demos-gcr-domain";
    let verification: DemosGcrDomainVerification;
    try {
      verification = await verifyDemosGcrDomainClaims(
        input.bundle as unknown as Parameters<typeof verifyDemosGcrDomainClaims>[0],
        {
          selectedClaim: entry.canonical,
          requiredMethod: method,
          recipeDefaultMaxAgeSec: recipe.defaultMaxAgeSec,
          evaluatedAt: input.evaluatedAt,
          authenticateArtifact: () => ({
            status: "authenticated",
            profile: "historical-domain-alias",
            signingPublicKey: input.signedBy,
            contentHash: bundleHash,
          }),
          resolveGcr: async (source) => {
            provenLinkCalled = true;
            try {
              const resolved = await deps.provenLink({ txHash: source.txHash, blockNumber: source.blockNumber });
              if (resolved && typeof resolved === "object") {
                if (resolved.status === "indeterminate") {
                  if (resolved.reason === "no-longer-recorded") linkNote = "no-longer-recorded";
                  else if (resolved.reason === "record-not-provable") linkNote = "record-not-provable";
                } else if (resolved.status === "authenticated" && isRecord(resolved.record) && typeof resolved.record.account === "string" && HEX_32.test(resolved.record.account)) {
                  provenAccount = resolved.record.account;
                }
              }
              return resolved;
            } catch (error) {
              linkNote = "rejected";
              throw error;
            }
          },
        },
      );
    } catch {
      credentials.push(buildChecked(entry.canonical, "error", "check-failed", input.limits.domain, input.evaluatedAt, input.jobId, rules));
      continue;
    }

    const reason =
      !provenLinkCalled && verification.diagnostic.code === "source-record-mismatch"
        ? "claim-malformed"
        : mapDiagnosticReason(verification.diagnostic.code, linkNote);
    if (verification.verdict === "pass" && verification.data?.demosGcrDomain) {
      const record = verification.data.demosGcrDomain;
      const verifiedAt = record.recordedAt;
      if (verifiedAt > input.evaluatedAt) {
        credentials.push(
          buildChecked(entry.canonical, "indeterminate", "check-failed", input.limits.domain, input.evaluatedAt, input.jobId, rules),
        );
        continue;
      }
      const maxAgeMs = recipe.defaultMaxAgeSec * 1_000;
      const validUntil = verifiedAt + maxAgeMs;
      const countsUntil = Number.isSafeInteger(maxAgeMs) && Number.isSafeInteger(validUntil) ? computeCountsUntil(verifiedAt, validUntil, input.limits.domain) : null;
      if (Number.isSafeInteger(maxAgeMs) && Number.isSafeInteger(validUntil) && validUntil >= verifiedAt) {
        keep.push({
          checkedBy: input.checkedBy,
          claim: entry.canonical,
          method,
          recipeVersion: recipe.recipeVersion,
          recipeSource: rules.source,
          account: record.account,
          data: structuredClone(record) as unknown as Record<string, unknown>,
          verifiedAt,
          validUntil,
          fetchedAt: input.evaluatedAt,
          readFor: input.jobId,
          result: null,
        });
      }
      credentials.push(
        buildChecked(entry.canonical, "pass", "authenticated", input.limits.domain, input.evaluatedAt, input.jobId, rules, {
          controlled: true,
          method,
          verifiedAt,
          validUntil: Number.isSafeInteger(validUntil) ? validUntil : null,
          countsUntil,
        }),
      );
      continue;
    }

    let verifiedAt: number | null = null;
    let validUntil: number | null = null;
    let countsUntil: number | null = null;
    if (reason === "proof-out-of-date" && entry.metadata && isDisplayableTimestamp(entry.metadata.recordedAt)) {
      verifiedAt = entry.metadata.recordedAt;
      const maxAgeMs = recipe.defaultMaxAgeSec * 1_000;
      if (Number.isSafeInteger(maxAgeMs) && Number.isSafeInteger(verifiedAt + maxAgeMs)) {
        validUntil = verifiedAt + maxAgeMs;
        countsUntil = computeCountsUntil(verifiedAt, validUntil, input.limits.domain);
      }
    }

    const contradictsSaved =
      provenLinkCalled &&
      rawSaved !== null && isRecord(rawSaved) &&
      rawSaved.checkedBy === input.checkedBy &&
      rawSaved.claim === entry.canonical &&
      rawSaved.method === "demos-gcr-domain" &&
      typeof rawSaved.account === "string" && HEX_32.test(rawSaved.account) &&
      ((rawSaved.account === input.signedBy && (reason === "no-longer-recorded" || reason === "record-differs" || reason === "other-account")) ||
        (provenAccount !== null && provenAccount !== rawSaved.account && reason === "other-account"));
    if (contradictsSaved) drop.push({ claim: entry.canonical, method: "demos-gcr-domain" });

    credentials.push(
      buildChecked(entry.canonical, verification.verdict, reason, input.limits.domain, input.evaluatedAt, input.jobId, rules, {
        controlled: false,
        verifiedAt,
        validUntil,
        countsUntil,
      }),
    );
  }

  return deepFreeze({
    read: {
      jobId: input.jobId,
      bundleHash,
      credentials,
      notGiven,
      judgedAt: input.evaluatedAt,
    },
    keep,
    drop,
    reused,
  });
}
