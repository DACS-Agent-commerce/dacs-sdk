// The seller's exact approval prompt on an interactive terminal. Each input stream has one ask source for the life of the process:
// one line reader and one first-in, first-out queue of asks. Only the ask at the head of the queue is displayed, and only a whole
// line read after it was displayed answers it: `APPROVE <its approvalHash>` approves it and any other line declines it. A line read
// while no ask is displayed is discarded, so a line typed ahead never decides a later ask, also one with the same hash. An ask
// bound to a create operation ends undecided once that operation closes or the ask's deadline passes. An input that ends, fails
// or closes ends every ask undecided and closes its source for the rest of the process.
import { createInterface } from 'node:readline';
import { APPROVAL_ASK_MAX_LIFETIME_MS, APPROVAL_POLL_INTERVAL_MS, SYSTEM_CLOCK, UNREF_TIMER } from '../cli/approval-files.mjs';
import { sellerDiagnostic } from '../seller-diagnostics.mjs';
import { operatorClosingError } from './operator-approval.mjs';

// Each input stream's ask source: `{ input, output, queue, reader, primed, closed, cause }`; `primed` is false from the end of
// the displayed ask until the next turn, while lines are discarded.
const sources = new WeakMap();

/** Whether `input` and `output` are both interactive terminals, so an ask can be shown and answered there. */
export const terminalApprovalAvailable = ({ input, output }) => input?.isTTY === true && output?.isTTY === true;

const sourceOf = (input, output) => {
  if (!sources.has(input)) sources.set(input, { input, output, queue: [], reader: null, primed: false, closed: false, cause: undefined });
  return sources.get(input);
};

// Why a waiting ask must end now, or null while it may still be answered: its deadline first, then its operation. An ask with no
// operation has neither.
function endingOf(ask) {
  if (ask.operation === null) return null;
  if (ask.clock.monotonic() >= ask.deadline) return 'approval_ask_expired';
  return ask.operation.isOpen() ? null : 'operation_closed';
}

// Takes `ask` off the queue once and settles it with `settle()`. The next ask is displayed when the head ended, and the input stops
// holding the process open once no ask waits.
function finish(source, ask, settle) {
  const at = source.queue.indexOf(ask);
  if (at === -1) return;
  source.queue.splice(at, 1);
  ask.cancelPoll();
  ask.signal?.removeEventListener('abort', ask.onAbort);
  settle();
  if (at === 0) showNextTurn(source);
  if (source.queue.length === 0) source.input.unref?.();
}
const endUndecided = (source, ask, detail, cause) => finish(source, ask, () => ask.reject(operatorClosingError(detail, cause)));

// Displays the head ask only after the input has had a full turn of the event loop to deliver what it already holds, so a line
// read by then (typed ahead, or sent together with the last answer) finds no displayed ask and is discarded.
function showNextTurn(source) {
  source.primed = false;
  setImmediate(() => setImmediate(() => { source.primed = true; showHead(source); }));
}

// Displays the ask at the head of the queue: its notice, the exact `{ approvalHash, request }` JSON, then the question. An ask
// that may no longer be answered is ended undecided instead, and the next one is taken.
function showHead(source) {
  const ask = source.queue[0];
  if (!source.primed || ask === undefined || ask.shown) return;
  const ending = endingOf(ask);
  if (ending !== null) { endUndecided(source, ask, ending); return; }
  ask.shown = true;
  if (ask.notice) source.output.write(`${ask.notice}\n`);
  source.output.write(`${JSON.stringify({ approvalHash: ask.approvalHash, request: ask.request })}\n`);
  source.reader.setPrompt(`Type APPROVE ${ask.approvalHash} to authorize this exact seller transaction: `);
  source.reader.prompt();
}

// One whole line read from the input: the answer of the displayed ask, checked again in the same synchronous step, or discarded.
function answer(source, line) {
  const ask = source.queue[0];
  if (ask === undefined || !ask.shown) return;
  const ending = endingOf(ask);
  if (ending !== null) { endUndecided(source, ask, ending); return; }
  finish(source, ask, () => ask.resolve(line === `APPROVE ${ask.approvalHash}`));
}

// Closes the source once, for the rest of the process: one diagnostic, and every waiting ask ends undecided.
function closeSource(source, cause) {
  if (source.closed) return;
  source.closed = true;
  source.cause = cause;
  source.output.write(`seller-approvals: ${JSON.stringify(sellerDiagnostic('approval_terminal_closed'))}\n`);
  for (const ask of [...source.queue]) endUndecided(source, ask, 'stopped', cause);
  source.reader.close();
}

function openReader(source) {
  source.reader = createInterface({ input: source.input, output: source.output });
  source.reader.on('line', (line) => answer(source, line));
  // Ctrl-C at the prompt stops the process as it would without one: the process's own SIGINT handler runs.
  source.reader.on('SIGINT', () => process.kill(process.pid, 'SIGINT'));
  source.reader.on('close', () => closeSource(source));
  source.reader.on('error', (cause) => closeSource(source, cause));
  source.input.on('close', () => closeSource(source));
  showNextTurn(source);
}

/**
 * Asks the operator on the terminal `input` and `output` (in production `process.stdin` and `process.stderr`) to approve one
 * exact seller write: `notice` (when given), the JSON of `{ approvalHash, request }`, then the question. Asks wait in one queue per
 * input and are displayed one at a time. Resolves true for the line `APPROVE <approvalHash>` and false for any other whole line,
 * each read after the ask was displayed. `operation` (a create operation's view) gives the ask its deadline, set now:
 * APPROVAL_ASK_MAX_LIFETIME_MS at most and one APPROVAL_POLL_INTERVAL_MS before the end of `operation.askWindowMs()`. The ask is
 * checked at each `timer.every(APPROVAL_POLL_INTERVAL_MS, run)` tick, before it is displayed and before an answer is taken.
 * `clock` is `{ wall, monotonic }`; both default to the system's. Every other ending rejects operatorClosingError, undecided:
 * `approval_ask_expired` for a passed deadline, `operation_closed` for a closed operation, and `stopped` when `signal` aborts or
 * the input ends, fails or closes (its error as cause), or did before this ask.
 */
export function askTerminalApproval({ approvalHash, request, notice, operation = null, signal = null, input, output, clock = SYSTEM_CLOCK, timer = UNREF_TIMER }) {
  const source = sourceOf(input, output);
  if (source.closed) return Promise.reject(operatorClosingError('stopped', source.cause));
  if (signal?.aborted) return Promise.reject(operatorClosingError('stopped'));
  const lifetime = operation === null ? Infinity : Math.min(APPROVAL_ASK_MAX_LIFETIME_MS, operation.askWindowMs() - APPROVAL_POLL_INTERVAL_MS);
  if (!(lifetime > 0)) return Promise.reject(operatorClosingError('approval_ask_expired'));
  return new Promise((resolve, reject) => {
    const ask = { approvalHash, request, notice, operation, signal, clock, deadline: clock.monotonic() + lifetime, resolve, reject, shown: false, cancelPoll: () => {} };
    const ending = endingOf(ask);
    if (ending !== null) { reject(operatorClosingError(ending)); return; }
    ask.onAbort = () => endUndecided(source, ask, 'stopped');
    signal?.addEventListener('abort', ask.onAbort, { once: true });
    if (operation !== null) ask.cancelPoll = timer.every(APPROVAL_POLL_INTERVAL_MS, () => { const late = endingOf(ask); if (late !== null) endUndecided(source, ask, late); });
    source.queue.push(ask);
    source.input.ref?.();
    if (source.reader === null) openReader(source); else showHead(source);
  });
}
