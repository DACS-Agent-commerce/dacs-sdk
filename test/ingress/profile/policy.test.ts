import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  KNOWN_MODULE_VERSIONS,
  MODULE_NAMES,
  PHASE1_MODULE_VERSIONS,
  PHASE1_POLICY,
  PHASE1_PROFILE_ID,
  PHASE1_PROFILE_REVISION,
  isKnownProfile,
  isModuleVersions,
  moduleVersionsOf,
  revisionsOf,
  versionReason,
  type ModuleVersions,
  type Profile,
  type ProfilePolicy,
} from "../../../src/ingress/v1/profile/policy.js";
import { PHASE1_PROFILE_REVISION as EVIDENCE_PHASE1_PROFILE_REVISION } from "../../../src/substrate/evidence/types.js";
import { DACS_STANDARD_PIN } from "../../../src/version.js";
import {
  TESTNET_PROFILE_TP1,
  TP1_PROFILE_ID,
  TP1_PROFILE_REVISIONS,
  TP1_REFUSED_FIXTURE_CHAIN_IDENTITIES,
} from "../../../src/wire/profile.js";

const CHAIN = "a".repeat(64);
const OTHER_CHAIN = "b".repeat(64);
const FIXTURE_CHAIN = "834375ad6381d9eedbaea18bfe841416fe680e00fa74b09ab711fde45d08e8e2";

const makeProfile = (overrides: Partial<Profile> = {}): Profile => ({
  id: PHASE1_PROFILE_ID,
  revision: PHASE1_PROFILE_REVISION,
  base: DACS_STANDARD_PIN,
  chainIdentity: CHAIN,
  pinVersion: "pin-v1",
  modules: { ...PHASE1_MODULE_VERSIONS },
  recordWrites: "before-agreement/v1",
  ...overrides,
});

const OLD_MODULES: ModuleVersions = Object.freeze({
  CORE: "0.3",
  "DACS-1": "0.7",
  "DACS-2": "0.6",
  "DACS-3": "0.5",
  "DACS-4": "0.8",
  "DACS-5": "0.5",
});

const NEW_MODULES: ModuleVersions = Object.freeze({
  CORE: "0.4",
  "DACS-1": "0.8",
  "DACS-2": "0.6",
  "DACS-3": "0.5",
  "DACS-4": "0.8",
  "DACS-5": "0.5",
});

const OLD_PROFILE: Profile = makeProfile({ revision: "R1", modules: OLD_MODULES });
const NEW_PROFILE: Profile = makeProfile({ revision: "R2", modules: NEW_MODULES });

const TWO_VERSION_POLICY: ProfilePolicy = {
  active: { id: NEW_PROFILE.id, revision: NEW_PROFILE.revision, base: NEW_PROFILE.base, modules: NEW_PROFILE.modules, recordWrites: NEW_PROFILE.recordWrites },
  declared: [NEW_PROFILE],
  kept: [OLD_PROFILE],
  earlierRevisions: ["TP-1"],
  refusedChainIdentities: [FIXTURE_CHAIN],
};

// Local register of every profile ever declared in this release. Empty until the first profile is declared.
const EVER_DECLARED_PROFILES: readonly Profile[] = [];

const sameModules = (a: ModuleVersions, b: ModuleVersions): boolean =>
  MODULE_NAMES.every((name) => a[name] === b[name]);

const sameProfile = (a: Profile, b: Profile): boolean =>
  a.id === b.id &&
  a.revision === b.revision &&
  a.base === b.base &&
  a.chainIdentity === b.chainIdentity &&
  a.pinVersion === b.pinVersion &&
  sameModules(a.modules, b.modules);

function checkDeclaredHistory(policy: ProfilePolicy, history: readonly Profile[]): string[] {
  const problems: string[] = [];
  const present = [...policy.declared, ...policy.kept];
  for (const expected of history) {
    if (!present.some((item) => sameProfile(item, expected))) {
      problems.push(`missing:${expected.revision}`);
    }
  }
  for (const item of present) {
    if (policy.earlierRevisions.includes(item.revision)) problems.push(`refused:${item.revision}`);
    if (!history.some((expected) => sameProfile(item, expected))) {
      problems.push(`unlisted:${item.revision}`);
    }
  }
  const seen = new Map<string, ModuleVersions>();
  for (const item of [...history, ...present]) {
    const prior = seen.get(item.revision);
    if (prior && !sameModules(prior, item.modules)) {
      problems.push(`reused:${item.revision}`);
    }
    seen.set(item.revision, item.modules);
  }
  return problems;
}

describe("profile policy", () => {
  it("freezes the module versions before the policy is assembled", async () => {
    vi.resetModules();
    const versions = await import("../../../src/ingress/v1/contract/moduleVersions.js");
    expect(Object.isFrozen(versions.MODULE_NAMES)).toBe(true);
    expect(Object.isFrozen(versions.PHASE1_MODULE_VERSIONS)).toBe(true);
  });

  it("uses the Phase 1 module versions object for the wire tuple", () => {
    expect(TESTNET_PROFILE_TP1.tuple).toBe(PHASE1_MODULE_VERSIONS);
  });

  it("matches today's SDK profile constants and starts with no declared or kept profiles", () => {
    expect(PHASE1_PROFILE_ID).toBe(TP1_PROFILE_ID);
    expect(PHASE1_PROFILE_REVISION).toBe("PLACEHOLDER-PHASE1-REVISION");
    expect(PHASE1_MODULE_VERSIONS).toStrictEqual(TESTNET_PROFILE_TP1.tuple);
    expect(MODULE_NAMES).toEqual(["CORE", "DACS-1", "DACS-2", "DACS-3", "DACS-4", "DACS-5"]);
    expect(PHASE1_POLICY.active).toStrictEqual({
      id: PHASE1_PROFILE_ID,
      revision: PHASE1_PROFILE_REVISION,
      base: DACS_STANDARD_PIN,
      modules: PHASE1_MODULE_VERSIONS,
      recordWrites: "before-agreement/v1",
    });
    expect(PHASE1_POLICY.declared).toStrictEqual([]);
    expect(PHASE1_POLICY.kept).toStrictEqual([]);
    expect(PHASE1_POLICY.earlierRevisions).toStrictEqual(["TP-1"]);
    expect(TP1_PROFILE_REVISIONS).toStrictEqual(["TP-1"]);
    expect(TP1_PROFILE_REVISIONS).not.toContain(PHASE1_POLICY.active.revision);
    expect(PHASE1_POLICY.refusedChainIdentities).toStrictEqual(TP1_REFUSED_FIXTURE_CHAIN_IDENTITIES);

    expect(Object.isFrozen(MODULE_NAMES)).toBe(true);
    expect(Object.isFrozen(PHASE1_MODULE_VERSIONS)).toBe(true);
    expect(Object.isFrozen(PHASE1_POLICY)).toBe(true);
    expect(Object.isFrozen(PHASE1_POLICY.active)).toBe(true);
    expect(Object.isFrozen(PHASE1_POLICY.active.modules)).toBe(true);
    expect(Object.isFrozen(PHASE1_POLICY.declared)).toBe(true);
    expect(Object.isFrozen(PHASE1_POLICY.kept)).toBe(true);
    expect(Object.isFrozen(PHASE1_POLICY.earlierRevisions)).toBe(true);
    expect(Object.isFrozen(PHASE1_POLICY.refusedChainIdentities)).toBe(true);
  });

  it("derives known module versions and readable revisions from the policy's profiles", () => {
    expect(KNOWN_MODULE_VERSIONS).toStrictEqual(moduleVersionsOf(PHASE1_POLICY));
    expect(KNOWN_MODULE_VERSIONS).toStrictEqual([PHASE1_MODULE_VERSIONS]);
    expect(Object.isFrozen(KNOWN_MODULE_VERSIONS)).toBe(true);

    const derived = moduleVersionsOf(TWO_VERSION_POLICY);
    expect(derived).toStrictEqual([NEW_MODULES, OLD_MODULES]);
    expect(Object.isFrozen(derived)).toBe(true);
    expect(derived.every((entry) => Object.isFrozen(entry))).toBe(true);

    expect(revisionsOf(PHASE1_POLICY)).toStrictEqual([PHASE1_PROFILE_REVISION]);
    expect(revisionsOf(TWO_VERSION_POLICY)).toStrictEqual(["R2", "R1"]);
    expect(revisionsOf(TWO_VERSION_POLICY)).not.toContain("TP-1");
    expect(Object.isFrozen(revisionsOf(TWO_VERSION_POLICY))).toBe(true);
  });

  it("accepts only objects with the six canonical major.minor module versions", () => {
    expect(isModuleVersions(PHASE1_MODULE_VERSIONS)).toBe(true);
    expect(isModuleVersions({ ...PHASE1_MODULE_VERSIONS, CORE: "0.10", "DACS-1": "12.0" })).toBe(true);

    const missingCore: Record<string, unknown> = { ...PHASE1_MODULE_VERSIONS };
    delete missingCore.CORE;
    const inherited = Object.create({ CORE: "0.3" }) as Record<string, unknown>;
    for (const name of MODULE_NAMES.slice(1)) inherited[name] = PHASE1_MODULE_VERSIONS[name];

    const rejected: Record<string, unknown> = {
      null: null,
      undefined: undefined,
      array: ["0.3"],
      string: "0.3",
      missingCore,
      extraMember: { ...PHASE1_MODULE_VERSIONS, EXTRA: "1.0" },
      leadingZeroMajor: { ...PHASE1_MODULE_VERSIONS, CORE: "00.3" },
      leadingZeroMinor: { ...PHASE1_MODULE_VERSIONS, CORE: "0.03" },
      threeParts: { ...PHASE1_MODULE_VERSIONS, CORE: "0.3.0" },
      withPrefix: { ...PHASE1_MODULE_VERSIONS, CORE: "v0.3" },
      withSpace: { ...PHASE1_MODULE_VERSIONS, CORE: " 0.3" },
      nonString: { ...PHASE1_MODULE_VERSIONS, CORE: 0.3 },
      inherited,
    };
    for (const [label, candidate] of Object.entries(rejected)) {
      expect(isModuleVersions(candidate), label).toBe(false);
    }
  });

  it("names TP-1 only in a refusal even with a complete entry in kept", () => {
    const first = { ...OLD_PROFILE, revision: "TP-1" };
    const policy = { ...TWO_VERSION_POLICY, kept: [first, OLD_PROFILE] };
    expect(PHASE1_POLICY.kept.map((entry) => entry.revision)).not.toContain(first.revision);
    expect(checkDeclaredHistory(policy, [first, OLD_PROFILE, NEW_PROFILE])).toEqual(["refused:TP-1"]);
    expect(revisionsOf(policy)).toEqual([NEW_PROFILE.revision, OLD_PROFILE.revision]);
    expect(isKnownProfile(first, NEW_PROFILE, policy)).toBe(false);
    expect(isKnownProfile(OLD_PROFILE, NEW_PROFILE, policy)).toBe(true);
    expect(versionReason(first, NEW_PROFILE, policy)).toBe(
      `The other side uses profile TP-1. Needed here: profile ${NEW_PROFILE.revision}.`,
    );
  });

  it("never keeps a declared-only revision and uses declared only for refusal wording", () => {
    const declaredOnlyModules: ModuleVersions = { ...OLD_MODULES, CORE: "0.2" };
    const declaredOnly = makeProfile({ revision: "R-DECLARED", modules: declaredOnlyModules });
    const policy: ProfilePolicy = { ...TWO_VERSION_POLICY, declared: [NEW_PROFILE, declaredOnly] };
    expect(revisionsOf(policy)).toStrictEqual([NEW_PROFILE.revision, OLD_PROFILE.revision]);
    expect(revisionsOf(policy)).not.toContain("R-DECLARED");
    expect(isKnownProfile(declaredOnly, NEW_PROFILE, policy)).toBe(false);
    expect(versionReason(declaredOnly, NEW_PROFILE, policy)).toBe("needs CORE 0.4, received 0.2");
  });


  it("uses policy.declared only to shape version reasons and admits nothing from it", () => {
    const declaredOnly = makeProfile({ revision: "R-DECLARED", modules: { ...NEW_MODULES, CORE: "0.5" } });
    const policy: ProfilePolicy = { ...TWO_VERSION_POLICY, declared: [NEW_PROFILE, declaredOnly], kept: [] };
    expect(isKnownProfile(declaredOnly, NEW_PROFILE, policy)).toBe(false);
    expect(versionReason(declaredOnly, NEW_PROFILE, policy)).toBe("needs CORE 0.4, received 0.5");
    expect(versionReason(declaredOnly, NEW_PROFILE, { ...policy, declared: [NEW_PROFILE] })).toBe(
      "needs CORE 0.4, received an unknown version",
    );
  });

  it("keeps every declared profile whole and rejects changed fields, undeclared revisions, and refused chains", () => {
    expect(checkDeclaredHistory(PHASE1_POLICY, EVER_DECLARED_PROFILES)).toStrictEqual([]);

    expect(checkDeclaredHistory({ ...TWO_VERSION_POLICY, kept: [] }, [NEW_PROFILE, OLD_PROFILE])).toContain("missing:R1");
    expect(
      checkDeclaredHistory(
        { ...TWO_VERSION_POLICY, kept: [{ ...OLD_PROFILE, pinVersion: "pin-changed" }] },
        [NEW_PROFILE, OLD_PROFILE],
      ),
    ).toEqual(expect.arrayContaining(["missing:R1", "unlisted:R1"]));
    expect(
      checkDeclaredHistory(
        { ...TWO_VERSION_POLICY, kept: [{ ...OLD_PROFILE, modules: { ...OLD_MODULES, CORE: "0.5" } }] },
        [NEW_PROFILE, OLD_PROFILE],
      ),
    ).toContain("reused:R1");
    expect(
      checkDeclaredHistory(TWO_VERSION_POLICY, [NEW_PROFILE]),
    ).toContain("unlisted:R1");

    expect(isKnownProfile(NEW_PROFILE, NEW_PROFILE, TWO_VERSION_POLICY)).toBe(true);
    expect(isKnownProfile(OLD_PROFILE, NEW_PROFILE, TWO_VERSION_POLICY)).toBe(true);

    const refusedPolicy: ProfilePolicy = {
      ...TWO_VERSION_POLICY,
      declared: [makeProfile({ revision: "R2", modules: NEW_MODULES, chainIdentity: FIXTURE_CHAIN })],
    };
    const refusedOwn = makeProfile({ revision: "R2", modules: NEW_MODULES, chainIdentity: FIXTURE_CHAIN });
    expect(isKnownProfile(refusedOwn, refusedOwn, refusedPolicy)).toBe(false);

    const otherChainPolicy: ProfilePolicy = {
      ...TWO_VERSION_POLICY,
      kept: [{ ...OLD_PROFILE, chainIdentity: OTHER_CHAIN }],
    };
    expect(isKnownProfile({ ...OLD_PROFILE, chainIdentity: OTHER_CHAIN }, NEW_PROFILE, otherChainPolicy)).toBe(false);

    const rejected: Record<string, unknown> = {
      undeclaredRevision: { ...OLD_PROFILE, revision: "R99" },
      differentId: { ...OLD_PROFILE, id: "other-profile" },
      differentBase: { ...OLD_PROFILE, base: "0".repeat(40) },
      differentChain: { ...OLD_PROFILE, chainIdentity: OTHER_CHAIN },
      differentPinVersion: { ...OLD_PROFILE, pinVersion: "pin-v2" },
      differentModuleVersion: { ...OLD_PROFILE, modules: { ...OLD_MODULES, "DACS-5": "0.6" } },
      refusedChain: { ...OLD_PROFILE, chainIdentity: FIXTURE_CHAIN },
      missingField: { id: OLD_PROFILE.id, revision: OLD_PROFILE.revision },
      extraField: { ...OLD_PROFILE, extra: true },
      shortBase: { ...OLD_PROFILE, base: "0".repeat(39) },
      uppercaseHexChain: { ...OLD_PROFILE, chainIdentity: "A".repeat(64) },
      badPinVersion: { ...OLD_PROFILE, pinVersion: " pin-v1" },
      nullValue: null,
    };
    for (const [label, candidate] of Object.entries(rejected)) {
      expect(isKnownProfile(candidate, NEW_PROFILE, TWO_VERSION_POLICY), label).toBe(false);
    }
  });

  it("formats fixed mismatch sentences without repeating unknown values", () => {
    expect(versionReason({ ...NEW_PROFILE, revision: "TP-1" }, NEW_PROFILE, TWO_VERSION_POLICY)).toBe(
      "The other side uses profile TP-1. Needed here: profile R2.",
    );
    expect(versionReason(OLD_PROFILE, NEW_PROFILE, TWO_VERSION_POLICY)).toBe("needs CORE 0.4, received 0.3");
    expect(
      versionReason(
        { ...NEW_PROFILE, modules: { ...NEW_MODULES, "DACS-1": "0.7" } },
        NEW_PROFILE,
        TWO_VERSION_POLICY,
      ),
    ).toBe("needs DACS-1 0.8, received 0.7");
    expect(
      versionReason(
        { ...NEW_PROFILE, modules: { ...NEW_MODULES, CORE: "9.9" } },
        NEW_PROFILE,
        TWO_VERSION_POLICY,
      ),
    ).toBe("needs CORE 0.4, received an unknown version");
    expect(
      versionReason(
        { ...NEW_PROFILE, revision: "UNLISTED-99", modules: { ...NEW_MODULES, "DACS-5": "9.9" } },
        NEW_PROFILE,
        TWO_VERSION_POLICY,
      ),
    ).toBe("needs DACS-5 0.5, received an unknown version");

    const missingList = "needs CORE 0.4, DACS-1 0.8, DACS-2 0.6, DACS-3 0.5, DACS-4 0.8, DACS-5 0.5; received no such list";
    expect(versionReason({ ...NEW_PROFILE, modules: undefined }, NEW_PROFILE, TWO_VERSION_POLICY)).toBe(missingList);
    expect(versionReason({ ...NEW_PROFILE, modules: { CORE: "0.4" } }, NEW_PROFILE, TWO_VERSION_POLICY)).toBe(missingList);
    expect(
      versionReason({ ...NEW_PROFILE, modules: { ...NEW_MODULES, CORE: "secret-token" } }, NEW_PROFILE, TWO_VERSION_POLICY),
    ).toBe(missingList);

    expect(versionReason({ ...OLD_PROFILE, revision: "UNLISTED-REV" }, NEW_PROFILE, TWO_VERSION_POLICY)).toBeUndefined();
    expect(versionReason({ ...NEW_PROFILE, revision: "UNLISTED-REV" }, NEW_PROFILE, TWO_VERSION_POLICY)).toBeUndefined();
    expect(versionReason({ ...NEW_PROFILE, id: "other-id" }, NEW_PROFILE, TWO_VERSION_POLICY)).toBeUndefined();
    expect(versionReason({ ...NEW_PROFILE, base: "0".repeat(40) }, NEW_PROFILE, TWO_VERSION_POLICY)).toBeUndefined();
    expect(versionReason({ ...NEW_PROFILE, chainIdentity: OTHER_CHAIN }, NEW_PROFILE, TWO_VERSION_POLICY)).toBeUndefined();
    expect(versionReason({ ...NEW_PROFILE, pinVersion: "pin-v9" }, NEW_PROFILE, TWO_VERSION_POLICY)).toBeUndefined();
    expect(versionReason(NEW_PROFILE, NEW_PROFILE, TWO_VERSION_POLICY)).toBeUndefined();
    expect(versionReason(null, NEW_PROFILE, TWO_VERSION_POLICY)).toBeUndefined();
    expect(versionReason({}, NEW_PROFILE, TWO_VERSION_POLICY)).toBeUndefined();
    expect(versionReason({ ...NEW_PROFILE, revision: "" }, NEW_PROFILE, TWO_VERSION_POLICY)).toBeUndefined();
    expect(versionReason(Object.create({ revision: "TP-1" }), NEW_PROFILE, TWO_VERSION_POLICY)).toBeUndefined();
    expect(versionReason(Object.assign(Object.create({ modules: NEW_MODULES }), { revision: "R2" }), NEW_PROFILE, TWO_VERSION_POLICY)).toBe(
      missingList,
    );
  });

  it("ties ingress and evidence PHASE1_PROFILE_REVISION definitions", () => {
    expect(EVIDENCE_PHASE1_PROFILE_REVISION).toBe(PHASE1_POLICY.active.revision);
  });

  it("keeps policy.ts free of store, clock, network, environment, and wire dependencies", () => {
    const source = readFileSync("src/ingress/v1/profile/policy.ts", "utf8");
    const forbidden = [
      /["']node:/,
      /\/wire\//,
      /\bprocess\b/,
      /\bDate\b/,
      /\bperformance\b/,
      /\bfetch\b/,
      /\bMath\.random\b/,
      /\bcrypto\b/,
      /\bglobalThis\b/,
    ];
    for (const pattern of forbidden) {
      expect(source, String(pattern)).not.toMatch(pattern);
    }
  });
});
