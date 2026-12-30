// An order that is proven unpaid and has given its place back keeps one line in place of its accounting rows. The line names the saved
// proof and, for each request, its nonce key, operation, request hash and state. So a replay stays refused, a completed answer still
// replays, and at startup each nonce key of the wire journal still names its request. The line is not an accounting row and spends no
// unit, as the expired rows of a retired job do not. The order's owner, hold, retirement, closure, profile and admission stay as they are.
import { isDeepStrictEqual } from 'node:util';
import { archivedReports, paymentReports } from './refused-payment-reports.mjs';
import { DACS_SELLER_HTTP_PATHS as paths, wireOperationId } from '@kynesyslabs/dacs/wire';

// Each immutable line can name several nonces. Its index stores only the binary key and the job to read.
// The journal's enumeration bound advances with the index in the same transaction.
export const UNPAID_LINE_TABLES = Object.freeze([
  'kit_unpaid_order_lines (jobId TEXT PRIMARY KEY, proof TEXT NOT NULL, requests TEXT NOT NULL)',
  'kit_unpaid_keys (key BLOB PRIMARY KEY, jobId TEXT NOT NULL REFERENCES kit_unpaid_order_lines(jobId)) WITHOUT ROWID',
  'kit_unpaid_reports (key TEXT PRIMARY KEY, jobId TEXT NOT NULL REFERENCES kit_unpaid_order_lines(jobId), tx TEXT NOT NULL, reason TEXT NOT NULL) WITHOUT ROWID',
  'kit_unpaid_totals (id INTEGER PRIMARY KEY CHECK (id = 1), requests INTEGER NOT NULL)',
]);
export const UNPAID_LINE_TABLE = `
  ${UNPAID_LINE_TABLES.map(table => 'CREATE TABLE IF NOT EXISTS ' + table + ';').join('\n  ')}
  CREATE TRIGGER IF NOT EXISTS kit_index_unpaid_line AFTER INSERT ON kit_unpaid_order_lines BEGIN
    INSERT INTO kit_unpaid_keys SELECT unhex(json_extract(value, '$[0]')), NEW.jobId FROM json_each(NEW.requests);
    INSERT INTO kit_unpaid_totals VALUES (1, json_array_length(NEW.requests))
      ON CONFLICT(id) DO UPDATE SET requests = requests + excluded.requests;
  END;`;
export const UNPAID_ROUTES = Object.freeze([paths.context, paths.proposals, paths.commitments, paths.commitmentSignature]);
const ANSWERED = ['new', 'recover', 'completed'];
const isHash = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

// A line that does not hold its requests as they were written throws: it proves nothing about them.
export function requestsOf(line) {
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

export function retiredReports(db, jobId, seller, ordinarySlot = false) {
  const line = db.prepare('SELECT * FROM kit_unpaid_order_lines WHERE jobId = ?').get(jobId);
  if (!line || !isHash(line.proof)) return false;
  const rows = requestsOf(line);
  const keys = new Set(db.prepare('SELECT lower(hex(key)) AS key FROM kit_unpaid_keys WHERE jobId = ?').all(jobId).map(r => r.key));
  if (keys.size !== rows.length || rows.some(r => !keys.delete(r.key))) return false;
  return archivedReports(db, jobId, seller, rows, ordinarySlot);
}

function retirementIntact(get, jobId, reports) {
  if (!reports && (get('SELECT 1 FROM kit_payment_transactions WHERE jobId = ?', jobId)
    || get('SELECT 1 FROM kit_late_payment_reports WHERE jobId = ?', jobId)
    || (get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'delegated_command_requests'")
      && get('SELECT 1 FROM delegated_command_requests WHERE jobId = ? AND route = ?', jobId, paths.payments)))) return false;
  if (!get('SELECT 1 FROM kit_job_owners WHERE job = ? AND closed = 1 AND agreement_hash IS NOT NULL', jobId)
    || !get('SELECT 1 FROM kit_purchase_profiles WHERE job = ?', jobId)
    || !get('SELECT 1 FROM kit_terminal_closures WHERE jobId = ?', jobId)
    || !get('SELECT 1 FROM kit_slot_retirements WHERE job = ? AND job_retired = 1 AND context_retired = 1', jobId)
    || !get(`SELECT 1 FROM kit_context_admissions WHERE jobId = ? AND state = 'settled' AND json_extract(record, '$.cleanup.releasePending') = 0
      AND json_extract(record, '$.cleanup.holdCall') <> 'pending' AND json_extract(record, '$.cleanup.cause') IS NULL`, jobId)
    || get('SELECT 1 FROM peer_jobs WHERE job = ?', jobId) || !get("SELECT 1 FROM kit_allocations WHERE jobId = ? AND state = 'released'", jobId)) return false;
  return true;
}

// Recover only the fields retained by compaction. Check each key in both
// directions and require the very same completed operations as the writer.
export function retiredRequests(db, jobId, seller, proof, inspect, buyer) {
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const line = get('SELECT * FROM kit_unpaid_order_lines WHERE jobId = ?', jobId);
  const reports = retiredReports(db, jobId, seller);
  if (!isHash(proof) || line?.proof !== proof || reports === false || !retirementIntact(get, jobId, reports)) return null;
  const routes = new Map((reports ? [...UNPAID_ROUTES, paths.payments] : UNPAID_ROUTES).map(route => [wireOperationId({ jobId, seller, path: route }), route]));
  const rows = requestsOf(line).map(row => ({ ...row, route: routes.get(row.operationId) }));
  const keys = new Set(db.prepare('SELECT lower(hex(key)) AS key FROM kit_unpaid_keys WHERE jobId = ?').all(jobId).map(row => row.key));
  if (keys.size !== rows.length || rows.some(row => !row.route || !keys.delete(row.key))) return null;
  // A fresh nonce can replay a completed operation after compaction. Its charge stays in
  // accounting, even after expiry. It cannot supply or replace a request in the line.
  for (const replay of db.prepare('SELECT * FROM kit_reservations WHERE jobId = ?').all(jobId)) {
    if (replay.state !== 'completed' || replay.buyer !== buyer || replay.class !== 'general' || replay.allocationId !== null
      || replay.code !== null || !isHash(replay.key) || !isHash(replay.requestHash) || lineKeeps(db, replay.key)
      || !rows.some(row => row.operationId === replay.operationId && row.route === replay.route && ANSWERED.includes(row.state))) return null;
  }
  const views = new Map([...new Set(rows.map(row => row.route))].map(path => [path, inspect({ jobId, seller, path })?.state]));
  return finishedRequests(rows, jobId, seller, views, reports) ? rows.sort((a, b) => a.key < b.key ? -1 : 1) : null;
}

function finishedRequests(rows, jobId, seller, views, reports) {
  const finished = ({ key, operationId, route, requestHash, state }) => {
    const target = { jobId, seller, path: route };
    if (![key, requestHash].every(isHash) || operationId !== wireOperationId(target)) return false;
    const view = views.get(route);
    if (route === paths.payments) return Boolean(reports) && view === 'ended' && ['new', 'recover'].includes(state);
    return ANSWERED.includes(state) ? view === 'completed'
      : state === 'refused' && (view === 'completed' || (view === 'none' && rows.every((row) => row.route !== route || row.state === 'refused')));
  };
  return rows.every(finished);
}

function writeLine(db, retained, jobId, seller, proof, views, reports) {
  const get = (sql, ...args) => db.prepare(sql).get(...args), run = (sql, ...args) => db.prepare(sql).run(...args);
  const rows = db.prepare('SELECT key, operationId, route, requestHash, state FROM kit_reservations WHERE jobId = ? ORDER BY rowid').all(jobId);
  if (rows.length === 0 || !isHash(proof) || (!reports && rows.some(row => row.route === paths.payments))
    || !retirementIntact(get, jobId, reports) || get(`SELECT 1 FROM kit_reservations WHERE jobId = ? AND ${retained.where}`, jobId, retained.cutoff)
    || !finishedRequests(rows, jobId, seller, views, reports) || get('SELECT 1 FROM kit_unpaid_order_lines WHERE jobId = ?', jobId)
    || get(`SELECT 1 FROM kit_reservations r JOIN kit_unpaid_keys k ON k.key = unhex(r.key) WHERE r.jobId = ?`, jobId)) return false;
  const requests = rows.map(({ key, operationId, requestHash, state }) => [key, operationId, requestHash, state]);
  run('INSERT INTO kit_unpaid_order_lines (jobId, proof, requests) VALUES (?, ?, ?)', jobId, proof, JSON.stringify(requests));
  for (const { saved, claim, reason } of reports?.reports ?? []) run('INSERT INTO kit_unpaid_reports VALUES (?, ?, ?, ?)', saved.key, jobId, claim.tx, reason);
  run('DELETE FROM kit_reservation_results WHERE key IN (SELECT key FROM kit_reservations WHERE jobId = ?)', jobId);
  if (run('DELETE FROM kit_reservations WHERE jobId = ?', jobId).changes !== rows.length) throw new Error('the accounting rows moved while the order was closed');
  return true;
}
