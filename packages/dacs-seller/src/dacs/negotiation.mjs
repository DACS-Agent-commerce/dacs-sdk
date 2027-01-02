import { isCanonicalJobId } from '@kynesyslabs/dacs';
import { kitOperationAdmitted } from '../kit-operation-guard.mjs';
import { talkView } from './negotiation/view.mjs';
import { runTalks } from './negotiation/worker.mjs';

const refuse = code => ({ ok: false, code });
const success = value => ({ ok: true, value });
const isFn = values => values.every(value => typeof value === 'function');

/**
 * Bind the seller's private negotiation facade once per account.
 * Exposes entry, passive status, worker-gated act, recovery resume, and
 * runTalks start/stop lifecycle without exporting anything from the package root.
 * Refuses before any effect if a required dependency is missing.
 */
export function createSellerTalk(host = {}) {
  const {
    account, nodeKey, subnet, talk, lifecycle,
    entry: entryFn, act: actFn, resume: resumeFn,
    connectSocket, processJob, now, setTimer, clearTimer, onError,
    listJobs, pendingOf, socketPool, maxDeferredPerJob, backoffMs,
    sweepIntervalMs, onStatus, clockCaughtUp,
  } = host;
  if (typeof account !== 'string' || !account || typeof nodeKey !== 'string' || !nodeKey
      || typeof subnet !== 'string' || !subnet
      || !isFn([
        talk?.load, talk?.withJob, lifecycle?.load,
        entryFn, actFn, resumeFn, connectSocket, listJobs, processJob,
        now, setTimer, clearTimer, onError,
      ])
      || (pendingOf !== undefined && typeof pendingOf !== 'function')) {
    return refuse('runtime');
  }

  const pendingCalls = new Set();
  let runtime = null;
  let started = false;
  let stopping = false;
  let stopPromise = null;
  let externalSignal = null;
  const onExternalAbort = () => { void stop(); };

  function trackCall(fn) {
    let raw;
    try {
      raw = Promise.resolve(fn());
    } catch (err) {
      return Promise.reject(err);
    }
    const tracked = raw.catch(() => {}).finally(() => { pendingCalls.delete(tracked); });
    pendingCalls.add(tracked);
    return raw;
  }

  async function handleEntry(input, command = null) {
    if (!kitOperationAdmitted()) return refuse('kit_operation_guard_off');
    if (stopping) return refuse('cancelled');
    return trackCall(() => entryFn(input, command));
  }

  async function readStatus(jobId) {
    if (!isCanonicalJobId(jobId)) return refuse('invalid');
    const pair = await talk.withJob(jobId, async () => {
      const loaded = await talk.load('seller', jobId);
      if (loaded.status === 'missing') return refuse('missing');
      if (loaded.status !== 'ok') return refuse('store');
      const life = await lifecycle.load('seller', jobId);
      if (!['ok', 'missing'].includes(life.status)) return refuse('store');
      return success({ talk: loaded.record, life: life.status === 'ok' ? life.record : null });
    });
    if (!pair.ok) return pair;
    const pending = typeof pendingOf === 'function' ? pendingOf(jobId) : null;
    try {
      // Passive read: never writes, never calls resumeOutbox, never advances clocks.
      return success(talkView(pair.value.talk, pair.value.life, pending, now()));
    } catch {
      return refuse('store');
    }
  }

  async function runAction(jobId, revision, action) {
    if (!kitOperationAdmitted()) return refuse('kit_operation_guard_off');
    if (stopping) return refuse('cancelled');
    if (!isCanonicalJobId(jobId) || !Number.isSafeInteger(revision) || revision < 0) return refuse('invalid');
    return trackCall(() => actFn(jobId, revision, action));
  }

  async function runResume(jobId) {
    if (!kitOperationAdmitted()) return refuse('kit_operation_guard_off');
    if (stopping) return refuse('cancelled');
    if (!isCanonicalJobId(jobId)) return refuse('invalid');
    return trackCall(() => resumeFn(jobId));
  }

  function start(signal) {
    if (stopping) return refuse('cancelled');
    if (started && runtime) return success(runtime);
    if (!kitOperationAdmitted()) return refuse('kit_operation_guard_off');
    const launched = runTalks({
      account, nodeKey, subnet, connectSocket, listJobs, processJob,
      now, setTimer, clearTimer, onError, signal,
      ...(socketPool !== undefined ? { socketPool } : {}),
      ...(maxDeferredPerJob !== undefined ? { maxDeferredPerJob } : {}),
      ...(backoffMs !== undefined ? { backoffMs } : {}),
      ...(sweepIntervalMs !== undefined ? { sweepIntervalMs } : {}),
      ...(onStatus !== undefined ? { onStatus } : {}),
      ...(clockCaughtUp !== undefined ? { clockCaughtUp } : {}),
    });
    if (!launched.ok) return launched;
    if (signal && typeof signal.addEventListener === 'function') {
      externalSignal = signal;
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    started = true;
    runtime = launched.value;
    return success(runtime);
  }

  function stop() {
    if (stopPromise) return stopPromise;
    stopping = true;
    if (externalSignal && typeof externalSignal.removeEventListener === 'function') {
      externalSignal.removeEventListener('abort', onExternalAbort);
      externalSignal = null;
    }
    const active = runtime;
    runtime = null;
    stopPromise = (async () => {
      if (active) await Promise.allSettled([active.stop()]);
      while (pendingCalls.size > 0) {
        await Promise.allSettled([...pendingCalls]);
      }
    })();
    return stopPromise;
  }

  return success(Object.freeze({
    entry: handleEntry,
    status: readStatus,
    act: runAction,
    resume: runResume,
    start,
    stop,
    running: () => runtime !== null && !stopping,
    wake: jobId => (runtime && !stopping ? runtime.wake(jobId) : refuse('cancelled')),
    push: (jobId, input) => (runtime && !stopping ? runtime.push(jobId, input) : refuse('cancelled')),
    socketState: () => (runtime ? runtime.socketState() : { state: stopping ? 'closed' : 'idle', reason: null, refs: 0, closed: stopping }),
  }));
}
