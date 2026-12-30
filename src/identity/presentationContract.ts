import type { BundleRequirement, IdentityBundle } from "../artifacts/types.js";
import { isBundleRequirement } from "../artifacts/validators.js";
import { canonicalize, sha256Hex } from "../canonical/index.js";
import { deepFreeze } from "../internal/deepFreeze.js";
import {
  isCanonicalClaimReference,
  sameCanonicalClaimIdentity,
} from "./claimReference.js";

/** One value for each direction of a job. Both are always present, also when they look the same. */
export interface BothDirections<T> {
  readonly buyerAboutSeller: T;
  readonly sellerAboutBuyer: T;
}

export type Direction = keyof BothDirections<unknown>;

export const DIRECTIONS: readonly ["buyerAboutSeller", "sellerAboutBuyer"] =
  Object.freeze(["buyerAboutSeller", "sellerAboutBuyer"] as const);

/** What is read here from the authenticated session. A session may carry more; its digest covers all of it. */
export interface PresentationSession {
  readonly job: string;
  readonly parties: Readonly<{ buyer: string; seller: string }>;
}

/** Who checks whom, in which session, against which requirement. The evaluator also issues the challenge. */
export interface Evaluation {
  readonly session: PresentationSession;
  readonly evaluator: string;
  readonly subject: string;
  readonly requirement: string;
}

/** A trusted clock reading in milliseconds, and how far it may be wrong in either direction. */
export interface TimeReading {
  readonly now: number;
  readonly uncertainty: number;
}

export interface Challenge {
  readonly for: Evaluation;
  readonly nonce: string;
  readonly until: number;
}

export type ChallengeState = "issued" | "attempted" | "accepted" | "failed";

export interface ChallengeRecord {
  readonly challenge: Challenge;
  readonly state: ChallengeState;
}

/** `sender` is the party its transport authenticated, or null for nobody. `job` is the job the message names. `nonce` is `sessionNonce` of the signed bundle and never a value beside it; this file can't check that. */
export interface ChallengeAnswer {
  readonly sender: string | null;
  readonly job: string;
  readonly nonce: string | undefined;
}

/** An accepted answer. Released only after the challenge is saved as `accepted`. */
export interface Presented {
  readonly for: Evaluation;
  readonly challenge: string;
  readonly bundle: Readonly<IdentityBundle>;
}

/** The only words for a presenter whose signature verified with the key in its own claim. */
export const CONTROL_PROVED = "control proved";

export type ExpectationRefusal =
  | "party-unreadable"
  | "same-party"
  | "requirement-missing";

/** They end a direction together with `ends-if-unpaid`, not with `goes-on`. */
export const ENDING_REFUSALS: readonly [
  "wrong-sender",
  "late",
  "unsupported-kind",
  "control-failed",
  "check-lost",
] = Object.freeze([
  "wrong-sender",
  "late",
  "unsupported-kind",
  "control-failed",
  "check-lost",
] as const);

export type EndingRefusal = (typeof ENDING_REFUSALS)[number];
export type AnswerRefusal = "no-issued-nonce" | "already-used" | EndingRefusal;
export type NewChallengeRefusal = "ends-after-job" | "already-ended";
export type ReplacementRefusal =
  | "already-answered"
  | "still-open"
  | "job-deadline-passed"
  | NewChallengeRefusal;
export type PresentedRefusal = "other-evaluation" | "wrong-presenter";
export type JobEffect = "goes-on" | "ends-if-unpaid";

export interface AnswerOutcome {
  readonly state: ChallengeState;
  readonly refusal: AnswerRefusal | null;
  readonly job: JobEffect;
}

export const CHECK_OUTCOMES: Readonly<
  Record<"proved" | "unsupported" | "failed" | "lost", AnswerOutcome>
> = deepFreeze({
  proved: { state: "accepted", refusal: null, job: "goes-on" },
  unsupported: {
    state: "failed",
    refusal: "unsupported-kind",
    job: "ends-if-unpaid",
  },
  failed: {
    state: "failed",
    refusal: "control-failed",
    job: "ends-if-unpaid",
  },
  lost: {
    state: "failed",
    refusal: "check-lost",
    job: "ends-if-unpaid",
  },
});

function hasValidTimeAndDeadline(time: TimeReading, deadline: number): boolean {
  return (
    Number.isSafeInteger(time.now) &&
    time.now >= 0 &&
    Number.isSafeInteger(time.uncertainty) &&
    time.uncertainty >= 0 &&
    Number.isSafeInteger(deadline)
  );
}

export function evaluationDigest(evaluation: Evaluation): string {
  return sha256Hex(canonicalize(evaluation));
}

export function challengeDigest(challenge: Challenge): string {
  return sha256Hex(canonicalize(challenge));
}

export function isInTime(time: TimeReading, deadline: number): boolean {
  if (!hasValidTimeAndDeadline(time, deadline)) return false;
  return BigInt(time.now) + BigInt(time.uncertainty) < BigInt(deadline);
}

export function hasPassed(time: TimeReading, deadline: number): boolean {
  if (!hasValidTimeAndDeadline(time, deadline)) return false;
  return BigInt(time.now) - BigInt(time.uncertainty) >= BigInt(deadline);
}

export function isUsedUp(state: ChallengeState): boolean {
  return state !== "issued";
}

/** Only `per-claim` is supported so far. The other kinds are valid presentations. */
export function isSupportedKind(bundle: Readonly<IdentityBundle>): boolean {
  return bundle.presentation.kind === "per-claim";
}

export function expectedEvaluations(
  session: PresentationSession,
  requirements: BothDirections<Readonly<BundleRequirement> | undefined>,
):
  | { readonly ok: true; readonly evaluations: BothDirections<Evaluation> }
  | { readonly ok: false; readonly refusal: ExpectationRefusal } {
  const { buyer, seller } = session.parties;
  if (
    !isCanonicalClaimReference(buyer) ||
    !isCanonicalClaimReference(seller)
  ) {
    return { ok: false, refusal: "party-unreadable" };
  }
  if (sameCanonicalClaimIdentity(buyer, seller)) {
    return { ok: false, refusal: "same-party" };
  }
  if (
    !isBundleRequirement(requirements.buyerAboutSeller) ||
    !isBundleRequirement(requirements.sellerAboutBuyer)
  ) {
    return { ok: false, refusal: "requirement-missing" };
  }
  return {
    ok: true,
    evaluations: {
      buyerAboutSeller: {
        session,
        evaluator: buyer,
        subject: seller,
        requirement: sha256Hex(canonicalize(requirements.buyerAboutSeller)),
      },
      sellerAboutBuyer: {
        session,
        evaluator: seller,
        subject: buyer,
        requirement: sha256Hex(canonicalize(requirements.sellerAboutBuyer)),
      },
    },
  };
}

/** `replaced` is true when a newer challenge of the same job and direction is saved. */
export function judgeAnswer(
  record: ChallengeRecord,
  answer: ChallengeAnswer,
  time: TimeReading,
  replaced: boolean,
): AnswerOutcome {
  if (
    answer.nonce !== record.challenge.nonce ||
    answer.job !== record.challenge.for.session.job
  ) {
    return { state: record.state, refusal: "no-issued-nonce", job: "goes-on" };
  }
  if (isUsedUp(record.state)) {
    return { state: record.state, refusal: "already-used", job: "goes-on" };
  }
  if (!sameCanonicalClaimIdentity(answer.sender, record.challenge.for.subject)) {
    return {
      state: "failed",
      refusal: "wrong-sender",
      job: replaced ? "goes-on" : "ends-if-unpaid",
    };
  }
  if (replaced || !isInTime(time, record.challenge.until)) {
    return {
      state: "failed",
      refusal: "late",
      job: replaced ? "goes-on" : "ends-if-unpaid",
    };
  }
  return { state: "attempted", refusal: null, job: "goes-on" };
}

/** For every new challenge, first or replacement. It is never shortened to fit. */
export function newChallengeRefusal(
  next: Pick<Challenge, "until">,
  time: TimeReading,
  jobDeadline: number,
): NewChallengeRefusal | null {
  if (
    !Number.isSafeInteger(next.until) ||
    !Number.isSafeInteger(jobDeadline) ||
    next.until > jobDeadline
  ) {
    return "ends-after-job";
  }
  return isInTime(time, next.until) ? null : "already-ended";
}

/** `records` holds every challenge this direction has had, oldest first. */
export function replacementRefusal(
  records: readonly [ChallengeRecord, ...ChallengeRecord[]],
  next: Pick<Challenge, "until">,
  time: TimeReading,
  jobDeadline: number,
): ReplacementRefusal | null {
  const newest = records[records.length - 1];
  if (newest === undefined || isUsedUp(newest.state)) {
    return "already-answered";
  }
  if (records.some((record) => !hasPassed(time, record.challenge.until))) {
    return "still-open";
  }
  if (!isInTime(time, jobDeadline)) {
    return "job-deadline-passed";
  }
  return newChallengeRefusal(next, time, jobDeadline);
}

export function presentedRefusal(
  presented: Presented,
  expected: Evaluation,
): PresentedRefusal | null {
  if (evaluationDigest(presented.for) !== evaluationDigest(expected)) {
    return "other-evaluation";
  }
  if (!sameCanonicalClaimIdentity(presented.bundle.presentedBy, expected.subject)) {
    return "wrong-presenter";
  }
  return null;
}
