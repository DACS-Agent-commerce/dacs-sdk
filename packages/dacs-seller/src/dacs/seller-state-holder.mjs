// Who holds the seller's saved state: the lock rows and the state of their holder.
import { leaseHolderState, ProcessLeaseError, takeLease as takeProcessLease } from './process-lease.mjs';

export const fail = (code, cause, detail) => { throw new SellerRecoveryError(code, { cause, detail }); };
const LEGACY_OWNER = /^\d+:[0-9a-f-]{36}$/;
// Takes this process's lifetime lease on `dir` (process-lease.mjs), refusing as
// a recovery error when it can't be taken.
export function takeLease(dir) {
  try { takeProcessLease(dir); } catch (error) { if (error instanceof ProcessLeaseError) fail(error.code, error); throw error; }
}
// Why a row is, or is not, reclaimable. Only 'exited' is: its holder ran on
// this boot of this kernel, so its lease is in this kernel's lock table, that
// lease can be taken, and it does not still run in this PID namespace.
// - 'this-process', 'live': its holder runs (its lease is held, or its PID here
//   still runs it);
// - 'other-boot': it names another boot (or another kernel sharing the
//   directory), whose holder no free lease here can prove gone;
// - 'no-identity': it, or this process, has no boot and start identity;
// - 'lease-unproven': it names this boot, and its lease can't be checked;
// - 'legacy-format' (`<pid>:<uuid>`) or 'unrecognised': it names no process.
export function holderState(dir, row, holder) {
  if (!holder) return LEGACY_OWNER.test(row.owner) ? 'legacy-format' : 'unrecognised';
  return leaseHolderState(dir, { process: holder.process, pid: row.pid, namespace: holder.namespace });
}
export const PROVEN_LIVE = new Set(['this-process', 'live']);
// Rows the operator can release: an exited holder, or one nothing here can
// check (another boot or kernel, no identity, no process), on the operator's
// word that every process that could hold it has stopped. A live holder, and a
// holder on this boot whose lease can't be checked, are refused.
const RELEASABLE = new Set(['exited', 'other-boot', 'no-identity', 'legacy-format', 'unrecognised']);
// The refusal code for a row in `state`, or null when it may be released.
export const releaseRefusal = (state) => PROVEN_LIVE.has(state) ? 'seller_state_lock_live' : RELEASABLE.has(state) ? null : 'seller_state_lock_unproven';

/** A refused seller store: `code` names the refusal, and the message is that code, then any `detail` for the operator. */
export class SellerRecoveryError extends Error {
  constructor(code, { cause, detail } = {}) { super(detail ? `${code}: ${detail}` : code, { cause }); this.code = code; this.status = 503; }
}
