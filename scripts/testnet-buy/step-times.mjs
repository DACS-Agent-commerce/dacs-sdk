// The step-by-step part of a private run: which steps a run may stop after, the stop itself, and the saved record of the time each step
// took. The record is one JSON line per step in a file beside the state directory, so it spans every start of the same purchase.
import { closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync, writeSync } from 'node:fs';
import { readEvidence, stampEvidence } from '@kynesyslabs/dacs/rig';

const FORMAT = 'dacs-private-buy-step/v1';
const TIMES_MAX_BYTES = 1_048_576;
const refusal = (code, message, options) => Object.assign(new Error(message, options), { code });

/** STEP_ORDER is every step the driver records for one purchase, in order. */
export const STEP_ORDER = Object.freeze(['seller-start', 'seller-ready', 'listing-verify', 'price-check', 'discovery-verify', 'prepare',
  'agreement-begin-request', 'agreement-begin-accept', 'agreement-identity', 'agreement-delegation', 'agreement-identity-accept',
  'agreement-context-accept', 'agreement-plan', 'agreement-submit', 'payment-approval', 'payment-handoff', 'payment-report', 'verify-deal-poll']);

// The approval hands the payment out. A run that ends there cannot prove afterwards that nothing was sent, and would never pay.
const NO_STOP = new Set(['seller-start', 'payment-approval']);

/** STOP_STEPS is every step a run may stop after. */
export const STOP_STEPS = Object.freeze(STEP_ORDER.filter((step) => !NO_STOP.has(step)));

const rank = (step) => STEP_ORDER.indexOf(step);
// The last step a saved status proves, for a run that ended before its own line was written.
const STATUS_STEP = Object.freeze({ awaiting_approval: 'agreement-submit', approved: 'payment-approval', payment_handoff: 'payment-approval',
  payment_uncertain: 'payment-approval', broadcast_reported: 'payment-handoff', settled_verified: 'payment-report' });

/**
 * assertStopAhead({ stopAfter, times, status }) refuses a stop that this purchase has already passed, before anything opens: such a run
 * would go on to a later step, up to the payment. `times` are the saved lines and `status` the saved purchase status, or null.
 */
export function assertStopAhead({ stopAfter, times, status }) {
  if (!STOP_STEPS.includes(stopAfter)) throw refusal('stop_step_unknown', `a run can stop after one of: ${STOP_STEPS.join(', ')}`);
  // Each start repeats the steps before `prepare`, so only the later ones can be passed.
  const done = Math.max(-1, rank(STATUS_STEP[status]), ...times.filter(({ step, outcome }) => outcome === 'ok' && rank(step) >= rank('prepare')).map(({ step }) => rank(step)));
  if (done >= rank('prepare') && rank(stopAfter) <= done) throw refusal('stop_step_passed', `this purchase already passed ${stopAfter}; choose a later step`);
}

/** stopAfterStep({ record, latch, stopAfter }) stops the run once `record` holds `stopAfter`, or any later step, as done. */
export function stopAfterStep({ record, latch, stopAfter }) {
  const { step: write } = record;
  record.step = (step, outcome, ...codes) => {
    write(step, outcome, ...codes);
    if (outcome === 'ok' && rank(step) >= rank(stopAfter)) latch.stop('operator-interrupt');
  };
}

function openTimes(path, flags) {
  const fd = openSync(path, flags | constants.O_NOFOLLOW, 0o600);
  const info = fstatSync(fd);
  if (info.isFile() && (info.mode & 0o077) === 0 && info.size <= TIMES_MAX_BYTES) return fd;
  closeSync(fd);
  throw refusal('step_times_invalid', 'the step time file is not a small regular file readable by its owner only');
}

/** readStepTimes(path) returns the saved lines of this network, or an empty list without a file. Throws Error `step_times_invalid`. */
export function readStepTimes(path) {
  let fd;
  try { fd = openTimes(path, constants.O_RDONLY); } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error.code === 'step_times_invalid' ? error : refusal('step_times_invalid', 'the step time file cannot be read', { cause: error });
  }
  try {
    return readFileSync(fd, 'utf8').split('\n').filter(Boolean).map((line) => {
      const { format, step, outcome, ms } = readEvidence(JSON.parse(line));
      if (format !== FORMAT || typeof step !== 'string' || !Number.isSafeInteger(ms)) throw new TypeError('unexpected line');
      return { step, outcome, ms };
    });
  } catch (cause) { throw refusal('step_times_invalid', 'the step time file holds a line of another network or format', { cause }); }
  finally { closeSync(fd); }
}

/**
 * timeSteps({ record, path, clock, wallNow }) saves one line for every step `record` receives: the time since the step before it, or
 * since this start for the first one. The time includes the wait for a typed approval. Returns `close()`.
 */
export function timeSteps({ record, path, clock, wallNow }) {
  const fd = openTimes(path, constants.O_CREAT | constants.O_WRONLY | constants.O_APPEND);
  const { step: write } = record;
  let last = clock.now();
  record.step = (step, outcome, code, causeCode) => {
    const at = clock.now(), ms = Math.round(at - last);
    last = at;
    write(step, outcome, code, causeCode);
    // The saved code has the result record's own shape; a longer or free text never reaches the file.
    const saved = typeof code === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(code) ? { code } : {};
    writeSync(fd, `${JSON.stringify(stampEvidence({ format: FORMAT, purchaseId: record.purchaseId, step, outcome, ...saved, ms,
      endedAt: new Date(wallNow()).toISOString() }))}\n`);
    fsyncSync(fd);
  };
  return () => closeSync(fd);
}
