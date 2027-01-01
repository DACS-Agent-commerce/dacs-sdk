// A null wire end also covers progress and uncertainty. Only a saved rejection of the
// exact request can accompany an unpaid proof. The wire remains open to a fresh report.
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as paths, wireOperationBinding, wireOperationId, wireRequestHash } from '@kynesyslabs/dacs/wire';

/** The key a request's accounting row is stored under: the hash of its buyer, seller, profile and nonce. */
export const requestNonceKey = (payload) => sha256Hex(canonicalize({ buyer: payload.buyer, seller: payload.seller, profile: payload.profile, nonce: payload.nonce }));

/** Another amount that did reach this seller: the order can end only once the operator's review list names the transfer. */
export const AMOUNT_MISMATCH = 'payment-amount-mismatch';
// The closed list of reasons that prove, from a confirmed block, that the transfer can't be this order's payment. A late, early, unread,
// unknown or contradicted transfer, another payer's and every local reason keep the order, also in an answer saved by an earlier version.
const PROVES_OTHER = new Set(['demos-transfer-payee-mismatch', AMOUNT_MISMATCH, 'payment_belongs_to_another_order']);
/** A reported late hash absent from the buyer's confirmed history through the closing block past the deadline. */
export const ABSENT_IN_WINDOW = 'payment-absent-in-window';
const PROVES_UNPAID = new Set([...PROVES_OTHER, ABSENT_IN_WINDOW]);
/** Whether the saved profile of `jobId` names a two-sided order. A missing, older or unreadable profile counts as ordinary. */
export function savedTwoSided(db, jobId) {
  const saved = db.prepare('SELECT profile FROM kit_purchase_profiles WHERE job = ?').get(jobId);
  try { return Object.hasOwn(JSON.parse(saved.profile), 'modules'); } catch { return false; }
}
const rejected = answer => answer?.status === 'rejected' && PROVES_OTHER.has(answer.reason);
const path = paths.payments;

const MAX_OPEN_LATE_REPORTS_PER_ORDER = 8;
// Count the other unresolved hashes so a repeat still fits at the limit. Each holds its own order even if another named it first.
export function startLateReport(db, { jobId, txHash }, binding) {
  const saved = db.prepare(`INSERT INTO kit_late_payment_reports SELECT ?, ?, ?, NULL
    WHERE (SELECT count(*) FROM kit_late_payment_reports WHERE jobId = ? AND reason IS NULL AND tx <> ?) < ?
    ON CONFLICT(jobId, tx) DO UPDATE SET reason = NULL WHERE binding = excluded.binding`)
    .run(jobId, txHash, binding, jobId, txHash, MAX_OPEN_LATE_REPORTS_PER_ORDER);
  return saved.changes === 1;
}

export function recordLateRefusal(db, { jobId, txHash }, answer) {
  if (rejected(answer)) db.prepare('UPDATE kit_late_payment_reports SET reason = ? WHERE jobId = ? AND tx = ? AND reason IS NULL')
    .run(answer.reason, jobId, txHash);
}

/** Open late report hashes for `jobId` under `binding` (reason IS NULL). */
export function openLateReports(db, jobId, binding) {
  return db.prepare('SELECT tx FROM kit_late_payment_reports WHERE jobId = ? AND binding = ? AND reason IS NULL ORDER BY tx')
    .all(jobId, binding).map(row => row.tx);
}

/** Ends open late reports for `jobId` under `binding` after the full time proof confirms no payment landed in the window. */
export function recordLateAbsence(db, jobId, binding, txHashes) {
  const update = db.prepare('UPDATE kit_late_payment_reports SET reason = ? WHERE jobId = ? AND tx = ? AND binding = ? AND reason IS NULL');
  let count = 0;
  for (const tx of txHashes) {
    if (typeof tx === 'string' && /^[0-9a-f]{64}$/.test(tx)) count += update.run(ABSENT_IN_WINDOW, jobId, tx, binding).changes;
  }
  return count;
}

export function recordPaymentRefusal(db, request, attempt, txHash, text) {
  const answer = JSON.parse(text);
  if (!rejected(answer)) return;
  const result = { kind: 'payment-refused', requestHash: wireRequestHash(request), attempt, txHash, reason: answer.reason };
  db.prepare('INSERT INTO kit_reservation_results (key, result) VALUES (?, ?)').run(requestNonceKey(request), JSON.stringify(result));
}

// A delegated command also keeps its own answer. Match it to the admitted Base
// request, including the buyer, Agreement, nonce and exact payment body.
function commandRefusal(row, binding, seller) {
  if (row.state !== 'completed' || row.status !== 200 || !row.peerHeader || !row.derivedHeader || row.pointer !== null || row.resumedBy !== null) return null;
  const { payload } = JSON.parse(row.envelope), { request, result } = JSON.parse(row.text), body = JSON.parse(row.wireBody);
  if (!rejected(result.answer) || payload.jobId !== row.jobId || payload.path !== path || payload.seller !== seller
    || payload.nonce !== row.nonce || wireOperationBinding(payload) !== binding || payload.bodyHash !== row.wireBodyHash
    || sha256Hex(row.wireBody) !== payload.bodyHash || body.payerPayingKey !== payload.buyer
    || request.requestId !== row.requestId || request.bodyHash !== row.bodyHash || request.wireBodyHash !== row.wireBodyHash
    || request.jobId !== row.jobId || request.route !== path || request.nonce !== row.nonce || request.buyer !== payload.buyer
    || request.seller !== seller || request.agreementHash !== payload.agreementHash) return null;
  return { key: requestNonceKey(payload), requestHash: wireRequestHash(payload), txHash: body.txHash.toLowerCase().replace(/^0x/, ''), reason: result.answer.reason };
}

// null means there are no reports, false means keep the order. The returned
// records are compared again inside the transaction that retires the place.
// A compacted wire attempt keeps its refusal instead of the reservation and
// attempt rows. Match the complete set of indexed requests, late reports and
// transaction claims. A missing or unrelated rejection cannot release a job.
export function archivedReports(db, jobId, seller, requests, ordinarySlot = false) {
  const operationId = wireOperationId({ jobId, seller, path });
  const expected = new Map(requests.filter(r => r.operationId === operationId).map(r => [r.key, r]));
  const late = db.prepare('SELECT * FROM kit_late_payment_reports WHERE jobId = ?').all(jobId);
  for (const row of late) expected.set(sha256Hex(canonicalize({ jobId, binding: row.binding, tx: row.tx })), row);
  const claims = new Set(db.prepare('SELECT tx FROM kit_payment_transactions WHERE jobId = ?').all(jobId).map(r => r.tx));
  const rows = db.prepare('SELECT * FROM kit_unpaid_reports WHERE jobId = ?').all(jobId);
  if (!expected.size && !claims.size && !rows.length) return null;
  if (rows.length !== expected.size || !rows.length) return false;
  const reports = [];
  for (const { key, tx, reason } of rows) {
    const saved = expected.get(key), claim = db.prepare('SELECT * FROM kit_payment_transactions WHERE tx = ?').get(tx);
    if (!saved || !claim || !PROVES_UNPAID.has(reason) || !/^[0-9a-f]{64}$/.test(tx)
      || claim.operationId !== wireOperationId({ jobId: claim.jobId, seller, path })
      || (saved.operationId ? !['new', 'recover'].includes(saved.state) : saved.tx !== tx || saved.reason !== reason)) return false;
    claims.delete(tx);
    reports.push({ saved: { key }, claim, reason });
  }
  if (claims.size) {
    // Phase 0 keeps an already retired place free through a later attempt. It supplies no refusal proof.
    return ordinarySlot && db.prepare(`SELECT 1 FROM kit_reservations
      WHERE jobId = ? AND route = ? AND operationId = ? AND state IN ('new','recover')`).get(jobId, path, operationId) ? null : false;
  }
  return { reports };
}

export function paymentReports(db, { jobId, seller, binding, view, allowOpenLate = false }) {
  const claims = db.prepare('SELECT * FROM kit_payment_transactions WHERE jobId = ?').all(jobId);
  const commands = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'delegated_command_requests'").get()
    ? db.prepare('SELECT * FROM delegated_command_requests WHERE jobId = ? AND route = ? ORDER BY rowid').all(jobId, path) : [];
  const rows = db.prepare('SELECT * FROM kit_reservations WHERE jobId = ? AND route = ? ORDER BY key').all(jobId, path);
  const late = db.prepare('SELECT * FROM kit_late_payment_reports WHERE jobId = ? ORDER BY tx').all(jobId);
  if (view.state === 'none') {
    if (commands.length || rows.length) return false;
    if (!late.length) return claims.length ? false : null;
  } else if (view.state !== 'ended' || view.binding !== binding || view.superseded !== 0 || !rows.length || view.attempt !== rows.length - 1) return false;
  const operationId = wireOperationId({ jobId, seller, path });
  const archived = new Map(), hashes = new Set(), attempts = new Set();
  for (const command of commands) {
    const saved = commandRefusal(command, binding, seller);
    if (!saved || archived.has(saved.key)) return false;
    archived.set(saved.key, saved);
  }
  const claimOf = db.prepare('SELECT * FROM kit_payment_transactions WHERE tx = ?');
  const attemptOf = db.prepare('SELECT a.*, x.result FROM kit_payment_attempts a LEFT JOIN kit_reservation_results x USING(key) WHERE a.key = ?');
  const reports = [];
  for (const { tx, reason, binding: held } of late) {
    const claim = claimOf.get(tx);
    // Only a two-sided order can end over a late hash that never landed. An ordinary order stays held by it, as in Phase 0.
    const absent = (reason === ABSENT_IN_WINDOW || (allowOpenLate && reason === null)) && savedTwoSided(db, jobId);
    if (held !== binding || (!absent && !PROVES_OTHER.has(reason)) || !/^[0-9a-f]{64}$/.test(tx)
      || !claim || claim.operationId !== wireOperationId({ jobId: claim.jobId, seller, path })) return false;
    reports.push({ saved: { key: sha256Hex(canonicalize({ jobId, binding, tx })) }, claim, reason: reason ?? ABSENT_IN_WINDOW });
    hashes.add(tx);
  }
  for (const row of rows) {
    const saved = attemptOf.get(row.key), command = archived.get(row.key);
    if (row.operationId !== operationId || saved?.binding !== binding || !Number.isSafeInteger(saved.attempt)
      || saved.attempt < 0 || saved.attempt > view.attempt || attempts.has(saved.attempt)
      || row.state !== (saved.attempt === 0 ? 'new' : 'recover')
      || (saved.attempt === view.attempt && row.requestHash !== view.requestHash)) return false;
    const refusal = saved.result === null ? null : JSON.parse(saved.result);
    if (saved.result !== null && (refusal?.kind !== 'payment-refused' || refusal.attempt !== saved.attempt || !PROVES_OTHER.has(refusal.reason)
      || refusal.requestHash !== row.requestHash)) return false;
    const tx = refusal?.txHash ?? command?.txHash, reason = refusal?.reason ?? command?.reason;
    if (typeof tx !== 'string' || !/^[0-9a-f]{64}$/.test(tx) || (command && (command.txHash !== tx || command.reason !== reason
      || command.requestHash !== row.requestHash))) return false;
    const claim = claimOf.get(tx);
    if (!claim || claim.operationId !== wireOperationId({ jobId: claim.jobId, seller, path })) return false;
    reports.push({ saved, claim, reason });
    hashes.add(tx);
    attempts.add(saved.attempt);
    archived.delete(row.key);
  }
  if (archived.size || claims.some(claim => !hashes.has(claim.tx))) return false;
  // The host can decorate the wire view with its own closure observations.
  const { state, attempt, requestHash, superseded } = view;
  return { binding, view: { state, attempt, requestHash, superseded }, reports, commands };
}
