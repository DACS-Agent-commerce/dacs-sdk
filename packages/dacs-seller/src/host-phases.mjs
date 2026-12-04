// The seller host's phases: `running`, `draining` (new purchases are refused and pending manual asks end while committed work runs
// on) and `closed` (the effect gate is closed, the host's signals abort and every registered stop is called). Only the ownership
// controller's release() frees the state lock, and only once every tracked writer and request settled and no stop failed.
import { isDeadlineMs, startDeadline, withinDeadline } from './host-owned-work.mjs';

const deadlineInvalid = () => new TypeError('deadlineMs must be a positive integer number of milliseconds');
const notSettledBy = (pending) => Object.assign(new Error('owned work did not settle by the deadline'), { name: 'TimeoutError', pending: Object.freeze(pending) });

/**
 * Returns `{ own(ownership), phase(), markStartFailed(), serve(hooks) }` for one start over `dataDirectory`, the host's effect `gate`
 * (createHostEffectGate) and `writers` (createOwnedWork), where registered stops and the host's own background work are tracked.
 * - `own(ownership)` keeps createHostOwnership's controller and returns its lease extended to a frozen `{ ...lease, register(close,
 *   settled, { stop }), signal, manualApprovalSignal, stopCheck, assertLocalEffectAdmission }`: `signal` aborts at `closed`,
 *   `manualApprovalSignal` at drain and with `signal`, and the last two are the gate's. `register` throws TypeError('register stop
 *   must be a function') for a malformed `stop`, before registering; a `stop` is called once at `closed` (at once after it).
 * - `phase()` is `running`, `draining` or `closed`; `markStartFailed()` enters `closed` for a failed start, without the gate.
 * - `serve(hooks)`, once the host listens, returns `{ drain(), close(options), idle({ deadlineMs }) }`.
 */
export function createHostPhases({ dataDirectory, gate, writers }) {
  let phase = 'running', ownership = null, stopsCalled = false;
  const stops = [], closing = new AbortController(), approvals = new AbortController();
  const callStop = (stop) => writers.track('stop', Promise.resolve().then(stop));
  const enterClosed = () => {
    phase = 'closed';
    closing.abort();
    approvals.abort();
    stopsCalled = true;
    for (const stop of stops.splice(0)) callStop(stop);
  };
  const own = (owned) => {
    ownership = owned;
    const lease = owned.lease(dataDirectory);
    const register = (close, settled, { stop } = {}) => {
      if (stop !== undefined && typeof stop !== 'function') throw new TypeError('register stop must be a function');
      lease.register(close, settled);
      if (stop !== undefined) { if (stopsCalled) callStop(stop); else stops.push(stop); }
    };
    return Object.freeze({ ...lease, register, signal: closing.signal, manualApprovalSignal: approvals.signal, stopCheck: gate.stopCheck,
      assertLocalEffectAdmission: gate.assertLocalEffectAdmission });
  };

  // The hooks are the host's: `markDraining()` signs discovery again, `endApprovalWaits()` ends the wallet session's approval waits,
  // `endUnstarted()`/`endIdle()` end connections that owe nothing, `servingWindow()` waits for the first idle moment or one request
  // deadline and sets the request gate, `setClosingGate()` sets it at once, `stopSweep()` stops the periodic sweep, `stopAccepting()`
  // stops the listener and returns the server's close, and `backgroundWork()` stops new provider steps and returns the wait for the
  // host's own work.
  const serve = ({ markDraining, endApprovalWaits, endUnstarted, endIdle, servingWindow, setClosingGate, stopSweep, stopAccepting, backgroundWork }) => {
    let drained = null, closed = null;
    /** `running` to `draining`; resolves once discovery is signed again, or rejects with its error. Later calls get the first promise. */
    const drain = () => {
      if (drained !== null) return drained;
      if (phase === 'closed') return Promise.resolve();
      phase = 'draining';
      approvals.abort();
      endUnstarted();
      drained = Promise.resolve().then(markDraining).then(() => {});
      return drained;
    };
    /**
     * Resolves true once the tracked requests settled (work they start included), false when `deadlineMs` passes first; never
     * rejects, closes nothing. Throws the deadline TypeError synchronously unless `deadlineMs` is a positive safe integer up to
     * MAX_DEADLINE_MS.
     */
    const idle = ({ deadlineMs } = {}) => {
      if (!isDeadlineMs(deadlineMs)) throw deadlineInvalid();
      const deadline = startDeadline(deadlineMs);
      return withinDeadline(ownership.settled(), deadline).then((outcome) => { deadline.cancel(); return !outcome.timedOut; });
    };
    // The writers, the requests, then the controller's release, within `deadline`; resolves { settled, cause }.
    const finish = async (deadline) => {
      endIdle();
      const writersSettled = await writers.settled(deadline);
      const requests = await withinDeadline(ownership.settled(), deadline);
      if (!writersSettled || requests.timedOut) return { settled: false, cause: notSettledBy([...writers.pending(), ...(requests.timedOut ? ['request'] : [])]) };
      const stopFailure = writers.failures().find((failure) => failure.name === 'stop');
      if (stopFailure !== undefined) return { settled: false, cause: stopFailure.cause };
      const released = await withinDeadline(ownership.release(), deadline);
      if (released.timedOut) return { settled: false, cause: notSettledBy(['closer', 'state-lock']) };
      return 'error' in released ? { settled: false, cause: released.error } : { settled: true };
    };
    const closeWithin = async (deadlineMs) => {
      // Before any await: an approval the operator has not answered ends, no new payment-evidence signature is made and the sweep stops.
      endApprovalWaits();
      // No new sweep starts once close is called, including while the serving window is open.
      stopSweep();
      const deadline = startDeadline(deadlineMs);
      try {
        const draining = drain();
        // A deadline close shuts the request gate and the effect gate in this same turn, before it waits for discovery or anything else.
        if (deadlineMs !== null) { setClosingGate(); gate.close(); }
        const window = deadlineMs === null ? servingWindow() : null;
        await withinDeadline(draining, deadline);
        if (window !== null) await window;
        writers.track('connections', stopAccepting());
        // Without a deadline the requests in progress finish with their real outcomes before the effect gate closes.
        if (deadlineMs === null) { await ownership.settled(); gate.close(); }
        enterClosed();
        writers.track('host-work', backgroundWork());
        return await finish(deadline);
      } finally { deadline.cancel(); }
    };
    /**
     * Closes once; a later call of either form gets the first outcome in its own form. `close()` keeps the serving window and the
     * requests' real outcomes, waits with no deadline and resolves undefined, or rejects with the cause. `close({ deadlineMs })`
     * skips both, closes the request gate and the effect gate inside the call, and resolves `{ settled: true }` or `{ settled: false, cause }` (a TimeoutError whose `pending` names what still
     * ran, a stop's own error or the controller's cleanup AggregateError); a malformed `deadlineMs` rejects the deadline TypeError.
     */
    const close = (options) => {
      const deadlineMs = options === undefined ? null : options?.deadlineMs;
      if (options !== undefined && !isDeadlineMs(deadlineMs)) return Promise.reject(deadlineInvalid());
      closed ??= closeWithin(deadlineMs).catch((cause) => ({ settled: false, cause }));
      if (options !== undefined) return closed.then(({ settled, cause }) => (settled ? { settled } : { settled, cause }));
      return closed.then(({ settled, cause }) => { if (!settled) throw cause; });
    };
    return Object.freeze({ drain, close, idle });
  };
  return Object.freeze({ own, phase: () => phase, markStartFailed: enterClosed, serve });
}
