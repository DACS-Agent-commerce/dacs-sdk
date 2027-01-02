import { decode } from './negotiation-bytes.mjs';
import { buyerWait } from './negotiation-agreement-time.mjs';
import { admitRawJson, canonicalize, sha256Hex } from '@kynesyslabs/dacs/canonical';
import { confirmationState, firstSubmitted, firstTurnDeadline, milliseconds, packetDeadline } from './negotiation-clock.mjs';

export const digest = value => sha256Hex(canonicalize(value));
const live = state => ['pending', 'indeterminate'].includes(state);
const highest = (rows, initial = 0) => rows.reduce((n, row) => Math.max(n, milliseconds(row.sequence)), initial);
const pair = ({ sequence, messageHash }) => ({ sequence, messageHash });
const sameTurn = (a, b) => a.sequence === b.sequence && a.messageHash === b.messageHash;

function sentTurn(entry) {
  const { signature, ...unsigned } = admitRawJson(decode(entry.packet.message), { maxBytes: 4096 });
  if (!signature) throw new TypeError('Expected signed turn');
  return { ...entry, sequence: unsigned.sequence, type: unsigned.type, body: unsigned.body, messageHash: digest(unsigned) };
}

export function history(talk, life) {
  const sent = life.outbox.filter(row => row.packet.kind === 'turn').map(sentTurn).sort((a, b) => a.sequence - b.sequence);
  const processed = [...life.transcript, ...life.processedMessages];
  if (life.wrongMessage) processed.push(life.wrongMessage);
  const incoming = talk.incoming ?? [];
  const turns = incoming.filter(row => row.kind === 'turn');
  processed.push(...turns.filter(row => row.ignored));
  const staged = incoming.filter(row => !row.done && !life.inboxPacketIds.includes(row.packetId));
  // After a wrong turn the lifecycle settles and sends nothing of ours but the stop.
  const pending = sent.filter(row => live(row.state) && (!life.wrongMessage || row.type === 'abort'));
  const high = highest(processed);
  const floor = highest(turns, highest(sent, Math.max(high, life.numberGiven, life.draft?.sequence ?? 0)));
  return { sent, pending, processed: processed.map(pair), high, floor: milliseconds(floor),
    queue: staged.filter(row => row.kind === 'turn' || row.kind === 'receipt').sort((a, b) => a.sequence - b.sequence) };
}

export function contradiction(row, { processed, sent, high, queue }) {
  const other = row.kind === 'receipt' ? sent : [...processed, ...sent, ...queue.filter(item => item.kind === 'turn')];
  const collision = other.find(item => item.sequence === row.sequence && !sameTurn(item, row));
  if (collision) return { code: 'negotiation.number_conflict', other: pair(collision) };
  if (row.kind === 'turn' && row.sequence < high && !processed.some(item => sameTurn(item, row))) {
    return { code: 'negotiation.order_conflict', other: processed.find(item => item.sequence === high) };
  }
  return null;
}

function timely(talk, entry) {
  const item = talk.submissions.find(s => s.packetId === entry.packet.packetId);
  return item && confirmationState(talk, item, talk.lastClock, false) === 'proven' ? item.proof : null;
}

export function hooks(talk, state) {
  return {
    numberFloor(jobId) {
      if (talk.jobId !== jobId) throw new TypeError('Different job');
      return state.floor;
    },
    firstArrival: id => (talk.incoming ?? []).find(row => row.packetId === id)?.observedAt ?? null,
    firstSubmitted: id => firstSubmitted(talk, id),
    mayConfirmReply: hash => state.pending.some(entry => {
      const row = talk.incoming?.find(item => item.kind === 'turn' && item.messageHash === hash);
      return row?.firstPass === true && row.reply === entry.sequence && timely(talk, entry)?.reply === row.packetId;
    }),
  };
}

// A submitted stop and the lower send have separate clocks. Only the seller's
// answer scan has a grace period during bargaining.
export function cutoff(talk, life, pending) {
  const { awaitingSince, startedAt, expectedSender, status } = life.session;
  const { timeoutMs, end, stop } = talk;
  const wrong = Boolean(life.wrongMessage);
  if (wrong) {
    // The wait before a wrong turn stays the limit. Our stop never moves it and may follow the last time to sign.
    const answer = life.outbox.find(row => row.packet.kind === 'turn' && live(row.state) && sentTurn(row).type !== 'abort');
    if (answer) return packetDeadline(talk, answer, awaitingSince);
    if (!life.transcript.length) return firstTurnDeadline({ ...talk, signBy: end }, startedAt);
  } else {
    if (pending.length) return Math.min(stop?.cutoff ?? end, ...pending.map(entry => packetDeadline(talk, entry, awaitingSince)));
    if (stop && !stop.displaced) return Math.min(end, milliseconds(stop.cutoff));
    if (status === 'accepted') return buyerWait(talk, life).limit;
    if (!life.transcript.length) {
      if (life.session.initiator === 'seller' && status === 'open' && expectedSender === talk.binding.seller) {
        const ordinary = Math.min(milliseconds(talk.openedAt + timeoutMs), milliseconds(startedAt + timeoutMs));
        return Math.min(end, milliseconds(ordinary + 30_000));
      }
      return firstTurnDeadline(talk, startedAt);
    }
  }
  const scan = (wrong || status === 'open') && expectedSender === talk.binding.seller ? 30_000 : 0;
  return Math.min(end, milliseconds(awaitingSince + timeoutMs + scan));
}

// Only the saved finish of its own check decides whether a message came in time.
const inTime = ({ verifiedAt }, limit) => Number.isSafeInteger(verifiedAt) && verifiedAt >= 0 && verifiedAt <= limit;

export function nextStep(talk, life, state) {
  const { queue, pending, processed } = state;
  const [lower, higher] = pending;
  const proof = lower && timely(talk, lower);
  const limit = cutoff(talk, life, pending);
  const held = queue.find(item => item.packetId === talk.heldPeerAbort);
  const unsent = lower && firstSubmitted(talk, lower.packet.packetId) === null;
  const row = held && unsent && lower.sequence < queue[0].sequence ? held : queue[0];
  const ready = row && inTime(row, limit);
  // Leave the higher row queued for conflict and duplicate checks after confirmation.
  const confirmFirst = proof && row && !ready && row.sequence > lower.sequence &&
    talk.closedAt == null && !talk.terminalCause && !ended(life);
  if (row && !confirmFirst) {
    const conflict = contradiction(row, state);
    if (conflict && !(row.conflict && lower && !unsent && lower.type !== 'abort' && !talk.terminalCause)) return { action: 'conflict', row, conflict };
    if (row.kind === 'receipt' || processed.some(item => sameTurn(item, row))) return { action: 'duplicate', row };
  }
  // A timely delivery proof comes before a late message and before every end by time.
  if (proof && (!ready || row.sequence > lower.sequence)) {
    // A delivery proof can outlive the queue entry of the proving turn.
    const reply = talk.incoming?.find(item => item.packetId === proof.reply);
    if (proof.reply && !reply) throw new TypeError('Missing reply evidence');
    if (ready && reply === row && !talk.terminalCause && !ended(life)) return { action: 'receive', row };
    return { action: 'confirm', id: lower.packet.packetId,
      proof: reply?.packet ?? { disposition: 'acknowledged', verifiedAt: proof.verifiedAt } };
  }
  // At or behind our own unsent stop the lifecycle takes an abort, and before acceptance a reject of the same number.
  // Any other message there does not outlive the wait.
  const declines = row?.type === 'reject' && row.sequence === life.draft?.sequence && life.session.status === 'open';
  const stuck = row && row.type !== 'abort' && !declines && life.draft?.type === 'abort' && row.sequence >= life.draft.sequence &&
    talk.lastClock > limit;
  if (ready && !stuck && (!lower || row.sequence < lower.sequence || (row === held && unsent))) return { action: 'receive', row };
  if (!lower && life.session.status === 'accepted' && !talk.stop && talk.lastClock > limit) {
    return { action: 'end', cause: buyerWait(talk, life).cause };
  }
  const expired = pending.some(entry => talk.submissions.some(item => item.packetId === entry.packet.packetId && item.expired));
  const bargaining = !life.agreement && !talk.stop;
  const late = bargaining && talk.signBy <= limit && talk.lastClock > talk.signBy;
  if (expired || talk.lastClock > limit) {
    const crossing = (held && lower && !unsent) || (higher && timely(talk, higher));
    return { action: 'end', cause: crossing ? 'channel-failure' : late ? 'late' : 'timeout' };
  }
  if (late) return { action: 'end', cause: 'late' };
  if (ready && row.type === 'reject' && lower?.type !== 'accept' && !talk.stop) return { action: 'receive', row };
  return { action: 'wait', limit: bargaining ? Math.min(limit, talk.signBy) : limit };
}

export const reserved = (talk, life) => life.agreement || talk.agreementApproval || talk.slots?.some(slot => slot.kind === 'agreement');
export const ended = life => life.failure || !['open', 'accepted'].includes(life.session.status);

export function stop(talk, life, state, reason) {
  if (talk.heldAbort || talk.ended || talk.abortDraft || (talk.heldPeerAbort && reason === 'invalid-message')) {
    if (talk.stop) talk.stop.displaced = true;
    return;
  }
  if (talk.stop?.failure === reason && talk.stop.trigger === life.wrongMessage?.packetId && reason === 'invalid-message') return;
  const draft = life.draft?.type === 'abort' && life.draft;
  // The lifecycle drafts the stop for a wrong turn itself. That draft is this stop and no earlier one.
  const drafted = reason === 'invalid-message' && draft && draft.body.reason === reason;
  const prior = state.pending.find(entry => entry.type === 'abort') ?? (!drafted && draft);
  if (talk.stop || prior) {
    talk.stop = { ...talk.stop, sequence: prior?.sequence ?? talk.stop.sequence, displaced: true };
  } else if (!reserved(talk, life)) {
    const limit = cutoff(talk, life, state.pending);
    const sequence = drafted ? draft.sequence : state.floor + 100;
    const until = life.session.status === 'accepted' && !life.wrongMessage && !state.pending.length
      ? Math.min(milliseconds(talk.end), milliseconds(life.session.awaitingSince + talk.timeoutMs)) : limit;
    if (Number.isSafeInteger(sequence) && talk.lastClock <= limit) {
      talk.stop = { reason, failure: reason, sequence, cutoff: until, displaced: false,
        trigger: life.wrongMessage?.packetId ?? null };
    }
  }
}

export function conflict(talk, life, state, row, detail) {
  row.conflict = detail;
  row.done = true;
  if (talk.closedAt != null || talk.terminalCause || ended(life)) return;
  if (!inTime(row, cutoff(talk, life, state.pending))) {
    talk.terminalCause = 'timeout';
    if (talk.stop) talk.stop.displaced = true;
    return;
  }
  stop(talk, life, state, 'channel-failure');
  if (row.type === 'abort' && state.pending.some(item => item.type === 'abort' && item.sequence === row.sequence)) {
    row.done = false;
    if (state.pending[0].type !== 'abort') return;
  }
  talk.terminalCause = 'channel-failure';
}
