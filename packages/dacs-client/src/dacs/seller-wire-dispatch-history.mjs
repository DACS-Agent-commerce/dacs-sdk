// The buyer's own record of whether a seller request on a retained route may have reached the seller. Each route keeps one
// log on the purchase row, `{bodyHash, registered, nextSeq, rows}`: an attempt is registered in the same write as its stored
// request, a `dispatch-started` row is written before the first byte, and one terminal row after the send. A log is never
// trimmed, because a dropped row could erase a possible dispatch.
import { OperationError } from '../client-errors.mjs';
import { classifyDispatchHistory } from '../wallet/native-dispatch-history.mjs';
import { isRecord } from './chain.mjs';

/** The most attempts one route's log registers. */
export const MAX_DISPATCH_ATTEMPTS = 32;
/** The most rows one route's log holds: each registered attempt appends a start and at most one terminal row. */
export const MAX_DISPATCH_ROWS = 2 * MAX_DISPATCH_ATTEMPTS;
/** The row states: a start before the first byte, then the send's certified unsent, uncertain or wire-verified end. */
export const DISPATCH_STATE = Object.freeze({ STARTED: 'dispatch-started', WITHHELD: 'dispatch-withheld', UNKNOWN: 'dispatch-unknown', ACKNOWLEDGED: 'dispatch-acknowledged' });
const STATES = new Set(Object.values(DISPATCH_STATE));
const LOG_MEMBERS = ['bodyHash', 'nextSeq', 'registered', 'rows'];
const ROW_MEMBERS = ['attemptId', 'passId', 'seq', 'state'];
const hasMembers = (value, members) => isRecord(value) && Object.keys(value).sort().join() === members.join();
const isCount = (value, limit) => Number.isSafeInteger(value) && value >= 0 && value <= limit;
const unavailable = (reason) => new OperationError('seller_dispatch_history_unavailable', `the seller dispatch history ${reason}; nothing was signed or sent`);
const wellFormedRow = (row, seq) => hasMembers(row, ROW_MEMBERS) && row.seq === seq && STATES.has(row.state)
  && typeof row.attemptId === 'string' && row.attemptId !== '' && typeof row.passId === 'string' && row.passId.startsWith(`${row.attemptId}#`);

/**
 * Reads the dispatch log of `path` on `operation`'s row for its stored request `storedRequest` (the route's `sellerRequests`
 * record, or undefined). Returns `{rows, classification, full}`: a copy of the rows, `classifyDispatchHistory` over them, and
 * whether the route has registered its last attempt. A route with no stored request and no log is a valid empty log.
 * Throws OperationError(seller_dispatch_history_unavailable) for a log with other members, another body hash, more rows than
 * the bound, a gap in `seq`, an unknown state, a pass that is not its attempt's, a withheld pass with no start, or a missing
 * log on a route whose stored request was sent.
 */
export function readSellerWireDispatch({ operation, path, storedRequest }) {
  const log = operation.state.protocol.sellerDispatchHistory?.[path];
  if (log === undefined) {
    if ((storedRequest?.attempts ?? 0) > 0) throw unavailable('is missing for a route whose request was sent');
    return { rows: [], classification: classifyDispatchHistory([]), full: false };
  }
  if (!hasMembers(log, LOG_MEMBERS) || log.bodyHash !== storedRequest?.bodyHash || !isCount(log.registered, MAX_DISPATCH_ATTEMPTS)
    || !Array.isArray(log.rows) || log.rows.length > MAX_DISPATCH_ROWS || log.nextSeq !== log.rows.length || !log.rows.every(wellFormedRow)) throw unavailable('is malformed');
  const classification = classifyDispatchHistory(log.rows);
  if (classification.status === 'unavailable') throw unavailable('has a withheld pass with no start');
  return { rows: structuredClone(log.rows), classification, full: log.registered >= MAX_DISPATCH_ATTEMPTS };
}

/** The route's log `log` (undefined for none yet, then a new one for `bodyHash`) with one more attempt registered, or null when it is full. */
export function registerDispatchAttempt(log, bodyHash) {
  const current = log ?? { bodyHash, registered: 0, nextSeq: 0, rows: [] };
  return current.registered >= MAX_DISPATCH_ATTEMPTS ? null : { ...current, registered: current.registered + 1 };
}

/** The log with one `state` row appended for `passId` of `attemptId`. Throws seller_dispatch_history_unavailable when there is no log or no room. */
export function appendDispatchRow(log, { attemptId, passId, state }) {
  if (!log || log.rows.length >= MAX_DISPATCH_ROWS || !STATES.has(state)) throw unavailable('has no room for this row');
  return { ...log, nextSeq: log.nextSeq + 1, rows: [...log.rows, { seq: log.nextSeq, passId, attemptId, state }] };
}
