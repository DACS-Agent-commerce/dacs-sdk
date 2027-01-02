import { checkedDeadline, packetWindow, type PacketTiming } from "../internal/packetTime.js";
export { checkedDeadline };
import type { DurableRfqLifecycleRecord, RfqLifecycleTurnPacket } from "./durableRfqLifecycle.js";
import { readMessage, type UnsignedNegotiationMessage } from "./negotiationMessage.js";
import type { RfqProposal } from "./rfq.js";
import { ownMember, ownMessage, type OwnMessage } from "./rfqLifecyclePacket.js";
import { prescribedStop, replays } from "./rfqLifecycleReplay.js";
import { applyRfqTurn, negotiationMembers, processedSequence, replyTarget, turnRefusal } from "./rfqSession.js";

/** At its limit the buyer's side reads once more. The seller's answer is on time if it is found within this time. */
const LAST_READ_MS = 30_000;

/** Our signed messages without a confirmed receipt: at most one `answer`, and a `stop` that may be sent over it. */
export function unconfirmed(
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

export function confirmationWindow(
  record: Readonly<DurableRfqLifecycleRecord>, own: OwnMessage,
  firstSubmitted?: (packetId: string) => number | null, now = Number.MAX_SAFE_INTEGER,
) {
  const { packet, queuedAt } = record.outbox[own.index]!;
  const submitted = firstSubmitted ? firstSubmitted(packet.packetId) : null;
  const { start, end } = packetWindow({
    firstSubmitted: submitted, queuedAt, awaitingSince: record.session.awaitingSince,
    timeoutMs: record.session.timeoutMs, lastTalkTime: Number.MAX_SAFE_INTEGER,
  });
  if (start < queuedAt || start > now) {
    throw new RangeError("Invalid RFQ submission time");
  }
  return { start, end, eligible: !firstSubmitted || submitted !== null };
}


/** The invalid turn preserves the previous wait, including a joint confirmation. */
export function preStopDeadline(
  record: Readonly<DurableRfqLifecycleRecord>,
  firstSubmitted?: (packetId: string) => number | null, now?: number,
): number {
  const { session, role } = record;
  const { answer } = unconfirmed(record);
  if (answer) return confirmationWindow(record, answer, firstSubmitted, now).end;
  const scan = role === "buyer" && session.expectedSender === session.seller.primaryClaim;
  return checkedDeadline(session.awaitingSince, session.timeoutMs + (scan ? LAST_READ_MS : 0));
}

export function needsInvalidStop(record: Readonly<DurableRfqLifecycleRecord>): boolean {
  if (!record.wrongMessage || record.session.lastSequence !== record.wrongMessage.sequence) return false;
  const history = replays(record);
  if (!history || !history.invalid) return false;
  if (record.draft) return prescribedStop(record, record.draft);
  for (const [i, entry] of record.outbox.entries()) {
    const message = ownMessage(record, i)?.message;
    if (message?.type === "abort") return entry.state !== "rejected" && prescribedStop(record, message);
  }
  return true;
}

/** An ordinary negotiation without a price-talk host counts from the last saved turn only. */
export function ordinaryDeadline({ session }: Readonly<Pick<DurableRfqLifecycleRecord, "session">>): number {
  return session.awaitingSince + session.timeoutMs;
}

export function deadlineOf(
  record:Readonly<DurableRfqLifecycleRecord> | PacketTiming,
  firstSubmitted?: (packetId: string) => number | null, now?: number,
): number {
  if (!("session" in record)) return packetWindow(record).end;
  if (!record.rules || record.rules === "ordinary") return ordinaryDeadline(record);
  const { session, agreement, agreementProposal } = record;
  const { answer, stop } = unconfirmed(record);
  if (record.rules === "two-sided") {
    const sent = stop ?? answer;
    const since = Math.max(session.awaitingSince, sent ? record.outbox[sent.index]!.queuedAt : 0);
    const waiting = agreement || (session.status === "open" && (sent || session.expectedSender === session.seller.primaryClaim));
    return since + session.timeoutMs + (record.role === "buyer" && waiting ? LAST_READ_MS : 0);
  }
  const pending = answer ?? stop;
  if (pending) return confirmationWindow(record, pending, firstSubmitted, now).end;
  if (record.role === "seller" && agreementProposal !== undefined) {
    return checkedDeadline(agreementProposal.arrivedAt, session.timeoutMs);
  }
  if (record.role === "buyer" && agreement !== undefined) {
    const proposal = record.outbox.find((entry) => entry.packet.kind === "agreement-proposal");
    if (proposal) return checkedDeadline(proposal.queuedAt, session.timeoutMs + LAST_READ_MS);
  }
  const sellerIsNext = agreement !== undefined || (session.status === "open" &&
    session.expectedSender === session.seller.primaryClaim);
  return checkedDeadline(session.awaitingSince, session.timeoutMs + (record.role === "buyer" && sellerIsNext ? LAST_READ_MS : 0));
}

/** What changes when the other side has our message: now it counts and uses its turn. */
export function confirmation<TSignature>(
  record: Readonly<DurableRfqLifecycleRecord<TSignature>>,
  { index, message, messageHash }: OwnMessage,
  now: number,
): Pick<DurableRfqLifecycleRecord<TSignature>, "session" | "transcript" | "outbox"> {
  const { packet, attempts, queuedAt } = record.outbox[index]!;
  const { message: bytes } = packet as RfqLifecycleTurnPacket<TSignature>;
  return {
    session: prescribedStop(record, message)
      ? { ...record.session, lastSequence: message.sequence, lastMessageHash: messageHash }
      : applyRfqTurn(record.session, message, messageHash, now, (record.rules ?? "ordinary") === "ordinary"),
    transcript: [...record.transcript, { sequence: message.sequence, messageHash, message: bytes }],
    outbox: record.outbox.map((entry, at) =>
      at === index
        ? { packet, state: "acknowledged" as const, attempts, queuedAt, updatedAt: Math.max(entry.updatedAt, now) }
        : entry),
  };
}

/**
 * An accept names the standing proposal by number. An omitted reason defaults
 * to "unspecified". A stop leaves 99 numbers free for crossing messages.
 * Price checks follow the state and turn checks in turnRefusal.
 */
export function ownTurn(
  record: Readonly<DurableRfqLifecycleRecord>,
  type: UnsignedNegotiationMessage["type"],
  value: Readonly<RfqProposal> | string | null,
  sentAt: number,
  floor: number,
): UnsignedNegotiationMessage {
  const { channelId, standingProposal } = record.session;
  const highest = processedSequence(record.session, record.processedMessages ?? []);
  let refs: { repliesTo: number } | undefined;
  if (type === "abort") {
    const saved = record.transcript.at(-1);
    const read = record.rules === "hosted" && saved && !unconfirmed(record).answer && !record.wrongMessage
      ? readMessage(Buffer.from(saved.message, "base64url"), channelId, negotiationMembers(record.session), false)
      : undefined;
    if (read?.decision === "pass" && read.message.sender !== ownMember(record).claim &&
        read.message.type !== "abort" && read.message.type !== "reject") refs = { repliesTo: read.message.sequence };
  } else if (type !== "offer") {
    refs = { repliesTo: replyTarget(record.session) };
  }
  const contents = type === "accept" ? { acceptedSequence: standingProposal?.sequence }
    : type === "reject" || type === "abort" ? { reason: value }
    : { price: typeof value === "object" ? value?.price : undefined };
  return {
    canonicalChannelMessageVersion: "1",
    channelId,
    sequence: Math.max(highest, record.numberGiven, floor) + (type === "abort" ? 100 : 1),
    sender: ownMember(record).claim,
    sentAt,
    type,
    body: { rfqBodyVersion: "1", ...contents },
    ...(refs === undefined ? {} : { refs }),
  } as UnsignedNegotiationMessage;
}

/** `patch.draft` replaces the draft and null removes it. A draft that no longer fits the talk goes away by itself. */
export function nextRecord<TSignature>(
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
  delete next.draft;
  const ordinary = (record.rules ?? "ordinary") === "ordinary";
  if (draft && ((!ordinary && draft.type === "abort") ||
      turnRefusal(next.session, draft, next.agreement !== undefined, "local", ordinary) === null)) {
    next.draft = structuredClone(draft);
  }
  return next;
}
