#!/usr/bin/env node
// Read-only operator look at a retained purchase's saved payment and delivery
// state in <state-dir>/purchases.sqlite. Opens SQLite read-only, never reads
// handoff-secret, keystores, or policy files, and makes no network calls.
// For a database in WAL mode, SQLite may create or rewrite -wal and -shm files
// beside it when the directory is writable.
import { lstatSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { admitRawJson } from '@kynesyslabs/dacs/canonical';

export const DELIVERY_LOOK_SCHEMA = 'dacs-delivery-look/v1';
export const EXIT_OK = 0;
export const EXIT_REFUSAL = 1;
export const EXIT_USAGE = 2;

const DATABASE_FILE = 'purchases.sqlite';
const MAX_STATE_BYTES = 1_048_576;
const REQUIRED_OPERATIONS_COLUMNS = Object.freeze([
  'id',
  'account_id',
  'kind',
  'status',
  'state',
  'job_id',
  'withdrawn_at',
]);
const PAID_STAGES = new Set([
  'committed',
  'awaiting-claim',
  'payment-evidenced',
  'delivery-ready',
  'delivered',
  'awaiting-countersignature',
  'completed',
  'claim-rejected',
  'evidence-rejected',
  'delivery-rejected',
  'bundle-rejected',
]);

const VERIFIED_DELIVERY_STAGES = new Set([
  'delivered',
  'awaiting-countersignature',
  'completed',
  'delivery-ready',
]);

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const refuse = (code, exitCode = EXIT_REFUSAL) => Object.assign(new Error(code), { code, exitCode });

function parseArgs(argv) {
  if (!Array.isArray(argv)) throw refuse('missing_state_dir', EXIT_USAGE);
  let stateDir;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (typeof arg !== 'string' || !arg.startsWith('--')) throw refuse('unexpected_argument', EXIT_USAGE);
    if (arg !== '--state-dir') throw refuse('unknown_option', EXIT_USAGE);
    if (stateDir !== undefined) throw refuse('duplicate_state_dir', EXIT_USAGE);
    const value = argv[i + 1];
    if (typeof value !== 'string' || value.length === 0 || value.startsWith('--')) {
      throw refuse('missing_state_dir_value', EXIT_USAGE);
    }
    stateDir = value;
    i += 1;
  }
  if (stateDir === undefined) throw refuse('missing_state_dir', EXIT_USAGE);
  if (!isAbsolute(stateDir)) throw refuse('relative_state_dir', EXIT_USAGE);
  return stateDir;
}

function checkDatabasePath(stateDir) {
  let dirStat;
  try {
    dirStat = statSync(stateDir);
  } catch (error) {
    throw refuse(error?.code === 'ENOENT' ? 'state_dir_missing' : 'state_dir_invalid');
  }
  if (!dirStat.isDirectory()) throw refuse('state_dir_invalid');

  const dbPath = join(stateDir, DATABASE_FILE);
  let dbStat;
  try {
    dbStat = lstatSync(dbPath);
  } catch (error) {
    throw refuse(error?.code === 'ENOENT' ? 'database_missing' : 'database_unreadable');
  }
  if (dbStat.isSymbolicLink() || !dbStat.isFile()) throw refuse('database_unreadable');
  return dbPath;
}

function readSolePurchaseRow(dbPath) {
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const columns = db.prepare('PRAGMA table_info(operations)').all();
    if (columns.length === 0) throw refuse('schema_missing');
    const names = new Set(columns.map((col) => col.name));
    if (!REQUIRED_OPERATIONS_COLUMNS.every((name) => names.has(name))) {
      throw refuse('schema_migration_required');
    }
    const rows = db
      .prepare("SELECT id, account_id, status, state FROM operations WHERE kind = 'purchase' LIMIT 2")
      .all();
    if (rows.length === 0) throw refuse('purchase_missing');
    if (rows.length > 1) throw refuse('multiple_purchases');
    return rows[0];
  } catch (error) {
    if (error?.exitCode !== undefined) throw error;
    throw refuse('database_unreadable');
  } finally {
    try {
      if (db?.isOpen) db.close();
    } catch {
      // Closing a read-only handle never changes stored bytes.
    }
  }
}

function parseState(rawState) {
  if (Buffer.byteLength(rawState, 'utf8') > MAX_STATE_BYTES) throw refuse('state_json_oversized');
  let parsed;
  try {
    parsed = admitRawJson(Buffer.from(rawState, 'utf8'), { maxBytes: MAX_STATE_BYTES });
  } catch (error) {
    throw refuse(error?.code === 'BYTE-LIMIT-EXCEEDED' ? 'state_json_oversized' : 'state_json_invalid');
  }
  if (!isPlainObject(parsed)) throw refuse('state_invalid');
  return parsed;
}

function optionalObject(parent, key) {
  const value = parent[key];
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value)) throw refuse('state_invalid');
  return value;
}

function optionalString(parent, key) {
  const value = parent[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw refuse('state_invalid');
  return value;
}

function summarizeRow(row) {
  if (
    typeof row.id !== 'string' || row.id.length === 0
    || typeof row.account_id !== 'string' || row.account_id.length === 0
    || typeof row.status !== 'string' || row.status.length === 0
    || typeof row.state !== 'string'
  ) {
    throw refuse('row_invalid');
  }
  const state = parseState(row.state);
  const protocol = optionalObject(state, 'protocol');
  const stage = protocol === null ? null : optionalString(protocol, 'stage');
  const delivery = protocol === null ? null : optionalObject(protocol, 'delivery');
  const deliveryPresent = delivery !== null;
  const deliveryStatus = delivery === null ? null : optionalString(delivery, 'status');
  const fulfilmentId = delivery === null ? null : optionalString(delivery, 'fulfilmentId');
  const deliverableRefObj = delivery === null ? null : optionalObject(delivery, 'deliverableRef');
  const anchorObj = deliverableRefObj === null ? null : optionalObject(deliverableRefObj, 'anchor');
  const deliverableRef = anchorObj === null ? null : optionalString(anchorObj, 'locator');
  const evidenceHold = delivery === null ? null : optionalObject(delivery, 'evidenceHold');
  const holdStatus = evidenceHold === null ? null : optionalString(evidenceHold, 'status');

  const paid = row.status === 'settled_verified' && stage !== null && PAID_STAGES.has(stage);
  const evidenceVerified = deliveryPresent
    && stage !== null
    && VERIFIED_DELIVERY_STAGES.has(stage)
    && evidenceHold === null;

  return {
    schema: DELIVERY_LOOK_SCHEMA,
    operationId: row.id,
    accountId: row.account_id,
    status: row.status,
    stage,
    paid,
    delivery: {
      present: deliveryPresent,
      status: deliveryStatus,
      fulfilmentId,
      deliverableRef,
      evidenceVerified,
      holdStatus,
    },
  };
}

/**
 * Inspect the sole retained purchase in `--state-dir` read-only.
 * Writes one JSON line to `stdout` when a purchase row is readable (exit 0 only
 * when paid, delivery present, stage in `delivered`, `awaiting-countersignature`,
 * `completed`, or `delivery-ready`, and saved delivery has no `evidenceHold`),
 * or one closed `{ ok: false, code }` JSON line to `stderr` on usage (2) or refusal (1).
 */
export function runDeliveryLook({ argv, stdout = process.stdout, stderr = process.stderr }) {
  try {
    const stateDir = parseArgs(argv);
    const dbPath = checkDatabasePath(stateDir);
    const row = readSolePurchaseRow(dbPath);
    const summary = summarizeRow(row);
    stdout.write(`${JSON.stringify(summary)}\n`);
    return summary.paid && summary.delivery.present && summary.delivery.evidenceVerified
      ? EXIT_OK
      : EXIT_REFUSAL;
  } catch (error) {
    const exitCode = error?.exitCode === EXIT_USAGE ? EXIT_USAGE : EXIT_REFUSAL;
    const code = typeof error?.code === 'string' ? error.code : 'unexpected_error';
    stderr.write(`${JSON.stringify({ ok: false, code })}\n`);
    return exitCode;
  }
}

export function main(argv = process.argv.slice(2)) {
  process.exitCode = runDeliveryLook({ argv });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
