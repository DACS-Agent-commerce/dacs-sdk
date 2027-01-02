import { isNfc } from "../canonical/combining.js";
import { COMPONENT_SIGNATURE_ALGORITHMS, isCanonicalBase64Url } from "../artifacts/signatures.js";
import { canonicalize, sha256Hex } from "../canonical/index.js";
import { snapshotCanonicalJsonRead } from "../canonical/snapshot.js";
import { DacsError } from "../errors.js";
import { deepFreeze } from "../internal/deepFreeze.js";
import { exactKeys } from "../internal/exactKeys.js";
import { isRecord } from "../internal/isRecord.js";
import { negotiationMembers } from "./rfqSession.js";
import { rfqSessionCheckpointHash, type RfqSessionState } from "./rfq.js";
import {
  buildMessage, readNegotiationEnvelope, type UnsignedNegotiationMessage,
} from "./negotiationMessage.js";
import {
  createFixedPriceAgreementSigningPlan, type FixedPriceAgreementSignatureContribution,
} from "./fixedPriceExchange.js";
import { checkRfqPacketSize } from "./rfqPacketSize.js";
import type {
  DurableRfqAgreementAuthority, DurableRfqLifecycleRecord, DurableRfqLifecycleRole,
  RfqLifecyclePacket, RfqLifecycleTurnPacket,
} from "./durableRfqLifecycle.js";

export const DURABLE_RFQ_LIFECYCLE_STORE_VERSION = 2 as const;

export type DataRecord = Record<string, unknown>;

export { exactKeys };

export const HASH = /^[0-9a-f]{64}$/;
export const SIGNATURE_ALGORITHMS: ReadonlySet<string> = new Set(
  COMPONENT_SIGNATURE_ALGORITHMS,
);

export function isNonEmptyCanonical(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.trim() === value &&
    isNfc(value)
  );
}

export const roleClaim = (
  record: Readonly<DurableRfqLifecycleRecord>,
  role: DurableRfqLifecycleRole,
): string =>
  role === "buyer"
    ? record.session.buyer.primaryClaim
    : record.session.seller.primaryClaim;

export const otherRole = (role: DurableRfqLifecycleRole): DurableRfqLifecycleRole =>
  role === "buyer" ? "seller" : "buyer";

/** This side as the author of messages. */
export const ownMember = (record: Readonly<DurableRfqLifecycleRecord>) =>
  negotiationMembers(record.session)[record.role === "buyer" ? 0 : 1];

export interface OwnMessage {
  /** Its place in the outbox. */
  index: number;
  packet: RfqLifecycleTurnPacket;
  message: UnsignedNegotiationMessage;
  messageHash: string;
}

/** The message of this side in one outbox entry, or null for a packet of an Agreement or an unreadable message. */
export function ownMessage(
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
    const { message, messageHash } = buildMessage(read.unsigned as UnsignedNegotiationMessage, record.rules !== "hosted");
    return { index, packet, message, messageHash };
  } catch {
    return null;
  }
}

export function snapshot<T>(value: T, subject: string): T {
  return deepFreeze(snapshotCanonicalJsonRead(value, subject));
}

/** What never changes after opening. */
export function lifecycleBindingMaterial(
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

export function withPacketId<TSignature>(
  packet: Omit<RfqLifecyclePacket<TSignature>, "packetId">,
): Readonly<RfqLifecyclePacket<TSignature>> {
  return snapshot(
    { ...packet, packetId: rfqLifecyclePacketId(packet) },
    "RFQ packet",
  ) as Readonly<RfqLifecyclePacket<TSignature>>;
}

export function capturePacket<TSignature>(value: unknown): RfqLifecyclePacket<TSignature> {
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

export function validContribution(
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
