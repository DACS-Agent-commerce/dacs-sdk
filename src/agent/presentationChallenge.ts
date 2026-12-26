import {
  CHECK_OUTCOMES,
  challengeDigest,
  evaluationDigest,
  isInTime,
  isUsedUp,
  judgeAnswer,
  newChallengeRefusal,
  replacementRefusal,
  type AnswerOutcome,
  type AnswerRefusal,
  type Challenge,
  type ChallengeRecord,
  type ChallengeState,
  type EndingRefusal,
  type Evaluation,
  type ReplacementRefusal,
  type TimeReading,
} from "../identity/presentationContract.js";

/** The job as the issuer's own purchase record has it, read in the same commit as its challenges. */
export type JobStanding = "unpaid" | "may-be-paid" | "ended";

/** Why a challenge ended without a good answer. */
export type ClosedWhy = EndingRefusal | "job-stopped";

/** One challenge as its issuer saves it. */
export interface SavedChallenge extends ChallengeRecord {
  /** The request it was issued for. One request never gets a second challenge. */
  readonly request: string;
  /** The one check that may finish it. Set only while the state is `attempted`. */
  readonly owner: string | null;
  /** Set only when the state is `failed`. */
  readonly why: ClosedWhy | null;
}

/** Every challenge one party has issued for one job, oldest first. */
export interface ChallengeHistory {
  readonly job: JobStanding;
  /** When the unpaid job ends, in milliseconds. */
  readonly deadline: number;
  readonly challenges: readonly SavedChallenge[];
}

/** `nonce` is fresh from the issuer's random source. `lifetime` is in milliseconds. */
export interface ChallengeAsk {
  readonly request: string;
  readonly evaluation: Evaluation;
  readonly nonce: string;
  readonly lifetime: number;
}

export type AskRefusal = "job-closed" | "other-evaluation" | "request-used" | ReplacementRefusal;

/** `save` is the new row, or null when the saved challenge is given again. */
export type AskDecision =
  | { readonly refusal: AskRefusal; readonly challenge: null; readonly save: null }
  | { readonly refusal: null; readonly challenge: Challenge; readonly save: SavedChallenge | null };

/** `job` is the job the message names. `sender` is the party its transport authenticated. `owner` is a new name for the check that may follow. `nonce` is `sessionNonce` of the signed bundle and never a value beside it; this file can't check that. */
export interface ChallengeMessage {
  readonly job: string;
  readonly sender: string;
  readonly nonce: string | undefined;
  readonly owner: string;
}

/** One change of one saved challenge. It applies only while that row still has `from` and `fromOwner`. */
export interface ChallengeChange {
  readonly challenge: string;
  readonly from: ChallengeState;
  readonly fromOwner: string | null;
  readonly to: ChallengeState;
  readonly owner: string | null;
  readonly why: ClosedWhy | null;
}

/** `changes` and the end of the job are saved in one commit, or not at all. */
export interface MessageDecision {
  readonly refusal: AnswerRefusal | "job-closed" | "check-superseded" | null;
  readonly changes: readonly ChallengeChange[];
  readonly endsJob: boolean;
}

const refuseAsk = (refusal: AskRefusal): AskDecision => ({ refusal, challenge: null, save: null });
const unchanged = (refusal: MessageDecision["refusal"]): MessageDecision => ({ refusal, changes: [], endsJob: false });

function hasNonce(nonce: unknown): nonce is string {
  return typeof nonce === "string" && nonce.length > 0;
}

function changeTo(saved: SavedChallenge, to: ChallengeState, owner: string | null, why: ClosedWhy | null): ChallengeChange {
  return { challenge: challengeDigest(saved.challenge), from: saved.state, fromOwner: saved.owner, to, owner, why };
}

/** The changes that close every unfinished challenge. They belong in the commit that ends the job. */
export function closeOpenChallenges(history: ChallengeHistory): readonly ChallengeChange[] {
  return history.challenges
    .filter((saved) => saved.state === "issued" || saved.state === "attempted")
    .map((saved) => changeTo(saved, "failed", null, "job-stopped"));
}

/** Decides a request for a challenge. A request that is new while challenges exist asks to replace the newest. */
export function decideAsk(history: ChallengeHistory, ask: ChallengeAsk, time: TimeReading): AskDecision {
  const { challenges, deadline } = history;
  if (history.job !== "unpaid") return refuseAsk("job-closed");
  const evaluation = evaluationDigest(ask.evaluation);
  if (challenges.some((saved) => evaluationDigest(saved.challenge.for) !== evaluation)) return refuseAsk("other-evaluation");
  const challenge: Challenge = { for: ask.evaluation, nonce: ask.nonce, until: time.now + ask.lifetime };
  const [oldest, ...later] = challenges;
  const barred = oldest
    ? replacementRefusal([oldest, ...later], challenge, time, deadline)
    : isInTime(time, deadline) ? newChallengeRefusal(challenge, time, deadline) : "job-deadline-passed";
  const known = challenges.find((saved) => saved.request === ask.request);
  if (known && barred !== "already-answered") {
    const live = known === challenges[challenges.length - 1] && isInTime(time, known.challenge.until);
    return live ? { refusal: null, challenge: known.challenge, save: null } : refuseAsk("request-used");
  }
  if (barred) return refuseAsk(barred);
  return { refusal: null, challenge, save: { challenge, state: "issued", request: ask.request, owner: null, why: null } };
}

function settle(history: ChallengeHistory, saved: SavedChallenge, outcome: AnswerOutcome, owner: string | null): MessageDecision {
  const why = outcome.state === "failed" ? (outcome.refusal as EndingRefusal) : null;
  const own = changeTo(saved, outcome.state, owner, why);
  const endsJob = outcome.job === "ends-if-unpaid" && history.job === "unpaid";
  const others = endsJob ? closeOpenChallenges(history).filter((change) => change.challenge !== own.challenge) : [];
  return { refusal: outcome.refusal, changes: [own, ...others], endsJob };
}

/** Decides one message. `history` belongs to the challenge that has the message's nonce, or is null when none has it. `message.nonce` is `sessionNonce` of the signed bundle and never a value beside it; this file can't check that. */
export function decideAnswer(history: ChallengeHistory | null, message: ChallengeMessage, time: TimeReading): MessageDecision {
  if (!history || !hasNonce(message.nonce)) return unchanged("no-issued-nonce");
  const saved = history.challenges.find(({ challenge }) => hasNonce(challenge.nonce) && challenge.nonce === message.nonce);
  if (!saved) return unchanged("no-issued-nonce");
  // An answer to a replaced challenge, late or from somebody else, ends nothing but that challenge.
  const replaced = saved !== history.challenges[history.challenges.length - 1];
  const outcome = judgeAnswer(saved, message, time, replaced);
  // A repeat after a kind that is not supported gets that same refusal.
  if (outcome.refusal === "already-used" && saved.why === "unsupported-kind") return unchanged(saved.why);
  if (outcome.state === saved.state) return unchanged(outcome.refusal);
  if (history.job === "ended") return { refusal: "job-closed", changes: closeOpenChallenges(history), endsJob: false };
  return settle(history, saved, outcome, outcome.state === "attempted" ? message.owner : null);
}

/** Decides what the end of a check does. Only the check that owns the challenge can finish it (`CHECK_OUTCOMES.proved` applies only to `attempted`). */
export function decideCheck(history: ChallengeHistory, check: { readonly owner: string; readonly outcome: keyof typeof CHECK_OUTCOMES }): MessageDecision {
  const saved = history.challenges.find(({ state, owner }) => state === "attempted" && owner === check.owner);
  if (!saved) return unchanged("check-superseded");
  if (history.job === "ended") return { refusal: "job-closed", changes: closeOpenChallenges(history), endsJob: false };
  return settle(history, saved, CHECK_OUTCOMES[check.outcome], null);
}

/** The challenge whose good answer stands for this job, or null. */
export function acceptedChallenge(history: ChallengeHistory): SavedChallenge | null {
  return history.job === "ended" ? null : history.challenges.find(({ state }) => state === "accepted") ?? null;
}

/** Whether a bundle that carries this nonce may leave the two parties. An unknown nonce counts as open. */
export function nonceIsUsedUp(history: ChallengeHistory | null, nonce: string): boolean {
  if (!hasNonce(nonce)) return false;
  return history?.challenges.some(
    (saved) => hasNonce(saved.challenge.nonce) && saved.challenge.nonce === nonce && isUsedUp(saved.state),
  ) ?? false;
}
