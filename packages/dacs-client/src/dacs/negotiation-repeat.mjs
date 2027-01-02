import { proposal } from './negotiation-agreement-time.mjs';
import { firstSubmitted } from './negotiation-clock.mjs';
import { stopOwed } from './negotiation-driver.mjs';

const FIRST = [5_000, 15_000], EVERY = 30_000, SHORT = 1_000, LONGEST = 7_200_000;

// Repeats run 5, 15 and 30 seconds after the first attempt, then every 30 seconds. A missed time is skipped.
export function nextRepeat(first, now) {
  const early = FIRST.find(ms => first + ms > now);
  return first + (early ?? (Math.max(0, Math.floor((now - first) / EVERY)) + 1) * EVERY);
}

export const talkEnd = (talk, life) => talk.terminalCause ?? life?.failure?.class ??
  (life && !['open', 'accepted'].includes(life.session.status) ? life.session.status : null);

// What this side still has to send. Null means that the loop has nothing to do here any more.
// An empty key means that the talk waits for the other side or for a person.
export function openWork({ talk, life, state }, now) {
  if (talk.paused || talk.buyerStopped || talk.heldAbort || talk.abortDraft || talk.ended || talk.purchase) return null;
  // Reading the seller's reply while listening can close the talk between scheduled runs.
  if (talk.closedAt != null) {
    return life?.agreement?.finalized && !talk.stop && !talk.heldPeerAbort && !talkEnd(talk, life) ? { ended: true } : null;
  }
  const owed = Boolean(life) && stopOwed(talk, life, state, now);
  const receipt = talk.receipts?.find(item => !item.label);
  if (talkEnd(talk, life) && !owed && (!life || !receipt || now > talk.end)) return { ended: true };
  if (!life) return { key: 'opening' };
  if (receipt) return { key: 'receipt ' + receipt.messageHash };
  if (owed && !state.sent.some(entry => entry.type === 'abort')) return { key: 'stop' };
  const sent = proposal(life);
  const entry = state.pending[0] ?? (sent && !life.agreement?.finalized && sent.state !== 'rejected' ? sent : null);
  if (entry) {
    const { packetId } = entry.packet;
    return { key: packetId, since: firstSubmitted(talk, packetId) ?? entry.queuedAt };
  }
  const { status, expectedSender, lastSequence } = life.session, rules = talk.limits.answerMode === 'rules';
  if (talk.stop || talk.heldPeerAbort || life.agreement) return { key: null };
  const confirmed = talk.review?.sequence === lastSequence && talk.reviewResult === null;
  if (status === 'open' && expectedSender === talk.binding.buyer && (rules || life.draft || confirmed)) {
    return { key: 'turn ' + lastSequence };
  }
  if (status === 'accepted' && (rules || !talk.plan || talk.plan.approvedAgreementHash)) return { key: 'agreement' };
  return { key: null };
}

export function rest(ms, signal) {
  return new Promise(resolve => {
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    // A waiting repeat alone does not keep the program running.
    timer.unref?.();
    signal.addEventListener('abort', done);
    if (signal.aborted) done();
  });
}

// One loop for each open talk. `step` takes one ordinary step of the talk with all its checks and answers
// false once the talk is no longer open here. The loop itself signs, sends and saves nothing.
export function createTalkLoops({ now, step, status, wait, finished, sleep = rest }) {
  const loops = new Map(), seen = new Map();

  // Listens until the next repeat, a message or the end of the wait. Answers whether the wait really waited.
  async function listen(jobId, slot, signal) {
    const life = new AbortController(), until = AbortSignal.any([signal, life.signal]), from = now();
    if (slot !== null) void sleep(slot - from, until).then(() => life.abort());
    let taken;
    try { taken = await wait(jobId, until); } catch { /* A lost connection is opened again at the next repeat. */ }
    const slept = life.signal.aborted;
    life.abort();
    return slept || typeof taken === 'string' || now() - from >= SHORT;
  }

  async function run(jobId, input, { due, from }, signal) {
    let end = now() + LONGEST, idle = false, last = false;
    for (;;) {
      if (signal.aborted || (due && !await step(input, signal))) return;
      if (signal.aborted) return;
      let current = {};
      try { current = await status(jobId); } catch { /* Read again at the next repeat. */ }
      if (!current || signal.aborted) return;
      const at = now();
      if (current.talk) end = current.talk.end;
      else if (at > end) return;
      const work = current.talk ? openWork(current, at) : { key: 'unread' };
      if (!work) return;
      if (work.ended) {
        // One last ordinary step adopts the closed deal or ends the unpaid purchase.
        if (last) return;
        last = due = true;
        continue;
      }
      const key = work.key ?? (idle ? 'connect' : null), before = seen.get(jobId);
      if (before?.key !== key) {
        seen.set(jobId, { key, since: work.since ?? (before ? at : from) });
        // New work that was not sent yet does not wait for a repeat.
        if (before && key && work.since === undefined) { due = true; continue; }
      }
      const slot = key ? nextRepeat(seen.get(jobId).since, at) : null;
      idle = !await listen(jobId, slot, signal);
      if (idle && !signal.aborted) await sleep(Math.min(SHORT, Math.max(1, (slot ?? Infinity) - now())), signal);
      due = slot !== null && now() >= slot;
    }
  }

  // `from` is the time of the first attempt. With `due` the loop takes its first step at once.
  function start(jobId, input, from, due = false) {
    const control = new AbortController(), { signal } = control;
    const loop = { control };
    loops.set(jobId, loop);
    loop.done = run(jobId, input, { due, from }, signal).catch(() => {}).then(async () => {
      if (signal.aborted) return;
      seen.delete(jobId);
      try { await finished(jobId); } finally { if (loops.get(jobId) === loop) loops.delete(jobId); }
    }).catch(() => {});
  }
  // A person's action comes first. The step that is already running ends before it.
  async function halt(jobId) {
    const loop = loops.get(jobId);
    if (!loop) return;
    loop.control.abort();
    await loop.done;
    if (loops.get(jobId) === loop) loops.delete(jobId);
  }
  return { start, halt, has: jobId => loops.has(jobId), jobs: () => [...loops.keys()] };
}
