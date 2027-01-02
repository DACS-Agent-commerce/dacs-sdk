import { deliveryCheck } from '../dacs/seller-payment-resume.mjs';
// The one way the seller's artifact anchor runs a wallet CREATE or its resend, and the seller's Listing, Vet and identity
// presentation signatures are made: the kit effect boundary's checks and fence first, then one effect pass of the wallet
// session whose steps are the boundary's own refresh, the host's stop check and the boundary's synchronous tail, with the
// job's current-authorization check last.
import { passContext } from '@kynesyslabs/dacs-client/node-wallet';
import { effectBoundaryBinding, effectPassRemainingMs, jobPassContext } from '../dacs/effect-boundary.mjs';
import { insideTalkedReadback } from '../dacs/negotiation/talked-readback.mjs';
import { isHostClosed } from '../host-effect-gate.mjs';
import { OperationError } from '../operations.mjs';
import { runCreateOperation } from './create-operation.mjs';

// The longest session pass the client accepts, in milliseconds.
const SESSION_PASS_MAX_MS = 10000;
// How many errors of a wallet request refusal's cause chain are searched for the host-closed reason: the wallet, its HTTP
// layer and the client boundary may each wrap the host's refusal.
const MAX_REFUSAL_CAUSE_DEPTH = 8;

// True when one of the first MAX_REFUSAL_CAUSE_DEPTH errors of `error`'s cause chain is host-closed.
function hasHostClosedCause(error) {
  let link = error;
  for (let depth = 0; depth < MAX_REFUSAL_CAUSE_DEPTH && link !== null && typeof link === 'object'; depth += 1, link = link.cause) {
    if (isHostClosed(link)) return true;
  }
  return false;
}
const SELLER_CREATE_KIND = 'seller-create';
// Every runCreate this module hands out: a signature site accepts only these, so its signer always runs behind the boundary's checks.
const issued = new WeakSet();
const issue = (runCreate) => { issued.add(runCreate); return runCreate; };

/** True when `value` is a runCreate that createSellerCreatePass or lateSellerCreatePass issued. Never throws. */
export const isSellerCreatePass = (value) => issued.has(value);

/**
 * Issues a runCreate for a holder that binds its pass later, such as the wallet-session port: each call asks `resolve()` for
 * the runCreate to use and runs it. Rejects with `resolve()`'s own error (before anything is read), with a TypeError when
 * `resolve()` answers a runCreate this module did not issue, or with that runCreate's own outcome.
 */
export function lateSellerCreatePass(resolve) {
  return issue(async (input, work) => {
    const runCreate = resolve();
    if (!issued.has(runCreate)) throw new TypeError('the late-bound runCreate must be one createSellerCreatePass issued');
    return runCreate(input, work);
  });
}

/**
 * Builds a job pass's current-authorization check from `held` (a job hold's check, such as the seller agent's
 * `heldFor(jobId)`, which returns true or throws its cause) and `revision` (`{ expected, current() }` for the lane's
 * retained revision, or null when the lane binds none). Returns a synchronous function that returns true, or throws:
 * the hold's own error, `job_not_held` for any other answer, `job_revision_expired` when `current()` answers null or
 * undefined, `job_revision_changed` when it answers anything but `expected`. Throws TypeError for a malformed input.
 */
export function currentAuthorizationFor({ held, revision }) {
  if (typeof held !== 'function') throw new TypeError('held must be a function');
  if (revision !== null && typeof revision?.current !== 'function') throw new TypeError('revision must be { expected, current() } or null');
  return () => {
    if (held() !== true) throw new OperationError('job_not_held', 'the job hold did not answer true');
    if (revision === null) return true;
    const current = revision.current();
    if (current === null || current === undefined) throw new OperationError('job_revision_expired', 'the job revision this write was bound to is gone');
    if (current !== revision.expected) throw new OperationError('job_revision_changed', 'the job revision changed after this write was bound to it');
    return true;
  };
}

/**
 * Builds `{ runCreate }` over the host's kit boundary (`effectBoundary`, from createEffectBoundary), the finalized wallet
 * `session`, the host's `stopped()` check, the session pass's `feeCeilingOs` and the port's wall `clock`.
 * `runCreate({ operationId, lane, operationClass, currentAuthorization, approvalRef, k1Rev, debitOs, resume, suspensionOf, resumesAfterStop, resumesUnsigned, addsNoRow }, work)`,
 * where `approvalRef` is the operator approval hold the artifact anchor's publish passes (approval-hold.mjs), or null for a write with no approval
 * (`resume`, an explicit resume's `{ operationId, requestHash | retainedHash, acknowledged }`, goes to jobPassContext; `suspensionOf`, other operation ids
 * whose suspension also refuses this pass, `resumesAfterStop`, true for a paid order's CREATE that a stop does not suspend, and `resumesUnsigned`, true for
 * one that no record shows as signed, whose suspension before a signature its next pass clears, go to the boundary's op; `addsNoRow` true says the pass
 * writes no wallet journal row):
 * 0. unless `addsNoRow`, takes the room of the pass from the session's `journalRoom` (when it has one) until the pass ends, and
 *    rejects `seller_wallet_journal_full`, before anything is signed, when the wallet journals have none for it;
 * 1. runs the boundary's `withFence` for a 'seller-create' operation stamped with the binding's pin version (a paid write
 *    when `debitOs` is given), under the job context of `operationClass` and `currentAuthorization`;
 * 2. inside it takes the session's connection fence and, with nothing awaited in between, reads the kit pass's remaining
 *    window: none left refuses `effect_pass_invalid` and `work` is never called; otherwise it opens a session pass whose
 *    deadline is that window (at most 10,000 ms) on `clock`;
 * 3. calls `work({ guardedSigner, signPass })` in the pass, where `guardedSigner(sign)` wraps a signer so that the
 *    boundary's stop check and synchronous tail run right before each signature, and `signPass(innerSign)` is the boundary's
 *    signPass on this pass: it resolves the bytes retained for the operation, or calls `innerSign()` once and retains them;
 * 4. releases the session fence, then the kit fence, on every outcome.
 * Resolves `work`'s answer. Rejects with the boundary's refusal, `effect_pass_invalid`, the session's own refusal or
 * `work`'s error, or a TypeError before the fence for a `resume` of another operation. Throws TypeError for a boundary createEffectBoundary did not make. The runCreate is issued
 * (isSellerCreatePass answers true for it). A stop the wallet refuses a request with inside the pass is recorded by the boundary
 * (recordClientStop) before the wallet's failed answer reaches `work`, unless the pass's latest final stop refused with the
 * host-closed reason or the refusal carries that reason within its first eight causes.
 * `runCreate.recordStoppedBeforePass({ operationId, cause })` is the boundary's method of that name: a caller that sees a stop
 * before it would start a pass queues that operation's suspension through it.
 */
export function createSellerCreatePass({ effectBoundary, session, stopped, feeCeilingOs, clock }) {
  const binding = effectBoundaryBinding(effectBoundary);
  if (binding === undefined) throw new TypeError('effectBoundary must come from createEffectBoundary');
  // The client's gate ignores what finalStop answers, so a stop must throw.
  const finalStop = async () => {
    const answer = await stopped();
    if (answer !== false) throw new OperationError(answer === true ? 'seller_stopped' : 'stop_check_invalid', 'the seller is stopping or its stop check did not answer false');
  };

  async function inSessionPass(held, { operationId, operationClass, currentAuthorization, approvalRef = null }, work) {
    const lease = await session.acquireConnectionFence();
    try {
      const remaining = effectPassRemainingMs(held);
      if (!(remaining > 0)) throw new OperationError('effect_pass_invalid', 'the kit pass window ended before the session fence was granted; nothing was signed or sent');
      const deadline = clock.now() + Math.min(remaining, SESSION_PASS_MAX_MS);
      // The boundary records a stop the final check refuses with as this pass's suspension, then rethrows it; a stop the wallet
      // itself refused a request with in this pass is recorded before that request's failed answer is returned. A host that is
      // closing gracefully suspends nothing: after this pass's latest final stop refused with the host-closed reason, or when the
      // request's refusal carries that reason within MAX_REFUSAL_CAUSE_DEPTH causes, the request's refusal is not recorded.
      let closedAtFinalStop = false;
      const checkFinalStop = async () => {
        const check = deliveryCheck();
        if (check) await check();
        return finalStop().then(() => { closedAtFinalStop = false; }, (refusal) => {
          closedAtFinalStop = isHostClosed(refusal);
          return effectBoundary.recordFinalStop(held, refusal);
        });
      };
      const handle = session.effectPass({ fence: lease, deadline, refreshAuthority: () => effectBoundary.refresh(held),
        finalStop: checkFinalStop, synchronousChecks: [() => effectBoundary.checkNow(held)], feeCeilingOs, context: passContext({ operationClass, operationId, currentAuthorization, talked: insideTalkedReadback }),
        onRequestRefusal: (error) => (closedAtFinalStop || hasHostClosedCause(error) ? undefined : effectBoundary.recordClientStop(held, error)) });
      const guardedSigner = (sign) => {
        const signer = effectBoundary.signerFor(held, { sign });
        return (message) => signer.sign(message);
      };
      const signPass = (innerSign) => effectBoundary.signPass(held, innerSign).then(({ bytes }) => bytes);
      // An approval asked inside the pass belongs to this operation and may wait only for what is left of the pass.
      const operation = { operationId, operationClass, currentAuthorization, approvalRef, askWindowMs: () => deadline - clock.now() };
      return await session.runInEffectPass(handle, () => runCreateOperation(operation, () => work({ guardedSigner, signPass })));
    } finally { lease.release(); }
  }

  async function runCreate(input, work) {
    const { operationId, lane, operationClass, currentAuthorization, approvalRef = null, k1Rev = null, debitOs = null, resume = null, suspensionOf, resumesAfterStop = false, resumesUnsigned = false, addsNoRow = false } = input;
    if (resume !== null && resume?.operationId !== operationId) throw new TypeError('an explicit resume names another operation than this pass');
    const op = { operationId, lane, kind: SELLER_CREATE_KIND, paidWrite: debitOs !== null, debitOs, approvalRef, k1Rev, pinVersion: binding.profile.pinVersion, suspensionOf, resumesAfterStop, resumesUnsigned };
    const giveBack = addsNoRow ? undefined : session.journalRoom?.takePass({ operationId, suspensionOf });
    try { return await effectBoundary.withFence(op, (held) => inSessionPass(held, input, work), { context: jobPassContext(operationClass, currentAuthorization, resume) }); }
    finally { giveBack?.(); }
  }
  runCreate.recordStoppedBeforePass = (stop) => effectBoundary.recordStoppedBeforePass(stop);
  return Object.freeze({ runCreate: issue(runCreate) });
}
