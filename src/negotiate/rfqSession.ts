import { types as nodeTypes } from "node:util";

import type { VerificationDecision } from "../artifacts/types.js";
import { snapshotCanonicalJson, snapshotCanonicalJsonRead } from "../canonical/snapshot.js";
import { sameCanonicalClaimIdentity } from "../identity/claimReference.js";
import { parseDemosAgentClaimReference } from "../identity/demos.js";
import { deepFreeze } from "../internal/deepFreeze.js";
import type { ChannelMessageAdmissionFailure } from "./channel.js";
import { negotiationChannelId } from "./negotiationId.js";
import {
  readNegotiationMessage,
  type NegotiationMember,
  type NegotiationMessage,
  type NegotiationRefusal,
  type UnsignedNegotiationMessage,
} from "./negotiationMessage.js";
import {
  nothingHappened,
  refuseTurn,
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
  type RfqSessionState,
  type RfqSessionStatus,
} from "./rfq.js";

export type OpenRfqSessionResult =
  | { decision: "pass"; state: Readonly<RfqSessionState> }
  | NegotiationTurnRefusal
  | ChannelMessageAdmissionFailure;

/** `repeated`: the message was saved before and changes nothing. A late message brings the ended `state` to save. */
export type AdvanceRfqSessionResult =
  | { decision: "pass"; state: Readonly<RfqSessionState>; repeated: boolean }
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

function ended(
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

/**
 * Why a message doesn't fit the state, or null. The first check that fails
 * decides. The same checks run before this side signs a message of its own.
 */
export function turnRefusal(
  state: Readonly<RfqSessionState>,
  message: UnsignedNegotiationMessage | NegotiationMessage,
  agreementSigned: boolean,
  origin: "local" | "peer" = "local",
): NegotiationTurnCode | null {
  if (state.status !== "open" && state.status !== "accepted") return "negotiation.talk_ended";
  if (agreementSigned) return "negotiation.talk_accepted";
  if (message.sequence <= state.lastSequence) return "negotiation.number_old";
  if (message.type === "abort") return null;
  if (state.status === "accepted") return "negotiation.talk_accepted";
  if (!sameCanonicalClaimIdentity(message.sender, state.expectedSender)) return "negotiation.turn_not_yours";
  if ((message.type === "offer") !== (state.turnCount === 0)) return "negotiation.turn_type";
  if (message.refs !== undefined && message.refs.repliesTo !== state.lastSequence) return "negotiation.turn_reply";
  if (message.type === "reject") return null;
  if (message.type === "accept") {
    return message.body.acceptedSequence === state.standingProposal?.sequence ? null : "negotiation.price_mismatch";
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
  message: UnsignedNegotiationMessage | NegotiationMessage,
  messageHash: string,
  savedAt: number,
): Readonly<RfqSessionState> {
  const { sequence } = message;
  const sender = sameCanonicalClaimIdentity(message.sender, state.buyer.primaryClaim) ? "Buyer" : "Seller";
  const next = { ...state, lastSequence: sequence, lastMessageHash: messageHash };
  if (message.type === "abort") return ended(next, "aborted", `${sender} ended the negotiation.`);
  if (message.type === "reject") return ended(next, "rejected", `${sender} declined.`);
  next.awaitingSince = Math.max(state.awaitingSince, savedAt);
  if (message.type === "accept") {
    const { price } = state.standingProposal!;
    return deepFreeze({ ...next, status: "accepted", agreed: { ...price, sequence, messageHash } });
  }
  next.turnCount += 1;
  if (next.turnCount > state.maxTurns) {
    delete next.standingProposal;
    return ended(next, "max-turns", "No more turns.");
  }
  const { price } = message.body;
  const proposer = state.expectedSender;
  next.standingProposal = { rfqProposalVersion: "1", price, sequence, proposer };
  return deepFreeze({ ...next, expectedSender: otherMember(state, proposer) });
}

/**
 * Apply one received message. `receivedAt` is this side's own clock; the
 * sender's `sentAt` decides nothing. `saved` holds the messages this side has
 * already saved, and `agreementSigned` says whether its own signature on the
 * Agreement is among them. `deadline` replaces the time limit of the state. A
 * refusal changes nothing, except that a late message brings the `timed-out`
 * state to save.
 */
export async function advanceRfqSession(
  callerState: RfqSessionState,
  candidateMessage: Uint8Array,
  receivedAt: number,
  saved: readonly { sequence: number; messageHash: string }[] = [],
  agreementSigned = false,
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
  const read = readNegotiationMessage(candidateMessage, state.channelId, negotiationMembers(state));
  if (read.decision !== "pass") {
    return { ...read, reason: `negotiation message refused: ${read.code}` };
  }
  const { message, messageHash } = read;
  if (saved.some((earlier) => earlier.messageHash === messageHash)) {
    return { decision: "pass", state: deepFreeze(state), repeated: true };
  }
  if (saved.some((earlier) => earlier.sequence === message.sequence)) {
    return refuseTurn("negotiation.number_conflict");
  }
  const current = agreementSigned ? state : closeIfOverdue(state, receivedAt, deadline);
  if (current.status === "timed-out") {
    return { ...refuseTurn("negotiation.turn_late"), state: deepFreeze(current) };
  }
  const code = turnRefusal(state, message, agreementSigned, "peer");
  if (code !== null) return refuseTurn(code);
  return {
    decision: "pass",
    state: applyRfqTurn(state, message, messageHash, receivedAt),
    repeated: false,
  };
}
