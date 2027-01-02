import { kitOperationAdmitted } from '../../kit-operation-guard.mjs';
import { jobTime, schedule, time } from './clock.mjs';
import { parseTurnPacket } from './order.mjs';
import { nextStep, stopDeadline } from './wait-end.mjs';

const refuse = code => ({ ok: false, code });
const success = value => ({ ok: true, value });
const functions = values => values.every(value => typeof value === 'function');
const validSequence = number => Number.isSafeInteger(number) && number > 0;

// One scheduler per job. readLocked binds the hooks to the verified records under the job lock.
// withSubmission is the wire's pure update of the saved box. Network waits stay outside the lock.
export function createTalkScheduler({
  jobId, talk, withJob, readLocked, deadlineOf, applySavedProof, receive, withSubmission, attempt,
  wall, startWall, elapsed, signal, setTimer, clearTimer, onError,
}) {
  if (typeof jobId !== 'string' || !jobId.trim() || startWall == null || !signal || !functions([signal.addEventListener, signal.removeEventListener,
    talk?.load, talk?.compareAndSwap, withJob, readLocked, deadlineOf, applySavedProof, receive,
    withSubmission, attempt, wall, elapsed, setTimer, clearTimer, onError])) return refuse('runtime');
  if (!Number.isSafeInteger(startWall) || startWall < 0) return refuse('invalid');
  const controller = new AbortController();
  const stopped = () => controller.signal.aborted || signal.aborted;
  let timer, ended;
  function cancel() {
    signal.removeEventListener('abort', cancel);
    if (timer !== undefined) clearTimer(timer);
    timer = undefined;
    controller.abort();
  }
  if (signal.aborted) return refuse('cancelled');
  signal.addEventListener('abort', cancel, { once: true });

  function finish(code) {
    ended = refuse(code === 'timeout' ? 'negotiation.turn_late' : code);
    cancel();
    return ended;
  }

  function wake(delay) {
    if (timer !== undefined) clearTimer(timer);
    timer = setTimer(async () => {
      timer = undefined;
      try {
        const result = await check();
        if (!result.ok && !stopped()) {
          cancel();
          onError(result.code);
        }
      } catch (error) {
        cancel();
        onError(error);
      }
    }, delay);
  }

  async function advance(target) {
    let applied, conflict, stamped, refreshed;
    while (!stopped()) {
      const loaded = await talk.load('seller', jobId);
      if (loaded.status !== 'ok') return refuse('store');
      const saved = loaded.record;
      if (saved.role !== 'seller' || saved.jobId !== jobId) return refuse('changed');
      if (saved.terminalCause) return finish(saved.terminalCause);
      if (saved.purchase) return finish('changed');
      const raw = time(wall());
      const view = await readLocked(saved);
      if (!Array.isArray(view?.waiting) || !functions([view.firstArrival, view.firstSubmitted, view.numberFloor, view.mayConfirmReply,
        view?.proofFor, view?.firstRead, view?.envelope, view?.mayRetry])) return refuse('runtime');
      if (view.commitmentWork !== false) return finish('changed');
      for (const number of view.waiting) if (!validSequence(number)) return refuse('invalid');
      const { record } = view;
      const { rolledBack } = jobTime(talk, saved, raw, startWall, elapsed(), record);
      if (record && (record.jobId !== jobId || record.role !== 'seller')) return refuse('changed');
      if (record?.failure || (record && !record.wrongMessage
        && !['open', 'accepted'].includes(record.session.status))) return finish('changed');
      const held = saved.closedAt == null && view.heldAbort;
      const heldSequence = held && parseTurnPacket(held)?.unsigned.sequence;
      if (held && !validSequence(heldSequence)) return refuse('invalid');
      const invalidStop = record?.wrongMessage || (record?.draft?.type === 'abort' && record.draft.body?.reason === 'invalid-message')
        || record?.outbox?.some(entry => ['pending', 'indeterminate'].includes(entry.state)
          && parseTurnPacket(entry.packet)?.unsigned.body?.reason === 'invalid-message');
      if (invalidStop && saved.preStopDeadline == null) {
        if (stopped()) break;
        if (!kitOperationAdmitted()) return refuse('kit_operation_guard_off');
        const preStopDeadline = stopDeadline(saved, record);
        if (preStopDeadline === null) return refuse('indeterminate');
        const row = { ...saved, revision: time(saved.revision + 1), preStopDeadline,
          lastClock: jobTime(talk, saved, wall(), startWall, elapsed(), record).now };
        const written = await talk.compareAndSwap('seller', jobId, saved.revision, row);
        if (!['written', 'stale'].includes(written.status)) return refuse('store');
        continue;
      }
      const plan = schedule(saved, { ...view, preStopDeadline: saved.preStopDeadline }, deadlineOf);
      if (!plan) return refuse('indeterminate');
      const { pending, requestOnly = false } = plan;
      if (record?.wrongMessage && !record.draft && !pending.length) return finish('changed');
      const readTime = () => jobTime(talk, saved, wall(), startWall, elapsed(), record).now;
      const now = readTime();
      if (stopped()) break;
      if (!kitOperationAdmitted()) return refuse('kit_operation_guard_off');
      // The worker asks the same function, so the timer gives the same end, moment and cause.
      const { act, item: owed, proof, joint, end } = requestOnly
        ? { act: 'idle', end: { until: plan.until, cause: plan.cause, ended: now > plan.until } }
        : nextStep(saved, record, { now, deadlineOf, mayConfirm: view.mayConfirmReply, rolledBack });
      const { until, cause, ended: expired } = end;
      // What came in time goes before the end. The lifecycle rejects an unsent turn and consumes the peer stop in the same swap.
      const message = act === 'take' && (owed.kind === 'heldAbort' || joint || (expired && applied !== owed.packet.packetId)) ? owed.packet : null;
      if (message || act === 'prove') {
        const id = (message ?? owed.entry.packet).packetId;
        if (applied === id) return refuse('proof');
        const result = message ? await receive(message) : await applySavedProof(jobId, id, proof.proof);
        if (result?.status === 'conflict') {
          if (conflict === id) return refuse('changed');
          conflict = id;
        } else {
          if (result?.status === 'indeterminate') return refuse('indeterminate');
          if (['unavailable', 'corrupt'].includes(result?.status)) return refuse('store');
          applied = id;
        }
        continue;
      }

      const eligible = entry => !entry.proof && (!held || (entry === pending[0]
        && entry.submitted !== null && entry.sequence < heldSequence));
      const item = pending.find(entry => entry.sequence === target && eligible(entry));
      const draft = record?.draft;
      const stopDraft = !requestOnly && !view.heldAbort && draft?.type === 'abort'
        && !pending.some(entry => entry.sequence === draft.sequence) ? draft : null;
      const send = item?.packet ?? (stopDraft && target === stopDraft.sequence ? stopDraft : null);
      const allowed = !expired && send && view.mayRetry(send) === true;
      const stamp = allowed && item?.submitted === null;
      if (stamp && stamped) return refuse('store');
      if (expired || stamp || now > saved.lastClock) {
        let row = { ...saved, revision: time(saved.revision + 1), lastClock: now };
        if (expired) {
          row.terminalCause = cause;
          if (cause === 'channel-failure') row.stopped = true;
        } else if (stamp) {
          row = withSubmission(row, send.packetId, now);
        }
        const write = await talk.compareAndSwap('seller', jobId, saved.revision, row);
        if (write.status === 'stale') continue;
        if (write.status !== 'written') return refuse('store');
        if (expired) return finish(cause);
        if (stamp) {
          stamped = true;
          continue;
        }
      }
      if (stopped()) break;
      const current = readTime();
      if (current > until) continue;
      // Save a later reading once, without chasing a clock that ticks on every write.
      // Always recheck a crossed signing or completion limit.
      const limit = plan.completeUntil ?? plan.F;
      if (current > now && (!refreshed || (now <= limit && current > limit))) {
        refreshed = true;
        continue;
      }
      if (send && !allowed) return refuse('denied');
      wake(time(until + 1) - current);
      const round = pending.filter(eligible).map(entry => entry.sequence);
      if (stopDraft) round.push(stopDraft.sequence);
      return success({ now: current, until, F: plan.F, requestOnly, completeUntil: plan.completeUntil,
        inputOpen: !requestOnly && !view.heldAbort && current < until,
        next: requestOnly || pending.length || !view.waiting.length ? null : Math.min(...view.waiting), round, send: allowed ? send : null });
    }
    return ended ?? refuse('cancelled');
  }

  async function checkTarget(target) {
    if (!kitOperationAdmitted()) return refuse('kit_operation_guard_off');
    try {
      return await withJob(jobId, () => advance(target));
    } catch (error) {
      if (error instanceof RangeError) return refuse('invalid');
      throw error;
    }
  }

  const check = () => checkTarget(null);
  async function sendPacket(packet) {
    const active = controller.signal;
    let cancelWait;
    const cancelled = new Promise(resolve => {
      cancelWait = () => resolve(null);
      active.addEventListener('abort', cancelWait, { once: true });
    });
    try {
      return await Promise.race([attempt(packet, active), cancelled]);
    } finally {
      active.removeEventListener('abort', cancelWait);
    }
  }

  async function retry() {
    const start = await check();
    if (!start.ok) return start;
    let first, latest;
    for (const sequence of start.value.round) {
      const before = await checkTarget(sequence);
      if (!before.ok) return before;
      if (!before.value.send) continue;
      if (stopped()) return ended ?? refuse('cancelled');
      if (!kitOperationAdmitted()) return refuse('kit_operation_guard_off');
      const result = await sendPacket(before.value.send);
      if (stopped()) return ended ?? refuse('cancelled');
      const after = await check();
      if (!after.ok) return after;
      if (!result?.status) return refuse('runtime');
      if (['rejected', 'conflict'].includes(result.status)) return success(result);
      latest = result;
      if (result.status !== 'ready') first ??= result;
    }
    return success(first ?? latest ?? null);
  }
  return success({ check, retry, cancel, signal: controller.signal });
}
