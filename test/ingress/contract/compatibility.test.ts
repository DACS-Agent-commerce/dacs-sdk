import { describe, expect, it } from "vitest";
import type { BundleRequirement } from "../../../src/artifacts/types.js";
import {
  APPROVED_POLICY_DIGESTS,
  CREDENTIAL_AGE_DAYS,
  DAY_SEC,
  DEFAULT_CREDENTIAL_AGE_DAYS,
  POLICY_REFUSALS,
  approvedPolicy,
  onePolicy,
  policyIn,
  type LocalPolicy,
  type Policy,
} from "../../../src/ingress/v1/contract/compatibility.js";
import { REFUSALS } from "../../../src/ingress/v1/contract/refusals.js";
import type { Result } from "../../../src/ingress/v1/contract/types.js";
import { PHASE1_POLICY, PHASE1_PROFILE_REVISION } from "../../../src/ingress/v1/profile/policy.js";

const BASE_REQUIREMENT: Readonly<BundleRequirement> = {
  requirementVersion: "1",
  required: [{ scheme: "did", verificationRequired: false }],
  preferredPresentation: "any",
  primaryClaimSelector: "did",
};

const POLICY: Policy = {
  versions: PHASE1_POLICY.active,
  jobIds: "JID-1",
  sellerRequirement: BASE_REQUIREMENT,
  maxClockError: null,
  maxFutureSkewMs: null,
  signing: null,
  maxEncodedWriteBytes: null,
  finalResultFrom: null,
};

const POLICY_DIGEST = "eafe045ec7849cac262b011de54bb335ea0180e8d63c2c643d1a7a3dfa35adda";

const COMPLETE: Policy = {
  ...POLICY,
  maxClockError: 5_000,
  maxFutureSkewMs: 30_000,
  signing: { shardSize: 4, commitLock: true, widePoolFrom: 1_440 },
  maxEncodedWriteBytes: 65_536,
  finalResultFrom: 1,
};

const NULLABLE_MEMBERS = [
  "maxClockError",
  "maxFutureSkewMs",
  "signing",
  "maxEncodedWriteBytes",
  "finalResultFrom",
] as const;

const policyError = (code: string, cause: string, next: string) => ({
  ok: false as const,
  error: { code, cause, effect: "none" as const, next },
});

const reverseKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(reverseKeys);
  if (value === null || typeof value !== "object") return value;
  const entries = Object.entries(value as Record<string, unknown>).reverse();
  return Object.fromEntries(entries.map(([key, item]) => [key, reverseKeys(item)]));
};

const mustAccept = (found: readonly Policy[]): LocalPolicy => {
  const result = onePolicy(found);
  if (!result.ok) throw new Error(`expected accepted policy, got ${result.error.code}`);
  return result.value;
};

describe("compatibility", () => {
  it("accepts the one record for the agreed versions, whatever the order of its members", () => {
    const base = mustAccept([POLICY]);
    expect(base.policy).toBe(POLICY);
    expect(base.digest).toMatch(/^[0-9a-f]{64}$/);

    const reversed = mustAccept([reverseKeys(POLICY) as Policy]);
    expect(reversed.digest).toBe(base.digest);

    const complete = mustAccept([COMPLETE]);
    const changed: Record<string, Policy> = {
      sellerRequirement: {
        ...COMPLETE,
        sellerRequirement: { ...BASE_REQUIREMENT, preferredPresentation: "per-claim" },
      },
      maxClockError: { ...COMPLETE, maxClockError: 6_000 },
      maxFutureSkewMs: { ...COMPLETE, maxFutureSkewMs: 31_000 },
      signing: { ...COMPLETE, signing: { shardSize: 8, commitLock: false } },
      maxEncodedWriteBytes: { ...COMPLETE, maxEncodedWriteBytes: 131_072 },
      finalResultFrom: { ...COMPLETE, finalResultFrom: "not-active" },
    };
    for (const [name, policy] of Object.entries(changed)) {
      const next = mustAccept([policy]);
      expect(next.digest, name).not.toBe(complete.digest);
    }
  });

  it("binds the wider pool height to the digest and distinguishes unknown from never", () => {
    const signing = { shardSize: 4, commitLock: true };
    const unknown = mustAccept([{ ...COMPLETE, signing }]);
    const never = mustAccept([{ ...COMPLETE, signing: { ...signing, widePoolFrom: null } }]);
    const genesis = mustAccept([{ ...COMPLETE, signing: { ...signing, widePoolFrom: 0 } }]);
    const later = mustAccept([COMPLETE]);

    expect(unknown.policy.signing).not.toHaveProperty("widePoolFrom");
    expect(unknown.digest).toBe("30db66342343151c00c00b5c1824f490f6b9e2a5797f4759d1f20ae288053259");
    expect(later.digest).toBe("9a4f78f9ccd5293483ab485906ce46539213c9b30ec128d99cb17fdd37caf4da");
    expect(new Set([unknown.digest, never.digest, genesis.digest, later.digest]).size).toBe(4);
    expect(policyIn([never.digest], never)).toStrictEqual({ ok: true, value: never });
    expect(policyIn([never.digest], unknown)).toStrictEqual(policyError("POLICY-NOT-APPROVED", "unsupported", "stop"));
  });

  it("refuses a second policy record, also an equal one", () => {
    expect(onePolicy([POLICY, { ...POLICY }])).toStrictEqual(
      policyError("POLICY-SECOND", "conflict", "stop"),
    );
    expect(onePolicy([POLICY, { ...POLICY, maxClockError: 1 }])).toStrictEqual(
      policyError("POLICY-SECOND", "conflict", "stop"),
    );
  });

  it("refuses an installation without a policy record", () => {
    expect(onePolicy([])).toStrictEqual(
      policyError("POLICY-MISSING", "missing", "stop"),
    );
  });

  it("refuses a policy list containing a hole or non-record with POLICY-MISSING", () => {
    const missing = policyError("POLICY-MISSING", "missing", "stop");
    const sparse = (length: number, entries: readonly (readonly [number, Policy])[]): readonly Policy[] => {
      const list = new Array<Policy>(length);
      for (const [index, value] of entries) list[index] = value;
      return list;
    };
    const holeOnly = sparse(1, []);
    const holeFirst = sparse(2, [[1, POLICY]]);
    const holeSecond = sparse(2, [[0, POLICY]]);
    const holeBetween = sparse(3, [[0, POLICY], [2, POLICY]]);
    const holeThird = sparse(3, [[0, POLICY], [1, { ...POLICY }]]);

    for (const [label, found] of [
      ["hole only", holeOnly],
      ["hole before valid record", holeFirst],
      ["hole after valid record", holeSecond],
      ["hole between two valid records", holeBetween],
      ["hole after two valid records", holeThird],
      ["null only", [null]],
      ["null after valid record", [POLICY, null]],
      ["null after two valid records", [POLICY, { ...POLICY }, null]],
      ["text only", ["policy"]],
      ["text after valid record", [POLICY, "policy"]],
      ["list only", [[]]],
      ["list after valid record", [POLICY, []]],
    ] as const) {
      expect(onePolicy(found as readonly Policy[]), label).toStrictEqual(missing);
    }

    expect(onePolicy([POLICY])).toStrictEqual({
      ok: true,
      value: { policy: POLICY, digest: POLICY_DIGEST },
    });
  });

  it("refuses a policy record made for other versions than this program runs", () => {
    const withoutDacs5 = { ...PHASE1_POLICY.active.modules } as Record<string, string>;
    delete withoutDacs5["DACS-5"];
    const withDacs6 = { ...PHASE1_POLICY.active.modules, "DACS-6": "0.1" };

    const other: Record<string, Policy> = {
      "earlier revision": { ...POLICY, versions: { ...PHASE1_POLICY.active, revision: "TP-1" } },
      "zero commit": { ...POLICY, versions: { ...PHASE1_POLICY.active, base: "0".repeat(40) } },
      "other identifier": { ...POLICY, versions: { ...PHASE1_POLICY.active, id: "dacs-other" } },
      "other DACS-1 version": {
        ...POLICY,
        versions: { ...PHASE1_POLICY.active, modules: { ...PHASE1_POLICY.active.modules, "DACS-1": "0.8" } },
      },
      "missing DACS-5": {
        ...POLICY,
        versions: { ...PHASE1_POLICY.active, modules: withoutDacs5 } as unknown as Policy["versions"],
      },
      "extra DACS-6": {
        ...POLICY,
        versions: { ...PHASE1_POLICY.active, modules: withDacs6 } as unknown as Policy["versions"],
      },
    };
    for (const [name, policy] of Object.entries(other)) {
      expect(onePolicy([policy]), name).toStrictEqual(
        policyError("POLICY-OTHER-VERSIONS", "conflict", "stop"),
      );
    }
  });

  it("allows a purchase only under a released record with every member chosen", () => {
    const complete = mustAccept([COMPLETE]);
    const notApproved = policyError("POLICY-NOT-APPROVED", "unsupported", "stop");

    expect(approvedPolicy(complete)).toStrictEqual(notApproved);
    expect((approvedPolicy as (local: LocalPolicy, extra?: unknown) => Result<LocalPolicy>)(complete, complete.digest))
      .toStrictEqual(notApproved);

    expect(policyIn([complete.digest], complete)).toStrictEqual({ ok: true, value: complete });
    expect(policyIn([], complete)).toStrictEqual(notApproved);
    expect(policyIn(["0".repeat(64)], complete)).toStrictEqual(notApproved);

    for (const member of NULLABLE_MEMBERS) {
      const incomplete = mustAccept([{ ...COMPLETE, [member]: null }]);
      expect(policyIn([incomplete.digest], incomplete), member).toStrictEqual(notApproved);
    }
  });

  it("recomputes the digest from the record before consulting the approved list", () => {
    const complete = mustAccept([COMPLETE]);
    const notApproved = policyError("POLICY-NOT-APPROVED", "unsupported", "stop");
    let approvedRead = false;
    const watchingApproved = {
      includes(value: string) {
        approvedRead = true;
        return value === complete.digest;
      },
    } as unknown as readonly string[];

    const otherRecord: LocalPolicy = {
      policy: { ...COMPLETE, maxClockError: 6_000 },
      digest: complete.digest,
    };
    expect(policyIn(watchingApproved, otherRecord)).toStrictEqual(notApproved);
    expect(approvedRead).toBe(false);

    const emptyRecord: LocalPolicy = { policy: {} as Policy, digest: complete.digest };
    expect(policyIn(watchingApproved, emptyRecord)).toStrictEqual(notApproved);
    expect(approvedRead).toBe(false);

    const mutablePolicy = { ...COMPLETE };
    const mutated = mustAccept([mutablePolicy]);
    mutablePolicy.maxClockError = 6_000;
    expect(policyIn(watchingApproved, mutated)).toStrictEqual(notApproved);
    expect(approvedRead).toBe(false);

    const uppercaseDigest: LocalPolicy = { policy: COMPLETE, digest: complete.digest.toUpperCase() };
    expect(policyIn(watchingApproved, uppercaseDigest)).toStrictEqual(notApproved);
    expect(approvedRead).toBe(false);

    expect(policyIn(watchingApproved, { policy: null as unknown as Policy, digest: complete.digest })).toStrictEqual(
      notApproved,
    );
    expect(approvedRead).toBe(false);

    expect(policyIn(watchingApproved, complete)).toStrictEqual({ ok: true, value: complete });
    expect(approvedRead).toBe(true);
  });

  it("approves no policy record while the profile revision is not chosen", () => {
    if (PHASE1_PROFILE_REVISION.startsWith("PLACEHOLDER-")) {
      expect(APPROVED_POLICY_DIGESTS).toEqual([]);
      expect(Object.isFrozen(APPROVED_POLICY_DIGESTS)).toBe(true);
    }
  });

  it("the policy words are in no other list", () => {
    expect(POLICY_REFUSALS).toStrictEqual({
      "POLICY-MISSING": ["missing", "stop"],
      "POLICY-SECOND": ["conflict", "stop"],
      "POLICY-OTHER-VERSIONS": ["conflict", "stop"],
      "POLICY-NOT-APPROVED": ["unsupported", "stop"],
    });
    const shared = Object.keys(POLICY_REFUSALS).filter((word) => Object.hasOwn(REFUSALS, word));
    expect(shared).toEqual([]);
  });

  it("the ages for a credential check are the six fixed ones, and 90 days when nobody chose", () => {
    expect(CREDENTIAL_AGE_DAYS).toEqual([1, 7, 30, 90, 180, 365]);
    expect(Object.isFrozen(CREDENTIAL_AGE_DAYS)).toBe(true);
    expect(DEFAULT_CREDENTIAL_AGE_DAYS).toBe(90);
    expect(DAY_SEC).toBe(86_400);
    expect(DEFAULT_CREDENTIAL_AGE_DAYS * DAY_SEC).toBe(7_776_000);
  });

  it("the ages are no part of the policy record", () => {
    const keys = Object.keys(POLICY);
    expect(keys).toEqual([
      "versions",
      "jobIds",
      "sellerRequirement",
      "maxClockError",
      "maxFutureSkewMs",
      "signing",
      "maxEncodedWriteBytes",
      "finalResultFrom",
    ]);
    expect(keys.filter((key) => /age|day/i.test(key))).toEqual([]);
    expect(mustAccept([POLICY]).digest).toBe(POLICY_DIGEST);
  });
});
