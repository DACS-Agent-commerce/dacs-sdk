import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  CHECKED_WORDS,
  RECORD_REFUSALS,
  checkedBy,
  readDirectedPair,
  refusalFor as recordRefusal,
  resultKind,
  resultRule,
  type DirectedPair,
  type DirectedResult,
  type Mutual,
  type PairRefusal,
  type PassedResult,
  type ResultKind,
} from "../../../src/agent/directedVet/contract.js";
import type {
  BundleRequirement,
  CompositeVerificationRecord,
} from "../../../src/artifacts/types.js";
import {
  canonicalize,
  contentHash,
  sha256Hex,
} from "../../../src/canonical/index.js";
import {
  CONTROL_PROVED,
  DIRECTIONS,
  ENDING_REFUSALS,
  expectedEvaluations,
  type BothDirections,
  type Direction,
  type Evaluation,
} from "../../../src/identity/presentationContract.js";
import {
  KNOWN_DIGESTS,
  LEI_ASKED,
  NOTHING_ASKED,
  OTHER_JOB,
  SESSION,
} from "../../identity/presentationCases.js";

interface ExampleExpectation {
  readonly kinds?: readonly [ResultKind, ResultKind];
  readonly refusal?: PairRefusal;
  readonly direction?: Direction;
}

interface HandoffExample {
  readonly name: string;
  readonly buyerAsks: "nothing" | "lei";
  readonly pair: Record<string, unknown>;
  readonly expect: ExampleExpectation;
}

interface HandoffsFile {
  readonly records: Record<string, CompositeVerificationRecord>;
  readonly examples: readonly HandoffExample[];
}

const HANDOFFS: HandoffsFile = JSON.parse(
  readFileSync(
    new URL("../../fixtures/directed-vet/handoffs.json", import.meta.url),
    "utf8",
  ),
) as HandoffsFile;

const HANDOFFS_DIGEST =
  "a3e0541b60a859e929d4762f539316b902f52a717780191570268344a2411b1f";

const ALL_KINDS: readonly ResultKind[] = [
  "passed",
  "passed-unproved",
  "failed",
  "indeterminate",
  "error",
  "absent",
  "refused",
  "unavailable",
];

const NON_RECORD_PAIR_REFUSALS: readonly string[] = [
  "direction-missing",
  "unknown-state",
  "result-malformed",
  "swapped-direction",
  "other-evaluation",
  "checked-mismatch",
];

function requirementsFor(
  buyerAsks: "nothing" | "lei",
): BothDirections<BundleRequirement> {
  return {
    buyerAboutSeller: buyerAsks === "nothing" ? NOTHING_ASKED : LEI_ASKED,
    sellerAboutBuyer: LEI_ASKED,
  };
}

function mustEvaluations(
  requirements: BothDirections<BundleRequirement>,
): BothDirections<Evaluation> {
  const result = expectedEvaluations(SESSION, requirements);
  if (!result.ok) {
    throw new Error(`expected evaluations, got ${result.refusal}`);
  }
  return result.evaluations;
}

function expandFor(
  value: unknown,
  evaluations: BothDirections<Evaluation>,
): unknown {
  if (value === "buyerAboutSeller") return evaluations.buyerAboutSeller;
  if (value === "sellerAboutBuyer") return evaluations.sellerAboutBuyer;
  if (value === "otherJob") {
    return { ...evaluations.buyerAboutSeller, session: OTHER_JOB };
  }
  if (value === "noCanonicalForm") {
    return {
      ...evaluations.buyerAboutSeller,
      session: { ...SESSION, job: 1e300 },
    };
  }
  return value;
}

function expandPair(
  raw: Record<string, unknown>,
  evaluations: BothDirections<Evaluation>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(raw)) {
    if (
      (key === "buyerAboutSeller" || key === "sellerAboutBuyer") &&
      entry !== null &&
      typeof entry === "object" &&
      !Array.isArray(entry)
    ) {
      const expanded: Record<string, unknown> = { ...entry };
      if ("for" in expanded) {
        expanded.for = expandFor(expanded.for, evaluations);
      }
      if (typeof expanded.record === "string" && expanded.record in HANDOFFS.records) {
        expanded.record = HANDOFFS.records[expanded.record];
      }
      out[key] = expanded;
    } else {
      out[key] = entry;
    }
  }
  return out;
}

function readExample(example: HandoffExample) {
  const requirements = requirementsFor(example.buyerAsks);
  const evaluations = mustEvaluations(requirements);
  const pair = expandPair(example.pair, evaluations);
  return readDirectedPair(pair, evaluations, requirements);
}

describe("directed vet handoff examples", () => {
  for (const example of HANDOFFS.examples) {
    it(example.name, () => {
      const outcome = readExample(example);
      if (example.expect.kinds !== undefined) {
        expect(outcome.ok).toBe(true);
        if (!outcome.ok) return;
        expect([
          resultKind(outcome.pair.buyerAboutSeller),
          resultKind(outcome.pair.sellerAboutBuyer),
        ]).toEqual(example.expect.kinds);
      } else {
        expect(outcome).toEqual({
          ok: false,
          refusal: example.expect.refusal,
          direction: example.expect.direction,
        });
      }
    });
  }

  it("the examples are the agreed ones", () => {
    expect(sha256Hex(canonicalize(HANDOFFS))).toBe(HANDOFFS_DIGEST);
  });

  it("each example record names the bundle its subject presented", () => {
    for (const name of [
      "buyerPass",
      "buyerFail",
      "buyerIndeterminate",
      "buyerError",
    ]) {
      expect(HANDOFFS.records[name]?.bundleHash).toBe(
        KNOWN_DIGESTS.buyerAboutSeller.bundle,
      );
    }
    for (const name of [
      "sellerPass",
      "sellerFail",
      "sellerIndeterminate",
      "sellerError",
    ]) {
      expect(HANDOFFS.records[name]?.bundleHash).toBe(
        KNOWN_DIGESTS.sellerAboutBuyer.bundle,
      );
    }
  });

  it("the example receipt names the exact record", () => {
    const first = HANDOFFS.examples[0];
    expect(first).toBeDefined();
    if (!first) return;
    const outcome = readExample(first);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    for (const direction of DIRECTIONS) {
      const result = outcome.pair[direction];
      expect(result.state).toBe("recorded");
      if (result.state !== "recorded") continue;
      expect(result.receipt?.contentHash).toBe(
        contentHash(result.record as unknown as Record<string, unknown>),
      );
    }
  });
});

describe("result rules", () => {
  const evaluations = mustEvaluations(requirementsFor("lei"));
  const buyerEval = evaluations.buyerAboutSeller;
  const buyerPass = HANDOFFS.records.buyerPass as CompositeVerificationRecord;
  const buyerFail = HANDOFFS.records.buyerFail as CompositeVerificationRecord;
  const buyerIndeterminate = HANDOFFS.records
    .buyerIndeterminate as CompositeVerificationRecord;
  const buyerError = HANDOFFS.records.buyerError as CompositeVerificationRecord;
  const passReceipt = {
    anchor: { kind: "storage-program" as const, locator: "example:buyerPass" },
    contentHash: contentHash(buyerPass as unknown as Record<string, unknown>),
  };

  const rows: readonly {
    readonly label: string;
    readonly result: DirectedResult;
    readonly kind: ResultKind;
    readonly gate: "open" | "closed";
    readonly job: "goes-on" | "ends-if-unpaid" | "waits";
  }[] = [
    {
      label: "passed",
      result: {
        for: buyerEval,
        state: "recorded",
        record: buyerPass,
        checked: "nothing",
        receipt: passReceipt,
      },
      kind: "passed",
      gate: "open",
      job: "goes-on",
    },
    {
      label: "passed-unproved",
      result: {
        for: buyerEval,
        state: "recorded",
        record: buyerPass,
        checked: "nothing",
        receipt: null,
      },
      kind: "passed-unproved",
      gate: "closed",
      job: "waits",
    },
    {
      label: "failed (recorded)",
      result: {
        for: buyerEval,
        state: "recorded",
        record: buyerFail,
        checked: "requirement",
        receipt: null,
      },
      kind: "failed",
      gate: "closed",
      job: "ends-if-unpaid",
    },
    {
      label: "failed (unsigned)",
      result: { for: buyerEval, state: "failed-unsigned" },
      kind: "failed",
      gate: "closed",
      job: "ends-if-unpaid",
    },
    {
      label: "indeterminate (recorded)",
      result: {
        for: buyerEval,
        state: "recorded",
        record: buyerIndeterminate,
        checked: "requirement",
        receipt: null,
      },
      kind: "indeterminate",
      gate: "closed",
      job: "ends-if-unpaid",
    },
    {
      label: "indeterminate (undecided)",
      result: { for: buyerEval, state: "undecided" },
      kind: "indeterminate",
      gate: "closed",
      job: "ends-if-unpaid",
    },
    {
      label: "error",
      result: {
        for: buyerEval,
        state: "recorded",
        record: buyerError,
        checked: "requirement",
        receipt: null,
      },
      kind: "error",
      gate: "closed",
      job: "ends-if-unpaid",
    },
    {
      label: "absent",
      result: { for: buyerEval, state: "absent" },
      kind: "absent",
      gate: "closed",
      job: "waits",
    },
    {
      label: "refused",
      result: { for: buyerEval, state: "refused", why: "late" },
      kind: "refused",
      gate: "closed",
      job: "ends-if-unpaid",
    },
    {
      label: "unavailable",
      result: { for: buyerEval, state: "unavailable" },
      kind: "unavailable",
      gate: "closed",
      job: "waits",
    },
  ];

  it("waits for a receipt when a caller supplies an incomplete pass", () => {
    const pass = { for: buyerEval, state: "recorded", record: buyerPass, checked: "nothing" };
    for (const value of [pass, { ...pass, receipt: undefined }, { ...pass, receipt: {} }]) {
      const result = value as DirectedResult;
      expect(resultKind(result)).toBe("passed-unproved");
      expect(resultRule(result)).toEqual({ gate: "closed", job: "waits" });
    }
  });

  it("checks a single record in job, signer, subject and requirement order", () => {
    const expected = mustEvaluations(requirementsFor("nothing")).buyerAboutSeller;
    const record = (name: string) => HANDOFFS.records[name] as CompositeVerificationRecord;
    const requirement = record("buyerPassSellersRequirement");
    const subject = { ...requirement, evaluatedParty: record("buyerPassClaimParameter").evaluatedParty };
    const signer = { ...subject, signature: record("buyerFailSignedBySeller").signature };
    expect(recordRefusal({ ...signer, jobId: OTHER_JOB.job }, expected)).toBe("record-other-job");
    expect(recordRefusal(signer, expected)).toBe("record-wrong-signer");
    expect(recordRefusal(subject, expected)).toBe("record-wrong-subject");
    expect(recordRefusal(requirement, expected)).toBe("record-other-requirement");
    expect(recordRefusal(buyerPass, expected)).toBeNull();
  });

  it("checks both directions for a different job before checking either signer", () => {
    const requirements = requirementsFor("nothing");
    const expected = mustEvaluations(requirements);
    const pair = {
      buyerAboutSeller: { for: expected.buyerAboutSeller, state: "recorded", checked: "nothing",
        record: HANDOFFS.records.buyerFailSignedBySeller, receipt: null },
      sellerAboutBuyer: { for: expected.sellerAboutBuyer, state: "recorded", checked: "requirement",
        record: { ...HANDOFFS.records.sellerPass, jobId: OTHER_JOB.job }, receipt: null },
    };
    expect(readDirectedPair(pair, expected, requirements)).toEqual({
      ok: false, refusal: "record-other-job", direction: "sellerAboutBuyer",
    });
  });

  it("only a proved pass opens the gate", () => {
    for (const row of rows) {
      expect(resultKind(row.result), row.label).toBe(row.kind);
      const rule = resultRule(row.result);
      expect(Object.isFrozen(rule), row.label).toBe(true);
      expect(rule.gate, row.label).toBe(row.gate);
    }
  });

  it("what each result means for the job", () => {
    for (const row of rows) {
      expect(resultRule(row.result).job, row.label).toBe(row.job);
    }
  });

  it("an unclear result ends the unpaid job and never opens the gate", () => {
    const recordPairs: readonly {
      readonly direction: Direction;
      readonly indeterminate: CompositeVerificationRecord;
      readonly error: CompositeVerificationRecord;
    }[] = [
      {
        direction: "buyerAboutSeller",
        indeterminate: buyerIndeterminate,
        error: buyerError,
      },
      {
        direction: "sellerAboutBuyer",
        indeterminate: HANDOFFS.records
          .sellerIndeterminate as CompositeVerificationRecord,
        error: HANDOFFS.records.sellerError as CompositeVerificationRecord,
      },
    ];
    for (const entry of recordPairs) {
      const evaluation = evaluations[entry.direction];
      const undecided: DirectedResult = {
        for: evaluation,
        state: "undecided",
      };
      const indeterminate: DirectedResult = {
        for: evaluation,
        state: "recorded",
        record: entry.indeterminate,
        checked: "requirement",
        receipt: null,
      };
      const error: DirectedResult = {
        for: evaluation,
        state: "recorded",
        record: entry.error,
        checked: "requirement",
        receipt: null,
      };
      expect([
        resultKind(undecided),
        resultKind(indeterminate),
        resultKind(error),
      ]).toEqual(["indeterminate", "indeterminate", "error"]);
      for (const result of [undecided, indeterminate, error]) {
        expect(resultRule(result)).toEqual({
          gate: "closed",
          job: "ends-if-unpaid",
        });
      }
    }
  });
});

describe("checkedBy and reader words", () => {
  it("a requirement that only names the presenting claim is not empty", () => {
    expect(
      checkedBy({ ...NOTHING_ASKED, primaryClaimSelector: "lei" }),
    ).toBe("requirement");
  });

  it("a requirement with one alternative group is not empty", () => {
    expect(checkedBy({ ...NOTHING_ASKED, oneOf: [LEI_ASKED.required] })).toBe(
      "requirement",
    );
  });

  it("an empty list of alternative groups is not a check", () => {
    expect(checkedBy({ ...NOTHING_ASKED, oneOf: [] })).toBe("nothing");
  });

  it("a preferred way to present is not a check", () => {
    expect(
      checkedBy({ ...NOTHING_ASKED, preferredPresentation: "any" }),
    ).toBe("nothing");
  });

  it("a requirement that only prefers another kind asks for nothing", () => {
    for (const preferredPresentation of [
      "siwd",
      "session-key",
      "sr1-root",
    ] as const) {
      expect(
        checkedBy({ ...NOTHING_ASKED, preferredPresentation }),
        preferredPresentation,
      ).toBe("nothing");
    }
  });

  it("the words for a result", () => {
    expect(CHECKED_WORDS).toEqual({
      nothing: "nothing was checked",
      requirement: "checked against the requirement",
    });
    expect(CONTROL_PROVED).toBe("control proved");
  });

  it("no word says a party was verified", () => {
    const words = [
      ...Object.values(CHECKED_WORDS),
      CONTROL_PROVED,
      ...ALL_KINDS,
      ...RECORD_REFUSALS,
      ...ENDING_REFUSALS,
      ...NON_RECORD_PAIR_REFUSALS,
    ];
    for (const word of words) {
      expect(word.toLowerCase()).not.toContain("verified");
    }
  });
});

describe("compile-time constraints", () => {
  it("rejects incomplete pairs and non-passing mutual results", () => {
    const first = HANDOFFS.examples[0];
    expect(first).toBeDefined();
    if (!first) return;
    const outcome = readExample(first);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const buyerPass = outcome.pair.buyerAboutSeller as PassedResult;
    const sellerPass = outcome.pair.sellerAboutBuyer as PassedResult;
    // @ts-expect-error a directed pair requires both directions
    const missingSeller: DirectedPair = { buyerAboutSeller: buyerPass };
    const unprovedSeller: Mutual = {
      buyerAboutSeller: buyerPass,
      // @ts-expect-error a mutual requires a receipt on the seller result
      sellerAboutBuyer: { ...sellerPass, receipt: null },
    };
    const failedBuyer: Mutual = {
      buyerAboutSeller: {
        ...buyerPass,
        // @ts-expect-error a mutual requires a passing record on the buyer result
        record: { ...buyerPass.record, overallDecision: "fail" },
      },
      sellerAboutBuyer: sellerPass,
    };
    expect(missingSeller).toBeDefined();
    expect(unprovedSeller).toBeDefined();
    expect(failedBuyer).toBeDefined();
  });
});

it("does not export an effect table or accept a kind in place of a result", async () => {
  const contract = await import("../../../src/agent/directedVet/contract.js");
  for (const value of Object.values(contract)) {
    expect(Object.hasOwn(value, "indeterminate")).toBe(false);
  }
  // @ts-expect-error a word alone is not a directed result
  expect(resultRule("indeterminate")).toBeUndefined();
});
