import { types as nodeTypes } from "node:util";

import type {
  BundleClaim,
  BundleRequirement,
  ClaimRequirement,
} from "../artifacts/types.js";
import { sha256Hex } from "../canonical/hash.js";
import { canonicalize } from "../canonical/jcs.js";
import {
  isRegisteredClaimReferenceScheme,
  parseCanonicalClaimReference,
} from "../identity/claimReference.js";
import {
  CREDENTIAL_AGE_DAYS,
  DAY_SEC,
} from "../ingress/v1/contract/compatibility.js";
import type { Result } from "../ingress/v1/contract/types.js";
import { deepFreeze } from "../internal/deepFreeze.js";
import {
  REQUIREMENT_REFUSALS,
  readAgeSetting,
  requirementRefusal,
  type AgeSetting,
} from "./ages.js";
import { isDisplayableTimestamp } from "./ownClaims.js";
import { credentialAt } from "./saved.js";
import type { CredentialRead } from "./types.js";

export { REQUIREMENT_REFUSALS };

const MAX_MEMBERS = 256;
const MAX_GROUPS = 64;
const MAX_PARAM_DEPTH = 16;
const MAX_PARAM_NODES = 1024;
const HOUR_SEC = 3_600;

const REQUIREMENT_KEYS = new Set([
  "requirementVersion",
  "required",
  "oneOf",
  "preferredPresentation",
  "primaryClaimSelector",
]);
const MEMBER_KEYS = new Set([
  "scheme",
  "verificationRequired",
  "maxAge",
  "recipeVersion",
  "parameters",
]);
const CHOICE_KEYS = new Set(["domain", "lei", "namesAccount"]);
const PRESENTATIONS = new Set([
  "siwd",
  "sr1-root",
  "per-claim",
  "session-key",
  "any",
]);
const CREDENTIAL_READ_KEYS = new Set([
  "jobId",
  "bundleHash",
  "credentials",
  "notGiven",
  "judgedAt",
]);

const NOT_OFFERED_REASON = "This can't be checked yet, so it can't be demanded yet.";
const MALFORMED_REASON =
  "This offer asks for something in a form that can't be read. Nothing was started.";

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

export const NO_CHOICE: Readonly<CredentialChoice> = Object.freeze({
  domain: false,
  lei: false,
  namesAccount: false,
});

/** The recipe versions that this release writes into a requirement. Both stay null until live. */
export const RELEASE_RECIPES: Readonly<{ domain: number | null; lei: number | null }> =
  Object.freeze({
    domain: null,
    lei: null,
  });

/** What can be checked in this installation now. */
export interface CheckableNow {
  /** The signed recipe registry can be read. Without it nothing at all can be demanded. */
  readonly registry: boolean;
  readonly domain: { readonly recipeVersion: number; readonly defaultMaxAgeSec: number } | null;
  readonly lei: { readonly recipeVersion: number; readonly defaultMaxAgeSec: number } | null;
}

type Recipes = Readonly<{ domain: number | null; lei: number | null }>;

function isSafeUint(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    !Object.is(value, -0) &&
    value >= 0
  );
}

function isPositiveSafeInt(value: unknown): value is number {
  return isSafeUint(value) && value >= 1;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    nodeTypes.isProxy(value)
  ) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function readPlainOwnEntries(
  value: unknown,
  allowedKeys?: ReadonlySet<string>,
  maxKeys?: number,
): Map<string, unknown> | null {
  if (!isPlainObject(value)) return null;
  const keys = Reflect.ownKeys(value);
  if (maxKeys !== undefined && keys.length > maxKeys) return null;
  const entries = new Map<string, unknown>();
  for (const key of keys) {
    if (typeof key !== "string" || key === "__proto__") return null;
    if (allowedKeys !== undefined && !allowedKeys.has(key)) return null;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) {
      return null;
    }
    entries.set(key, descriptor.value);
  }
  return entries;
}

function readPlainDenseArray(
  value: unknown,
  maxLength: number,
): unknown[] | null {
  if (
    !Array.isArray(value) ||
    nodeTypes.isProxy(value) ||
    Object.getPrototypeOf(value) !== Array.prototype ||
    value.length > maxLength
  ) {
    return null;
  }
  const keys = Reflect.ownKeys(value);
  if (keys.length !== value.length + 1) return null;
  const items: unknown[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) {
      return null;
    }
    items.push(descriptor.value);
  }
  return items;
}

function cloneBoundedJsonValue(
  value: unknown,
  depth: number,
  state: { nodes: number },
  ancestors: Set<object>,
): { ok: true; value: unknown } | { ok: false } {
  state.nodes += 1;
  if (depth > MAX_PARAM_DEPTH || state.nodes > MAX_PARAM_NODES) return { ok: false };
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return { ok: true, value };
  }
  if (typeof value === "number") {
    return Number.isFinite(value) && !Object.is(value, -0)
      ? { ok: true, value }
      : { ok: false };
  }
  if (typeof value !== "object" || nodeTypes.isProxy(value) || ancestors.has(value)) {
    return { ok: false };
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const arr = readPlainDenseArray(value, MAX_PARAM_NODES);
      if (arr === null) return { ok: false };
      const out: unknown[] = [];
      for (const item of arr) {
        const cloned = cloneBoundedJsonValue(item, depth + 1, state, ancestors);
        if (!cloned.ok) return { ok: false };
        out.push(cloned.value);
      }
      return { ok: true, value: out };
    }
    const entries = readPlainOwnEntries(value, undefined, MAX_PARAM_NODES);
    if (entries === null) return { ok: false };
    const out: Record<string, unknown> = {};
    for (const [key, entryValue] of entries) {
      const cloned = cloneBoundedJsonValue(entryValue, depth + 1, state, ancestors);
      if (!cloned.ok) return { ok: false };
      Object.defineProperty(out, key, {
        value: cloned.value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return { ok: true, value: out };
  } finally {
    ancestors.delete(value);
  }
}

function parseClaimMember(value: unknown): ClaimRequirement | null {
  const entries = readPlainOwnEntries(value, MEMBER_KEYS, MEMBER_KEYS.size);
  if (entries === null) return null;
  const scheme = entries.get("scheme");
  const verificationRequired = entries.get("verificationRequired");
  if (
    !entries.has("scheme") ||
    !entries.has("verificationRequired") ||
    !isRegisteredClaimReferenceScheme(scheme) ||
    typeof verificationRequired !== "boolean"
  ) {
    return null;
  }

  const hasMaxAge = entries.has("maxAge");
  const hasRecipeVersion = entries.has("recipeVersion");
  if (!verificationRequired && (hasMaxAge || hasRecipeVersion)) {
    return null;
  }

  const member: ClaimRequirement = { scheme, verificationRequired };
  if (hasMaxAge) {
    const maxAge = entries.get("maxAge");
    if (!isSafeUint(maxAge)) return null;
    member.maxAge = maxAge;
  }
  if (hasRecipeVersion) {
    const recipeVersion = entries.get("recipeVersion");
    if (!isPositiveSafeInt(recipeVersion)) return null;
    member.recipeVersion = recipeVersion;
  }
  if (entries.has("parameters")) {
    const rawParams = entries.get("parameters");
    if (!isPlainObject(rawParams)) return null;
    const cloned = cloneBoundedJsonValue(rawParams, 0, { nodes: 0 }, new Set());
    if (!cloned.ok || !isPlainObject(cloned.value)) return null;
    member.parameters = cloned.value;
  }
  return member;
}

function parseRequirementSafe(value: unknown): BundleRequirement | null {
  const entries = readPlainOwnEntries(value, REQUIREMENT_KEYS, REQUIREMENT_KEYS.size);
  if (entries === null) return null;
  if (entries.get("requirementVersion") !== "1" || !entries.has("required")) {
    return null;
  }

  const rawRequired = readPlainDenseArray(entries.get("required"), MAX_MEMBERS);
  if (rawRequired === null) return null;

  let totalMembers = rawRequired.length;
  const required: ClaimRequirement[] = [];
  for (const item of rawRequired) {
    const parsed = parseClaimMember(item);
    if (parsed === null) return null;
    required.push(parsed);
  }

  let oneOf: ClaimRequirement[][] | undefined;
  if (entries.has("oneOf")) {
    const rawGroups = readPlainDenseArray(entries.get("oneOf"), MAX_GROUPS);
    if (rawGroups === null) return null;
    oneOf = [];
    for (const rawGroup of rawGroups) {
      const items = readPlainDenseArray(rawGroup, MAX_MEMBERS);
      if (items === null || items.length === 0) return null;
      totalMembers += items.length;
      if (totalMembers > MAX_MEMBERS) return null;
      const group: ClaimRequirement[] = [];
      for (const item of items) {
        const parsed = parseClaimMember(item);
        if (parsed === null) return null;
        group.push(parsed);
      }
      oneOf.push(group);
    }
  }

  const requirement: BundleRequirement = {
    requirementVersion: "1",
    required,
  };
  if (oneOf !== undefined) requirement.oneOf = oneOf;
  if (entries.has("preferredPresentation")) {
    const presentation = entries.get("preferredPresentation");
    if (typeof presentation !== "string" || !PRESENTATIONS.has(presentation)) {
      return null;
    }
    requirement.preferredPresentation =
      presentation as BundleRequirement["preferredPresentation"];
  }
  if (entries.has("primaryClaimSelector")) {
    const selector = entries.get("primaryClaimSelector");
    if (!isRegisteredClaimReferenceScheme(selector)) return null;
    requirement.primaryClaimSelector = selector;
  }
  return requirement;
}

function isBaseDidMember(member: Readonly<ClaimRequirement>): boolean {
  return (
    member.scheme === "did" &&
    member.verificationRequired === false &&
    member.parameters === undefined
  );
}

function hasBaseRequirement(requirement: Readonly<BundleRequirement>): boolean {
  return (
    requirement.primaryClaimSelector === "did" &&
    requirement.required.some(isBaseDidMember)
  );
}

function isValidCheckableEntry(
  entry: unknown,
): entry is { readonly recipeVersion: number; readonly defaultMaxAgeSec: number } {
  const entries = readPlainOwnEntries(entry);
  if (entries === null || entries.size !== 2) return false;
  return (
    isPositiveSafeInt(entries.get("recipeVersion")) &&
    isPositiveSafeInt(entries.get("defaultMaxAgeSec"))
  );
}

function isValidRecipes(recipes: unknown): recipes is Recipes {
  const entries = readPlainOwnEntries(recipes);
  if (entries === null || entries.size !== 2) return false;
  const domain = entries.get("domain");
  const lei = entries.get("lei");
  return (
    (domain === null || isPositiveSafeInt(domain)) &&
    (lei === null || isPositiveSafeInt(lei))
  );
}

function buildRequirement(
  base: BundleRequirement,
  domain: { recipeVersion: number; maxAgeSec: number } | null,
  lei: { recipeVersion: number; maxAgeSec: number } | null,
  namesAccount: boolean,
): Readonly<BundleRequirement> {
  const required: ClaimRequirement[] = base.required.map((member) => ({
    ...member,
    ...(member.parameters === undefined
      ? {}
      : { parameters: structuredClone(member.parameters) }),
  }));
  if (domain !== null) {
    required.push({
      scheme: "domain",
      verificationRequired: true,
      recipeVersion: domain.recipeVersion,
      maxAge: domain.maxAgeSec,
      parameters: { verificationMethod: "demos-gcr-domain" },
    });
  }
  if (lei !== null) {
    required.push({
      scheme: "lei",
      verificationRequired: true,
      recipeVersion: lei.recipeVersion,
      maxAge: lei.maxAgeSec,
      parameters: { verificationMethod: "consensus-backed-proxy" },
    });
  }
  if (namesAccount) {
    required.push({
      scheme: "cci-web2",
      verificationRequired: false,
    });
  }
  const built: BundleRequirement = {
    requirementVersion: "1",
    required,
    ...(base.oneOf === undefined
      ? {}
      : { oneOf: structuredClone(base.oneOf) }),
    ...(base.preferredPresentation === undefined
      ? {}
      : { preferredPresentation: base.preferredPresentation }),
    ...(base.primaryClaimSelector === undefined
      ? {}
      : { primaryClaimSelector: base.primaryClaimSelector }),
  };
  return deepFreeze(built);
}

function parseChoice(value: unknown): CredentialChoice | null {
  const entries = readPlainOwnEntries(value, CHOICE_KEYS, CHOICE_KEYS.size);
  if (entries === null || entries.size !== CHOICE_KEYS.size) return null;
  const domain = entries.get("domain");
  const lei = entries.get("lei");
  const namesAccount = entries.get("namesAccount");
  if (
    typeof domain !== "boolean" ||
    typeof lei !== "boolean" ||
    typeof namesAccount !== "boolean"
  ) {
    return null;
  }
  return { domain, lei, namesAccount };
}

function verificationMethodOf(member: Readonly<ClaimRequirement>): string | null {
  if (member.parameters === undefined) return null;
  const entries = readPlainOwnEntries(member.parameters);
  if (entries === null || entries.size !== 1) return null;
  const method = entries.get("verificationMethod");
  return typeof method === "string" ? method : null;
}

function formatMaxAge(seconds: number): string {
  if (seconds % DAY_SEC === 0) {
    const days = seconds / DAY_SEC;
    return days === 1 ? "1 day" : `${days} days`;
  }
  if (seconds % HOUR_SEC === 0) {
    const hours = seconds / HOUR_SEC;
    return hours === 1 ? "1 hour" : `${hours} hours`;
  }
  return seconds === 1 ? "1 second" : `${seconds} seconds`;
}

function describeMember(member: Readonly<ClaimRequirement>): string {
  const method = verificationMethodOf(member);
  if (
    member.scheme === "domain" &&
    member.verificationRequired === true &&
    method === "demos-gcr-domain"
  ) {
    return member.maxAge === undefined
      ? "The seller must have a web domain with a proven link to its Demos account."
      : `The seller must have a web domain with a proven link to its Demos account. The link must not be older than ${formatMaxAge(member.maxAge)}.`;
  }
  if (
    member.scheme === "lei" &&
    member.verificationRequired === true &&
    method === "consensus-backed-proxy"
  ) {
    return member.maxAge === undefined
      ? "The seller must name a company number that is current in the public register. This doesn't prove that the seller is that company."
      : `The seller must name a company number that is current in the public register. The check must not be older than ${formatMaxAge(member.maxAge)}. This doesn't prove that the seller is that company.`;
  }
  if (
    member.scheme === "cci-web2" &&
    member.verificationRequired === false &&
    member.parameters === undefined
  ) {
    return "The seller must name at least one linked account (Twitter/X, GitHub, Discord or Telegram). Nobody checks it.";
  }
  if (!member.verificationRequired) {
    return `The seller must name a ${member.scheme} credential. Nobody checks it.`;
  }
  return member.maxAge === undefined
    ? `The seller must have a checked ${member.scheme} credential.`
    : `The seller must have a checked ${member.scheme} credential. The check must not be older than ${formatMaxAge(member.maxAge)}.`;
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
  if (parsedBase === null) {
    throw new TypeError("base must be a valid BundleRequirement");
  }
  if (!isValidRecipes(recipes)) {
    throw new TypeError("recipes must have null or positive safe integer versions");
  }

  const hasAnyRecipe = recipes.domain !== null || recipes.lei !== null;
  const domainAges: readonly (number | null)[] =
    recipes.domain === null ? [null] : [null, ...CREDENTIAL_AGE_DAYS];
  const leiAges: readonly (number | null)[] =
    recipes.lei === null ? [null] : [null, ...CREDENTIAL_AGE_DAYS];
  const accountOptions: readonly boolean[] = hasAnyRecipe ? [false, true] : [false];

  const map = new Map<string, Readonly<BundleRequirement>>();
  for (const domainDays of domainAges) {
    for (const leiDays of leiAges) {
      for (const namesAccount of accountOptions) {
        const built = buildRequirement(
          parsedBase,
          domainDays === null
            ? null
            : { recipeVersion: recipes.domain!, maxAgeSec: domainDays * DAY_SEC },
          leiDays === null
            ? null
            : { recipeVersion: recipes.lei!, maxAgeSec: leiDays * DAY_SEC },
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
  const entries = readPlainOwnEntries(now);
  if (entries === null || entries.get("registry") !== true) {
    return Object.freeze({ domain: false, lei: false, namesAccount: false });
  }
  const hasAnyReleaseRecipe =
    RELEASE_RECIPES.domain !== null || RELEASE_RECIPES.lei !== null;
  const minAgeSec = CREDENTIAL_AGE_DAYS[0]! * DAY_SEC;

  const domainNow = entries.get("domain");
  const leiNow = entries.get("lei");
  const domain =
    RELEASE_RECIPES.domain !== null &&
    isValidCheckableEntry(domainNow) &&
    domainNow.recipeVersion === RELEASE_RECIPES.domain &&
    domainNow.defaultMaxAgeSec >= minAgeSec;
  const lei =
    RELEASE_RECIPES.lei !== null &&
    isValidCheckableEntry(leiNow) &&
    leiNow.recipeVersion === RELEASE_RECIPES.lei &&
    leiNow.defaultMaxAgeSec >= minAgeSec;
  return Object.freeze({
    domain,
    lei,
    namesAccount: hasAnyReleaseRecipe,
  });
}

/** The requirement for a choice, looked up by hash in `possibleRequirements(base)`. */
export function requirementFor(
  base: Readonly<BundleRequirement>,
  choice: Readonly<CredentialChoice>,
  ages: Readonly<AgeSetting>,
  now: CheckableNow,
): Result<Readonly<BundleRequirement>> {
  const parsedBase = parseRequirementSafe(base);
  if (parsedBase === null) {
    return requirementRefusal("REQUIREMENT-MALFORMED", MALFORMED_REASON);
  }
  if (!hasBaseRequirement(parsedBase)) {
    return requirementRefusal(
      "REQUIREMENT-WEAKER",
      "The base requirement is missing proof of identity control.",
    );
  }
  const parsedChoice = parseChoice(choice);
  if (parsedChoice === null) {
    return requirementRefusal("REQUIREMENT-MALFORMED", MALFORMED_REASON);
  }
  const parsedAges = readAgeSetting(ages);
  if (!parsedAges.ok) return parsedAges;

  if (!parsedChoice.domain && !parsedChoice.lei && !parsedChoice.namesAccount) {
    return deepFreeze({ ok: true, value: buildRequirement(parsedBase, null, null, false) });
  }

  const nowEntries = readPlainOwnEntries(now);
  if (nowEntries === null || nowEntries.get("registry") !== true) {
    return requirementRefusal("REQUIREMENT-NOT-OFFERED", NOT_OFFERED_REASON);
  }

  let domainSpec: { recipeVersion: number; maxAgeSec: number } | null = null;
  if (parsedChoice.domain) {
    const domainNow = nowEntries.get("domain");
    if (!isValidCheckableEntry(domainNow)) {
      return requirementRefusal("REQUIREMENT-NOT-OFFERED", NOT_OFFERED_REASON);
    }
    const maxAgeSec = (parsedAges.value.domain ?? parsedAges.value.all) * DAY_SEC;
    if (maxAgeSec > domainNow.defaultMaxAgeSec) {
      const maxDays = Math.floor(domainNow.defaultMaxAgeSec / DAY_SEC);
      return requirementRefusal(
        "REQUIREMENT-AGE-NOT-OFFERED",
        `The rules for this check allow at most ${maxDays} days.`,
      );
    }
    domainSpec = { recipeVersion: domainNow.recipeVersion, maxAgeSec };
  }

  let leiSpec: { recipeVersion: number; maxAgeSec: number } | null = null;
  if (parsedChoice.lei) {
    const leiNow = nowEntries.get("lei");
    if (!isValidCheckableEntry(leiNow)) {
      return requirementRefusal("REQUIREMENT-NOT-OFFERED", NOT_OFFERED_REASON);
    }
    const maxAgeSec = (parsedAges.value.lei ?? parsedAges.value.all) * DAY_SEC;
    if (maxAgeSec > leiNow.defaultMaxAgeSec) {
      const maxDays = Math.floor(leiNow.defaultMaxAgeSec / DAY_SEC);
      return requirementRefusal(
        "REQUIREMENT-AGE-NOT-OFFERED",
        `The rules for this check allow at most ${maxDays} days.`,
      );
    }
    leiSpec = { recipeVersion: leiNow.recipeVersion, maxAgeSec };
  }

  const candidate = buildRequirement(
    parsedBase,
    domainSpec,
    leiSpec,
    parsedChoice.namesAccount,
  );
  const allowed = possibleRequirements(parsedBase);
  const entry = allowed.get(requirementHash(candidate));
  if (entry === undefined) {
    return requirementRefusal("REQUIREMENT-NOT-OFFERED", NOT_OFFERED_REASON);
  }
  return deepFreeze({ ok: true, value: entry });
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
    const entries = readPlainOwnEntries(item);
    if (entries === null) {
      sawUnknown = true;
      continue;
    }
    const claim = entries.get("claim");
    if (typeof claim !== "string") continue;
    const parsedClaim = parseCanonicalClaimReference(claim);
    if (
      !parsedClaim ||
      parsedClaim.schemeStatus !== "registered" ||
      parsedClaim.identity.scheme !== member.scheme
    ) {
      continue;
    }
    if (entries.get("standing") !== "checked") continue;

    const decision = entries.get("decision");
    const reason = entries.get("reason");
    if (decision === "pass") {
      const validUntil = entries.get("validUntil");
      const countsUntil = entries.get("countsUntil");
      const verifiedAt = entries.get("verifiedAt");
      const fetchedAt = entries.get("fetchedAt");
      if (
        entries.get("controlled") !== true ||
        reason !== "authenticated" ||
        !isDisplayableTimestamp(verifiedAt) ||
        !isDisplayableTimestamp(validUntil) ||
        !isDisplayableTimestamp(countsUntil) ||
        !isDisplayableTimestamp(fetchedAt) ||
        verifiedAt > validUntil ||
        verifiedAt > countsUntil ||
        countsUntil > validUntil ||
        fetchedAt > at
      ) {
        sawUnknown = true;
        continue;
      }
      const effective = credentialAt(
        {
          decision: "pass",
          reason: "authenticated",
          validUntil,
          countsUntil,
        },
        at,
      );
      if (effective.decision === "pass") return "current";
      if (effective.decision === "fail") sawEnded = true;
      else sawUnknown = true;
    } else if (
      decision === "fail" &&
      (reason === "proof-out-of-date" || reason === "older-than-limit")
    ) {
      sawEnded = true;
    } else {
      sawUnknown = true;
    }
  }

  if (sawUnknown) return "unknown";
  if (sawEnded) return "ended";
  return "unknown";
}

/** Whether each member that demands verification still stands at `at` (Unix ms). Pure.
 *  "unknown" goes before "ended". In a `oneOf` group one standing member is enough. */
export function requiredStanding(
  requirement: Readonly<BundleRequirement>,
  read: Readonly<CredentialRead> | null,
  at: number,
): "current" | "ended" | "unknown" {
  const parsed = parseRequirementSafe(requirement);
  if (parsed === null) return "unknown";

  const requiredVerified = parsed.required.filter((m) => m.verificationRequired);
  const groupsToCheck = (parsed.oneOf ?? []).filter((group) =>
    group.every((m) => m.verificationRequired),
  );
  if (requiredVerified.length === 0 && groupsToCheck.length === 0) {
    return "current";
  }

  if (!isDisplayableTimestamp(at) || read === null) return "unknown";
  const readEntries = readPlainOwnEntries(read, CREDENTIAL_READ_KEYS, CREDENTIAL_READ_KEYS.size);
  if (readEntries === null) return "unknown";
  const judgedAt = readEntries.get("judgedAt");
  if (!isDisplayableTimestamp(judgedAt) || at < judgedAt) return "unknown";
  const credentials = readPlainDenseArray(readEntries.get("credentials"), MAX_MEMBERS);
  if (credentials === null) return "unknown";

  let sawEnded = false;
  for (const member of requiredVerified) {
    const standing = credentialStandingForMember(member, credentials, at);
    if (standing === "unknown") return "unknown";
    if (standing === "ended") sawEnded = true;
  }

  for (const group of groupsToCheck) {
    let groupCurrent = false;
    let groupUnknown = false;
    for (const member of group) {
      const standing = credentialStandingForMember(member, credentials, at);
      if (standing === "current") {
        groupCurrent = true;
        break;
      }
      if (standing === "unknown") groupUnknown = true;
    }
    if (!groupCurrent) {
      if (groupUnknown) return "unknown";
      sawEnded = true;
    }
  }

  return sawEnded ? "ended" : "current";
}

/** One sentence for each member, for either side to read. The base member `did` gives none. */
export function describeRequirement(requirement: unknown): Result<readonly string[]> {
  const parsed = parseRequirementSafe(requirement);
  if (parsed === null) {
    return requirementRefusal("REQUIREMENT-MALFORMED", MALFORMED_REASON);
  }
  const sentences: string[] = [];
  for (const member of parsed.required) {
    if (parsed.primaryClaimSelector === "did" && isBaseDidMember(member)) continue;
    sentences.push(describeMember(member));
  }
  for (const group of parsed.oneOf ?? []) {
    const parts = group.map(describeMember);
    sentences.push(`At least one of: ${parts.join(" Or: ")}`);
  }
  return deepFreeze({ ok: true, value: sentences });
}

function ownMeetsMember(
  member: Readonly<ClaimRequirement>,
  own: readonly BundleClaim[],
  primaryClaimSelector: string | undefined,
): boolean {
  if (primaryClaimSelector === "did" && isBaseDidMember(member)) {
    return true;
  }
  if (member.parameters !== undefined) {
    const method = verificationMethodOf(member);
    const knownMethod =
      member.verificationRequired === true &&
      ((member.scheme === "domain" && method === "demos-gcr-domain") ||
        (member.scheme === "lei" && method === "consensus-backed-proxy"));
    if (!knownMethod) return false;
  }

  for (const claim of own) {
    const entries = readPlainOwnEntries(claim);
    if (entries === null) continue;
    const ref = entries.get("ref");
    if (typeof ref !== "string") continue;
    const parsed = parseCanonicalClaimReference(ref);
    if (
      !parsed ||
      parsed.schemeStatus !== "registered" ||
      parsed.identity.scheme !== member.scheme
    ) {
      continue;
    }
    if (!member.verificationRequired) return true;
    if (entries.get("verifiedBy") !== undefined) return true;
  }
  return false;
}

/** Which demands of the other side our own bundle can't meet, before anything is sent. */
export function unmetByOwnClaims(
  requirement: Readonly<BundleRequirement>,
  own: readonly BundleClaim[],
): readonly string[] {
  const parsed = parseRequirementSafe(requirement);
  if (parsed === null) {
    return Object.freeze([MALFORMED_REASON]);
  }
  const claims = readPlainDenseArray(own, MAX_MEMBERS);
  if (claims === null) {
    return Object.freeze([MALFORMED_REASON]);
  }
  const validClaims = claims as readonly BundleClaim[];
  const unmet: string[] = [];
  const seen = new Set<string>();
  const addUnmet = (scheme: string): void => {
    const line = `This seller asks for ${scheme}. This program can't show that.`;
    if (!seen.has(line)) {
      seen.add(line);
      unmet.push(line);
    }
  };

  for (const member of parsed.required) {
    if (!ownMeetsMember(member, validClaims, parsed.primaryClaimSelector)) {
      addUnmet(member.scheme);
    }
  }
  for (const group of parsed.oneOf ?? []) {
    if (group.some((member) => ownMeetsMember(member, validClaims, parsed.primaryClaimSelector))) {
      continue;
    }
    for (const member of group) {
      addUnmet(member.scheme);
    }
  }
  return Object.freeze(unmet);
}
