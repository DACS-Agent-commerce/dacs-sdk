// The doctor's read-only reports of the seller's transport store at <dataDirectory>/transport/transport.sqlite: the admission rows
// whose cleanup is still open, the purchase capacity with its reconciliation and exhaustion holds, and the open orders, which
// `listing publish` reads too. The store is opened read-only after no-follow checks; nothing is created, written, locked, migrated or
// recovered. Each result set is read to at most one row past MAX_REPORT_ROWS and each report to MAX_REPORT_BYTES of projection; past
// either, the report is `report-limit` and carries no rows. The open orders alone are read whole, since each keeps room in the wallet
// journals.
import { lstatSync, opendirSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { activeRig, readEvidence } from '@kynesyslabs/dacs/rig';
import { JOURNAL_ACCOUNTING_FILE } from '../dacs/journal-accounting-file.mjs';
import { admissionCleanupRead } from '../dacs/seller-admission-transaction.mjs';
import { deepFreeze } from '../dacs/seller-challenge-ledger.mjs';
import { SLOT_UNITS, unspent } from '../dacs/seller-purchase-capacity.mjs';
import { DEFAULT_NONCE_WINDOW_MS, retainedReservationRead } from '../dacs/seller-transport-auth.mjs';
import { isPrivateDirectory } from '../private-directory.mjs';

/** Most rows a report shows from one result set; one more is read to tell a full set from a longer one. */
export const MAX_REPORT_ROWS = 32;
/** Most UTF-8 bytes of one report's JSON projection. */
export const MAX_REPORT_BYTES = 65_536;
const STORE_DIRECTORY = 'transport';
const STORE_FILE = 'transport.sqlite';
const JOURNAL_DIRECTORY = 'wire-journal';
// Most wire journal names read when the store is absent; one more is a report limit.
const MAX_JOURNAL_NAMES = 4_096;
// How long a read waits on a running writer's lock before the store counts as unreadable: the store's own busy timeout.
const STORE_BUSY_TIMEOUT_MS = 1_000;
// The tables the store makes when it is created; capacity and reconciliation tables come later in a first start.
const STORE_TABLES = ['kit_context_admissions', 'kit_reservations', 'kit_slot_retirements'];
const RECONCILIATION_CAUSES = ['kit_journal_accounting_mismatch', 'operation_uncertain', 'peer_reconciliation_conflict'];
const VISIBLE_TEXT = /^[\x21-\x7e]+$/;
const NO_OPEN_ORDERS = deepFreeze({ status: 'ok', orders: [] });

// A report that ends before it is whole: its status and, for `dirty`, the fixed reason.
class ReportStop extends Error {
  constructor(status, reason = null) {
    super(status);
    this.status = status;
    this.reason = reason;
  }
}
const ended = (status, reason = null) => Object.freeze({ status, reason });
const invalidRow = () => new ReportStop('dirty', 'store_row_invalid');

// A stored string the report may show: visible ASCII only, so no row can add a line to the doctor's output.
function text(value) {
  if (typeof value !== 'string' || !VISIBLE_TEXT.test(value)) throw invalidRow();
  return value;
}

function count(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw invalidRow();
  return value;
}

// The rows of `sql`, which has no LIMIT of its own; more than MAX_REPORT_ROWS stops the report.
function boundedRows(db, sql, ...params) {
  const rows = db.prepare(`${sql} LIMIT ${MAX_REPORT_ROWS + 1}`).all(...params);
  if (rows.length > MAX_REPORT_ROWS) throw new ReportStop('report-limit');
  return rows;
}

const hasTable = (db, name) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;

function entryAbsent(path) {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    if (error?.code === 'ENOENT') return true;
    throw error;
  }
}

// `{ status: 'missing' }` when transport/ or its store file is absent; `{ db }` read-only for a regular file in a private directory;
// `{ status: 'unreadable' }` for anything else, including a store SQLite or its native binding cannot open.
function openStore(dataDirectory) {
  const directory = join(dataDirectory, STORE_DIRECTORY), path = join(directory, STORE_FILE);
  try {
    if (entryAbsent(directory)) return { status: 'missing' };
    if (!isPrivateDirectory(directory)) return { status: 'unreadable' };
    if (entryAbsent(path)) return { status: 'missing' };
    if (!lstatSync(path).isFile()) return { status: 'unreadable' };
    return { db: new Database(path, { readonly: true, fileMustExist: true, timeout: STORE_BUSY_TIMEOUT_MS }) };
  } catch {
    return { status: 'unreadable' };
  }
}

// With no store: `missing`, unless wire-journal/ holds an accounting file among its first MAX_JOURNAL_NAMES names (`dirty`), has more
// names than that (`report-limit`) or cannot be listed as a private directory (`unreadable`). No name is kept.
function missingStoreReport(dataDirectory) {
  const journal = join(dataDirectory, JOURNAL_DIRECTORY);
  let directory;
  try {
    if (entryAbsent(journal)) return ended('missing');
    if (!isPrivateDirectory(journal)) return ended('unreadable');
    directory = opendirSync(journal);
    for (let names = 0; ; names += 1) {
      const entry = directory.readSync();
      if (entry === null) return ended('missing');
      if (names === MAX_JOURNAL_NAMES) return ended('report-limit');
      if (JOURNAL_ACCOUNTING_FILE.test(entry.name)) return ended('dirty', 'journal_accounting_present');
    }
  } catch {
    return ended('unreadable');
  } finally {
    directory?.closeSync();
  }
}

// Opens the store, checks its tables and runs `project(db)`, closing the handle whatever happens. An SQL error is a store this
// reader does not understand (`dirty`); any other failure, a busy or hot-journal store among them, is `unreadable`.
function readStoreReport(dataDirectory, project, maxBytes = MAX_REPORT_BYTES) {
  const opened = openStore(dataDirectory);
  if (opened.status === 'missing') return missingStoreReport(dataDirectory);
  if (opened.db === undefined) return ended(opened.status);
  try {
    if (!STORE_TABLES.every((name) => hasTable(opened.db, name))) return ended('dirty', 'store_schema_unknown');
    if (hasTable(opened.db, 'peer_meta')) {
      const row = opened.db.prepare("SELECT value FROM peer_meta WHERE key = 'config'").get();
      let saved = {};
      try { saved = JSON.parse(row?.value ?? '{}'); } catch { /* bind refuses a config that is not its own */ }
      if (row) readEvidence(saved);
      else if (activeRig()) throw new Error('network_profile_mismatch');
    } else if (activeRig()) throw new Error('network_profile_mismatch');
    const report = project(opened.db);
    return Buffer.byteLength(JSON.stringify(report)) > maxBytes ? ended('report-limit') : deepFreeze(report);
  } catch (error) {
    if (error instanceof ReportStop) return ended(error.status, error.reason);
    return error?.code === 'SQLITE_ERROR' ? ended('dirty', 'store_row_invalid') : ended('unreadable');
  } finally {
    opened.db.close();
  }
}

// A row's first open cleanup as a fixed code; the stored cause itself is never read.
function cleanupCode({ state, releasePending, holdCall }) {
  if (text(state) === 'compensating') return 'cleanup_compensating';
  if (releasePending === 1) return 'cleanup_release_pending';
  return holdCall === 'pending' ? 'cleanup_hold_pending' : 'cleanup_cause_present';
}

function projectCleanup(db) {
  const causes = boundedRows(db, `SELECT jobId, state, json_extract(record, '$.cleanup.releasePending') AS releasePending,
    json_extract(record, '$.cleanup.holdCall') AS holdCall FROM kit_context_admissions WHERE ${admissionCleanupRead()} ORDER BY rowid`)
    .map((row) => ({ jobId: text(row.jobId), code: cleanupCode(row) }));
  return { status: 'ok', cleanupPending: causes.length > 0, causes };
}

function storedSlots(record) {
  let slots;
  try { slots = JSON.parse(record).slots; } catch { slots = null; }
  if (slots === null || typeof slots !== 'object' || Array.isArray(slots) || !Object.values(slots).every((state) => typeof state === 'string')) throw invalidRow();
  return Object.entries(slots);
}

// The admission's age at `nowMs`; a missing, invalid or future admission time has none.
function admissionAge(admittedAt, nowMs) {
  if (!Number.isSafeInteger(admittedAt) || admittedAt < 0 || admittedAt > nowMs) throw new ReportStop('dirty', 'allocation_age_unavailable');
  return nowMs - admittedAt;
}

// Each live allocation: its job, admission age, the unspent units of its open slots, and whether an open slot spent past SLOT_UNITS.
// A slot's spend is the purchase-class accounting rows naming it, as the live capacity counts it.
function liveAllocations(db, nowMs) {
  return boundedRows(db, `SELECT a.jobId, a.allocationId, a.record, k.admittedAt FROM kit_allocations a
    LEFT JOIN kit_context_admissions k ON k.jobId = a.jobId WHERE a.state = 'live' ORDER BY a.rowid`).map((row) => {
    const spent = new Map(boundedRows(db, "SELECT route, COUNT(*) AS n FROM kit_reservations WHERE allocationId = ? AND class = 'purchase' GROUP BY route",
      text(row.allocationId)).map((spend) => [spend.route, count(spend.n)]));
    const slots = storedSlots(row.record).map(([route, state]) => ({ state, spent: spent.get(route) ?? 0 }));
    return { jobId: text(row.jobId), ageMs: admissionAge(row.admittedAt, nowMs), allotted: slots.reduce((units, slot) => units + unspent(slot), 0),
      overspent: slots.some((slot) => slot.state === 'open' && slot.spent > SLOT_UNITS) };
  });
}

// The startup reconciliation's one row: consistent with no cause, or a mismatch whose cause shows only a known code and a refusal status.
function readReconciliation(db) {
  const row = db.prepare('SELECT state, cause FROM kit_accounting_reconciliation WHERE id = 1').get();
  if (row?.state === 'consistent' && row.cause === null) return { state: 'consistent', cause: null };
  let cause = null;
  try { if (row?.state === 'mismatch') cause = JSON.parse(row.cause); } catch { cause = null; }
  if (cause === null || typeof cause !== 'object') throw new ReportStop('dirty', 'reconciliation_invalid');
  const status = Number.isSafeInteger(cause.status) && cause.status >= 400 && cause.status <= 599 ? cause.status : null;
  return { state: 'mismatch', cause: { code: RECONCILIATION_CAUSES.includes(cause.code) ? cause.code : 'reconciliation_cause_other', status } };
}

const exhaustedRows = (db) => boundedRows(db, `SELECT e.operationId, e.jobId, e.route, e.cause FROM kit_capacity_exhaustion e
  JOIN kit_allocations a ON a.allocationId = e.allocationId WHERE a.state = 'live' ORDER BY a.rowid, e.route`)
  .map((row) => ({ operationId: text(row.operationId), jobId: text(row.jobId), route: text(row.route), cause: text(row.cause) }));

function projectCapacity(db, maxRecords, nowMs) {
  if (!hasTable(db, 'kit_accounting_reconciliation')) throw new ReportStop('dirty', 'store_start_incomplete');
  const { where, cutoff } = retainedReservationRead({ nonceWindowMs: DEFAULT_NONCE_WINDOW_MS, nowMs });
  const used = count(db.prepare(`SELECT COUNT(*) AS n FROM kit_reservations WHERE ${where}`).get(cutoff).n);
  const capacityTables = hasTable(db, 'kit_allocations') && hasTable(db, 'kit_capacity_exhaustion');
  const allocations = capacityTables ? liveAllocations(db, nowMs) : [];
  const allotted = allocations.reduce((units, allocation) => units + allocation.allotted, 0);
  return { status: 'ok', used, allotted, accountingMismatch: used + allotted > maxRecords || allocations.some((allocation) => allocation.overspent),
    reconciliation: readReconciliation(db), exhausted: capacityTables ? exhaustedRows(db) : [], allocations: allocations.map(({ jobId, ageMs }) => ({ jobId, ageMs })) };
}

function projectOpenOrders(db) {
  if (!hasTable(db, 'kit_allocations')) return NO_OPEN_ORDERS;
  const orders = db.prepare("SELECT jobId, record FROM kit_allocations WHERE state = 'live' ORDER BY rowid").all().map((row) => ({ jobId: text(row.jobId),
    openRoutes: storedSlots(row.record).filter(([, state]) => state === 'open').map(([route]) => route) }));
  return { status: 'ok', orders };
}

/**
 * Reports every open order of the transport store under `dataDirectory`, read only: frozen `{ status: 'ok', orders }`, each order's
 * `{ jobId, openRoutes }` as the live capacity gives them, with no orders before the first start. Otherwise it returns frozen
 * `{ status, reason }` as readAdmissionCleanupReport does. Never throws.
 */
export function readOpenOrders(dataDirectory) {
  const report = readStoreReport(dataDirectory, projectOpenOrders, Infinity);
  return report.status === 'missing' ? NO_OPEN_ORDERS : report;
}

/**
 * Reports the admission rows of the transport store under `dataDirectory` whose cleanup is still open, read only. Returns frozen
 * `{ status: 'ok', cleanupPending, causes }`, `causes` one `{ jobId, code }` per row with code `cleanup_compensating`,
 * `cleanup_release_pending`, `cleanup_hold_pending` or `cleanup_cause_present`; otherwise frozen `{ status, reason }` with no rows:
 * `missing` (no store yet and no accounting file in the wire journal), `dirty` (reason a fixed code), `unreadable` or `report-limit`.
 * Never throws.
 */
export function readAdmissionCleanupReport(dataDirectory) {
  return readStoreReport(dataDirectory, projectCleanup);
}

/**
 * Reports the purchase capacity of the transport store under `dataDirectory` at the current time, read only, as the live capacity
 * counts it for a store with the default nonce window and `maxRecords` records. Returns frozen `{ status: 'ok', used, allotted,
 * accountingMismatch, reconciliation: { state, cause }, exhausted, allocations }`: `accountingMismatch` is true when `used + allotted`
 * passes `maxRecords` or an open slot spent past SLOT_UNITS, `cause` is null or `{ code, status }`, `exhausted` holds
 * `{ operationId, jobId, route, cause }` of live allocations and `allocations` `{ jobId, ageMs }`. Otherwise it returns frozen
 * `{ status, reason }` as readAdmissionCleanupReport does; `dirty` reasons include `allocation_age_unavailable` and
 * `store_start_incomplete` (no reconciliation yet). Never throws.
 */
export function readSellerCapacityReport(dataDirectory, { maxRecords }) {
  const nowMs = Date.now();
  return readStoreReport(dataDirectory, (db) => projectCapacity(db, maxRecords, nowMs));
}
