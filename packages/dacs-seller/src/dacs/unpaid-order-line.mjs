// An order that is proven unpaid and has given its place back keeps one line in place of its accounting rows. The line names the saved
// proof and, for each request, its nonce key, operation, request hash and state. So a replay stays refused, a completed answer still
// replays, and at startup each nonce key of the wire journal still names its request. The line is not an accounting row and spends no
// unit, as the expired rows of a retired job do not. The order's owner, hold, retirement, closure, profile and admission stay as they are.
import { isDeepStrictEqual } from 'node:util';
import { paymentReports } from './refused-payment-reports.mjs';
import { DACS_SELLER_HTTP_PATHS as paths, wireOperationId } from '@kynesyslabs/dacs/wire';

// Each immutable line can name several nonces. Its index stores only the binary key and the job to read.
// The journal's enumeration bound advances with the index in the same transaction.
export const UNPAID_LINE_TABLE = `
  CREATE TABLE IF NOT EXISTS kit_unpaid_order_lines (jobId TEXT PRIMARY KEY, proof TEXT NOT NULL, requests TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS kit_unpaid_keys (key BLOB PRIMARY KEY, jobId TEXT NOT NULL REFERENCES kit_unpaid_order_lines(jobId)) WITHOUT ROWID;
  -- Why each reported payment did not count, by nonce key or by order and transfer for a late report.
  CREATE TABLE IF NOT EXISTS kit_unpaid_reports (key TEXT PRIMARY KEY, jobId TEXT NOT NULL REFERENCES kit_unpaid_order_lines(jobId), tx TEXT NOT NULL, reason TEXT NOT NULL) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS kit_unpaid_totals (id INTEGER PRIMARY KEY CHECK (id = 1), requests INTEGER NOT NULL);
  CREATE TRIGGER IF NOT EXISTS kit_index_unpaid_line AFTER INSERT ON kit_unpaid_order_lines BEGIN
    INSERT INTO kit_unpaid_keys SELECT unhex(json_extract(value, '$[0]')), NEW.jobId FROM json_each(NEW.requests);
    INSERT INTO kit_unpaid_totals VALUES (1, json_array_length(NEW.requests))
      ON CONFLICT(id) DO UPDATE SET requests = requests + excluded.requests;
  END;`;
const ANSWERED = ['new', 'recover', 'completed'];
const isHash = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

// A line that does not hold its requests as they were written throws: it proves nothing about them.
function requestsOf(line) {
  let requests;
  try { requests = JSON.parse(line.requests); } catch { /* The independent key index still names the job. */ }
  if (!Array.isArray(requests) || !requests.length || requests.some(row => !Array.isArray(row) || row.length !== 4
    || !row.slice(0, 3).every(isHash) || ![...ANSWERED, 'refused'].includes(row[3]))) {
    throw Object.assign(new Error(`the unpaid line of job ${line.jobId} cannot be read`), { unreadableJob: line.jobId });
  }
  return requests.map(([key, operationId, requestHash, state]) => ({ key, operationId, requestHash, state }));
}

/** The saved request count and the request named by a journal key. Validate its line before accepting a match. */
export function lineRequests(db) {
  const length = db.prepare('SELECT requests FROM kit_unpaid_totals WHERE id = 1').get()?.requests ?? 0;
  const read = db.prepare(`SELECT l.jobId, l.requests FROM kit_unpaid_keys k
    JOIN kit_unpaid_order_lines l ON l.jobId = k.jobId WHERE k.key = unhex(?)`);
  return { length, get(key) {
    const line = read.get(key);
    if (!line) return undefined;
    const request = requestsOf(line).find(item => item.key === key);
    if (!request) throw new Error(`the unpaid line of job ${line.jobId} does not name its indexed key`);
    return { ...request, jobId: line.jobId };
  } };
}
/** Whether a line keeps the nonce key, whatever job asks. */
export const lineKeeps = (db, key) => db.prepare('SELECT 1 FROM kit_unpaid_keys WHERE key = unhex(?)').get(key) !== undefined;
/** Whether the job's line keeps a completed request of the operation. */
export function lineCompleted(db, jobId, operationId) {
  const line = db.prepare('SELECT jobId, requests FROM kit_unpaid_order_lines WHERE jobId = ?').get(jobId);
  return line !== undefined && requestsOf(line).some((request) => request.operationId === operationId && request.state === 'completed');
}

// Check the answers and proof before returning this order's place. The proof sees the allocation cleanup in this
// transaction, which belongs to this order alone. The returned function checks the accounting again after all the caller's changes, before
// replacing any rows. Call it in this transaction and commit only on `true`: null or any other answer rolls the whole transaction back.
export function closeUnpaidOrderWithin({ db, inspect }, { jobId, seller, proof, proven, reports }, release) {
  if (!db.inTransaction) throw new TypeError('an unpaid order is closed in the store transaction');
  const rows = db.prepare('SELECT DISTINCT route, state FROM kit_reservations WHERE jobId = ?').all(jobId);
  const views = new Map();
  try {
    for (const { route, state } of rows) {
      if (!views.has(route)) views.set(route, inspect({ jobId, seller, path: route })?.state);
      const answer = views.get(route);
      if (!['none', 'pending', 'ended', 'completed'].includes(answer)) return null;
      if ((state === 'completed' || (route === paths.context && ANSWERED.includes(state))) && answer !== 'completed') return null;
    }
  } catch { return null; }
  // SQLite can end the whole transaction on a storage error, and the savepoint with it.
  const rollback = () => { if (release && db.inTransaction) db.exec('ROLLBACK TO unpaid_release; RELEASE unpaid_release'); };
  if (release) {
    db.exec('SAVEPOINT unpaid_release');
    try { release(); } catch (error) { rollback(); throw error; }
  }
  let ready;
  try { ready = proven() === true; }
  catch { rollback(); return null; }
  if (!ready) { rollback(); return () => false; }
  return retained => {
    let written = false;
    try {
      if (reports) {
        const view = inspect({ jobId, seller, path: paths.payments });
        // Late reports alone leave the wire untouched. Recheck that no wire request has appeared.
        if ((view?.state !== 'ended' && !(view?.state === 'none' && reports.view.state === 'none')) || view.delivered
          || !isDeepStrictEqual(reports, paymentReports(db, { jobId, seller, binding: reports.binding, view }))) return false;
      }
      written = writeLine(db, retained, jobId, seller, proof, views, reports);
      return written;
    } finally {
      if (!written) rollback();
      else if (release) db.exec('RELEASE unpaid_release');
    }
  };
}

function writeLine(db, retained, jobId, seller, proof, views, reports) {
  const get = (sql, ...args) => db.prepare(sql).get(...args), run = (sql, ...args) => db.prepare(sql).run(...args);
  const rows = db.prepare('SELECT key, operationId, route, requestHash, state FROM kit_reservations WHERE jobId = ? ORDER BY rowid').all(jobId);
  if (!reports && (rows.some(row => row.route === paths.payments)
    || get('SELECT 1 FROM kit_payment_transactions WHERE jobId = ?', jobId)
    || get('SELECT 1 FROM kit_late_payment_reports WHERE jobId = ?', jobId)
    || (get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'delegated_command_requests'")
      && get('SELECT 1 FROM delegated_command_requests WHERE jobId = ? AND route = ?', jobId, paths.payments)))) return false;
  if (rows.length === 0 || !isHash(proof)
    || !get('SELECT 1 FROM kit_job_owners WHERE job = ? AND closed = 1 AND agreement_hash IS NOT NULL', jobId)
    || !get('SELECT 1 FROM kit_purchase_profiles WHERE job = ?', jobId)
    || !get('SELECT 1 FROM kit_terminal_closures WHERE jobId = ?', jobId)
    || !get('SELECT 1 FROM kit_slot_retirements WHERE job = ? AND job_retired = 1 AND context_retired = 1', jobId)
    || !get(`SELECT 1 FROM kit_context_admissions WHERE jobId = ? AND state = 'settled' AND json_extract(record, '$.cleanup.releasePending') = 0
      AND json_extract(record, '$.cleanup.holdCall') <> 'pending' AND json_extract(record, '$.cleanup.cause') IS NULL`, jobId)
    || get('SELECT 1 FROM peer_jobs WHERE job = ?', jobId) || !get("SELECT 1 FROM kit_allocations WHERE jobId = ? AND state = 'released'", jobId)
    || get(`SELECT 1 FROM kit_reservations WHERE jobId = ? AND ${retained.where}`, jobId, retained.cutoff)) return false;
  const finished = ({ key, operationId, route, requestHash, state }) => {
    const target = { jobId, seller, path: route };
    if (![key, requestHash].every(isHash) || operationId !== wireOperationId(target)) return false;
    const view = views.get(route);
    if (route === paths.payments) return Boolean(reports) && view === 'ended' && ['new', 'recover'].includes(state);
    return ANSWERED.includes(state) ? view === 'completed'
      : state === 'refused' && (view === 'completed' || (view === 'none' && rows.every((row) => row.route !== route || row.state === 'refused')));
  };
  if (!rows.every(finished) || get('SELECT 1 FROM kit_unpaid_order_lines WHERE jobId = ?', jobId)
    || get(`SELECT 1 FROM kit_reservations r JOIN kit_unpaid_keys k ON k.key = unhex(r.key) WHERE r.jobId = ?`, jobId)) return false;
  const requests = rows.map(({ key, operationId, requestHash, state }) => [key, operationId, requestHash, state]);
  run('INSERT INTO kit_unpaid_order_lines (jobId, proof, requests) VALUES (?, ?, ?)', jobId, proof, JSON.stringify(requests));
  for (const { saved, claim, reason } of reports?.reports ?? []) run('INSERT INTO kit_unpaid_reports VALUES (?, ?, ?, ?)', saved.key, jobId, claim.tx, reason);
  run('DELETE FROM kit_reservation_results WHERE key IN (SELECT key FROM kit_reservations WHERE jobId = ?)', jobId);
  if (run('DELETE FROM kit_reservations WHERE jobId = ?', jobId).changes !== rows.length) throw new Error('the accounting rows moved while the order was closed');
  return true;
}
