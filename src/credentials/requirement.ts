import type { BundleClaim, BundleRequirement, ClaimRequirement } from "../artifacts/types.js";
import { isBundleRequirement } from "../artifacts/validators.js";
import { sha256Hex } from "../canonical/hash.js";
import { canonicalize } from "../canonical/jcs.js";
import { isProxy, snapshotCanonicalJsonRead } from "../canonical/snapshot.js";
import { isRegisteredClaimReferenceScheme, parseCanonicalClaimReference } from "../identity/claimReference.js";
import { parseDemosGcrDomainMetadata } from "../identity/domainClaimVerification.js";
import { CREDENTIAL_AGE_DAYS, DAY_SEC } from "../ingress/v1/contract/compatibility.js";
import type { Result } from "../ingress/v1/contract/types.js";
import { deepFreeze } from "../internal/deepFreeze.js";
import {
  REQUIREMENT_REFUSALS,
  formatExactDuration,
  formatFloorDuration,
  readAgeSetting,
  requirementRefusal,
  type AgeSetting,
} from "./ages.js";
import { isLeiClaim } from "./lei.js";
import { isDisplayableTimestamp } from "./ownClaims.js";
import { credentialAt } from "./saved.js";
import type { CredentialRead } from "./types.js";

export { REQUIREMENT_REFUSALS };

const MAX_MEMBERS = 256;
const MAX_GROUPS = 64;
const MAX_PARAM_DEPTH = 16;
const MAX_PARAM_NODES = 1024;
const HEX_32 = /^[0-9a-f]{64}$/;

const REQUIREMENT_KEYS = new Set(["requirementVersion", "required", "oneOf", "preferredPresentation", "primaryClaimSelector"]);
const MEMBER_KEYS = new Set(["scheme", "verificationRequired", "maxAge", "recipeVersion", "parameters"]);
const CHOICE_KEYS = new Set(["domain", "lei", "namesAccount"]);
const CREDENTIAL_READ_KEYS = new Set(["jobId", "bundleHash", "credentials", "notGiven", "judgedAt"]);
const NOT_GIVEN_KINDS = new Set(["domain", "social", "lei"]);

const NOT_OFFERED_REASON = "This can't be checked yet, so it can't be demanded yet.";
const MALFORMED_REASON = "This offer asks for something in a form that can't be read. Nothing was started.";
const OTHER_PRIMARY_IDENTITY_REASON = "This seller asks to be shown another kind of identity. This program can't show that.";

/** The base requirement that every purchase carries: presence of a `did` identity, selected for control. */
export const BASE_REQUIREMENT: Readonly<BundleRequirement> = deepFreeze({
  requirementVersion: "1",
  required: [{ scheme: "did", verificationRequired: false }],
  preferredPresentation: "any",
  primaryClaimSelector: "did",
});

/** What a person may demand of the other side. Everything else in a requirement can be read, not chosen. */
export interface CredentialChoice {
  /** A domain whose link to this Demos account is proven. */
  readonly domain: boolean;
  /** A company number that is current in the public register. It never proves who runs the account. */
  readonly lei: boolean;
  /** At least one linked account is named: Twitter/X, GitHub, Discord or Telegram. It is not checked. */
  readonly namesAccount: boolean;
}

export const NO_CHOICE: Readonly<CredentialChoice> = Object.freeze({ domain: false, lei: false, namesAccount: false });

/** The recipe versions that this release writes into a requirement. Both stay null until live. */
export const RELEASE_RECIPES: Readonly<{ domain: number | null; lei: number | null }> = Object.freeze({ domain: null, lei: null });

/** What can be checked in this installation now. */
export interface CheckableNow {
  /** The signed recipe registry can be read. Without it nothing at all can be demanded. */
  readonly registry: boolean;
  readonly domain: { readonly recipeVersion: number; readonly defaultMaxAgeSec: number } | null;
  readonly lei: { readonly recipeVersion: number; readonly defaultMaxAgeSec: number } | null;
}

type Recipes = Readonly<{ domain: number | null; lei: number | null }>;

const isSafeUint = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && !Object.is(v, -0) && v >= 0;
const isPositiveSafeInt = (v: unknown): v is number => isSafeUint(v) && v >= 1;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v) || isProxy(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function ownData(v: unknown, allowed?: ReadonlySet<string>, maxKeys?: number): Map<string, unknown> | null {
  if (!isPlainObject(v)) return null;
  const keys = Reflect.ownKeys(v);
  if (maxKeys !== undefined && keys.length > maxKeys) return null;
  const out = new Map<string, unknown>();
  for (const key of keys) {
    if (typeof key !== "string" || key === "__proto__" || (allowed !== undefined && !allowed.has(key))) return null;
    const d = Object.getOwnPropertyDescriptor(v, key);
    if (!d?.enumerable || !("value" in d)) return null;
    out.set(key, d.value);
  }
  return out;
}

function denseArray(v: unknown, maxLen: number): unknown[] | null {
  if (!Array.isArray(v) || isProxy(v) || Object.getPrototypeOf(v) !== Array.prototype || v.length > maxLen) return null;
  if (Reflect.ownKeys(v).length !== v.length + 1) return null;
  const items: unknown[] = [];
  for (let i = 0; i < v.length; i += 1) {
    const d = Object.getOwnPropertyDescriptor(v, String(i));
    if (!d?.enumerable || !("value" in d)) return null;
    items.push(d.value);
  }
  return items;
}

function withinParamBudget(v: unknown, depth: number, state: { n: number }, seen: Set<object>): boolean {
  if (++state.n > MAX_PARAM_NODES || depth > MAX_PARAM_DEPTH) return false;
  if (v === null || typeof v !== "object") return typeof v !== "number" || (Number.isFinite(v) && !Object.is(v, -0));
  if (isProxy(v) || seen.has(v)) return false;
  seen.add(v);
  try {
    if (Array.isArray(v)) {
      const items = denseArray(v, MAX_PARAM_NODES);
      return items !== null && items.every((item) => withinParamBudget(item, depth + 1, state, seen));
    }
    const entries = ownData(v, undefined, MAX_PARAM_NODES);
    if (entries === null) return false;
    for (const val of entries.values()) if (!withinParamBudget(val, depth + 1, state, seen)) return false;
    return true;
  } finally {
    seen.delete(v);
  }
}

function checkMemberBounds(raw: unknown): boolean {
  const m = ownData(raw, MEMBER_KEYS, MEMBER_KEYS.size);
  if (m === null) return false;
  if (!m.has("parameters")) return true;
  const params = m.get("parameters");
  return isPlainObject(params) && withinParamBudget(params, 0, { n: 0 }, new Set());
}

function isStrictMember(m: Readonly<ClaimRequirement>): boolean {
  return (
    isRegisteredClaimReferenceScheme(m.scheme) &&
    (m.verificationRequired || (m.maxAge === undefined && m.recipeVersion === undefined)) &&
    (m.parameters === undefined || isPlainObject(m.parameters))
  );
}

/** Checks member/group counts and parameter bounds before copying, then snapshots and validates. */
function parseRequirementSafe(value: unknown): BundleRequirement | null {
  try {
    const top = ownData(value, REQUIREMENT_KEYS, REQUIREMENT_KEYS.size);
    if (top === null) return null;
    const req = denseArray(top.get("required"), MAX_MEMBERS);
    if (req === null || !req.every(checkMemberBounds)) return null;
    let total = req.length;
    if (top.has("oneOf")) {
      const groups = denseArray(top.get("oneOf"), MAX_GROUPS);
      if (groups === null) return null;
      for (const rawGroup of groups) {
        const group = denseArray(rawGroup, MAX_MEMBERS);
        if (group === null || group.length === 0 || (total += group.length) > MAX_MEMBERS) return null;
        if (!group.every(checkMemberBounds)) return null;
      }
    }
    const snap = snapshotCanonicalJsonRead(value, "requirement");
    if (!isBundleRequirement(snap)) return null;
    if (snap.primaryClaimSelector !== undefined && !isRegisteredClaimReferenceScheme(snap.primaryClaimSelector)) return null;
    if (!snap.required.every(isStrictMember)) return null;
    if (snap.oneOf !== undefined && !snap.oneOf.every((g) => g.every(isStrictMember))) return null;
    return snap;
  } catch {
    return null;
  }
}

const isBaseDidMember = (m: Readonly<ClaimRequirement>): boolean =>
  m.scheme === "did" && m.verificationRequired === false && m.parameters === undefined;

const hasBaseRequirement = (r: Readonly<BundleRequirement>): boolean =>
  r.primaryClaimSelector === "did" && r.required.some(isBaseDidMember);

function isValidCheckableEntry(entry: unknown): entry is { readonly recipeVersion: number; readonly defaultMaxAgeSec: number } {
  const e = ownData(entry);
  return e !== null && e.size === 2 && isPositiveSafeInt(e.get("recipeVersion")) && isPositiveSafeInt(e.get("defaultMaxAgeSec"));
}

function isValidRecipes(recipes: unknown): recipes is Recipes {
  const e = ownData(recipes);
  if (e === null || e.size !== 2) return false;
  const d = e.get("domain");
  const l = e.get("lei");
  return (d === null || isPositiveSafeInt(d)) && (l === null || isPositiveSafeInt(l));
}

function buildRequirement(
  base: BundleRequirement,
  domain: { recipeVersion: number; maxAgeSec: number } | null,
  lei: { recipeVersion: number; maxAgeSec: number } | null,
  namesAccount: boolean,
): Readonly<BundleRequirement> {
  const required: ClaimRequirement[] = base.required.map((m) => ({
    ...m,
    ...(m.parameters === undefined ? {} : { parameters: structuredClone(m.parameters) }),
  }));
  if (domain !== null) {
    required.push({ scheme: "domain", verificationRequired: true, recipeVersion: domain.recipeVersion, maxAge: domain.maxAgeSec, parameters: { verificationMethod: "demos-gcr-domain" } });
  }
  if (lei !== null) {
    required.push({ scheme: "lei", verificationRequired: true, recipeVersion: lei.recipeVersion, maxAge: lei.maxAgeSec, parameters: { verificationMethod: "consensus-backed-proxy" } });
  }
  if (namesAccount) required.push({ scheme: "cci-web2", verificationRequired: false });
  return deepFreeze({
    requirementVersion: "1" as const,
    required,
    ...(base.oneOf === undefined ? {} : { oneOf: structuredClone(base.oneOf) }),
    ...(base.preferredPresentation === undefined ? {} : { preferredPresentation: base.preferredPresentation }),
    ...(base.primaryClaimSelector === undefined ? {} : { primaryClaimSelector: base.primaryClaimSelector }),
  });
}

function parseChoice(value: unknown): CredentialChoice | null {
  const e = ownData(value, CHOICE_KEYS, CHOICE_KEYS.size);
  if (e === null || e.size !== CHOICE_KEYS.size) return null;
  const domain = e.get("domain");
  const lei = e.get("lei");
  const namesAccount = e.get("namesAccount");
  return typeof domain === "boolean" && typeof lei === "boolean" && typeof namesAccount === "boolean"
    ? { domain, lei, namesAccount }
    : null;
}

function verificationMethodOf(member: Readonly<ClaimRequirement>): string | null {
  const e = member.parameters === undefined ? null : ownData(member.parameters);
  if (e === null || e.size !== 1) return null;
  const method = e.get("verificationMethod");
  return typeof method === "string" ? method : null;
}

function describeMember(member: Readonly<ClaimRequirement>, side: "buyer" | "seller"): string {
  const who = side === "buyer" ? "You must" : "The seller must";
  const poss = side === "buyer" ? "your" : "its";
  const isEntity = side === "buyer" ? "you are" : "the seller is";
  const method = verificationMethodOf(member);
  const age = member.maxAge === undefined ? null : formatExactDuration(member.maxAge);
  if (member.scheme === "domain" && member.verificationRequired && method === "demos-gcr-domain") {
    return `${who} have a web domain with a proven link to ${poss} Demos account.${age ? ` The link must not be older than ${age}.` : ""}`;
  }
  if (member.scheme === "lei" && member.verificationRequired && method === "consensus-backed-proxy") {
    return `${who} name a company number that is current in the public register.${age ? ` The check must not be older than ${age}.` : ""} This doesn't prove that ${isEntity} that company.`;
  }
  if (member.scheme === "cci-web2" && !member.verificationRequired && member.parameters === undefined) {
    return `${who} name at least one linked account (Twitter/X, GitHub, Discord or Telegram). Nobody checks it.`;
  }
  if (!member.verificationRequired) {
    return `${who} name a ${member.scheme} credential. Nobody checks it.`;
  }
  return `${who} have a checked ${member.scheme} credential.${age ? ` The check must not be older than ${age}.` : ""}`;
}

/** SHA-256 of the canonical form. It is the `requirementHash` of the Vet record. */
export function requirementHash(requirement: Readonly<BundleRequirement>): string {
  return sha256Hex(canonicalize(requirement));
}

/** Every requirement that this release can make, by its hash: 98, or 1 while `RELEASE_RECIPES` is empty. */
export function possibleRequirements(
  base: Readonly<BundleRequirement>,
  recipes: Recipes = RELEASE_RECIPES,
): ReadonlyMap<string, Readonly<BundleRequirement>> {
  const parsedBase = parseRequirementSafe(base);
  if (parsedBase === null) throw new TypeError("base must be a valid BundleRequirement");
  if (!isValidRecipes(recipes)) throw new TypeError("recipes must have null or positive safe integer versions");

  const hasAny = recipes.domain !== null || recipes.lei !== null;
  const domainAges: readonly (number | null)[] = recipes.domain === null ? [null] : [null, ...CREDENTIAL_AGE_DAYS];
  const leiAges: readonly (number | null)[] = recipes.lei === null ? [null] : [null, ...CREDENTIAL_AGE_DAYS];
  const map = new Map<string, Readonly<BundleRequirement>>();
  for (const domainDays of domainAges) {
    for (const leiDays of leiAges) {
      for (const namesAccount of hasAny ? [false, true] : [false]) {
        const built = buildRequirement(
          parsedBase,
          domainDays === null ? null : { recipeVersion: recipes.domain!, maxAgeSec: domainDays * DAY_SEC },
          leiDays === null ? null : { recipeVersion: recipes.lei!, maxAgeSec: leiDays * DAY_SEC },
          namesAccount,
        );
        map.set(requirementHash(built), built);
      }
    }
  }
  return map;
}

/** The choices that may be shown for this installation now. */
export function offeredChoices(
  now: CheckableNow,
): Readonly<Record<"domain" | "lei" | "namesAccount", boolean>> {
  const e = ownData(now);
  if (e === null || e.get("registry") !== true) {
    return Object.freeze({ domain: false, lei: false, namesAccount: false });
  }
  const minAgeSec = CREDENTIAL_AGE_DAYS[0]! * DAY_SEC;
  const domainNow = e.get("domain");
  const leiNow = e.get("lei");
  return Object.freeze({
    domain: RELEASE_RECIPES.domain !== null && isValidCheckableEntry(domainNow) &&
      domainNow.recipeVersion === RELEASE_RECIPES.domain && domainNow.defaultMaxAgeSec >= minAgeSec,
    lei: RELEASE_RECIPES.lei !== null && isValidCheckableEntry(leiNow) &&
      leiNow.recipeVersion === RELEASE_RECIPES.lei && leiNow.defaultMaxAgeSec >= minAgeSec,
    namesAccount: RELEASE_RECIPES.domain !== null || RELEASE_RECIPES.lei !== null,
  });
}

function checkableSpec(
  rawEntry: unknown,
  days: number,
): Result<{ recipeVersion: number; maxAgeSec: number }> {
  if (!isValidCheckableEntry(rawEntry)) return requirementRefusal("REQUIREMENT-NOT-OFFERED", NOT_OFFERED_REASON);
  const maxAgeSec = days * DAY_SEC;
  if (maxAgeSec > rawEntry.defaultMaxAgeSec) {
    return requirementRefusal(
      "REQUIREMENT-AGE-NOT-OFFERED",
      `The rules for this check allow at most ${formatFloorDuration(rawEntry.defaultMaxAgeSec)}.`,
    );
  }
  return { ok: true, value: { recipeVersion: rawEntry.recipeVersion, maxAgeSec } };
}

/** The requirement for a choice, looked up by hash in `possibleRequirements(base)`. */
export function requirementFor(
  base: Readonly<BundleRequirement>,
  choice: Readonly<CredentialChoice>,
  ages: Readonly<AgeSetting>,
  now: CheckableNow,
): Result<Readonly<BundleRequirement>> {
  const parsedBase = parseRequirementSafe(base);
  if (parsedBase === null) return requirementRefusal("REQUIREMENT-MALFORMED", MALFORMED_REASON);
  if (!hasBaseRequirement(parsedBase)) {
    return requirementRefusal("REQUIREMENT-WEAKER", "The base requirement is missing proof of identity control.");
  }
  const parsedChoice = parseChoice(choice);
  if (parsedChoice === null) return requirementRefusal("REQUIREMENT-MALFORMED", MALFORMED_REASON);
  const parsedAges = readAgeSetting(ages);
  if (!parsedAges.ok) return parsedAges;

  if (!parsedChoice.domain && !parsedChoice.lei && !parsedChoice.namesAccount) {
    return deepFreeze({ ok: true, value: buildRequirement(parsedBase, null, null, false) });
  }
  const nowEntries = ownData(now);
  if (nowEntries === null || nowEntries.get("registry") !== true) {
    return requirementRefusal("REQUIREMENT-NOT-OFFERED", NOT_OFFERED_REASON);
  }
  const domainRes = parsedChoice.domain
    ? checkableSpec(nowEntries.get("domain"), parsedAges.value.domain ?? parsedAges.value.all)
    : null;
  if (domainRes && !domainRes.ok) return domainRes;
  const leiRes = parsedChoice.lei
    ? checkableSpec(nowEntries.get("lei"), parsedAges.value.lei ?? parsedAges.value.all)
    : null;
  if (leiRes && !leiRes.ok) return leiRes;

  const candidate = buildRequirement(
    parsedBase,
    domainRes ? domainRes.value : null,
    leiRes ? leiRes.value : null,
    parsedChoice.namesAccount,
  );
  const entry = possibleRequirements(parsedBase).get(requirementHash(candidate));
  return entry === undefined
    ? requirementRefusal("REQUIREMENT-NOT-OFFERED", NOT_OFFERED_REASON)
    : deepFreeze({ ok: true, value: entry });
}

function passStandingForKind(
  member: Readonly<ClaimRequirement>,
  claim: string,
  e: Map<string, unknown>,
  at: number,
): "current" | "ended" | "unknown" {
  const reason = e.get("reason");
  const controlled = e.get("controlled");
  const validKind =
    member.scheme === "domain"
      ? controlled === true && reason === "authenticated"
      : member.scheme === "lei"
        ? controlled === false && reason === "current" && isLeiClaim(claim)
        : false;
  const verifiedAt = e.get("verifiedAt");
  const validUntil = e.get("validUntil");
  const countsUntil = e.get("countsUntil");
  const fetchedAt = e.get("fetchedAt");
  const limitSec = e.get("limitSec");
  if (
    !validKind ||
    !isDisplayableTimestamp(verifiedAt) ||
    !isDisplayableTimestamp(validUntil) ||
    !isDisplayableTimestamp(countsUntil) ||
    !isDisplayableTimestamp(fetchedAt) ||
    !isPositiveSafeInt(limitSec) ||
    fetchedAt > at
  ) {
    return "unknown";
  }
  const datesOk = member.scheme === "domain" ? verifiedAt <= fetchedAt : fetchedAt <= verifiedAt && verifiedAt <= at;
  const limitMs = limitSec * 1_000;
  const maxCountsUntil = verifiedAt + limitMs;
  if (
    !datesOk ||
    !Number.isSafeInteger(limitMs) ||
    !Number.isSafeInteger(maxCountsUntil) ||
    verifiedAt > validUntil ||
    verifiedAt > countsUntil ||
    countsUntil > validUntil ||
    countsUntil > maxCountsUntil
  ) {
    return "unknown";
  }
  let effectiveCountsUntil = countsUntil;
  if (member.maxAge !== undefined) {
    const demandMs = member.maxAge * 1_000;
    const demandLimit = verifiedAt + demandMs;
    if (!Number.isSafeInteger(demandMs) || !Number.isSafeInteger(demandLimit)) return "unknown";
    effectiveCountsUntil = Math.min(effectiveCountsUntil, demandLimit);
  }
  const effective = credentialAt(
    { decision: "pass", reason: member.scheme === "lei" ? "current" : "authenticated", validUntil, countsUntil: effectiveCountsUntil },
    at,
  );
  return effective.decision === "pass" ? "current" : effective.decision === "fail" ? "ended" : "unknown";
}

function credentialStandingForMember(
  member: Readonly<ClaimRequirement>,
  credentials: readonly unknown[],
  at: number,
): "current" | "ended" | "unknown" {
  if (!member.verificationRequired) return "current";
  let sawEnded = false;
  let sawUnknown = false;
  for (const item of credentials) {
    const e = ownData(item);
    if (e === null) { sawUnknown = true; continue; }
    const claim = e.get("claim");
    if (typeof claim !== "string") continue;
    const parsedClaim = parseCanonicalClaimReference(claim);
    if (!parsedClaim || parsedClaim.schemeStatus !== "registered" || parsedClaim.identity.scheme !== member.scheme) continue;
    if (e.get("standing") !== "checked") continue;

    const decision = e.get("decision");
    const reason = e.get("reason");
    if (decision === "pass") {
      const s = passStandingForKind(member, claim, e, at);
      if (s === "current") return "current";
      if (s === "ended") sawEnded = true;
      else sawUnknown = true;
    } else if (decision === "fail" && (reason === "proof-out-of-date" || reason === "older-than-limit")) {
      sawEnded = true;
    } else {
      sawUnknown = true;
    }
  }
  return sawUnknown ? "unknown" : sawEnded ? "ended" : "unknown";
}

function readCredentialsList(value: unknown, at: number): readonly unknown[] | null {
  const e = ownData(value, CREDENTIAL_READ_KEYS, CREDENTIAL_READ_KEYS.size);
  if (e === null || e.size !== CREDENTIAL_READ_KEYS.size) return null;
  const jobId = e.get("jobId");
  const bundleHash = e.get("bundleHash");
  const judgedAt = e.get("judgedAt");
  const notGiven = denseArray(e.get("notGiven"), NOT_GIVEN_KINDS.size);
  const credentials = denseArray(e.get("credentials"), MAX_MEMBERS);
  if (
    typeof jobId !== "string" || jobId.length === 0 || jobId.trim() !== jobId ||
    typeof bundleHash !== "string" || !HEX_32.test(bundleHash) ||
    notGiven === null || !notGiven.every((k) => typeof k === "string" && NOT_GIVEN_KINDS.has(k)) ||
    !isDisplayableTimestamp(judgedAt) || at < judgedAt || credentials === null
  ) {
    return null;
  }
  return credentials;
}

/** Whether each member that demands verification still stands at `at` (Unix ms). Pure.
 *  "unknown" goes before "ended". In a `oneOf` group one standing member is enough.
 *  The caller must compare `read.jobId` and `read.bundleHash` with the job and bundle being checked. */
export function requiredStanding(
  requirement: Readonly<BundleRequirement>,
  read: Readonly<CredentialRead> | null,
  at: number,
): "current" | "ended" | "unknown" {
  const parsed = parseRequirementSafe(requirement);
  if (parsed === null) return "unknown";
  const requiredVerified = parsed.required.filter((m) => m.verificationRequired);
  const groupsToCheck = (parsed.oneOf ?? []).filter((g) => g.every((m) => m.verificationRequired));
  if (requiredVerified.length === 0 && groupsToCheck.length === 0) return "current";

  if (!isDisplayableTimestamp(at) || read === null) return "unknown";
  const credentials = readCredentialsList(read, at);
  if (credentials === null) return "unknown";

  let sawEnded = false;
  for (const member of requiredVerified) {
    const s = credentialStandingForMember(member, credentials, at);
    if (s === "unknown") return "unknown";
    if (s === "ended") sawEnded = true;
  }
  for (const group of groupsToCheck) {
    let groupCurrent = false;
    let groupUnknown = false;
    for (const member of group) {
      const s = credentialStandingForMember(member, credentials, at);
      if (s === "current") { groupCurrent = true; break; }
      if (s === "unknown") groupUnknown = true;
    }
    if (!groupCurrent) {
      if (groupUnknown) return "unknown";
      sawEnded = true;
    }
  }
  return sawEnded ? "ended" : "current";
}

/** One sentence for each member, for `side` (the party who has to show something). The base member `did` gives none. */
export function describeRequirement(
  requirement: unknown,
  side: "buyer" | "seller",
): Result<readonly string[]> {
  if (side !== "buyer" && side !== "seller") throw new TypeError("side must be 'buyer' or 'seller'");
  const parsed = parseRequirementSafe(requirement);
  if (parsed === null) return requirementRefusal("REQUIREMENT-MALFORMED", MALFORMED_REASON);
  const sentences: string[] = [];
  if (parsed.primaryClaimSelector !== undefined && parsed.primaryClaimSelector !== "did") {
    sentences.push(
      side === "buyer"
        ? `You must show a ${parsed.primaryClaimSelector} identity as your main identity.`
        : `The seller must show a ${parsed.primaryClaimSelector} identity as its main identity.`,
    );
  }
  for (const member of parsed.required) {
    if (parsed.primaryClaimSelector === "did" && isBaseDidMember(member)) continue;
    sentences.push(describeMember(member, side));
  }
  for (const group of parsed.oneOf ?? []) {
    sentences.push(`At least one of: ${group.map((m) => describeMember(m, side)).join(" Or: ")}`);
  }
  return deepFreeze({ ok: true, value: sentences });
}

function hasValidDomainMetadata(ref: string, rawClaim: Map<string, unknown>): boolean {
  const metadata = ownData(rawClaim.get("metadata"));
  const rawGcr = metadata?.get("demosGcrDomain");
  if (!isPlainObject(rawGcr) || !withinParamBudget(rawGcr, 0, { n: 0 }, new Set())) return false;
  try {
    const parsed = parseDemosGcrDomainMetadata(snapshotCanonicalJsonRead(rawGcr, "demosGcrDomain"));
    return parsed !== null && parsed.context === "web2.domain" &&
      ref === `domain:${parsed.hostname}` &&
      parsed.proofUrl === `https://${parsed.hostname}/.well-known/demos-cci.txt`;
  } catch {
    return false;
  }
}

function ownMeetsMember(
  member: Readonly<ClaimRequirement>,
  own: readonly BundleClaim[],
  primaryClaimSelector: string | undefined,
): boolean {
  if (primaryClaimSelector === "did" && isBaseDidMember(member)) return true;
  if (member.parameters !== undefined) {
    const method = verificationMethodOf(member);
    const known = member.verificationRequired && (
      (member.scheme === "domain" && method === "demos-gcr-domain") ||
      (member.scheme === "lei" && method === "consensus-backed-proxy")
    );
    if (!known) return false;
  }
  for (const claim of own) {
    const e = ownData(claim);
    const ref = e?.get("ref");
    if (e === null || typeof ref !== "string") continue;
    const parsed = parseCanonicalClaimReference(ref);
    if (!parsed || parsed.schemeStatus !== "registered" || parsed.identity.scheme !== member.scheme) continue;
    if (!member.verificationRequired) return true;
    if (member.scheme === "domain" && hasValidDomainMetadata(ref, e)) return true;
    if (member.scheme === "lei" && isLeiClaim(ref)) return true;
  }
  return false;
}

/** Which demands of the other side our own bundle can't meet, before anything is sent. */
export function unmetByOwnClaims(
  requirement: Readonly<BundleRequirement>,
  own: readonly BundleClaim[],
): readonly string[] {
  const parsed = parseRequirementSafe(requirement);
  const claims = parsed === null ? null : denseArray(own, MAX_MEMBERS);
  if (parsed === null || claims === null) return Object.freeze([MALFORMED_REASON]);

  const validClaims = claims as readonly BundleClaim[];
  const unmet: string[] = [];
  const seen = new Set<string>();
  const add = (line: string): void => { if (!seen.has(line)) { seen.add(line); unmet.push(line); } };
  const addScheme = (scheme: string): void => add(`This seller asks for ${scheme}. This program can't show that.`);

  if (parsed.primaryClaimSelector !== undefined && parsed.primaryClaimSelector !== "did") {
    add(OTHER_PRIMARY_IDENTITY_REASON);
  }
  for (const member of parsed.required) {
    if (!ownMeetsMember(member, validClaims, parsed.primaryClaimSelector)) addScheme(member.scheme);
  }
  for (const group of parsed.oneOf ?? []) {
    if (!group.some((m) => ownMeetsMember(m, validClaims, parsed.primaryClaimSelector))) {
      for (const m of group) addScheme(m.scheme);
    }
  }
  return Object.freeze(unmet);
}
