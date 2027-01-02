import { isCanonicalBase64Url } from "../artifacts/signatures.js";
import { canonicalize } from "../canonical/index.js";
import { sameCanonicalClaimIdentity } from "../identity/claimReference.js";
import { isRecord } from "../internal/isRecord.js";
import type { DurableRfqLifecycleRecord } from "./durableRfqLifecycle.js";
import { nothingHappened } from "./negotiationRefusals.js";
import { readMessage } from "./negotiationMessage.js";
import type { NegotiationMessage, UnsignedNegotiationMessage } from "./negotiationMessage.js";
import type { RfqSessionState } from "./rfq.js";
import { exactKeys, HASH, otherRole, rfqLifecyclePacketId, roleClaim } from "./rfqLifecyclePacket.js";
import { applyRfqTurn, classifyTurn, ended, inspectTurn, negotiationMembers, startRfqReplay, turnRefusal } from "./rfqSession.js";

/** Replay only authenticated saved turns. Never supply an implicit reply to a new message. */
export function savedHistory(record: Readonly<DurableRfqLifecycleRecord>): boolean {
  const { session, transcript, channelId } = record;
  if (record.wrongMessage || record.processedMessages?.length ||
      session.failedAccepts !== undefined || !session.standingProposal) return false;
  let replay = startRfqReplay(session);
  let implicit = false;
  const members = negotiationMembers(session);
  for (const saved of transcript) {
    if (!isCanonicalBase64Url(saved.message)) return false;
    const read = readMessage(Buffer.from(saved.message, "base64url"), channelId, members,
      (record.rules ?? "ordinary") === "ordinary");
    if (read.decision !== "pass" || read.messageHash !== saved.messageHash || read.message.sequence !== saved.sequence) return false;
    let message = read.message;
    if ((message.type === "counter" || message.type === "accept") && message.refs === undefined) {
      implicit = true;
      message = { ...message, refs: { repliesTo: replay.lastSequence } };
    }
    if (turnRefusal(replay, message, false, "peer", false) !== null) return false;
    replay = applyRfqTurn(replay, message, saved.messageHash, session.awaitingSince, false);
  }
  if (session.status === "timed-out" && (replay.status === "open" || replay.status === "accepted")) {
    replay = ended(replay, "timed-out", "No answer in time.");
  }
  return implicit && canonicalize(replay) === canonicalize(session);
}

export function legacyOpen(record: Readonly<DurableRfqLifecycleRecord>): boolean {
  return record.session.status === "open" && record.session.turnCount >= 2 && savedHistory(record);
}

export function prescribedStop(record: DurableRfqLifecycleRecord, message: UnsignedNegotiationMessage | NegotiationMessage) {
  return record.wrongMessage !== undefined && message.type === "abort" &&
    message.body.reason === "invalid-message" && message.sequence >= record.wrongMessage.sequence + 100;
}

/** Ignored entries occupy inbox slots immediately after accept. Their bytes stay with the host. */
export function replays(record: DurableRfqLifecycleRecord, pendingAnswer?: number): false | { invalid: boolean } {
  const { session, channelId, jobId, role, inboxPacketIds, processedMessages } = record;
  const route = {
    packetVersion: "1" as const, channelId, jobId,
    sender: roleClaim(record, otherRole(role)), recipient: roleClaim(record, role),
  };
  const confirmed = new Set<string>();
  const refusedStops = new Set<string>();
  for (const { packet, state } of record.outbox) {
    if (packet.kind === "turn" && state === "acknowledged") confirmed.add(packet.message);
    if (packet.kind === "turn" && state === "rejected" && role === "seller" && !record.wrongMessage) {
      refusedStops.add(packet.message);
    }
  }
  let replay: RfqSessionState = startRfqReplay(session);
  let inbox = 0;
  let highest = 0;
  let accepted = false;
  const hashes = new Set<string>();
  const { wrongMessage } = record;
  const entries = [...record.transcript];
  if (wrongMessage !== undefined) {
    if (!isRecord(wrongMessage) || !exactKeys(wrongMessage, ["sequence", "messageHash", "message", "packetId"])) return false;
    const suffix = (entries.at(-1)?.sequence ?? 0) > wrongMessage.sequence;
    entries.splice(entries.length - Number(suffix), 0, wrongMessage);
  }
  let invalid = false;
  for (const saved of entries) {
    const counted = wrongMessage !== undefined && saved === wrongMessage;
    if (!isRecord(saved) || (!counted && !exactKeys(saved, ["sequence", "messageHash", "message"])) ||
        !isCanonicalBase64Url(saved.message) || saved.sequence <= highest || saved.sequence === pendingAnswer) return false;
    const bytes = Buffer.from(saved.message, "base64url");
    const input = inspectTurn(replay, bytes);
    const { read, envelope } = input;
    if (envelope.decision !== "pass" || envelope.messageHash !== saved.messageHash || hashes.has(saved.messageHash)) return false;
    const message = "unsigned" in envelope ? envelope.unsigned : envelope.message;
    const { messageHash } = envelope;
    if (message.sequence !== saved.sequence) return false;
    const own = sameCanonicalClaimIdentity(message.sender, route.recipient);
    if (own) {
      if (counted || read.decision !== "pass") return false;
      if (!confirmed.delete(saved.message) &&
          !(message.type === "abort" && refusedStops.delete(saved.message))) return false;
      if (invalid) {
        if (!prescribedStop(record, read.message)) return false;
        replay = { ...replay, lastSequence: saved.sequence, lastMessageHash: messageHash };
        continue;
      }
      if (turnRefusal(replay, read.message, false, "local", (record.rules ?? "ordinary") === "ordinary") !== null) return false;
    } else {
      const packet = { ...route, kind: "turn" as const, message: saved.message };
      const id = rfqLifecyclePacketId(packet);
      if (message.sender !== route.sender || inboxPacketIds[inbox++] !== id || (counted && wrongMessage.packetId !== id)) return false;
    }
    if (record.rules !== "hosted") {
      if (counted || read.decision !== "pass" || turnRefusal(replay, read.message, false, "peer", true)) return false;
      replay = applyRfqTurn(replay, read.message, messageHash, session.awaitingSince, true);
      hashes.add(messageHash);
      highest = saved.sequence;
      continue;
    }
    const result = classifyTurn(replay, input, session.awaitingSince, [], false, session.awaitingSince);
    if (result.decision !== "pass" || result.outcome === "ignored" || result.outcome === "conflict") return false;
    invalid = result.outcome === "wrong";
    if (counted !== (invalid || result.state.status === "max-turns")) return false;
    replay = result.state;
    hashes.add(messageHash);
    highest = saved.sequence;
    if (replay.status !== "accepted") continue;
    accepted = true;
    for (const pair of processedMessages) {
      if (!isRecord(pair) || !exactKeys(pair, ["sequence", "messageHash"]) ||
          !Number.isSafeInteger(pair.sequence) || pair.sequence <= highest || pair.sequence === pendingAnswer ||
          typeof pair.messageHash !== "string" || !HASH.test(pair.messageHash) || hashes.has(pair.messageHash)) {
        return false;
      }
      hashes.add(pair.messageHash);
      highest = pair.sequence;
      inbox++;
    }
  }
  if (session.status === "timed-out" && (replay.status === "open" || replay.status === "accepted")) {
    replay = ended(replay, "timed-out", "No answer in time.");
  }
  // An accepted talk with no saved signature can carry the scoped end sentence.
  if (accepted && !record.agreement && !record.agreementProposal && replay.terminalReason !== undefined &&
      session.terminalReason === nothingHappened(replay.terminalReason)) {
    replay = { ...replay, terminalReason: session.terminalReason };
  }
  if (record.agreement?.finalized !== undefined) {
    const response = { ...route, kind: "agreement-contribution" as const,
      sellerContribution: record.agreement.contributions[1]! };
    const id = role === "seller" ? record.agreementProposal?.packet.packetId : rfqLifecyclePacketId(response);
    if (!id || id !== inboxPacketIds[inbox++]) return false;
  } else if (record.failure?.class === "aborted" && record.failure.packetId !== undefined) {
    if (inboxPacketIds[inbox++] !== record.failure.packetId) return false;
  }
  return (record.draft === undefined || record.draft.sequence > highest || record.draft.type === "abort" && !["open", "accepted"].includes(session.status)) &&
    confirmed.size === 0 && inbox === inboxPacketIds.length && (accepted || processedMessages.length === 0) &&
    canonicalize(replay) === canonicalize(session) && { invalid };
}
