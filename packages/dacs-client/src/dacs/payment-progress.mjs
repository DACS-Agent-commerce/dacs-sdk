// An authenticated payment report shares one seller deadline with all its progress checks.
// The saved pause uses the purchase clock across calls. Only the monotonic clock spends this call's budget.
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { sessionRequestKey } from './seller-session-records.mjs';
import { REASK_GAP_MS, mayHaveReachedSeller, pendingHandoffEntry, savedCommandBody, selectedEffectEntry, stillUndecided } from './delegated-commands.mjs';

const FIRST_PAUSE_MS = 1_000, MAX_PAUSE_MS = 30_000;
const inProgress = (answer) => answer?.status === 'held' && answer.reason === 'payment_in_progress';

// A lookup can read a completed payment under its original ID, but cannot run retained work.
// Progress includes retained work. After one lease a lookup that still sees progress
// permits a spaced report linked to the original payment.
const JOURNAL_LEASE_MS = 300_000;
function leaseLeft(p, id, time) {
  const sent = p.sellerRequests?.[sessionRequestKey(id)]?.sentAt;
  return JOURNAL_LEASE_MS - (Number.isSafeInteger(sent) ? Math.max(0, time - sent) : 0);
}
export function paymentLookup(p, id) {
  const entry = p.delegatedCommandHandoffs[id];
  if (entry.route !== DACS_SELLER_HTTP_PATHS.payments || entry.resumeOf || entry.refusal) return false;
  // A sent report without an answer keeps its request ID. An explicit undecided reply has its own re-ask wait.
  if (entry.stage === 'pending') return mayHaveReachedSeller(p, id) && !p.sellerRequests?.[sessionRequestKey(id)]?.undecided;
  if (!inProgress(entry.answer?.result.answer)) return false;
  const last = p.paymentProgress;
  return !(last?.requestId === id && last.lookup && leaseLeft(p, id, last.received) <= 0);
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

export async function pollPayment({ protocol, route, payload, now, budget, minimum, sessionEnd, ask, remember }) {
  const end = performance.now() + budget;
  const selected = () => selectedEffectEntry(protocol(), route, payload);
  let id = selected(), answer = protocol().delegatedCommandHandoffs?.[id]?.answer?.result?.answer;
  const prior = protocol().paymentProgress, saved = prior?.requestId === id ? prior : null;
  let pause = Math.min(MAX_PAUSE_MS, saved?.pause ?? (inProgress(answer) ? FIRST_PAUSE_MS : 0));
  // Start one full pause on the corrected clock, even when it cannot fit in this call.
  const time = now(), records = pendingSendTimes(protocol(), id, time);
  if (saved && (time < saved.received || pause < saved.pause)) remember({ ...saved, pause, received: Math.min(time, saved.received) }, records);
  else if (records) remember(prior, records);
  let wait = saved && time >= saved.received ? Math.max(0, pause - (time - saved.received)) : pause;
  for (;;) {
    let timeoutMs = budget;
    if (wait > 0) {
      const sessionLeft = (sessionEnd?.(protocol()) ?? Infinity) - now();
      const remaining = Math.floor(end - performance.now());
      const room = Math.min(remaining, sessionLeft > 0 ? sessionLeft : Infinity) - minimum;
      // Leave time for one more lookup. The gap after an undecided answer must run in full.
      if (inProgress(answer) && pause !== REASK_GAP_MS && room >= FIRST_PAUSE_MS && wait > room) {
        const mark = protocol().paymentProgress;
        if (mark?.requestId === id) remember({ ...mark, pause: pause - wait + room });
        wait = room;
      }
      timeoutMs = wait > room ? 0 : remaining - wait;
      if (timeoutMs >= minimum) {
        await new Promise((resolve) => { setTimeout(resolve, wait); });
        timeoutMs = Math.min(timeoutMs, Math.floor(end - performance.now()));
      }
      if (timeoutMs < minimum) {
        if (inProgress(answer)) return answer;
        throw stillUndecided();
      }
    }
    const lookup = inProgress(answer) || (id !== null && paymentLookup(protocol(), id));
    try { answer = await ask(timeoutMs); } catch (error) {
      // Only a lookup that went out can start another pause.
      if (error?.localWait) throw error;
      const status = error?.details?.unsignedStatus, undecided = status === 503 && error.details.undecided === true;
      const limited = status === 429;
      const lost = [500, 502, 504].includes(status) || error?.code === 'seller_https_failed' || error?.code === 'seller_tls_unusable';
      const received = now();
      // An undecided or rate-limited lookup, or a failed lookup after the lease, waits one full gap.
      if (lookup && !protocol().paymentProgress?.lateAfterLookup && (status === 503 || limited || lost) && id === selected() && paymentLookup(protocol(), id)) {
        const spaced = undecided || limited || leaseLeft(protocol(), id, received) <= 0;
        if (spaced || (status === 503 && inProgress(answer))) remember({ requestId: id, received, pause: spaced ? REASK_GAP_MS : Math.min(REASK_GAP_MS, pause || FIRST_PAUSE_MS), lookup: spaced },
          pendingSendTimes(protocol(), id, received));
      }
      throw error;
    }
    if (!inProgress(answer)) return answer;
    const requestId = selected(), received = now(), left = leaseLeft(protocol(), requestId, received);
    // Aim for the lease boundary when it comes sooner. A linked report starts a fresh pause.
    const ceiling = left > 0 ? Math.min(MAX_PAUSE_MS, Math.max(FIRST_PAUSE_MS, left)) : MAX_PAUSE_MS;
    pause = pause && requestId === id ? Math.min(ceiling, pause * 2) : FIRST_PAUSE_MS;
    remember({ requestId, received, pause, lookup: lookup && requestId === id });
    id = requestId;
    wait = pause;
  }
}
