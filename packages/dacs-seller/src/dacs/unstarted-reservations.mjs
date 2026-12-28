// Startup owns the wire journal. Retirement must still see the same key and no attempt.
import { listWireNonceKeys, wireOperationId } from '@kynesyslabs/dacs/wire';
import { lineRequests } from './unpaid-order-line.mjs';

const journals = new WeakMap();
const unpublished = JSON.stringify({ kind: 'not-published' });
const unattempted = JSON.stringify({ kind: 'published', attempt: null, effectState: 'no-attempt' });

export const unstartedReservation = `state = 'reserving' AND rev = 2 AND EXISTS (
  SELECT 1 FROM kit_reservation_results x WHERE x.key = kit_reservations.key AND x.result IN ('${unpublished}', '${unattempted}'))`;

export function bindReconciledJournal(db, journal) {
  journals.set(db, journal);
}

// Only the already closed, compensated context can retire without a settled purchase.
export function closedUnstartedContext(db, jobId, route) {
  return Boolean(db.prepare(`SELECT 1 FROM kit_context_admissions a JOIN kit_job_owners o ON o.job = a.jobId
    WHERE a.jobId = ? AND a.state = 'aborted' AND o.closed = 1 AND a.admittedAt IS NOT NULL
      AND json_extract(a.record, '$.compensation.proof') = 'no-effect'
      AND json_extract(a.record, '$.cleanup.releasePending') = 0
      AND EXISTS (SELECT 1 FROM kit_reservations WHERE jobId = a.jobId)
      AND NOT EXISTS (SELECT 1 FROM kit_reservations WHERE jobId = a.jobId AND (route <> ? OR state <> 'reserving'))`).get(jobId, route));
}

export function unstartedOnly(db, jobId, inspect) {
  const rows = db.prepare(`SELECT k.*, h.seller, x.result FROM kit_reservations k
    JOIN kit_job_holds h ON h.jobId = k.jobId LEFT JOIN kit_reservation_results x ON x.key = k.key
    WHERE k.jobId = ? AND k.state = 'reserving'`).all(jobId);
  if (!rows.length) return true;
  if (!journals.get(db)) return false;
  try {
    const limit = db.prepare('SELECT COUNT(*) AS n FROM kit_reservations').get().n + lineRequests(db).length;
    const keys = new Map(listWireNonceKeys(journals.get(db), limit).map(key => [key.key, key]));
    return rows.every(({ rev, result, key, seller, route, operationId, requestHash }) => {
      const nonce = keys.get(key), target = { jobId, seller, path: route };
      if (rev !== 2 || operationId !== wireOperationId(target) || inspect(target)?.state !== 'none') return false;
      return result === unpublished ? !nonce
        : result === unattempted && nonce?.operationId === operationId && nonce.requestHash === requestHash;
    });
  } catch { return false; }
}
