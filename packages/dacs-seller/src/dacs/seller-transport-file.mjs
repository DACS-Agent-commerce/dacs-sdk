// The seller's transport store file: its checks, its saved configuration and its tables.
import { constants, closeSync, lstatSync, openSync, realpathSync } from 'node:fs';
import DatabaseSync from 'better-sqlite3';
import { assertRigWrite, readEvidence } from '@kynesyslabs/dacs/rig';
import { dropEmptyObsoleteTables } from './seller-obsolete-store-tables.mjs';
import { SAVED_REQUEST_TABLE } from './seller-saved-request.mjs';
import { PAYMENT_ATTEMPTS_TABLE } from './seller-start.mjs';
import { DELEGATED_KEY_TABLES } from './seller-transport-schema.mjs';
import { UNPAID_LINE_TABLE } from './unpaid-order-line.mjs';

// The version `bind` writes into the store's binding.
export const STORE_VERSION = '1';

/** Opens the store file at `path` in the private directory `parent`, makes its tables and answers `{ db, range }`; `range` is the saved configuration of an rfq store, else null. */
export function openTransportDatabase(path, parent, delegatedKeys) {
  const directory = lstatSync(parent);
  if (!directory.isDirectory() || directory.isSymbolicLink() || (directory.mode & 0o077) !== 0 ||
      directory.uid !== process.getuid?.() || realpathSync(parent) !== parent) throw new Error('transport store needs a private, real host-local directory');
  assertRigWrite();
  try {
    closeSync(openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600));
  } catch (error) { if (error.code !== 'EEXIST') throw error; }
  const file = lstatSync(path);
  if (!file.isFile() || file.isSymbolicLink() || (file.mode & 0o077) !== 0 || file.uid !== process.getuid?.()) throw new Error('transport store file must be private and regular');
  const db = new DatabaseSync(path, { timeout: 1000 });
  let range = null;
  try {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'peer_meta'").get()) {
      const existingConfig = db.prepare("SELECT value FROM peer_meta WHERE key = 'config'").get();
      let saved = {};
      try { saved = JSON.parse(existingConfig?.value ?? '{}'); } catch { /* bind refuses a config that is not its own */ }
      if (existingConfig) readEvidence(saved);
      if (saved.kind === 'rfq') range = saved;
    }
  } catch (error) { db.close(); throw error; }
  db.exec('PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 1000');
  db.exec(`CREATE TABLE IF NOT EXISTS peer_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS peer_jobs (job TEXT PRIMARY KEY, context TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS peer_effects (effect TEXT PRIMARY KEY, owner TEXT NOT NULL, state TEXT NOT NULL, status INTEGER, response TEXT);
    CREATE TABLE IF NOT EXISTS peer_effect_jobs (effect TEXT PRIMARY KEY, job TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS kit_purchase_profiles (job TEXT PRIMARY KEY, profile TEXT NOT NULL, kept_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS kit_slot_retirements (job TEXT PRIMARY KEY, job_retired INTEGER NOT NULL DEFAULT 0, context_retired INTEGER NOT NULL DEFAULT 0, owner TEXT);
    CREATE TABLE IF NOT EXISTS kit_job_owners (job TEXT PRIMARY KEY, buyer TEXT NOT NULL, seller TEXT NOT NULL, pin TEXT NOT NULL, agreement_hash TEXT, closed INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS kit_context_admissions (jobId TEXT PRIMARY KEY, buyer TEXT NOT NULL, admittedAt INTEGER, state TEXT NOT NULL, rev INTEGER NOT NULL, record TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS kit_context_admissions_starts ON kit_context_admissions(admittedAt, buyer);
    CREATE TABLE IF NOT EXISTS kit_job_holds (jobId TEXT PRIMARY KEY, buyer TEXT NOT NULL, seller TEXT NOT NULL,
      listing_pin TEXT NOT NULL, context INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS kit_reservations (key TEXT PRIMARY KEY, buyer TEXT NOT NULL, jobId TEXT NOT NULL REFERENCES kit_job_holds(jobId),
      operationId TEXT NOT NULL, route TEXT NOT NULL, allocationId TEXT, class TEXT NOT NULL, requestHash TEXT NOT NULL,
      at INTEGER NOT NULL, state TEXT NOT NULL, code TEXT, rev INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS ${PAYMENT_ATTEMPTS_TABLE};
    CREATE TABLE IF NOT EXISTS kit_reservation_results (key TEXT PRIMARY KEY, result TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS kit_reservations_buyer_at ON kit_reservations(buyer, at);
    CREATE INDEX IF NOT EXISTS kit_reservations_job ON kit_reservations(jobId);
    CREATE TABLE IF NOT EXISTS kit_payment_transactions (tx TEXT PRIMARY KEY, jobId TEXT NOT NULL, operationId TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS kit_late_payment_reports (jobId TEXT NOT NULL, tx TEXT NOT NULL, binding TEXT NOT NULL, reason TEXT, PRIMARY KEY(jobId, tx));
    DROP INDEX IF EXISTS kit_late_payment_open;
    CREATE INDEX IF NOT EXISTS kit_pending_late_reports ON kit_late_payment_reports(jobId, tx) WHERE reason IS NULL;
    CREATE TABLE IF NOT EXISTS kit_terminal_closures (jobId TEXT PRIMARY KEY, state TEXT NOT NULL, observedAt INTEGER NOT NULL,
      source TEXT NOT NULL CHECK (source IN ('cleanup', 'effect-path', 'session-observer')));
    CREATE INDEX IF NOT EXISTS peer_effect_jobs_job ON peer_effect_jobs(job);`);
  db.exec(SAVED_REQUEST_TABLE);
  db.exec('CREATE TABLE IF NOT EXISTS kit_profile_holds (job TEXT PRIMARY KEY, held_at INTEGER NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS kit_payment_requests (key TEXT PRIMARY KEY REFERENCES kit_reservations(key), payload TEXT NOT NULL, wireBody TEXT NOT NULL)');
  if (delegatedKeys) db.exec(DELEGATED_KEY_TABLES);
  db.exec(UNPAID_LINE_TABLE);
  try { dropEmptyObsoleteTables(db, STORE_VERSION); } catch (error) { db.close(); throw error; }
  return { db, range };
}

/**
 * Saves a hold for each order without its saved profile (looked for only when `checked`) and for each order the start check `setAside`,
 * rows of `[job, reason]`, and prints one line for each. Answers the set of the held jobs.
 */
export function holdDamagedOrders(db, { checked, setAside, now }) {
  // One damaged order holds itself, not the seller: it is listed and named at every start, and the others go on.
  const damaged = new Set();
  if (checked) for (const { job } of db.prepare(`SELECT job FROM peer_jobs WHERE job NOT IN (SELECT job FROM kit_purchase_profiles)
    AND job NOT IN (SELECT job FROM kit_slot_retirements WHERE job_retired = 1)`).all()) {
    damaged.add(job);
    db.prepare('INSERT OR IGNORE INTO kit_profile_holds VALUES (?, ?)').run(job, now());
    process.stderr.write(`Seller order ${JSON.stringify(job)} held: its saved purchase profile is missing. Nothing is signed, sent or freed for it. Restore the profile and start again.\n`);
  }
  for (const [job, reason] of setAside) {
    if (job === null) { process.stderr.write(`Seller record ${JSON.stringify(reason.slice(0, 26))} cannot be read and names no order. No order is held for it. Restore the seller's data and start again.\n`); continue; }
    damaged.add(job);
    db.prepare('INSERT OR IGNORE INTO kit_profile_holds VALUES (?, ?)').run(job, now());
    process.stderr.write(`Seller order ${JSON.stringify(job)} held: ${reason}. Nothing is signed, sent or freed for it. Restore its saved data, or finish it with the version that made it, and start again.\n`);
  }
  return damaged;
}
