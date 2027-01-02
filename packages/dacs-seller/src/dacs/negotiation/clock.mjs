const MINUTE = 60_000;

export const safeTime = value => Number.isSafeInteger(value) && value >= 0;

export function time(ms) {
  if (!safeTime(ms)) throw new RangeError('Invalid talk time');
  return ms;
}

function duration(T) {
  if (time(T) < MINUTE || T > 14_400_000 || T % 1000) throw new RangeError('Invalid turn duration');
  return T;
}

export function sellerWindow({ now, sessionEnd, listingEnd, timeoutSec, maxTurns }) {
  const T = duration(time(timeoutSec) * 1000);
  const B = time(sessionEnd) - 30 * MINUTE;
  const F = B - T - 30_000;
  if (time(maxTurns) < 2 || maxTurns > 4 || F < time(now)
    || sessionEnd > time(now + 120 * MINUTE + 30_000)
    || (listingEnd != null && sessionEnd > time(listingEnd))) return null;
  return { B, F, T };
}

export function entryEnd({ B, T }, issuedAt) {
  return Math.min(time(B), time(time(issuedAt) + duration(T)));
}

export function clockTime(lastClock, wall, startWall, elapsed) {
  return Math.max(time(lastClock), time(wall), time(time(startWall) + time(elapsed)));
}

// A store lives for one program run. Its worker and timers share the first reading of each job.
const clocks = new WeakMap();
export function jobTime(talk, row, wall, startWall, elapsed, record) {
  if (!clocks.has(talk)) clocks.set(talk, new Map());
  const jobs = clocks.get(talk);
  const reading = clockTime(row.lastClock, wall, startWall, elapsed);
  if (!jobs.has(row.jobId)) {
    const open = wall < row.lastClock ? (record?.outbox ?? []).filter(entry =>
      entry.packet.kind === 'turn' && ['pending', 'indeterminate'].includes(entry.state)) : [];
    jobs.set(row.jobId, { high: reading, expired: new Set(open.map(entry => entry.packet.packetId)) });
  }
  const clock = jobs.get(row.jobId);
  clock.high = Math.max(clock.high, reading);
  const rolledBack = clock.expired.size > 0 && (record?.outbox ?? []).some(entry =>
    ['pending', 'indeterminate'].includes(entry.state) && clock.expired.has(entry.packet.packetId));
  return { now: clock.high, rolledBack };
}

// A message of the buyer came in time if the saved finish of its first check says so.
export const inTime = (read, limit) => Boolean(read) && !read.end
  && safeTime(read.verifiedAt) && read.verifiedAt <= limit;

// The answer is awaited until a message that came in time is saved.
function answered(talk, view, limit) {
  const turns = [...(talk.staged ?? []), talk.heldAbort].filter(packet => packet?.kind === 'turn')
    .map(packet => view.envelope(packet).messageHash);
  return [...turns, ...(view.proposalId != null ? [view.proposalId] : [])].some(id => inTime(view.firstRead?.(id), limit));
}

// Check the local signing time or the authenticated peer timestamp separately from receipt time.
export function withinWindow({ now, until, F, requestOnly, completeUntil }, type, datedAt = now) {
  if (type === 'complete') return requestOnly === true && completeUntil != null && time(now) <= time(completeUntil);
  if (requestOnly || time(now) > time(until)) return false;
  if (['offer', 'counter', 'accept', 'propose'].includes(type)) return time(datedAt) <= time(F);
  return ['reject', 'abort', 'receipt'].includes(type);
}

// The locked reader supplies authenticated envelopes and matched, verified proof only.
function confirmation(entry, view, B, T) {
  const { packet, queuedAt } = entry;
  const { sequence, type, body } = view.envelope(packet);
  const stop = type === 'abort';
  const submitted = view.firstSubmitted(packet.packetId);
  const start = submitted === null
    ? Math.max(time(view.record.session.awaitingSince), time(queuedAt)) : time(submitted);
  let end = time(start + T);
  if (stop && body.reason === 'invalid-message') end = Math.min(end, time(view.preStopDeadline));
  const cutoff = Math.min(end, B);
  const item = { packet, sequence, stop, submitted, end, cutoff };
  if (submitted === null) return item;
  const proof = view.proofFor(packet.packetId);
  if (proof === null) return item;
  if (proof.disposition === 'acknowledged') {
    if (time(proof.verifiedAt) >= submitted && proof.verifiedAt <= cutoff) item.proof = proof;
  } else if (proof.kind === 'turn') {
    const reply = view.envelope(proof);
    const read = view.firstRead(reply.messageHash);
    if (read?.verdict === 'pass' && time(read.verifiedAt) >= submitted && read.verifiedAt <= cutoff
      && reply.sequence > sequence && reply.refs?.repliesTo === sequence
      && view.mayConfirmReply(reply.messageHash) === true) {
      item.proof = proof;
      item.replyNumber = reply.sequence;
      item.joint = !view.waiting.some(number => number < reply.sequence && number !== sequence);
    }
  }
  return item;
}

// Input is a validated live record, or null until both openings are durable.
export function schedule(talk, view, deadlineOf) {
  const B = time(talk.B);
  const T = duration(view.timeoutMs);
  const F = time(B - T - 30_000);
  const { record } = view;
  const pending = [];
  let end = Infinity;
  if (talk.closedAt != null) {
    if (time(talk.closedAt) > B) throw new RangeError('Invalid closure time');
    return { until: time(B + 21 * MINUTE), cause: 'late', pending, F, requestOnly: true, completeUntil: B };
  }
  if (record === null) {
    if (talk.entry) {
      end = time(time(view.issuedAt) + T);
      const { expiresAt } = talk.entry.unsigned ?? talk.entry;
      if (expiresAt !== Math.min(end, B)) throw new RangeError('Inconsistent entry end');
    }
  } else {
    if (record.session.timeoutMs !== T) throw new RangeError('Inconsistent turn duration');
    for (const entry of record.outbox) {
      if (entry.packet.kind === 'turn' && ['pending', 'indeterminate'].includes(entry.state)) {
        pending.push(confirmation(entry, view, B, T));
      }
    }
    pending.sort((a, b) => a.sequence - b.sequence);
    if (pending[0]?.joint && pending[1]?.sequence < pending[0].replyNumber) pending[0].joint = false;
    if (pending.length) {
      for (const item of pending) if (!item.proof) end = Math.min(end, item.end);
    } else if (!record.wrongMessage) {
      const answer = time(deadlineOf(record));
      if (!record.agreementProposal && !answered(talk, view, answer)) end = answer;
    }
    if (record.wrongMessage || (record.draft?.type === 'abort' && record.draft.body.reason === 'invalid-message')) {
      end = Math.min(end, time(view.preStopDeadline));
    }
    if (record.agreementProposal || view.proposalId != null) {
      const arrival = record.agreementProposal?.arrivedAt ?? view.firstArrival(view.proposalId);
      if (arrival === null) return null;
      end = Math.min(end, time(time(arrival) + T));
    }
  }
  const until = Math.min(B, end);
  return { until, cause: B < end ? 'late' : 'timeout', pending, F };
}
