import { DACS_SELLER_HTTP_PATHS, inspectWireOperation, wireOperationBinding, wireOperationId, wireRequestHash } from '@kynesyslabs/dacs/wire';
import { requestNonceKey } from './seller-reservation-accounting.mjs';
import { commitmentReplay } from './commitment-replay.mjs';
import { commandNonce } from './final-command-refusal.mjs';
import { delegatedSessionRows } from './seller-delegated-keys.mjs';
import {
  RESUMABLE_SQL, UNANSWERED_SQL, HAS_HELD_PARENT_SQL, PROGRESS_OWNER_SQL, PROGRESS_ANSWER_SQL,
} from './seller-resume-rows.mjs';

export const { refuse, isPlainObject, exactKeys } = delegatedSessionRows;

export const scopeRefused = () => refuse('session_scope_refused', 403);
export const uncertain = () => refuse('operation_uncertain', 503);

// The stored answer of a completed row, replayed only after its route's checks run on the current agent. None of the checks
// writes, signs or dispatches anything. A stored payment 200 first passes the payment claim check. A stored 200 of a proposal,
// commitment or payment is read again from the agent's retained sources (their typed refusals pass through); a proposal answer
// that carries the co-signature then goes out through `answerPass`, and every other 200 only after the current credit check.
export function storedAnswer(row) {
  if (row.route === DACS_SELLER_HTTP_PATHS.commitments && row.status === 409 && row.peerHeader === null) {
    if (!commitmentReplay.matches(row)) uncertain();
    refuse('peer_request_replayed', 409);
  }
  let answer;
  try { answer = JSON.parse(row.text)?.result?.answer; } catch { uncertain(); }
  if (!isPlainObject(answer)) uncertain();
  return answer;
}

// True for a payment answer that is the seller's signed withheld refusal (seller-effect-rows.mjs), which suspends its row.
export const suspends = (route, status, answer) => route === DACS_SELLER_HTTP_PATHS.payments && status === 503 && answer?.cause === 'explicit_resume_required';
export const resumeKeys = (row) => [row.capabilityDigest, row.jobId, row.route, row.pointer, row.wireBody];

// The caller holds the insertion transaction and the host lease. Only a matching
// wire attempt can identify the unanswered report for the retained CREATE.
const PENDING_PAYMENT_SQL = `SELECT * FROM delegated_command_requests WHERE capabilityDigest = ? AND jobId = ? AND route = ?
  AND wireBody = ? AND ((state IN ('pending', 'resuming') AND text IS NULL) OR ${PROGRESS_ANSWER_SQL}
    OR (pointer IS NOT NULL AND state = 'completed' AND status BETWEEN 400 AND 499))
  AND envelope IS NOT NULL AND (scope IS NULL OR scope = ?) AND (pointer IS NULL OR pointer = ?) ORDER BY resumedBy IS NULL, requestId`;
export const SIGNED_PARENT_SQL = `SELECT 1 FROM delegated_command_requests WHERE capabilityDigest = ? AND resumedBy = ?
  AND state = 'resuming' AND text IS NOT NULL`;
function attemptHash(row) {
  let request;
  try { request = JSON.parse(row.envelope)?.payload; } catch { scopeRefused(); }
  if (request?.bodyHash !== row.wireBodyHash || request.jobId !== row.jobId ||
      request.path !== row.route || request.nonce !== row.nonce) scopeRefused();
  return wireRequestHash(request);
}

export function paymentRows(tx, row, { wire, seller }) {
  const keys = resumeKeys(row);
  return {
    signed: tx.db.prepare(RESUMABLE_SQL).all(...keys),
    pending: tx.db.prepare(PENDING_PAYMENT_SQL).all(...keys.slice(0, 3), row.wireBody, row.pointer, row.pointer),
    available: tx.db.prepare(UNANSWERED_SQL).all(...keys, row.pointer),
    last: inspectWireOperation(wire.journal, { seller, jobId: row.jobId, path: row.route }),
  };
}

export function pendingPaymentId(tx, row, { now, inFlight, seller }, { signed, pending, available, last }) {
  const { capabilityDigest, jobId, route, wireBody, pointer } = row;
  const time = now(), active = id => inFlight.has(`${capabilityDigest}:${id}`);
  const known = last.state === 'ended' || (last.state === 'pending' && Number.isSafeInteger(last.leaseUntil));
  const running = last.state === 'pending' && last.leaseUntil > time;
  const matches = payment => payment.wireBodyHash === row.wireBodyHash && payment.generation === row.generation;
  function ownerOf(id) {
    const holder = tx.db.prepare(PROGRESS_OWNER_SQL).get(capabilityDigest, id);
    // A resume that ended in a signed suspension keeps the scope of this same retained CREATE.
    const paused = holder?.state === 'suspended' && holder.scope === pointer;
    if (!holder || holder.nonce !== commandNonce(holder) || !matches(holder) || holder.jobId !== jobId || holder.route !== route || holder.pointer !== pointer ||
        holder.wireBody !== wireBody || !(holder.scope === null || paused) || holder.resumedBy !== null ||
        !Number.isSafeInteger(holder.expiresAt) || holder.expiresAt <= 0) scopeRefused();
    const prepared = holder.state === 'prepared' && holder.revision === 1 && holder.envelope === null;
    const unsigned = holder.text === null && holder.status === null && holder.peerHeader === null && holder.derivedHeader === null;
    const answered = (paused || holder.state === 'completed') && holder.peerHeader && holder.derivedHeader;
    const refused = !paused && answered && holder.status >= 400 && holder.status < 500;
    if (prepared || holder.state === 'pending') {
      if (!unsigned || (!prepared && (holder.revision < 2 || holder.envelope === null))) scopeRefused();
    } else {
      if (!answered || holder.revision < 3 || !(paused || refused || holder.progress === 1)) scopeRefused();
      const answer = storedAnswer(holder);
      if ((refused && typeof answer.error !== 'string') || (paused && !suspends(route, holder.status, answer))) scopeRefused();
    }
    return { holder, prepared, refused, paused };
  }
  // A replacement may stop before reserving the wire. The last attempt can
  // still name an earlier resume of this same retained CREATE.
  const priorAttempt = () => [...signed, ...pending].some(prior => {
    if (prior.pointer !== pointer || !matches(prior) || prior.resumedBy !== null ||
        attemptHash(prior) !== last.requestHash) return false;
    const { holder, paused } = ownerOf(prior.requestId);
    if (!paused && (holder.expiresAt > time || active(holder.requestId))) uncertain();
    return true;
  });
  // An ordinary report can recover the wire after a resume stops. Link the ended
  // report to its predecessor through the two recorded attempts under this lock.
  function reportedAgain(payment, holder) {
    const unanswered = payment.state === 'resuming' && payment.text === null;
    const progress = payment.state === 'completed' && holder.progress === 1;
    if (!(unanswered || progress) || payment.pointer !== null ||
        holder.envelope === null || holder.expiresAt > time || last.state !== 'ended' || !(last.attempt > 0)) return false;
    const report = [...signed, ...pending].find(other => other.pointer === null && other.resumedBy === null &&
      matches(other) && attemptHash(other) === last.requestHash);
    if (!report || active(report.requestId) || !(report.state === 'suspended' && report.scope === pointer ||
        report.state === 'pending' && report.text === null && report.scope === null)) return false;
    // A slow resume can answer with signed progress before the operator declines.
    // An unanswered report cannot replace that owner until both requests expire.
    // Require the same two recorded attempts as for an interrupted dispatch.
    if (progress && report.state !== 'pending') return false;
    if (holder.progress === 1 && report.state === 'pending' &&
        (signed.length || payment.nonce !== commandNonce(payment) || report.revision !== 2 ||
          report.status !== null || report.peerHeader !== null || report.derivedHeader !== null ||
          !Number.isSafeInteger(report.expiresAt) || report.expiresAt <= 0 || report.expiresAt > time ||
          !available.some(candidate => candidate.requestId === report.requestId))) return false;
    const recorded = (command, attempt) => {
      const request = JSON.parse(command.envelope).payload;
      if (request.seller !== seller || command.nonce !== commandNonce(command) || wireOperationBinding(request) !== last.binding) return false;
      return tx.db.prepare(`SELECT 1 FROM kit_payment_attempts a JOIN kit_reservations r ON r.key = a.key
        WHERE r.key = ? AND r.jobId = ? AND r.route = ? AND r.operationId = ? AND r.buyer = ?
          AND r.requestHash = ? AND r.rev = 2 AND r.state IN ('new', 'recover')
          AND a.binding = ? AND a.attempt = ?`).get(requestNonceKey(request), jobId, route,
        wireOperationId(request), request.buyer, attemptHash(command), last.binding, attempt) !== undefined;
    };
    return recorded(report, last.attempt) &&
      (recorded(payment, last.attempt - 1) || recorded(holder, last.attempt - 1));
  }
  // Check the held payment and its owner together, including signed suspensions.
  function checkOwner(payment, initial) {
    if (payment.scope !== pointer) scopeRefused();
    const { holder, prepared, refused, paused } = ownerOf(payment.resumedBy);
    // A signed suspension gives back the rows it held as resuming. Only a completed progress answer still names it.
    if (paused && payment.state !== 'completed') scopeRefused();
    const original = attemptHash(payment) === last.requestHash;
    const dispatched = !prepared && attemptHash(holder) === last.requestHash;
    if (prepared && initial && active(holder.requestId)) scopeRefused();
    // A signed suspension and an unanswered payment under one owner share that CREATE, so either one's attempt names both.
    const companion = [...signed, ...pending].some(other => other.resumedBy === holder.requestId && other.scope === pointer && matches(other) &&
      attemptHash(other) === last.requestHash);
    // After an expired resume the buyer can obtain a fresh signed suspension
    // on an ordinary report. That report now owns the last ended attempt.
    // Both suspensions move together, after checking every signed row below.
    const reported = () => last.state === 'ended' && payment.state === 'resuming' && payment.text !== null &&
      !prepared && (holder.state === 'pending' || holder.progress === 1) && holder.expiresAt <= time &&
      signed.some(other => other.state === 'suspended' && other.pointer === null && other.resumedBy === null &&
        other.scope === pointer && matches(other) && other.nonce === commandNonce(other) &&
        !active(other.requestId) && attemptHash(other) === last.requestHash);
    if (!known || !(original || dispatched || companion || priorAttempt() || reported() || reportedAgain(payment, holder))) scopeRefused();
    // An initial preparation can be replaced immediately. An unanswered row
    // already in resuming keeps its replacement preparation through expiry. A
    // signed suspension proves its own attempt stopped, so it needs no expiry.
    const immediate = (prepared && initial) || paused || (refused && payment.state === 'resuming' && payment.text === null);
    if (running || active(payment.requestId) || active(holder.requestId) || (!immediate && holder.expiresAt > time)) uncertain();
  }
  for (const payment of signed) {
    if (!matches(payment) || !payment.peerHeader || !payment.derivedHeader ||
        !suspends(payment.route, payment.status, storedAnswer(payment))) scopeRefused();
    if (payment.state === 'resuming') checkOwner(payment, true);
  }
  const held = signed.length > 0 || pending.some(payment => payment.resumedBy !== null);
  for (const payment of pending) {
    if (!matches(payment)) continue;
    if (payment.pointer && payment.resumedBy === null && (held || payment.state === 'completed' ||
        tx.db.prepare(HAS_HELD_PARENT_SQL).get(capabilityDigest, payment.requestId))) continue;
    const initial = available.some(({ requestId }) => requestId === payment.requestId);
    if (payment.resumedBy !== null) {
      if (payment.state === 'pending' && !initial) scopeRefused();
      checkOwner(payment, initial);
    } else {
      if (!initial || !known || attemptHash(payment) !== last.requestHash) continue;
      if (running) uncertain();
      if (active(payment.requestId)) scopeRefused();
    }
    return payment.requestId;
  }
  return null;
}
