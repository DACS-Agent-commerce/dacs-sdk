import { isCanonicalBase64Url } from "../artifacts/signatures.js";
import { isAgreementArtifact, isAttestationRef, isListing } from "../artifacts/validators.js";
import { canonicalize, contentHash } from "../canonical/index.js";
import { isRecord } from "../internal/isRecord.js";
import { exactKeys, validProposalState } from "./durableRfqLifecycle.js";
import { legacyOpen, prescribedStop, replays, savedHistory } from "./rfqLifecycleReplay.js";
import { identityBundleHash } from "../identity/bundle.js";
import { ended, negotiationMembers, turnRefusal } from "./rfqSession.js";
import type { RfqSessionState } from "./rfq.js";
import {
  ABORT_REASONS, buildMessage, readNegotiationEnvelope, type UnsignedNegotiationMessage,
} from "./negotiationMessage.js";
import { createFixedPriceAgreementSigningPlan } from "./fixedPriceExchange.js";
import {
  deriveRfqAgreement,
  deriveProposedRfqAgreement,
  GENERATED_AT_SKEW_MS,
} from "./rfqAgreement.js";
import { negotiationChannelId } from "./negotiationId.js";
import {
  DURABLE_RFQ_LIFECYCLE_STORE_VERSION, HASH, capturePacket, durableRfqLifecycleBindingHash,
  isNonEmptyCanonical, lifecycleBindingMaterial, otherRole, ownMember,
  ownMessage, rfqLifecyclePacketId, roleClaim, snapshot, validContribution, type DataRecord,
} from "./rfqLifecyclePacket.js";
import type {
  DurableRfqAgreementAuthority, DurableRfqLifecycleRecord, RfqLifecyclePacket,
} from "./durableRfqLifecycle.js";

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

function archivedHistory(record: DurableRfqLifecycleRecord): boolean {
  const { session, transcript, outbox, draft, channelId, jobId, role } = record;
  if (record.wrongMessage || !Array.isArray(transcript) || !Array.isArray(outbox)) return false;
  const members = negotiationMembers(session);
  const own = roleClaim(record, role);
  const peer = roleClaim(record, otherRole(role));
  const read = (bytes: string) => {
    if (!isCanonicalBase64Url(bytes)) return null;
    const envelope = readNegotiationEnvelope(Buffer.from(bytes, "base64url"), channelId, members);
    if (envelope.decision !== "pass") return null;
    const { body, type } = envelope.unsigned;
    if (!isRecord(body) || !exactKeys(body, type === "reject" || type === "abort" ? ["reason"] : ["price"])) return null;
    return envelope;
  };
  if (draft && (draft.sender !== own || draft.channelId !== channelId || draft.sequence !== record.numberGiven ||
      !isRecord(draft.body) || Object.hasOwn(draft.body, "rfqBodyVersion"))) return false;
  const acknowledged = new Set<string>();
  for (const entry of outbox) {
    const packet = capturePacket(entry.packet);
    if (packet.channelId !== channelId || packet.jobId !== jobId || packet.sender !== own || packet.recipient !== peer) return false;
    if (packet.kind !== "turn") continue;
    const input = read(packet.message);
    if (!input || input.unsigned.sender !== own || input.unsigned.sequence > record.numberGiven) return false;
    if (entry.state === "acknowledged") acknowledged.add(packet.message);
  }
  let sequence = 0, count = 0, inbox = 0;
  for (const saved of transcript) {
    const envelope = read(saved.message);
    if (!envelope || envelope.messageHash !== saved.messageHash || envelope.unsigned.sequence !== saved.sequence ||
        saved.sequence <= sequence) return false;
    sequence = saved.sequence;
    if (envelope.unsigned.type !== "abort") count++;
    if (envelope.unsigned.sender === own) {
      if (!acknowledged.delete(saved.message)) return false;
    } else {
      const packet = { packetVersion: "1", jobId, channelId, sender: peer, recipient: own,
        kind: "turn", message: saved.message } as const;
      const id = rfqLifecyclePacketId(packet);
      if (record.inboxPacketIds[inbox++] !== id) return false;
    }
  }
  return !acknowledged.size && session.lastSequence === sequence && session.turnCount === count &&
    session.lastMessageHash === transcript.at(-1)?.messageHash;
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
  if (!Object.hasOwn(record, "processedMessages") && !Object.hasOwn(record, "rules") &&
      durableRfqLifecycleRecordViolation({ ...record, processedMessages: [] }) === null) return null;
  const archived = !Object.hasOwn(record, "processedMessages");
  if (record.rules !== undefined && (archived || !["ordinary", "two-sided", "hosted"].includes(record.rules))) {
    return "invalid RFQ rules";
  }
  const recordKeys = [
    ...(record.rules === undefined ? [] : ["rules"]),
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
    ...(record.wrongMessage === undefined ? [] : ["wrongMessage"]),
    ...(archived ? [] : ["processedMessages"]),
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
    let session = record.session;
    if (archived) {
      if (!archivedHistory(record) && !savedHistory(record)) return "unrecognized RFQ history";
      session = { ...session, status: "open", turnCount: 0, lastSequence: 0, expectedSender: session[session.initiator].primaryClaim };
      delete session.failedAccepts;
      delete session.lastMessageHash;
      delete session.terminalReason;
      delete session.agreed;
      delete session.standingProposal;
    }
    bindingHash = durableRfqLifecycleBindingHash(record.role, session, record.authority);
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
    (!archived && !Array.isArray(record.processedMessages)) ||
    record.createdAt !== record.session.startedAt ||
    record.updatedAt < record.session.awaitingSince ||
    !Array.isArray(record.inboxPacketIds) ||
    new Set(record.inboxPacketIds).size !== record.inboxPacketIds.length ||
    record.inboxPacketIds.some((id) => typeof id !== "string" || !HASH.test(id)) ||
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
      (record.failure.class !== "transport" &&
        record.failure.class !== "timeout" &&
        record.failure.class !== "aborted" &&
        record.failure.class !== "proposal") ||
      !isNonEmptyCanonical(record.failure.reason) ||
      !Number.isSafeInteger(record.failure.recordedAt) ||
      record.failure.recordedAt < record.createdAt ||
      (record.failure.packetId !== undefined && !HASH.test(record.failure.packetId)))
  ) {
    return "terminal lifecycle failure is malformed";
  }
  if (
    record.failure?.class === "aborted" &&
    (record.role !== "buyer" ||
      record.session.status !== "accepted" ||
      record.agreement === undefined ||
      record.agreement.contributions.length !== 1 ||
      record.agreement.finalized !== undefined ||
      !(ABORT_REASONS as readonly string[]).includes(record.failure.reason) ||
      record.failure.recordedAt < record.session.awaitingSince ||
      record.failure.recordedAt > record.updatedAt ||
      (record.failure.packetId === undefined
        ? record.failure.reason !== "channel-failure"
        : !record.inboxPacketIds.includes(record.failure.packetId)))
  ) {
    return "aborted lifecycle failure is inconsistent";
  }
  if (!validProposalState(record)) return "buyer proposal state is inconsistent";
  if (archived) return null;
  if (record.draft !== undefined) {
    let draft: UnsignedNegotiationMessage;
    try {
      draft = buildMessage(record.draft, record.rules !== "hosted").message;
    } catch {
      return "draft is malformed";
    }
    if (
      canonicalize(draft) !== canonicalize(record.draft) ||
      draft.channelId !== record.channelId ||
      draft.sender !== ownMember(record).claim ||
      draft.sequence !== record.numberGiven ||
      (draft.type === "abort" ? record.agreement !== undefined : turnRefusal(record.session, draft, record.agreement !== undefined, "local", (record.rules ?? "ordinary") === "ordinary") !== null)
    ) {
      return "draft does not fit the RFQ checkpoint";
    }
  }
  const packetIds = new Set<string>();
  let lastOwn = 0;
  let pendingAnswer: number | undefined;
  let stop = false;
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
    if (packet.kind === "turn") {
      const own = ownMessage(record, index);
      if (!own || own.message.sequence <= lastOwn || own.message.sequence > record.numberGiven) {
        return "outbox routing or state is inconsistent";
      }
      lastOwn = own.message.sequence;
      if (entry.state === "pending" || entry.state === "indeterminate") {
        if (stop || (pendingAnswer !== undefined && own.message.type !== "abort")) return "inconsistent pending turns";
        if (own.message.type === "abort") stop = true;
        else pendingAnswer = lastOwn;
      }
    }
    if (
      packetIds.has(packet.packetId) ||
      packet.jobId !== record.jobId ||
      packet.channelId !== record.channelId ||
      packet.sender !== roleClaim(record, record.role) ||
      packet.recipient !== roleClaim(record, otherRole(record.role)) ||
      !["pending", "indeterminate", "acknowledged", "rejected"].includes(entry.state) ||
      !Number.isSafeInteger(entry.attempts) ||
      entry.attempts < 0 ||
      !Number.isSafeInteger(entry.queuedAt) ||
      !Number.isSafeInteger(entry.updatedAt) ||
      entry.queuedAt < record.createdAt ||
      entry.updatedAt < entry.queuedAt ||
      entry.updatedAt > record.updatedAt ||
      (entry.reason !== undefined && !isNonEmptyCanonical(entry.reason))
    ) {
      return "outbox routing or state is inconsistent";
    }
    packetIds.add(packet.packetId);
  }
  if (record.draft && (record.draft.sequence <= lastOwn || stop ||
      (pendingAnswer !== undefined && record.draft.type !== "abort"))) {
    return "draft conflicts with outbox";
  }
  // A refused message ends nothing; a refused packet of the Agreement does.
  // In legacy records, a refused turn also ends an ordinary negotiation, named in its saved failure.
  const endedByTurn = (record.rules ?? "ordinary") === "ordinary" && record.failure?.class === "transport" && record.outbox.some(
    ({ packet }) => packet.kind === "turn" && packet.packetId === record.failure?.packetId,
  );
  const rejectedOutbox = record.outbox.filter(
    (entry) => entry.state === "rejected" && (endedByTurn || entry.packet.kind !== "turn"),
  );
  if (
    (record.failure?.class === "transport" &&
      (((record.rules ?? "ordinary") !== "ordinary" && record.agreement?.finalized !== undefined) ||
        record.failure.packetId === undefined ||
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
      const derive = record.role === "seller"
        ? deriveProposedRfqAgreement
        : deriveRfqAgreement;
      const expectedRfqPlan = createFixedPriceAgreementSigningPlan(
        derive({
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
  try {
    const history = replays(record, pendingAnswer);
    if (!history) return savedHistory(record) ? null : "RFQ history does not match the checkpoint";
    if (record.wrongMessage) {
      const stops = record.outbox.flatMap((_, i) => {
        const message = ownMessage(record, i)?.message;
        return message?.type === "abort" ? [message] : [];
      });
      if (record.draft?.type === "abort") stops.push(record.draft);
      if (stops.length > 1 || (!history.invalid && stops.some((stop) => prescribedStop(record, stop)))) {
        return "unexpected stop after counted turn";
      }
    }
    return null;
  } catch {
    return "RFQ history is malformed";
  }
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
  let prior = priorValue as DurableRfqLifecycleRecord<TSignature>;
  const next = nextValue as DurableRfqLifecycleRecord<TSignature>;
  if (
    next.rules !== prior.rules ||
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
  if (!prior.processedMessages && !next.processedMessages) {
    // Check both legacy snapshots with an empty ignored history, without changing either write.
    const before = { ...prior, processedMessages: [] };
    const after = { ...next, processedMessages: [] };
    if (!durableRfqLifecycleRecordViolation(before) && !durableRfqLifecycleRecordViolation(after)) {
      return durableRfqLifecycleTransitionViolation(before, after);
    }
  }
  if (!prior.processedMessages && next.processedMessages) {
    prior = { ...prior, processedMessages: [] };
    if (durableRfqLifecycleRecordViolation(prior)) return "unrecognized Phase 1 history";
  }
  if (!prior.processedMessages || !next.processedMessages) {
    const { updatedAt, revision, failure } = next;
    const timeout = ended(prior.session, "timed-out", "No answer in time.");
    const session = prior.agreement ? prior.session : timeout;
    const expected = { ...prior, revision, updatedAt, session,
      failure: { failureVersion: "1", class: "timeout", reason: timeout.terminalReason!, recordedAt: updatedAt } };
    if (prior.draft?.type !== "abort") delete expected.draft;
    return !prior.failure && !prior.agreement?.finalized && failure?.class === "timeout" &&
      ["open", "accepted"].includes(prior.session.status) && canonicalize(expected) === canonicalize(next)
      ? null : "archived RFQ permits expiry only";
  }
  if (prior.proposalPending && !next.proposalPending && next.session.status === "accepted" &&
      !next.agreement && !next.failure) return "buyer proposal outcome is missing";
  if (legacyOpen(prior) && next.transcript.length > prior.transcript.length &&
      (next.transcript.length !== prior.transcript.length + 1 || !["aborted", "rejected"].includes(next.session.status))) {
    return "a saved implicit reply permits only an ending";
  }
  const beforeIgnored = prior.processedMessages;
  const afterIgnored = next.processedMessages;
  if (
    !arrayPrefix(beforeIgnored, afterIgnored) ||
    (afterIgnored.length > beforeIgnored.length && (
      afterIgnored.length !== beforeIgnored.length + 1 ||
      next.inboxPacketIds.length !== prior.inboxPacketIds.length + 1 ||
      prior.session.status !== "accepted" || prior.failure || next.failure?.class === "aborted" || prior.agreement?.finalized ||
      canonicalize(next.session) !== canonicalize(prior.session)
    )) ||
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
  if (prior.wrongMessage && canonicalize(prior.wrongMessage) !== canonicalize(next.wrongMessage ?? null)) {
    return "counted turn was replaced";
  }
  const counted = !prior.wrongMessage && next.wrongMessage;
  const appended = next.transcript.length - prior.transcript.length;
  if (counted && (appended > 1 || next.inboxPacketIds.length !== prior.inboxPacketIds.length + 1 ||
      next.session.awaitingSince !== (appended ? next.updatedAt : prior.session.awaitingSince))) {
    return "counted turn requires one inbound packet";
  }
  if (appended === 2 || (counted && appended === 1)) {
    const own = next.transcript[prior.transcript.length]!;
    const reply = readNegotiationEnvelope(
      Buffer.from((counted || next.transcript.at(-1)!).message, "base64url"), next.channelId, negotiationMembers(next.session),
    );
    if (reply.decision !== "pass" || reply.unsigned.refs?.repliesTo !== own.sequence ||
        !prior.outbox.some(({ packet }) => packet.kind === "turn" && packet.message === own.message) ||
        next.inboxPacketIds.length !== prior.inboxPacketIds.length + 1) {
      return "joint confirmation requires a reply to the pending turn";
    }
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
  const addedIntent = next.outbox.length === prior.outbox.length + 1;
  if ((prior.rules ?? "ordinary") !== "ordinary" && prior.draft?.type === "abort" && (!addedIntent || next.outbox.at(-1)?.packet.kind !== "turn") &&
      canonicalize(prior.draft) !== canonicalize(next.draft ?? null)) return "reserved stop was replaced";
  if (prior.wrongMessage && next.numberGiven > prior.numberGiven &&
      (!next.draft || !prescribedStop(prior, next.draft))) return "unexpected reservation after counted turn";
  if (addedIntent) {
    const added = next.outbox.at(-1)!;
    if (added.state !== "pending" || added.attempts !== 0) {
      return "a new outbox entry did not begin as an unattempted intent";
    }
    if (
      added.packet.kind === "turn" &&
      (prior.draft === undefined ||
        (!["open", "accepted"].includes(prior.session.status) && !prescribedStop(prior, prior.draft)) ||
        next.draft !== undefined ||
        ownMessage(next, prior.outbox.length)!.messageHash !==
          buildMessage(prior.draft, prior.rules !== "hosted").messageHash)
    ) {
      return "a message was signed before it was saved";
    }
  }
  if (
    next.numberGiven < prior.numberGiven ||
    (next.numberGiven > prior.numberGiven && (!next.draft || next.numberGiven <= prior.session.lastSequence)) ||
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
    (prior.wrongMessage && next.session.awaitingSince !== prior.session.awaitingSince) ||
    (prior.session.status !== "open" &&
      !(prior.wrongMessage && appended === 1 && prior.session.lastSequence === prior.wrongMessage.sequence) &&
      !(
        prior.session.status === "accepted" &&
        next.agreement === undefined &&
        (next.session.status === "aborted" || next.session.status === "timed-out")
      ) &&
      canonicalize(next.session) !== canonicalize(prior.session))
  ) {
    return "RFQ session checkpoint was rolled back or reopened";
  }
  if (
    prior.failure !== undefined &&
    canonicalize(next.failure ?? null) !== canonicalize(prior.failure)
  ) {
    return "terminal lifecycle failure was removed or replaced";
  }
  if (!prior.failure && next.failure?.class === "aborted") {
    const addedInbox = next.failure.packetId === undefined ? 0 : 1;
    if (
      prior.agreement === undefined ||
      canonicalize(next.agreement ?? null) !== canonicalize(prior.agreement) ||
      next.transcript.length !== prior.transcript.length ||
      next.processedMessages.length !== prior.processedMessages.length ||
      next.outbox.length !== prior.outbox.length ||
      next.inboxPacketIds.length !== prior.inboxPacketIds.length + addedInbox ||
      canonicalize(next.outbox) !== canonicalize(prior.outbox)
    ) {
      return "aborted failure must atomically record only the failure and optional inbox id";
    }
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
