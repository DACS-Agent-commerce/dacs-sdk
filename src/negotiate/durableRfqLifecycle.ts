import { phaseOneWire } from "../wire/revision.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { types as nodeTypes } from "node:util";
import type {
  AgreementArtifact,
  PaymentRailRef,
  PayoutBinding,
} from "../artifacts/types.js";
import { canonicalize } from "../canonical/index.js";
import { PLACEHOLDER_SIGNATURE_VALUE } from "../ingress/v1/signing/record-signing-bytes.js";
import { checkRfqPacketSize } from "./rfqPacketSize.js";
import { DacsError } from "../errors.js";
import {
  advanceSession,
  closeIfOverdue,
  negotiationMembers,
  openRfqSession,
  turnRefusal,
} from "./rfqSession.js";
import {
  validateRfqProposal,
  type OpenRfqSessionInput, type RfqProposal, type RfqSessionState,
} from "./rfq.js";
import {
  attachSignature,
  buildMessage,
  readNegotiationEnvelope,
  readMessage,
  NegotiationMessageError,
  refuse as refuseMessage,
  type NegotiationAbortReason,
  type NegotiationDraft,
  type NegotiationMessageCode,
  type NegotiationRejectReason,
  type NegotiationSignature,
  type UnsignedNegotiationMessage,
} from "./negotiationMessage.js";
import {
  createFixedPriceAgreementSignatureContribution,
  createFixedPriceAgreementSigningPlan,
  finalizeFixedPriceAgreementContributions,
  fixedPriceAgreementSignedBytes,
  type FixedPriceAgreementContributionVerifier,
  type FixedPriceAgreementSignatureContribution,
  type FixedPriceAgreementSigningPlan,
} from "./fixedPriceExchange.js";
import {
  deriveRfqAgreement,
  deriveProposedRfqAgreement,
  GENERATED_AT_SKEW_MS,
  type RfqAgreementInput,
} from "./rfqAgreement.js";
import type { AgreementSigner } from "./fixedPrice.js";
import { nothingHappened, refuseTurnUnderRules, type NegotiationTurnCode } from "./negotiationRefusals.js";
import { deepFreeze } from "../internal/deepFreeze.js";
import {
  DURABLE_RFQ_LIFECYCLE_STORE_VERSION, SIGNATURE_ALGORITHMS, capturePacket,
  durableRfqLifecycleBindingHash, isNonEmptyCanonical, otherRole,
  exactKeys, ownMember, ownMessage, roleClaim, snapshot, withPacketId, type DataRecord, type OwnMessage,
} from "./rfqLifecyclePacket.js";
import {
  durableRfqLifecycleRecordViolation as recordViolation,
  durableRfqLifecycleTransitionViolation as transitionViolation,
} from "./rfqLifecycleRecord.js";

import { legacyOpen } from "./rfqLifecycleReplay.js";
import { checkedDeadline, confirmation, confirmationWindow, deadlineOf, needsInvalidStop, nextRecord as advanceRecord, ownTurn, preStopDeadline, unconfirmed } from "./rfqLifecycleTurns.js";

export {
  DURABLE_RFQ_LIFECYCLE_STORE_VERSION, durableRfqLifecycleBindingHash, rfqLifecyclePacketId,
} from "./rfqLifecyclePacket.js";
export { deadlineOf, durableRfqLifecycleRecordViolation, durableRfqLifecycleTransitionViolation, needsInvalidStop };

export type DurableRfqLifecycleRole = "buyer" | "seller";

export interface DurableRfqAgreementAuthority
  extends Omit<RfqAgreementInput, "session" | "generatedAt"> {}

export interface OpenDurableRfqLifecycleInput
  extends Omit<OpenRfqSessionInput, "startedAt">,
    Omit<DurableRfqAgreementAuthority, "verifiedListing" | "buyer" | "seller"> {}

export interface RfqLifecyclePacketBase {
  packetVersion: "1";
  packetId: string;
  jobId: string;
  channelId: string;
  sender: string;
  recipient: string;
}

/** The exact bytes of one signed message, in Base64URL. `TSignature` is the form of the signature in them. */
type RfqMessageBytes<TSignature> = string & { readonly signedWith?: TSignature };

export interface RfqLifecycleTurnPacket<TSignature = unknown>
  extends RfqLifecyclePacketBase {
  kind: "turn";
  message: RfqMessageBytes<TSignature>;
}

export interface RfqLifecycleAgreementProposalPacket
  extends RfqLifecyclePacketBase {
  kind: "agreement-proposal";
  plan: FixedPriceAgreementSigningPlan;
  buyerContribution: FixedPriceAgreementSignatureContribution;
}

export interface RfqLifecycleAgreementContributionPacket
  extends RfqLifecyclePacketBase {
  kind: "agreement-contribution";
  sellerContribution: FixedPriceAgreementSignatureContribution;
}

export type RfqLifecyclePacket<TSignature = unknown> =
  | RfqLifecycleTurnPacket<TSignature>
  | RfqLifecycleAgreementProposalPacket
  | RfqLifecycleAgreementContributionPacket;

export type RfqLifecycleOutboxState =
  | "pending"
  | "indeterminate"
  | "acknowledged"
  | "rejected";

export interface DurableRfqOutboxEntry<TSignature = unknown> {
  packet: RfqLifecyclePacket<TSignature>;
  /**
   * A message of ours counts, uses its turn and enters the transcript once it
   * is `acknowledged`. A `rejected` one never does, and its number stays used.
   */
  state: RfqLifecycleOutboxState;
  attempts: number;
  /** When it was saved, right before it was first sent. */
  queuedAt: number;
  updatedAt: number;
  reason?: string;
}

export interface DurableRfqAgreementState {
  plan: FixedPriceAgreementSigningPlan;
  contributions: FixedPriceAgreementSignatureContribution[];
  finalized?: AgreementArtifact;
}

export interface DurableRfqLifecycleFailure {
  failureVersion: "1";
  class: "transport" | "timeout" | "aborted" | "proposal";
  packetId?: string;
  reason: string;
  recordedAt: number;
}

/**
 * Role-local RFQ state. Implementations of the store contract MUST authenticate
 * persisted bytes and isolate buyer and seller authority; the public binding
 * hash is not treated as a substitute for keyed local authenticity.
 */
export interface DurableRfqLifecycleRecord<TSignature = unknown> {
  storeVersion: typeof DURABLE_RFQ_LIFECYCLE_STORE_VERSION;
  /** Fixed at open. Missing on legacy records, which use ordinary rules. */
  rules?: "ordinary" | "two-sided" | "hosted";
  revision: number;
  role: DurableRfqLifecycleRole;
  jobId: string;
  channelId: string;
  buyerNonce: string;
  sellerNonce: string;
  bindingHash: string;
  authority: DurableRfqAgreementAuthority;
  session: RfqSessionState;
  /** Every message that counts, ours and theirs, in the order of their numbers. */
  transcript: { sequence: number; messageHash: string; message: RfqMessageBytes<TSignature> }[];
  /** A counted peer failure or excess, authenticated separately from the transcript. */
  wrongMessage?: { sequence: number; messageHash: string; message: RfqMessageBytes<TSignature>; packetId: string };
  /** Ignored peer inputs after acceptance, in consumption order. */
  processedMessages: { sequence: number; messageHash: string }[];
  /** The highest number this side has ever given to a message of its own; 0 before the first. */
  numberGiven: number;
  /** Our next message as it is shown to the signer, saved before anyone signs it. */
  draft?: UnsignedNegotiationMessage;
  inboxPacketIds: string[];
  outbox: DurableRfqOutboxEntry<TSignature>[];
  /**
   * The seller's side only: the buyer's proposal with a right signature, and when it
   * first arrived by the seller's clock. It is saved before the seller is asked.
   */
  agreementProposal?: { packet: RfqLifecycleAgreementProposalPacket; arrivedAt: number };
  /** The buyer reserved a variable-width signature whose result is not yet known. */
  proposalPending?: true;
  /** Only a fresh job starts with proof that its Agreement signer has never been called. */
  agreementSigning?: "unattempted" | "reserved";
  agreement?: DurableRfqAgreementState;
  /** With a saved Agreement that lacks the seller's signature, this ends the buyer's wait for it. */
  failure?: DurableRfqLifecycleFailure;
  createdAt: number;
  updatedAt: number;
}

export type DurableRfqRecordLoad<TSignature = unknown> =
  | { status: "missing" }
  | { status: "ok"; record: Readonly<DurableRfqLifecycleRecord<TSignature>> }
  | { status: "unsupported"; version: number }
  | { status: "corrupt" | "unavailable"; reason: string };

export type DurableRfqRecordCreate<TSignature = unknown> =
  | {
      status: "created" | "existing";
      record: Readonly<DurableRfqLifecycleRecord<TSignature>>;
    }
  | { status: "conflict" | "corrupt" | "unavailable"; reason: string }
  | { status: "unsupported"; version: number };

export type DurableRfqRecordWrite<TSignature = unknown> =
  | { status: "written"; record: Readonly<DurableRfqLifecycleRecord<TSignature>> }
  | { status: "missing" | "stale" }
  | { status: "corrupt" | "unavailable"; reason: string }
  | { status: "unsupported"; version: number };

export interface DurableRfqLifecycleStore<TSignature = unknown> {
  load(
    role: DurableRfqLifecycleRole,
    jobId: string,
  ): Promise<DurableRfqRecordLoad<TSignature>> | DurableRfqRecordLoad<TSignature>;
  create(
    record: Readonly<DurableRfqLifecycleRecord<TSignature>>,
  ):
    | Promise<DurableRfqRecordCreate<TSignature>>
    | DurableRfqRecordCreate<TSignature>;
  compareAndSwap(
    role: DurableRfqLifecycleRole,
    jobId: string,
    expectedRevision: number,
    next: Readonly<DurableRfqLifecycleRecord<TSignature>>,
  ): Promise<DurableRfqRecordWrite<TSignature>> | DurableRfqRecordWrite<TSignature>;
}

type Receipt = { disposition: "acknowledged"; verifiedAt: number };
export type SavedProof<TSignature> = Receipt | RfqLifecycleTurnPacket<TSignature>;

export type RfqLifecycleTransportResult =
  | Receipt
  | { disposition: "acknowledged" }
  | { disposition: "absent" }
  | { disposition: "rejected" | "indeterminate"; reason: string };

/**
 * A hosted numbered acknowledgement requires verifiedAt, the local finish time of
 * verification of the peer receipt for this packet. Agreements omit it.
 * After an ambiguous publish, only authenticated `absent`
 * reconciliation permits redrive of the same packetId and bytes. Rejected means
 * that the packet will never count: a message uses no turn and the talk goes on.
 */
export interface DurableRfqLifecycleTransport<TSignature = unknown> {
  publish(
    packet: Readonly<RfqLifecyclePacket<TSignature>>,
  ): Promise<Exclude<RfqLifecycleTransportResult, { disposition: "absent" }>>;
  reconcile(
    packet: Readonly<RfqLifecyclePacket<TSignature>>,
  ): Promise<RfqLifecycleTransportResult>;
}

/** Shows and signs one message. The signature counts only if it is right for the author's own key. */
export type RfqChannelMessageSigner<TSignature = unknown> = (
  input: Readonly<NegotiationDraft>,
  context: Readonly<{ jobId: string; resumed: boolean }>,
) => Promise<TSignature> | TSignature;

export type DurableRfqLifecycleResult<TSignature = unknown> =
  | {
      status: "ready" | "duplicate";
      record: Readonly<DurableRfqLifecycleRecord<TSignature>>;
    }
  | {
      status: "rejected" | "indeterminate" | "conflict";
      reason: string;
      code?: NegotiationTurnCode | NegotiationMessageCode;
      /** What the user reads for `code`. */
      sentence?: string;
      record?: Readonly<DurableRfqLifecycleRecord<TSignature>>;
    };

export type RfqLifecyclePolicyDecision =
  | { action: "counter"; proposal: RfqProposal }
  | { action: "accept" }
  | { action: "reject"; reason?: NegotiationRejectReason }
  | { action: "abort"; reason?: NegotiationAbortReason };

export type RfqLifecyclePolicy = (
  input: Readonly<{
    role: DurableRfqLifecycleRole;
    session: RfqSessionState;
  }>,
) => Promise<RfqLifecyclePolicyDecision> | RfqLifecyclePolicyDecision;

export interface DurableRfqLifecycleClientOptions<TSignature = unknown> {
  role: DurableRfqLifecycleRole;
  store: DurableRfqLifecycleStore<TSignature>;
  transport: DurableRfqLifecycleTransport<TSignature>;
  signChannelMessage: RfqChannelMessageSigner<TSignature>;
  agreementSigner: AgreementSigner;
  verifyAgreementContribution: FixedPriceAgreementContributionVerifier;
  /**
   * The seller's own decision to sign the Agreement at the agreed price. It is
   * asked after the buyer's signature was checked, and only `true` counts.
   * Without this function the seller's side signs no Agreement.
   */
  mayCosign?: (
    agreed: Readonly<NonNullable<RfqSessionState["agreed"]>>,
  ) => Promise<boolean> | boolean;
  /** Supply all four from the locked job. The first read and timestamps survive retries. */
  numberFloor?: (jobId: string) => number;
  mayConfirmReply?: (messageHash: string) => boolean;
  firstArrival?: (packetId: string) => number | null;
  firstSubmitted?: (packetId: string) => number | null;
  /** Trusted role-local wall clock; policy callbacks never supply protocol time. */
  nowMs: () => number;
}

export interface DurableRfqLifecycleClient<TSignature = unknown> {
  open(
    input: OpenDurableRfqLifecycleInput,
  ): Promise<DurableRfqLifecycleResult<TSignature>>;
  sendOffer(
    jobId: string,
    proposal: RfqProposal,
  ): Promise<DurableRfqLifecycleResult<TSignature>>;
  sendCounter(
    jobId: string,
    proposal: RfqProposal,
  ): Promise<DurableRfqLifecycleResult<TSignature>>;
  sendAccept(jobId: string): Promise<DurableRfqLifecycleResult<TSignature>>;
  sendReject(
    jobId: string,
    reason?: NegotiationRejectReason,
  ): Promise<DurableRfqLifecycleResult<TSignature>>;
  sendAbort(
    jobId: string,
    reason?: NegotiationAbortReason,
  ): Promise<DurableRfqLifecycleResult<TSignature>>;
  respond(
    jobId: string,
    policy: RfqLifecyclePolicy,
  ): Promise<DurableRfqLifecycleResult<TSignature>>;
  /** Apply proof from the locked job before expiry. The host matches receipts and dispatches staged turns in order. */
  applySavedProof?(jobId: string, packetId: string, proof: SavedProof<TSignature>): Promise<DurableRfqLifecycleResult<TSignature>>;
  receive(packet: unknown): Promise<DurableRfqLifecycleResult<TSignature>>;
  /** Call this at every start. It shows a saved draft to the signer again, or settles what was sent without a receipt. */
  resumeOutbox(jobId: string): Promise<DurableRfqLifecycleResult<TSignature>>;
  /**
   * Signs and sends the buyer's Agreement. It is worked out from the saved talk
   * and `generatedAt`, and signed only if its hash is `approvedAgreementHash`.
   * That hash comes from the buyer's approval of the finished Agreement.
   */
  startAgreement(
    jobId: string,
    approval: { generatedAt: number; approvedAgreementHash: string },
  ): Promise<DurableRfqLifecycleResult<TSignature>>;
  /** Reads the talk and ends it first if its time is over. The host's timer calls this too; it needs no message. */
  getStatus(jobId: string): Promise<DurableRfqRecordLoad<TSignature>>;
}

export interface InMemoryRfqLifecycleNetwork<TSignature = unknown> {
  transport: DurableRfqLifecycleTransport<TSignature>;
  take(recipient: string): Readonly<RfqLifecyclePacket<TSignature>> | undefined;
  pending(recipient: string): number;
}

const MAX_CAS_ATTEMPTS = 16;
function isRecord(value: unknown): value is DataRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export { exactKeys } from "./rfqLifecyclePacket.js";

// Keep the closed v1 record and transition checks intact. Validate the additional
// local signing state separately, on the same canonical snapshot as the history.
function signingState(value: unknown) {
  const owned = snapshot(value, "RFQ lifecycle record");
  if (!isRecord(owned) || !Object.hasOwn(owned, "agreementSigning")) return { record: owned };
  const { agreementSigning, ...record } = owned;
  if (!Object.hasOwn(record, "processedMessages") ||
      (agreementSigning !== "unattempted" && agreementSigning !== "reserved")) {
    throw new DacsError("invalid signing state");
  }
  return { record, state: agreementSigning };
}

// The v1 validator already derives finalized plans. Check the same saved
// accept and local authority while a proposal is still awaiting a decision.
function heldPlanViolation(value: unknown): string | null {
  const { agreementProposal, agreement, session, authority } = value as DurableRfqLifecycleRecord;
  if (!agreementProposal || agreement || session.status !== "accepted") return null;
  const { plan } = agreementProposal.packet;
  try {
    const draft = deriveProposedRfqAgreement({ ...authority, session, generatedAt: plan.draft.generatedAt });
    if (canonicalize(createFixedPriceAgreementSigningPlan(draft)) === canonicalize(plan)) return null;
  } catch {
    // Includes generation more than ten minutes before the saved accept.
  }
  return "agreement proposal does not match the saved accept";
}

function durableRfqLifecycleRecordViolation<TSignature = unknown>(value: unknown): string | null {
  try {
    const { record } = signingState(value);
    return recordViolation<TSignature>(record) ?? heldPlanViolation(record);
  } catch {
    return "record is not canonical JSON data";
  }
}

// A store may validate copies more than once during a single undo CAS.
// Bind both complete snapshots until that call settles, then revoke the permit.
const signingUndo = new AsyncLocalStorage<{ prior: string; next: string; live: boolean }>();

function durableRfqLifecycleTransitionViolation<TSignature = unknown>(prior: unknown, next: unknown): string | null {
  try {
    const a = signingState(prior);
    const b = signingState(next);
    // An authorized undo also retracts the variable-width marker. Compare
    // history without that new marker only for this exact pre-signature pair.
    const permit = signingUndo.getStore();
    const undo = a.state === "reserved" && b.state === "unattempted" && permit?.live &&
      permit.prior === canonicalize(prior) && permit.next === canonicalize(next);
    let history = a.record;
    if (undo && isRecord(history)) {
      const copy = { ...history };
      delete copy.proposalPending;
      history = copy;
    }
    const violation = transitionViolation<TSignature>(history, b.record) ??
      heldPlanViolation(a.record) ?? heldPlanViolation(b.record);
    if (violation) return violation;
    if (a.state !== b.state && !(a.state === "unattempted" && b.state === "reserved") && !undo) {
      return "Agreement signing state cannot be reset";
    }
    return null;
  } catch {
    return "record is not canonical JSON data";
  }
}

function captureRecord<TSignature>(
  value: unknown,
): Readonly<DurableRfqLifecycleRecord<TSignature>> {
  const violation = durableRfqLifecycleRecordViolation<TSignature>(value);
  if (violation) throw new DacsError(`RFQ lifecycle ${violation}`);
  return snapshot(value, "RFQ lifecycle record") as Readonly<
    DurableRfqLifecycleRecord<TSignature>
  >;
}

function captureLoadResult<TSignature>(
  value: unknown,
): DurableRfqRecordLoad<TSignature> {
  const result = snapshot(value, "RFQ lifecycle store load result") as unknown;
  if (!isRecord(result) || typeof result.status !== "string") {
    throw new DacsError("RFQ lifecycle store load result is malformed");
  }
  if (result.status === "missing" && exactKeys(result, ["status"])) {
    return { status: "missing" };
  }
  if (result.status === "ok" && exactKeys(result, ["status", "record"])) {
    return { status: "ok", record: captureRecord<TSignature>(result.record) };
  }
  if (
    result.status === "unsupported" &&
    exactKeys(result, ["status", "version"]) &&
    Number.isSafeInteger(result.version) &&
    (result.version as number) >= 0
  ) {
    return { status: "unsupported", version: result.version as number };
  }
  if (
    (result.status === "corrupt" || result.status === "unavailable") &&
    exactKeys(result, ["status", "reason"]) &&
    isNonEmptyCanonical(result.reason)
  ) {
    return { status: result.status, reason: result.reason };
  }
  throw new DacsError("RFQ lifecycle store load result is malformed");
}

function captureCreateResult<TSignature>(
  value: unknown,
): DurableRfqRecordCreate<TSignature> {
  const result = snapshot(value, "RFQ lifecycle store create result") as unknown;
  if (!isRecord(result) || typeof result.status !== "string") {
    throw new DacsError("RFQ lifecycle store create result is malformed");
  }
  if (
    (result.status === "created" || result.status === "existing") &&
    exactKeys(result, ["status", "record"])
  ) {
    return { status: result.status, record: captureRecord<TSignature>(result.record) };
  }
  if (
    (result.status === "conflict" ||
      result.status === "corrupt" ||
      result.status === "unavailable") &&
    exactKeys(result, ["status", "reason"]) &&
    isNonEmptyCanonical(result.reason)
  ) {
    return { status: result.status, reason: result.reason };
  }
  if (
    result.status === "unsupported" &&
    exactKeys(result, ["status", "version"]) &&
    Number.isSafeInteger(result.version) &&
    (result.version as number) >= 0
  ) {
    return { status: "unsupported", version: result.version as number };
  }
  throw new DacsError("RFQ lifecycle store create result is malformed");
}

function captureWriteResult<TSignature>(
  value: unknown,
): DurableRfqRecordWrite<TSignature> {
  const result = snapshot(value, "RFQ lifecycle store write result") as unknown;
  if (!isRecord(result) || typeof result.status !== "string") {
    throw new DacsError("RFQ lifecycle store write result is malformed");
  }
  if (result.status === "written" && exactKeys(result, ["status", "record"])) {
    return { status: "written", record: captureRecord<TSignature>(result.record) };
  }
  if (
    (result.status === "missing" || result.status === "stale") &&
    exactKeys(result, ["status"])
  ) {
    return { status: result.status };
  }
  if (
    (result.status === "corrupt" || result.status === "unavailable") &&
    exactKeys(result, ["status", "reason"]) &&
    isNonEmptyCanonical(result.reason)
  ) {
    return { status: result.status, reason: result.reason };
  }
  if (
    result.status === "unsupported" &&
    exactKeys(result, ["status", "version"]) &&
    Number.isSafeInteger(result.version) &&
    (result.version as number) >= 0
  ) {
    return { status: "unsupported", version: result.version as number };
  }
  throw new DacsError("RFQ lifecycle store write result is malformed");
}

const DELIVERY_REFUSED = "The transport reported that delivery was refused.";
const DELIVERY_UNCONFIRMED = "The transport could not confirm delivery.";

const PROPOSAL_TOO_LARGE = new NegotiationMessageError("negotiation.message_too_large").message;
const PROPOSAL_FAILED = "RFQ agreement packet preparation failed";

function signingUnknown<TSignature>(record: Readonly<DurableRfqLifecycleRecord<TSignature>>) {
  return { status: "indeterminate" as const, reason: "Agreement signing outcome is unknown", record };
}

function proposalResult<TSignature>(
  record: Readonly<DurableRfqLifecycleRecord<TSignature>>,
  reason = record.failure?.reason,
): DurableRfqLifecycleResult<TSignature> {
  // A proposal over the size limit is never queued, so it is known that it did not leave.
  if (record.rules === "hosted" && record.failure?.class === "proposal" && reason !== PROPOSAL_TOO_LARGE) return signingUnknown(record);
  if (reason === undefined) return { status: "indeterminate", reason: "RFQ agreement signature is pending", record };
  return reason === PROPOSAL_TOO_LARGE
    ? admissionFailure({ ...refuseMessage("negotiation.message_too_large"), reason,
        sentence: "Your Agreement proposal is too long. It wasn't sent." }, record)
    : { status: "rejected", reason, record };
}

export function validProposalState(record: Readonly<DurableRfqLifecycleRecord>): boolean {
  if (record.proposalPending === undefined && record.failure?.class !== "proposal") return true;
  return record.role === "buyer" && record.session.status === "accepted" && record.agreement === undefined &&
    (record.proposalPending !== undefined
      ? record.proposalPending === true && record.failure === undefined
      : record.failure?.packetId === undefined &&
        (record.failure?.reason === PROPOSAL_TOO_LARGE || record.failure?.reason === PROPOSAL_FAILED));
}

function outcome(record: Readonly<DurableRfqLifecycleRecord>, sentence: string): string {
  return record.agreement || record.agreementProposal ? sentence : nothingHappened(sentence);
}

// Only the lifecycle knows whether a signature was saved after acceptance.
function nextRecord<TSignature>(
  record: Readonly<DurableRfqLifecycleRecord<TSignature>>,
  now: number,
  patch: Parameters<typeof advanceRecord<TSignature>>[2],
): DurableRfqLifecycleRecord<TSignature> {
  const next = advanceRecord(record, now, patch);
  if (record.rules === "hosted" && record.session.status === "accepted" && next.session.terminalReason !== undefined) {
    next.session.terminalReason = outcome(next, next.session.terminalReason);
    if (next.failure?.class === "timeout") next.failure.reason = next.session.terminalReason;
  }
  if (next.agreement || next.failure || next.session.status !== "accepted") delete next.proposalPending;
  return next;
}

const READ_ONLY = { status: "unavailable" as const, reason: "The saved negotiation is read-only." };

function failureReason(failure: DurableRfqLifecycleFailure, ordinary: boolean): string {
  return !ordinary && failure.class === "transport" ? DELIVERY_REFUSED : failure.reason;
}

function captureTransportResult(
  value: unknown,
  allowAbsent: boolean,
  numbered: boolean,
  ordinary: boolean,
  hosted = !ordinary,
): RfqLifecycleTransportResult {
  const malformed = () => new DacsError("RFQ lifecycle transport result is malformed");
  if (ordinary) value = snapshot(value, "RFQ lifecycle transport result");
  if (!isRecord(value) || nodeTypes.isProxy(value)) throw malformed();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw malformed();
  const count = Reflect.ownKeys(value).length;
  const field = (name: string): unknown => {
    const descriptor = Object.getOwnPropertyDescriptor(value, name);
    if (!descriptor?.enumerable || !("value" in descriptor)) throw malformed();
    return descriptor.value;
  };
  const disposition = field("disposition");
  if (disposition === "acknowledged" && !ordinary && numbered && (hosted || count !== 1)) {
    const verifiedAt = field("verifiedAt");
    if (count !== 2 || typeof verifiedAt !== "number" || !Number.isSafeInteger(verifiedAt) || verifiedAt < 0) throw malformed();
    return { disposition, verifiedAt };
  }
  if (count === 1 && disposition === "acknowledged") return { disposition };
  if (count === 1 && allowAbsent && disposition === "absent") return { disposition };
  if (count !== 2 || (disposition !== "rejected" && disposition !== "indeterminate")) throw malformed();
  const reason = field("reason");
  if (ordinary) {
    if (!isNonEmptyCanonical(reason)) throw malformed();
    return { disposition, reason };
  }
  // Legacy behavior keeps a fixed sentence and inspects only short diagnostics.
  if (typeof reason !== "string" ||
      (reason.length <= 512 && !isNonEmptyCanonical(snapshot(reason, "RFQ transport reason")))) {
    throw malformed();
  }
  return { disposition, reason: disposition === "rejected" ? DELIVERY_REFUSED : DELIVERY_UNCONFIRMED };
}

// In-memory transports may be shared or wrapped. Keep the receipt format local
// to this publication or reconciliation without changing the packet or transport API.
const timedReceipts = new AsyncLocalStorage<boolean>();

function storeKey(role: DurableRfqLifecycleRole, jobId: string): string {
  return `${role}\u0000${jobId}`;
}

export function createInMemoryDurableRfqLifecycleStore<TSignature = unknown>():
  DurableRfqLifecycleStore<TSignature> {
  const records = new Map<string, DurableRfqLifecycleRecord<TSignature>>();
  return {
    load(role, jobId) {
      const existing = records.get(storeKey(role, jobId));
      if (!existing) return { status: "missing" };
      try {
        return { status: "ok", record: captureRecord<TSignature>(existing) };
      } catch (cause) {
        return {
          status: "corrupt",
          reason: cause instanceof Error ? cause.message : "record is corrupt",
        };
      }
    },
    create(candidate) {
      let record: Readonly<DurableRfqLifecycleRecord<TSignature>>;
      try {
        record = captureRecord(candidate);
      } catch (cause) {
        return {
          status: "corrupt",
          reason: cause instanceof Error ? cause.message : "record is corrupt",
        };
      }
      const key = storeKey(record.role, record.jobId);
      const existing = records.get(key);
      if (existing) {
        try {
          const owned = captureRecord<TSignature>(existing);
          return owned.bindingHash === record.bindingHash
            ? { status: "existing", record: owned }
            : { status: "conflict", reason: "jobId already binds another RFQ" };
        } catch (cause) {
          return {
            status: "corrupt",
            reason: cause instanceof Error ? cause.message : "record is corrupt",
          };
        }
      }
      records.set(key, structuredClone(record));
      return { status: "created", record };
    },
    compareAndSwap(role, jobId, expectedRevision, candidate) {
      const key = storeKey(role, jobId);
      const existing = records.get(key);
      if (!existing) return { status: "missing" };
      if (existing.revision !== expectedRevision) return { status: "stale" };
      let next: Readonly<DurableRfqLifecycleRecord<TSignature>>;
      try {
        next = captureRecord(candidate);
      } catch (cause) {
        return {
          status: "corrupt",
          reason: cause instanceof Error ? cause.message : "record is corrupt",
        };
      }
      if (
        next.role !== role ||
        next.jobId !== jobId ||
        next.revision !== expectedRevision + 1 ||
        next.bindingHash !== existing.bindingHash ||
        next.createdAt !== existing.createdAt ||
        next.updatedAt < existing.updatedAt
      ) {
        return { status: "corrupt", reason: "CAS attempted a non-monotonic write" };
      }
      const transitionViolation = durableRfqLifecycleTransitionViolation<TSignature>(
        existing,
        next,
      );
      if (transitionViolation !== null) {
        return { status: "corrupt", reason: transitionViolation };
      }
      records.set(key, structuredClone(next));
      return { status: "written", record: next };
    },
  };
}

/** Deterministic confidential-member queue for tests and local two-agent runs. */
export function createInMemoryRfqLifecycleNetwork<TSignature = unknown>():
  InMemoryRfqLifecycleNetwork<TSignature> {
  const packets = new Map<string, RfqLifecyclePacket<TSignature>>();
  const verified = new Map<string, number>();
  const receipt = (packet: RfqLifecyclePacket<TSignature>) => packet.kind === "turn" && (timedReceipts.getStore() ?? phaseOneWire)
    ? { disposition: "acknowledged" as const, verifiedAt: verified.get(packet.packetId)! }
    : { disposition: "acknowledged" as const };
  const queues = new Map<string, string[]>();
  return {
    transport: {
      async publish(candidate) {
        let packet: RfqLifecyclePacket<TSignature>;
        try {
          packet = capturePacket(candidate);
        } catch (cause) {
          return {
            disposition: "rejected",
            reason: cause instanceof Error ? cause.message : "packet is malformed",
          };
        }
        const existing = packets.get(packet.packetId);
        if (existing !== undefined) {
          return canonicalize(existing) === canonicalize(packet)
            ? receipt(packet)
            : {
                disposition: "rejected",
                reason: "packetId is already bound to different bytes",
              };
        }
        if (packet.kind === "turn") verified.set(packet.packetId, Date.now());
        packets.set(packet.packetId, structuredClone(packet));
        const queue = queues.get(packet.recipient) ?? [];
        queue.push(packet.packetId);
        queues.set(packet.recipient, queue);
        return receipt(packet);
      },
      async reconcile(candidate) {
        let packet: RfqLifecyclePacket<TSignature>;
        try {
          packet = capturePacket(candidate);
        } catch (cause) {
          return {
            disposition: "rejected",
            reason: cause instanceof Error ? cause.message : "packet is malformed",
          };
        }
        const existing = packets.get(packet.packetId);
        if (existing === undefined) return { disposition: "absent" };
        return canonicalize(existing) === canonicalize(packet)
          ? receipt(packet)
          : {
              disposition: "rejected",
              reason: "packetId is bound to different bytes",
            };
      },
    },
    take(recipient) {
      const queue = queues.get(recipient);
      const packetId = queue?.shift();
      if (packetId === undefined) return undefined;
      const packet = packets.get(packetId);
      return packet === undefined
        ? undefined
        : capturePacket<TSignature>(packet);
    },
    pending(recipient) {
      return queues.get(recipient)?.length ?? 0;
    },
  };
}

function loadFailure<TSignature>(
  loaded: Exclude<DurableRfqRecordLoad<TSignature>, { status: "ok" }>,
): DurableRfqLifecycleResult<TSignature> {
  if (loaded.status === "missing") {
    return refused("negotiation.talk_unknown", "rejected", {
      reason: "RFQ lifecycle job does not exist",
    });
  }
  if (loaded.status === "unavailable") {
    return { status: "indeterminate", reason: loaded.reason };
  }
  return {
    status: "rejected",
    reason:
      loaded.status === "unsupported"
        ? `RFQ lifecycle store version ${loaded.version} is unsupported`
        : loaded.reason,
  };
}

/**
 * What `receive` answers the other side. Every proven refusal carries the
 * record it was proven on. Without a readable record nothing is known yet.
 */
function provenAnswer<TSignature>(
  result: DurableRfqLifecycleResult<TSignature>,
): DurableRfqLifecycleResult<TSignature> {
  return result.status === "rejected" && result.record === undefined
    ? { ...result, status: "indeterminate" }
    : result;
}

function admissionFailure<TSignature>(input: {
  decision: "fail" | "indeterminate" | "error";
  reason: string;
  code?: NegotiationTurnCode | NegotiationMessageCode;
  sentence?: string;
}, record?: Readonly<DurableRfqLifecycleRecord<TSignature>>):
  DurableRfqLifecycleResult<TSignature> {
  const { decision, reason, code, sentence } = input;
  return {
    status: decision === "indeterminate" ? "indeterminate" : "rejected",
    reason,
    ...(code === undefined ? {} : { code }),
    ...(sentence === undefined ? {} : { sentence }),
    ...(record === undefined ? {} : { record }),
  };
}

/** A refusal with its code and sentence; `more.reason` is the cause for logs where one is known. */
function refused<TSignature>(
  code: NegotiationTurnCode,
  status: "rejected" | "indeterminate" | "conflict" = "rejected",
  more: { reason?: string; record?: Readonly<DurableRfqLifecycleRecord<TSignature>> } = {},
): DurableRfqLifecycleResult<TSignature> {
  const { sentence, reason } = refuseTurnUnderRules(code, more.record?.rules !== "hosted");
  return { status, code, sentence, reason, ...more };
}

function packetReason(
  result: Exclude<RfqLifecycleTransportResult, { disposition: "absent" }>,
): string | undefined {
  return result.disposition === "acknowledged" ? undefined : result.reason;
}

function authorityFromInput(
  input: OpenDurableRfqLifecycleInput,
): DurableRfqAgreementAuthority {
  return snapshot(
    {
      verifiedListing: input.verifiedListing,
      buyer: input.buyer,
      seller: input.seller,
      ...(input.selectedRail === undefined
        ? {}
        : { selectedRail: input.selectedRail as PaymentRailRef }),
      ...(input.payoutBindings === undefined
        ? {}
        : { payoutBindings: input.payoutBindings as PayoutBinding[] }),
    },
    "RFQ agreement authority",
  );
}

function makePacket<TSignature>(
  record: Readonly<DurableRfqLifecycleRecord<TSignature>>,
  content:
    | { kind: "turn"; message: RfqMessageBytes<TSignature> }
    | {
        kind: "agreement-proposal";
        plan: FixedPriceAgreementSigningPlan;
        buyerContribution: FixedPriceAgreementSignatureContribution;
      }
    | {
        kind: "agreement-contribution";
        sellerContribution: FixedPriceAgreementSignatureContribution;
      },
): Readonly<RfqLifecyclePacket<TSignature>> {
  return withPacketId({
    packetVersion: "1",
    jobId: record.jobId,
    channelId: record.channelId,
    sender: roleClaim(record, record.role),
    recipient: roleClaim(record, otherRole(record.role)),
    ...content,
  } as Omit<RfqLifecyclePacket<TSignature>, "packetId">);
}

function trustedNow(nowMs: () => number): number {
  const value = nowMs();
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new DacsError("durable RFQ clock returned an invalid unix-ms value");
  }
  return value;
}

/**
 * Check the deadline on turns, explicit sweeps and legacy reads. A timed-out
 * buyer with a saved signature keeps the accepted talk and records a failure.
 */
export async function readCurrentRfq<TSignature>(
  load: () => Promise<DurableRfqRecordLoad<TSignature>>,
  write: (prior: Readonly<DurableRfqLifecycleRecord<TSignature>>, next: DurableRfqLifecycleRecord<TSignature>) =>
    Promise<DurableRfqRecordWrite<TSignature>> | DurableRfqRecordWrite<TSignature>,
  nowMs: () => number,
  checkTimeout: boolean | ((record: Readonly<DurableRfqLifecycleRecord<TSignature>>, now: number) => number | null) = true,
): Promise<
  | (Extract<DurableRfqRecordLoad<TSignature>, { status: "ok" }> & { now: number; ended: boolean })
  | Exclude<DurableRfqRecordLoad<TSignature>, { status: "ok" }>
> {
  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
    const loaded = await load();
    if (loaded.status !== "ok") return loaded;
    const { record } = loaded;
    let now: number;
    let limit: number | null;
    try {
      now = Math.max(trustedNow(nowMs), record.updatedAt);
      limit = typeof checkTimeout === "function" ? checkTimeout(record, now)
        : checkTimeout || phaseOneWire ? deadlineOf(record) : null;
    } catch (cause) {
      return {
        status: "unavailable",
        reason: cause instanceof DacsError ? cause.message : "RFQ clock failed",
      };
    }
    const closed = limit === null || record.agreement?.finalized !== undefined || record.failure !== undefined
      ? record.session
      : closeIfOverdue(record.session, now, limit);
    if (closed === record.session) return { ...loaded, now, ended: false };
    const written = await write(
      record,
      nextRecord(record, now, {
        session: record.agreement === undefined ? closed : record.session,
        failure: {
          failureVersion: "1",
          class: "timeout",
          reason: closed.terminalReason!,
          recordedAt: now,
        },
      }),
    );
    if (written.status === "written") return { status: "ok", record: written.record, now, ended: true };
    if ("reason" in written || "version" in written) return written;
    if (written.status === "missing") return { status: "missing" };
  }
  return { status: "unavailable", reason: "RFQ lifecycle state changed concurrently" };
}

function bindCallable<T>(owner: object, key: string, label: string): T {
  let candidate: unknown;
  try {
    candidate = (owner as DataRecord)[key];
  } catch (cause) {
    throw new DacsError(`${label} cannot be inspected safely`, { cause });
  }
  if (typeof candidate !== "function" || nodeTypes.isProxy(candidate)) {
    throw new DacsError(`${label} must be a non-Proxy function`);
  }
  return candidate.bind(owner) as T;
}

function captureLifecycleAgreementSigner(value: AgreementSigner): AgreementSigner {
  if (value === null || typeof value !== "object" || nodeTypes.isProxy(value)) {
    throw new DacsError("RFQ agreement signer is unsafe");
  }
  let descriptors: PropertyDescriptorMap;
  try {
    descriptors = Object.getOwnPropertyDescriptors(value);
  } catch (cause) {
    throw new DacsError("RFQ agreement signer cannot be inspected safely", {
      cause,
    });
  }
  const party = descriptors.party?.value as unknown;
  const algorithm = descriptors.algorithm?.value as unknown;
  const sign = descriptors.sign?.value as unknown;
  if (
    Reflect.ownKeys(value).length !== 3 ||
    !isNonEmptyCanonical(party) ||
    typeof algorithm !== "string" ||
    !SIGNATURE_ALGORITHMS.has(algorithm) ||
    typeof sign !== "function" ||
    nodeTypes.isProxy(sign)
  ) {
    throw new DacsError("RFQ agreement signer is malformed");
  }
  return Object.freeze({
    party,
    algorithm: algorithm as AgreementSigner["algorithm"],
    sign: sign.bind(value) as AgreementSigner["sign"],
  });
}

export function createDurableRfqLifecycleClient<TSignature = unknown>(
  options: DurableRfqLifecycleClientOptions<TSignature> & Required<Pick<DurableRfqLifecycleClientOptions<TSignature>,
    "numberFloor" | "mayConfirmReply" | "firstArrival" | "firstSubmitted">>,
): Required<DurableRfqLifecycleClient<TSignature>>;
export function createDurableRfqLifecycleClient<TSignature = unknown>(
  options: DurableRfqLifecycleClientOptions<TSignature>,
): DurableRfqLifecycleClient<TSignature>;
export function createDurableRfqLifecycleClient<TSignature = unknown>(
  options: DurableRfqLifecycleClientOptions<TSignature>,
): DurableRfqLifecycleClient<TSignature> {
  if (options === null || typeof options !== "object" || nodeTypes.isProxy(options)) {
    throw new DacsError("durable RFQ lifecycle options are malformed or unsafe");
  }
  let role: DurableRfqLifecycleRole;
  let store: DurableRfqLifecycleStore<TSignature>;
  let transport: DurableRfqLifecycleTransport<TSignature>;
  let signerSource: AgreementSigner;
  try {
    role = options.role;
    store = options.store;
    transport = options.transport;
    signerSource = options.agreementSigner;
  } catch (cause) {
    throw new DacsError("durable RFQ lifecycle options cannot be inspected safely", {
      cause,
    });
  }
  if (
    (role !== "buyer" && role !== "seller") ||
    store === null ||
    typeof store !== "object" ||
    nodeTypes.isProxy(store) ||
    transport === null ||
    typeof transport !== "object" ||
    nodeTypes.isProxy(transport)
  ) {
    throw new DacsError("durable RFQ lifecycle options are malformed or unsafe");
  }
  const storeLoad = bindCallable<DurableRfqLifecycleStore<TSignature>["load"]>(
    store,
    "load",
    "RFQ lifecycle store.load",
  );
  const storeCreate = bindCallable<DurableRfqLifecycleStore<TSignature>["create"]>(
    store,
    "create",
    "RFQ lifecycle store.create",
  );
  const storeCompareAndSwap = bindCallable<
    DurableRfqLifecycleStore<TSignature>["compareAndSwap"]
  >(store, "compareAndSwap", "RFQ lifecycle store.compareAndSwap");
  const transportPublish = bindCallable<
    DurableRfqLifecycleTransport<TSignature>["publish"]
  >(transport, "publish", "RFQ lifecycle transport.publish");
  const transportReconcile = bindCallable<
    DurableRfqLifecycleTransport<TSignature>["reconcile"]
  >(transport, "reconcile", "RFQ lifecycle transport.reconcile");
  const signChannelMessage = bindCallable<RfqChannelMessageSigner<TSignature>>(
    options,
    "signChannelMessage",
    "RFQ lifecycle signChannelMessage",
  );
  const verifyAgreementContribution = bindCallable<
    FixedPriceAgreementContributionVerifier
  >(
    options,
    "verifyAgreementContribution",
    "RFQ lifecycle verifyAgreementContribution",
  );
  const mayCosign = options.mayCosign === undefined
    ? undefined
    : bindCallable<NonNullable<typeof options.mayCosign>>(
        options,
        "mayCosign",
        "RFQ lifecycle mayCosign",
      );
  const nowMs = bindCallable<() => number>(
    options,
    "nowMs",
    "RFQ lifecycle nowMs",
  );
  const hooks = ["numberFloor", "mayConfirmReply", "firstArrival", "firstSubmitted"] as const;
  const rules = hooks.some(key => key in options) ? "hosted" : phaseOneWire ? "two-sided" : "ordinary";
  const standalone = rules !== "hosted";
  const ordinary = rules === "ordinary";
  const hook = <K extends typeof hooks[number]>(key: K) => standalone ? undefined :
    bindCallable<NonNullable<typeof options[K]>>(options, key, key);
  const numberFloor = hook("numberFloor");
  const mayConfirmReply = hook("mayConfirmReply");
  const firstArrival = hook("firstArrival");
  const firstSubmitted = hook("firstSubmitted");
  const agreementSigner = captureLifecycleAgreementSigner(signerSource);

  // A legacy record can be advanced if its history passes current checks.
  // An older archive still permits expiry only. Neither gains fields on read.
  const readOnly = (record: RecordView) => !record.processedMessages &&
    recordViolation({ ...record, processedMessages: [] }) !== null;

  async function load(jobId: string) {
    let raw: unknown;
    try {
      raw = await storeLoad(role, jobId);
    } catch {
      return {
        status: "unavailable" as const,
        reason: "RFQ lifecycle store load failed",
      };
    }
    try {
      const loaded = captureLoadResult<TSignature>(raw);
      if (loaded.status !== "ok") return loaded;
      if ((loaded.record.rules ?? "ordinary") !== rules) {
        return { status: "unavailable" as const, reason: "RFQ lifecycle rules differ from the saved negotiation" };
      }
      return loaded;
    } catch (cause) {
      return {
        status: "corrupt" as const,
        reason:
          cause instanceof Error
            ? cause.message
            : "RFQ lifecycle store load result is malformed",
      };
    }
  }

  async function compareAndSwap(
    jobId: string,
    expectedRevision: number,
    next: Readonly<DurableRfqLifecycleRecord<TSignature>>,
  ): Promise<DurableRfqRecordWrite<TSignature>> {
    let raw: unknown;
    try {
      raw = await storeCompareAndSwap(role, jobId, expectedRevision, next);
    } catch {
      return {
        status: "unavailable",
        reason: "RFQ lifecycle store write failed",
      };
    }
    try {
      const result = captureWriteResult<TSignature>(raw);
      if (
        result.status === "written" &&
        canonicalize(result.record) !== canonicalize(next)
      ) {
        return {
          status: "corrupt",
          reason: "RFQ lifecycle store returned a different written record",
        };
      }
      return result;
    } catch (cause) {
      return {
        status: "corrupt",
        reason:
          cause instanceof Error
            ? cause.message
            : "RFQ lifecycle store write result is malformed",
      };
    }
  }

  async function write(
    prior: Readonly<DurableRfqLifecycleRecord<TSignature>>,
    next: Readonly<DurableRfqLifecycleRecord<TSignature>>,
  ): Promise<DurableRfqLifecycleResult<TSignature>> {
    const result = await compareAndSwap(prior.jobId, prior.revision, next);
    if (result.status === "written") return { status: "ready", record: result.record };
    if (result.status === "stale") {
      return { status: "conflict", reason: "RFQ lifecycle state changed concurrently" };
    }
    if (result.status === "missing") {
      return { status: "rejected", reason: "RFQ lifecycle job disappeared" };
    }
    if (result.status === "unsupported") {
      return {
        status: "rejected",
        reason: `RFQ lifecycle store version ${result.version} is unsupported`,
      };
    }
    if (result.status === "unavailable") {
      return refused("negotiation.not_saved", "indeterminate", { reason: result.reason });
    }
    return {
      status: "rejected",
      reason:
        "reason" in result
          ? result.reason
          : "RFQ lifecycle state changed concurrently",
    };
  }

  type RecordView = Readonly<DurableRfqLifecycleRecord<TSignature>>;
  const waiting = (record: RecordView) =>
    ({ status: "indeterminate" as const, reason: "RFQ delivery proof pending", record });

  // Ordinary clients report the write result directly, even after signing.
  const signatureWriteFailure = (result: DurableRfqLifecycleResult<TSignature>, record: RecordView) =>
    ordinary || result.status === "indeterminate" ? result : signingUnknown(record);

  async function reserveSigning(
    record: RecordView, now: number, plan: Readonly<FixedPriceAgreementSigningPlan>,
  ): Promise<DurableRfqLifecycleResult<TSignature>> {
    if (standalone) {
      if (role === "seller" || agreementSigner.algorithm === "ed25519") return { status: "ready", record };
      const held = await write(record, nextRecord(record, now, { proposalPending: true }));
      if (held.status !== "ready") return held;
      const check = await changedSince(held.record);
      return check.ok ? held : check.result;
    }
    if (record.agreementSigning !== "unattempted") return signingUnknown(record);
    if (refusedStop(record)) return waiting(record);
    if (record.draft?.type === "abort" || unconfirmed(record).stop) {
      return refused("negotiation.turn_not_yours", "rejected", { record });
    }
    // Reserve variable-width proposals in the same revision as the signer.
    const reserved = await write(record, nextRecord(record, now, {
      agreementSigning: "reserved",
      ...(role === "buyer" && agreementSigner.algorithm !== "ed25519" && { proposalPending: true as const }),
    }));
    if (reserved.status !== "ready") return reserved;
    const saved = reserved.record;
    const check = await changedSince(saved, plan);
    if (check.ok && (role === "seller" || Math.abs(plan.draft.generatedAt - check.now) <= GENERATED_AT_SKEW_MS)) {
      return reserved;
    }

    // Only this branch knows that control never reached either signer. Never
    // rebase the undo onto a later revision, even if it is still reserved.
    const failure = check.ok ? refused("negotiation.turn_late", "rejected", { record: saved }) : check.result;
    if (failure.status === "conflict" || (failure.record && failure.record.revision !== saved.revision)) return failure;
    const next = nextRecord(saved, check.now ?? saved.updatedAt, { agreementSigning: "unattempted" });
    delete next.proposalPending;
    const permit = { prior: canonicalize(saved), next: canonicalize(next), live: true };
    try {
      const undone = await signingUndo.run(permit, () => write(saved, next));
      if (undone.status !== "ready") return signingUnknown(saved);
      return failure.record ? { ...failure, record: undone.record } : failure;
    } finally {
      permit.live = false;
    }
  }

  const savedFailure = (record: RecordView): DurableRfqLifecycleResult<TSignature> =>
    record.failure!.class === "proposal" ? proposalResult(record) :
    record.failure!.class === "timeout"
      ? refused("negotiation.turn_late", "rejected", { reason: failureReason(record.failure!, ordinary), record })
      : { status: "rejected", reason: failureReason(record.failure!, ordinary), record };

  function routed(record: RecordView, packet: RfqLifecyclePacket<TSignature>) {
    return packet.jobId === record.jobId && packet.channelId === record.channelId &&
      packet.recipient === roleClaim(record, role) && packet.sender === roleClaim(record, otherRole(role));
  }

  function proofFor(record: RecordView, now: number, proof: SavedProof<TSignature>, target?: string) {
    if (record.failure || record.agreement) return;
    const { answer, stop } = unconfirmed(record);
    const own = record.wrongMessage ? stop : answer ?? stop;
    if (!own || (target !== undefined && own.packet.packetId !== target)) return;
    if (record.wrongMessage ? !needsInvalidStop(record) : turnRefusal(record.session, own.message, false, "local", false) !== null) return;
    const window = confirmationWindow(record, own, firstSubmitted, now);
    const { start, eligible } = window;
    const end = record.wrongMessage ? Math.min(window.end, preStopDeadline(record, firstSubmitted, now)) : window.end;
    if (!eligible) return;
    if ("disposition" in proof) {
      return proof.verifiedAt >= start && proof.verifiedAt <= end && proof.verifiedAt <= now ? own : undefined;
    }
    if (!routed(record, proof) || record.inboxPacketIds.includes(proof.packetId)) return;
    const peer = negotiationMembers(record.session)[role === "buyer" ? 1 : 0];
    const read = readNegotiationEnvelope(
      Buffer.from(proof.message, "base64url"),
      record.channelId,
      [peer],
    );
    if (read.decision !== "pass" || read.unsigned.sender !== proof.sender ||
        read.unsigned.sequence <= own.message.sequence || read.unsigned.refs?.repliesTo !== own.message.sequence ||
        read.unsigned.sequence === stop?.message.sequence) return;
    const mayConfirm = mayConfirmReply ? mayConfirmReply(read.messageHash) : Math.max(now, trustedNow(nowMs)) <= end;
    if (typeof mayConfirm !== "boolean") throw new DacsError("RFQ reply verdict unavailable");
    return mayConfirm ? own : undefined;
  }

  /** `checkTimeout` false reads without ending the talk; an ordinary negotiation ends only on turns and sweeps. */
  async function current(
    jobId: string, proof?: SavedProof<TSignature>, target?: string, local = false, statusOnly = false, checkTimeout = !ordinary,
  ) {
    let credit: OwnMessage | undefined;
    const loaded = await readCurrentRfq<TSignature>(
      () => load(jobId),
      (prior, next) => compareAndSwap(jobId, prior.revision, next),
      nowMs,
      (record, now) => {
        if (standalone || !record.processedMessages) return checkTimeout && !local ? deadlineOf(record) : null;
        credit = proof && proofFor(record, now, proof, target);
        if (record.wrongMessage && !local && !credit) preStopDeadline(record, firstSubmitted, now);
        return local || credit ? null : deadlineOf(record, firstSubmitted, now);
      },
    );
    if (loaded.status === "ok" && !statusOnly && readOnly(loaded.record)) return READ_ONLY;
    return loaded.status === "ok" ? { ...loaded, credit } : loaded;
  }
  /** Reads for a turn, so an ordinary negotiation is checked against its deadline too. */
  const onTime = (jobId: string, proof?: SavedProof<TSignature>) =>
    current(jobId, proof, undefined, false, false, true);
  /** Reads what is saved; only a negotiation of a price-talk host may end here. */
  const inspect = async (jobId: string) => {
    if (!ordinary) return current(jobId);
    const loaded = await load(jobId);
    return loaded.status === "ok" && readOnly(loaded.record) ? READ_ONLY : loaded;
  };

  const mismatchedProof = (record: RecordView) =>
    ({ status: "rejected" as const, reason: "RFQ proof does not match the pending packet and time", record });

  async function updateOutbox(
    jobId: string,
    packetId: string,
    observed: Exclude<RfqLifecycleTransportResult, { disposition: "absent" }> | RfqLifecycleTurnPacket<TSignature>,
    local = false,
  ): Promise<DurableRfqLifecycleResult<TSignature>> {
    let result = "disposition" in observed ? observed : { disposition: "acknowledged" as const };
    const proof = "kind" in observed || "verifiedAt" in observed ? observed : undefined;
    for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
      const loaded = await current(jobId, proof, packetId, local);
      if (loaded.status !== "ok") return loadFailure(loaded);
      const index = loaded.record.outbox.findIndex(
        (entry) => entry.packet.packetId === packetId,
      );
      if (index < 0) {
        return { status: "rejected", reason: "RFQ outbox packet is missing" };
      }
      if (local && loaded.record.outbox[index]!.packet.kind !== "turn") {
        return { status: "rejected", reason: "RFQ proof requires a numbered packet", record: loaded.record };
      }
      if (loaded.record.failure !== undefined) {
        if (ordinary) return { status: "rejected", reason: failureReason(loaded.record.failure, true), record: loaded.record };
        return savedFailure(loaded.record);
      }
      if (!standalone && loaded.record.outbox[index]!.packet.kind !== "turn" && loaded.record.agreement?.finalized !== undefined) {
        return { status: "ready", record: loaded.record };
      }
      const currentEntry = loaded.record.outbox[index]!;
      if (currentEntry.state === "acknowledged") {
        return { status: "ready", record: loaded.record };
      }
      if (currentEntry.state === "rejected") {
        return {
          status: "rejected",
          reason: outcome(loaded.record, DELIVERY_REFUSED),
          record: loaded.record,
        };
      }
      if (!ordinary && "reason" in result && (result.reason === DELIVERY_REFUSED || result.reason === DELIVERY_UNCONFIRMED)) {
        result = { ...result, reason: outcome(loaded.record, result.reason) };
      }
      if (standalone && !ordinary && loaded.record.agreement?.finalized && result.disposition === "rejected") {
        result = { disposition: "indeterminate", reason: DELIVERY_UNCONFIRMED };
      }
      const observedAt = loaded.now;
      const own = ownMessage(loaded.record, index);
      if (ordinary) {
        const code = own === null
          ? null
          : turnRefusal(loaded.record.session, own.message, loaded.record.agreement !== undefined);
        if (code !== null && result.disposition === "acknowledged") {
          return refused(code, "rejected", { record: loaded.record });
        }
      } else if (own && !loaded.record.wrongMessage && !canSend(loaded.record, observedAt)) {
        return refusedAfterEnd(loaded.record);
      }
      if (!standalone && own && result.disposition === "acknowledged" && loaded.credit?.index !== index) {
        if (unconfirmed(loaded.record).answer && own.message.type === "abort") return waiting(loaded.record);
        return mismatchedProof(loaded.record);
      }
      // A refused local seller stop ends this talk without claiming delivery.
      const refusedStop = !ordinary && role === "seller" && own?.message.type === "abort" &&
        !loaded.record.wrongMessage && result.disposition === "rejected" &&
        turnRefusal(loaded.record.session, own.message, false, "local", false) === null;
      const confirmed = own !== null && (result.disposition === "acknowledged" || refusedStop)
        ? confirmation(loaded.record, own, observedAt)
        : null;
      const outbox = structuredClone(loaded.record.outbox);
      outbox[index] = {
        ...outbox[index]!,
        state: result.disposition,
        attempts: outbox[index]!.attempts + (local ? 0 : 1),
        updatedAt: observedAt,
        ...(packetReason(result) === undefined
          ? { reason: undefined }
          : { reason: packetReason(result) }),
      };
      if (outbox[index]!.reason === undefined) delete outbox[index]!.reason;
      const written = await compareAndSwap(
        jobId,
        loaded.record.revision,
        nextRecord(loaded.record, observedAt, {
          ...confirmed,
          outbox,
          ...(result.disposition === "rejected" && (ordinary || own === null)
            ? {
                failure: {
                  failureVersion: "1" as const,
                  class: "transport" as const,
                  packetId,
                  reason: result.reason,
                  recordedAt: observedAt,
                },
              }
            : {}),
        }),
      );
      if (written.status === "stale") continue;
      if (written.status === "written") {
        return {
          status: result.disposition === "acknowledged" ? "ready" : result.disposition,
          ...(result.disposition === "acknowledged" ? {} : { reason: result.reason }),
          record: written.record,
        } as DurableRfqLifecycleResult<TSignature>;
      }
      if (written.status === "missing") {
        return { status: "rejected", reason: "RFQ lifecycle job disappeared" };
      }
      if (written.status === "unsupported") {
        return {
          status: "rejected",
          reason: `RFQ lifecycle store version ${written.version} is unsupported`,
        };
      }
      if (written.status === "unavailable") {
        return { status: "indeterminate", reason: written.reason };
      }
      return {
        status: "rejected",
        reason:
          "reason" in written
            ? written.reason
            : "RFQ lifecycle state changed concurrently",
      };
    }
    return { status: "conflict", reason: "RFQ outbox CAS retry limit reached" };
  }

  function canSend(record: RecordView, now: number): boolean {
    if (record.failure || record.agreement) return false;
    if (!record.wrongMessage) return ["open", "accepted"].includes(record.session.status);
    const { stop } = unconfirmed(record);
    return needsInvalidStop(record) && now <= preStopDeadline(record, firstSubmitted, now) &&
      (!stop || now <= confirmationWindow(record, stop, firstSubmitted, now).end);
  }

  async function retryRound(record: RecordView, resumed = false): Promise<DurableRfqLifecycleResult<TSignature>> {
    const { answer, stop } = unconfirmed(record);
    const pending = record.draft ?? stop?.message ?? answer?.message;
    const legacy = !standalone && legacyOpen(record);
    if (legacy && pending && pending.type !== "abort" && pending.type !== "reject") {
      return refused("negotiation.talk_legacy", "rejected", { record });
    }
    const ready = { status: "ready" as const, record };
    if (record.agreement) {
      if (record.agreement.finalized !== undefined && (!standalone || role === "buyer")) return ready;
      const pending = record.outbox.find(({ packet, state }) => packet.kind !== "turn" &&
        (state === "pending" || state === "indeterminate"));
      return pending ? redrive(pending.packet) : ready;
    }
    if (!record.wrongMessage && !canSend(record, record.updatedAt)) return ready;
    if (record.wrongMessage && !needsInvalidStop(record)) return ready;
    const retryAnswer = answer && !(standalone && (stop || record.draft)) && !record.wrongMessage && (!legacy || answer.message.type === "reject");
    const first = retryAnswer ? await redrive(record.outbox[answer.index]!.packet) : ready;
    if (first.status === "rejected" || first.status === "conflict" || (!stop && !record.draft)) return first;
    const loaded = await current(record.jobId);
    if (loaded.status !== "ok") return loadFailure(loaded);
    const fresh = loaded.record;
    if (!canSend(fresh, loaded.now)) return refusedAfterEnd(fresh);
    let last: DurableRfqLifecycleResult<TSignature>;
    if (record.draft && canonicalize(fresh.draft ?? null) === canonicalize(record.draft)) last = await signDraft(fresh, resumed);
    else if (stop && unconfirmed(fresh).stop?.index === stop.index) last = await redrive(fresh.outbox[stop.index]!.packet);
    else return { status: "conflict", reason: "RFQ intent changed meanwhile", record: fresh };
    return first.status === "ready" ? last : first;
  }

  // Only the call that just signed needs this distinction. Even a proven
  // delivery refusal cannot establish that the signature was never made.
  async function publishAfterSigning(
    packet: Readonly<RfqLifecyclePacket<TSignature>>,
  ): Promise<DurableRfqLifecycleResult<TSignature>> {
    const result = await publishPacket(packet);
    return !standalone && (result.status === "rejected" || result.status === "conflict")
      ? { ...result, status: "indeterminate" }
      : result;
  }

  async function publishPacket(
    packet: Readonly<RfqLifecyclePacket<TSignature>>,
  ): Promise<DurableRfqLifecycleResult<TSignature>> {
    if (!ordinary) {
      // A final may have arrived while reconciliation was checking for absence.
      const loaded = await current(packet.jobId);
      if (loaded.status !== "ok") return loadFailure(loaded);
      const { record, now } = loaded;
      if (packet.kind !== "turn") {
        if (record.failure) return savedFailure(record);
        if ((!standalone || role === "buyer") && (record.agreement?.finalized || packet.kind === "agreement-contribution")) return { status: "ready", record };
      }
      const entry = record.outbox.find((item) => item.packet.packetId === packet.packetId);
      const allowed = packet.kind === "turn" ? canSend(record, now) :
        record.session.status === "accepted" && (packet.kind === "agreement-contribution"
          ? standalone && role === "seller" && !!record.agreement?.finalized
          : role === "buyer" && record.agreement?.contributions.length === 1);
      if (!allowed || !entry || !["pending", "indeterminate"].includes(entry.state) ||
          (record.wrongMessage && unconfirmed(record).stop?.packet.packetId !== packet.packetId)) return refusedAfterEnd(record);
    }
    let result: Exclude<RfqLifecycleTransportResult, { disposition: "absent" }>;
    try {
      result = captureTransportResult(
        await timedReceipts.run(!ordinary, transportPublish, packet),
        false, packet.kind === "turn", ordinary, !standalone,
      ) as Exclude<RfqLifecycleTransportResult, { disposition: "absent" }>;
    } catch {
      result = { disposition: "indeterminate", reason: "RFQ transport publish threw" };
    }
    if (
      result.disposition !== "acknowledged" &&
      result.disposition !== "rejected" &&
      result.disposition !== "indeterminate"
    ) {
      result = {
        disposition: "indeterminate",
        reason: "RFQ transport returned malformed publication state",
      };
    }
    return updateOutbox(packet.jobId, packet.packetId, result);
  }

  /** Asks what became of a packet and sends the same bytes again only if they never arrived. */
  async function redrive(
    packet: Readonly<RfqLifecyclePacket<TSignature>>,
  ): Promise<DurableRfqLifecycleResult<TSignature>> {
    let result: RfqLifecycleTransportResult;
    try {
      result = captureTransportResult(await timedReceipts.run(!ordinary, transportReconcile, packet), true, packet.kind === "turn", ordinary, !standalone);
    } catch {
      result = { disposition: "indeterminate", reason: "RFQ reconciliation threw" };
    }
    return result.disposition === "absent"
      ? publishPacket(packet)
      : updateOutbox(packet.jobId, packet.packetId, result);
  }

  /**
   * Shows the saved draft to the signer and sends the signed message. The
   * signer may take minutes, so the talk and its time are read again before
   * anything is saved or sent. After a restart the same text is shown again.
   */
  async function signDraft(
    drafted: Readonly<DurableRfqLifecycleRecord<TSignature>>,
    resumed: boolean,
  ): Promise<DurableRfqLifecycleResult<TSignature>> {
    const draft = buildMessage(drafted.draft!, standalone);
    const unknown = (record = drafted) =>
      ({ status: "indeterminate" as const, reason: "RFQ channel signing outcome is unknown", record });
    let message: RfqMessageBytes<TSignature>;
    try {
      const signature = await signChannelMessage(draft, Object.freeze({ jobId: drafted.jobId, resumed }));
      message = Buffer.from(
        attachSignature(
          draft.message,
          signature as NegotiationSignature,
          ownMember(drafted), standalone,
        ),
      ).toString("base64url") as RfqMessageBytes<TSignature>;
    } catch {
      return standalone ? { status: "rejected", reason: "RFQ channel signing failed", record: drafted } : unknown();
    }
    const packet = makePacket(drafted, { kind: "turn", message });
    for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
      const loaded = await current(drafted.jobId);
      if (loaded.status !== "ok") return standalone ? loadFailure(loaded) : unknown();
      const { record, now } = loaded;
      if ((ordinary ? record.session.status === "timed-out" : !canSend(record, now)) ||
          canonicalize(record.draft ?? null) !== canonicalize(draft.message)) {
        if (!standalone) return unknown(record);
        if (record.session.status === "timed-out") return refused("negotiation.turn_late", "rejected", { record });
        const code = turnRefusal(record.session, draft.message, !!record.agreement, "local", ordinary);
        return code ? refused(code, "rejected", { record })
          : { status: "conflict", reason: "RFQ draft was signed or replaced meanwhile", record };
      }
      const staged = await write(
        record,
        nextRecord(record, now, {
          draft: null,
          outbox: [
            ...record.outbox,
            { packet, state: "pending", attempts: 0, queuedAt: now, updatedAt: now },
          ],
        }),
      );
      if (staged.status === "ready") return publishAfterSigning(packet);
      if (staged.status !== "conflict") return ordinary ? staged : provenAnswer(staged);
    }
    if (ordinary) return { status: "conflict", reason: "RFQ draft CAS retry limit reached" };
    return unknown();
  }

  // A refused local stop is not a receipt. It still rules out another stop
  // or a subsequent Agreement signature on this accepted talk.
  function refusedStop(record: RecordView) {
    return record.session.status === "accepted" && record.outbox.some(({ state }, index) =>
      state === "rejected" && ownMessage(record, index)?.message.type === "abort");
  }

  /** `seen` is the last number a policy decided on; its answer doesn't fit a later message. */
  async function enqueueTurn(
    jobId: string,
    type: UnsignedNegotiationMessage["type"],
    value: RfqProposal | string | null = "unspecified",
    seen?: number,
    automatic = false,
  ): Promise<DurableRfqLifecycleResult<TSignature>> {
    let owned: RfqProposal | string | null;
    try {
      owned = snapshot(value, "RFQ lifecycle turn body");
    } catch {
      return { status: "rejected", reason: "RFQ turn body is malformed" };
    }
    const loaded = await onTime(jobId);
    if (loaded.status !== "ok") return loadFailure(loaded);
    const { record, now } = loaded;
    const { session } = record;
    if (ordinary && record.failure) return { status: "rejected", reason: record.failure.reason, record };
    if (record.proposalPending) return proposalResult(record);
    if (record.failure) return savedFailure(record);
    if (session.status === "timed-out") {
      return refused("negotiation.turn_late", "rejected", { record });
    }
    if (type !== "abort" && type !== "reject" && !standalone && legacyOpen(record)) {
      return refused("negotiation.talk_legacy", "rejected", { record });
    }
    if (seen !== undefined && seen !== session.lastSequence) {
      return refused("negotiation.turn_reply", "rejected", { record });
    }
    const { answer, stop } = unconfirmed(record);
    if (!ordinary && refusedStop(record)) return waiting(record);
    if (automatic && !needsInvalidStop(record)) return refusedAfterEnd(record);
    if (!standalone && type === "abort" && owned === "invalid-message" && !automatic) {
      return { status: "rejected", reason: "RFQ invalid-message abort is reserved for invalid peer turns", record };
    }
    if (!ordinary && type === "abort" && (stop || record.draft?.type === "abort") && !automatic &&
        (session.status === "open" || session.status === "accepted")) return retryRound(record);
    if (!ordinary && record.draft?.type === "abort" && type !== "abort") return refused("negotiation.turn_not_yours", "rejected", { record });
    let floor: number;
    try {
      floor = numberFloor ? numberFloor(jobId) : 0;
      if (!Number.isSafeInteger(floor) || floor < 0) throw new RangeError();
    } catch {
      return { status: "indeterminate", reason: "RFQ number floor unavailable", record };
    }
    const message = ownTurn(record, type, owned, now, floor);
    // While a message of ours waits for its receipt, only a stop is possible.
    const code = automatic ? null : turnRefusal(
      answer === undefined && stop === undefined
        ? session
        : { ...session, expectedSender: roleClaim(record, otherRole(role)) },
      message,
      record.agreement !== undefined, "local", ordinary,
    );
    if (code !== null) return refused(code, "rejected", { record });
    if (type === "offer" || type === "counter") {
      try {
        validateRfqProposal(owned, session.pricing);
      } catch {
        return refused("negotiation.price_range", "rejected", { record });
      }
    }
    if (ordinary && stop !== undefined) return redrive(record.outbox[stop.index]!.packet);
    if (!Number.isSafeInteger(message.sequence)) {
      return {
        status: "rejected",
        reason: "RFQ message has no number left",
        sentence: outcome(record, "There is no number left for your message, so it wasn't sent. The negotiation ends when its time is over."),
        record,
      };
    }
    if (automatic && now > preStopDeadline(record, firstSubmitted, now)) return refused("negotiation.turn_late", "rejected", { record });
    let draft: UnsignedNegotiationMessage;
    try {
      draft = buildMessage(message, standalone).message;
    } catch (cause) {
      return { status: "rejected", reason: (cause as Error).message, record };
    }
    if (record.draft !== undefined) {
      const { sequence, sentAt } = record.draft;
      if (canonicalize({ ...draft, sequence, sentAt }) === canonicalize(record.draft)) {
        return ordinary ? signDraft(record, false) : retryRound(record);
      }
    }
    const saved = await write(
      record,
      nextRecord(record, now, { draft, numberGiven: draft.sequence }),
    );
    if (saved.status !== "ready") return saved;
    return ordinary ? signDraft(saved.record, false) : retryRound(saved.record);
  }

  async function receiveOrdinaryTurn(
    record: Readonly<DurableRfqLifecycleRecord<TSignature>>,
    packet: RfqLifecycleTurnPacket<TSignature>,
    receivedAt: number,
  ): Promise<DurableRfqLifecycleResult<TSignature>> {
    const { message } = packet;
    const bytes = Buffer.from(message, "base64url");
    const { answer, stop } = unconfirmed(record);
    const advance = (session: RfqSessionState) =>
      advanceSession(
        true, session,
        bytes,
        receivedAt,
        [
          ...record.transcript,
          ...(answer === undefined
            ? []
            : [{ sequence: answer.message.sequence, messageHash: answer.messageHash }]),
        ],
        record.agreement !== undefined,
        deadlineOf(record),
      );
    let base: Pick<typeof record, "session" | "transcript" | "outbox"> = record;
    let advanced = await advance(record.session);
    if (
      answer !== undefined &&
      advanced.decision !== "pass" &&
      advanced.code === "negotiation.turn_not_yours"
    ) {
      const reply = readMessage(bytes, record.channelId, negotiationMembers(record.session), true);
      if (reply.decision !== "pass" || reply.message.refs === undefined) return admissionFailure(advanced, record);
      if (reply.message.refs.repliesTo !== answer.message.sequence) {
        return refused("negotiation.turn_reply", "rejected", { record });
      }
      base = confirmation(record, answer, receivedAt);
      advanced = await advance(base.session);
      // The authenticated counter proves receipt even when its price is refused.
      if (advanced.decision !== "pass" && advanced.code === "negotiation.price_range") {
        const kept = await write(record, nextRecord(record, receivedAt, base));
        return kept.status === "ready" ? admissionFailure(advanced, kept.record) : kept;
      }
    }
    if (advanced.decision !== "pass") return admissionFailure(advanced, record);
    if (advanced.repeated) return { status: "duplicate", record };
    const { status, lastSequence, lastMessageHash } = advanced.state;
    // Our own stop is signed: a message that is numbered after it comes after the end.
    if (stop !== undefined && status !== "aborted" && lastSequence >= stop.message.sequence) {
      return refused("negotiation.talk_ended", "rejected", { record });
    }
    return write(
      record,
      nextRecord(record, receivedAt, {
        session: advanced.state,
        transcript: [
          ...base.transcript,
          { sequence: lastSequence, messageHash: lastMessageHash!, message },
        ],
        outbox: base.outbox,
        inboxPacketIds: [...record.inboxPacketIds, packet.packetId],
      }),
    );
  }

  async function receiveTurn(
    record: Readonly<DurableRfqLifecycleRecord<TSignature>>,
    packet: RfqLifecycleTurnPacket<TSignature>,
    receivedAt: number,
    credit: OwnMessage | undefined,
  ): Promise<DurableRfqLifecycleResult<TSignature>> {
    if (standalone) return receiveOrdinaryTurn(record, packet, receivedAt);
    const { message } = packet;
    const bytes = Buffer.from(message, "base64url");
    const peer = negotiationMembers(record.session)[role === "buyer" ? 1 : 0];
    const read = readNegotiationEnvelope(bytes, record.channelId, [peer]);
    if (read.decision !== "pass") {
      return admissionFailure({ ...read, reason: `negotiation message refused: ${read.code}` }, record);
    }
    if (read.unsigned.sender !== packet.sender) return { status: "rejected", reason: "RFQ sender mismatch", record };
    const { sequence, type } = read.unsigned;
    if (legacyOpen(record)) {
      if (type !== "abort" && type !== "reject") return refused("negotiation.talk_legacy", "rejected", { record });
      credit = undefined;
    }
    const { answer, stop } = unconfirmed(record);
    const ignored = record.processedMessages;
    const saved = [...record.transcript, ...ignored];
    if (record.wrongMessage) saved.push(record.wrongMessage);
    const confirmed = credit && confirmation(record, credit, receivedAt);
    const base = confirmed ? { ...record, ...confirmed } : record;
    const advanced = await advanceSession(
      false, base.session, bytes, receivedAt, saved, record.agreement?.finalized !== undefined,
      confirmed ? deadlineOf(base, firstSubmitted, receivedAt) : receivedAt,
    );
    if (record.agreement?.finalized !== undefined) return refused("negotiation.talk_accepted", "rejected", { record });
    if (advanced.decision === "pass" && advanced.repeated) return { status: "duplicate", record };
    if (record.failure) return savedFailure(record);
    if (record.session.status === "timed-out") return refused("negotiation.turn_late", "rejected", { record });
    if (record.session.status !== "open" && record.session.status !== "accepted") {
      if (confirmed) {
        const applied = await write(record, nextRecord(record, receivedAt, confirmed));
        if (applied.status !== "ready") return applied;
        return refused("negotiation.talk_ended", "rejected", { record: applied.record });
      }
      return refused("negotiation.talk_ended", "rejected", { record });
    }
    const collision = sequence === stop?.message.sequence && type === "abort";
    if ((record.draft && record.draft.type !== "abort" && sequence === record.numberGiven) ||
        sequence === answer?.message.sequence || (sequence === stop?.message.sequence && !collision)) {
      return refused("negotiation.number_conflict", "rejected", { record });
    }
    const lower = [answer, stop].filter((own): own is OwnMessage =>
      !!own && sequence > own.message.sequence && own.index !== credit?.index);
    const stopNumber = stop?.message.sequence ?? (record.draft?.type === "abort" ? record.draft.sequence : undefined);
    let held = lower.length > 0 || (stopNumber !== undefined && (
      sequence > stopNumber ||
      (sequence === stopNumber && record.draft?.type === "abort" && type !== "abort" &&
        advanced.decision === "pass" && ["open", "accepted"].includes(advanced.state.status))
    ));
    if (type === "abort" && !collision) {
      try {
        held = lower.some((own) => confirmationWindow(record, own, firstSubmitted, receivedAt).eligible);
      } catch {
        return waiting(record);
      }
    }
    if (confirmed && (advanced.decision !== "pass" || held || advanced.outcome === "ignored" || ["aborted", "rejected"].includes(base.session.status))) {
      const applied = await write(record, nextRecord(record, receivedAt, confirmed));
      if (applied.status !== "ready") return applied;
      return advanced.decision === "pass" ? waiting(applied.record) : admissionFailure(advanced, applied.record);
    }
    if (held && !collision) return waiting(record);
    if (advanced.decision !== "pass") return admissionFailure(advanced, record);
    if (advanced.outcome === "conflict") {
      const known = saved.some((entry) => entry.sequence === sequence);
      return refused(known ? "negotiation.number_conflict" : "negotiation.order_conflict", "rejected", { record });
    }
    if (record.agreement && type === "abort") {
      // A peer stop cannot cancel a signed proposal or prove a wallet release.
      return refused("negotiation.talk_accepted", "rejected", { record });
    }
    const outbox = structuredClone(base.outbox);
    if (type === "abort" && !collision) for (const { index } of lower) {
      outbox[index] = { ...outbox[index]!, state: "rejected", updatedAt: receivedAt };
    }
    const counted = advanced.outcome === "wrong" || advanced.state.status === "max-turns";
    const entry = { sequence, messageHash: read.messageHash, message };
    const consumed = await write(record, nextRecord(record, receivedAt, {
      session: advanced.state, outbox,
      transcript: counted || advanced.outcome === "ignored" ? base.transcript : [...base.transcript, entry],
      ...(advanced.outcome === "ignored" ? { processedMessages: [...ignored, { sequence, messageHash: read.messageHash }] } : {}),
      ...(counted ? { wrongMessage: { ...entry, packetId: packet.packetId } } : {}),
      inboxPacketIds: [...record.inboxPacketIds, packet.packetId],
    }));
    if (consumed.status !== "ready") return consumed;
    if (collision) return refused("negotiation.number_conflict", "rejected", { record: consumed.record });
    if (advanced.outcome === "wrong" && needsInvalidStop(consumed.record)) {
      const result = await enqueueTurn(record.jobId, "abort", "invalid-message", undefined, true);
      if ("reason" in result && result.reason === "RFQ message has no number left") return result;
      if (result.record) return { status: "ready", record: result.record };
    }
    return consumed;
  }

  /**
   * The Agreement of an accepted talk, worked out from this side's own record.
   * `now` is when this side first saw `generatedAt`.
   */
  function agreementPlan(
    record: Readonly<DurableRfqLifecycleRecord<TSignature>>,
    generatedAt: number,
    now: number,
    checkSkew = true,
  ): Readonly<FixedPriceAgreementSigningPlan> {
    const derive = record.role === "seller"
      ? deriveProposedRfqAgreement
      : deriveRfqAgreement;
    const draft = derive({
      ...record.authority,
      session: record.session,
      generatedAt,
    });
    if (checkSkew && Math.abs(generatedAt - now) > GENERATED_AT_SKEW_MS) {
      throw new DacsError("RFQ agreement generation time is too far from this side's clock");
    }
    return createFixedPriceAgreementSigningPlan(draft);
  }

  const refusedAfterEnd = (record: Readonly<DurableRfqLifecycleRecord<TSignature>>) =>
    refused(
      record.session.status === "timed-out" ? "negotiation.turn_late" : "negotiation.talk_ended",
      "rejected",
      { record },
    );

  /** Why the seller's yes to `plan` comes too late although the talk still runs, or null. */
  function lateYes(
    record: Readonly<DurableRfqLifecycleRecord<TSignature>>,
    plan: Readonly<FixedPriceAgreementSigningPlan>,
    now: number,
  ): DurableRfqLifecycleResult<TSignature> | null {
    const { notAfter = Infinity } = record.authority.verifiedListing.listing.validity;
    if (now <= notAfter && now <= plan.draft.terms.deadline) return null;
    const reason = now > notAfter
      ? "the Listing has run out"
      : "the time for the delivery in the Agreement is over";
    return refused("negotiation.turn_late", "rejected", { reason, record });
  }

  /**
   * Why the talk is no longer as it was in `record`, or null. A decision or a
   * signature may take minutes; what was asked for before a change doesn't count.
   * `cosigned` is the Agreement that the seller answers.
   */
  async function changedSince(
    record: Readonly<DurableRfqLifecycleRecord<TSignature>>,
    cosigned?: Readonly<FixedPriceAgreementSigningPlan>,
  ): Promise<{ ok: true; now: number; record: RecordView } | { ok: false; now?: number; result: DurableRfqLifecycleResult<TSignature> }> {
    const loaded = await current(record.jobId);
    if (loaded.status !== "ok") return { ok: false, result: loadFailure(loaded) };
    if (loaded.record.revision === record.revision) {
      const late = cosigned === undefined ? null : lateYes(record, cosigned, loaded.now);
      return late === null ? { ok: true, now: loaded.now, record: loaded.record } : { ok: false, now: loaded.now, result: late };
    }
    if (!standalone && loaded.record.failure !== undefined) {
      return { ok: false, result: savedFailure(loaded.record) };
    }
    if ((ordinary || loaded.record.session.status !== "open") && loaded.record.session.status !== "accepted") {
      return { ok: false, result: refusedAfterEnd(loaded.record) };
    }
    return {
      ok: false,
      result: { status: "conflict", reason: "RFQ lifecycle state changed concurrently" },
    };
  }

  /**
   * The seller's answer to the buyer's proposal. The proposal and its first
   * arrival are saved before the seller is asked, so a person may take longer
   * than the window of `generatedAt`. The same proposal can come again.
   */
  async function receiveAgreementProposal(
    loaded: Readonly<DurableRfqLifecycleRecord<TSignature>>,
    packet: RfqLifecycleAgreementProposalPacket,
    receivedAt: number,
  ): Promise<DurableRfqLifecycleResult<TSignature>> {
    let record = loaded;
    // A later timeout ends the wait, but cannot prove that the signer never ran.
    if (!standalone && role === "seller" && !record.agreement && record.agreementSigning !== "unattempted") {
      return signingUnknown(record);
    }
    if (!ordinary && standalone && record.failure?.class === "timeout") return refusedAfterEnd(record);
    if (!ordinary && record.failure !== undefined) return savedFailure(record);
    if (role === "seller" && !["open", "accepted"].includes(record.session.status)) {
      return refusedAfterEnd(record);
    }
    if (role !== "seller") {
      return { status: "rejected", reason: "agreement proposal is not expected", record };
    }
    const saved = record.agreementProposal;
    const different = saved !== undefined && saved.packet.packetId !== packet.packetId;
    if (ordinary && different) return refused("negotiation.talk_accepted", "rejected", { record });
    const { answer, stop } = unconfirmed(record);
    if (!ordinary && refusedStop(record)) return waiting(record);
    if ((!ordinary && record.draft?.type === "abort") || stop) {
      return refused("negotiation.turn_not_yours", "rejected", { record });
    }
    const accept = record.session.status === "open" && answer?.message.type === "accept" ? answer : undefined;
    if (record.session.status === "open" &&
        (!accept || packet.plan.draft.derivedFromChannel?.lastMessageHash !== accept.messageHash)) {
      return { status: "indeterminate", reason: "the proposal names no accept that is known here", record };
    }
    if (different) {
      return refused("negotiation.talk_accepted", "rejected", { record });
    }
    let arrivedAt: number | null;
    try {
      arrivedAt = saved?.arrivedAt ?? (firstArrival ? firstArrival(packet.packetId) : receivedAt);
      if (arrivedAt === null || !Number.isSafeInteger(arrivedAt) || arrivedAt < record.createdAt || arrivedAt > receivedAt) {
        throw new RangeError();
      }
    } catch {
      return { status: "indeterminate", reason: "RFQ arrival time unavailable", record };
    }
    // A clock difference is not a refusal. In particular it cannot authorize
    // an invalid-message stop or cause the buyer to close its wait.
    const { generatedAt } = packet.plan.draft;
    const tooEarly = (at: number) => generatedAt < at - GENERATED_AT_SKEW_MS;
    const invalidTime = { status: "indeterminate" as const, reason: "RFQ agreement generation time is invalid", record };
    // A hosted proposal confirms the pending accept at first arrival, even if review is delayed.
    if (!standalone && tooEarly(accept ? arrivedAt : record.session.awaitingSince)) return invalidTime;
    let expectedPlan: Readonly<FixedPriceAgreementSigningPlan>;
    try {
      // Project only our saved turn and authority. The proposal supplies no terms.
      const checkpoint = accept ? { ...record, ...confirmation(record, accept, standalone ? receivedAt : arrivedAt) } : record;
      expectedPlan = agreementPlan(checkpoint, generatedAt, arrivedAt, standalone);
      if (canonicalize(expectedPlan) !== canonicalize(packet.plan) ||
          (saved && canonicalize(saved.packet) !== canonicalize(packet))) {
        throw new DacsError("buyer substituted the RFQ agreement signing plan");
      }
    } catch (cause) {
      return {
        status: "rejected",
        reason: cause instanceof Error ? cause.message : "agreement proposal is invalid",
        record,
      };
    }
    if (ordinary) {
      const late = lateYes(record, expectedPlan, receivedAt);
      if (late !== null) return late;
    }
    const { party, signature } = packet.buyerContribution;
    let buyerSignature: unknown;
    try {
      buyerSignature = await verifyAgreementContribution(
        Object.freeze({
          role: "buyer",
          party,
          algorithm: signature.algorithm,
          value: signature.value,
          signedBytes: fixedPriceAgreementSignedBytes(expectedPlan),
        }),
      );
    } catch {
      buyerSignature = "error";
    }
    if (buyerSignature !== "valid") {
      return {
        status: buyerSignature === "invalid" ? "rejected" : "indeterminate",
        reason: "the buyer's signature on the Agreement was not confirmed",
        record,
      };
    }
    let proposalAt = receivedAt;
    if (!ordinary) {
      const afterVerify = await changedSince(record);
      if (!afterVerify.ok) return provenAnswer(afterVerify.result);
      if (!standalone && afterVerify.now < receivedAt) {
        return { status: "indeterminate", reason: "RFQ clock failed", record };
      }
      let reviewLimit: number;
      try {
        if (!standalone && accept) {
          const window = confirmationWindow(record, accept, firstSubmitted, afterVerify.now);
          if (!window.eligible || arrivedAt < window.start || afterVerify.now > window.end) return waiting(record);
        }
        reviewLimit = checkedDeadline(arrivedAt, record.session.timeoutMs);
      } catch {
        return { status: "indeterminate", reason: "RFQ clock failed", record };
      }
      if (!standalone && afterVerify.now > reviewLimit) {
        const closed = closeIfOverdue(record.session, afterVerify.now, reviewLimit);
        const savedEnd = await write(
          record,
          nextRecord(record, afterVerify.now, {
            session: closed,
            failure: {
              failureVersion: "1",
              class: "timeout",
              reason: closed.terminalReason!,
              recordedAt: afterVerify.now,
            },
          }),
        );
        if (savedEnd.status !== "ready") return savedEnd;
        return refused("negotiation.turn_late", "rejected", {
          reason: closed.terminalReason!,
          record: savedEnd.record,
        });
      }
      if (Math.abs(generatedAt - arrivedAt) > GENERATED_AT_SKEW_MS) {
        return { status: standalone ? "rejected" : "indeterminate", reason: "RFQ agreement generation time is too far from this side's clock", record };
      }
      const late = lateYes(record, expectedPlan, afterVerify.now);
      if (late !== null) return late;
      proposalAt = afterVerify.now;
    }
    if (saved === undefined) {
      const kept = await write(
        record,
        nextRecord(record, proposalAt, {
          ...(accept && confirmation(record, accept, standalone ? proposalAt : arrivedAt)),
          agreementProposal: { packet, arrivedAt },
        }),
      );
      if (kept.status !== "ready") return provenAnswer(kept);
      record = kept.record;
    }
    let allowed: unknown;
    try {
      allowed = await mayCosign?.(record.session.agreed!);
    } catch {
      allowed = false;
    }
    if (allowed !== true) {
      return refused("negotiation.seller_deciding", "indeterminate", {
        reason: "the Agreement waits for the seller's own approval",
        record,
      });
    }
    const changed = await changedSince(record, expectedPlan);
    if (!changed.ok) return provenAnswer(changed.result);
    const reserved = await reserveSigning(changed.record, changed.now, expectedPlan);
    if (reserved.status !== "ready") return provenAnswer(reserved);
    record = reserved.record;
    let sellerContribution: Readonly<FixedPriceAgreementSignatureContribution>;
    let finalized: AgreementArtifact;
    try {
      sellerContribution = await createFixedPriceAgreementSignatureContribution(
        expectedPlan,
        "seller",
        agreementSigner,
      );
      finalized = await finalizeFixedPriceAgreementContributions(
        expectedPlan,
        [packet.buyerContribution, sellerContribution],
        verifyAgreementContribution,
      );
    } catch (cause) {
      return standalone ? { status: "indeterminate", record,
        reason: cause instanceof Error ? cause.message : "the seller's signature couldn't be made" } : signingUnknown(record);
    }
    const changedMeanwhile = await changedSince(record, expectedPlan);
    if (!changedMeanwhile.ok) return standalone ? changedMeanwhile.result : signingUnknown(record);
    const stagedAt = ordinary ? receivedAt : changedMeanwhile.now;
    const response = makePacket(record, {
      kind: "agreement-contribution",
      sellerContribution,
    });
    const outbox = [
      ...structuredClone(record.outbox),
      {
        packet: response,
        state: "pending" as const,
        attempts: 0,
        queuedAt: stagedAt,
        updatedAt: stagedAt,
      },
    ];
    const staged = await write(
      record,
      nextRecord(record, stagedAt, {
        inboxPacketIds: [...record.inboxPacketIds, packet.packetId],
        outbox,
        agreement: {
          plan: expectedPlan,
          contributions: [packet.buyerContribution, sellerContribution],
          finalized,
        },
      }),
    );
    if (standalone) return staged.status === "ready" ? publishPacket(response) : staged;
    return provenAnswer(staged);
  }

  async function receiveAgreementContribution(
    record: Readonly<DurableRfqLifecycleRecord<TSignature>>,
    packet: RfqLifecycleAgreementContributionPacket,
    receivedAt: number,
  ): Promise<DurableRfqLifecycleResult<TSignature>> {
    if (
      role !== "buyer" ||
      record.session.status !== "accepted" ||
      record.agreement === undefined ||
      record.agreement.contributions.length !== 1
    ) {
      return { status: "rejected", reason: "seller contribution is not expected", record };
    }
    if (record.failure !== undefined) {
      return ordinary ? refused("negotiation.turn_late", "rejected", { record }) : savedFailure(record);
    }
    let finalized: AgreementArtifact;
    let checked = true;
    try {
      finalized = await finalizeFixedPriceAgreementContributions(
        record.agreement.plan,
        [record.agreement.contributions[0]!, packet.sellerContribution],
        async (input) => {
          checked = false;
          const verdict = await verifyAgreementContribution(input);
          checked = verdict === "valid" || verdict === "invalid";
          return verdict;
        },
      );
    } catch (cause) {
      return {
        status: checked ? "rejected" : "indeterminate",
        reason: cause instanceof Error ? cause.message : "seller contribution is invalid",
        record,
      };
    }
    const changed = ordinary ? { ok: true as const, now: receivedAt } : await changedSince(record);
    if (!changed.ok) return changed.result;
    // The seller's valid signature over this plan shows that the proposal arrived.
    const outbox = record.outbox.map((entry) => {
      if (entry.packet.kind !== "agreement-proposal" || entry.state === "acknowledged") return entry;
      const arrived = { ...entry, state: "acknowledged" as const, updatedAt: changed.now };
      delete arrived.reason;
      return arrived;
    });
    return write(
      record,
      nextRecord(record, changed.now, {
        outbox,
        inboxPacketIds: [...record.inboxPacketIds, packet.packetId],
        agreement: {
          plan: record.agreement.plan,
          contributions: [
            record.agreement.contributions[0]!,
            packet.sellerContribution,
          ],
          finalized,
        },
      }),
    );
  }

  async function applySavedProof(
    jobId: string, packetId: string, proof: SavedProof<TSignature>,
  ): Promise<DurableRfqLifecycleResult<TSignature>> {
    try {
      if (!isRecord(proof) || nodeTypes.isProxy(proof)) throw new TypeError();
      if (Object.hasOwn(proof, "disposition")) {
        const receipt = captureTransportResult(proof, false, true, ordinary);
        if ("verifiedAt" in receipt) return updateOutbox(jobId, packetId, receipt, true);
      } else {
        const packet = capturePacket<TSignature>(proof);
        if (packet.kind === "turn") return updateOutbox(jobId, packetId, packet, true);
      }
    } catch {
      // Only a captured receipt answer or signed turn is local proof.
    }
    return { status: "rejected", reason: "RFQ saved proof is malformed" };
  }

  return {
    async open(callerInput) {
      let input: OpenDurableRfqLifecycleInput;
      try {
        input = snapshot(callerInput, "durable RFQ open input");
      } catch {
        return { status: "rejected", reason: "durable RFQ open input is malformed" };
      }
      let startedAt: number;
      try {
        startedAt = trustedNow(nowMs);
      } catch (cause) {
        return {
          status: "rejected",
          reason: cause instanceof Error ? cause.message : "RFQ clock failed",
        };
      }
      // The record holds the channelId, and there is one record per role and
      // job, so storeCreate below both reserves and saves in one step.
      const opened = await openRfqSession(
        { ...structuredClone(input), startedAt },
        () => "pass",
      );
      if (opened.decision !== "pass") {
        return admissionFailure(opened);
      }
      const session = opened.state as RfqSessionState;
      const expectedClaim =
        role === "buyer" ? session.buyer.primaryClaim : session.seller.primaryClaim;
      if (agreementSigner.party !== expectedClaim) {
        return { status: "rejected", reason: "agreement signer does not own local RFQ role" };
      }
      const authority = authorityFromInput(input);
      const record: DurableRfqLifecycleRecord<TSignature> = {
        storeVersion: DURABLE_RFQ_LIFECYCLE_STORE_VERSION,
        revision: 0,
        role,
        jobId: session.jobId,
        channelId: session.channelId,
        buyerNonce: input.buyerNonce,
        sellerNonce: input.sellerNonce,
        bindingHash: durableRfqLifecycleBindingHash(role, session, authority),
        authority,
        session,
        transcript: [],
        rules,
        processedMessages: [],
        ...(!standalone && { agreementSigning: "unattempted" as const }),
        inboxPacketIds: [],
        outbox: [],
        numberGiven: 0,
        createdAt: session.startedAt,
        updatedAt: session.startedAt,
      };
      let created: DurableRfqRecordCreate<TSignature>;
      let rawCreated: unknown;
      try {
        rawCreated = await storeCreate(record);
      } catch {
        return refused("negotiation.not_saved", "indeterminate", {
          reason: "RFQ lifecycle store create failed",
        });
      }
      try {
        created = captureCreateResult<TSignature>(rawCreated);
      } catch (cause) {
        return {
          status: "rejected",
          reason:
            cause instanceof Error
              ? cause.message
              : "RFQ lifecycle store create result is malformed",
        };
      }
      if (created.status === "created" || created.status === "existing") {
        if (
          (created.record.rules ?? "ordinary") !== rules ||
          created.record.bindingHash !== record.bindingHash ||
          created.record.role !== role ||
          created.record.jobId !== record.jobId ||
          (created.status === "created" &&
            canonicalize(created.record) !== canonicalize(record))
        ) {
          return {
            status: "conflict",
            reason: "RFQ lifecycle store returned a different job authority",
          };
        }
        if (created.status === "created") return { status: "ready", record: created.record };
        // A locked host must replay its saved delivery proofs before expiry.
        if (firstSubmitted) return { status: "duplicate", record: created.record };
        const saved = ordinary ? await load(record.jobId) : await current(record.jobId, undefined, undefined, false, true);
        return saved.status === "ok" ? { status: "duplicate", record: saved.record } : loadFailure(saved);
      }
      if (created.status === "unsupported") {
        return {
          status: "rejected",
          reason: `RFQ lifecycle store version ${created.version} is unsupported`,
        };
      }
      if (created.status === "unavailable") {
        return refused("negotiation.not_saved", "indeterminate", {
          reason: created.reason,
        });
      }
      if (created.status === "conflict") {
        return refused("negotiation.talk_exists", "conflict");
      }
      return {
        status: "rejected",
        reason:
          "reason" in created
            ? created.reason
            : "RFQ lifecycle record already exists",
      };
    },
    sendOffer(jobId, proposal) {
      return enqueueTurn(jobId, "offer", proposal);
    },
    sendCounter(jobId, proposal) {
      return enqueueTurn(jobId, "counter", proposal);
    },
    sendAccept(jobId) {
      return enqueueTurn(jobId, "accept");
    },
    sendReject(jobId, reason) {
      return enqueueTurn(jobId, "reject", reason);
    },
    sendAbort(jobId, reason) {
      return enqueueTurn(jobId, "abort", reason);
    },
    async respond(jobId, policy) {
      if (typeof policy !== "function" || nodeTypes.isProxy(policy)) {
        return { status: "rejected", reason: "RFQ response policy is unsafe" };
      }
      const loaded = await inspect(jobId);
      if (loaded.status !== "ok") return loadFailure(loaded);
      if (!ordinary) {
        if (loaded.record.proposalPending) return proposalResult(loaded.record);
        if (loaded.record.failure) return savedFailure(loaded.record);
        if (!["open", "accepted"].includes(loaded.record.session.status)) return refusedAfterEnd(loaded.record);
        if (loaded.record.draft?.type === "abort" || unconfirmed(loaded.record).stop) return refused("negotiation.turn_not_yours");
        if (!standalone && legacyOpen(loaded.record)) return refused("negotiation.talk_legacy", "rejected", { record: loaded.record });
      }
      let decision: RfqLifecyclePolicyDecision;
      try {
        decision = snapshot(
          await policy(deepFreeze({ role, session: loaded.record.session })),
          "RFQ policy decision",
        );
      } catch {
        return { status: "rejected", reason: "RFQ response policy failed", record: loaded.record };
      }
      const seen = loaded.record.session.lastSequence;
      if (decision.action === "counter") {
        return enqueueTurn(jobId, "counter", decision.proposal, seen);
      }
      if (decision.action === "accept") {
        return enqueueTurn(jobId, "accept", null, seen);
      }
      if (decision.action === "reject" || decision.action === "abort") {
        return enqueueTurn(jobId, decision.action, decision.reason, seen);
      }
      return { status: "rejected", reason: "RFQ policy returned an unknown action" };
    },
    ...(!ordinary && { applySavedProof }),
    async receive(candidate) {
      let packet: RfqLifecyclePacket<TSignature>;
      try {
        packet = capturePacket(candidate);
      } catch (cause) {
        if (cause instanceof NegotiationMessageError) {
          return admissionFailure({ ...refuseMessage(cause.code), reason: cause.message });
        }
        return {
          status: "rejected",
          reason: cause instanceof Error ? cause.message : "RFQ packet is malformed",
        };
      }
      for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
        const loaded = await (packet.kind === "turn" ? onTime(packet.jobId, packet) : current(packet.jobId));
        if (loaded.status !== "ok") return provenAnswer(loadFailure(loaded));
        const { record, now: receivedAt } = loaded;
        if (!routed(record, packet)) {
          return { status: "rejected", reason: "RFQ packet routing does not bind this session", record };
        }
        if (!standalone && (record.failure?.class === "proposal" || record.failure?.class === "transport" || record.failure?.class === "aborted" ||
            (record.failure?.class === "timeout" && record.agreement !== undefined))) {
          return savedFailure(record);
        }
        if (record.inboxPacketIds.includes(packet.packetId)) {
          return { status: "duplicate", record };
        }
        if (standalone && record.failure && (ordinary || ["proposal", "transport"].includes(record.failure.class))) {
          return record.failure.class === "proposal"
            ? proposalResult(record)
            : { status: "rejected", reason: failureReason(record.failure, ordinary), record };
        }
        const result =
          packet.kind === "turn"
            ? await receiveTurn(record, packet, receivedAt, loaded.credit)
            : packet.kind === "agreement-proposal"
              ? await receiveAgreementProposal(record, packet, receivedAt)
              : await receiveAgreementContribution(record, packet, receivedAt);
        if (result.status !== "conflict") return provenAnswer(result);
      }
      return { status: "conflict", reason: "RFQ receive CAS retry limit reached" };
    },
    async resumeOutbox(jobId) {
      const loaded = await inspect(jobId);
      if (loaded.status !== "ok") return loadFailure(loaded);
      const { record } = loaded;
      if (record.proposalPending) return proposalResult(record);
      if (standalone && record.failure?.class === "timeout") return { status: "rejected", reason: record.failure.reason, record };
      if (record.failure !== undefined) return savedFailure(record);
      if (!standalone && record.wrongMessage && needsInvalidStop(record) && !record.draft && !unconfirmed(record).stop) {
        return enqueueTurn(jobId, "abort", "invalid-message", undefined, true);
      }
      if (!ordinary) return retryRound(record, true);
      if (record.draft) return signDraft(record, true);
      const { answer, stop } = unconfirmed(record);
      const own = ["open", "accepted"].includes(record.session.status) ? (stop ?? answer) : undefined;
      let latest: DurableRfqLifecycleResult<TSignature> = { status: "ready", record };
      for (const [index, { packet, state }] of record.outbox.entries()) {
        if (state === "acknowledged" || state === "rejected") continue;
        if (packet.kind === "turn" && index !== own?.index) continue;
        latest = await redrive(packet);
        if (latest.status !== "ready") return latest;
      }
      return latest;
    },
    async startAgreement(jobId, approval) {
      let approved: Parameters<DurableRfqLifecycleClient["startAgreement"]>[1];
      try {
        approved = { ...snapshot(approval, "RFQ agreement approval") };
      } catch {
        return refused("negotiation.agreement_not_approved");
      }
      const loaded = await current(jobId);
      if (loaded.status !== "ok") return ordinary ? loadFailure(loaded) : provenAnswer(loadFailure(loaded));
      const { now } = loaded;
      let { record } = loaded;
      if (record.failure?.class === "proposal") return proposalResult(record);
      if (standalone && record.failure) return { status: "rejected", reason: failureReason(record.failure, ordinary), record };
      if (!standalone && role === "buyer" && !record.agreement && record.agreementSigning !== "unattempted") {
        return signingUnknown(record);
      }
      if (record.proposalPending) return proposalResult(record);
      if (record.failure !== undefined) return savedFailure(record);
      if (role !== "buyer" || record.session.status !== "accepted") {
        return { status: "rejected", reason: "buyer may start agreement only after RFQ acceptance", record };
      }
      if (typeof approved.approvedAgreementHash !== "string") {
        return refused("negotiation.agreement_not_approved", "rejected", { record });
      }
      if (record.agreement !== undefined) {
        return approved.approvedAgreementHash === record.agreement.plan.agreementHash
          ? { status: "duplicate", record }
          : refused("negotiation.agreement_not_approved", "rejected", { record });
      }
      if (!ordinary && refusedStop(record)) return waiting(record);
      if ((!ordinary && record.draft?.type === "abort") || unconfirmed(record).stop !== undefined) {
        return refused("negotiation.turn_not_yours", "rejected", { record });
      }
      let plan: Readonly<FixedPriceAgreementSigningPlan>;
      let buyerContribution: Readonly<FixedPriceAgreementSignatureContribution>;
      const proposalPacket = (contribution: FixedPriceAgreementSignatureContribution) => {
        const packet = makePacket(record, { kind: "agreement-proposal", plan, buyerContribution: contribution });
        checkRfqPacketSize(packet);
        return packet;
      };
      const packetFailure = (cause: unknown) =>
        cause instanceof NegotiationMessageError ? PROPOSAL_TOO_LARGE : PROPOSAL_FAILED;
      try {
        plan = agreementPlan(record, approved.generatedAt, now);
        if (plan.agreementHash !== approved.approvedAgreementHash) {
          return refused("negotiation.agreement_not_approved", "rejected", { record });
        }
        // Both hashes have the same width. An aggregate signature needs at least two characters.
        const { party, algorithm } = agreementSigner;
        const value = algorithm === "ed25519" ? PLACEHOLDER_SIGNATURE_VALUE : "AA";
        try {
          proposalPacket({
            contributionVersion: "1", planHash: plan.planHash, contributionHash: plan.planHash, party, role: "buyer",
            signature: { party, algorithm, value },
          });
        } catch (cause) {
          return proposalResult(record, packetFailure(cause));
        }
      } catch (cause) {
        return {
          status: "rejected",
          reason: cause instanceof Error ? cause.message : "RFQ agreement preparation failed",
          record,
        };
      }
      const reserved = await reserveSigning(record, now, plan);
      if (reserved.status !== "ready") return reserved;
      record = reserved.record;
      try {
        buyerContribution = await createFixedPriceAgreementSignatureContribution(plan, "buyer", agreementSigner);
      } catch (cause) {
        if (!standalone) return signingUnknown(record);
        return record.proposalPending ? proposalResult(record) : {
          status: "rejected", reason: cause instanceof Error ? cause.message : "RFQ agreement preparation failed", record,
        };
      }
      const changed = await changedSince(record, standalone ? undefined : plan);
      if (standalone && !changed.ok) return changed.result;
      if (!changed.ok || (!standalone && Math.abs(approved.generatedAt - changed.now) > GENERATED_AT_SKEW_MS)) {
        return signingUnknown(record);
      }
      const queuedAt = ordinary ? now : changed.now;
      let packet: Readonly<RfqLifecyclePacket<TSignature>>;
      try {
        packet = proposalPacket(buyerContribution);
      } catch (cause) {
        const failure = { failureVersion: "1", class: "proposal", reason: packetFailure(cause), recordedAt: queuedAt } as const;
        const kept = await write(record, nextRecord(record, queuedAt, { failure }));
        return kept.status === "ready" ? proposalResult(kept.record) : signatureWriteFailure(kept, record);
      }
      const staged = await write(
        record,
        nextRecord(record, queuedAt, {
          agreement: { plan, contributions: [buyerContribution] },
          outbox: [
            ...structuredClone(record.outbox),
            { packet, state: "pending", attempts: 0, queuedAt, updatedAt: queuedAt },
          ],
        }),
      );
      if (staged.status !== "ready") return signatureWriteFailure(staged, record);
      return publishAfterSigning(packet);
    },
    getStatus: !ordinary ? async (jobId) => {
      const loaded = await current(jobId, undefined, undefined, false, true);
      return loaded.status === "ok" ? { status: "ok", record: loaded.record } : loaded;
    } : load,
  };
}
