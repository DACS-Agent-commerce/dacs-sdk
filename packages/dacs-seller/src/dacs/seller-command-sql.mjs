// The statements of the delegated command rows, and the one check of another table that keeping a refusal needs.
import { uncertain } from './seller-delegated-payment-rows.mjs';

export const ROW_SQL = 'SELECT * FROM delegated_command_requests WHERE capabilityDigest = ? AND requestId = ?';
export const INSERT_SQL = `INSERT INTO delegated_command_requests (capabilityDigest, requestId, jobId, route, bodyHash, wireBody, wireBodyHash, generation, nonce,
  expiresAt, pointer, state, revision) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'prepared', 1)`;
export const PENDING_SQL = `UPDATE delegated_command_requests SET state = 'pending', envelope = ?, revision = revision + 1
  WHERE capabilityDigest = ? AND requestId = ? AND state = 'prepared' AND revision = ?`;
const finishSql = (state) => `UPDATE delegated_command_requests SET state = '${state}', status = ?, text = ?, derivedHeader = ?, peerHeader = ?, scope = ?,
  revision = revision + 1 WHERE capabilityDigest = ? AND requestId = ? AND state = 'pending' AND revision = ?`;
export const COMPLETE_SQL = finishSql('completed');
// A final refusal is kept on its pending row, without a signature, before it is signed; only such a pending row has a `text`.
export const REFUSE_SQL = `UPDATE delegated_command_requests SET status = ?, text = ?, derivedHeader = ?, revision = revision + 1
  WHERE capabilityDigest = ? AND requestId = ? AND state = 'pending' AND text IS NULL AND revision = ?`;
export const SUSPEND_SQL = finishSql('suspended');
export const HOLD_PENDING_SQL = `UPDATE delegated_command_requests SET resumedBy = ?
  WHERE capabilityDigest = ? AND requestId = ? AND resumedBy = ? AND scope = ? AND state = 'resuming' AND text IS NULL`;
export const DISPATCHING_SQL = `UPDATE delegated_command_requests SET state = 'resuming'
  WHERE capabilityDigest = ? AND resumedBy = ? AND state = 'pending' AND text IS NULL AND scope = ?`;
const heldSql = (set) => `UPDATE delegated_command_requests SET ${set}, revision = revision + 1 WHERE capabilityDigest = ? AND state = 'resuming' AND resumedBy = ?`;
export const RESUMED_SQL = `UPDATE delegated_command_requests SET state = CASE WHEN text IS NULL THEN 'pending' ELSE 'resumed' END,
  revision = revision + (text IS NOT NULL) WHERE capabilityDigest = ? AND state = 'resuming' AND resumedBy = ?`;
export const RESUSPENDED_SQL = heldSql("state = CASE WHEN text IS NULL THEN 'pending' ELSE 'suspended' END, scope = CASE WHEN text IS NULL THEN NULL ELSE scope END, resumedBy = NULL");

// Check the host's saved compensation proof in the transaction that keeps the refusal. Only the host's
// proof of an unsigned address or a retired CREATE counts. The evidence follows buyer, seller order.
export function requireAbortedContext({ db }, { jobId, buyer, seller, agreementHash }) {
  try {
    const saved = db.prepare("SELECT rev, record FROM kit_context_admissions WHERE jobId = ? AND buyer = ? AND state = 'aborted'").get(jobId, buyer);
    const row = saved && JSON.parse(saved.record);
    if (row?.state === 'aborted' && row.jobId === jobId && row.buyer === buyer && row.seller === seller && row.contextScopeHash === agreementHash
      && row.rev === saved.rev && row.compensation?.rev === row.rev - 1 && row.compensation.proof === 'no-effect') {
      const { evidence } = row.compensation, addresses = [row.vetAddresses.buyer, row.vetAddresses.seller];
      if (Array.isArray(evidence) && evidence.length === 2 && addresses[0] !== addresses[1] && addresses.every((address, i) =>
        typeof address === 'string' && address.length && evidence[i]?.address === address && ['proven-unsigned', 'retired'].includes(evidence[i].kind))) return;
    }
  } catch { /* Without a readable proof the command stays open. */ }
  uncertain();
}
