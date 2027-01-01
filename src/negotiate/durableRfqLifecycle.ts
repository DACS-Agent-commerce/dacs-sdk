import { phaseOneWire } from "../wire/revision.js";
import { types as nodeTypes } from "node:util";

import type {
  AgreementArtifact,
  PaymentRailRef,
  PayoutBinding,
} from "../artifacts/types.js";
import {
  isAgreementArtifact,
  isAttestationRef,
  isListing,
} from "../artifacts/validators.js";
import {
  COMPONENT_SIGNATURE_ALGORITHMS,
  isCanonicalBase64Url,
} from "../artifacts/signatures.js";
import { canonicalize, contentHash, sha256Hex } from "../canonical/index.js";
import { isNfc } from "../canonical/combining.js";
import { snapshotCanonicalJsonRead } from "../canonical/snapshot.js";
import { DacsError } from "../errors.js";
import { identityBundleHash } from "../identity/bundle.js";
import { PLACEHOLDER_SIGNATURE_VALUE } from "../ingress/v1/signing/record-signing-bytes.js";
import {
  advanceRfqSession,
  applyRfqTurn,
  closeIfOverdue,
  negotiationMembers,
  openRfqSession,
  turnRefusal,
} from "./rfqSession.js";
import {
  rfqSessionCheckpointHash,
  validateRfqProposal,
  type OpenRfqSessionInput, type RfqProposal, type RfqSessionState,
} from "./rfq.js";
import {
  attachNegotiationSignature,
  buildNegotiationMessage,
  readNegotiationEnvelope,
  readNegotiationMessage,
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
  deriveProposedRfqAgreement,
  deriveRfqAgreement,
  GENERATED_AT_SKEW_MS,
  type RfqAgreementInput,
} from "./rfqAgreement.js";
import type { AgreementSigner } from "./fixedPrice.js";
import { checkRfqPacketSize } from "./rfqPacketSize.js";
import { negotiationChannelId } from "./negotiationId.js";
import { nothingHappened, refuseTurn, type NegotiationTurnCode } from "./negotiationRefusals.js";
import { deepFreeze } from "../internal/deepFreeze.js";

export const DURABLE_RFQ_LIFECYCLE_STORE_VERSION = 2 as const;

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
  class: "transport" | "timeout" | "proposal";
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

export type RfqLifecycleTransportResult =
  | { disposition: "acknowledged" }
  | { disposition: "absent" }
  | { disposition: "rejected" | "indeterminate"; reason: string };

/**
 * Acknowledged means the exact packet is durably accepted by the confidential
 * member transport. After an ambiguous publish, only authenticated `absent`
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

/**
 * Shows and signs one message. The signature counts only if it is right for the author's own key.
 * With `resumed`, `resumeOutbox()` shows a draft that was saved earlier: the signer asks the host's
 * price rules again and throws if they no longer allow it. Then nothing is signed or sent.
 */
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

type DataRecord = Record<string, unknown>;

const MAX_CAS_ATTEMPTS = 16;
/** At its limit the buyer's side reads once more. The seller's answer is on time if it is found within this time. */
const LAST_READ_MS = 30_000;
const HASH = /^[0-9a-f]{64}$/;
const SIGNATURE_ALGORITHMS: ReadonlySet<string> = new Set(
  COMPONENT_SIGNATURE_ALGORITHMS,
);

function isRecord(value: unknown): value is DataRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exactKeys(value: DataRecord, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => actual.includes(key));
}

function isNonEmptyCanonical(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.trim() === value &&
    isNfc(value)
  );
}

const roleClaim = (
  record: Readonly<DurableRfqLifecycleRecord>,
  role: DurableRfqLifecycleRole,
): string =>
  role === "buyer"
    ? record.session.buyer.primaryClaim
    : record.session.seller.primaryClaim;

const otherRole = (role: DurableRfqLifecycleRole): DurableRfqLifecycleRole =>
  role === "buyer" ? "seller" : "buyer";

/** This side as the author of messages. */
const ownMember = (record: Readonly<DurableRfqLifecycleRecord>) =>
  negotiationMembers(record.session)[record.role === "buyer" ? 0 : 1];

interface OwnMessage {
  /** Its place in the outbox. */
  index: number;
  packet: RfqLifecycleTurnPacket;
  message: UnsignedNegotiationMessage;
  messageHash: string;
}

/** The message of this side in one outbox entry, or null for a packet of an Agreement or an unreadable message. */
function ownMessage(
  record: Readonly<DurableRfqLifecycleRecord>,
  index: number,
): OwnMessage | null {
  const { packet } = record.outbox[index]!;
  if (packet.kind !== "turn") return null;
  const read = readNegotiationEnvelope(
    Buffer.from(packet.message, "base64url"),
    record.channelId,
    negotiationMembers(record.session),
  );
  if (read.decision !== "pass" || read.unsigned.sender !== ownMember(record).claim) return null;
  try {
    const { message, messageHash } = buildNegotiationMessage(read.unsigned as UnsignedNegotiationMessage);
    return { index, packet, message, messageHash };
  } catch {
    return null;
  }
}

/** Our signed messages without a confirmed receipt: at most one `answer`, and a `stop` that may be sent over it. */
function unconfirmed(
  record: Readonly<DurableRfqLifecycleRecord>,
): { answer?: OwnMessage; stop?: OwnMessage } {
  const found: { answer?: OwnMessage; stop?: OwnMessage } = {};
  record.outbox.forEach(({ state }, index) => {
    if (state === "acknowledged" || state === "rejected") return;
    const own = ownMessage(record, index);
    if (own !== null) found[own.message.type === "abort" ? "stop" : "answer"] = own;
  });
  return found;
}

/**
 * Ordinary talks count from the last saved turn. Phase 1 also accounts for
 * queued messages and the buyer’s last read while waiting for the seller.
 */
function deadlineOf(record: Readonly<DurableRfqLifecycleRecord>): number {
  const { session, outbox, agreement } = record;
  if (!phaseOneWire) return session.awaitingSince + session.timeoutMs;
  const { answer, stop } = unconfirmed(record);
  const sent = stop ?? answer;
  const since = Math.max(session.awaitingSince, sent === undefined ? 0 : outbox[sent.index]!.queuedAt);
  const sellerIsNext = agreement !== undefined || (session.status === "open" &&
    (sent !== undefined || session.expectedSender === session.seller.primaryClaim));
  return since + session.timeoutMs + (record.role === "buyer" && sellerIsNext ? LAST_READ_MS : 0);
}

/**
 * The class that DACS-3 §8.4.2 step 3 names for the end of a talk, from this
 * side's view. It is null while the talk goes on, and when this side ended it
 * or owed the next step. It is for this side's own record and blames nobody.
 */
export function endingClass(record: Readonly<DurableRfqLifecycleRecord>): "counterparty" | null {
  const { role, session, agreementProposal, failure, transcript } = record;
  const { status } = session;
  if (status === "max-turns") return "counterparty";
  const members = negotiationMembers(session);
  const saved = transcript.at(-1);
  const read = saved &&
    readNegotiationMessage(Buffer.from(saved.message, "base64url"), record.channelId, members);
  const last = read?.decision === "pass" ? read.message : undefined;
  // Before the first message the buyer owes the offer, as if the seller had spoken last.
  const sender = last?.sender === members[0].claim ? "buyer" : "seller";
  let by: DurableRfqLifecycleRole | undefined;
  if (status === "rejected" || status === "aborted") by = sender;
  if (status === "timed-out") by = otherRole(sender);
  // After an accept the buyer signs the Agreement first, whoever accepted, and then the seller.
  if (status === "timed-out" && last?.type === "accept") by = agreementProposal === undefined ? "buyer" : "seller";
  if (status === "accepted" && failure !== undefined && failure.class !== "proposal") by = "seller";
  return by === otherRole(role) ? "counterparty" : null;
}

/** What changes when the other side has our message: now it counts and uses its turn. */
function confirmation<TSignature>(
  record: Readonly<DurableRfqLifecycleRecord<TSignature>>,
  { index, message, messageHash }: OwnMessage,
  now: number,
): Pick<DurableRfqLifecycleRecord<TSignature>, "session" | "transcript" | "outbox"> {
  const { packet, attempts, queuedAt } = record.outbox[index]!;
  const { message: bytes } = packet as RfqLifecycleTurnPacket<TSignature>;
  return {
    session: applyRfqTurn(record.session, message, messageHash, now),
    transcript: [...record.transcript, { sequence: message.sequence, messageHash, message: bytes }],
    outbox: record.outbox.map((entry, at) =>
      at === index
        ? { packet, state: "acknowledged" as const, attempts, queuedAt, updatedAt: now }
        : entry),
  };
}

function snapshot<T>(value: T, subject: string): T {
  return deepFreeze(snapshotCanonicalJsonRead(value, subject));
}

/** What never changes after opening. */
function lifecycleBindingMaterial(
  role: DurableRfqLifecycleRole,
  session: RfqSessionState,
  authority: DurableRfqAgreementAuthority,
): DataRecord {
  return {
    lifecycleVersion: "1",
    role,
    jobId: session.jobId,
    channelId: session.channelId,
    listingPin: session.listingPin,
    buyer: session.buyer,
    seller: session.seller,
    pricing: session.pricing,
    initiator: session.initiator,
    maxTurns: session.maxTurns,
    timeoutMs: session.timeoutMs,
    startedAt: session.startedAt,
    authority,
  };
}

export function durableRfqLifecycleBindingHash(
  role: DurableRfqLifecycleRole,
  session: RfqSessionState,
  authority: DurableRfqAgreementAuthority,
): string {
  rfqSessionCheckpointHash(session);
  const { selectedRail = null, payoutBindings = null } = snapshot(
    authority,
    "RFQ lifecycle authority",
  );
  // The channelId holds the job, the Listing, both claims and both fresh
  // values, so opening again at another time finds the same talk.
  return sha256Hex(
    canonicalize({
      lifecycleVersion: "2",
      role,
      channelId: session.channelId,
      selectedRail,
      payoutBindings,
    }),
  );
}

function packetMaterial<TSignature>(
  packet: Omit<RfqLifecyclePacket<TSignature>, "packetId">,
): DataRecord {
  return packet as unknown as DataRecord;
}

export function rfqLifecyclePacketId<TSignature>(
  packet: Omit<RfqLifecyclePacket<TSignature>, "packetId">,
): string {
  checkRfqPacketSize(packet);
  return sha256Hex(canonicalize(snapshot(packetMaterial(packet), "RFQ packet")));
}

function withPacketId<TSignature>(
  packet: Omit<RfqLifecyclePacket<TSignature>, "packetId">,
): Readonly<RfqLifecyclePacket<TSignature>> {
  return snapshot(
    { ...packet, packetId: rfqLifecyclePacketId(packet) },
    "RFQ packet",
  ) as Readonly<RfqLifecyclePacket<TSignature>>;
}

function capturePacket<TSignature>(value: unknown): RfqLifecyclePacket<TSignature> {
  checkRfqPacketSize(value);
  const packet = snapshot(value, "RFQ lifecycle packet") as RfqLifecyclePacket<TSignature>;
  const required =
    packet.kind === "turn"
      ? [
          "packetVersion",
          "packetId",
          "jobId",
          "channelId",
          "sender",
          "recipient",
          "kind",
          "message",
        ]
      : packet.kind === "agreement-proposal"
        ? [
            "packetVersion",
            "packetId",
            "jobId",
            "channelId",
            "sender",
            "recipient",
            "kind",
            "plan",
            "buyerContribution",
          ]
        : [
            "packetVersion",
            "packetId",
            "jobId",
            "channelId",
            "sender",
            "recipient",
            "kind",
            "sellerContribution",
          ];
  if (
    !isRecord(packet) ||
    !exactKeys(packet as unknown as DataRecord, required) ||
    packet.packetVersion !== "1" ||
    !HASH.test(packet.packetId) ||
    !isNonEmptyCanonical(packet.jobId) ||
    !isNonEmptyCanonical(packet.channelId) ||
    !isNonEmptyCanonical(packet.sender) ||
    !isNonEmptyCanonical(packet.recipient) ||
    packet.sender === packet.recipient ||
    !["turn", "agreement-proposal", "agreement-contribution"].includes(packet.kind)
  ) {
    throw new DacsError("RFQ lifecycle packet is malformed");
  }
  const { packetId, ...unsigned } = packet;
  if (rfqLifecyclePacketId(unsigned) !== packetId) {
    throw new DacsError("RFQ lifecycle packetId does not match exact bytes");
  }
  if (packet.kind === "turn") {
    if (!isCanonicalBase64Url(packet.message)) {
      throw new DacsError("RFQ turn packet does not hold the bytes of a message");
    }
  } else if (packet.kind === "agreement-proposal") {
    const recreated = createFixedPriceAgreementSigningPlan(packet.plan.draft);
    if (
      canonicalize(recreated) !== canonicalize(packet.plan) ||
      !validContribution(packet.buyerContribution, "buyer", packet.sender) ||
      packet.buyerContribution.planHash !== packet.plan.planHash ||
      packet.plan.draft.jobId !== packet.jobId ||
      packet.plan.draft.derivedFromChannel?.subnet !== packet.channelId
    ) {
      throw new DacsError("RFQ agreement proposal packet is inconsistent");
    }
  } else if (
    !validContribution(packet.sellerContribution, "seller", packet.sender)
  ) {
    throw new DacsError("RFQ seller contribution packet is inconsistent");
  }
  return packet;
}

function validContribution(
  value: unknown,
  role: "buyer" | "seller",
  party: string,
): value is FixedPriceAgreementSignatureContribution {
  if (
    !isRecord(value) ||
    !exactKeys(value, [
      "contributionVersion",
      "planHash",
      "role",
      "party",
      "signature",
      "contributionHash",
    ]) ||
    value.contributionVersion !== "1" ||
    value.role !== role ||
    value.party !== party ||
    typeof value.planHash !== "string" ||
    !HASH.test(value.planHash) ||
    typeof value.contributionHash !== "string" ||
    !HASH.test(value.contributionHash) ||
    !isRecord(value.signature) ||
    !exactKeys(value.signature, ["party", "algorithm", "value"]) ||
    value.signature.party !== party ||
    typeof value.signature.algorithm !== "string" ||
    !SIGNATURE_ALGORITHMS.has(value.signature.algorithm) ||
    typeof value.signature.value !== "string" ||
    !isCanonicalBase64Url(value.signature.value)
  ) {
    return false;
  }
  return (
    sha256Hex(
      canonicalize({
        contributionVersion: value.contributionVersion,
        planHash: value.planHash,
        role: value.role,
        party: value.party,
        signature: value.signature,
      }),
    ) === value.contributionHash
  );
}

/** The buyer makes the Agreement; the seller checks the buyer's. */
const derivationOf = (role: DurableRfqLifecycleRole) =>
  role === "seller" ? deriveProposedRfqAgreement : deriveRfqAgreement;

function authorityBindsSession(
  authority: DurableRfqAgreementAuthority,
  session: RfqSessionState,
): boolean {
  try {
    if (
      !isRecord(authority) ||
      !exactKeys(authority, [
        "verifiedListing",
        "buyer",
        "seller",
        ...(authority.selectedRail === undefined ? [] : ["selectedRail"]),
        ...(authority.payoutBindings === undefined ? [] : ["payoutBindings"]),
      ])
    ) {
      return false;
    }
    const { listing, pin } = authority.verifiedListing;
    return (
      authority.verifiedListing.disposition === "verified" &&
      isListing(listing) &&
      canonicalize(pin) === canonicalize(session.listingPin) &&
      pin.contentHash === contentHash(listing as unknown as DataRecord) &&
      canonicalize(listing.pricing) === canonicalize(session.pricing) &&
      authority.buyer.identityBundle.presentedBy === session.buyer.primaryClaim &&
      identityBundleHash(authority.buyer.identityBundle) === session.buyer.bundleHash &&
      isAttestationRef(authority.buyer.vetRecordRef) &&
      canonicalize(authority.buyer.vetRecordRef) ===
        canonicalize(session.buyer.vetRecordRef) &&
      authority.seller.identityBundle.presentedBy === session.seller.primaryClaim &&
      identityBundleHash(authority.seller.identityBundle) === session.seller.bundleHash &&
      isAttestationRef(authority.seller.vetRecordRef) &&
      canonicalize(authority.seller.vetRecordRef) ===
        canonicalize(session.seller.vetRecordRef)
    );
  } catch {
    return false;
  }
}

export function durableRfqLifecycleRecordViolation<TSignature = unknown>(
  value: unknown,
): string | null {
  let record: DurableRfqLifecycleRecord<TSignature>;
  try {
    record = snapshot(value, "RFQ lifecycle record") as
      DurableRfqLifecycleRecord<TSignature>;
  } catch {
    return "record is not canonical JSON data";
  }
  if (!isRecord(record)) return "record must be an object";
  const recordKeys = [
    "storeVersion",
    "revision",
    "role",
    "jobId",
    "channelId",
    "buyerNonce",
    "sellerNonce",
    "bindingHash",
    "authority",
    "session",
    "transcript",
    "inboxPacketIds",
    "outbox",
    "numberGiven",
    "createdAt",
    "updatedAt",
    ...(record.draft === undefined ? [] : ["draft"]),
    ...(record.agreementProposal === undefined ? [] : ["agreementProposal"]),
    ...(record.proposalPending === undefined ? [] : ["proposalPending"]),
    ...(record.agreement === undefined ? [] : ["agreement"]),
    ...(record.failure === undefined ? [] : ["failure"]),
  ];
  if (!exactKeys(record, recordKeys)) return "record fields are malformed";
  if (record.storeVersion !== DURABLE_RFQ_LIFECYCLE_STORE_VERSION) {
    return "unsupported store version";
  }
  let bindingHash: string;
  try {
    bindingHash = durableRfqLifecycleBindingHash(record.role, record.session, record.authority);
  } catch {
    return "invalid RFQ checkpoint or authority";
  }
  if (
    !Number.isSafeInteger(record.revision) ||
    record.revision < 0 ||
    (record.role !== "buyer" && record.role !== "seller") ||
    record.jobId !== record.session.jobId ||
    record.channelId !== record.session.channelId ||
    !HASH.test(record.buyerNonce) ||
    !HASH.test(record.sellerNonce) ||
    record.channelId !==
      negotiationChannelId({
        jobId: record.jobId,
        listingRef: record.session.listingPin,
        buyer: record.session.buyer.primaryClaim,
        seller: record.session.seller.primaryClaim,
        buyerNonce: record.buyerNonce,
        sellerNonce: record.sellerNonce,
      }) ||
    !HASH.test(record.bindingHash) ||
    record.bindingHash !== bindingHash ||
    !authorityBindsSession(record.authority, record.session) ||
    !Array.isArray(record.transcript) ||
    !Array.isArray(record.inboxPacketIds) ||
    new Set(record.inboxPacketIds).size !== record.inboxPacketIds.length ||
    record.inboxPacketIds.some((id) => !HASH.test(id)) ||
    !Array.isArray(record.outbox) ||
    !Number.isSafeInteger(record.numberGiven) ||
    record.numberGiven < 0 ||
    !Number.isSafeInteger(record.createdAt) ||
    !Number.isSafeInteger(record.updatedAt) ||
    record.updatedAt < record.createdAt
  ) {
    return "record binding, counters, or collections are inconsistent";
  }
  if (
    record.failure !== undefined &&
    (!isRecord(record.failure) ||
      !exactKeys(
        record.failure,
        record.failure.packetId === undefined
          ? ["failureVersion", "class", "reason", "recordedAt"]
          : ["failureVersion", "class", "packetId", "reason", "recordedAt"],
      ) ||
      record.failure.failureVersion !== "1" ||
      (record.failure.class !== "transport" && record.failure.class !== "timeout" && record.failure.class !== "proposal") ||
      !isNonEmptyCanonical(record.failure.reason) ||
      !Number.isSafeInteger(record.failure.recordedAt) ||
      record.failure.recordedAt < record.createdAt ||
      (record.failure.packetId !== undefined && !HASH.test(record.failure.packetId)))
  ) {
    return "terminal lifecycle failure is malformed";
  }
  if (record.proposalPending !== undefined || record.failure?.class === "proposal") {
    if (record.role !== "buyer" || record.session.status !== "accepted" || record.agreement !== undefined ||
        (record.proposalPending !== undefined
          ? record.proposalPending !== true || record.failure !== undefined
          : record.failure?.packetId !== undefined ||
            (record.failure?.reason !== PROPOSAL_TOO_LARGE && record.failure?.reason !== PROPOSAL_FAILED))) {
      return "buyer proposal state is inconsistent";
    }
  }
  const members = negotiationMembers(record.session);
  const { status, turnCount, standingProposal } = record.session;
  let previousSequence = 0;
  let proposals = 0;
  let accepted = false;
  let ending: "aborted" | "rejected" | undefined;
  for (const saved of record.transcript) {
    if (
      !isRecord(saved) ||
      !exactKeys(saved, ["sequence", "messageHash", "message"]) ||
      !isCanonicalBase64Url(saved.message)
    ) {
      return "transcript entry is malformed";
    }
    const read = readNegotiationMessage(
      Buffer.from(saved.message, "base64url"),
      record.channelId,
      members,
    );
    if (
      read.decision !== "pass" ||
      read.messageHash !== saved.messageHash ||
      read.message.sequence !== saved.sequence ||
      saved.sequence <= previousSequence
    ) {
      return "transcript message or sequence is inconsistent";
    }
    const { type } = read.message;
    if (ending || (accepted && type !== "abort")) return "transcript continues after its end";
    if (type === "accept") {
      if (!proposals || read.message.body.acceptedSequence !== previousSequence) return "invalid acceptance";
      accepted = true;
    } else if (type === "reject" || type === "abort") {
      ending = type === "reject" ? "rejected" : "aborted";
    } else {
      proposals += 1;
    }
    previousSequence = saved.sequence;
  }
  if (
    proposals !== turnCount ||
    (status !== "max-turns" && record.transcript[proposals - 1]?.sequence !== standingProposal?.sequence) ||
    ending !== (status === "aborted" || status === "rejected" ? status : undefined) ||
    (status !== "timed-out" && status !== "aborted" && accepted !== (status === "accepted"))
  ) {
    return "transcript length or ending is inconsistent";
  }
  if (
    previousSequence !== record.session.lastSequence ||
    record.transcript.at(-1)?.messageHash !== record.session.lastMessageHash
  ) {
    return "transcript endpoint does not match the RFQ checkpoint";
  }
  if (record.draft !== undefined) {
    let draft: UnsignedNegotiationMessage;
    try {
      draft = buildNegotiationMessage(record.draft).message;
    } catch {
      return "draft is malformed";
    }
    if (
      canonicalize(draft) !== canonicalize(record.draft) ||
      draft.channelId !== record.channelId ||
      draft.sender !== ownMember(record).claim ||
      draft.sequence !== record.numberGiven ||
      turnRefusal(record.session, draft, record.agreement !== undefined) !== null
    ) {
      return "draft does not fit the RFQ checkpoint";
    }
  }
  const packetIds = new Set<string>();
  for (const [index, entry] of record.outbox.entries()) {
    let packet: RfqLifecyclePacket<TSignature>;
    try {
      if (
        !isRecord(entry) ||
        !exactKeys(entry, [
          "packet",
          "state",
          "attempts",
          "queuedAt",
          "updatedAt",
          ...(entry.reason === undefined ? [] : ["reason"]),
        ])
      ) {
        return "outbox entry fields are malformed";
      }
      packet = capturePacket(entry.packet);
    } catch {
      return "outbox contains a malformed packet";
    }
    if (
      packetIds.has(packet.packetId) ||
      packet.jobId !== record.jobId ||
      packet.channelId !== record.channelId ||
      packet.sender !== roleClaim(record, record.role) ||
      packet.recipient !== roleClaim(record, otherRole(record.role)) ||
      (packet.kind === "turn" &&
        ((ownMessage(record, index)?.message.sequence ?? Infinity) > record.numberGiven ||
          (entry.state === "acknowledged" &&
            !record.transcript.some(({ message }) => message === packet.message)))) ||
      !["pending", "indeterminate", "acknowledged", "rejected"].includes(entry.state) ||
      !Number.isSafeInteger(entry.attempts) ||
      entry.attempts < 0 ||
      !Number.isSafeInteger(entry.queuedAt) ||
      !Number.isSafeInteger(entry.updatedAt) ||
      entry.queuedAt < record.createdAt ||
      entry.updatedAt < entry.queuedAt ||
      (entry.reason !== undefined && !isNonEmptyCanonical(entry.reason))
    ) {
      return "outbox routing or state is inconsistent";
    }
    packetIds.add(packet.packetId);
  }
  // Only Phase 1 can continue after a refused turn.
  const rejectedOutbox = record.outbox.filter(
    (entry) => entry.state === "rejected" && (!phaseOneWire || entry.packet.kind !== "turn"),
  );
  if (
    (record.failure?.class === "transport" &&
      (record.failure.packetId === undefined ||
        rejectedOutbox.length !== 1 ||
        rejectedOutbox[0]!.packet.packetId !== record.failure.packetId ||
        rejectedOutbox[0]!.reason !== record.failure.reason ||
        rejectedOutbox[0]!.updatedAt !== record.failure.recordedAt)) ||
    (record.failure?.class !== "transport" && rejectedOutbox.length !== 0)
  ) {
    return "terminal transport failure does not match the rejected outbox entry";
  }
  if (record.agreementProposal !== undefined) {
    try {
      const { packet: received, arrivedAt } = record.agreementProposal;
      const packet = capturePacket(received);
      if (
        !exactKeys(record.agreementProposal, ["packet", "arrivedAt"]) ||
        record.role !== "seller" ||
        packet.kind !== "agreement-proposal" ||
        canonicalize([packet.jobId, packet.channelId, packet.sender, packet.recipient]) !==
          canonicalize([record.jobId, record.channelId, roleClaim(record, "buyer"), roleClaim(record, "seller")]) ||
        !Number.isSafeInteger(arrivedAt) ||
        arrivedAt < record.createdAt ||
        arrivedAt > record.updatedAt ||
        Math.abs(packet.plan.draft.generatedAt - arrivedAt) > GENERATED_AT_SKEW_MS
      ) {
        return "agreement proposal is inconsistent";
      }
    } catch {
      return "agreement proposal is malformed";
    }
  }
  if (record.agreement !== undefined) {
    try {
      if (
        !isRecord(record.agreement) ||
        !exactKeys(record.agreement, [
          "plan",
          "contributions",
          ...(record.agreement.finalized === undefined ? [] : ["finalized"]),
        ])
      ) {
        return "agreement state fields are malformed";
      }
      const expectedPlan = createFixedPriceAgreementSigningPlan(
        record.agreement.plan.draft,
      );
      const expectedRfqPlan = createFixedPriceAgreementSigningPlan(
        derivationOf(record.role)({
          ...record.authority,
          session: record.session,
          generatedAt: record.agreement.plan.draft.generatedAt,
        }),
      );
      if (
        canonicalize(expectedPlan) !== canonicalize(record.agreement.plan) ||
        canonicalize(expectedRfqPlan) !== canonicalize(record.agreement.plan) ||
        record.agreement.plan.draft.jobId !== record.jobId ||
        record.agreement.plan.draft.derivedFromPattern !== "rfq" ||
        record.agreement.plan.draft.derivedFromChannel?.subnet !== record.channelId ||
        record.session.status !== "accepted" ||
        !Array.isArray(record.agreement.contributions) ||
        (record.agreement.contributions.length !== 1 &&
          record.agreement.contributions.length !== 2) ||
        (record.agreement.contributions.length === 2) !==
          (record.agreement.finalized !== undefined) ||
        !validContribution(
          record.agreement.contributions[0],
          "buyer",
          record.session.buyer.primaryClaim,
        ) ||
        record.agreement.contributions[0]!.planHash !== record.agreement.plan.planHash
      ) {
        return "agreement plan or buyer contribution is inconsistent";
      }
      const { plan = null, buyerContribution = null } = record.agreementProposal?.packet ?? {};
      if (
        record.role === "seller" &&
        canonicalize([plan, buyerContribution]) !==
          canonicalize([record.agreement.plan, record.agreement.contributions[0]])
      ) {
        return "agreement does not match the saved proposal";
      }
      if (
        record.agreement.contributions.length === 2 &&
        (!validContribution(
          record.agreement.contributions[1],
          "seller",
          record.session.seller.primaryClaim,
        ) ||
          record.agreement.contributions[1]!.planHash !==
            record.agreement.plan.planHash)
      ) {
        return "seller agreement contribution is inconsistent";
      }
      if (record.agreement.finalized !== undefined) {
        const signatures = record.agreement.contributions.map(
          (contribution) => contribution.signature,
        );
        if (
          record.agreement.contributions.length !== 2 ||
          !isAgreementArtifact(record.agreement.finalized) ||
          contentHash(record.agreement.finalized as unknown as DataRecord) !==
            record.agreement.plan.agreementHash ||
          canonicalize(record.agreement.finalized.signatures) !==
            canonicalize(signatures)
        ) {
          return "finalized agreement does not match its exact contributions";
        }
      }
    } catch {
      return "agreement state is malformed";
    }
  }
  return null;
}

function arrayPrefix(left: readonly unknown[], right: readonly unknown[]): boolean {
  return (
    right.length >= left.length &&
    left.every((value, index) => canonicalize(value) === canonicalize(right[index]))
  );
}

/** Append-only/monotonic CAS gate shared by every persistent store adapter. */
export function durableRfqLifecycleTransitionViolation<TSignature = unknown>(
  priorValue: unknown,
  nextValue: unknown,
): string | null {
  const priorViolation = durableRfqLifecycleRecordViolation<TSignature>(priorValue);
  if (priorViolation !== null) return `prior record: ${priorViolation}`;
  const nextViolation = durableRfqLifecycleRecordViolation<TSignature>(nextValue);
  if (nextViolation !== null) return `next record: ${nextViolation}`;
  const prior = priorValue as DurableRfqLifecycleRecord<TSignature>;
  const next = nextValue as DurableRfqLifecycleRecord<TSignature>;
  if (
    next.role !== prior.role ||
    next.jobId !== prior.jobId ||
    next.channelId !== prior.channelId ||
    next.bindingHash !== prior.bindingHash ||
    canonicalize(lifecycleBindingMaterial(next.role, next.session, next.authority)) !==
      canonicalize(lifecycleBindingMaterial(prior.role, prior.session, prior.authority)) ||
    next.revision !== prior.revision + 1 ||
    next.createdAt !== prior.createdAt ||
    next.updatedAt < prior.updatedAt
  ) {
    return "static authority or revision is non-monotonic";
  }
  if (
    !arrayPrefix(prior.transcript, next.transcript) ||
    // An answer that names our unconfirmed message brings that message along.
    next.transcript.length > prior.transcript.length + 2 ||
    !arrayPrefix(prior.inboxPacketIds, next.inboxPacketIds) ||
    next.inboxPacketIds.length > prior.inboxPacketIds.length + 1 ||
    next.outbox.length < prior.outbox.length ||
    next.outbox.length > prior.outbox.length + 1
  ) {
    return "transcript, inbox, or outbox history is not append-only";
  }
  for (let index = 0; index < prior.outbox.length; index += 1) {
    const before = prior.outbox[index]!;
    const after = next.outbox[index]!;
    if (
      canonicalize(before.packet) !== canonicalize(after.packet) ||
      after.attempts < before.attempts ||
      after.queuedAt !== before.queuedAt ||
      after.updatedAt < before.updatedAt ||
      ((before.state === "acknowledged" || before.state === "rejected") &&
        canonicalize(before) !== canonicalize(after)) ||
      (before.state === "indeterminate" && after.state === "pending")
    ) {
      return "an existing outbox entry was replaced or rolled back";
    }
  }
  if (next.outbox.length === prior.outbox.length + 1) {
    const added = next.outbox.at(-1)!;
    if (added.state !== "pending" || added.attempts !== 0) {
      return "a new outbox entry did not begin as an unattempted intent";
    }
    if (
      added.packet.kind === "turn" &&
      (prior.draft === undefined ||
        next.draft !== undefined ||
        ownMessage(next, prior.outbox.length)!.messageHash !==
          buildNegotiationMessage(prior.draft).messageHash)
    ) {
      return "a message was signed before it was saved";
    }
  }
  if (
    next.numberGiven < prior.numberGiven ||
    (next.draft !== undefined &&
      next.numberGiven === prior.numberGiven &&
      canonicalize(next.draft) !== canonicalize(prior.draft ?? null))
  ) {
    return "a number of this side was given out twice";
  }
  if (
    next.session.turnCount < prior.session.turnCount ||
    next.session.lastSequence < prior.session.lastSequence ||
    next.session.awaitingSince < prior.session.awaitingSince ||
    (prior.session.status !== "open" &&
      !(
        prior.session.status === "accepted" &&
        next.agreement === undefined &&
        (next.session.status === "aborted" || next.session.status === "timed-out")
      ) &&
      canonicalize(next.session) !== canonicalize(prior.session))
  ) {
    return "RFQ session checkpoint was rolled back or reopened";
  }
  if (prior.proposalPending && !next.proposalPending && next.session.status === "accepted" &&
      !next.agreement && !next.failure) return "buyer proposal outcome is missing";
  if (
    prior.failure !== undefined &&
    canonicalize(next.failure) !== canonicalize(prior.failure)
  ) {
    return "terminal lifecycle failure was removed or replaced";
  }
  if (
    prior.agreementProposal === undefined
      ? next.agreementProposal !== undefined && next.agreement !== undefined
      : canonicalize(next.agreementProposal ?? null) !== canonicalize(prior.agreementProposal)
  ) {
    return "agreement proposal was not saved before its answer, or was replaced";
  }
  if (prior.agreement !== undefined) {
    if (
      next.agreement === undefined ||
      canonicalize(next.agreement.plan) !== canonicalize(prior.agreement.plan) ||
      !arrayPrefix(
        prior.agreement.contributions,
        next.agreement.contributions,
      ) ||
      (prior.agreement.finalized !== undefined &&
        canonicalize(next.agreement.finalized) !==
          canonicalize(prior.agreement.finalized))
    ) {
      return "agreement signing state was removed or replaced";
    }
  }
  return null;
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

function proposalResult<TSignature>(
  record: Readonly<DurableRfqLifecycleRecord<TSignature>>,
  reason = record.failure?.reason,
): DurableRfqLifecycleResult<TSignature> {
  if (reason === undefined) return { status: "indeterminate", reason: "RFQ agreement signature is pending", record };
  return reason === PROPOSAL_TOO_LARGE
    ? admissionFailure({ ...refuseMessage("negotiation.message_too_large"), reason,
        sentence: "Your Agreement proposal is too long. It wasn't sent." }, record)
    : { status: "rejected", reason, record };
}

function outcome(record: Readonly<DurableRfqLifecycleRecord>, sentence: string): string {
  // A signature interrupted before saving never left this machine.
  return record.agreement || record.agreementProposal ? sentence : nothingHappened(sentence);
}

function failureReason(failure: DurableRfqLifecycleFailure): string {
  return phaseOneWire && failure.class === "transport" ? DELIVERY_REFUSED : failure.reason;
}

function captureTransportResult(
  value: unknown,
  allowAbsent: boolean,
): RfqLifecycleTransportResult {
  const malformed = () => new DacsError("RFQ lifecycle transport result is malformed");
  if (!phaseOneWire) value = snapshot(value, "RFQ lifecycle transport result");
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
  if (count === 1 && (disposition === "acknowledged" || (allowAbsent && disposition === "absent"))) {
    return { disposition };
  }
  if (count !== 2 || (disposition !== "rejected" && disposition !== "indeterminate")) throw malformed();
  const reason = field("reason");
  if (!phaseOneWire) {
    if (!isNonEmptyCanonical(reason)) throw malformed();
    return { disposition, reason };
  }
  // Phase 1 keeps a fixed sentence and inspects only short diagnostics.
  if (typeof reason !== "string" ||
      (reason.length <= 512 && !isNonEmptyCanonical(snapshot(reason, "RFQ transport reason")))) {
    throw malformed();
  }
  return { disposition, reason: disposition === "rejected" ? DELIVERY_REFUSED : DELIVERY_UNCONFIRMED };
}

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
            ? { disposition: "acknowledged" }
            : {
                disposition: "rejected",
                reason: "packetId is already bound to different bytes",
              };
        }
        packets.set(packet.packetId, structuredClone(packet));
        const queue = queues.get(packet.recipient) ?? [];
        queue.push(packet.packetId);
        queues.set(packet.recipient, queue);
        return { disposition: "acknowledged" };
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
          ? { disposition: "acknowledged" }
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
  const { sentence, reason } = refuseTurn(code);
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

/**
 * An accept names the standing proposal by number. An omitted reason defaults
 * to "unspecified". A stop leaves 99 numbers free for crossing messages.
 * Price checks follow the state and turn checks in turnRefusal.
 */
function ownTurn(
  record: Readonly<DurableRfqLifecycleRecord>,
  type: UnsignedNegotiationMessage["type"],
  value: Readonly<RfqProposal> | string | null,
  sentAt: number,
): UnsignedNegotiationMessage {
  const { channelId, lastSequence, standingProposal } = record.session;
  const contents = type === "accept" ? { acceptedSequence: standingProposal?.sequence }
    : type === "reject" || type === "abort" ? { reason: value }
    : { price: typeof value === "object" ? value?.price : undefined };
  return {
    canonicalChannelMessageVersion: "1",
    channelId,
    sequence: Math.max(lastSequence, record.numberGiven) + (type === "abort" ? 100 : 1),
    sender: ownMember(record).claim,
    sentAt,
    type,
    body: { rfqBodyVersion: "1", ...contents },
    ...(type === "offer" || type === "abort" ? {} : { refs: { repliesTo: standingProposal?.sequence } }),
  } as UnsignedNegotiationMessage;
}

/** `patch.draft` replaces the draft and null removes it. A draft that no longer fits the talk goes away by itself. */
function nextRecord<TSignature>(
  record: Readonly<DurableRfqLifecycleRecord<TSignature>>,
  now: number,
  { draft = record.draft, ...patch }: Partial<Omit<DurableRfqLifecycleRecord<TSignature>, "draft">> & {
    draft?: UnsignedNegotiationMessage | null | undefined;
  },
): DurableRfqLifecycleRecord<TSignature> {
  const next: DurableRfqLifecycleRecord<TSignature> = {
    ...structuredClone(record),
    ...structuredClone(patch),
    revision: record.revision + 1,
    updatedAt: Math.max(record.updatedAt, now),
  };
  if (record.session.status === "accepted" && next.session.terminalReason !== undefined) {
    next.session.terminalReason = outcome(next, next.session.terminalReason);
    if (next.failure?.class === "timeout") next.failure.reason = next.session.terminalReason;
  }
  delete next.draft;
  if (next.agreement || next.failure || next.session.status !== "accepted") delete next.proposalPending;
  if (draft && turnRefusal(next.session, draft, next.agreement !== undefined) === null) {
    next.draft = structuredClone(draft);
  }
  return next;
}

function trustedNow(nowMs: () => number): number {
  const value = nowMs();
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new DacsError("durable RFQ clock returned an invalid unix-ms value");
  }
  return value;
}

/**
 * Check the deadline on turns, explicit sweeps and Phase 1 reads. A timed-out
 * buyer with a saved signature keeps the accepted talk and records a failure.
 */
export async function readCurrentRfq<TSignature>(
  load: () => Promise<DurableRfqRecordLoad<TSignature>>,
  write: (prior: Readonly<DurableRfqLifecycleRecord<TSignature>>, next: DurableRfqLifecycleRecord<TSignature>) =>
    Promise<DurableRfqRecordWrite<TSignature>> | DurableRfqRecordWrite<TSignature>,
  nowMs: () => number,
  checkTimeout = true,
): Promise<
  | (Extract<DurableRfqRecordLoad<TSignature>, { status: "ok" }> & { now: number; ended: boolean })
  | Exclude<DurableRfqRecordLoad<TSignature>, { status: "ok" }>
> {
  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
    const loaded = await load();
    if (loaded.status !== "ok") return loaded;
    const { record } = loaded;
    let now: number;
    try {
      now = Math.max(trustedNow(nowMs), record.updatedAt);
    } catch (cause) {
      return {
        status: "unavailable",
        reason: cause instanceof DacsError ? cause.message : "RFQ clock failed",
      };
    }
    const closed = (!phaseOneWire && !checkTimeout) || record.agreement?.finalized !== undefined || record.failure !== undefined
      ? record.session
      : closeIfOverdue(record.session, now, deadlineOf(record));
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
  const agreementSigner = captureLifecycleAgreementSigner(signerSource);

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
      return captureLoadResult<TSignature>(raw);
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

  function current(jobId: string, checkTimeout: boolean = phaseOneWire) {
    return readCurrentRfq<TSignature>(() => load(jobId),
      (prior, next) => compareAndSwap(jobId, prior.revision, next), nowMs, checkTimeout);
  }
  const inspect = phaseOneWire ? current : load;

  async function updateOutbox(
    jobId: string,
    packetId: string,
    reported: Exclude<RfqLifecycleTransportResult, { disposition: "absent" }>,
  ): Promise<DurableRfqLifecycleResult<TSignature>> {
    for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
      const loaded = await current(jobId);
      if (loaded.status !== "ok") return loadFailure(loaded);
      const index = loaded.record.outbox.findIndex(
        (entry) => entry.packet.packetId === packetId,
      );
      if (index < 0) {
        return { status: "rejected", reason: "RFQ outbox packet is missing" };
      }
      if (loaded.record.failure !== undefined) {
        return {
          status: "rejected",
          reason: failureReason(loaded.record.failure),
          record: loaded.record,
        };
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
      const own = ownMessage(loaded.record, index);
      // With both signatures saved a refused packet ends nothing: what became of it is asked again later.
      const settled = phaseOneWire && own === null && loaded.record.agreement?.finalized !== undefined;
      const answered = settled && reported.disposition === "rejected"
        ? { disposition: "indeterminate" as const, reason: DELIVERY_UNCONFIRMED }
        : reported;
      const result = phaseOneWire && answered.disposition !== "acknowledged" &&
        (answered.reason === DELIVERY_REFUSED || answered.reason === DELIVERY_UNCONFIRMED)
        ? { ...answered, reason: outcome(loaded.record, answered.reason) }
        : answered;
      const observedAt = loaded.now;
      const code = own === null
        ? null
        : turnRefusal(loaded.record.session, own.message, loaded.record.agreement !== undefined);
      if (code !== null && result.disposition === "acknowledged") {
        return refused(code, "rejected", { record: loaded.record });
      }
      // The seller's own stop ends its talk, also when the other side refuses the message.
      const stops = phaseOneWire && role === "seller" && own?.message.type === "abort" && result.disposition === "rejected";
      const confirmed = own !== null && code === null && (stops || result.disposition === "acknowledged")
        ? confirmation(loaded.record, own, observedAt)
        : null;
      const outbox = structuredClone(loaded.record.outbox);
      outbox[index] = {
        ...outbox[index]!,
        state: result.disposition,
        attempts: outbox[index]!.attempts + 1,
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
          ...(result.disposition === "rejected" && (!phaseOneWire || own === null)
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

  async function publishPacket(
    packet: Readonly<RfqLifecyclePacket<TSignature>>,
  ): Promise<DurableRfqLifecycleResult<TSignature>> {
    let result: Exclude<RfqLifecycleTransportResult, { disposition: "absent" }>;
    try {
      result = captureTransportResult(
        await transportPublish(packet),
        false,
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
      result = captureTransportResult(await transportReconcile(packet), true);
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
    resumed = false,
  ): Promise<DurableRfqLifecycleResult<TSignature>> {
    const draft = buildNegotiationMessage(drafted.draft!);
    let message: RfqMessageBytes<TSignature>;
    try {
      const signature = await signChannelMessage(draft, Object.freeze({ jobId: drafted.jobId, resumed }));
      message = Buffer.from(
        attachNegotiationSignature(
          draft.message,
          signature as NegotiationSignature,
          ownMember(drafted),
        ),
      ).toString("base64url") as RfqMessageBytes<TSignature>;
    } catch {
      return { status: "rejected", reason: "RFQ channel signing failed", record: drafted };
    }
    const packet = makePacket(drafted, { kind: "turn", message });
    for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt += 1) {
      const loaded = await current(drafted.jobId);
      if (loaded.status !== "ok") return loadFailure(loaded);
      const { record, now } = loaded;
      if (record.session.status === "timed-out") {
        return refused("negotiation.turn_late", "rejected", { record });
      }
      if (canonicalize(record.draft ?? null) !== canonicalize(draft.message)) {
        const code = turnRefusal(record.session, draft.message, record.agreement !== undefined);
        return code === null
          ? { status: "conflict", reason: "RFQ draft was signed or replaced meanwhile", record }
          : refused(code, "rejected", { record });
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
      if (staged.status === "ready") return publishPacket(packet);
      if (staged.status !== "conflict") return staged;
    }
    return { status: "conflict", reason: "RFQ draft CAS retry limit reached" };
  }

  /** `seen` is the last number a policy decided on; its answer doesn't fit a later message. */
  async function enqueueTurn(
    jobId: string,
    type: UnsignedNegotiationMessage["type"],
    value: RfqProposal | string | null = "unspecified",
    seen?: number,
  ): Promise<DurableRfqLifecycleResult<TSignature>> {
    let owned: RfqProposal | string | null;
    try {
      owned = snapshot(value, "RFQ lifecycle turn body");
    } catch {
      return { status: "rejected", reason: "RFQ turn body is malformed" };
    }
    const loaded = await current(jobId, true);
    if (loaded.status !== "ok") return loadFailure(loaded);
    const { record, now } = loaded;
    const { session } = record;
    if (!phaseOneWire && record.failure) return { status: "rejected", reason: record.failure.reason, record };
    if (record.proposalPending || record.failure?.class === "proposal") return proposalResult(record);
    if (session.status === "timed-out") {
      return refused("negotiation.turn_late", "rejected", { record });
    }
    if (seen !== undefined && seen !== session.lastSequence) {
      return refused("negotiation.turn_reply", "rejected", { record });
    }
    const { answer, stop } = unconfirmed(record);
    const message = ownTurn(record, type, owned, now);
    // While a message of ours waits for its receipt, only a stop is possible.
    const code = turnRefusal(
      answer === undefined && stop === undefined
        ? session
        : { ...session, expectedSender: roleClaim(record, otherRole(role)) },
      message,
      record.agreement !== undefined,
    );
    if (code !== null) return refused(code, "rejected", { record });
    if (type === "offer" || type === "counter") {
      try {
        validateRfqProposal(owned, session.pricing);
      } catch {
        return refused("negotiation.price_range", "rejected", { record });
      }
    }
    if (stop !== undefined) return redrive(record.outbox[stop.index]!.packet);
    if (!Number.isSafeInteger(message.sequence)) {
      return {
        status: "rejected",
        reason: "RFQ message has no number left",
        sentence: outcome(
          record,
          "There is no number left for your message, so it wasn't sent. The negotiation ends when its time is over.",
        ),
        record,
      };
    }
    let draft: UnsignedNegotiationMessage;
    try {
      draft = buildNegotiationMessage(message).message;
    } catch (cause) {
      return { status: "rejected", reason: (cause as Error).message, record };
    }
    if (record.draft !== undefined) {
      const { sequence, sentAt } = record.draft;
      if (canonicalize({ ...draft, sequence, sentAt }) === canonicalize(record.draft)) {
        return signDraft(record);
      }
    }
    const saved = await write(
      record,
      nextRecord(record, now, { draft, numberGiven: draft.sequence }),
    );
    return saved.status === "ready" ? signDraft(saved.record) : saved;
  }

  async function receiveTurn(
    record: Readonly<DurableRfqLifecycleRecord<TSignature>>,
    packet: RfqLifecycleTurnPacket<TSignature>,
    receivedAt: number,
  ): Promise<DurableRfqLifecycleResult<TSignature>> {
    const { message } = packet;
    const bytes = Buffer.from(message, "base64url");
    const { answer, stop } = unconfirmed(record);
    const advance = (session: RfqSessionState) =>
      advanceRfqSession(
        session,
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
      const reply = readNegotiationMessage(bytes, record.channelId, negotiationMembers(record.session));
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

  /**
   * The Agreement of an accepted talk, worked out from this side's own record.
   * `now` is when this side first saw `generatedAt`.
   */
  function agreementPlan(
    record: Readonly<DurableRfqLifecycleRecord<TSignature>>,
    generatedAt: number,
    now: number,
  ): Readonly<FixedPriceAgreementSigningPlan> {
    const draft = derivationOf(role)({
      ...record.authority,
      session: record.session,
      generatedAt,
    });
    if (Math.abs(generatedAt - now) > GENERATED_AT_SKEW_MS) {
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
  ): Promise<DurableRfqLifecycleResult<TSignature> | null> {
    const loaded = await current(record.jobId);
    if (loaded.status !== "ok") return loadFailure(loaded);
    if (loaded.record.revision === record.revision) {
      return cosigned === undefined ? null : lateYes(record, cosigned, loaded.now);
    }
    return loaded.record.session.status === "accepted"
      ? { status: "conflict", reason: "RFQ lifecycle state changed concurrently" }
      : refusedAfterEnd(loaded.record);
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
    if (role === "seller" && !["open", "accepted"].includes(record.session.status)) {
      return refusedAfterEnd(record);
    }
    if (role !== "seller") {
      return { status: "rejected", reason: "agreement proposal is not expected", record };
    }
    const saved = record.agreementProposal;
    if (saved !== undefined && saved.packet.packetId !== packet.packetId) {
      return refused("negotiation.talk_accepted", "rejected", { record });
    }
    const { answer, stop } = unconfirmed(record);
    if (stop !== undefined) {
      return refused("negotiation.turn_not_yours", "rejected", { record });
    }
    let accepted: Partial<ReturnType<typeof confirmation<TSignature>>> = {};
    if (record.session.status === "open") {
      // Only a proposal that names our unconfirmed accept shows that the accept arrived.
      if (answer?.message.type !== "accept" ||
          packet.plan.draft.derivedFromChannel?.lastMessageHash !== answer.messageHash) {
        return { status: "indeterminate", reason: "the proposal names no accept that is known here", record };
      }
      accepted = confirmation(record, answer, receivedAt);
    }
    const arrivedAt = saved?.arrivedAt ?? receivedAt;
    let expectedPlan: Readonly<FixedPriceAgreementSigningPlan>;
    try {
      expectedPlan = agreementPlan({ ...record, ...accepted }, packet.plan.draft.generatedAt, arrivedAt);
      if (canonicalize(expectedPlan) !== canonicalize(packet.plan)) {
        throw new DacsError("buyer substituted the RFQ agreement signing plan");
      }
    } catch (cause) {
      return {
        status: "rejected",
        reason: cause instanceof Error ? cause.message : "agreement proposal is invalid",
        record,
      };
    }
    const late = lateYes(record, expectedPlan, receivedAt);
    if (late !== null) return late;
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
    if (saved === undefined) {
      const kept = await write(
        record,
        nextRecord(record, receivedAt, { ...accepted, agreementProposal: { packet, arrivedAt } }),
      );
      if (kept.status !== "ready") return kept;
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
    if (changed !== null) return changed;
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
      // The proposal passed every check, so this is a fault of this side. The same proposal can come again.
      return {
        status: "indeterminate",
        reason: cause instanceof Error ? cause.message : "the seller's signature couldn't be made",
        record,
      };
    }
    const changedMeanwhile = await changedSince(record, expectedPlan);
    if (changedMeanwhile !== null) return changedMeanwhile;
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
        queuedAt: receivedAt,
        updatedAt: receivedAt,
      },
    ];
    const staged = await write(
      record,
      nextRecord(record, receivedAt, {
        inboxPacketIds: [...record.inboxPacketIds, packet.packetId],
        outbox,
        agreement: {
          plan: expectedPlan,
          contributions: [packet.buyerContribution, sellerContribution],
          finalized,
        },
      }),
    );
    if (staged.status !== "ready") return staged;
    return publishPacket(response);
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
    if (record.failure !== undefined) return refused("negotiation.turn_late", "rejected", { record });
    let finalized: AgreementArtifact;
    let checked = true;
    try {
      finalized = await finalizeFixedPriceAgreementContributions(
        record.agreement.plan,
        [record.agreement.contributions[0]!, packet.sellerContribution],
        async (input) => {
          checked = false;
          const found = await verifyAgreementContribution(input);
          checked = found === "valid" || found === "invalid";
          return found;
        },
      );
    } catch (cause) {
      return {
        status: checked ? "rejected" : "indeterminate",
        reason: cause instanceof Error ? cause.message : "seller contribution is invalid",
        record,
      };
    }
    // The seller's valid signature over this plan shows that the proposal arrived.
    const outbox = record.outbox.map((entry) => {
      if (entry.packet.kind !== "agreement-proposal" || entry.state === "acknowledged") return entry;
      const arrived = { ...entry, state: "acknowledged" as const, updatedAt: receivedAt };
      delete arrived.reason;
      return arrived;
    });
    return write(
      record,
      nextRecord(record, receivedAt, {
        inboxPacketIds: [...record.inboxPacketIds, packet.packetId],
        outbox,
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
        const saved = await inspect(record.jobId);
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
        const loaded = await current(packet.jobId, phaseOneWire || packet.kind === "turn");
        if (loaded.status !== "ok") return provenAnswer(loadFailure(loaded));
        const { record, now: receivedAt } = loaded;
        if (
          packet.channelId !== record.channelId ||
          packet.recipient !== roleClaim(record, role) ||
          packet.sender !== roleClaim(record, otherRole(role))
        ) {
          return { status: "rejected", reason: "RFQ packet routing does not bind this session", record };
        }
        if (record.inboxPacketIds.includes(packet.packetId)) {
          return { status: "duplicate", record };
        }
        if (record.failure?.class === "proposal") return proposalResult(record);
        if (record.failure && (!phaseOneWire || record.failure.class === "transport")) {
          return { status: "rejected", reason: failureReason(record.failure), record };
        }
        const result =
          packet.kind === "turn"
            ? await receiveTurn(record, packet, receivedAt)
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
      if (record.proposalPending || record.failure?.class === "proposal") return proposalResult(record);
      if (record.failure !== undefined) {
        return { status: "rejected", reason: failureReason(record.failure), record };
      }
      if (record.draft !== undefined) return signDraft(record, true);
      const { status } = record.session;
      const { answer, stop } = unconfirmed(record);
      // An ended talk sends nothing more, and a stop makes the message before it needless.
      const own = status === "open" || status === "accepted" ? (stop ?? answer) : undefined;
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
      if (loaded.status !== "ok") return loadFailure(loaded);
      const { now } = loaded;
      let { record } = loaded;
      if (record.proposalPending || record.failure?.class === "proposal") return proposalResult(record);
      if (record.failure !== undefined) {
        return { status: "rejected", reason: failureReason(record.failure), record };
      }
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
      if (unconfirmed(record).stop !== undefined) {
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
        if (algorithm !== "ed25519") {
          const reserved = await write(record, nextRecord(record, now, { proposalPending: true }));
          if (reserved.status !== "ready") return reserved;
          record = reserved.record;
          const changed = await changedSince(record);
          if (changed !== null) return changed;
        }
        buyerContribution = await createFixedPriceAgreementSignatureContribution(
          plan,
          "buyer",
          agreementSigner,
        );
      } catch (cause) {
        if (record.proposalPending) return proposalResult(record);
        return {
          status: "rejected",
          reason: cause instanceof Error ? cause.message : "RFQ agreement preparation failed",
          record,
        };
      }
      const changed = await changedSince(record);
      if (changed !== null) return changed;
      let packet: Readonly<RfqLifecyclePacket<TSignature>>;
      try {
        packet = proposalPacket(buyerContribution);
      } catch (cause) {
        const failure = { failureVersion: "1", class: "proposal", reason: packetFailure(cause), recordedAt: now } as const;
        const kept = await write(record, nextRecord(record, now, { failure }));
        return kept.status === "ready" ? proposalResult(kept.record) : kept;
      }
      const staged = await write(
        record,
        nextRecord(record, now, {
          agreement: { plan, contributions: [buyerContribution] },
          outbox: [
            ...structuredClone(record.outbox),
            { packet, state: "pending", attempts: 0, queuedAt: now, updatedAt: now },
          ],
        }),
      );
      if (staged.status !== "ready") return staged;
      return publishPacket(packet);
    },
    getStatus: phaseOneWire ? async (jobId) => {
      const loaded = await current(jobId);
      return loaded.status === "ok" ? { status: "ok", record: loaded.record } : loaded;
    } : load,
  };
}
