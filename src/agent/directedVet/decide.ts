import type {
  AnchorReceipt,
  AttestationRef,
  BundleRequirement,
  CompositeVerificationRecord,
  IdentityBundle,
} from "../../artifacts/types.js";
import {
  isAnchorReceipt,
  isCompositeVerificationRecord,
  isIdentityBundle,
} from "../../artifacts/validators.js";
import { canonicalize, contentHash } from "../../canonical/index.js";
import { identityBundleHash } from "../../identity/bundle.js";
import { sameCanonicalClaimIdentity } from "../../identity/claimReference.js";
import {
  DIRECTIONS,
  expectedEvaluations,
  isInTime,
  presentedRefusal,
  type BothDirections,
  type Direction,
  type Evaluation,
  type ExpectationRefusal,
  type JobEffect,
  type PresentationSession,
  type Presented,
  type TimeReading,
} from "../../identity/presentationContract.js";
import { isRecord } from "../../internal/isRecord.js";
import { array, is, literal, object, refine, string } from "../../internal/schema.js";
import type { StrictCompositeVerification } from "../compositeVerification.js";
import { partyVetCompositeAddress } from "../partyVetPlan.js";
import {
  checkedBy,
  readDirectedPair,
  recordRefusal,
  resultRule,
  type Checked,
  type DirectedPair,
  type DirectedResult,
  type Mutual,
  type PairRefusal,
  type RecordedResult,
} from "./contract.js";

/** One copy of a record, from our own store, the other party or the chain. */
export interface RecordCopy {
  /** What `verifyCompositeVerificationRecord` answered for this copy. With `valid` the record is read from here. */
  readonly verification: StrictCompositeVerification;
  /**
   * The copy itself, when that answer was not `valid` and `verifyComponentSignature` still found its signature
   * good. Only its names and its content are read. Null in every other case.
   */
  readonly signed: Readonly<Record<string, unknown>> | null;
  /** The receipt of its write, once the proof in that receipt was checked. Null when there is none. */
  readonly receipt: Readonly<AnchorReceipt> | null;
}

/** A direction whose record was fetched, with every copy that is known. */
export interface FetchedRecords {
  readonly state: "fetched";
  /** What the subject presented: the answer we accepted, or the answer we sent. Null while it cannot be read. */
  readonly presented: Presented | null;
  readonly copies: readonly RecordCopy[];
}

/** What is known about one direction. A finished result is not taken: its copies are checked again. */
export type OneSide = Exclude<DirectedResult, RecordedResult> | FetchedRecords;

export interface PairQuestion {
  readonly session: PresentationSession;
  readonly requirements: BothDirections<Readonly<BundleRequirement>>;
  readonly sides: BothDirections<OneSide>;
  readonly time: TimeReading;
  /** When the unpaid job ends, in milliseconds. */
  readonly deadline: number;
}

/**
 * `mutual` is the only thing that lets a job take a step it cannot take back.
 * With a `refusal` the question itself was wrong, and nothing was decided about either party.
 */
export type PairDecision = {
  /** `held` comes only with a `refusal`: the question was wrong, and nothing was decided. */
  readonly job: JobEffect | "waits" | "held";
  readonly mutual: Mutual | null;
} & (
  | { readonly refusal: null; readonly pair: DirectedPair }
  | {
      readonly refusal: ExpectationRefusal | PairRefusal;
      readonly direction: Direction | null;
      readonly pair: null;
    }
);

type Effect = JobEffect | "waits";

const EFFECT_RANK: Readonly<Record<Effect, number>> = {
  "goes-on": 0,
  waits: 1,
  "ends-if-unpaid": 2,
};

const FAILED_WRITE_STATES: ReadonlySet<AnchorReceipt["state"]> = new Set([
  "rejected",
  "dropped",
  "replaced",
  "expired",
  "reorged",
]);

function hasCanonicalForm(value: unknown): boolean {
  try {
    canonicalize(value);
    return true;
  } catch {
    return false;
  }
}

function isSignedCopy(value: unknown): value is Readonly<Record<string, unknown>> {
  if (!isRecord(value) || !isRecord(value.signature) || typeof value.signature.signer !== "string") {
    return false;
  }
  try {
    canonicalize(value);
    contentHash(value);
    return true;
  } catch {
    return false;
  }
}

const exactEvaluationSchema = object({
  session: refine(isRecord),
  evaluator: string(),
  subject: string(),
  requirement: string(),
});

const evaluationSchema = refine(
  (value): value is Evaluation => is(exactEvaluationSchema, value) && hasCanonicalForm(value),
);

const presentedSchema = object({
  for: evaluationSchema,
  challenge: string(),
  bundle: refine(
    (value): value is IdentityBundle => isIdentityBundle(value) && hasCanonicalForm(value),
  ),
});

const verificationSchema = refine(
  (value): value is StrictCompositeVerification =>
    isRecord(value) &&
    (value.status === "invalid" ||
      value.status === "unresolved" ||
      (value.status === "valid" &&
        isCompositeVerificationRecord(value.record) &&
        hasCanonicalForm(value.record))),
);

const copySchema = object({
  verification: verificationSchema,
  signed: refine(
    (value): value is Readonly<Record<string, unknown>> | null =>
      value === null || isSignedCopy(value),
  ),
  receipt: refine(
    (value): value is Readonly<AnchorReceipt> | null =>
      value === null || (isAnchorReceipt(value) && hasCanonicalForm(value)),
  ),
});

const fetchedSchema = object({
  state: literal("fetched"),
  presented: refine(
    (value): value is Presented | null => value === null || is(presentedSchema, value),
  ),
  copies: array(copySchema),
});

interface ProvenCopy {
  readonly copy: RecordCopy;
  readonly record: Readonly<Record<string, unknown>>;
  readonly hash: string;
}

function copyRecord(copy: RecordCopy): Readonly<Record<string, unknown>> | null {
  if (copy.verification.status === "valid") return copy.verification.record as unknown as Record<string, unknown>;
  return copy.signed;
}

function isProven(record: Readonly<Record<string, unknown>>, evaluation: Evaluation): boolean {
  if (!isRecord(record.signature) || typeof record.signature.signer !== "string") return false;
  return (
    sameCanonicalClaimIdentity(record.signature.signer, evaluation.evaluator) &&
    record.jobId === evaluation.session.job &&
    sameCanonicalClaimIdentity(record.evaluatedParty, evaluation.subject)
  );
}

function stateRank(state: AnchorReceipt["state"]): number {
  if (state === "finalized") return 2;
  if (state === "included") return 1;
  return 0;
}

function countedEvaluatorReceipts(
  copies: readonly ProvenCopy[],
  evaluator: string,
): AnchorReceipt[] {
  const byWrite = new Map<string, AnchorReceipt[]>();
  for (const { copy } of copies) {
    const receipt = copy.receipt;
    if (receipt === null || !sameCanonicalClaimIdentity(receipt.writer, evaluator)) continue;
    const key = canonicalize([receipt.nativeAddress, receipt.transactionRef]);
    const list = byWrite.get(key);
    if (list === undefined) byWrite.set(key, [receipt]);
    else list.push(receipt);
  }
  const counted: AnchorReceipt[] = [];
  for (const group of byWrite.values()) {
    if (group.some((receipt) => FAILED_WRITE_STATES.has(receipt.state))) continue;
    let best = 0;
    const candidates: AnchorReceipt[] = [];
    for (const receipt of group) {
      if (receipt.observationDisposition !== "established") continue;
      const rank = stateRank(receipt.state);
      if (rank === 0) continue;
      if (rank > best) {
        best = rank;
        candidates.length = 0;
        candidates.push(receipt);
      } else if (rank === best) {
        candidates.push(receipt);
      }
    }
    counted.push(...candidates);
  }
  return counted;
}

function decideFetched(
  side: FetchedRecords,
  evaluation: Evaluation,
  checked: Checked,
): DirectedResult {
  if (side.copies.length === 0) {
    return { for: evaluation, state: "absent" };
  }
  const proven: ProvenCopy[] = [];
  const hashes = new Set<string>();
  for (const copy of side.copies) {
    const record = copyRecord(copy);
    if (record === null || !isProven(record, evaluation)) continue;
    const hash = contentHash(record as Record<string, unknown>);
    proven.push({ copy, record, hash });
    hashes.add(hash);
  }
  if (hashes.size > 1) {
    return { for: evaluation, state: "undecided" };
  }
  if (side.presented === null) {
    return { for: evaluation, state: "unavailable" };
  }
  const presentationRefusal = presentedRefusal(side.presented, evaluation);
  if (presentationRefusal === "other-evaluation") {
    return { for: evaluation, state: "refused", why: "record-other-presentation" };
  }
  if (presentationRefusal === "wrong-presenter") {
    return { for: evaluation, state: "refused", why: "control-failed" };
  }
  const first = proven[0];
  if (first === undefined) {
    return { for: evaluation, state: "unavailable" };
  }
  const mismatch = recordRefusal(first.record as unknown as Readonly<CompositeVerificationRecord>, evaluation);
  if (mismatch !== null) {
    return { for: evaluation, state: "refused", why: mismatch };
  }
  if (first.record.bundleHash !== identityBundleHash(side.presented.bundle)) {
    return { for: evaluation, state: "refused", why: "record-other-presentation" };
  }
  const validEntry = proven.find((entry) => entry.copy.verification.status === "valid");
  if (validEntry === undefined || validEntry.copy.verification.status !== "valid") {
    return { for: evaluation, state: "unavailable" };
  }
  const record = validEntry.copy.verification.record;
  const address = partyVetCompositeAddress(record.jobId, record.evaluatedParty);
  const receipts = countedEvaluatorReceipts(proven, evaluation.evaluator);
  const fits = receipts.some(
    (receipt) => receipt.contentHash === validEntry.hash && receipt.logicalAddress === address,
  );
  if (fits) {
    const receipt: AttestationRef = {
      anchor: { kind: "storage-program", locator: address },
      contentHash: validEntry.hash,
      signer: record.signature.signer,
    };
    return { for: evaluation, state: "recorded", record, checked, receipt };
  }
  if (receipts.length > 0) {
    return { for: evaluation, state: "refused", why: "receipt-wrong" };
  }
  return { for: evaluation, state: "recorded", record, checked, receipt: null };
}

function ownSide(sides: Record<string, unknown>, direction: Direction): unknown {
  return Object.hasOwn(sides, direction) ? sides[direction] : undefined;
}

function isFetchedTag(value: unknown): value is FetchedRecords {
  return isRecord(value) && value.state === "fetched";
}

function refuseQuestion(
  refusal: ExpectationRefusal | PairRefusal,
  direction: Direction | null,
  time: TimeReading,
  deadline: number,
): PairDecision {
  return {
    job: isInTime(time, deadline) ? "held" : "ends-if-unpaid",
    mutual: null,
    refusal,
    direction,
    pair: null,
  };
}

function snapshotSides(sides: Record<string, unknown>): Record<string, unknown> {
  const copied = Object.create(null) as Record<PropertyKey, PropertyDescriptor>;
  for (const key of Reflect.ownKeys(sides)) {
    const descriptor = Object.getOwnPropertyDescriptor(sides, key);
    if (descriptor === undefined) continue;
    copied[key] =
      "get" in descriptor || "set" in descriptor
        ? {
            value: (sides as Record<PropertyKey, unknown>)[key],
            enumerable: descriptor.enumerable ?? false,
            configurable: true,
            writable: true,
          }
        : descriptor;
  }
  return Object.defineProperties({}, copied) as Record<string, unknown>;
}

/**
 * Decides from both checks together whether an unpaid job may go on. Ask it again right before every
 * step that cannot be taken back. It reads no clock, store or network and signs nothing.
 */
export function decidePair(question: PairQuestion): PairDecision {
  if (
    !isRecord(question) ||
    !isRecord(question.session) ||
    !isRecord(question.requirements) ||
    !isRecord(question.time)
  ) {
    throw new TypeError("decidePair requires session, requirements and time objects");
  }
  const expected = expectedEvaluations(question.session, question.requirements);
  if (!expected.ok) {
    return refuseQuestion(expected.refusal, null, question.time, question.deadline);
  }
  const { evaluations } = expected;
  const rawSides: unknown = isRecord(question.sides)
    ? snapshotSides(question.sides)
    : question.sides;
  let normalizedSides: unknown = rawSides;
  if (isRecord(rawSides)) {
    for (const direction of DIRECTIONS) {
      const side = ownSide(rawSides, direction);
      if (isRecord(side) && side.state === "recorded") {
        return refuseQuestion("unknown-state", direction, question.time, question.deadline);
      }
    }
    for (const direction of DIRECTIONS) {
      const side = ownSide(rawSides, direction);
      if (isFetchedTag(side) && !is(fetchedSchema, side)) {
        return refuseQuestion("result-malformed", direction, question.time, question.deadline);
      }
    }
    const descriptors = Object.getOwnPropertyDescriptors(rawSides);
    for (const direction of DIRECTIONS) {
      if (isFetchedTag(ownSide(rawSides, direction))) {
        descriptors[direction] = {
          value: { for: evaluations[direction], state: "absent" },
          enumerable: true,
          configurable: true,
          writable: true,
        };
      }
    }
    normalizedSides = Object.defineProperties({}, descriptors);
  }
  const checked = readDirectedPair(normalizedSides, evaluations, question.requirements);
  if (!checked.ok) {
    return refuseQuestion(checked.refusal, checked.direction, question.time, question.deadline);
  }
  const judge = (direction: Direction): DirectedResult => {
    const side = ownSide(rawSides as Record<string, unknown>, direction);
    if (isFetchedTag(side)) {
      return decideFetched(side, evaluations[direction], checkedBy(question.requirements[direction]));
    }
    return checked.pair[direction];
  };
  const pair: DirectedPair = {
    buyerAboutSeller: judge("buyerAboutSeller"),
    sellerAboutBuyer: judge("sellerAboutBuyer"),
  };
  const buyerRule = resultRule(pair.buyerAboutSeller);
  const sellerRule = resultRule(pair.sellerAboutBuyer);
  const combined =
    EFFECT_RANK[buyerRule.job] >= EFFECT_RANK[sellerRule.job] ? buyerRule.job : sellerRule.job;
  const inTime = isInTime(question.time, question.deadline);
  const job: Effect = inTime ? combined : "ends-if-unpaid";
  const mutual: Mutual | null =
    inTime && buyerRule.gate === "open" && sellerRule.gate === "open" ? (pair as Mutual) : null;
  return { job, mutual, refusal: null, pair };
}
