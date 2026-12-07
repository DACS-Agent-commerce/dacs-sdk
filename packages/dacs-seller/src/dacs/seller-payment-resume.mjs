// Which seller entry admitted the Deliverable CREATE of the payment running now, kept for one call only. The seller agent sets it
// before it enters its payment work: `direct` for the ordinary payment route and the seller's own recovery, `delegated` for a payment
// command of a delegated session, with the buyer's explicit resume scope of that one command (null for a fresh payment). The
// Deliverable wallet journal reads it before it signs or sends. It is never read from a request, a header or a delivery caller, never
// stored, and ends when the call's work settles, on success, error or cancellation; a later call starts with none.
import { AsyncLocalStorage } from 'node:async_hooks';

const admissions = new AsyncLocalStorage();

/** The refusal of a payment whose admission is absent or names another mode or job: session_scope_refused (403). */
export const paymentScopeRefused = () => Object.assign(new Error('the payment was not admitted for this job by the seller entry that runs it; nothing was signed or sent'),
  { code: 'session_scope_refused', status: 403 });

// Runs `work` under `admission`. Inside a live admission of the same mode and job the work keeps that admission, so a nested call
// cannot drop a resume scope; another mode or job rejects session_scope_refused before any work.
function admitted(admission, work) {
  const current = admissions.getStore();
  if (current === undefined) return admissions.run(admission, work);
  if (current.mode !== admission.mode || current.jobId !== admission.jobId) return Promise.reject(paymentScopeRefused());
  return work();
}

/**
 * Runs `work()` as the delegated payment of `jobId`, with `explicitResumeScope` null for a fresh payment or the frozen
 * `{ operationId, lane, hash }` of the retained CREATE the buyer resumes. Resolves or rejects as `work` does; rejects
 * session_scope_refused inside a live direct admission or one of another job.
 */
export function withDelegatedPaymentCreate({ jobId, explicitResumeScope }, work) {
  const scope = explicitResumeScope === null ? null
    : Object.freeze({ operationId: explicitResumeScope.operationId, lane: explicitResumeScope.lane, hash: explicitResumeScope.hash });
  return admitted(Object.freeze({ mode: 'delegated', jobId, explicitResumeScope: scope }), work);
}

/** Runs `work()` as the direct payment of `jobId`. Resolves or rejects as `work` does; rejects session_scope_refused inside a live
 * delegated admission or one of another job. */
export function withDirectPaymentCreate({ jobId }, work) {
  return admitted(Object.freeze({ mode: 'direct', jobId }), work);
}

/** The admission of the call running now, frozen `{ mode, jobId }`, or null outside one. */
export function readPaymentCreateAdmission() {
  const current = admissions.getStore();
  return current === undefined ? null : Object.freeze({ mode: current.mode, jobId: current.jobId });
}

/** The delegated admission of the call running now, frozen `{ jobId, explicitResumeScope }`, or null outside one. */
export function readDelegatedPaymentCreate() {
  const current = admissions.getStore();
  return current?.mode === 'delegated' ? Object.freeze({ jobId: current.jobId, explicitResumeScope: current.explicitResumeScope }) : null;
}
