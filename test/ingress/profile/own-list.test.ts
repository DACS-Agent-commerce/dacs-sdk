import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ADMISSION_REFUSALS,
  admissionRefusal,
  admitParticipant,
  expectParticipant,
  stillAdmitted,
  type AdmissionRecord,
  type ExpectedParticipant,
  type OwnList,
  type OwnListEntry,
  type VersionPin,
} from "../../../src/ingress/v1/profile/ownList.js";
import {
  ADMISSION_REFUSALS as RAW_ADMISSION_REFUSALS,
  admissionRefusal as rawAdmissionRefusal,
} from "../../../src/ingress/v1/profile/admission.js";
import { PHASE1_POLICY } from "../../../src/ingress/v1/profile/policy.js";

const JOB_A = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const JOB_B = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
const KEY_1 = "a".repeat(64);
const KEY_2 = "b".repeat(64);
const PARTY_1 = `did:demos:agent:${KEY_1}`;
const PARTY_1_PARAM = `${PARTY_1}?note=alpha`;
const PARTY_2 = `did:demos:agent:${KEY_2}`;
const KEY_SCHEME_1 = `key:${KEY_1}`;
const NOW = 1_700_000_000_000;

const ownPin = (): VersionPin => ({
  base: PHASE1_POLICY.active.base,
  revision: PHASE1_POLICY.active.revision,
  modules: { ...PHASE1_POLICY.active.modules },
});

const entry = (
  party = PARTY_1,
  pin: VersionPin = ownPin(),
  addedAt = NOW - 1000,
): OwnListEntry => ({ party, pin, addedAt });

const expectCode = (result: unknown, code: string) => {
  expect(result).toMatchObject({ ok: false, error: { code, effect: "none" } });
  const problem = (result as { error: { code: string; cause: string; next: string; reason?: string } }).error;
  expect(problem.cause).toBe(ADMISSION_REFUSALS[code]![0]);
  expect(problem.next).toBe(ADMISSION_REFUSALS[code]![1]);
  return problem;
};

describe("ownList", () => {
  it("re-exports the admission refusal table and builder unchanged", () => {
    expect(ADMISSION_REFUSALS).toBe(RAW_ADMISSION_REFUSALS);
    expect(admissionRefusal).toBe(rawAdmissionRefusal);
  });

  it("admits nobody on a fresh empty list", () => {
    expectCode(
      expectParticipant([], ownPin(), { jobId: JOB_A, role: "seller", party: PARTY_1 }),
      "ADMISSION-NOT-LISTED",
    );
  });

  it("admits a listed party with matching pin for its own session and role only", () => {
    const expected = expectParticipant([entry(PARTY_1)], ownPin(), {
      jobId: JOB_A,
      role: "seller",
      party: PARTY_1,
    });
    expect(expected.ok).toBe(true);
    if (!expected.ok) return;
    expect(expected.value).toStrictEqual({
      jobId: JOB_A,
      role: "seller",
      party: PARTY_1,
      pin: ownPin(),
    });
    expect(Object.isFrozen(expected.value)).toBe(true);
    expect(Object.isFrozen(expected.value.pin)).toBe(true);
    expect(Object.isFrozen(expected.value.pin.modules)).toBe(true);

    const admitted = admitParticipant(
      expected.value,
      { jobId: JOB_A, role: "seller", party: PARTY_1 },
      NOW,
    );
    expect(admitted.ok).toBe(true);
    if (!admitted.ok) return;
    expect(admitted.value).toStrictEqual({ ...expected.value, admittedAt: NOW });
    expect(Object.isFrozen(admitted.value)).toBe(true);

    expectCode(
      stillAdmitted(admitted.value, [entry(PARTY_1)], ownPin(), {
        jobId: JOB_B,
        role: "seller",
        party: PARTY_1,
      }),
      "ADMISSION-OTHER-SESSION",
    );
    expectCode(
      stillAdmitted(admitted.value, [entry(PARTY_1)], ownPin(), {
        jobId: JOB_A,
        role: "buyer",
        party: PARTY_1,
      }),
      "ADMISSION-OTHER-SESSION",
    );
    expectCode(
      admitParticipant(expected.value, { jobId: JOB_B, role: "seller", party: PARTY_1 }, NOW),
      "ADMISSION-OTHER-SESSION",
    );
    expectCode(
      admitParticipant(expected.value, { jobId: JOB_A, role: "buyer", party: PARTY_1 }, NOW),
      "ADMISSION-OTHER-SESSION",
    );
    expect(
      stillAdmitted(admitted.value, [entry(PARTY_1)], ownPin(), {
        jobId: JOB_A,
        role: "seller",
        party: PARTY_1,
      }),
    ).toStrictEqual({ ok: true, value: admitted.value });
  });

  it("ignores peer-supplied version fields and keeps unlisted parties refused", () => {
    const peerAsk = {
      jobId: JOB_A,
      role: "seller" as const,
      party: PARTY_1,
      profile: { modules: { ...PHASE1_POLICY.active.modules } },
      modules: { ...PHASE1_POLICY.active.modules },
      pin: ownPin(),
    };
    expectCode(expectParticipant([], ownPin(), peerAsk), "ADMISSION-NOT-LISTED");
  });

  it("treats two spellings of one identity as one identity and refuses duplicates", () => {
    const fromParam = expectParticipant([entry(PARTY_1_PARAM)], ownPin(), {
      jobId: JOB_A,
      role: "seller",
      party: PARTY_1,
    });
    expect(fromParam.ok).toBe(true);
    if (fromParam.ok) expect(fromParam.value.party).toBe(PARTY_1);

    const askParam = expectParticipant([entry(PARTY_1)], ownPin(), {
      jobId: JOB_A,
      role: "seller",
      party: PARTY_1_PARAM,
    });
    expect(askParam.ok).toBe(true);
    if (askParam.ok) expect(askParam.value.party).toBe(PARTY_1);

    expectCode(
      expectParticipant([entry(PARTY_1), entry(PARTY_1)], ownPin(), {
        jobId: JOB_A,
        role: "seller",
        party: PARTY_1,
      }),
      "ADMISSION-LISTED-TWICE",
    );
    expectCode(
      expectParticipant([entry(PARTY_1), entry(PARTY_1_PARAM)], ownPin(), {
        jobId: JOB_A,
        role: "seller",
        party: PARTY_1,
      }),
      "ADMISSION-LISTED-TWICE",
    );
    const record: AdmissionRecord = {
      jobId: JOB_A,
      role: "seller",
      party: PARTY_1,
      pin: ownPin(),
      admittedAt: NOW,
    };
    expectCode(
      stillAdmitted(record, [entry(PARTY_1), entry(PARTY_1_PARAM)], ownPin(), {
        jobId: JOB_A,
        role: "seller",
        party: PARTY_1,
      }),
      "ADMISSION-LISTED-TWICE",
    );
  });

  it("refuses any entry made for another commit, revision, or module version", () => {
    const otherBase: VersionPin = { ...ownPin(), base: "f".repeat(40) };
    const otherRevision: VersionPin = { ...ownPin(), revision: "OTHER-REVISION" };
    expectCode(
      expectParticipant([entry(PARTY_1, otherBase)], ownPin(), {
        jobId: JOB_A,
        role: "seller",
        party: PARTY_1,
      }),
      "ADMISSION-OTHER-VERSION",
    );
    expectCode(
      expectParticipant([entry(PARTY_1, otherRevision)], ownPin(), {
        jobId: JOB_A,
        role: "seller",
        party: PARTY_1,
      }),
      "ADMISSION-OTHER-VERSION",
    );
    for (const moduleName of Object.keys(PHASE1_POLICY.active.modules) as Array<keyof VersionPin["modules"]>) {
      const changedModules = { ...PHASE1_POLICY.active.modules, [moduleName]: "9.9" };
      expectCode(
        expectParticipant([entry(PARTY_1, { ...ownPin(), modules: changedModules })], ownPin(), {
          jobId: JOB_A,
          role: "seller",
          party: PARTY_1,
        }),
        "ADMISSION-OTHER-VERSION",
      );
      const missingModules = { ...PHASE1_POLICY.active.modules } as Record<string, string>;
      delete missingModules[moduleName];
      expectCode(
        expectParticipant(
          [entry(PARTY_1, { ...ownPin(), modules: missingModules as VersionPin["modules"] })],
          ownPin(),
          { jobId: JOB_A, role: "seller", party: PARTY_1 },
        ),
        "ADMISSION-OTHER-VERSION",
      );
    }
    const record: AdmissionRecord = {
      jobId: JOB_A,
      role: "seller",
      party: PARTY_1,
      pin: ownPin(),
      admittedAt: NOW,
    };
    expectCode(
      stillAdmitted(record, [entry(PARTY_1, otherBase)], otherBase, {
        jobId: JOB_A,
        role: "seller",
        party: PARTY_1,
      }),
      "ADMISSION-OTHER-VERSION",
    );
    expectCode(
      stillAdmitted(record, [entry(PARTY_1, ownPin())], otherBase, {
        jobId: JOB_A,
        role: "seller",
        party: PARTY_1,
      }),
      "ADMISSION-OTHER-VERSION",
    );
  });

  it("never treats an unreadable or damaged list as empty or open", () => {
    const damagedLists: unknown[] = [
      undefined,
      null,
      {},
      "[]",
      [null],
      [{}],
      [{ party: PARTY_1, pin: ownPin() }],
      [{ party: PARTY_1, pin: ownPin(), addedAt: NOW, extra: 1 }],
      [{ party: 123, pin: ownPin(), addedAt: NOW }],
      [{ party: "not-a-claim", pin: ownPin(), addedAt: NOW }],
      [{ party: PARTY_1, pin: null, addedAt: NOW }],
      [{ party: PARTY_1, pin: "{}", addedAt: NOW }],
      [{ party: PARTY_1, pin: ownPin(), addedAt: -1 }],
      [{ party: PARTY_1, pin: ownPin(), addedAt: "100" }],
      [entry(PARTY_1), { party: PARTY_2, pin: null, addedAt: NOW }],
    ];
    for (const bad of damagedLists) {
      expectCode(
        expectParticipant(bad as OwnList, ownPin(), { jobId: JOB_A, role: "seller", party: PARTY_1 }),
        "ADMISSION-LIST-UNREADABLE",
      );
    }
    const record: AdmissionRecord = {
      jobId: JOB_A,
      role: "seller",
      party: PARTY_1,
      pin: ownPin(),
      admittedAt: NOW,
    };
    expectCode(
      stillAdmitted(record, undefined, ownPin(), { jobId: JOB_A, role: "seller", party: PARTY_1 }),
      "ADMISSION-LIST-UNREADABLE",
    );
  });

  it("refuses another proven identity and distinguishes schemes over the same key", () => {
    const expected: ExpectedParticipant = {
      jobId: JOB_A,
      role: "seller",
      party: PARTY_1,
      pin: ownPin(),
    };
    expectCode(
      admitParticipant(expected, { jobId: JOB_A, role: "seller", party: PARTY_2 }, NOW),
      "ADMISSION-OTHER-PARTY",
    );
    expectCode(
      admitParticipant(expected, { jobId: JOB_A, role: "seller", party: KEY_SCHEME_1 }, NOW),
      "ADMISSION-OTHER-PARTY",
    );
    const record: AdmissionRecord = { ...expected, admittedAt: NOW };
    expectCode(
      stillAdmitted(record, [entry(PARTY_1)], ownPin(), {
        jobId: JOB_A,
        role: "seller",
        party: PARTY_2,
      }),
      "ADMISSION-OTHER-PARTY",
    );
    expectCode(
      stillAdmitted(record, [entry(PARTY_1)], ownPin(), {
        jobId: JOB_A,
        role: "seller",
        party: KEY_SCHEME_1,
      }),
      "ADMISSION-OTHER-PARTY",
    );
  });

  it("refuses removed parties and missing expectations or records", () => {
    const expected: ExpectedParticipant = {
      jobId: JOB_A,
      role: "seller",
      party: PARTY_1,
      pin: ownPin(),
    };
    const record: AdmissionRecord = { ...expected, admittedAt: NOW };
    expectCode(
      stillAdmitted(record, [], ownPin(), { jobId: JOB_A, role: "seller", party: PARTY_1 }),
      "ADMISSION-NOT-LISTED",
    );
    expectCode(
      admitParticipant(null, { jobId: JOB_A, role: "seller", party: PARTY_1 }, NOW),
      "ADMISSION-MISSING",
    );
    expectCode(
      admitParticipant(undefined, { jobId: JOB_A, role: "seller", party: PARTY_1 }, NOW),
      "ADMISSION-MISSING",
    );
    expectCode(
      stillAdmitted(null, [entry(PARTY_1)], ownPin(), { jobId: JOB_A, role: "seller", party: PARTY_1 }),
      "ADMISSION-MISSING",
    );
    expectCode(
      stillAdmitted(
        expected as unknown as AdmissionRecord,
        [entry(PARTY_1)],
        ownPin(),
        { jobId: JOB_A, role: "seller", party: PARTY_1 },
      ),
      "ADMISSION-MISSING",
    );
  });

  it("keeps stranger input out of refusal objects", () => {
    const marker = "STRANGER-MARKER-987654";
    const cases = [
      expectParticipant([], ownPin(), { jobId: marker, role: "seller", party: `unknown:${marker}` }),
      expectParticipant(undefined, ownPin(), { jobId: marker, role: "seller", party: `unknown:${marker}` }),
      admitParticipant(null, { jobId: marker, role: "seller", party: `unknown:${marker}` }, NOW),
      admitParticipant(
        { jobId: JOB_A, role: "seller", party: PARTY_1, pin: ownPin() },
        { jobId: JOB_A, role: "seller", party: `unknown:${marker}` },
        NOW,
      ),
    ];
    for (const refused of cases) {
      expect(JSON.stringify(refused)).not.toContain(marker);
    }
  });

  it("keeps ownList.ts free of store, clock, network, environment, and wire dependencies", () => {
    const source = readFileSync("src/ingress/v1/profile/ownList.ts", "utf8");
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

it("requires the listed seller and the matching version in the same entry before starting or continuing", () => {
  const peer = { jobId: JOB_A, role: "seller" as const, party: PARTY_1, pin: ownPin(), profile: ownPin() };
  const record: AdmissionRecord = { jobId: JOB_A, role: "seller", party: PARTY_1, pin: ownPin(), admittedAt: NOW };
  const otherSeller = entry(PARTY_2);
  const otherVersion = entry(PARTY_1, { ...ownPin(), revision: "TEST-revision" });
  for (const [list, code] of [
    [[otherSeller], "ADMISSION-NOT-LISTED"],
    [[otherSeller, otherVersion], "ADMISSION-OTHER-VERSION"],
    [[otherVersion, otherSeller], "ADMISSION-OTHER-VERSION"],
  ] as const) {
    expectCode(expectParticipant(list, ownPin(), peer), code);
    expectCode(stillAdmitted(record, list, ownPin(), peer), code);
  }
  const current = [otherSeller, entry(PARTY_1)];
  expect(expectParticipant(current, ownPin(), peer).ok).toBe(true);
  expect(stillAdmitted(record, current, ownPin(), peer)).toEqual({ ok: true, value: record });
});
