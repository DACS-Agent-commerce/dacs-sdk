import { admitRawJson, canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { negotiationChannelId } from '@kynesyslabs/dacs/negotiate';
import { isHex64 } from '../seller-saved-request.mjs';
import { safeTime as validTime } from './clock.mjs';

const SKEW_MS = 600_000;
const validSeq = value => Number.isSafeInteger(value) && value > 0;
const hashOf = value => sha256Hex(canonicalize(value));

export function turnMessageHash(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return null;
  const unsigned = { ...message };
  delete unsigned.signature;
  return hashOf(unsigned);
}

export function parseTurnPacket(packet) {
  if (!packet || typeof packet !== 'object' || packet.kind !== 'turn' || typeof packet.message !== 'string') return null;
  try {
    const raw = Buffer.from(packet.message, 'base64url').toString('utf8');
    if (Buffer.from(raw, 'utf8').toString('base64url') !== packet.message) return null;
    const message = admitRawJson(Buffer.from(raw, 'utf8'));
    if (!message || typeof message !== 'object' || Array.isArray(message)) return null;
    const { signature, ...unsigned } = message;
    if (!validSeq(unsigned.sequence) || typeof unsigned.channelId !== 'string' || typeof unsigned.sender !== 'string'
        || typeof unsigned.type !== 'string' || !signature || typeof signature !== 'object') return null;
    return { unsigned, signature, messageHash: hashOf(unsigned) };
  } catch { return null; }
}

export function highestProcessedOf(row) {
  const saved = validTime(row?.highestProcessed) ? row.highestProcessed : 0;
  return (row?.processedMessages ?? []).reduce((max, entry) => validSeq(entry?.sequence) ? Math.max(max, entry.sequence) : max, saved);
}

export function numberFloorOf(row, record) {
  let max = Math.max(0, validTime(row?.highestAuthentic) ? row.highestAuthentic : 0,
    validTime(row?.highestReserved) ? row.highestReserved : 0,
    validTime(record?.numberGiven) ? record.numberGiven : 0,
    highestProcessedOf(row));
  for (const entry of row?.reservedNumbers ?? []) if (validSeq(entry)) max = Math.max(max, entry);
  for (const entry of row?.signatureSlots ? Object.keys(row.signatureSlots) : []) {
    if (entry.startsWith('turn:')) {
      const seq = Number(entry.slice(5));
      if (validSeq(seq)) max = Math.max(max, seq);
    }
  }
  return max;
}

export function recordProcessed(row, sequence, messageHash, disposition = 'applied') {
  if (!validSeq(sequence) || !isHex64(messageHash)) throw new RangeError('Invalid processed message');
  const existing = row.processedMessages ?? [];
  const match = existing.find(entry => entry.sequence === sequence);
  if (match) {
    if (match.messageHash === messageHash) return row;
    throw new Error('number_conflict');
  }
  const processedMessages = [...existing, { sequence, messageHash, disposition }];
  return {
    ...row,
    processedMessages,
    highestProcessed: Math.max(highestProcessedOf(row), sequence),
    highestAuthentic: Math.max(validTime(row.highestAuthentic) ? row.highestAuthentic : 0, sequence),
  };
}

export function recordContradiction(row, code, proofA, proofB) {
  if (!['number_conflict', 'order_conflict'].includes(code)) throw new RangeError('Invalid contradiction code');
  const contradictions = [...(row.contradictions ?? []), { code, proofs: [proofA, proofB] }];
  const ended = row.closedAt != null || row.terminalCause !== undefined;
  if (ended) return { ...row, contradictions };
  return { ...row, contradictions, stopped: true, terminalCause: 'channel-failure' };
}

export function buildFourHooks({ jobId: boundJobId, getRow, getRecord, verifyFirstRead }) {
  if (typeof boundJobId !== 'string' || !boundJobId || typeof getRow !== 'function'
      || typeof getRecord !== 'function' || typeof verifyFirstRead !== 'function') {
    return null;
  }
  return Object.freeze({
    numberFloor(jobId) {
      if (jobId !== boundJobId) return 0;
      const row = getRow(boundJobId);
      const record = getRecord(boundJobId);
      return row?.jobId === boundJobId ? numberFloorOf(row, record) : 0;
    },
    mayConfirmReply(messageHash) {
      if (!isHex64(messageHash)) return false;
      const read = verifyFirstRead(messageHash);
      return read?.verdict === 'pass' && read.inTime === true;
    },
    firstArrival(packetId) {
      if (typeof packetId !== 'string' || !packetId) return null;
      const row = getRow(boundJobId);
      const record = getRecord(boundJobId);
      const proposal = record?.agreementProposal;
      const value = (proposal?.packet?.packetId === packetId ? proposal.arrivedAt : null)
        ?? row?.arrivals?.[packetId] ?? null;
      return validTime(value) ? value : null;
    },
    firstSubmitted(packetId) {
      if (typeof packetId !== 'string' || !packetId) return null;
      const value = getRow(boundJobId)?.submissions?.[packetId] ?? null;
      return validTime(value) ? value : null;
    },
  });
}

// First match wins, matching the seller input table before consuming or replying.
// The saved finish of the message's own check decides about time. A missing finish is not in time.
export function classifyInput(row, record, parsed, { verifiedAt, until, authenticated, reflected, peerAbort, receiptConflict, exactRepeatProposal }) {
  if (!parsed || authenticated !== true || reflected === true) return { action: 'drop' };
  if (row.closedAt != null) return exactRepeatProposal ? { action: 'repeat-proposal' } : { action: 'evidence-only' };
  if (row.terminalCause !== undefined) return { action: 'evidence-only' };
  if (receiptConflict) return { action: 'contradiction', code: 'number_conflict' };
  const unmarkedFinal = record?.agreement?.finalized !== undefined;
  if (parsed.sequence !== undefined) {
    const known = (row.processedMessages ?? []).find(entry => entry.sequence === parsed.sequence);
    if (known) {
      return known.messageHash === parsed.messageHash
        ? { action: 'duplicate', eligibleReceipt: known.eligibleReceipt === true, ...(peerAbort ? { peerAbort: true } : {}) }
        : { action: 'contradiction', code: 'number_conflict' };
    }
    if (parsed.sequence < highestProcessedOf(row)) return { action: 'contradiction', code: 'order_conflict' };
  }
  if (validTime(until) && !(validTime(verifiedAt) && verifiedAt <= until)) {
    return peerAbort ? { action: 'timeout', peerAbort: true } : { action: 'timeout' };
  }
  if (peerAbort) return { action: unmarkedFinal ? 'abort-before-closure' : 'peer-abort' };
  return { action: 'live' };
}

export function evaluateProposalSkew(generatedAt, arrivedAt, now, until, F = null) {
  if (arrivedAt === null || !validTime(arrivedAt)) return { status: 'hold', code: 'indeterminate' };
  if (!validTime(generatedAt) || !validTime(now) || !validTime(until)) return { status: 'hold', code: 'invalid' };
  if (now > until) return { status: 'late', code: 'late' };
  if (Math.abs(generatedAt - arrivedAt) > SKEW_MS) return { status: 'stale', code: 'negotiation.turn_late' };
  if (F !== null && (!validTime(F) || generatedAt > F)) return { status: 'late', code: 'late' };
  if (generatedAt > now) return { status: 'future', retryAt: generatedAt };
  return { status: 'ready' };
}

export function checkClosureEligibility(row, record, now, B, T) {
  if (record?.agreement?.finalized === undefined) return { ok: false, code: 'missing' };
  if (row.closedAt != null) return { ok: false, code: 'already_closed' };
  if (row.terminalCause !== undefined) return { ok: false, code: row.terminalCause };
  if ((row.contradictions ?? []).length > 0 || row.contradiction) return { ok: false, code: 'channel-failure' };
  if (row.heldAbort) return { ok: false, code: 'aborted' };
  if (row.stopped) return { ok: false, code: 'stopped' };
  if (record.failure) return { ok: false, code: 'channel-failure' };
  const proposalId = record.agreementProposal?.packet?.packetId;
  const arrival = record.agreementProposal?.arrivedAt ?? (proposalId ? row.arrivals?.[proposalId] : null);
  if (!validTime(arrival) || !validTime(now) || !validTime(B) || !validTime(T)) return { ok: false, code: 'indeterminate' };
  const arrivalLimit = arrival + T;
  const until = Math.min(B, arrivalLimit);
  if (now > until) return { ok: false, code: B < arrivalLimit ? 'late' : 'timeout' };
  return { ok: true, closedAt: now };
}

export function openChannelSeed(row, buyerOpening, sellerOpening) {
  if (!row?.binding || !buyerOpening || !sellerOpening) throw new RangeError('Missing opening data');
  const buyerNonce = hashOf(buyerOpening);
  const sellerNonce = hashOf(sellerOpening);
  const { jobId, listingPin: listingRef, buyer, seller } = row.binding;
  const channelId = negotiationChannelId({ jobId, listingRef, buyer, seller, buyerNonce, sellerNonce });
  return { channelId, buyerNonce, sellerNonce };
}
