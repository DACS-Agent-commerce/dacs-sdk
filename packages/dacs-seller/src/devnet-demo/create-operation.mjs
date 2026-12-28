// The operation a seller approval ask belongs to, carried in the async scope of the wallet call that asks. The artifact anchor
// asks ahead of its create pass inside runAheadOperation, and the wallet's decision runs inside runAheadApproval, which adds the
// ask's end signal and the request's own signing check; a create pass runs its work inside runCreateOperation. The approval
// channel reads the operation's view to know whether its ask may still be answered.
import { AsyncLocalStorage } from 'node:async_hooks';

const operations = new AsyncLocalStorage();
const askLimits = new AsyncLocalStorage();
const AHEAD_ASK_WINDOW = () => Infinity;

// Runs `work()` with `operation` as the current one. Its view runs the checks in the async context of this call, so a job's
// check sees its own job scope also when the channel polls later, and a job scope that has ended stays ended.
function enter(operation, work) {
  const { operationId, operationClass, currentAuthorization, approvalRef = null, askWindowMs = askLimits.getStore() ?? AHEAD_ASK_WINDOW, signals = [], authorize = null } = operation;
  const ended = new AbortController(), inCallerContext = AsyncLocalStorage.snapshot();
  const current = () => currentAuthorization() === true && (authorize === null || authorize() === true) && (approvalRef === null || approvalRef.revision() !== null);
  const isOpen = () => {
    if (ended.signal.aborted || signals.some((signal) => signal?.aborted)) return false;
    try { return inCallerContext(current) === true; } catch { return false; }
  };
  const view = Object.freeze({ operationId, operationClass, isOpen, askWindowMs: () => askWindowMs(), endAsk: (detail) => ended.abort(detail) });
  return operations.run({ operationId, operationClass, currentAuthorization, approvalRef, askWindowMs, signals, authorize, view }, work);
}

/**
 * Runs `work()` with `askWindowMs()`, the milliseconds an ask may still stay open, as the limit of every ask made ahead of a pass in
 * it that names no window of its own. A create pass keeps its own window. Returns what `work()` returns.
 */
export const runWithAskLimit = (askWindowMs, work) => askLimits.run(askWindowMs, work);

/**
 * Runs `work()` as an ask made ahead of a create pass for `{ operationId, operationClass, currentAuthorization, askWindowMs }`: no
 * approval hold yet and no pass window. Its ask may stay open for `askWindowMs()` when given, else for the window runWithAskLimit set
 * around it, else without a limit of its own. Returns what `work()` returns.
 */
export const runAheadOperation = ({ operationId, operationClass, currentAuthorization, askWindowMs }, work) => enter({ operationId, operationClass, currentAuthorization, askWindowMs }, work);

/**
 * Runs `work()` in the current operation's scope extended with `signal` (an ask ends when it aborts) and `authorize`, an optional
 * synchronous check that must answer true. Outside any operation `work()` runs with none, so its ask is refused unasked.
 * Returns what `work()` returns.
 */
export function runAheadApproval({ signal, authorize }, work) {
  const current = operations.getStore();
  if (current === undefined) return work();
  return enter({ ...current, signals: [...current.signals, signal], authorize: authorize ?? current.authorize }, work);
}

/**
 * Runs `work()` inside a create pass for `{ operationId, operationClass, currentAuthorization, approvalRef, askWindowMs }`, where
 * `approvalRef` is the pass's approval hold or null and `askWindowMs()` the milliseconds left in the pass. Returns what `work()` returns.
 */
export const runCreateOperation = ({ operationId, operationClass, currentAuthorization, approvalRef, askWindowMs }, work) =>
  enter({ operationId, operationClass, currentAuthorization, approvalRef, askWindowMs }, work);

/**
 * Returns the current operation's frozen view `{ operationId, operationClass, isOpen(), askWindowMs(), endAsk(detail) }`, or null
 * outside every operation. `isOpen()` is true only while no end signal has aborted, `endAsk` has not run, the current
 * authorization (and any signing check) answers exactly true and any approval hold's revision is not null; a throw is false.
 * `askWindowMs()` is the window its ask was given (runAheadOperation, runCreateOperation). `endAsk(detail)` closes the view, once.
 */
export const currentCreateOperation = () => operations.getStore()?.view ?? null;
