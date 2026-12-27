// An authenticated payment report shares one seller deadline with all its progress checks.
// The saved pause uses the purchase clock across calls. Only the monotonic clock spends this call's budget.
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { sessionRequestKey } from './seller-session-records.mjs';
import { REASK_GAP_MS, mayHaveReachedSeller, pendingHandoffEntry, savedCommandBody, selectedEffectEntry, stillUndecided } from './delegated-commands.mjs';

const FIRST_PAUSE_MS = 1_000;
const MAX_PAUSE_MS = 8_000;
const running = (answer) => answer?.status === 'held' && answer.reason === 'payment_in_progress';

// A lookup can read a completed payment under its original ID, but cannot run retained work.
// After a full lease, a lookup that still sees progress or cannot reach a result allows a
// spaced, linked report. The lookup alone never settles the payment or resumes a suspension.
const JOURNAL_LEASE_MS = 300_000;
function leaseElapsed(p, id, time) {
  const sent = p.sellerRequests?.[sessionRequestKey(id)]?.sentAt;
  return Number.isSafeInteger(sent) && time - sent >= JOURNAL_LEASE_MS;
}
export function paymentLookup(p, id) {
  const entry = p.delegatedCommandHandoffs[id];
  if (entry.route !== DACS_SELLER_HTTP_PATHS.payments || entry.resumeOf || entry.refusal) return false;
  // A sent report without an answer keeps its request ID. An explicit undecided reply has its own re-ask wait.
  if (entry.stage === 'pending') return mayHaveReachedSeller(p, id) && !p.sellerRequests?.[sessionRequestKey(id)]?.undecided;
  if (!running(entry.answer?.result.answer)) return false;
  const last = p.paymentProgress;
  return !(last?.requestId === id && last.lookup && leaseElapsed(p, id, last.received));
}

// Reserve room for the largest verified answer in place of the progress answer.
export function lookupBody(p, id) {
  const { [id]: entry, ...others } = p.delegatedCommandHandoffs, body = savedCommandBody(entry);
  pendingHandoffEntry({ delegatedCommandHandoffs: others }, body);
  return body;
}

// Correct the pending send and its pause together. An answered payment keeps its original lease time.
function pendingSendTimes(p, id, time) {
  if (p.delegatedCommandHandoffs?.[id]?.stage !== 'pending' || !paymentLookup(p, id)) return;
  const key = sessionRequestKey(id), record = p.sellerRequests?.[key];
  if (Number.isSafeInteger(record?.sentAt) && record.sentAt > time) {
    return { ...p.sellerRequests, [key]: { ...record, sentAt: time } };
  }
}

export async function pollPayment({ protocol, route, payload, now, budget, minimum, ask, remember }) {
  const end = performance.now() + budget;
  const selected = () => selectedEffectEntry(protocol(), route, payload);
  let id = selected(), answer = protocol().delegatedCommandHandoffs?.[id]?.answer?.result?.answer;
  const prior = protocol().paymentProgress, saved = prior?.requestId === id ? prior : null;
  let pause = saved?.pause ?? (running(answer) ? FIRST_PAUSE_MS : 0);
  // Start one full pause on the corrected clock, even when it cannot fit in this call.
  const time = now(), records = pendingSendTimes(protocol(), id, time);
  if (saved && time < saved.received) remember({ ...saved, received: time }, records);
  else if (records) remember(prior, records);
  let wait = saved && time >= saved.received ? Math.max(0, pause - (time - saved.received)) : pause;
  for (;;) {
    let timeoutMs = budget;
    if (wait > 0) {
      timeoutMs = Math.floor(end - performance.now()) - wait;
      if (timeoutMs >= minimum) {
        await new Promise((resolve) => { setTimeout(resolve, wait); });
        timeoutMs = Math.min(timeoutMs, Math.floor(end - performance.now()));
      }
      if (timeoutMs < minimum) {
        if (running(answer)) return answer;
        throw stillUndecided();
      }
    }
    const lookup = running(answer) || (id !== null && paymentLookup(protocol(), id));
    try { answer = await ask(timeoutMs); } catch (error) {
      // Only a lookup that went out can start another pause.
      if (error?.localWait) throw error;
      const status = error?.details?.unsignedStatus, undecided = status === 503 && error.details.undecided === true;
      const limited = status === 429;
      const lost = [500, 502, 504].includes(status) || error?.code === 'seller_https_failed' || error?.code === 'seller_tls_unusable';
      const received = now();
      // For the same running payment, a generic 503 renews the current pause. An undecided or
      // rate-limited lookup, or a failed lookup after the lease, waits at least one full re-ask gap.
      if (lookup && !protocol().paymentProgress?.lateAfterLookup && (status === 503 || limited || lost) && id === selected() && paymentLookup(protocol(), id)) {
        const spaced = undecided || limited || leaseElapsed(protocol(), id, received);
        if (spaced || (status === 503 && running(answer))) remember({ requestId: id, received, pause: spaced ? Math.max(REASK_GAP_MS, pause) : pause || FIRST_PAUSE_MS, lookup: spaced },
          pendingSendTimes(protocol(), id, received));
      }
      throw error;
    }
    if (!running(answer)) return answer;
    pause = pause ? Math.min(MAX_PAUSE_MS, pause * 2) : FIRST_PAUSE_MS;
    const requestId = selected();
    remember({ requestId, received: now(), pause, lookup: lookup && requestId === id });
    id = requestId;
    wait = pause;
  }
}
