import type {
  AttestationRef,
  BundleRequirement,
  CompositeVerificationRecord,
} from "../../artifacts/types.js";
import {
  isAttestationRef,
  isCompositeVerificationRecord,
} from "../../artifacts/validators.js";
import { sameCanonicalClaimIdentity } from "../../identity/claimReference.js";
import {
  DIRECTIONS,
  ENDING_REFUSALS,
  evaluationDigest,
  type BothDirections,
  type Direction,
  type EndingRefusal,
  type Evaluation,
  type JobEffect,
} from "../../identity/presentationContract.js";
import { deepFreeze } from "../../internal/deepFreeze.js";
import { isRecord } from "../../internal/isRecord.js";
import { is, literal, object, oneOf, refine, type Schema } from "../../internal/schema.js";

/** Why a record or its receipt is refused as the result of a direction. */
export const RECORD_REFUSALS: readonly [
  "record-other-job", "record-wrong-signer", "record-wrong-subject",
  "record-other-requirement", "record-other-presentation", "receipt-wrong",
] = Object.freeze([
  "record-other-job", "record-wrong-signer", "record-wrong-subject",
  "record-other-requirement", "record-other-presentation", "receipt-wrong",
] as const);
export type RecordRefusal = (typeof RECORD_REFUSALS)[number];

/** Whether the requirement asked for anything. An empty requirement checks nothing beyond control of the claim. */
export type Checked = "nothing" | "requirement";

/** The words a page shows for `checked`, on a line of their own beside "control proved". */
export const CHECKED_WORDS: Readonly<Record<Checked, string>> = Object.freeze({
  nothing: "nothing was checked",
  requirement: "checked against the requirement",
});

/** The evaluator finished its check and signed one record. `receipt` is null until the written record is proved. */
export interface RecordedResult {
  readonly for: Evaluation;
  readonly state: "recorded";
  readonly record: Readonly<CompositeVerificationRecord>;
  readonly checked: Checked;
  readonly receipt: Readonly<AttestationRef> | null;
}

/**
 * One direction. Only `recorded` can carry a record: a refusal before the check starts leaves none.
 * `failed-unsigned` is a finished failure whose record its evaluator has saved and will still sign.
 * `undecided` means that the evaluator signed two records that differ. Neither of them wins.
 */
export type DirectedResult =
  | RecordedResult
  | { readonly for: Evaluation; readonly state: "failed-unsigned" }
  | { readonly for: Evaluation; readonly state: "absent" }
  | {
      readonly for: Evaluation;
      readonly state: "refused";
      readonly why: EndingRefusal | RecordRefusal;
    }
  | { readonly for: Evaluation; readonly state: "undecided" }
  | { readonly for: Evaluation; readonly state: "unavailable" };

export type DirectedPair = BothDirections<DirectedResult>;

export type PassedResult = RecordedResult & {
  readonly record: { readonly overallDecision: "pass" };
  readonly receipt: Readonly<AttestationRef>;
};

/** Two proved passes. Only the gate function returns one. */
export type Mutual = BothDirections<PassedResult>;

/** The gate: a `Mutual` when both directions are `passed`, else null. The caller still keeps both results. */
export type ReadyToNegotiate = (pair: DirectedPair) => Mutual | null;

export type ResultKind =
  | "passed"
  | "passed-unproved"
  | "failed"
  | "indeterminate"
  | "error"
  | "absent"
  | "refused"
  | "unavailable";

export type PairRefusal =
  | "direction-missing"
  | "unknown-state"
  | "result-malformed"
  | "swapped-direction"
  | "other-evaluation"
  | "checked-mismatch"
  | RecordRefusal;

type Rule = Readonly<{ gate: "open" | "closed"; job: JobEffect | "waits" }>;

const RULES: Readonly<Record<ResultKind, Rule>> = deepFreeze({
  passed: { gate: "open", job: "goes-on" },
  "passed-unproved": { gate: "closed", job: "waits" },
  failed: { gate: "closed", job: "ends-if-unpaid" },
  indeterminate: { gate: "closed", job: "ends-if-unpaid" },
  error: { gate: "closed", job: "ends-if-unpaid" },
  absent: { gate: "closed", job: "waits" },
  refused: { gate: "closed", job: "ends-if-unpaid" },
  unavailable: { gate: "closed", job: "waits" },
});

const REFUSAL_REASONS: readonly (EndingRefusal | RecordRefusal)[] = [
  ...ENDING_REFUSALS,
  ...RECORD_REFUSALS,
];

const evaluationSchema = refine((value): value is Evaluation => {
  if (
    !isRecord(value) ||
    !isRecord(value.session) ||
    typeof value.evaluator !== "string" ||
    typeof value.subject !== "string" ||
    typeof value.requirement !== "string"
  ) {
    return false;
  }
  try {
    evaluationDigest(value as unknown as Evaluation);
    return true;
  } catch {
    return false;
  }
});

const simpleState = <
  const S extends "failed-unsigned" | "absent" | "undecided" | "unavailable",
>(
  state: S,
) => object({ for: evaluationSchema, state: literal(state) });

const RESULT_SCHEMAS = {
  recorded: object({
    for: evaluationSchema,
    state: literal("recorded"),
    record: refine(isCompositeVerificationRecord),
    checked: oneOf(["nothing", "requirement"] as const),
    receipt: refine(
      (value): value is Readonly<AttestationRef> | null =>
        value === null || isAttestationRef(value),
    ),
  }),
  "failed-unsigned": simpleState("failed-unsigned"),
  absent: simpleState("absent"),
  refused: object({
    for: evaluationSchema,
    state: literal("refused"),
    why: oneOf(REFUSAL_REASONS),
  }),
  undecided: simpleState("undecided"),
  unavailable: simpleState("unavailable"),
};

const RECORD_CHECKS: readonly {
  readonly refusal: RecordRefusal;
  readonly fails: (
    record: Readonly<CompositeVerificationRecord>,
    evaluation: Evaluation,
  ) => boolean;
}[] = [
  {
    refusal: "record-other-job",
    fails: (record, evaluation) => record.jobId !== evaluation.session.job,
  },
  {
    refusal: "record-wrong-signer",
    fails: (record, evaluation) =>
      !sameCanonicalClaimIdentity(record.signature.signer, evaluation.evaluator),
  },
  {
    refusal: "record-wrong-subject",
    fails: (record, evaluation) =>
      record.evaluatedParty !== evaluation.subject,
  },
  {
    refusal: "record-other-requirement",
    fails: (record, evaluation) =>
      record.requirementHash !== evaluation.requirement,
  },
];

export function resultKind(result: DirectedResult): ResultKind {
  if (result.state === "failed-unsigned") return "failed";
  if (result.state === "undecided") return "indeterminate";
  if (result.state !== "recorded") return result.state;
  if (result.record.overallDecision === "pass") {
    return isAttestationRef(result.receipt) ? "passed" : "passed-unproved";
  }
  if (result.record.overallDecision === "fail") return "failed";
  return result.record.overallDecision;
}

/**
 * What a result means for the gate and the unpaid job. Only `passed` opens the gate. Every other finished result
 * ends the unpaid job; a result that is not there yet makes it wait.
 */
export function resultRule(result: DirectedResult): Rule {
  return RULES[resultKind(result)];
}

export function checkedBy(requirement: Readonly<BundleRequirement>): Checked {
  if (
    requirement.required.length === 0 &&
    (requirement.oneOf === undefined || requirement.oneOf.length === 0) &&
    requirement.primaryClaimSelector === undefined
  ) {
    return "nothing";
  }
  return "requirement";
}

export function refusalFor(
  record: Readonly<CompositeVerificationRecord>,
  evaluation: Evaluation,
): RecordRefusal | null {
  for (const check of RECORD_CHECKS) {
    if (check.fails(record, evaluation)) return check.refusal;
  }
  return null;
}

function otherDirection(direction: Direction): Direction {
  return direction === "buyerAboutSeller"
    ? "sellerAboutBuyer"
    : "buyerAboutSeller";
}

function refuse(refusal: PairRefusal, direction: Direction) {
  return { ok: false as const, refusal, direction };
}

export function readDirectedPair(
  value: unknown,
  expected: BothDirections<Evaluation>,
  requirements: BothDirections<Readonly<BundleRequirement>>,
):
  | { readonly ok: true; readonly pair: DirectedPair }
  | { readonly ok: false; readonly refusal: PairRefusal; readonly direction: Direction } {
  if (!isRecord(value)) return refuse("direction-missing", "buyerAboutSeller");
  for (const direction of DIRECTIONS) {
    if (!Object.hasOwn(value, direction)) return refuse("direction-missing", direction);
  }
  for (const direction of DIRECTIONS) {
    const entry = value[direction];
    if (!isRecord(entry) || typeof entry.state !== "string" || !Object.hasOwn(RESULT_SCHEMAS, entry.state)) {
      return refuse("unknown-state", direction);
    }
  }
  if (Reflect.ownKeys(value).some((key) => key !== "buyerAboutSeller" && key !== "sellerAboutBuyer")) {
    return refuse("result-malformed", "buyerAboutSeller");
  }
  for (const direction of DIRECTIONS) {
    const entry = value[direction] as Record<string, unknown>;
    const schema: Schema<unknown> = RESULT_SCHEMAS[entry.state as DirectedResult["state"]];
    if (!is(schema, entry)) {
      return refuse("result-malformed", direction);
    }
  }
  const pair: DirectedPair = {
    buyerAboutSeller: value.buyerAboutSeller as DirectedResult,
    sellerAboutBuyer: value.sellerAboutBuyer as DirectedResult,
  };
  const expectedDigests: Record<Direction, string> = {
    buyerAboutSeller: evaluationDigest(expected.buyerAboutSeller),
    sellerAboutBuyer: evaluationDigest(expected.sellerAboutBuyer),
  };
  const actualDigests: Record<Direction, string> = {
    buyerAboutSeller: evaluationDigest(pair.buyerAboutSeller.for),
    sellerAboutBuyer: evaluationDigest(pair.sellerAboutBuyer.for),
  };
  for (const direction of DIRECTIONS) {
    const actual = actualDigests[direction];
    if (actual !== expectedDigests[direction] && actual !== expectedDigests[otherDirection(direction)]) {
      return refuse("other-evaluation", direction);
    }
  }
  for (const direction of DIRECTIONS) {
    if (actualDigests[direction] !== expectedDigests[direction]) {
      return refuse("swapped-direction", direction);
    }
  }
  for (const direction of DIRECTIONS) {
    const result = pair[direction];
    if (result.state === "recorded" && result.checked !== checkedBy(requirements[direction])) {
      return refuse("checked-mismatch", direction);
    }
  }
  for (const check of RECORD_CHECKS) {
    for (const direction of DIRECTIONS) {
      const result = pair[direction];
      if (result.state === "recorded" && check.fails(result.record, expected[direction])) {
        return refuse(check.refusal, direction);
      }
    }
  }
  return { ok: true, pair };
}
