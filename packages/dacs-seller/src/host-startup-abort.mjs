// A seller host start that its caller cancels. The caller's `signal` aborts the start: the request gate and the effect gate close
// at once, the host enters `closed`, and every awaited startup step rejects, so the start activates nothing after it. A step's own
// work still runs to its end, and what it opens is owned before the step counts as settled. The state lock is released only once
// every step, registered stop and request settled within `abortDeadlineMs`; otherwise it stays held until the process ends.
import { hostStartUnsettled } from './dacs/host-ownership.mjs';
import { isDeadlineMs, startDeadline } from './host-owned-work.mjs';

const LOCK_STEP = 'lock';
const STATE_LOCK = 'state-lock';

const startAborted = (reason) => Object.assign(new Error('host_start_aborted', { cause: reason }), { code: 'host_start_aborted' });

/**
 * Admits startSellerHost's `signal` and `abortDeadlineMs` and watches `signal` for one start. Returns `{ attach, step, aborted, settle, done }`:
 * - `attach({ gate, phases, writers, setClosingGate })` takes the start's effect gate, phases, owned work and request-gate setter,
 *   before the lock. From then on an abort sets the request gate and closes the effect gate synchronously, calls
 *   `phases.abortForStartup()` and starts the abort deadline.
 * - `step(name, promise, own)` tracks `promise` in the owned work under `name`, calls `own(value)` once it resolves (also after an
 *   abort), and returns a promise of its value that rejects at once when the start is aborted. A step counts as settled only once
 *   `own` returned, so what it opened is owned first.
 * - `aborted()` is whether the signal aborted the start.
 * - `settle()` waits, within the abort deadline, for `phases.finish`, and returns the error to throw: `host_start_aborted` when
 *   everything settled and was released, else hostStartUnsettled's AggregateError (code `host_start_unsettled`) whose `cause` is
 *   the `host_start_aborted` error, `errors` the cleanup's causes and `pending` what is still held, ending in `state-lock` once
 *   the lock was taken; that lock stays held, and the caller owns ending the process.
 * - `done()` removes the abort listener and cancels a deadline that has not fired; a later abort changes nothing.
 * `host_start_aborted` is an Error with that code and the signal's reason as `cause`. Throws a TypeError when `signal` is not an
 * AbortSignal, when `abortDeadlineMs` comes without `signal` or is not, with it, a positive safe integer up to MAX_DEADLINE_MS;
 * throws `host_start_aborted` when `signal` is already aborted.
 */
export function watchStartupAbort({ signal, abortDeadlineMs }) {
  if (signal !== undefined && !(signal instanceof AbortSignal)) throw new TypeError('signal must be an AbortSignal');
  if (signal === undefined && abortDeadlineMs !== undefined) throw new TypeError('abortDeadlineMs is taken only with signal');
  if (signal !== undefined && !isDeadlineMs(abortDeadlineMs)) throw new TypeError('abortDeadlineMs must be a positive integer number of milliseconds');
  if (signal?.aborted) throw startAborted(signal.reason);
  let parts = null, abortError = null, lockOwned = false, deadline = startDeadline(null), rejectSteps;
  const abortedSteps = new Promise((resolve, reject) => { rejectSteps = reject; });
  abortedSteps.catch(() => {});
  const onAbort = () => {
    abortError = startAborted(signal.reason);
    parts.setClosingGate();
    parts.gate.close();
    parts.phases.abortForStartup();
    deadline = startDeadline(abortDeadlineMs);
    rejectSteps(abortError);
  };
  const attach = (startParts) => {
    parts = startParts;
    signal?.addEventListener('abort', onAbort, { once: true });
  };
  const step = (name, promise, own = () => {}) => {
    const completion = Promise.resolve(promise).then((value) => {
      if (name === LOCK_STEP) lockOwned = true;
      own(value);
      return value;
    });
    parts.writers.track(name, completion);
    return Promise.race([completion, abortedSteps]);
  };
  const settle = async () => {
    const outcome = await parts.phases.finish(deadline);
    if (outcome.settled) return abortError;
    const { cause, pending } = outcome;
    const held = lockOwned && pending.at(-1) !== STATE_LOCK ? [...pending, STATE_LOCK] : pending;
    // The controller's failed release carries its own errors beside the pending list finish returned; any other cause is one error.
    const errors = cause instanceof AggregateError && cause.pending === pending ? cause.errors : [cause];
    return hostStartUnsettled(abortError, { errors, pending: Object.freeze([...held]) });
  };
  const done = () => {
    signal?.removeEventListener('abort', onAbort);
    deadline.cancel();
  };
  return Object.freeze({ attach, step, aborted: () => abortError !== null, settle, done });
}
