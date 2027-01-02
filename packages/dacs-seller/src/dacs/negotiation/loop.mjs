import { canonicalize } from '@kynesyslabs/dacs';
import { kitOperationAdmitted } from '../../kit-operation-guard.mjs';

const refuse = code => ({ ok: false, code });
const success = value => ({ ok: true, value });
const isFn = values => values.every(value => typeof value === 'function');

const DEFAULT_BACKOFF_MS = Object.freeze([5_000, 15_000, 30_000]);
const DEFAULT_MAX_DEFERRED = 16;
const DEFAULT_SWEEP_MS = 5_000;
const sharedSockets = new Map();

function closeSocketRef(entry, socket) {
  if (!socket || typeof socket.close !== 'function' || entry.closedSockets.has(socket)) return;
  entry.closedSockets.add(socket);
  try { socket.close(); } catch { /* socket close is best-effort and idempotent */ }
}

function closeSocketOnce(entry) {
  if (entry.closeCalled) return;
  entry.closeCalled = true;
  entry.closing = true;
  try { entry.controller.abort(); } catch { /* ignore abort listener errors */ }
  const socket = entry.socket;
  entry.socket = null;
  closeSocketRef(entry, socket);
}

function sampleClock(entry, readNow) {
  let value;
  try { value = readNow(); } catch { return null; }
  if (Number.isSafeInteger(value) && value >= 0 && value > entry.maxClock) entry.maxClock = value;
  return value;
}

const backoffDelay = (entry, schedule) => schedule[Math.min(entry.attempt++, schedule.length - 1)];

function clearPoolTimer(entry) {
  if (entry.reconnectTimer === undefined) return;
  try { entry.reconnectTimerOwner?.clearTimer(entry.reconnectTimer); } catch { /* ignore */ }
  entry.reconnectTimer = undefined;
  entry.reconnectTimerOwner = null;
}

function waitForDisconnect(entry, opened) {
  return new Promise(resolve => {
    let finished = false;
    const sock = opened.value.socket;
    const domEvents = sock && typeof sock.addEventListener === 'function';
    const finish = () => {
      if (finished) return;
      finished = true;
      entry.controller.signal.removeEventListener('abort', finish);
      if (domEvents && typeof sock.removeEventListener === 'function') {
        try { sock.removeEventListener('close', finish); sock.removeEventListener('error', finish); } catch { /* ignore */ }
      }
      resolve();
    };
    entry.controller.signal.addEventListener('abort', finish, { once: true });
    if (domEvents) {
      if (typeof sock.readyState === 'number' && sock.readyState >= 2) { finish(); return; }
      try {
        sock.addEventListener('close', finish, { once: true });
        sock.addEventListener('error', finish, { once: true });
      } catch { finish(); return; }
    }
    if (typeof opened.value.onClose === 'function') {
      try { opened.value.onClose(finish); } catch { finish(); }
    }
  });
}

/**
 * Run the seller talk worker independently of HTTP handling and listener startup.
 * Shares one socket per account, nodeKey, and subnet across callers using the pool;
 * runs local recovery/expiry sweeps even while the relay is unavailable; isolates
 * per-job push queues capped at 16 deferred boxes; and on stop cancels all waits,
 * closes the last socket idempotently, and settles every in-flight writer before resolving.
 */
export function runTalks(host = {}) {
  const {
    account, nodeKey, subnet, connectSocket, listJobs, processJob,
    now, setTimer, clearTimer, onError, signal,
    socketPool = sharedSockets, maxDeferredPerJob = DEFAULT_MAX_DEFERRED,
    backoffMs = DEFAULT_BACKOFF_MS, sweepIntervalMs = DEFAULT_SWEEP_MS,
    onStatus, clockCaughtUp,
  } = host;
  if (typeof account !== 'string' || !account || typeof nodeKey !== 'string' || !nodeKey
      || typeof subnet !== 'string' || !subnet
      || !isFn([connectSocket, listJobs, processJob, now, setTimer, clearTimer, onError])
      || !Number.isSafeInteger(maxDeferredPerJob) || maxDeferredPerJob < 1 || maxDeferredPerJob > DEFAULT_MAX_DEFERRED
      || !Number.isSafeInteger(sweepIntervalMs) || sweepIntervalMs < 1
      || !Array.isArray(backoffMs) || backoffMs.length === 0
      || !backoffMs.every(ms => Number.isSafeInteger(ms) && ms >= 0)
      || !(socketPool instanceof Map)) return refuse('runtime');
  if (signal?.aborted) return refuse('cancelled');
  if (!kitOperationAdmitted()) return refuse('kit_operation_guard_off');

  const poolKey = canonicalize({ account, nodeKey, subnet });
  let poolEntry = socketPool.get(poolKey);
  if (!poolEntry || poolEntry.closing) {
    poolEntry = {
      key: poolKey, refs: 0, controller: new AbortController(), socket: null, connecting: null,
      closeCalled: false, closing: false, state: 'idle', lastError: null, clockWaitFloor: null,
      maxClock: 0, attempt: 0, subscribers: [], reconnectTimer: undefined,
      reconnectTimerOwner: null, reconnectResolve: null, rebindTimer: null, closedSockets: new WeakSet(),
    };
    socketPool.set(poolKey, poolEntry);
  }
  const subscriber = { connectSocket, now, setTimer, clearTimer, onStatus, clockCaughtUp, backoffMs, active: true, attemptController: null };
  poolEntry.subscribers.push(subscriber);
  poolEntry.refs += 1;
  sampleClock(poolEntry, now);

  const local = new AbortController();
  const inFlight = new Set();
  const queues = new Map();
  const passedWait = new Set();
  const activeChains = new Map();
  let stopping = false;
  let stopPromise = null;
  let sweepTimer;

  const report = (state, reason = null) => {
    poolEntry.state = state;
    poolEntry.lastError = reason;
    for (const sub of [...poolEntry.subscribers]) {
      if (sub.active && typeof sub.onStatus === 'function') {
        try { sub.onStatus({ state, reason, key: poolKey }); } catch { /* observer errors never affect worker */ }
      }
    }
  };
  const track = promise => {
    const wrapped = Promise.resolve(promise).catch(err => {
      try { onError(err); } catch { /* ignore onError failures */ }
    }).finally(() => { inFlight.delete(wrapped); });
    inFlight.add(wrapped);
    return wrapped;
  };
  const waitMs = ms => {
    if (poolEntry.closing || poolEntry.controller.signal.aborted || !poolEntry.subscribers.length) return Promise.resolve();
    return new Promise(resolve => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        poolEntry.controller.signal.removeEventListener('abort', done);
        clearPoolTimer(poolEntry);
        if (poolEntry.reconnectResolve === done) poolEntry.reconnectResolve = null;
        if (poolEntry.rebindTimer === rebind) poolEntry.rebindTimer = null;
        resolve();
      };
      const rebind = () => {
        if (settled) return;
        clearPoolTimer(poolEntry);
        const nextOwner = poolEntry.subscribers[0];
        if (!nextOwner || poolEntry.closing || poolEntry.controller.signal.aborted) { done(); return; }
        poolEntry.reconnectTimerOwner = nextOwner;
        poolEntry.reconnectTimer = nextOwner.setTimer(done, ms);
      };
      poolEntry.reconnectResolve = done;
      poolEntry.rebindTimer = rebind;
      poolEntry.controller.signal.addEventListener('abort', done, { once: true });
      rebind();
    });
  };

  function scheduleJob(jobId) {
    if (stopping || local.signal.aborted || activeChains.has(jobId)) return;
    const drain = async () => {
      try {
        while (!stopping && !local.signal.aborted) {
          const queue = queues.get(jobId);
          if (!queue || queue.length === 0) break;
          if (!kitOperationAdmitted()) { try { onError('kit_operation_guard_off'); } catch { /* ignore */ } break; }
          // A message may pass a waiting timer or wake round, at most once before the oldest waiting non-push runs.
          const pushIndex = queue.findIndex(item => item.kind === 'push');
          const waitIndex = queue.findIndex(item => item.kind !== 'push');
          const pass = waitIndex >= 0 && pushIndex > waitIndex && !passedWait.has(jobId);
          const index = pass ? pushIndex : waitIndex >= 0 && passedWait.has(jobId) ? waitIndex : 0;
          if (pass) passedWait.add(jobId);
          else passedWait.delete(jobId);
          const [event] = queue.splice(index, 1);
          if (queue.length === 0) queues.delete(jobId);
          await processJob(jobId, event, local.signal);
        }
      } catch (err) {
        try { onError(err); } catch { /* isolate job failures from neighbours */ }
      } finally {
        activeChains.delete(jobId);
        if (!stopping && !local.signal.aborted && kitOperationAdmitted() && (queues.get(jobId)?.length ?? 0) > 0) scheduleJob(jobId);
      }
    };
    activeChains.set(jobId, true);
    track(drain());
  }

  function enqueue(jobId, event, { bounded = true } = {}) {
    if (stopping || local.signal.aborted) return refuse('cancelled');
    if (typeof jobId !== 'string' || !jobId) return refuse('invalid');
    if (!kitOperationAdmitted()) return refuse('kit_operation_guard_off');
    let queue = queues.get(jobId);
    if (!queue) { queue = []; queues.set(jobId, queue); }
    if (bounded && queue.filter(item => item.kind === 'push').length >= maxDeferredPerJob) return refuse('busy');
    if (!bounded && queue.some(item => item.kind === event.kind)) return success({ queued: false });
    queue.push(event);
    scheduleJob(jobId);
    return success({ queued: true, depth: queue.length });
  }

  function scheduleSweep() {
    if (stopping || local.signal.aborted) return;
    sweepTimer = setTimer(() => {
      sweepTimer = undefined;
      if (stopping || local.signal.aborted) return;
      track((async () => {
        try {
          if (!kitOperationAdmitted()) return;
          const jobs = await listJobs();
          if (stopping || local.signal.aborted || !Array.isArray(jobs)) return;
          for (const jobId of jobs) { if (stopping || local.signal.aborted) break; enqueue(jobId, { kind: 'timer' }, { bounded: false }); }
        } catch (err) {
          try { onError(err); } catch { /* keep sweep alive across transient failures */ }
        } finally { scheduleSweep(); }
      })());
    }, sweepIntervalMs);
  }

  async function runSocketLoop() {
    if (poolEntry.connecting) return poolEntry.connecting;
    const loop = (async () => {
      while (!poolEntry.closing && !poolEntry.controller.signal.aborted) {
        const owner = poolEntry.subscribers[0];
        if (!owner) break;
        if (!kitOperationAdmitted()) { report('blocked', 'kit_operation_guard_off'); await waitMs(backoffDelay(poolEntry, owner.backoffMs)); continue; }
        if (poolEntry.clockWaitFloor !== null) {
          let ready;
          if (typeof owner.clockCaughtUp === 'function') { try { ready = owner.clockCaughtUp() === true; } catch { ready = false; } }
          else { const current = sampleClock(poolEntry, owner.now); ready = Number.isSafeInteger(current) && current >= poolEntry.clockWaitFloor; }
          if (!ready) { report('clock', 'clock'); await waitMs(backoffDelay(poolEntry, owner.backoffMs)); continue; }
          poolEntry.clockWaitFloor = null;
        }
        sampleClock(poolEntry, owner.now);
        report('connecting', null);
        const attemptController = new AbortController();
        owner.attemptController = attemptController;
        const onPoolAbort = () => attemptController.abort();
        poolEntry.controller.signal.addEventListener('abort', onPoolAbort, { once: true });
        if (poolEntry.controller.signal.aborted || !owner.active) attemptController.abort();
        let opened;
        try {
          const pending = Promise.resolve().then(() => owner.connectSocket({ account, nodeKey, subnet }, attemptController.signal));
          pending.then(late => {
            if ((poolEntry.closing || poolEntry.controller.signal.aborted || attemptController.signal.aborted || !owner.active) && late?.ok === true) closeSocketRef(poolEntry, late.value);
          }, () => {});
          opened = await new Promise((resolve, reject) => {
            const onAbort = () => resolve({ ok: false, code: 'cancelled' });
            if (attemptController.signal.aborted) { onAbort(); return; }
            attemptController.signal.addEventListener('abort', onAbort, { once: true });
            pending.then(
              value => { attemptController.signal.removeEventListener('abort', onAbort); resolve(value); },
              err => { attemptController.signal.removeEventListener('abort', onAbort); reject(err); },
            );
          });
        } catch { opened = { ok: false, code: 'offline' }; }
        finally {
          poolEntry.controller.signal.removeEventListener('abort', onPoolAbort);
          if (owner.attemptController === attemptController) owner.attemptController = null;
        }
        if (poolEntry.closing || poolEntry.controller.signal.aborted) { if (opened?.ok === true) closeSocketRef(poolEntry, opened.value); break; }
        if (!owner.active) { if (opened?.ok === true) closeSocketRef(poolEntry, opened.value); continue; }
        if (opened?.ok !== true || !opened.value || typeof opened.value.close !== 'function') {
          const code = typeof opened?.code === 'string' && opened.code ? opened.code : 'offline';
          if (code === 'clock') poolEntry.clockWaitFloor = Math.max(poolEntry.maxClock, Number.isSafeInteger(opened?.caughtUpAt) && opened.caughtUpAt >= 0 ? opened.caughtUpAt : poolEntry.maxClock);
          report(code === 'clock' ? 'clock' : 'offline', code);
          await waitMs(backoffDelay(poolEntry, owner.backoffMs));
          continue;
        }
        poolEntry.socket = opened.value;
        poolEntry.attempt = 0;
        report('connected', null);
        await waitForDisconnect(poolEntry, opened);
        if (poolEntry.socket === opened.value) { poolEntry.socket = null; closeSocketRef(poolEntry, opened.value); }
        if (poolEntry.closing || poolEntry.controller.signal.aborted) break;
        const nextOwner = poolEntry.subscribers[0];
        if (!nextOwner) break;
        report('offline', 'offline');
        await waitMs(backoffDelay(poolEntry, nextOwner.backoffMs));
      }
    })().finally(() => { poolEntry.connecting = null; });
    poolEntry.connecting = loop;
    return loop;
  }

  function stop() {
    if (stopPromise) return stopPromise;
    stopping = true;
    subscriber.active = false;
    if (signal) signal.removeEventListener('abort', onExternalAbort);
    if (sweepTimer !== undefined) { clearTimer(sweepTimer); sweepTimer = undefined; }
    queues.clear();
    passedWait.clear();
    local.abort();
    const index = poolEntry.subscribers.indexOf(subscriber);
    if (index >= 0) poolEntry.subscribers.splice(index, 1);
    if (subscriber.attemptController) { try { subscriber.attemptController.abort(); } catch { /* ignore */ } }
    poolEntry.refs -= 1;
    const lastRef = poolEntry.refs <= 0;
    if (lastRef) {
      clearPoolTimer(poolEntry);
      if (poolEntry.reconnectResolve) poolEntry.reconnectResolve();
      closeSocketOnce(poolEntry);
      if (socketPool.get(poolKey) === poolEntry) socketPool.delete(poolKey);
      report('closed', 'cancelled');
    } else if (poolEntry.reconnectTimerOwner === subscriber && poolEntry.rebindTimer) poolEntry.rebindTimer();
    stopPromise = (async () => {
      while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
      if (lastRef && poolEntry.connecting) await Promise.allSettled([poolEntry.connecting]);
    })();
    return stopPromise;
  }

  const onExternalAbort = () => { void stop(); };
  if (signal) signal.addEventListener('abort', onExternalAbort, { once: true });

  // Kick off local sweeps and shared relay connection asynchronously; neither blocks start or listen.
  scheduleSweep();
  void runSocketLoop();

  return success(Object.freeze({
    wake: jobId => enqueue(jobId, { kind: 'wake' }, { bounded: false }),
    push: (jobId, input) => enqueue(jobId, { kind: 'push', input }, { bounded: true }),
    stop,
    done: () => (stopPromise ?? Promise.allSettled([...inFlight]).then(() => {})),
    socketState: () => ({ state: poolEntry.state, reason: poolEntry.lastError, refs: poolEntry.refs, closed: poolEntry.closeCalled }),
    queueSize: jobId => queues.get(jobId)?.length ?? 0,
  }));
}
