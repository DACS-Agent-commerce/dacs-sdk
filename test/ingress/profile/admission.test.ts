import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { REFUSALS, readProblem, refusal } from "../../../src/ingress/v1/contract/refusals.js";
import {
  ADMISSION_REFUSALS,
  admissionRefusal,
  type AdmissionRecord,
  type ExpectedParticipant,
  type VersionPin,
} from "../../../src/ingress/v1/profile/admission.js";
import { PHASE1_POLICY } from "../../../src/ingress/v1/profile/policy.js";

const EXPECTED_WORDS: Record<string, readonly [string, string]> = {
  "ADMISSION-NOT-LISTED": ["denied", "stop"],
  "ADMISSION-LISTED-TWICE": ["conflict", "operator"],
  "ADMISSION-OTHER-VERSION": ["conflict", "operator"],
  "ADMISSION-LIST-UNREADABLE": ["unavailable", "operator"],
  "ADMISSION-MISSING": ["missing", "new-unpaid-job"],
  "ADMISSION-OTHER-SESSION": ["conflict", "new-unpaid-job"],
  "ADMISSION-OTHER-PARTY": ["conflict", "stop"],
};

const throughJson = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

describe("admission", () => {
  it("keeps all seven admission refusal words in their own frozen table", () => {
    expect(ADMISSION_REFUSALS).toStrictEqual(EXPECTED_WORDS);
    expect(Object.isFrozen(ADMISSION_REFUSALS)).toBe(true);
    for (const [code, [cause, next]] of Object.entries(EXPECTED_WORDS)) {
      expect(Object.isFrozen(ADMISSION_REFUSALS[code]), code).toBe(true);
      const built = admissionRefusal(code);
      expect(built).toStrictEqual({ ok: false, error: { code, cause, effect: "none", next } });
      expect(Object.isFrozen(built), code).toBe(true);
      expect(Object.isFrozen(built.error), code).toBe(true);
      expect(readProblem(throughJson(built.error)), code).toStrictEqual({ ok: true, value: built.error });
    }
  });

  it("carries a reason only when provided", () => {
    expect(Object.keys(admissionRefusal("ADMISSION-MISSING").error)).toEqual(["code", "cause", "effect", "next"]);
    const built = admissionRefusal("ADMISSION-OTHER-VERSION", "The saved entry names another profile version.");
    expect(built.error.reason).toBe("The saved entry names another profile version.");
    expect(readProblem(throughJson(built.error))).toStrictEqual({ ok: true, value: built.error });
  });

  it("keeps admission refusals separate from the contract refusal table", () => {
    for (const code of Object.keys(EXPECTED_WORDS)) {
      expect(Object.hasOwn(REFUSALS, code), code).toBe(false);
      expect(() => refusal(code), code).toThrow(TypeError);
    }
    for (const code of ["BOM", "PROFILE-JOB-HELD", "admission-missing", "constructor", "__proto__", "toString"]) {
      expect(() => admissionRefusal(code), code).toThrow(TypeError);
    }
  });

  it("models version pins, expected participants, and admission records over the active policy", () => {
    const pin: VersionPin = {
      base: PHASE1_POLICY.active.base,
      revision: PHASE1_POLICY.active.revision,
      modules: PHASE1_POLICY.active.modules,
    };
    const expected: ExpectedParticipant = {
      jobId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      role: "seller",
      party: "did:demos:agent:" + "a".repeat(64),
      pin,
    };
    const record: AdmissionRecord = { ...expected, admittedAt: 1_700_000_000_000 };
    expect(record.pin).toStrictEqual(pin);
    expect(record.admittedAt).toBe(1_700_000_000_000);
  });

  it("keeps admission.ts free of store, clock, network, environment, and wire dependencies", () => {
    const source = readFileSync("src/ingress/v1/profile/admission.ts", "utf8");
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
