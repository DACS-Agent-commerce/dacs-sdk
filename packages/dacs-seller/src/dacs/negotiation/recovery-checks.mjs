import { isCanonicalJobId } from '@kynesyslabs/dacs';
import { isHex64 } from '../seller-saved-request.mjs';
import { inTime } from './clock.mjs';
import { highestProcessedOf, parseTurnPacket } from './order.mjs';
import { proposalArrivalOf } from './purchase-checks.mjs';
import { hasSignedOpening, needsDecision } from './talk-schema.mjs';

const UNPAID_ENDS = new Set(['denied', 'rejected', 'stopped', 'aborted', 'timeout', 'late', 'max-turns', 'channel-failure']);
const refuse = (code, reason) => (reason ? { ok: false, code, reason } : { ok: false, code });
const success = value => ({ ok: true, value });
const validTime = value => Number.isSafeInteger(value) && value >= 0;
const validSeq = value => Number.isSafeInteger(value) && value > 0;

/**
 * True only when the entry secret can safely be pruned after both signed openings and the sealed reply are saved.
 */
export function canPruneEntrySecret(row) {
  return Boolean(row?.secrets?.entrySecret && row.entry?.buyerBox && hasSignedOpening(row.openings?.buyer)
    && hasSignedOpening(row.openings?.seller) && row.secrets?.talkKey && row.entry?.sealedReply);
}

/**
 * Validate saved talk (v1) and lifecycle (v2) formats and cross-record invariants.
 * Refuses earlier formats and inconsistent histories without mutating or signing.
 */
export function validateSavedPair(row, record) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return refuse('store');
  if (row.storeVersion !== 1) return refuse('unsupported', 'talk_version');
  if (row.role !== 'seller' || !isCanonicalJobId(row.jobId)) return refuse('store');
  const { jobId, binding } = row;
  if (!validTime(row.revision) || !validTime(row.B) || !validTime(row.lastClock)) return refuse('store');
  if (!binding || binding.jobId !== jobId || typeof binding.buyer !== 'string' || !binding.buyer
      || typeof binding.seller !== 'string' || !binding.seller) return refuse('store');
  if (row.paused !== false || typeof row.stopped !== 'boolean') return refuse('store');
  if (row.terminalCause !== undefined && !UNPAID_ENDS.has(row.terminalCause)) return refuse('store');
  if (row.closedAt !== undefined) {
    if (!validTime(row.closedAt) || row.closedAt > row.B) return refuse('store');
    if (row.terminalCause !== undefined
        && (row.purchase !== undefined || (row.terminalCause !== 'late' && row.terminalCause !== 'stopped'))) {
      return refuse('store');
    }
    if (record?.agreement?.finalized === undefined) return refuse('store', 'closed_without_final');
  }
  if (row.purchase !== undefined) {
    if (row.closedAt === undefined || row.purchase?.jobId !== jobId
        || row.purchase.operationId !== jobId || !isHex64(row.purchase.agreementHash)) return refuse('store');
  }
  if (row.entry?.unsigned && !row.entry?.sealedReply && !row.secrets?.entrySecret) return refuse('store', 'missing_entry_secret');
  if (row.openings?.seller && !row.secrets?.talkKey) return refuse('store', 'missing_talk_key');
  for (const field of ['highestProcessed', 'highestAuthentic', 'highestReserved']) {
    if (row[field] !== undefined && !validTime(row[field])) return refuse('store');
  }
  if (row.submissions !== undefined) {
    if (!row.submissions || typeof row.submissions !== 'object' || Array.isArray(row.submissions)) return refuse('store');
    for (const value of Object.values(row.submissions)) {
      if (value !== null && !validTime(value)) return refuse('store');
    }
  }
  if (row.preStopDeadline !== undefined && !validTime(row.preStopDeadline)) return refuse('store');
  const seen = new Map();
  if (row.processedMessages !== undefined) {
    if (!Array.isArray(row.processedMessages)) return refuse('store');
    for (const entry of row.processedMessages) {
      if (!entry || !validSeq(entry.sequence) || !isHex64(entry.messageHash)) return refuse('store');
      const prev = seen.get(entry.sequence);
      if (prev && prev !== entry.messageHash) return refuse('store', 'processed_conflict');
      seen.set(entry.sequence, entry.messageHash);
    }
  }
  if (record === null || record === undefined) return success(true);
  if (typeof record !== 'object' || Array.isArray(record)) return refuse('store');
  if (record.storeVersion !== 2) return refuse('unsupported', 'lifecycle_version');
  if (record.role !== 'seller' || record.jobId !== jobId || !validTime(record.revision)) return refuse('store');
  if (record.session?.buyer?.primaryClaim !== binding.buyer
      || record.session?.seller?.primaryClaim !== binding.seller) return refuse('store');
  if (record.session?.timeoutMs !== undefined && !validTime(record.session.timeoutMs)) return refuse('store');
  if (row.channelId && record.channelId && row.channelId !== record.channelId) return refuse('store');
  for (const entry of record.transcript ?? []) {
    if (!entry || !validSeq(entry.sequence) || !isHex64(entry.messageHash)) return refuse('store');
    const prev = seen.get(entry.sequence);
    if (prev && prev !== entry.messageHash) return refuse('store', 'transcript_conflict');
    seen.set(entry.sequence, entry.messageHash);
  }
  return success(true);
}

/**
 * Repair missing processed markers from the lifecycle transcript without lowering any mark.
 * Reports a conflict instead of overwriting if a sequence carries two different hashes.
 */
export function repairMarkers(row, record) {
  const existing = [...(row.processedMessages ?? [])];
  const bySeq = new Map(existing.map(entry => [entry.sequence, entry]));
  let highestProcessed = highestProcessedOf(row);
  let highestAuthentic = validTime(row.highestAuthentic) ? row.highestAuthentic : 0;
  let highestReserved = Math.max(validTime(row.highestReserved) ? row.highestReserved : 0,
    validTime(record?.numberGiven) ? record.numberGiven : 0);
  let changed = false;
  for (const item of row.reservedNumbers ?? []) {
    if (validSeq(item) && item > highestReserved) { highestReserved = item; changed = true; }
  }
  for (const key of Object.keys(row.signatureSlots ?? {})) {
    if (key.startsWith('turn:')) {
      const seq = Number(key.slice(5));
      if (validSeq(seq) && seq > highestReserved) { highestReserved = seq; changed = true; }
    }
  }
  for (const entry of record?.transcript ?? []) {
    const known = bySeq.get(entry.sequence);
    if (known) {
      if (known.messageHash !== entry.messageHash) {
        return { conflict: { sequence: entry.sequence, savedHash: known.messageHash, transcriptHash: entry.messageHash } };
      }
      continue;
    }
    const { sender, type } = parseTurnPacket({ kind: 'turn', message: entry.message })?.unsigned ?? {};
    const added = { sequence: entry.sequence, messageHash: entry.messageHash, disposition: 'applied', ...(sender && sender === row.binding?.buyer && type !== 'abort' && { eligibleReceipt: true }) };
    existing.push(added);
    bySeq.set(entry.sequence, added);
    highestProcessed = Math.max(highestProcessed, entry.sequence);
    highestAuthentic = Math.max(highestAuthentic, entry.sequence);
    changed = true;
  }
  if (highestProcessed !== (row.highestProcessed ?? 0) || highestAuthentic !== (row.highestAuthentic ?? 0)
      || highestReserved !== (row.highestReserved ?? 0)) changed = true;
  if (highestProcessed > highestAuthentic) { highestAuthentic = highestProcessed; changed = true; }
  return { changed, patch: changed ? { processedMessages: existing, highestProcessed, highestAuthentic, highestReserved } : {} };
}

/**
 * Sort staged packets in increasing sequence number order, preserving original index on ties.
 */
export function orderStaged(staged) {
  return (staged ?? []).map((item, index) => ({ item, index, seq: parseTurnPacket(item)?.unsigned.sequence ?? Infinity }))
    .sort((a, b) => a.seq - b.seq || a.index - b.index)
    .map(entry => entry.item);
}

// Return one talk update so the end and its proofs are durable together.
export async function detectPreClosureBlocker(row, record, durableStop, { verifyEndEvidence, verifyTurn }) {
  const rank = { 'channel-failure': 3, aborted: 2, stopped: 1, timeout: 0 };
  let terminalCause;
  const pick = cause => {
    const next = Object.hasOwn(rank, cause) ? cause : 'channel-failure';
    if (!terminalCause || rank[next] > rank[terminalCause]) terminalCause = next;
  };
  const contradictions = [];
  const evidence = [];
  if (row.contradictions?.length || row.contradiction || record?.failure) pick('channel-failure');
  if (row.heldAbort) pick('aborted');
  if (durableStop || row.stopped) pick('stopped');
  for (const item of row.evidence ?? []) {
    if (item?.kind === 'late-contradiction') pick('timeout');
    else {
      const res = await verifyEndEvidence(row, record, item);
      if (res?.blocker !== true) continue;
      pick(res.cause);
      if (res.contradiction) contradictions.push(res.contradiction);
    }
  }
  const arrival = proposalArrivalOf(row, record);
  const timeout = record?.session?.timeoutMs;
  const until = validTime(arrival) && validTime(timeout) && validTime(arrival + timeout)
    ? Math.min(row.B, arrival + timeout) : -1;
  const seen = new Map((row.processedMessages ?? []).map(entry => [entry.sequence, entry.messageHash]));
  const highest = highestProcessedOf(row);
  const own = (record?.outbox ?? []).map(({ packet }) => ({ packet, turn: parseTurnPacket(packet) }));
  for (const packet of orderStaged(row.staged)) {
    const parsed = parseTurnPacket(packet);
    const verified = await verifyTurn(row, record, packet, parsed);
    if (verified?.authenticated !== true || verified.reflected === true) continue;
    if (!parsed) {
      if (verified.peerAbort === true) pick('aborted');
      continue;
    }
    const { unsigned: { sequence }, messageHash } = parsed;
    const collision = own.find(({ turn }) => turn?.unsigned.sequence === sequence && turn.messageHash !== messageHash);
    const known = seen.get(sequence);
    const peer = { sequence, messageHash, packet };
    let conflict;
    if (collision) {
      conflict = { code: 'number_conflict', proofs: [
        { kind: 'own', sequence, messageHash: collision.turn.messageHash, packet: collision.packet },
        { kind: 'peer', ...peer },
      ] };
    } else if (known && known !== messageHash) {
      conflict = { code: 'number_conflict', proofs: [{ sequence, messageHash: known }, peer] };
    } else if (!known && sequence < highest) {
      conflict = { code: 'order_conflict', proofs: [{ sequence: highest }, peer] };
    }
    if (conflict) {
      if (inTime(row.first?.[messageHash], until)) {
        pick('channel-failure');
        contradictions.push(conflict);
      } else {
        pick('timeout');
        evidence.push({ kind: 'late-contradiction', ...conflict });
      }
    } else if (verified.peerAbort === true) pick('aborted');
  }
  return terminalCause ? {
    terminalCause, stopped: true,
    ...(contradictions.length ? { contradictions: [...(row.contradictions ?? []), ...contradictions] } : {}),
    ...(evidence.length ? { evidence: [...(row.evidence ?? []), ...evidence] } : {}),
  } : null;
}

/**
 * Classify a repeated propose against talk state. Ended talks never trigger any send.
 */
export function classifyRepeatedProposal(row, record, packetId) {
  if (row?.terminalCause !== undefined) return { action: 'evidence-only', send: false };
  if (row?.closedAt == null) return { action: 'not-closed', send: false };
  return typeof packetId === 'string' && packetId.length > 0
    && record?.agreementProposal?.packet?.packetId === packetId
    ? { action: 'repeat-proposal', send: true }
    : { action: 'evidence-only', send: false };
}

/**
 * Classify the last durable point in the recovery table.
 */
export function classifyDurablePoint(row, record) {
  if (row.purchase !== undefined) return 'purchase-recovery';
  if (row.terminalCause !== undefined) return 'ended';
  if (row.closedAt != null) return 'closed-awaiting-pointer';
  if (record?.agreement?.finalized !== undefined) return 'unmarked-final';
  if ((row.contradictions ?? []).length > 0 || row.contradiction || row.heldAbort) return 'contradiction-or-crossing-stop';
  if (record?.agreementProposal || row.signatureSlots?.agreement) return 'proposal-or-agreement-slot';
  if (record?.wrongMessage) return 'wrong-turn-or-excess';
  if ((record?.outbox ?? []).some(e => e.packet?.kind === 'turn' && ['pending', 'indeterminate'].includes(e.state))) {
    return 'packet-or-send-uncertain';
  }
  if (record?.draft) return 'draft-or-signature';
  if (row.staged !== undefined && (!Array.isArray(row.staged) || row.staged.some(needsDecision))) return 'staged-input';
  if ((row.entry && !row.openings?.seller) || canPruneEntrySecret(row)) return 'entry-or-opening';
  return 'reservation-or-vet';
}

/**
 * Inspect pending/indeterminate own turns in increasing sequence order for saved timely proof.
 */
export function findTimelyProof(row, record) {
  const T = record?.session?.timeoutMs;
  const B = row?.B;
  const pending = (record?.outbox ?? []).filter(e => e.packet?.kind === 'turn' && ['pending', 'indeterminate'].includes(e.state))
    .map(entry => {
      const parsed = parseTurnPacket(entry.packet);
      const sequence = parsed?.unsigned.sequence ?? Infinity;
      const stop = parsed?.unsigned.type === 'abort';
      const rawSubmitted = row.submissions?.[entry.packet.packetId];
      const hasSubmission = rawSubmitted !== undefined && rawSubmitted !== null;
      const submittedOk = hasSubmission && validTime(rawSubmitted);
      const submitted = hasSubmission ? (submittedOk ? rawSubmitted : NaN) : null;
      const start = hasSubmission
        ? (submittedOk ? rawSubmitted : NaN)
        : Math.max(record?.session?.awaitingSince ?? 0, entry.queuedAt ?? 0);
      let end = validTime(T) && validTime(start) ? start + T : Infinity;
      const invalidMsgStop = stop && parsed?.unsigned.body?.reason === 'invalid-message';
      const hasPreStop = validTime(row.preStopDeadline);
      if (invalidMsgStop && hasPreStop) end = Math.min(end, row.preStopDeadline);
      const cutoff = validTime(B) ? Math.min(end, B) : end;
      const proof = submittedOk ? (row.proofs?.[entry.packet.packetId] ?? null) : null;
      const windowValid = submittedOk && validTime(T) && (!invalidMsgStop || hasPreStop);
      let timelyProof = false;
      let joint = false;
      if (proof && windowValid) {
        if (proof.disposition === 'acknowledged') {
          timelyProof = validTime(proof.verifiedAt) && proof.verifiedAt >= submitted && proof.verifiedAt <= cutoff;
        } else if (proof.kind === 'turn') {
          const reply = parseTurnPacket(proof);
          const first = reply ? row.first?.[reply.messageHash] : null;
          timelyProof = Boolean(reply && parsed
            && reply.unsigned.channelId === parsed.unsigned.channelId
            && reply.unsigned.sender !== parsed.unsigned.sender
            && reply.unsigned.sequence > sequence && reply.unsigned.refs?.repliesTo === sequence
            && first?.verdict === 'pass' && validTime(first.verifiedAt)
            && first.verifiedAt >= submitted && first.verifiedAt <= cutoff);
          if (timelyProof) {
            joint = !orderStaged(row.staged).some(p => {
              const seq = parseTurnPacket(p)?.unsigned.sequence;
              return seq === undefined || seq < reply.unsigned.sequence;
            });
          }
        }
      }
      return { entry, packetId: entry.packet.packetId, sequence, stop, submitted, end, B, cutoff, proof, timelyProof, joint };
    })
    .sort((a, b) => a.sequence - b.sequence);
  if (pending[0]?.joint && pending[1] && pending[1].sequence < (parseTurnPacket(pending[0].proof)?.unsigned.sequence ?? Infinity)) {
    pending[0].joint = false;
  }
  return pending;
}
