// An approval held from before the caller's effect pass until that pass's one call uses it. A hold lives in memory only and
// writes nothing: the signer reservation keeps the durable approval request and id. Its states are `held` -> `taken` -> `ended`,
// or `held` -> `ended`, kept in a module WeakMap, so a copied object is not a hold.
import { sha256Hex } from '@kynesyslabs/dacs';
import { OperationError } from '../client-errors.mjs';
import { createHostStop } from '../host-stop.mjs';

/** The buyer's text of a refusal by the purchase approval. */
export const NOT_AUTHORIZED = 'the current purchase approval does not authorize this seller request';

/** Minimum time left before the earliest payment deadline to issue or sign a first payment. */
export const PAYMENT_SIGN_MIN_LEFT_MS = 2 * 60 * 1000;

/** Buyer-facing refusal text when less than PAYMENT_SIGN_MIN_LEFT_MS remains for a first payment. */
export function paymentSignTooShortMessage() {
  return `Less than ${PAYMENT_SIGN_MIN_LEFT_MS / 60000} minutes remain before the earliest applicable deadline for this payment.`;
}

const holds = new WeakMap();
const isGeneration = value => Number.isSafeInteger(value) && value >= 0;

/** Returns the milliseconds of a saved approval date, exactly as `Date.toISOString()` writes one. Throws OperationError approval_unreadable for any other value. */
export function approvalDate(value) {
  const ms = Date.parse(value);
  if (typeof value !== 'string' || !Number.isSafeInteger(ms) || new Date(ms).toISOString() !== value) {
    throw new OperationError('approval_unreadable', NOT_AUTHORIZED, undefined, { cause: value });
  }
  return ms;
}

/**
 * Reads `stopped()` once, synchronously. Returns when it answers false. Throws OperationError `writes_stopped` when it answers
 * true, `stop_check_invalid` for a promise (never awaited; its rejection is handled) or any other non-boolean, and
 * `stop_check_failed` with the thrown error as `cause` when it throws.
 */
export function assertNotStoppedNow(stopped) {
  createHostStop(() => stopped()).assert();
}

// submitAgreement requests the CREATE signature. The buyer requests the payment signature with wallet.request({ method: 'sendTransaction', ... }).
const CREATE_STATUS = 'agreement_pending', PAYMENT_STATUS = 'payment_handoff';
const PURCHASE_STATUSES = new Set([CREATE_STATUS, PAYMENT_STATUS, 'agreement_rejected', 'awaiting_approval', 'approved', 'broadcast_reported', 'payment_uncertain',
  'settled_verified', 'payment_failed', 'payment_mismatch', 'expired', 'terms_changed', 'superseded', 'cancelled']);

/**
 * Returns only when a purchase saved in `status` permits the signature: its payment when `payment` is true, else its Agreement CREATE.
 * Throws OperationError approval_scope_changed for another purchase status and approval_unreadable for a missing or unknown one.
 */
export function assertSigningStatus(status, payment) {
  if (status === (payment ? PAYMENT_STATUS : CREATE_STATUS)) return;
  throw new OperationError(PURCHASE_STATUSES.has(status) ? 'approval_scope_changed' : 'approval_unreadable', NOT_AUTHORIZED);
}

// The ledger's revocation count, or null when it throws or answers anything but a non-negative safe integer.
function readGeneration(revocationGeneration) {
  try { const generation = revocationGeneration(); return isGeneration(generation) ? generation : null; } catch { return null; }
}

/**
 * Returns a frozen hold `{approvalHash, requestText, revision(), release()}` for the exact approved `requestText`, carrying the
 * private `attempt`. It records `revocationGeneration()` once. `revision()` answers `approvalHash` while the hold is `held` or
 * `taken`, `stopped()` and `expired()` answer exactly false, and `revocationGeneration()` still answers the recorded count; otherwise
 * null. It never throws. Without `expired` the hold has no time limit. `release()` ends a hold still `held` and returns
 * `settle(attempt)`'s promise; a repeat returns that same promise, and a hold already `taken` or `ended` without a release resolves a
 * frozen `{ released: false }`. `settle` must never reject, so neither does `release()`.
 */
export function createApprovalHold({ requestText, attempt, stopped, revocationGeneration, expired = () => false, settle }) {
  const recorded = readGeneration(revocationGeneration), approvalHash = sha256Hex(requestText);
  const entry = { state: 'held', attempt, released: undefined };
  entry.current = () => {
    if (entry.state === 'ended' || recorded === null || readGeneration(revocationGeneration) !== recorded) return false;
    try { assertNotStoppedNow(stopped); return expired() === false; } catch { return false; }
  };
  const hold = Object.freeze({ approvalHash, requestText, revision: () => (entry.current() ? approvalHash : null),
    release() {
      if (entry.state === 'held') { entry.state = 'ended'; entry.released = settle(attempt); }
      return entry.released ?? Promise.resolve(Object.freeze({ released: false }));
    },
  });
  holds.set(hold, entry);
  return hold;
}

/**
 * Takes a hold for its one use. Returns its attempt and moves it to `taken` when it is `held`, current (`revision()` not null)
 * and `owns(attempt)` answers exactly true; a throw counts as false. Otherwise returns null and leaves the hold as it was, so
 * another composition's hold stays usable by its own adapter.
 */
export function takeApprovalHold(hold, owns) {
  const entry = holds.get(hold);
  if (entry?.state !== 'held' || !entry.current()) return null;
  let owned;
  try { owned = owns(entry.attempt) === true; } catch { return null; }
  if (!owned) return null;
  entry.state = 'taken';
  return entry.attempt;
}

/** Ends a hold whose call has settled: `revision()` answers null from now on and `release()` resolves `{ released: false }`. */
export function endApprovalHold(hold) {
  const entry = holds.get(hold);
  if (entry) entry.state = 'ended';
}
