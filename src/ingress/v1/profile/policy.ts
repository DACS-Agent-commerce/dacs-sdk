// The Phase 1 profile policy and pure helpers
// for checking known profiles and formatting fixed version-mismatch reasons.
import { deepFreeze } from "../../../internal/deepFreeze.js";
import { isRecord } from "../../../internal/isRecord.js";
import { DACS_STANDARD_PIN } from "../../../version.js";
import { MODULE_NAMES, PHASE1_MODULE_VERSIONS, type ModuleVersions } from "../contract/moduleVersions.js";

export { MODULE_NAMES, PHASE1_MODULE_VERSIONS, type ModuleVersions };
export const PHASE1_PROFILE_ID = "dacs-testnet-tp1" as const;
export const PHASE1_PROFILE_REVISION = "PLACEHOLDER-PHASE1-REVISION" as const;
export const RECORD_WRITES_VALUES = Object.freeze(["before-agreement/v1"] as const);
export type RecordWrites = (typeof RECORD_WRITES_VALUES)[number];
export const PHASE1_RECORD_WRITES: RecordWrites = "before-agreement/v1";

/** Today's five profile fields, `modules`, and `recordWrites`. */
export interface Profile {
  readonly id: string;
  readonly revision: string;
  readonly base: string;
  readonly chainIdentity: string;
  readonly pinVersion: string;
  readonly modules: ModuleVersions;
  readonly recordWrites: RecordWrites;
}

export interface ProfilePolicy {
  readonly active: Omit<Profile, "chainIdentity" | "pinVersion">;
  readonly declared: readonly Profile[];
  readonly kept: readonly Profile[];
  readonly earlierRevisions: readonly string[];
  readonly refusedChainIdentities: readonly string[];
}

export const PHASE1_POLICY: ProfilePolicy = deepFreeze({
  active: {
    id: PHASE1_PROFILE_ID,
    revision: PHASE1_PROFILE_REVISION,
    base: DACS_STANDARD_PIN,
    modules: PHASE1_MODULE_VERSIONS,
    recordWrites: PHASE1_RECORD_WRITES,
  },
  declared: [],
  // TP-1 opens and signs nothing here. A store with an open TP-1 purchase is not taken over
  // (see the start check). Every later version stays in `kept`, and its purchases go on under it.
  kept: [],
  earlierRevisions: ["TP-1"],
  refusedChainIdentities: ["834375ad6381d9eedbaea18bfe841416fe680e00fa74b09ab711fde45d08e8e2"],
});

const VERSION = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;
const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
export const PROFILE_KEYS = Object.freeze(["id", "revision", "base", "chainIdentity", "pinVersion", "modules", "recordWrites"] as const);

export const isRecordWrites = (value: unknown): value is RecordWrites =>
  typeof value === "string" && (RECORD_WRITES_VALUES as readonly string[]).includes(value);

export const isVersion = (value: unknown): value is string => typeof value === "string" && VERSION.test(value);
export const isHex64 = (value: unknown): value is string => typeof value === "string" && HEX64.test(value);
export const isIdentifier = (value: unknown): value is string => typeof value === "string" && IDENTIFIER.test(value);

export const sameModules = (a: ModuleVersions, b: ModuleVersions): boolean =>
  MODULE_NAMES.every((name) => a[name] === b[name]);

export const sameProfile = (a: Profile, b: Profile): boolean =>
  a.id === b.id &&
  a.revision === b.revision &&
  a.base === b.base &&
  a.chainIdentity === b.chainIdentity &&
  a.pinVersion === b.pinVersion &&
  sameModules(a.modules, b.modules) &&
  a.recordWrites === b.recordWrites;

const copyModules = (modules: ModuleVersions): ModuleVersions =>
  Object.freeze({
    CORE: modules.CORE,
    "DACS-1": modules["DACS-1"],
    "DACS-2": modules["DACS-2"],
    "DACS-3": modules["DACS-3"],
    "DACS-4": modules["DACS-4"],
    "DACS-5": modules["DACS-5"],
  });

export const copyProfile = (profile: Profile): Profile =>
  Object.freeze({
    id: profile.id,
    revision: profile.revision,
    base: profile.base,
    chainIdentity: profile.chainIdentity,
    pinVersion: profile.pinVersion,
    modules: copyModules(profile.modules),
    recordWrites: profile.recordWrites,
  });

const formatModules = (modules: ModuleVersions): string =>
  MODULE_NAMES.map((name) => `${name} ${modules[name]}`).join(", ");

export const isProfileShape = (value: unknown): value is Profile => {
  if (!isRecord(value)) return false;
  if (Object.keys(value).length !== PROFILE_KEYS.length) return false;
  for (const key of PROFILE_KEYS) {
    if (!Object.hasOwn(value, key)) return false;
  }
  return (
    isIdentifier(value.id) &&
    isIdentifier(value.revision) &&
    typeof value.base === "string" &&
    HEX40.test(value.base) &&
    isHex64(value.chainIdentity) &&
    isIdentifier(value.pinVersion) &&
    isModuleVersions(value.modules) &&
    isRecordWrites(value.recordWrites)
  );
};

/** The versions of every profile the policy names, so there is no set without its whole profile. */
export const moduleVersionsOf = (policy: ProfilePolicy): readonly ModuleVersions[] => {
  const out: ModuleVersions[] = [];
  for (const modules of [policy.active.modules, ...policy.declared.map((p) => p.modules), ...policy.kept.map((p) => p.modules)]) {
    if (!out.some((existing) => sameModules(existing, modules))) out.push(copyModules(modules));
  }
  return Object.freeze(out);
};

export const KNOWN_MODULE_VERSIONS: readonly ModuleVersions[] = moduleVersionsOf(PHASE1_POLICY);

/** Every revision that may continue here: `active` and `kept` (excluding `earlierRevisions`). */
export const revisionsOf = (policy: ProfilePolicy): readonly string[] => {
  const out: string[] = [];
  for (const revision of [policy.active.revision, ...policy.kept.map((p) => p.revision)]) {
    if (!policy.earlierRevisions.includes(revision) && !out.includes(revision)) out.push(revision);
  }
  return Object.freeze(out);
};

/** Whether `value` has exactly the six names of `MODULE_NAMES`, each matching `major.minor`. */
export const isModuleVersions = (value: unknown): value is ModuleVersions => {
  if (!isRecord(value)) return false;
  if (Object.keys(value).length !== MODULE_NAMES.length) return false;
  return MODULE_NAMES.every((name) => Object.hasOwn(value, name) && isVersion(value[name]));
};

/**
 * Whether a saved job may carry `profile` here: not on a refused chain identity,
 * on `own.chainIdentity`, and equal (whole profile) to `own` or to an entry of
 * `policy.kept`.
 */
export const isKnownProfile = (
  profile: unknown,
  own: Profile,
  policy: ProfilePolicy = PHASE1_POLICY,
): profile is Profile => {
  if (!isProfileShape(profile)) return false;
  if (policy.earlierRevisions.includes(profile.revision)) return false;
  if (policy.refusedChainIdentities.includes(profile.chainIdentity)) return false;
  if (profile.chainIdentity !== own.chainIdentity) return false;
  return (
    sameProfile(profile, own) ||
    policy.kept.some((candidate) => sameProfile(profile, candidate))
  );
};

/** The sentence that says which version is needed, or undefined when no version differs. */
export function versionReason(
  received: unknown,
  needed: Profile,
  policy: ProfilePolicy = PHASE1_POLICY,
): string | undefined {
  if (!isRecord(received)) return undefined;
  if (!Object.hasOwn(received, "revision") || typeof received.revision !== "string" || received.revision === "") {
    return undefined;
  }
  const revision = received.revision;
  if (revision !== needed.revision && policy.earlierRevisions.includes(revision)) {
    return `The other side uses profile ${revision}. Needed here: profile ${needed.revision}.`;
  }
  if (!Object.hasOwn(received, "modules") || !isModuleVersions(received.modules)) {
    return `needs ${formatModules(needed.modules)}; received no such list`;
  }
  const modules = received.modules;
  const diffName = MODULE_NAMES.find((name) => modules[name] !== needed.modules[name]);
  if (diffName === undefined) return undefined;
  const receivedVersion = modules[diffName];
  const knownVersion = moduleVersionsOf(policy).some((versions) => versions[diffName] === receivedVersion);
  if (!knownVersion) {
    return `needs ${diffName} ${needed.modules[diffName]}, received an unknown version`;
  }
  const knownRevision =
    revision === needed.revision ||
    revisionsOf(policy).includes(revision) ||
    (!policy.earlierRevisions.includes(revision) && policy.declared.some((p) => p.revision === revision));
  if (knownRevision) {
    return `needs ${diffName} ${needed.modules[diffName]}, received ${receivedVersion}`;
  }
  return undefined;
}
