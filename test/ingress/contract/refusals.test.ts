import { describe, expect, it } from "vitest";
import { REFUSALS, readProblem, refusal, refusalsOf } from "../../../src/ingress/v1/contract/refusals.js";
import { AUTHORITY_MEMBER_NAMES } from "../../../src/ingress/v1/contract/types.js";

const WORDS: Record<string, [string, string]> = {
  "BYTE-INPUT-REQUIRED": ["invalid", "stop"],
  "BYTE-LIMIT-EXCEEDED": ["invalid", "stop"],
  "INPUT-CHANGED": ["invalid", "stop"],
  "BOM": ["invalid", "stop"],
  "INVALID-UTF8": ["invalid", "stop"],
  "JSON-NESTING-TOO-DEEP": ["invalid", "stop"],
  "INVALID-JSON": ["invalid", "stop"],
  "NON-JSON-CONSTANT": ["invalid", "stop"],
  "TRAILING-DATA": ["invalid", "stop"],
  "INVALID-UNICODE": ["invalid", "stop"],
  "DUPLICATE-MEMBER": ["invalid", "stop"],
  "NUMBER-NOT-BINARY64": ["invalid", "stop"],
  "NUMBER-OUTSIDE-DACS-MAGNITUDE": ["invalid", "stop"],
  "job.id_noncanonical": ["invalid", "stop"],
  "identity.claim_reference_noncanonical": ["invalid", "stop"],
  "binding.logical_address_invalid": ["invalid", "stop"],
  "canonical.decimal_invalid": ["invalid", "stop"],
  "canonical.token_decimals_invalid": ["invalid", "stop"],
  "payment.amount_nonpositive": ["invalid", "stop"],
  "payment.amount_precision_exceeded": ["invalid", "stop"],
  "AMOUNT-LIMIT-EXCEEDED": ["invalid", "stop"],
  "AMOUNT-NONCANONICAL": ["invalid", "stop"],
  "SIGNING-PAIR-NOT-LISTED": ["invalid", "stop"],
  "SIGNING-RECORD-INVALID": ["invalid", "stop"],
  "PROMPT-UNREADABLE": ["invalid", "stop"],
  "PROMPT-FORM": ["invalid", "stop"],
  "PROMPT-ORIGIN": ["invalid", "stop"],
  "PROMPT-WALLET": ["invalid", "stop"],
  "PROMPT-NETWORK": ["invalid", "stop"],
  "PROMPT-TIME": ["invalid", "stop"],
  "PROMPT-LISTING": ["invalid", "stop"],
  "PROMPT-TERMS": ["invalid", "stop"],
  "PROMPT-PROFILE": ["invalid", "stop"],
  "LISTING-SIGNATURE": ["invalid", "stop"],
  "PROFILE-LOCAL-MISSING": ["missing", "operator"],
  "PROFILE-LOCAL-UNKNOWN": ["unsupported", "operator"],
  "PROFILE-LOCAL-OLDER": ["conflict", "operator"],
  "PROFILE-LOCAL-NEWER": ["unsupported", "operator"],
  "PROFILE-LOCAL-CONTRADICTORY": ["conflict", "operator"],
  "PROFILE-PARTIES-INVALID": ["invalid", "stop"],
  "PROFILE-PEER-MISSING": ["missing", "stop"],
  "PROFILE-PEER-REVISION-OLD": ["unsupported", "stop"],
  "PROFILE-PEER-OLDER": ["conflict", "stop"],
  "PROFILE-PEER-NEWER": ["unsupported", "stop"],
  "PROFILE-PEER-CONTRADICTORY": ["conflict", "stop"],
  "PROFILE-PEER-UNKNOWN": ["unsupported", "stop"],
  "PROFILE-CHAIN-MISMATCH": ["conflict", "stop"],
  "PROFILE-JOB-MISSING": ["missing", "new-unpaid-job"],
  "PROFILE-JOB-CONTRADICTORY": ["conflict", "new-unpaid-job"],
  "PROFILE-JOB-POLICY-CHANGED": ["conflict", "new-unpaid-job"],
  "PROFILE-JOB-HELD": ["unsupported", "operator"],
  "PROFILE-CANDIDATE-NOT-ENABLED": ["denied", "stop"],
  "PROFILE-NO-NEW-PURCHASE": ["denied", "read-only"],
  "PROFILE-ACT-NOT-ALLOWED": ["denied", "read-only"],
  "UNKNOWN-WORD": ["invalid", "stop"],
};

const PROBLEM = { code: "BOM", cause: "invalid", effect: "none", next: "stop" };

const throughJson = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

describe("refusals", () => {
  it("keeps every listed word with its cause and next step", () => {
    expect(REFUSALS).toStrictEqual(WORDS);
    expect(Object.isFrozen(REFUSALS)).toBe(true);
    for (const [code, [cause, next]] of Object.entries(WORDS)) {
      expect(Object.isFrozen(REFUSALS[code]), code).toBe(true);
      expect(refusal(code)).toStrictEqual({ ok: false, error: { code, cause, effect: "none", next } });
    }
  });

  it("builds frozen refusals that can be read back", () => {
    for (const code of Object.keys(WORDS)) {
      const refused = refusal(code);
      expect(Object.isFrozen(refused), code).toBe(true);
      expect(Object.isFrozen(refused.error), code).toBe(true);
      expect(readProblem(throughJson(refused.error)), code).toStrictEqual({ ok: true, value: refused.error });
    }
  });

  it("carries a sentence only when one is given", () => {
    expect(Object.keys(refusal("BOM").error)).toEqual(["code", "cause", "effect", "next"]);
    for (const reason of [
      "This job was started under a profile that this program does not run. It is kept as it is.",
      "This program runs CORE 0.3, DACS-1 0.8, DACS-2 0.6, DACS-3 0.6, DACS-4 0.8 and DACS-5 0.7.",
      `This program follows the Standard at commit ${"0123456789".repeat(4)}.`,
    ]) {
      const { error } = refusal("PROFILE-JOB-HELD", reason);
      expect(error).toStrictEqual({ code: "PROFILE-JOB-HELD", cause: "unsupported", effect: "none", next: "operator", reason });
      expect(readProblem(throughJson(error))).toStrictEqual({ ok: true, value: error });
    }
  });

  it("refuses a refusal with an unknown word or another form", () => {
    const refused: Record<string, unknown> = {
      "unknown cause": { ...PROBLEM, cause: "broken" },
      "cause in capitals": { ...PROBLEM, cause: "INVALID" },
      "cause named like an object member": { ...PROBLEM, cause: "constructor" },
      "unknown next step": { ...PROBLEM, next: "retry" },
      "unknown effect": { ...PROBLEM, effect: "some" },
      "no next step": { code: "BOM", cause: "invalid", effect: "none" },
      "one member more": { ...PROBLEM, stage: "vet" },
      "empty code": { ...PROBLEM, code: "" },
      "code with spaces": { ...PROBLEM, code: "send it again" },
      "code of 43 characters": { ...PROBLEM, code: "a".repeat(43) },
      "code of 64 characters": { ...PROBLEM, code: "a".repeat(64) },
      "empty reason": { ...PROBLEM, reason: "" },
      "reason that is a number": { ...PROBLEM, reason: 5 },
      "reason with a line break": { ...PROBLEM, reason: "one line\nand another" },
      "reason of 402 characters": { ...PROBLEM, reason: "a word".repeat(67) },
      "reason with 64 hex digits": { ...PROBLEM, reason: `not the hash ${"0123456789abcdef".repeat(4)}` },
      "reason with 43 base64url characters": { ...PROBLEM, reason: `not the code ${"aB3-_".repeat(8)}xyz` },
      "null": null,
      "a bare word": "BOM",
    };
    for (const [name, value] of Object.entries(refused)) {
      expect(readProblem(value), name).toStrictEqual({
        ok: false, error: { code: "UNKNOWN-WORD", cause: "invalid", effect: "none", next: "stop" },
      });
    }
  });

  it("reads a code that is newer than the list by its cause and next step", () => {
    const newer = { code: "ADDED-LATER", cause: "expired", effect: "possible", next: "read-only" };
    expect(readProblem(newer)).toStrictEqual({
      ok: true, value: { code: "ADDED-LATER", cause: "expired", effect: "possible", next: "read-only" },
    });
  });

  it("throws for a word that is not listed", () => {
    for (const code of ["NOT-LISTED", "bom", "constructor", "__proto__", "toString"]) {
      expect(() => refusal(code), code).toThrow(TypeError);
    }
  });

  it("another list of words has its own builder and leaves this list as it is", () => {
    const other = refusalsOf({ "ADDED-LATER": ["expired", "new-unpaid-job"] });
    expect(other("ADDED-LATER")).toStrictEqual({
      ok: false, error: { code: "ADDED-LATER", cause: "expired", effect: "none", next: "new-unpaid-job" },
    });
    expect(() => other("BOM")).toThrow(TypeError);
    expect(refusal("BOM")).toStrictEqual({ ok: false, error: PROBLEM });
    expect(() => refusal("ADDED-LATER")).toThrow(TypeError);
  });

  it("names each trust-source setting once", () => {
    const plain = AUTHORITY_MEMBER_NAMES.map((name) => name.toLowerCase().replace(/[-_]/g, ""));
    expect(new Set(plain).size).toBe(plain.length);
    expect(AUTHORITY_MEMBER_NAMES).toEqual(["trustedNode", "trustedBlock", "trustRoot", "trustRoots", "trustSource"]);
  });
});
