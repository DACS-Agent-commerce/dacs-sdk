import { types as nodeTypes } from "node:util";

import { phaseOneWire } from "../wire/revision.js";
import type { VerificationDecision } from "../artifacts/types.js";
import { canonicalize } from "../canonical/jcs.js";
import { snapshotCanonicalJson, snapshotCanonicalJsonRead } from "../canonical/snapshot.js";
import { sameCanonicalClaimIdentity } from "../identity/claimReference.js";
import { parseDemosAgentClaimReference } from "../identity/demos.js";
import { deepFreeze } from "../internal/deepFreeze.js";
import type { ChannelMessageAdmissionFailure } from "./channel.js";
import { negotiationChannelId } from "./negotiationId.js";
import {
  readNegotiationEnvelope,
  readMessage,
  type NegotiationMember,
  type NegotiationRefusal,
} from "./negotiationMessage.js";
import {
  nothingHappened,
  refuseTurn,
  refuseTurnUnderRules,
  type NegotiationTurnCode,
  type NegotiationTurnRefusal,
} from "./negotiationRefusals.js";
import {
  isSafeTime,
  otherMember,
  rfqAuthority,
  validateRfqProposal,
  validateStoredState,
  type OpenRfqSessionInput,
  type RfqChannelReservation,
  type RfqSessionPartyBinding,
  type RfqProposalBody,
  type RfqAcceptBody,
  type RfqSessionState,
  type RfqSessionStatus,
} from "./rfq.js";

export type OpenRfqSessionResult =
  | { decision: "pass"; state: Readonly<RfqSessionState> }
  | NegotiationTurnRefusal
  | ChannelMessageAdmissionFailure;

/** Only an exact processed number and hash can repeat. */
export type AdvanceRfqSessionResult =
  | {
      decision: "pass";
      state: Readonly<RfqSessionState>;
      repeated: boolean;
      outcome?: "applied" | "wrong" | "ignored" | "conflict";
    }
  | (NegotiationTurnRefusal & { state?: Readonly<RfqSessionState> })
  | (NegotiationRefusal & { reason: string })
  | (ChannelMessageAdmissionFailure & { code?: undefined });

const DECISIONS: ReadonlySet<string> = new Set<VerificationDecision>([
  "pass",
  "fail",
  "indeterminate",
  "error",
]);

function failure(
  decision: Exclude<VerificationDecision, "pass">,
  reason: string,
): ChannelMessageAdmissionFailure {
  return { decision, reason };
}

/** Open a CH-6-reserved RFQ session from the exact signed Listing authority. */
export async function openRfqSession(
  callerInput: OpenRfqSessionInput,
  reserveChannelId: RfqChannelReservation,
): Promise<OpenRfqSessionResult> {
  if (
    typeof reserveChannelId !== "function" ||
    nodeTypes.isProxy(reserveChannelId)
  ) {
    return failure(
      "error",
      "durable RFQ channel reservation is unavailable or unsafe",
    );
  }
  let input: OpenRfqSessionInput;
  let authority: ReturnType<typeof rfqAuthority>;
  let channelId: string;
  try {
    input = snapshotCanonicalJson(callerInput, "RFQ session input");
    if (!isSafeTime(input.startedAt)) {
      return failure("error", "RFQ session start time is malformed");
    }
    authority = rfqAuthority(input);
    if (!authority.supported) return refuseTurn("negotiation.talk_limits");
    channelId = negotiationChannelId({
      jobId: input.jobId,
      listingRef: authority.listingPin,
      buyer: authority.buyer.primaryClaim,
      seller: authority.seller.primaryClaim,
      buyerNonce: input.buyerNonce,
      sellerNonce: input.sellerNonce,
    });
  } catch {
    return failure(
      "error",
      "RFQ session authority is malformed or inconsistent",
    );
  }

  const reservation = deepFreeze({
    reservationVersion: "1" as const,
    jobId: input.jobId,
    listingPin: authority.listingPin,
    channelId,
    members: [authority.buyer.primaryClaim, authority.seller.primaryClaim] as [
      string,
      string,
    ],
  });
  let decision: unknown;
  try {
    decision = await reserveChannelId(reservation);
  } catch {
    return failure("error", "durable RFQ channel reservation failed");
  }
  if (typeof decision !== "string" || !DECISIONS.has(decision)) {
    return failure(
      "error",
      "durable RFQ channel reservation returned malformed state",
    );
  }
  if (decision !== "pass") {
    return failure(
      decision as Exclude<VerificationDecision, "pass">,
      `durable RFQ channel reservation returned ${decision}`,
    );
  }

  const initiator =
    authority.initiator === "buyer"
      ? authority.buyer.primaryClaim
      : authority.seller.primaryClaim;
  return {
    decision: "pass",
    state: deepFreeze({
      rfqSessionVersion: "1",
      jobId: input.jobId,
      listingPin: authority.listingPin,
      channelId,
      buyer: authority.buyer,
      seller: authority.seller,
      pricing: authority.pricing,
      initiator: authority.initiator,
      maxTurns: authority.maxTurns,
      timeoutMs: authority.timeoutMs,
      startedAt: input.startedAt,
      awaitingSince: input.startedAt,
      expectedSender: initiator,
      lastSequence: 0,
      turnCount: 0,
      status: "open",
    }),
  };
}

/** Buyer and seller as message authors. Each claim holds its own key, so the two always belong together. */
export function negotiationMembers(
  { buyer, seller }: Readonly<RfqSessionState>,
): [NegotiationMember, NegotiationMember] {
  const member = ({ primaryClaim }: RfqSessionPartyBinding): NegotiationMember => {
    const agent = parseDemosAgentClaimReference(primaryClaim);
    return {
      claim: agent?.canonicalIdentity ?? primaryClaim,
      keyType: "ed25519",
      publicKey: agent?.publicKey ?? null,
    };
  };
  return [member(buyer), member(seller)];
}

export function ended(
  state: Readonly<RfqSessionState>,
  status: Exclude<RfqSessionStatus, "open" | "accepted">,
  sentence: string,
): Readonly<RfqSessionState> {
  // After acceptance only the durable record can say whether a signature was saved.
  const terminalReason = state.status === "open" ? nothingHappened(sentence) : sentence;
  const next: RfqSessionState = { ...state, status, terminalReason };
  delete next.agreed;
  return deepFreeze(next);
}

/** Ends a talk that has waited past `deadline`, the last moment that is on time. It needs no message. */
export function closeIfOverdue(
  state: Readonly<RfqSessionState>,
  now: number,
  deadline = state.awaitingSince + state.timeoutMs,
): Readonly<RfqSessionState> {
  const running = state.status === "open" || state.status === "accepted";
  return running && now > deadline
    ? ended(state, "timed-out", "No answer in time.")
    : state;
}

/** Fields used after envelope and body validation, including in transcript replay. */
export type RfqTurn = {
  sender: string;
  sequence: number;
  refs?: { repliesTo?: number } | undefined;
} & (
  | { type: "offer" | "counter"; body: RfqProposalBody }
  | { type: "accept"; body: RfqAcceptBody }
  | { type: "reject" }
  | { type: "abort" }
);

export function replyTarget(state: Readonly<RfqSessionState>): number {
  return state.standingProposal?.sequence ?? state.lastSequence;
}

export function startRfqReplay(session: Readonly<RfqSessionState>): RfqSessionState {
  const { rfqSessionVersion, jobId, listingPin, channelId, buyer, seller, pricing,
    initiator, maxTurns, timeoutMs, startedAt } = session;
  return {
    rfqSessionVersion, jobId, listingPin, channelId, buyer, seller, pricing, initiator, maxTurns,
    timeoutMs, startedAt, status: "open", turnCount: 0, lastSequence: 0,
    expectedSender: session[initiator].primaryClaim, awaitingSince: startedAt,
  };
}

export function replayMatchesSession(
  replay: Readonly<RfqSessionState>,
  session: Readonly<RfqSessionState>,
): boolean {
  // A timeout is a local clock decision and has no numbered message.
  return (session.status === "timed-out"
    ? replay.status === "open" || replay.status === "accepted"
    : replay.status === session.status) &&
    replay.turnCount === session.turnCount && replay.failedAccepts === session.failedAccepts &&
    replay.expectedSender === session.expectedSender &&
    replay.lastSequence === session.lastSequence && replay.lastMessageHash === session.lastMessageHash &&
    canonicalize(replay.standingProposal ?? null) === canonicalize(session.standingProposal ?? null);
}

function acceptsStanding(state: Readonly<RfqSessionState>, message: RfqTurn): boolean {
  const sequence = state.standingProposal?.sequence;
  return message.type === "accept" && sequence !== undefined &&
    message.refs?.repliesTo === sequence && message.body.acceptedSequence === sequence;
}

/**
 * Why a message doesn't fit the state, or null. The first check that fails
 * decides. The same checks run before this side signs a message of its own.
 */
export function turnRefusal(
  state: Readonly<RfqSessionState>,
  message: RfqTurn,
  agreementSigned: boolean,
  origin: "local" | "peer" = "local",
  ordinary = !phaseOneWire,
): NegotiationTurnCode | null {
  if (state.status !== "open" && state.status !== "accepted") return "negotiation.talk_ended";
  if (agreementSigned) return "negotiation.talk_accepted";
  if (message.sequence <= state.lastSequence) return "negotiation.number_old";
  if (message.type === "abort") return null;
  if (state.status === "accepted") return "negotiation.talk_accepted";
  if (!sameCanonicalClaimIdentity(message.sender, state.expectedSender)) return "negotiation.turn_not_yours";
  if ((message.type === "offer") !== (state.turnCount === 0)) return "negotiation.turn_type";
  if (ordinary) {
    if (message.refs !== undefined && message.refs.repliesTo !== state.lastSequence) return "negotiation.turn_reply";
    if (message.type === "accept") {
      return message.body.acceptedSequence === state.standingProposal?.sequence ? null : "negotiation.price_mismatch";
    }
  } else if (message.type !== "offer" && message.refs?.repliesTo !== replyTarget(state)) {
    return origin === "local" ? "negotiation.turn_reply" : null;
  }
  if (message.type === "reject") return null;
  if (message.type === "accept") {
    return origin === "peer" || acceptsStanding(state, message) ? null : "negotiation.price_mismatch";
  }
  const { price } = message.body;
  try {
    validateRfqProposal({ rfqProposalVersion: "1", price }, state.pricing);
    return origin === "local" && state.turnCount >= state.maxTurns ? "negotiation.turn_last" : null;
  } catch {
    return "negotiation.price_range";
  }
}

/** The state after a message that {@link turnRefusal} let pass, saved at `savedAt`. */
export function applyRfqTurn(
  state: Readonly<RfqSessionState>,
  message: RfqTurn,
  messageHash: string,
  savedAt: number,
  ordinary = !phaseOneWire,
): Readonly<RfqSessionState> {
  const { sequence } = message;
  const sender = sameCanonicalClaimIdentity(message.sender, state.buyer.primaryClaim) ? "Buyer" : "Seller";
  const next: RfqSessionState = { ...state, lastSequence: sequence, lastMessageHash: messageHash };
  if (message.type === "abort") return ended(next, "aborted", `${sender} ended the negotiation.`);
  if (message.type === "reject") return ended(next, "rejected", `${sender} declined.`);
  const awaitingSince = Math.max(state.awaitingSince, savedAt);
  if (ordinary) next.awaitingSince = awaitingSince;
  if (ordinary ? message.type === "accept" : acceptsStanding(state, message)) {
    const { price } = state.standingProposal!;
    return deepFreeze({ ...next, awaitingSince, status: "accepted", agreed: { ...price, sequence, messageHash } });
  }
  next.turnCount += 1;
  if (message.type === "accept") next.failedAccepts = (state.failedAccepts ?? 0) + 1;
  if (next.turnCount > state.maxTurns) {
    delete next.standingProposal;
    return ended(next, "max-turns", "No more turns.");
  }
  next.awaitingSince = awaitingSince;
  if (message.type === "accept") return deepFreeze(next);
  const proposer = state.expectedSender;
  if (!ordinary && message.type === "counter" && message.refs?.repliesTo !== replyTarget(state)) {
    delete next.standingProposal;
  } else {
    next.standingProposal = { rfqProposalVersion: "1", price: message.body.price, sequence, proposer };
  }
  return deepFreeze({ ...next, expectedSender: otherMember(state, proposer) });
}

type Processed = { sequence: number; messageHash: string };

/** Processed history excludes reservations and messages still waiting for proof. */
export function processedSequence(state: Readonly<RfqSessionState>, saved: readonly Processed[]): number {
  return saved.reduce((highest, entry) => Math.max(highest, entry.sequence), state.lastSequence);
}

/** A local final stops session processing. Only the host can establish closure. */
export async function advanceRfqSession(
  callerState: RfqSessionState,
  candidateMessage: Uint8Array,
  receivedAt: number,
  saved: readonly Processed[] = [],
  finalized = false,
  deadline?: number,
): Promise<AdvanceRfqSessionResult> {
  return advanceSession(!phaseOneWire, callerState, candidateMessage, receivedAt, saved, finalized, deadline);
}

/** Durable callers use the rules fixed when their record was opened. */
export async function advanceSession(
  ordinary: boolean,
  callerState: RfqSessionState,
  candidateMessage: Uint8Array,
  receivedAt: number,
  saved: readonly Processed[] = [],
  finalized = false,
  deadline?: number,
): Promise<AdvanceRfqSessionResult> {
  let state: RfqSessionState;
  try {
    state = snapshotCanonicalJsonRead(callerState, "RFQ session state");
  } catch {
    return failure("error", "RFQ session state is malformed");
  }
  if (!validateStoredState(state) || !isSafeTime(receivedAt)) {
    return failure(
      "error",
      "RFQ session state or trusted receipt time is inconsistent",
    );
  }
  if (!ordinary) return classifyTurn(state, inspectTurn(state, candidateMessage), receivedAt, saved, finalized, deadline);
  const read = readMessage(candidateMessage, state.channelId, negotiationMembers(state), true);
  if (read.decision !== "pass") {
    return { ...read, reason: `negotiation message refused: ${read.code}` };
  }
  const { message, messageHash } = read;
  if (saved.some((earlier) => earlier.messageHash === messageHash)) {
    return { decision: "pass", state: deepFreeze(state), repeated: true };
  }
  if (saved.some((earlier) => earlier.sequence === message.sequence)) {
    return refuseTurnUnderRules("negotiation.number_conflict", true);
  }
  const current = finalized ? state : closeIfOverdue(state, receivedAt, deadline);
  if (current.status === "timed-out") {
    return { ...refuseTurn("negotiation.turn_late"), state: deepFreeze(current) };
  }
  const code = turnRefusal(state, message, finalized, "peer", true);
  if (code !== null) return refuseTurn(code);
  return {
    decision: "pass",
    state: applyRfqTurn(state, message, messageHash, receivedAt, true),
    repeated: false,
  };
}

export function inspectTurn(state: RfqSessionState, candidateMessage: Uint8Array) {
  const members = negotiationMembers(state);
  const read = readMessage(candidateMessage, state.channelId, members, false);
  // A malformed pattern can still carry an authenticated number and hash.
  const envelope = read.decision === "pass" ? read : readNegotiationEnvelope(candidateMessage, state.channelId, members);
  return { read, envelope };
}

/** Shared with authenticated checkpoint replay. The caller validates the session and time. */
export function classifyTurn(
  state: RfqSessionState, { read, envelope }: ReturnType<typeof inspectTurn>, receivedAt: number,
  saved: readonly Processed[] = [], finalized = false, deadline?: number,
): AdvanceRfqSessionResult {
  if (envelope.decision !== "pass") {
    return { ...envelope, reason: `negotiation message refused: ${envelope.code}` };
  }
  const { sequence, type, sender } = "unsigned" in envelope ? envelope.unsigned : envelope.message;
  const { messageHash } = envelope;
  const unchanged = (outcome: "ignored" | "conflict", repeated = false) =>
    ({ decision: "pass", state: deepFreeze(state), repeated, outcome } as const);
  if (finalized) return unchanged("ignored");
  if ((sequence === state.lastSequence && messageHash === state.lastMessageHash) ||
      saved.some((entry) => entry.sequence === sequence && entry.messageHash === messageHash)) {
    return unchanged("ignored", true);
  }
  if (state.status !== "open" && state.status !== "accepted") return unchanged("ignored");
  if (sequence <= processedSequence(state, saved)) return unchanged("conflict");
  const current = closeIfOverdue(state, receivedAt, deadline);
  if (current.status === "timed-out") {
    return { ...refuseTurn("negotiation.turn_late"), state: deepFreeze(current) };
  }
  if (state.status === "accepted" && type !== "abort") return unchanged("ignored");
  const endpoint = { ...state, lastSequence: sequence, lastMessageHash: messageHash };
  if (type === "abort" || type === "reject") {
    const actor = sameCanonicalClaimIdentity(sender, state.buyer.primaryClaim) ? "Buyer" : "Seller";
    const terminal = type === "abort" ? ended(endpoint, "aborted", `${actor} ended the negotiation.`)
      : ended(endpoint, "rejected", `${actor} declined.`);
    return { decision: "pass", state: terminal, repeated: false, outcome: "applied" };
  }
  if (read.decision !== "pass" || turnRefusal(state, read.message, false, "peer", false) !== null) {
    delete endpoint.standingProposal;
    const excess = ++endpoint.turnCount > state.maxTurns;
    const failure = excess ? ended(endpoint, "max-turns", "No more turns.")
      : ended(endpoint, "aborted", "The negotiation stopped because a message was invalid.");
    return { decision: "pass", state: failure, repeated: false, outcome: "wrong" };
  }
  return {
    decision: "pass",
    state: applyRfqTurn(state, read.message, messageHash, receivedAt, false),
    repeated: false,
    outcome: "applied",
  };
}
