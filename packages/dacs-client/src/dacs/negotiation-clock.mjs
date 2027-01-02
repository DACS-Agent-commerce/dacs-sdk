import { deadlineOf, needsInvalidStop } from './negotiation-core.mjs';

const reserveMs = 30 * 60_000;

export function milliseconds(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError('Invalid talk time');
  return value;
}

const after = (start, delta) => milliseconds(milliseconds(start) + milliseconds(delta));

// Capture the restart reading before loading any jobs. In-process wall changes
// never change the origin of the elapsed clock.
export function createTalkClock({ wallMs, monotonicMs }) {
  const start = milliseconds(wallMs());
  const origin = milliseconds(monotonicMs());
  let previous = origin;
  function read(lastClock) {
    const wall = milliseconds(wallMs());
    const tick = milliseconds(monotonicMs());
    if (tick < previous) throw new RangeError('Elapsed clock went backwards');
    previous = tick;
    return Math.max(milliseconds(lastClock), wall, after(start, tick - origin));
  }
  return { start, read };
}

export function purchaseCap({ preparedAt, deadlineSecAfterCommit, listingEnd = null }) {
  if (!milliseconds(deadlineSecAfterCommit)) throw new RangeError('Empty delivery time');
  const cap = Math.min(after(preparedAt, 7_200_000), after(preparedAt, deadlineSecAfterCommit * 1000));
  return listingEnd === null ? cap : Math.min(cap, milliseconds(listingEnd));
}

export function talkWindow(terms, until) {
  const { timeoutSec } = terms;
  if (milliseconds(timeoutSec) < 60 || timeoutSec > 14_400) throw new RangeError('Invalid turn time');
  const timeoutMs = timeoutSec * 1000;
  const end = milliseconds(Math.min(milliseconds(until), purchaseCap(terms) - reserveMs));
  const signBy = milliseconds(end - timeoutMs - 30_000);
  if (signBy < terms.preparedAt) throw new RangeError('Empty talk window');
  return { timeoutMs, end, signBy, sessionEnd: after(end, reserveMs) };
}

export function firstTurnDeadline({ openedAt, timeoutMs, signBy }, startedAt = openedAt) {
  return Math.min(milliseconds(signBy), after(openedAt, timeoutMs), after(startedAt, timeoutMs));
}

export function firstSubmitted(talk, packetId) {
  const submission = talk.submissions.find(item => item.packetId === packetId);
  return submission ? milliseconds(submission.firstSubmitted) : null;
}

export function packetDeadline(talk, entry, awaitingSince) {
  const { packet, queuedAt, preStopDeadline } = entry;
  return deadlineOf({
    firstSubmitted: firstSubmitted(talk, packet.packetId), queuedAt, awaitingSince,
    timeoutMs: talk.timeoutMs, lastTalkTime: talk.end, preStopDeadline,
  });
}

// Only the verifier supplies proof. A saved verification can precede application
// by an arbitrary interval, including downtime.
export function confirmationState(talk, submission, now, rollback) {
  const { firstSubmitted: start, proof, expired } = submission;
  const end = deadlineOf({
    firstSubmitted: milliseconds(start), timeoutMs: talk.timeoutMs, lastTalkTime: talk.end,
    preStopDeadline: submission.preStopDeadline,
  });
  if (expired) return 'expired';
  if (proof && milliseconds(proof.verifiedAt) >= start && proof.verifiedAt <= end) return 'proven';
  return rollback || milliseconds(now) > end ? 'expired' : 'open';
}

const stopReasons = ['withdrawn', 'invalid-message', 'channel-failure'];

// Moves an unreserved, unsent stop's number up to a matching saved abort draft.
export function alignedStop(talk, life, aborts = []) {
  const stop = talk?.stop;
  const draft = life?.draft;
  if (!stop || stop.displaced || !stopReasons.includes(stop.reason) ||
      talk.slots?.some(slot => slot.kind === 'abort') || aborts.length ||
      draft?.type !== 'abort' || draft.body?.reason !== stop.reason ||
      !Number.isSafeInteger(stop.sequence) || stop.sequence < 1 ||
      !Number.isSafeInteger(draft.sequence) || draft.sequence <= stop.sequence) {
    return stop;
  }
  return { ...stop, sequence: draft.sequence };
}

// Checks the one owed stop across Go on, driver, authority and store.
export function owedStop(talk, life, { now, message, aborts, allowUnauthorized = false } = {}) {
  const stop = talk?.stop;
  if (!stop || talk.heldPeerAbort || talk.heldAbort || talk.abortDraft || talk.ended || talk.buyerStopped ||
      stop.displaced !== false ||
      !stopReasons.includes(stop.reason) ||
      !Number.isSafeInteger(stop.sequence) || stop.sequence < 1 ||
      !Number.isSafeInteger(stop.cutoff) || stop.cutoff < 0) return false;
  if (talk.agreementApproval || talk.slots?.some(slot => slot.kind === 'agreement')) return false;
  if (life && (life.failure || life.agreement)) return false;
  if (life && stop.reason !== 'invalid-message' && !['open', 'accepted'].includes(life.session?.status)) return false;
  if (stop.reason === 'withdrawn' ? (!allowUnauthorized && stop.authorized !== true) : stop.failure !== stop.reason) {
    return false;
  }
  if (talk.terminalCause && !(stop.reason === 'channel-failure' && talk.terminalCause === 'channel-failure')) return false;
  if (now !== undefined && milliseconds(now) > stop.cutoff) return false;
  if (message !== undefined && (message?.type !== 'abort' ||
      message.sequence !== stop.sequence || message.body?.reason !== stop.reason)) return false;
  if (aborts !== undefined) {
    if (aborts.length > 1) return false;
    const abort = aborts[0];
    if (abort && (abort.sequence !== stop.sequence || abort.body?.reason !== stop.reason ||
        !['pending', 'indeterminate'].includes(abort.state) ||
        talk.submissions.some(item => item.packetId === abort.packet.packetId && (item.proof || item.expired)))) {
      return false;
    }
  }
  return true;
}

export function invalidTurnOwed(life, stop, aborts) {
  const wrong = life?.wrongMessage;
  if (!wrong || !Number.isSafeInteger(wrong.sequence) || wrong.sequence < 1 ||
      !Number.isSafeInteger(stop?.sequence) || stop.sequence < wrong.sequence + 100) return false;
  const draft = life.draft;
  const draftMatches = draft?.type === 'abort' && draft.sequence === stop.sequence &&
    draft.body?.reason === 'invalid-message';
  if (draft && !draftMatches) return false;
  if (aborts !== undefined) {
    if (aborts.length > 1) return false;
    const abort = aborts[0];
    if (abort && (abort.sequence !== stop.sequence || abort.body?.reason !== 'invalid-message' ||
        !['pending', 'indeterminate'].includes(abort.state))) return false;
  }
  try {
    return needsInvalidStop(life);
  } catch {
    return false;
  }
}
