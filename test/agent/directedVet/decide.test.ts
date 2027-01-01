import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  CHECKED_WORDS,
  resultKind,
  type DirectedResult,
  type RecordedResult,
} from "../../../src/agent/directedVet/contract.js";
import {
  decidePair,
  type FetchedRecords,
  type OneSide,
  type PairQuestion,
  type RecordCopy,
} from "../../../src/agent/directedVet/decide.js";
import { partyVetCompositeAddress } from "../../../src/agent/partyVetPlan.js";
import type {
  AnchorReceipt,
  CompositeVerificationRecord,
} from "../../../src/artifacts/types.js";
import { contentHash } from "../../../src/canonical/index.js";
import { identityBundleHash } from "../../../src/identity/bundle.js";
import {
  DIRECTIONS,
  ENDING_REFUSALS,
  expectedEvaluations,
  type Direction,
  type Evaluation,
  type TimeReading,
} from "../../../src/identity/presentationContract.js";
import { recordsOf, runsOf, type Matrix, type Run } from "../../conformance/directedVet/oracle.js";
import {
  BUNDLES,
  BUYER,
  JOB_DEADLINE,
  LEI_ASKED,
  OTHER_JOB,
  REQUIREMENTS,
  SELLER,
  SESSION,
  STRANGER,
} from "../../identity/presentationCases.js";

const HANDOFFS = JSON.parse(
  readFileSync(
    new URL("../../fixtures/directed-vet/handoffs.json", import.meta.url),
    "utf8",
  ),
) as { readonly records: Record<string, CompositeVerificationRecord> };

const EXPECTED = expectedEvaluations(SESSION, REQUIREMENTS);
if (!EXPECTED.ok) throw new Error(`unexpected setup failure: ${EXPECTED.refusal}`);
const EVALS = EXPECTED.evaluations;

const BASE_RECORDS: Record<Direction, CompositeVerificationRecord> = {
  buyerAboutSeller: HANDOFFS.records.buyerPass as CompositeVerificationRecord,
  sellerAboutBuyer: HANDOFFS.records.sellerPass as CompositeVerificationRecord,
};

const DEFAULT_TIME: TimeReading = { now: 700_000, uncertainty: 0 };

function otherDirection(direction: Direction): Direction {
  return direction === "buyerAboutSeller" ? "sellerAboutBuyer" : "buyerAboutSeller";
}

function makeReceipt(
  record: Readonly<CompositeVerificationRecord>,
  overrides: Partial<AnchorReceipt> = {},
): AnchorReceipt {
  return {
    receiptVersion: "1",
    substrate: "demos",
    finalityProfile: "test",
    logicalAddress: partyVetCompositeAddress(record.jobId, record.evaluatedParty),
    nativeAddress: `stor-${"a".repeat(40)}`,
    contentHash: contentHash(record as unknown as Record<string, unknown>),
    transactionRef: { kind: "test", value: "tx" },
    writer: record.signature.signer,
    state: "included",
    observationDisposition: "established",
    observedAt: 650_000,
    blockRef: { id: "block" },
    evidence: { kind: "test", value: "proof" },
    ...overrides,
  };
}

function otherTxOverrides(): Partial<AnchorReceipt> {
  return {
    transactionRef: { kind: "test", value: "tx-2" },
    nativeAddress: `stor-${"c".repeat(40)}`,
  };
}

function validCopy(
  record: CompositeVerificationRecord,
  receipt: AnchorReceipt | null = makeReceipt(record),
): RecordCopy {
  return {
    verification: {
      status: "valid",
      record,
      freshness: [],
      dealSpecific: [],
      freshnessRecipes: [],
      dealSpecificRecipes: [],
    },
    signed: null,
    receipt,
  };
}

function genuineCopy(
  record: Readonly<Record<string, unknown>>,
  code: string,
  status: "invalid" | "unresolved" = "invalid",
  receipt: AnchorReceipt | null = null,
): RecordCopy {
  return {
    verification: { status, code } as RecordCopy["verification"],
    signed: record,
    receipt,
  };
}

function unprovenCopy(
  code: string,
  status: "invalid" | "unresolved" = "invalid",
  receipt: AnchorReceipt | null = null,
): RecordCopy {
  return {
    verification: { status, code } as RecordCopy["verification"],
    signed: null,
    receipt,
  };
}

function fetchedSide(
  direction: Direction,
  copies: readonly RecordCopy[],
  presented: FetchedRecords["presented"] = {
    for: EVALS[direction],
    challenge: `ch-${direction}`,
    bundle: BUNDLES[direction],
  },
): FetchedRecords {
  return { state: "fetched", presented, copies };
}

function passSide(direction: Direction): FetchedRecords {
  return fetchedSide(direction, [validCopy(BASE_RECORDS[direction])]);
}

function decisionRecord(
  direction: Direction,
  overallDecision: CompositeVerificationRecord["overallDecision"],
  overrides: Partial<CompositeVerificationRecord> = {},
): CompositeVerificationRecord {
  return { ...BASE_RECORDS[direction], overallDecision, ...overrides };
}

function makeQuestion(
  overrides: Partial<{
    session: PairQuestion["session"];
    requirements: PairQuestion["requirements"];
    buyerAboutSeller: OneSide;
    sellerAboutBuyer: OneSide;
    time: TimeReading;
    deadline: number;
  }> = {},
): PairQuestion {
  return {
    session: overrides.session ?? SESSION,
    requirements: overrides.requirements ?? REQUIREMENTS,
    sides: {
      buyerAboutSeller: overrides.buyerAboutSeller ?? passSide("buyerAboutSeller"),
      sellerAboutBuyer: overrides.sellerAboutBuyer ?? passSide("sellerAboutBuyer"),
    },
    time: overrides.time ?? DEFAULT_TIME,
    deadline: overrides.deadline ?? JOB_DEADLINE,
  };
}

function withSide(direction: Direction, side: OneSide): PairQuestion {
  return makeQuestion({ [direction]: side });
}

function bothDirections(run: (direction: Direction, other: Direction) => void): void {
  for (const direction of DIRECTIONS) {
    run(direction, otherDirection(direction));
  }
}

function bothOrders<T>(first: T, second: T): readonly (readonly [T, T])[] {
  return [
    [first, second],
    [second, first],
  ];
}

function expectedPassed(direction: Direction): RecordedResult {
  const record = BASE_RECORDS[direction];
  return {
    for: EVALS[direction],
    state: "recorded",
    record,
    checked: direction === "buyerAboutSeller" ? "nothing" : "requirement",
    receipt: {
      anchor: {
        kind: "storage-program",
        locator: `dacs2:composite:${SESSION.job}:${encodeURIComponent(EVALS[direction].subject)}`,
      },
      contentHash: contentHash(record as unknown as Record<string, unknown>),
      signer: record.signature.signer,
    },
  };
}

function expectOtherUnchanged(
  direction: Direction,
  decision: ReturnType<typeof decidePair>,
): void {
  expect(decision.refusal).toBeNull();
  const other = otherDirection(direction);
  expect(decision.pair?.[other]).toEqual(expectedPassed(other));
}

function strangerBundle(direction: Direction) {
  return {
    ...BUNDLES[direction],
    presentedBy: STRANGER,
    claims: [{ ref: STRANGER }],
    presentation: {
      kind: "per-claim" as const,
      signatures: [{ ref: STRANGER, signature: "A".repeat(86) }],
    },
  };
}

function deepFreezeValue<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  Object.freeze(value);
  for (const child of Object.values(value as Record<string, unknown>)) {
    deepFreezeValue(child);
  }
  return value;
}

describe("decidePair", () => {
  it("opens the gate only for two proved passes and builds exact receipts", () => {
    const decision = decidePair(makeQuestion());
    expect(decision.refusal).toBeNull();
    expect(decision.job).toBe("goes-on");
    expect(decision.mutual).toEqual(decision.pair);
    for (const direction of DIRECTIONS) {
      expect(decision.pair?.[direction]).toEqual(expectedPassed(direction));
    }
  });

  it("ignores a record for another job alone and beside the right record", () => {
    bothDirections((direction) => {
      const right = validCopy(BASE_RECORDS[direction]);
      const otherJob = genuineCopy(
        { ...BASE_RECORDS[direction], jobId: OTHER_JOB.job },
        "job-mismatch",
      );
      const alone = decidePair(withSide(direction, fetchedSide(direction, [otherJob])));
      expect(alone.pair?.[direction]).toEqual({ for: EVALS[direction], state: "unavailable" });
      expect(alone.job).toBe("waits");
      expect(alone.mutual).toBeNull();
      expectOtherUnchanged(direction, alone);

      for (const copies of bothOrders(otherJob, right)) {
        const beside = decidePair(withSide(direction, fetchedSide(direction, copies)));
        expect(beside.job).toBe("goes-on");
        expect(beside.mutual).toEqual(beside.pair);
        expect(beside.pair?.[direction]).toEqual(expectedPassed(direction));
      }
    });
  });

  it("ignores swapped records placed under the other direction", () => {
    const decision = decidePair(
      makeQuestion({
        buyerAboutSeller: fetchedSide("buyerAboutSeller", [
          genuineCopy(BASE_RECORDS.sellerAboutBuyer as unknown as Record<string, unknown>, "evaluated-party-mismatch"),
        ]),
        sellerAboutBuyer: fetchedSide("sellerAboutBuyer", [
          genuineCopy(BASE_RECORDS.buyerAboutSeller as unknown as Record<string, unknown>, "evaluated-party-mismatch"),
        ]),
      }),
    );
    expect(decision.refusal).toBeNull();
    expect(decision.job).toBe("waits");
    expect(decision.mutual).toBeNull();
    expect(decision.pair?.buyerAboutSeller).toEqual({ for: EVALS.buyerAboutSeller, state: "unavailable" });
    expect(decision.pair?.sellerAboutBuyer).toEqual({ for: EVALS.sellerAboutBuyer, state: "unavailable" });
  });

  it("refuses a result that names the other direction", () => {
    bothDirections((direction, other) => {
      const decision = decidePair(withSide(direction, { for: EVALS[other], state: "absent" }));
      expect(decision).toEqual({
        job: "held",
        mutual: null,
        refusal: "swapped-direction",
        direction,
        pair: null,
      });
    });
  });

  it("refuses a session with one party on both sides", () => {
    const decision = decidePair(
      makeQuestion({
        session: {
          ...SESSION,
          parties: { buyer: `${SELLER}?shop=2`, seller: SELLER },
        },
      }),
    );
    expect(decision).toEqual({
      job: "held",
      mutual: null,
      refusal: "same-party",
      direction: null,
      pair: null,
    });
  });

  it("ignores a record signed by a stranger or the subject", () => {
    bothDirections((direction) => {
      const base = BASE_RECORDS[direction];
      const writer = base.signature.signer;
      for (const badSigner of [STRANGER, EVALS[direction].subject]) {
        const badRecord: CompositeVerificationRecord = {
          ...base,
          signature: { ...base.signature, signer: badSigner },
        };
        const copies: RecordCopy[] = [
          genuineCopy(
            badRecord as unknown as Record<string, unknown>,
            "record-signature",
            "invalid",
            makeReceipt(badRecord, { writer }),
          ),
          validCopy(badRecord, makeReceipt(badRecord, { writer })),
        ];
        for (const copy of copies) {
          const decision = decidePair(withSide(direction, fetchedSide(direction, [copy])));
          expect(decision.pair?.[direction]).toEqual({ for: EVALS[direction], state: "unavailable" });
          expect(decision.job).toBe("waits");
          expect(decision.mutual).toBeNull();
          expectOtherUnchanged(direction, decision);
        }
      }
    });
  });

  it("neither opens nor ends on a stranger-signed pass, fail, indeterminate or error", () => {
    bothDirections((direction) => {
      const base = BASE_RECORDS[direction];
      for (const overallDecision of ["pass", "fail", "indeterminate", "error"] as const) {
        const strangerRecord: CompositeVerificationRecord = {
          ...base,
          overallDecision,
          signature: { ...base.signature, signer: STRANGER },
        };
        const alone = decidePair(
          withSide(
            direction,
            fetchedSide(direction, [validCopy(strangerRecord, makeReceipt(strangerRecord, { writer: STRANGER }))]),
          ),
        );
        expect(alone.job).toBe("waits");
        expect(alone.mutual).toBeNull();
        expect(alone.pair?.[direction]).toEqual({ for: EVALS[direction], state: "unavailable" });
        expectOtherUnchanged(direction, alone);
      }
    });
  });

  it("ignores unproven copies across all failure codes alone and beside the right record", () => {
    const codes = [
      "record-shape",
      "record-signature",
      "job-mismatch",
      "evaluated-party-mismatch",
      "identity-bundle",
      "requirement-hash-mismatch",
      "bundle-hash-mismatch",
    ];
    bothDirections((direction) => {
      const right = validCopy(BASE_RECORDS[direction]);
      for (const code of codes) {
        const bad = unprovenCopy(code);
        const alone = decidePair(withSide(direction, fetchedSide(direction, [bad])));
        expect(alone.pair?.[direction]).toEqual({ for: EVALS[direction], state: "unavailable" });
        expect(alone.job).toBe("waits");
        expect(alone.mutual).toBeNull();
        expectOtherUnchanged(direction, alone);

        for (const copies of bothOrders(bad, right)) {
          const beside = decidePair(withSide(direction, fetchedSide(direction, copies)));
          expect(beside.job).toBe("goes-on");
          expect(beside.mutual).toEqual(beside.pair);
        }
      }
    });
  });

  it("ignores a record about a stranger or the evaluator itself", () => {
    bothDirections((direction) => {
      const right = validCopy(BASE_RECORDS[direction]);
      for (const badSubject of [STRANGER, EVALS[direction].evaluator]) {
        const bad = genuineCopy(
          { ...BASE_RECORDS[direction], evaluatedParty: badSubject },
          "evaluated-party-mismatch",
        );
        const alone = decidePair(withSide(direction, fetchedSide(direction, [bad])));
        expect(alone.pair?.[direction]).toEqual({ for: EVALS[direction], state: "unavailable" });
        expect(alone.job).toBe("waits");
        expect(alone.mutual).toBeNull();
        expectOtherUnchanged(direction, alone);

        for (const copies of bothOrders(bad, right)) {
          const beside = decidePair(withSide(direction, fetchedSide(direction, copies)));
          expect(beside.job).toBe("goes-on");
          expect(beside.mutual).toEqual(beside.pair);
        }
      }
    });
  });

  it("refuses a bundle presented by someone other than the subject", () => {
    bothDirections((direction) => {
      const badBundle = strangerBundle(direction);
      const record: CompositeVerificationRecord = {
        ...BASE_RECORDS[direction],
        bundleHash: identityBundleHash(badBundle),
      };
      const decision = decidePair(
        withSide(
          direction,
          fetchedSide(direction, [validCopy(record)], {
            for: EVALS[direction],
            challenge: "ch",
            bundle: badBundle,
          }),
        ),
      );
      expect(decision.pair?.[direction]).toEqual({
        for: EVALS[direction],
        state: "refused",
        why: "control-failed",
      });
      expect(decision.job).toBe("ends-if-unpaid");
      expect(decision.mutual).toBeNull();
      expectOtherUnchanged(direction, decision);
    });
  });

  it("refuses a record for another requirement alone and marks undecided beside the right record", () => {
    bothDirections((direction, other) => {
      const right = validCopy(BASE_RECORDS[direction]);
      const otherReq = genuineCopy(
        { ...BASE_RECORDS[direction], requirementHash: EVALS[other].requirement },
        "requirement-hash-mismatch",
      );
      const alone = decidePair(withSide(direction, fetchedSide(direction, [otherReq])));
      expect(alone.pair?.[direction]).toEqual({
        for: EVALS[direction],
        state: "refused",
        why: "record-other-requirement",
      });
      expect(alone.job).toBe("ends-if-unpaid");
      expect(alone.mutual).toBeNull();
      expectOtherUnchanged(direction, alone);

      for (const copies of bothOrders(otherReq, right)) {
        const beside = decidePair(withSide(direction, fetchedSide(direction, copies)));
        expect(beside.pair?.[direction]).toEqual({ for: EVALS[direction], state: "undecided" });
        expect(beside.job).toBe("ends-if-unpaid");
        expect(beside.mutual).toBeNull();
        expectOtherUnchanged(direction, beside);
      }
    });
  });

  it("refuses a presentation made for another job, profile or chain", () => {
    bothDirections((direction) => {
      const sessions = [
        OTHER_JOB,
        { ...SESSION, profile: "9".repeat(64) },
        { ...SESSION, chain: "8".repeat(64) },
      ];
      for (const session of sessions) {
        const wrongFor: Evaluation = { ...EVALS[direction], session };
        const decision = decidePair(
          withSide(
            direction,
            fetchedSide(direction, [validCopy(BASE_RECORDS[direction])], {
              for: wrongFor,
              challenge: "ch",
              bundle: BUNDLES[direction],
            }),
          ),
        );
        expect(decision.pair?.[direction]).toEqual({
          for: EVALS[direction],
          state: "refused",
          why: "record-other-presentation",
        });
        expect(decision.job).toBe("ends-if-unpaid");
        expect(decision.mutual).toBeNull();
        expectOtherUnchanged(direction, decision);
      }
    });
  });

  it("refuses a record about another bundle alone and marks undecided beside the right record", () => {
    bothDirections((direction) => {
      const right = validCopy(BASE_RECORDS[direction]);
      const otherBundle = genuineCopy(
        { ...BASE_RECORDS[direction], bundleHash: "4".repeat(64) },
        "bundle-hash-mismatch",
      );
      const alone = decidePair(withSide(direction, fetchedSide(direction, [otherBundle])));
      expect(alone.pair?.[direction]).toEqual({
        for: EVALS[direction],
        state: "refused",
        why: "record-other-presentation",
      });
      expect(alone.job).toBe("ends-if-unpaid");
      expect(alone.mutual).toBeNull();
      expectOtherUnchanged(direction, alone);

      for (const copies of bothOrders(otherBundle, right)) {
        const beside = decidePair(withSide(direction, fetchedSide(direction, copies)));
        expect(beside.pair?.[direction]).toEqual({ for: EVALS[direction], state: "undecided" });
        expect(beside.job).toBe("ends-if-unpaid");
        expect(beside.mutual).toBeNull();
        expectOtherUnchanged(direction, beside);
      }
    });
  });

  it("drops a receipt from another writer", () => {
    bothDirections((direction) => {
      const record = BASE_RECORDS[direction];
      const decision = decidePair(
        withSide(
          direction,
          fetchedSide(direction, [validCopy(record, makeReceipt(record, { writer: STRANGER }))]),
        ),
      );
      expect(decision.job).toBe("waits");
      expect(decision.mutual).toBeNull();
      expect(decision.pair?.[direction]).toEqual({ ...expectedPassed(direction), receipt: null });
      expectOtherUnchanged(direction, decision);
    });
  });

  it("refuses a counted evaluator receipt with wrong content hash", () => {
    bothDirections((direction) => {
      const record = BASE_RECORDS[direction];
      const decision = decidePair(
        withSide(
          direction,
          fetchedSide(direction, [
            validCopy(record, makeReceipt(record, { contentHash: "4".repeat(64) })),
          ]),
        ),
      );
      expect(decision.pair?.[direction]).toEqual({
        for: EVALS[direction],
        state: "refused",
        why: "receipt-wrong",
      });
      expect(decision.job).toBe("ends-if-unpaid");
      expect(decision.mutual).toBeNull();
      expectOtherUnchanged(direction, decision);
    });
  });

  it("refuses a counted evaluator receipt at the other direction address", () => {
    bothDirections((direction, other) => {
      const record = BASE_RECORDS[direction];
      const otherAddress = partyVetCompositeAddress(
        BASE_RECORDS[other].jobId,
        BASE_RECORDS[other].evaluatedParty,
      );
      const decision = decidePair(
        withSide(
          direction,
          fetchedSide(direction, [
            validCopy(record, makeReceipt(record, { logicalAddress: otherAddress })),
          ]),
        ),
      );
      expect(decision.pair?.[direction]).toEqual({
        for: EVALS[direction],
        state: "refused",
        why: "receipt-wrong",
      });
      expect(decision.job).toBe("ends-if-unpaid");
      expect(decision.mutual).toBeNull();
      expectOtherUnchanged(direction, decision);
    });
  });

  it("returns undecided for two different proven records in either order", () => {
    bothDirections((direction) => {
      const right = validCopy(BASE_RECORDS[direction]);
      const laterPass = validCopy(decisionRecord(direction, "pass", { generatedAt: 600_001 }), null);
      const fail = validCopy(decisionRecord(direction, "fail"), null);
      for (const rival of [laterPass, fail]) {
        for (const copies of bothOrders(right, rival)) {
          const decision = decidePair(withSide(direction, fetchedSide(direction, copies)));
          expect(decision.pair?.[direction]).toEqual({ for: EVALS[direction], state: "undecided" });
          expect(decision.job).toBe("ends-if-unpaid");
          expect(decision.mutual).toBeNull();
          expectOtherUnchanged(direction, decision);
        }
      }
    });
  });

  it("treats two copies of the same record content as one record", () => {
    bothDirections((direction) => {
      const record = BASE_RECORDS[direction];
      const withReceipt = validCopy(record);
      const withoutReceipt = validCopy({ ...record }, null);
      for (const copies of [
        [withReceipt, validCopy({ ...record })],
        ...bothOrders(withReceipt, withoutReceipt),
      ]) {
        const decision = decidePair(withSide(direction, fetchedSide(direction, copies)));
        expect(decision.job).toBe("goes-on");
        expect(decision.mutual).toEqual(decision.pair);
      }
    });
  });

  it("accepts a fitting receipt beside a wrong receipt in another transaction", () => {
    bothDirections((direction) => {
      const record = BASE_RECORDS[direction];
      const good = validCopy(record);
      const wrongOtherTx = validCopy(
        record,
        makeReceipt(record, { ...otherTxOverrides(), contentHash: "4".repeat(64) }),
      );
      for (const copies of bothOrders(wrongOtherTx, good)) {
        const decision = decidePair(withSide(direction, fetchedSide(direction, copies)));
        expect(decision.job).toBe("goes-on");
        expect(decision.mutual).toEqual(decision.pair);
      }
    });
  });

  it("finds a valid copy even when an invalid genuine copy of the same record precedes it", () => {
    bothDirections((direction) => {
      const record = BASE_RECORDS[direction];
      const invalidGenuine = genuineCopy(record as unknown as Record<string, unknown>, "aggregation-mismatch");
      const valid = validCopy(record);
      const decision = decidePair(withSide(direction, fetchedSide(direction, [invalidGenuine, valid])));
      expect(decision.job).toBe("goes-on");
      expect(decision.mutual).toEqual(decision.pair);
    });
  });

  it("groups receipts by both native address and transaction reference", () => {
    bothDirections((direction) => {
      const record = BASE_RECORDS[direction];
      const base = makeReceipt(record, { state: "expired" });
      const sameAddressOtherTx = makeReceipt(record, {
        state: "included",
        transactionRef: { kind: "test", value: "tx-2" },
      });
      const sameTxOtherAddress = makeReceipt(record, {
        state: "included",
        nativeAddress: `stor-${"c".repeat(40)}`,
      });
      for (const included of [sameAddressOtherTx, sameTxOtherAddress]) {
        for (const copies of bothOrders(validCopy(record, base), validCopy(record, included))) {
          const decision = decidePair(withSide(direction, fetchedSide(direction, copies)));
          expect(decision.job).toBe("goes-on");
          expect(decision.mutual).toEqual(decision.pair);
        }
      }
    });
  });

  it("replaces an earlier included receipt with a higher-ranked finalized receipt of the same write", () => {
    bothDirections((direction) => {
      const record = BASE_RECORDS[direction];
      const includedRight = validCopy(record, makeReceipt(record, { state: "included" }));
      const finalizedWrong = validCopy(
        record,
        makeReceipt(record, { state: "finalized", contentHash: "4".repeat(64) }),
      );
      for (const copies of bothOrders(includedRight, finalizedWrong)) {
        const decision = decidePair(withSide(direction, fetchedSide(direction, copies)));
        expect(decision.job).toBe("ends-if-unpaid");
        expect(decision.mutual).toBeNull();
        expect(decision.pair?.[direction]).toEqual({
          for: EVALS[direction],
          state: "refused",
          why: "receipt-wrong",
        });
      }
    });
  });

  it("reads each side property once even when a getter changes answer on later reads", () => {
    bothDirections((direction, other) => {
      const record = { ...BASE_RECORDS[direction], bundleHash: "4".repeat(64) };
      const forgedRecorded: RecordedResult = {
        for: EVALS[direction],
        state: "recorded",
        record,
        checked: direction === "buyerAboutSeller" ? "nothing" : "requirement",
        receipt: {
          anchor: {
            kind: "storage-program",
            locator: partyVetCompositeAddress(record.jobId, record.evaluatedParty),
          },
          contentHash: contentHash(record as unknown as Record<string, unknown>),
          signer: record.signature.signer,
        },
      };
      let reads = 0;
      const sides = {
        [other]: passSide(other),
        get [direction](): OneSide {
          reads += 1;
          return reads === 1
            ? { for: EVALS[direction], state: "absent" }
            : (forgedRecorded as unknown as OneSide);
        },
      } as unknown as PairQuestion["sides"];
      const decision = decidePair({
        session: SESSION,
        requirements: REQUIREMENTS,
        sides,
        time: DEFAULT_TIME,
        deadline: JOB_DEADLINE,
      });
      expect(reads).toBe(1);
      expect(decision.refusal).toBeNull();
      expect(decision.mutual).toBeNull();
      expect(decision.job).toBe("waits");
    });
    const withProto = {
      buyerAboutSeller: passSide("buyerAboutSeller"),
      sellerAboutBuyer: passSide("sellerAboutBuyer"),
    };
    Object.defineProperty(withProto, "__proto__", { value: 1, enumerable: true, configurable: true, writable: true });
    expect(decidePair({ ...makeQuestion(), sides: withProto })).toEqual({
      job: "held",
      mutual: null,
      refusal: "result-malformed",
      direction: "buyerAboutSeller",
      pair: null,
    });
  });

  it("returns result-malformed instead of throwing for unpaired UTF-16 surrogates", () => {
    bothDirections((direction) => {
      const record = BASE_RECORDS[direction];
      for (const bad of ["\ud800", "\udc00"]) {
        const badBundleSide = fetchedSide(direction, [validCopy(record)], {
          for: EVALS[direction],
          challenge: "ch",
          bundle: { ...BUNDLES[direction], sessionNonce: bad },
        });
        const badReceiptSide = fetchedSide(direction, [
          validCopy(record, makeReceipt(record, { transactionRef: { kind: "test", value: bad } })),
        ]);
        const badRecordSide = fetchedSide(direction, [
          validCopy(
            {
              ...record,
              warnings: [{ claimRef: EVALS[direction].subject, code: bad, retryable: true }],
            },
            null,
          ),
        ]);
        for (const side of [badBundleSide, badReceiptSide, badRecordSide]) {
          expect(decidePair(withSide(direction, side))).toEqual({
            job: "held",
            mutual: null,
            refusal: "result-malformed",
            direction,
            pair: null,
          });
        }
      }
    });
  });

  it("ignores unproven copies beside a proven pass or fail in either order", () => {
    bothDirections((direction) => {
      const base = BASE_RECORDS[direction];
      const alt = { ...base, generatedAt: 600_001 };
      const noise: readonly RecordCopy[] = [
        unprovenCopy("record-signature"),
        unprovenCopy("requirement-hash-mismatch"),
        unprovenCopy("verify-result-resolution", "unresolved"),
        validCopy({ ...alt, signature: { ...alt.signature, signer: STRANGER } }, null),
        validCopy({ ...alt, signature: { ...alt.signature, signer: EVALS[direction].subject } }, null),
      ];
      for (const copy of noise) {
        for (const copies of bothOrders(validCopy(base), copy)) {
          const passDecision = decidePair(withSide(direction, fetchedSide(direction, copies)));
          expect(passDecision.job).toBe("goes-on");
          expect(passDecision.mutual).toEqual(passDecision.pair);
        }
        const failRecord = decisionRecord(direction, "fail");
        for (const copies of bothOrders(validCopy(failRecord, null), copy)) {
          const failDecision = decidePair(withSide(direction, fetchedSide(direction, copies)));
          expect(failDecision.job).toBe("ends-if-unpaid");
          expect(failDecision.mutual).toBeNull();
          expect(failDecision.pair?.[direction].state).toBe("recorded");
        }
      }
    });
  });

  it("counts a receipt only when its state is included or finalized", () => {
    const states: readonly AnchorReceipt["state"][] = [
      "submitted",
      "accepted",
      "included",
      "finalized",
      "rejected",
      "dropped",
      "replaced",
      "expired",
      "reorged",
    ];
    bothDirections((direction) => {
      const record = BASE_RECORDS[direction];
      for (const state of states) {
        const decision = decidePair(
          withSide(direction, fetchedSide(direction, [validCopy(record, makeReceipt(record, { state }))])),
        );
        if (state === "included" || state === "finalized") {
          expect(decision.job).toBe("goes-on");
          expect(decision.mutual).toEqual(decision.pair);
        } else {
          expect(decision.job).toBe("waits");
          expect(decision.mutual).toBeNull();
          expect(decision.pair?.[direction]).toEqual({ ...expectedPassed(direction), receipt: null });
        }
      }
      const noReceipt = decidePair(withSide(direction, fetchedSide(direction, [validCopy(record, null)])));
      expect(noReceipt.job).toBe("waits");
      expect(noReceipt.mutual).toBeNull();
      expect(noReceipt.pair?.[direction]).toEqual({ ...expectedPassed(direction), receipt: null });
    });
  });

  it("does not count an indeterminate observation", () => {
    bothDirections((direction) => {
      const record = BASE_RECORDS[direction];
      for (const state of ["included", "finalized"] as const) {
        const receipt = makeReceipt(record, {
          state,
          observationDisposition: "indeterminate",
          preservedReceiptHash: "6".repeat(64),
        });
        const decision = decidePair(withSide(direction, fetchedSide(direction, [validCopy(record, receipt)])));
        expect(decision.job).toBe("waits");
        expect(decision.mutual).toBeNull();
        expect(decision.pair?.[direction]).toEqual({ ...expectedPassed(direction), receipt: null });
      }
    });
  });

  it("ends the unpaid job on a fail with or without a receipt or signature", () => {
    bothDirections((direction) => {
      const fail = decisionRecord(direction, "fail");
      const sides: readonly OneSide[] = [
        fetchedSide(direction, [validCopy(fail)]),
        fetchedSide(direction, [validCopy(fail, null)]),
        { for: EVALS[direction], state: "failed-unsigned" },
      ];
      for (const side of sides) {
        const decision = decidePair(withSide(direction, side));
        expect(decision.job).toBe("ends-if-unpaid");
        expect(decision.mutual).toBeNull();
        expectOtherUnchanged(direction, decision);
      }
    });
  });

  it("ends the unpaid job on a signed indeterminate or error and never returns held", () => {
    bothDirections((direction) => {
      for (const overallDecision of ["indeterminate", "error"] as const) {
        for (const withReceipt of [true, false]) {
          const rec = decisionRecord(direction, overallDecision);
          const decision = decidePair(
            withSide(direction, fetchedSide(direction, [validCopy(rec, withReceipt ? makeReceipt(rec) : null)])),
          );
          expect(decision.job).toBe("ends-if-unpaid");
          expect(decision.job).not.toBe("held");
          expect(decision.mutual).toBeNull();
          expectOtherUnchanged(direction, decision);
        }
      }
    });
  });

  it("waits when a record cannot be fetched or checked", () => {
    bothDirections((direction) => {
      const sides: readonly OneSide[] = [
        { for: EVALS[direction], state: "unavailable" },
        fetchedSide(direction, [unprovenCopy("verify-result-resolution", "unresolved")]),
        fetchedSide(direction, [
          genuineCopy(
            BASE_RECORDS[direction] as unknown as Record<string, unknown>,
            "verify-result-resolution",
            "unresolved",
          ),
        ]),
        fetchedSide(direction, [
          genuineCopy(
            BASE_RECORDS[direction] as unknown as Record<string, unknown>,
            "aggregation-mismatch",
          ),
        ]),
      ];
      for (const side of sides) {
        const decision = decidePair(withSide(direction, side));
        expect(decision.pair?.[direction]).toEqual({ for: EVALS[direction], state: "unavailable" });
        expect(decision.job).toBe("waits");
        expect(decision.mutual).toBeNull();
        expectOtherUnchanged(direction, decision);
      }
    });
  });

  it("reports unproven copies as unavailable rather than absent", () => {
    bothDirections((direction) => {
      const sig = unprovenCopy("record-signature");
      const unres = unprovenCopy("verify-result-resolution", "unresolved");
      for (const copies of bothOrders(sig, unres)) {
        const decision = decidePair(withSide(direction, fetchedSide(direction, copies)));
        expect(decision.pair?.[direction]).toEqual({ for: EVALS[direction], state: "unavailable" });
        expect(decision.job).toBe("waits");
      }
    });
  });

  it("waits while the presented identity cannot be read", () => {
    bothDirections((direction) => {
      const decision = decidePair(
        withSide(direction, fetchedSide(direction, [validCopy(BASE_RECORDS[direction])], null)),
      );
      expect(decision.pair?.[direction]).toEqual({ for: EVALS[direction], state: "unavailable" });
      expect(decision.job).toBe("waits");
      expect(decision.mutual).toBeNull();
    });
  });

  it("ends the unpaid job for every ending refusal reason", () => {
    expect(ENDING_REFUSALS.length).toBeGreaterThan(0);
    bothDirections((direction) => {
      for (const why of ENDING_REFUSALS) {
        const decision = decidePair(
          withSide(direction, { for: EVALS[direction], state: "refused", why }),
        );
        expect(decision.pair?.[direction]).toEqual({ for: EVALS[direction], state: "refused", why });
        expect(decision.job).toBe("ends-if-unpaid");
        expect(decision.mutual).toBeNull();
        expectOtherUnchanged(direction, decision);
      }
    });
  });

  it("waits when there is no record yet", () => {
    bothDirections((direction) => {
      const sides: readonly OneSide[] = [
        { for: EVALS[direction], state: "absent" },
        fetchedSide(direction, []),
      ];
      for (const side of sides) {
        const decision = decidePair(withSide(direction, side));
        expect(decision.pair?.[direction]).toEqual({ for: EVALS[direction], state: "absent" });
        expect(decision.job).toBe("waits");
        expect(decision.mutual).toBeNull();
        expectOtherUnchanged(direction, decision);
      }
    });
  });

  it("keeps the other direction result unchanged across eight kinds of trouble", () => {
    bothDirections((direction) => {
      const troubles: readonly OneSide[] = [
        { for: EVALS[direction], state: "failed-unsigned" },
        { for: EVALS[direction], state: "absent" },
        { for: EVALS[direction], state: "unavailable" },
        { for: EVALS[direction], state: "refused", why: "late" },
        fetchedSide(direction, []),
        fetchedSide(direction, [unprovenCopy("record-signature")]),
        fetchedSide(direction, [validCopy(decisionRecord(direction, "fail"))]),
        fetchedSide(direction, [
          validCopy(BASE_RECORDS[direction]),
          validCopy(decisionRecord(direction, "pass", { generatedAt: 600_001 }), null),
        ]),
      ];
      for (const trouble of troubles) {
        expectOtherUnchanged(direction, decidePair(withSide(direction, trouble)));
      }
    });
  });

  it("combines both directions by taking the stronger effect", () => {
    const makeSide = (kind: string, direction: Direction): OneSide => {
      if (kind === "fail") return fetchedSide(direction, [validCopy(decisionRecord(direction, "fail"), null)]);
      if (kind === "indeterminate") {
        return fetchedSide(direction, [validCopy(decisionRecord(direction, "indeterminate"), null)]);
      }
      if (kind === "error") return fetchedSide(direction, [validCopy(decisionRecord(direction, "error"), null)]);
      if (kind === "absent") return { for: EVALS[direction], state: "absent" };
      if (kind === "undecided") return { for: EVALS[direction], state: "undecided" };
      return passSide(direction);
    };
    const cases: readonly (readonly [string, string, "ends-if-unpaid" | "waits" | "goes-on"])[] = [
      ["fail", "indeterminate", "ends-if-unpaid"],
      ["fail", "error", "ends-if-unpaid"],
      ["fail", "absent", "ends-if-unpaid"],
      ["fail", "pass", "ends-if-unpaid"],
      ["indeterminate", "error", "ends-if-unpaid"],
      ["indeterminate", "absent", "ends-if-unpaid"],
      ["indeterminate", "pass", "ends-if-unpaid"],
      ["error", "absent", "ends-if-unpaid"],
      ["error", "pass", "ends-if-unpaid"],
      ["absent", "pass", "waits"],
      ["undecided", "indeterminate", "ends-if-unpaid"],
      ["undecided", "absent", "ends-if-unpaid"],
      ["pass", "pass", "goes-on"],
    ];
    for (const [a, b, expectedJob] of cases) {
      for (const [buyer, seller] of bothOrders(a, b)) {
        const decision = decidePair(
          makeQuestion({
            buyerAboutSeller: makeSide(buyer, "buyerAboutSeller"),
            sellerAboutBuyer: makeSide(seller, "sellerAboutBuyer"),
          }),
        );
        expect(decision.job).toBe(expectedJob);
        expect(decision.job).not.toBe("held");
        if (expectedJob === "goes-on") expect(decision.mutual).toEqual(decision.pair);
        else expect(decision.mutual).toBeNull();
      }
    }
  });

  it("ends unpaid from the deadline while keeping two passes intact", () => {
    const times: readonly TimeReading[] = [
      { now: JOB_DEADLINE - 1, uncertainty: 0 },
      { now: JOB_DEADLINE, uncertainty: 0 },
      { now: JOB_DEADLINE + 1, uncertainty: 0 },
      { now: JOB_DEADLINE - 5, uncertainty: 5 },
    ];
    for (const [index, time] of times.entries()) {
      const twoPasses = decidePair(makeQuestion({ time }));
      const absent = decidePair(makeQuestion({ time, buyerAboutSeller: { for: EVALS.buyerAboutSeller, state: "absent" } }));
      const unavailable = decidePair(
        makeQuestion({ time, buyerAboutSeller: { for: EVALS.buyerAboutSeller, state: "unavailable" } }),
      );
      expect(twoPasses.pair).toEqual({
        buyerAboutSeller: expectedPassed("buyerAboutSeller"),
        sellerAboutBuyer: expectedPassed("sellerAboutBuyer"),
      });
      if (index === 0) {
        expect(twoPasses.job).toBe("goes-on");
        expect(twoPasses.mutual).toEqual(twoPasses.pair);
        expect(absent.job).toBe("waits");
        expect(unavailable.job).toBe("waits");
      } else {
        expect(twoPasses.job).toBe("ends-if-unpaid");
        expect(twoPasses.mutual).toBeNull();
        expect(absent.job).toBe("ends-if-unpaid");
        expect(unavailable.job).toBe("ends-if-unpaid");
      }
    }
  });

  it("refuses a question missing one direction and names it", () => {
    bothDirections((direction, other) => {
      const sides = { [other]: passSide(other) } as unknown as PairQuestion["sides"];
      const decision = decidePair({ ...makeQuestion(), sides });
      expect(decision).toEqual({
        job: "held",
        mutual: null,
        refusal: "direction-missing",
        direction,
        pair: null,
      });
    });
  });

  it("refuses a finished recorded result passed as a side", () => {
    const t1 = decidePair(makeQuestion());
    bothDirections((direction) => {
      const recorded = t1.pair?.[direction] as RecordedResult;
      const decision = decidePair(withSide(direction, recorded as unknown as OneSide));
      expect(decision).toEqual({
        job: "held",
        mutual: null,
        refusal: "unknown-state",
        direction,
        pair: null,
      });
    });
  });

  it("ends a refused question only at its deadline", () => {
    const decision = decidePair(
      makeQuestion({
        requirements: {
          buyerAboutSeller: undefined as unknown as PairQuestion["requirements"]["buyerAboutSeller"],
          sellerAboutBuyer: REQUIREMENTS.sellerAboutBuyer,
        },
        time: { now: JOB_DEADLINE, uncertainty: 0 },
      }),
    );
    expect(decision).toEqual({
      job: "ends-if-unpaid",
      mutual: null,
      refusal: "requirement-missing",
      direction: null,
      pair: null,
    });
  });

  it("reports empty requirements as nothing checked", () => {
    const decision = decidePair(makeQuestion());
    const buyerResult = decision.pair?.buyerAboutSeller as RecordedResult;
    const sellerResult = decision.pair?.sellerAboutBuyer as RecordedResult;
    expect(CHECKED_WORDS[buyerResult.checked]).toBe("nothing was checked");
    expect(CHECKED_WORDS[sellerResult.checked]).toBe("checked against the requirement");
  });

  it("ignores a wrong receipt that has not been included yet", () => {
    bothDirections((direction) => {
      const record = BASE_RECORDS[direction];
      const decision = decidePair(
        withSide(
          direction,
          fetchedSide(direction, [
            validCopy(record, makeReceipt(record, { contentHash: "4".repeat(64), state: "submitted" })),
          ]),
        ),
      );
      expect(decision.job).toBe("waits");
      expect(decision.mutual).toBeNull();
      expect(decision.pair?.[direction]).toEqual({ ...expectedPassed(direction), receipt: null });
    });
  });

  it("counts a write that moved forward regardless of order or observedAt", () => {
    bothDirections((direction) => {
      const record = BASE_RECORDS[direction];
      const timePairs: readonly (readonly [number, number])[] = [
        [640_000, 650_000],
        [650_000, 640_000],
      ];
      for (const [tSub, tInc] of timePairs) {
        const sub = validCopy(record, makeReceipt(record, { state: "submitted", observedAt: tSub }));
        const inc = validCopy(record, makeReceipt(record, { state: "included", observedAt: tInc }));
        for (const copies of bothOrders(sub, inc)) {
          const decision = decidePair(withSide(direction, fetchedSide(direction, copies)));
          expect(decision.job).toBe("goes-on");
          expect(decision.mutual).toEqual(decision.pair);
        }
      }
    });
  });

  it("does not count a write seen to fail beside included regardless of order or observedAt", () => {
    const failures: readonly AnchorReceipt["state"][] = [
      "reorged",
      "dropped",
      "expired",
      "replaced",
      "rejected",
    ];
    bothDirections((direction) => {
      const record = BASE_RECORDS[direction];
      for (const failure of failures) {
        const timePairs: readonly (readonly [number, number])[] = [
          [650_000, 690_000],
          [690_000, 650_000],
        ];
        for (const [tInc, tFail] of timePairs) {
          const inc = validCopy(record, makeReceipt(record, { state: "included", observedAt: tInc }));
          const fail = validCopy(record, makeReceipt(record, { state: failure, observedAt: tFail }));
          for (const copies of bothOrders(inc, fail)) {
            const decision = decidePair(withSide(direction, fetchedSide(direction, copies)));
            expect(decision.job).toBe("waits");
            expect(decision.mutual).toBeNull();
            expect(decision.pair?.[direction]).toEqual({ ...expectedPassed(direction), receipt: null });
          }
        }
      }
    });
  });

  it("counts a second write transaction even after the first expired", () => {
    bothDirections((direction) => {
      const record = BASE_RECORDS[direction];
      const expired = validCopy(record, makeReceipt(record, { state: "expired" }));
      const included = validCopy(record, makeReceipt(record, { ...otherTxOverrides(), state: "included" }));
      for (const copies of bothOrders(expired, included)) {
        const decision = decidePair(withSide(direction, fetchedSide(direction, copies)));
        expect(decision.job).toBe("goes-on");
        expect(decision.mutual).toEqual(decision.pair);
      }
    });
  });

  it("refuses malformed fetched sides and names the offending direction", () => {
    bothDirections((direction) => {
      const baseCopy = validCopy(BASE_RECORDS[direction]);
      const basePresented = {
        for: EVALS[direction],
        challenge: "ch",
        bundle: BUNDLES[direction],
      };
      const badSides: readonly unknown[] = [
        { state: "fetched", presented: basePresented },
        { state: "fetched", presented: basePresented, copies: "not-a-list" },
        { state: "fetched", presented: basePresented, copies: [{ signed: null, receipt: null }] },
        { state: "fetched", presented: basePresented, copies: [{ verification: baseCopy.verification, receipt: null }] },
        { state: "fetched", presented: basePresented, copies: [{ verification: { status: "invalid", code: "x" }, signed: { jobId: "a" }, receipt: null }] },
        { state: "fetched", presented: basePresented, copies: [{ verification: baseCopy.verification, signed: null, receipt: null, extra: 1 }] },
        { state: "fetched", presented: basePresented, copies: [], extra: 1 },
        { state: "fetched", presented: { for: EVALS[direction], challenge: "ch" }, copies: [] },
        { state: "fetched", presented: { for: {}, challenge: "ch", bundle: BUNDLES[direction] }, copies: [] },
        { state: "fetched", presented: basePresented, copies: [{ verification: { status: "pass" }, signed: null, receipt: null }] },
        { state: "fetched", presented: basePresented, copies: [{ verification: { status: "valid" }, signed: null, receipt: null }] },
        { state: "fetched", presented: basePresented, copies: [{ verification: baseCopy.verification, signed: null, receipt: { state: "included" } }] },
      ];
      for (const bad of badSides) {
        const decision = decidePair(withSide(direction, bad as OneSide));
        expect(decision).toEqual({
          job: "held",
          mutual: null,
          refusal: "result-malformed",
          direction,
          pair: null,
        });
      }
    });
  });

  it("reports undecided for two different proven records regardless of other errors", () => {
    bothDirections((direction) => {
      const right = validCopy(BASE_RECORDS[direction]);
      const second = validCopy(decisionRecord(direction, "pass", { generatedAt: 600_001 }), null);
      const presentedCases: readonly (FetchedRecords["presented"])[] = [
        null,
        { for: { ...EVALS[direction], session: OTHER_JOB }, challenge: "ch", bundle: BUNDLES[direction] },
        { for: EVALS[direction], challenge: "ch", bundle: strangerBundle(direction) },
      ];
      for (const presented of presentedCases) {
        const decision = decidePair(withSide(direction, fetchedSide(direction, [right, second], presented)));
        expect(decision.pair?.[direction]).toEqual({ for: EVALS[direction], state: "undecided" });
        expect(decision.job).toBe("ends-if-unpaid");
        expect(decision.mutual).toBeNull();
      }

      const alt = { ...BASE_RECORDS[direction], generatedAt: 600_001 };
      const genuineRivals: readonly RecordCopy[] = [
        genuineCopy(alt, "aggregation-mismatch"),
        genuineCopy(alt, "freshness-substitution"),
        genuineCopy(alt, "verify-result-resolution", "unresolved"),
        genuineCopy({ ...alt, extraUnknownField: true }, "record-shape"),
      ];
      for (const rival of genuineRivals) {
        for (const copies of bothOrders(right, rival)) {
          const decision = decidePair(withSide(direction, fetchedSide(direction, copies)));
          expect(decision.pair?.[direction]).toEqual({ for: EVALS[direction], state: "undecided" });
          expect(decision.job).toBe("ends-if-unpaid");
          expect(decision.mutual).toBeNull();
        }
      }
    });
  });

  it("refuses a record with another spelling of the subject and marks undecided beside the right record", () => {
    bothDirections((direction) => {
      const right = validCopy(BASE_RECORDS[direction]);
      const spelled = genuineCopy(
        { ...BASE_RECORDS[direction], evaluatedParty: `${EVALS[direction].subject}?jurisdiction=GB` },
        "evaluated-party-mismatch",
      );
      const alone = decidePair(withSide(direction, fetchedSide(direction, [spelled])));
      expect(alone.pair?.[direction]).toEqual({
        for: EVALS[direction],
        state: "refused",
        why: "record-wrong-subject",
      });
      expect(alone.job).toBe("ends-if-unpaid");
      expect(alone.mutual).toBeNull();
      expectOtherUnchanged(direction, alone);

      for (const copies of bothOrders(spelled, right)) {
        const beside = decidePair(withSide(direction, fetchedSide(direction, copies)));
        expect(beside.pair?.[direction]).toEqual({ for: EVALS[direction], state: "undecided" });
        expect(beside.job).toBe("ends-if-unpaid");
        expect(beside.mutual).toBeNull();
        expectOtherUnchanged(direction, beside);
      }
    });
  });

  it("uses ends-if-unpaid for every ending condition and keeps held for wrong questions only", () => {
    const endings: readonly ReturnType<typeof decidePair>[] = [
      decidePair(withSide("buyerAboutSeller", fetchedSide("buyerAboutSeller", [validCopy(decisionRecord("buyerAboutSeller", "fail"))]))),
      decidePair(withSide("buyerAboutSeller", fetchedSide("buyerAboutSeller", [validCopy(decisionRecord("buyerAboutSeller", "fail"), null)]))),
      decidePair(withSide("buyerAboutSeller", { for: EVALS.buyerAboutSeller, state: "failed-unsigned" })),
      decidePair(withSide("buyerAboutSeller", fetchedSide("buyerAboutSeller", [validCopy(decisionRecord("buyerAboutSeller", "indeterminate"))]))),
      decidePair(withSide("buyerAboutSeller", fetchedSide("buyerAboutSeller", [validCopy(decisionRecord("buyerAboutSeller", "error"))]))),
      decidePair(withSide("buyerAboutSeller", { for: EVALS.buyerAboutSeller, state: "undecided" })),
      decidePair(withSide("buyerAboutSeller", { for: EVALS.buyerAboutSeller, state: "refused", why: "late" })),
      decidePair(withSide("buyerAboutSeller", fetchedSide("buyerAboutSeller", [genuineCopy({ ...BASE_RECORDS.buyerAboutSeller, requirementHash: EVALS.sellerAboutBuyer.requirement }, "requirement-hash-mismatch")]))),
      decidePair(withSide("buyerAboutSeller", fetchedSide("buyerAboutSeller", [genuineCopy({ ...BASE_RECORDS.buyerAboutSeller, bundleHash: "4".repeat(64) }, "bundle-hash-mismatch")]))),
      decidePair(withSide("buyerAboutSeller", fetchedSide("buyerAboutSeller", [genuineCopy({ ...BASE_RECORDS.buyerAboutSeller, evaluatedParty: `${EVALS.buyerAboutSeller.subject}?jurisdiction=GB` }, "evaluated-party-mismatch")]))),
      decidePair(withSide("buyerAboutSeller", fetchedSide("buyerAboutSeller", [validCopy(BASE_RECORDS.buyerAboutSeller, makeReceipt(BASE_RECORDS.buyerAboutSeller, { contentHash: "4".repeat(64) }))]))),
      decidePair(makeQuestion({ time: { now: JOB_DEADLINE, uncertainty: 0 } })),
      decidePair(makeQuestion({ requirements: { buyerAboutSeller: undefined as unknown as PairQuestion["requirements"]["buyerAboutSeller"], sellerAboutBuyer: REQUIREMENTS.sellerAboutBuyer }, time: { now: JOB_DEADLINE, uncertainty: 0 } })),
    ];
    for (const decision of endings) {
      expect(decision.job).toBe("ends-if-unpaid");
      expect(decision.mutual).toBeNull();
    }
    const held = decidePair(withSide("buyerAboutSeller", { for: EVALS.sellerAboutBuyer, state: "absent" }));
    expect(held.job).toBe("held");
    expect(held.refusal).not.toBeNull();
  });

  it("enforces neighbour-pair precedence across question checks and fetched-side checks", () => {
    // Question line 1 vs 2: party-unreadable beats same-party
    expect(
      decidePair(
        makeQuestion({ session: { ...SESSION, parties: { buyer: "not-a-claim", seller: "not-a-claim" } } }),
      ).refusal,
    ).toBe("party-unreadable");
    // Question line 2 vs 3: same-party beats requirement-missing
    expect(
      decidePair(
        makeQuestion({
          session: { ...SESSION, parties: { buyer: SELLER, seller: SELLER } },
          requirements: { buyerAboutSeller: undefined as unknown as PairQuestion["requirements"]["buyerAboutSeller"], sellerAboutBuyer: REQUIREMENTS.sellerAboutBuyer },
        }),
      ).refusal,
    ).toBe("same-party");
    // Question line 3 vs 4: requirement-missing beats recorded side
    expect(
      decidePair(
        makeQuestion({
          requirements: { buyerAboutSeller: undefined as unknown as PairQuestion["requirements"]["buyerAboutSeller"], sellerAboutBuyer: REQUIREMENTS.sellerAboutBuyer },
          buyerAboutSeller: expectedPassed("buyerAboutSeller") as unknown as OneSide,
        }),
      ).refusal,
    ).toBe("requirement-missing");
    // Question line 4 vs 5: recorded side beats malformed fetched side
    expect(
      decidePair(
        makeQuestion({
          buyerAboutSeller: { state: "fetched" } as unknown as OneSide,
          sellerAboutBuyer: expectedPassed("sellerAboutBuyer") as unknown as OneSide,
        }),
      ).refusal,
    ).toBe("unknown-state");
    // Question line 5 vs 6: malformed fetched side beats missing side
    expect(
      decidePair({
        ...makeQuestion(),
        sides: { sellerAboutBuyer: { state: "fetched" } } as unknown as PairQuestion["sides"],
      }),
    ).toMatchObject({ refusal: "result-malformed", direction: "sellerAboutBuyer" });
    // Question line 6 vs 7: missing side beats unknown state
    expect(
      decidePair({
        ...makeQuestion(),
        sides: { sellerAboutBuyer: { state: "mystery" } } as unknown as PairQuestion["sides"],
      }),
    ).toMatchObject({ refusal: "direction-missing", direction: "buyerAboutSeller" });
    // Question line 7 vs 8: unknown state beats third key
    expect(
      decidePair({
        ...makeQuestion(),
        sides: {
          buyerAboutSeller: passSide("buyerAboutSeller"),
          sellerAboutBuyer: { state: "mystery" },
          extra: true,
        } as unknown as PairQuestion["sides"],
      }),
    ).toMatchObject({ refusal: "unknown-state", direction: "sellerAboutBuyer" });
    // Question line 8 vs 9: third key beats other-evaluation
    expect(
      decidePair({
        ...makeQuestion(),
        sides: {
          buyerAboutSeller: { for: { ...EVALS.buyerAboutSeller, session: OTHER_JOB }, state: "absent" },
          sellerAboutBuyer: passSide("sellerAboutBuyer"),
          extra: true,
        } as unknown as PairQuestion["sides"],
      }),
    ).toMatchObject({ refusal: "result-malformed", direction: "buyerAboutSeller" });
    // Question line 9 vs 10: other-evaluation beats swapped-direction
    expect(
      decidePair(
        makeQuestion({
          buyerAboutSeller: { for: EVALS.sellerAboutBuyer, state: "absent" },
          sellerAboutBuyer: { for: { ...EVALS.sellerAboutBuyer, session: OTHER_JOB }, state: "absent" },
        }),
      ),
    ).toMatchObject({ refusal: "other-evaluation", direction: "sellerAboutBuyer" });

    // Check 1 vs 2..8 and fetched-side lines 4 vs 5, 5 vs 6, 7a vs 7b, 7 vs 8, 8 vs 10, 10 vs 11
    const base = BASE_RECORDS.buyerAboutSeller;
    const otherJobPresented = {
      for: { ...EVALS.buyerAboutSeller, session: OTHER_JOB },
      challenge: "ch",
      bundle: strangerBundle("buyerAboutSeller"),
    };
    // line 4 vs 5 (other-evaluation beats wrong-presenter)
    expect(
      decidePair(withSide("buyerAboutSeller", fetchedSide("buyerAboutSeller", [validCopy(base)], otherJobPresented)))
        .pair?.buyerAboutSeller,
    ).toEqual({ for: EVALS.buyerAboutSeller, state: "refused", why: "record-other-presentation" });
    // line 5 vs 6 (wrong-presenter beats unproven copy)
    expect(
      decidePair(
        withSide(
          "buyerAboutSeller",
          fetchedSide("buyerAboutSeller", [unprovenCopy("record-signature")], {
            for: EVALS.buyerAboutSeller,
            challenge: "ch",
            bundle: strangerBundle("buyerAboutSeller"),
          }),
        ),
      ).pair?.buyerAboutSeller,
    ).toEqual({ for: EVALS.buyerAboutSeller, state: "refused", why: "control-failed" });
    // line 7 subject vs requirement (record-wrong-subject beats record-other-requirement)
    expect(
      decidePair(
        withSide(
          "buyerAboutSeller",
          fetchedSide("buyerAboutSeller", [
            genuineCopy(
              {
                ...base,
                evaluatedParty: `${EVALS.buyerAboutSeller.subject}?jurisdiction=GB`,
                requirementHash: EVALS.sellerAboutBuyer.requirement,
              },
              "evaluated-party-mismatch",
            ),
          ]),
        ),
      ).pair?.buyerAboutSeller,
    ).toEqual({ for: EVALS.buyerAboutSeller, state: "refused", why: "record-wrong-subject" });
    // line 7 requirement vs bundleHash (record-other-requirement beats record-other-presentation)
    expect(
      decidePair(
        withSide(
          "buyerAboutSeller",
          fetchedSide("buyerAboutSeller", [
            genuineCopy(
              {
                ...base,
                requirementHash: EVALS.sellerAboutBuyer.requirement,
                bundleHash: "4".repeat(64),
              },
              "requirement-hash-mismatch",
            ),
          ]),
        ),
      ).pair?.buyerAboutSeller,
    ).toEqual({ for: EVALS.buyerAboutSeller, state: "refused", why: "record-other-requirement" });
    // line 7 bundleHash vs line 8 invalid check (record-other-presentation beats unavailable)
    expect(
      decidePair(
        withSide(
          "buyerAboutSeller",
          fetchedSide("buyerAboutSeller", [
            genuineCopy(
              { ...base, bundleHash: "4".repeat(64) },
              "bundle-hash-mismatch",
              "invalid",
              makeReceipt(base, { contentHash: "4".repeat(64) }),
            ),
          ]),
        ),
      ).pair?.buyerAboutSeller,
    ).toEqual({ for: EVALS.buyerAboutSeller, state: "refused", why: "record-other-presentation" });
    // line 8 non-valid check vs line 10 receipt-wrong (unavailable beats receipt-wrong)
    expect(
      decidePair(
        withSide(
          "buyerAboutSeller",
          fetchedSide("buyerAboutSeller", [
            genuineCopy(
              base as unknown as Record<string, unknown>,
              "aggregation-mismatch",
              "invalid",
              makeReceipt(base, { contentHash: "4".repeat(64) }),
            ),
          ]),
        ),
      ).pair?.buyerAboutSeller,
    ).toEqual({ for: EVALS.buyerAboutSeller, state: "unavailable" });
    // line 2 undecided beats line 10 receipt-wrong
    expect(
      decidePair(
        withSide(
          "buyerAboutSeller",
          fetchedSide("buyerAboutSeller", [
            validCopy(base, makeReceipt(base, { contentHash: "4".repeat(64) })),
            validCopy(decisionRecord("buyerAboutSeller", "pass", { generatedAt: 600_001 }), null),
          ]),
        ),
      ).pair?.buyerAboutSeller,
    ).toEqual({ for: EVALS.buyerAboutSeller, state: "undecided" });
    // Check 4 wrong-presenter beats Check 5 requirement mismatch
    expect(
      decidePair(
        withSide(
          "buyerAboutSeller",
          fetchedSide(
            "buyerAboutSeller",
            [
              genuineCopy(
                { ...base, requirementHash: EVALS.sellerAboutBuyer.requirement },
                "requirement-hash-mismatch",
              ),
            ],
            {
              for: EVALS.buyerAboutSeller,
              challenge: "ch",
              bundle: strangerBundle("buyerAboutSeller"),
            },
          ),
        ),
      ).pair?.buyerAboutSeller,
    ).toEqual({ for: EVALS.buyerAboutSeller, state: "refused", why: "control-failed" });
  });

  it("throws TypeError when session, requirements or time is not an object", () => {
    const q = makeQuestion();
    expect(() => decidePair({ ...q, session: null as unknown as PairQuestion["session"] })).toThrow(TypeError);
    expect(() => decidePair({ ...q, requirements: null as unknown as PairQuestion["requirements"] })).toThrow(TypeError);
    expect(() => decidePair({ ...q, time: null as unknown as PairQuestion["time"] })).toThrow(TypeError);
  });

  it("never mutates a frozen question and rejects non-integer deadlines", () => {
    const frozen = deepFreezeValue(makeQuestion());
    const decision = decidePair(frozen);
    expect(decision.job).toBe("goes-on");
    for (const badDeadline of ["2000000", Infinity, Number.NaN, 0.5, undefined]) {
      const late = decidePair({ ...makeQuestion(), deadline: badDeadline as unknown as number });
      expect(late.job).toBe("ends-if-unpaid");
      expect(late.mutual).toBeNull();
    }
  });

  it("rejects partial sides and recorded results at compile time", () => {
    const onlyBuyer: PairQuestion = {
      session: SESSION,
      requirements: REQUIREMENTS,
      // @ts-expect-error both directions are required
      sides: { buyerAboutSeller: passSide("buyerAboutSeller") },
      time: DEFAULT_TIME,
      deadline: JOB_DEADLINE,
    };
    expect(onlyBuyer.sides.buyerAboutSeller.state).toBe("fetched");

    // @ts-expect-error a finished recorded result is not accepted as a side
    const recordedSide: OneSide = expectedPassed("buyerAboutSeller") satisfies DirectedResult;
    expect(recordedSide.state).toBe("recorded");
  });
});

it("decides the signed examples and every pair of results from both sides", () => {
  const matrix = JSON.parse(readFileSync(
    new URL("../../conformance/directedVet/matrix.json", import.meta.url), "utf8",
  )) as Matrix;
  const records = recordsOf(matrix, HANDOFFS.records);
  const parties = { buyer: BUYER, seller: SELLER, stranger: STRANGER };
  const examples = new Set([
    "each-side-signs-about-the-other", "buyer-record-offered-as-sellers", "seller-signs-about-itself",
    "buyer-record-delivered-by-seller", "right-signer-wrong-writer", "record-signed-by-separate-orchestrator",
    "orchestrator-is-also-seller", "buyer-and-seller-same-claim", "requirements-swapped",
    "one-side-passes-other-fails", "other-record-unreadable", "two-records-for-one-direction", "one-unclear-record",
  ]);
  const runs = runsOf(matrix).filter((run) => run.case === null || examples.has(run.case));
  expect(new Set(runs.map((run) => run.case))).toEqual(new Set([...examples, null]));
  expect(runs.filter((run) => run.case === null)).toHaveLength(2 * Object.keys(matrix.rows).length ** 2);

  function question(run: Run): PairQuestion {
    const own = run.view === "buyer" ? "buyerAboutSeller" : "sellerAboutBuyer";
    const requirements = run.buyerAsks === "lei" ? { ...REQUIREMENTS, buyerAboutSeller: LEI_ASKED } : REQUIREMENTS;
    const session = run.session === "separate orchestrator"
      ? { ...SESSION, parties: { ...SESSION.parties, orchestrator: STRANGER } } : SESSION;
    if (run.session === "one party") {
      return makeQuestion({ session: { ...SESSION, parties: { ...SESSION.parties, buyer: SELLER } } });
    }
    const expected = expectedEvaluations(session, requirements);
    if (!expected.ok) throw new Error(expected.refusal);
    const { evaluations } = expected;
    function copy(name: string): RecordCopy {
      const record = records[name]!;
      for (const event of run.events) {
        if ("receipt" in event && event.receipt === name) {
          return validCopy(record, makeReceipt(record, {
            writer: parties[event.writer], state: event.counts ? "included" : "submitted",
          }));
        }
      }
      return validCopy(record, null);
    }
    function side(direction: Direction): OneSide {
      const evaluation = evaluations[direction];
      const copies: RecordCopy[] = [];
      for (const event of run.events) {
        if ("unreadable" in event && event.unreadable === direction) return { state: "unavailable", for: evaluation };
        if ("answer" in event && direction === own && event.answer === "check-lost") {
          return { state: "refused", why: event.answer, for: evaluation };
        }
        if ("check" in event && direction === own) copies.push(copy(event.check));
        if ("arrives" in event && event.for === direction) {
          copies.push(event.signature === "missing" || event.signature === "damaged"
            ? unprovenCopy("record-signature") : copy(event.arrives));
        }
      }
      return fetchedSide(direction, copies, { for: evaluation, challenge: "example", bundle: BUNDLES[direction] });
    }
    return makeQuestion({
      session, requirements, buyerAboutSeller: side("buyerAboutSeller"), sellerAboutBuyer: side("sellerAboutBuyer"),
    });
  }

  for (const run of runs) {
    const decision = decidePair(question(run));
    const wanted = run.expect;
    expect(decision.refusal, run.title).toBe(wanted.stopped ?? null);
    if (decision.pair === null) {
      expect(decision.mutual, run.title).toBeNull();
      continue;
    }
    const results = [decision.pair.buyerAboutSeller, decision.pair.sellerAboutBuyer];
    expect(results.map(resultKind), run.title).toEqual(wanted.kinds);
    expect(decision.job, run.title).toBe(wanted.job);
    if (wanted.gate) expect(decision.mutual, run.title).toEqual(wanted.gate === "open" ? decision.pair : null);
    if (wanted.why) expect(results.map((r) => r.state === "refused" ? r.why : null), run.title).toEqual(wanted.why);
    if (wanted.by) {
      expect(results.map((r) => r.state === "recorded" ? r.record.signature.signer : null), run.title)
        .toEqual(wanted.by.map((party) => party === null ? null : parties[party]));
    }
  }
});

it("keeps both passes when the two receipts arrive before, at or after the deadline", () => {
  for (const offset of [-1, 0, 1]) {
    const now = JOB_DEADLINE + offset;
    const arrival = (direction: Direction) => {
      const record = BASE_RECORDS[direction];
      return fetchedSide(direction, [validCopy(record, makeReceipt(record, { observedAt: now }))]);
    };
    const decision = decidePair(makeQuestion({
      buyerAboutSeller: arrival("buyerAboutSeller"),
      sellerAboutBuyer: arrival("sellerAboutBuyer"),
      time: { now, uncertainty: 0 },
    }));
    const passes = {
      buyerAboutSeller: expectedPassed("buyerAboutSeller"),
      sellerAboutBuyer: expectedPassed("sellerAboutBuyer"),
    };
    expect(decision.pair, String(offset)).toEqual(passes);
    expect(decision.job, String(offset)).toBe(offset === -1 ? "goes-on" : "ends-if-unpaid");
    expect(decision.mutual, String(offset)).toEqual(offset === -1 ? passes : null);
  }
});
