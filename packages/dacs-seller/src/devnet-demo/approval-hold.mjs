// An operator approval taken before a seller CREATE's effect pass, held in memory until that pass's one request uses it.
// The hold is never stored and never handed to another publication. Its states are held, then taken (the pass's request
// took it), then ended; or held, then ended (released unused). The kit effect boundary reads its revision as the pass's
// approvalRef, so a hold that is used up, released or stopped refuses the signature in the pass's final synchronous run.
// This is the kit's own hold: the client's payment-evidence approval keeps a hold of its own, with other refusal codes.
import { sha256Hex } from '@kynesyslabs/dacs';
import { OperationError } from '../operations.mjs';

const HELD = 'held', TAKEN = 'taken', ENDED = 'ended';
// Each hold's state and approval attempt. A copied object is not a hold: it has no entry here.
const holds = new WeakMap();

// One synchronous read of the stop check: true or false, or null for any other answer, a throw or a promise (which is
// dropped with a no-op catch, so it is never left unhandled).
function readStop(stopped) {
  let answer;
  try { answer = stopped(); } catch { return null; }
  if (typeof answer?.then === 'function') answer.then(undefined, () => {});
  return typeof answer === 'boolean' ? answer : null;
}

/**
 * Reads `stopped()` once, synchronously. Returns when it answers false. Throws OperationError `seller_stopped` when it
 * answers true, and `stop_check_invalid` for any other answer (a promise, a non-boolean or a throw).
 */
export function assertNotStoppedNow(stopped) {
  const answer = readStop(stopped);
  if (answer === false) return;
  if (answer === true) throw new OperationError('seller_stopped', 'the seller is stopping; nothing was asked, signed or sent');
  throw new OperationError('stop_check_invalid', 'the stop check must answer true or false synchronously; nothing was asked, signed or sent');
}

/**
 * Holds an accepted approval of the exact request text `requestText`, decided in the approval `attempt`. `stopped` is the
 * wallet's synchronous stop check, `settle(attempt)` settles the attempt's accepted requests (released, as nothing was
 * sent) and `settleSent(attempt, result)` settles them for a pass that sent, from that pass's wallet-shaped result (spent when it
 * proves inclusion, otherwise still held); both never reject. Returns a frozen hold
 * `{ approvalHash, requestText, revision(), keyReached(), release(), finish(result) }`:
 * - `approvalHash` is the sha256 hex of `requestText`, the hash the approval ledger records for those bytes;
 * - `revision()` answers `approvalHash` while the hold is held or taken and current, and `stopped()` answers exactly false, otherwise
 *   null; it never throws;
 * - `keyReached()` answers whether the key may have signed these bytes: the wallet passed its last check before the key, and the gate does
 *   not say of every such signature that it was refused without the key call;
 * - `release()` ends a hold that is still held and resolves `settle(attempt)`'s promise; it resolves at once for a hold
 *   already taken or ended, and never rejects;
 * - `finish(result)` ends a hold that is still held, for a pass that sent without taking it, and resolves `settleSent(attempt,
 *   result)`'s promise; it resolves at once for a hold already taken or ended, and never rejects.
 */
export function createApprovalHold({ requestText, attempt, stopped, settle, settleSent }) {
  const approvalHash = sha256Hex(requestText);
  const hold = Object.freeze({
    approvalHash,
    requestText,
    revision: () => {
      if (holds.get(hold).stage === ENDED || readStop(stopped) !== false) return null;
      try { return attempt.expired?.() ? null : approvalHash; } catch { return null; }
    },
    keyReached: () => attempt.signing === true && !(attempt.keyChecks?.length > 0 && attempt.keyChecks.every(keyUnused => keyUnused?.() === true)),
    release: async () => {
      const state = holds.get(hold);
      if (state.stage !== HELD) return;
      state.stage = ENDED;
      await settle(state.attempt);
    },
    finish: async (result) => {
      const state = holds.get(hold);
      if (state.stage !== HELD) return;
      state.stage = ENDED;
      await settleSent(state.attempt, result);
    },
  });
  holds.set(hold, { stage: HELD, attempt });
  return hold;
}

/**
 * Takes `hold` for the one request that uses it: a hold that is held and current (its revision is not null) moves to taken
 * and its approval attempt is returned. Returns null for a hold that is taken, ended, stopped, or not a hold.
 */
export function takeApprovalHold(hold) {
  const state = holds.get(hold);
  if (state?.stage !== HELD || hold.revision() === null) return null;
  state.stage = TAKEN;
  return state.attempt;
}

/** Ends `hold` once the request that took it has settled; a later release() does nothing. Never throws. */
export function endApprovalHold(hold) {
  const state = holds.get(hold);
  if (state !== undefined) state.stage = ENDED;
}
