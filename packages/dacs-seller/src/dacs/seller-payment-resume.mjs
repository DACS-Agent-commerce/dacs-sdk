// The seller sets a call's admission before payment work. Direct covers ordinary payment and recovery. Delegated covers
// commands and verified late reports, with a scope when resuming a kept CREATE. The journal saves the CREATE's origin.
// The admission authorizing the current call ends when the work settles.
import { AsyncLocalStorage } from 'node:async_hooks';
const admissions = new AsyncLocalStorage();
/** The refusal of a payment whose admission or scope does not match the call: session_scope_refused (403). */
export const paymentScopeRefused = () => Object.assign(new Error('the seller cannot admit this payment call for the requested job and CREATE scope'),
  { code: 'session_scope_refused', status: 403 });
// Inside a live admission of the same mode and job the work keeps it, so a nested call cannot drop a resume scope; another mode or
// job rejects session_scope_refused before any work.
function admitted(admission, work) {
  const current = admissions.getStore();
  if (current === undefined) return admissions.run(admission, work);
  if (current.mode !== admission.mode || current.jobId !== admission.jobId) return Promise.reject(paymentScopeRefused());
  return work();
}
/** Runs `work()` as the delegated payment of `jobId`, with `explicitResumeScope` null for a fresh payment or the frozen
 * `{ operationId, lane, hash }` of the retained CREATE the buyer resumes. Rejects session_scope_refused inside a live direct
 * admission or one of another job. */
export function withDelegatedPaymentCreate({ jobId, explicitResumeScope, recoverOnly }, work) {
  const scope = explicitResumeScope === null ? null : Object.freeze({ operationId: explicitResumeScope.operationId, lane: explicitResumeScope.lane, hash: explicitResumeScope.hash });
  return admitted(Object.freeze({ mode: 'delegated', jobId, explicitResumeScope: scope, ...(recoverOnly ? { recoverOnly: true } : {}) }), work);
}

/** Runs `work()` as the direct payment of `jobId`. Resolves or rejects as `work` does; rejects session_scope_refused inside a live
 * delegated admission or one of another job. */
export function withDirectPaymentCreate({ jobId }, work) { return admitted(Object.freeze({ mode: 'direct', jobId }), work); }
/** The admission of the call running now, frozen `{ mode, jobId }`, or null outside one. */
export function readPaymentCreateAdmission() { const current = admissions.getStore(); return current === undefined ? null : Object.freeze({ mode: current.mode, jobId: current.jobId }); }
/** The delegated admission of the call running now, frozen `{ jobId, explicitResumeScope }`, or null outside one. */
export function readDelegatedPaymentCreate() { const current = admissions.getStore(); return current?.mode === 'delegated' ? Object.freeze({ jobId: current.jobId, explicitResumeScope: current.explicitResumeScope }) : null; }

// The native anchor's job pass covers both a fresh Deliverable and an explicit resume.
const deliveryChecks = new AsyncLocalStorage();
const refusals = new WeakSet();
/** Runs `work` with `check`, the payment check asked right before a Deliverable is signed or sent (undefined for none). */
export function withDeliveryCheck(check, work) {
  return deliveryChecks.run(check && (async () => {
    try { await check(); }
    catch (error) { if (error !== null && typeof error === 'object') refusals.add(error); throw error; }
  }), work);
}
/** Whether that check refused: `error` or one of its first eight causes is its refusal. */
export function deliveryCheckRefused(error) {
  for (let link = error, depth = 0; link !== null && typeof link === 'object' && depth < 8; link = link.cause, depth += 1) if (refusals.has(link)) return true;
  return false;
}
export function deliveryCheck() { return deliveryChecks.getStore(); }
