// The host's entry for the operator's abort of one job: compensation trigger `d` of the context admission transaction.
import { OperationError } from '../operations.mjs';

// The admission row states in which the job can start no context write: final, or fenced while compensation finishes.
const ENDED_STATES = Object.freeze(['aborted', 'settled', 'compensating']);

/**
 * Returns `requestAdmissionCompensation(jobId, { trigger: 'operator-abort' })` over the host's context admission transaction
 * `admission`. It awaits `admission.compensate(jobId, 'd')`, which is idempotent, then resolves frozen `{ code }` from the job's
 * row: `unknown_job` when there is none, else `aborted`, `settled` or `compensating`, the state compensation left. Each code
 * means the job can start no context write. Rejects with compensate's own error (a TypeError for a job id that is not canonical,
 * the guard's error while the kit's operation guard is off), and with OperationError `operator_abort_pending` when the row is
 * still live after the call.
 */
export function createOperatorAbort(admission) {
  return async function requestAdmissionCompensation(jobId) {
    await admission.compensate(jobId, 'd');
    const row = admission.admissionRecord(jobId);
    if (row === null) return Object.freeze({ code: 'unknown_job' });
    if (ENDED_STATES.includes(row.state)) return Object.freeze({ code: row.state });
    throw new OperationError('operator_abort_pending', `the admission of job ${jobId} is still ${row.state} after its compensation`);
  };
}
