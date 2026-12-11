// The public retirement entry over a delegated custody: one known job's report, with the ordered refusals a stopped host
// and an unknown or malformed job need. It reads no buyer status, journal or node and deletes no key.
import { isCanonicalJobId } from '@kynesyslabs/dacs';
import { readStopPredicate } from '../kill-switch.mjs';
import { SellerTransportError } from './seller-transport-auth.mjs';

/**
 * Returns `retireNow(jobId)`, the host's report entry over `custody`, the handle `openDelegatedCustody` returned. For a
 * known job it returns the frozen `{ jobId, code, at, revision }` from `custody.internals.reportRetirement(jobId, now())`,
 * keeping the key row, its status, generation and revision; an intact row reports that the proof is unavailable, and one
 * that does not open reports the retirement failed. It throws SellerTransportError `seller_session_request_invalid` (400)
 * for a non-string or non-canonical id, `seller_stopped` (503) when `closing()` or `stopped()` holds, and
 * `seller_session_unknown_job` (404) when the job has no row. None of those refusals writes a report.
 */
export function createDelegatedRetireNow({ custody, closing, stopped, now }) {
  return (jobId) => {
    if (typeof jobId !== 'string' || !isCanonicalJobId(jobId)) throw new SellerTransportError('seller_session_request_invalid', 400);
    const stop = readStopPredicate(() => closing() || stopped());
    if (stop.stopped) throw new SellerTransportError('seller_stopped', 503, stop.cause === null ? undefined : { cause: stop.cause });
    if (custody.internals.readSession(jobId) === null) throw new SellerTransportError('seller_session_unknown_job', 404);
    return custody.internals.reportRetirement(jobId, now());
  };
}
