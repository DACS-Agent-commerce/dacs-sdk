// Continuation checks and exclusive run lock for `testnet-buy.mjs buy` on an existing state directory.
import { createHash } from 'node:crypto';
import { constants, realpathSync } from 'node:fs';
import * as nodeFs from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { normalizeDemosAddress } from '../../packages/dacs-client/src/dacs/read-only-address.mjs';

// Preserve invalid input for the existing mismatch and wallet checks.
export function buyerWallet(value) {
  try { return normalizeDemosAddress(value); } catch { return value; }
}

const LOCK_FILE = 'run.lock.sqlite';
const DATABASE_FILE = 'purchases.sqlite';
const POSITIVE_OS = /^[1-9][0-9]*$/;
const FINAL_DELIVERY_STAGES = new Set(['delivery-ready', 'delivered']);
/** PAID_PURCHASE_STATUSES names saved statuses at or past the payment handoff. */
export const PAID_PURCHASE_STATUSES = new Set(['payment_handoff', 'broadcast_reported', 'payment_uncertain', 'settled_verified']);
export const paymentPending = status => PAID_PURCHASE_STATUSES.has(status) && status !== 'settled_verified';
// Matches HOST_STOP_CODES in packages/dacs-client/src/host-stop.mjs.
/** HOST_STOP_SUSPENSION_CAUSES names the host-stop causes that a new start of this command may lift once. */
export const HOST_STOP_SUSPENSION_CAUSES = new Set([
  'writes_stopped', 'stop_check_failed', 'stop_check_invalid', 'stop_check_timeout',
]);
const UNPAID_OPEN_STATUSES = new Set(['agreement_pending', 'awaiting_approval', 'approved']);
const OPEN_STATUSES = new Set([
  'agreement_pending', 'awaiting_approval', 'approved', 'payment_handoff', 'payment_uncertain', 'broadcast_reported',
]);
const REFUSED_STATUSES = new Set(['agreement_rejected', 'payment_failed', 'payment_mismatch', 'terms_changed', 'superseded']);

/** PURCHASE_SUSPENDED_MESSAGE reports a suspension that restarting this command does not clear. */
export const PURCHASE_SUSPENDED_MESSAGE = 'The saved purchase is suspended and cannot be continued automatically by this command. Do not pay again; inspect the saved suspension and check the wallet\'s payments before starting any new purchase.';

const UNPAID_REFUSED_STATUSES = new Set(['agreement_rejected', 'terms_changed']);
const PAID_ENDED_STATUSES = new Set(['payment_failed', 'payment_mismatch', 'superseded']);
// A purchase that ended after its payment was handed out can still be paid by it.
const endedPaymentNote = (status) => PAID_ENDED_STATUSES.has(status)
  ? ' A payment was handed out for it; check the wallet\'s payments before starting any new purchase.' : '';

const LATE_RECOVERY = 'Run buy with the matching options, the same --state-dir and a new --result to check the saved payment. Only a verified payment can be reported to the seller. Do not pay again.';

/** formatTokenWindowElapsedMessage(order) distinguishes passive reads from recovery of a handed-out payment. Only the note beside the keystore proves that none was. */
export function formatTokenWindowElapsedMessage({ status, preparedAt, id, stateDir, keystore, wallet } = {}) {
  let db, unpaid = false;
  try { db = new DatabaseSync(join(realpathSync(dirname(keystore)), paymentLockFile(wallet)), { readOnly: true });
    unpaid = db.prepare('SELECT max(given) <= 0 AS unpaid FROM handouts WHERE id = ? OR (id = ? AND -given <= ?)').get(id, status === 'approved' ? id : realpathSync(stateDir), Date.parse(preparedAt)).unpaid === 1;
  } catch { /* no proof */ } finally { db?.close(); }
  const paymentLine = PAID_PURCHASE_STATUSES.has(status) || PAID_ENDED_STATUSES.has(status)
    ? 'A payment was handed out for the saved purchase.'
    : (UNPAID_OPEN_STATUSES.has(status) || status === 'expired' || UNPAID_REFUSED_STATUSES.has(status)
      ? (unpaid ? 'No payment was handed out for the saved purchase.' : 'It is not known whether anything was paid.')
      : 'Whether a payment was handed out could not be determined from the saved state.');
  const recovery = PAID_PURCHASE_STATUSES.has(status) ? ` ${LATE_RECOVERY}` : '';
  return `The 14-minute token window has ended. The passive command can no longer read this purchase. This start signed and sent nothing. ${paymentLine}${recovery} Check the wallet's payments before starting any new purchase.`;
}

/** TOKEN_WINDOW_ELAPSED_MESSAGE is the fallback elapsed-window message when no saved status is supplied. */
export const TOKEN_WINDOW_ELAPSED_MESSAGE = formatTokenWindowElapsedMessage();

const refusal = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra });

async function isRegularFile(path, fsOps = nodeFs) {
  try {
    const info = await fsOps.lstat(path);
    return info.isFile();
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw refusal('state_dir_invalid', 'the state directory could not be inspected', { cause: error });
  }
}

/** hasSavedPurchaseDb(stateDir) returns true when `<stateDir>/purchases.sqlite` is a regular file. */
export const hasSavedPurchaseDb = (stateDir, fsOps = nodeFs) => isRegularFile(join(stateDir, DATABASE_FILE), fsOps);

const olderCopy = (dir) => refusal('unresolved_payment', `Do not pay again: the note beside the keystore says that the payment of the order in ${JSON.stringify(basename(dir))} was started, but that directory shows an earlier state or does not know the order, so put its newest copy back and run buy again, or ask for help if there is none.`);
const missingNote = (dir, file) => refusal('unresolved_payment', `Do not pay again: the note beside the wallet file (${file}) is missing or does not know the order in ${JSON.stringify(basename(dir))}, so it can't be seen whether this order was paid. Nothing was sent now. Put the note back (its newest copy) beside the wallet file and run buy again, or ask for help.`);

async function checkPurchaseStore(dir, fsOps, intent, requiredId, handedOut) {
  const path = join(dir, DATABASE_FILE), name = JSON.stringify(basename(dir));
  let db, found, previous;
  try {
    let info;
    try { info = await fsOps.lstat(path); }
    catch (error) {
      if (!requiredId && ['ENOENT', 'ENOTDIR'].includes(error?.code)) return;
      throw error;
    }
    if (!info.isFile()) throw new TypeError('invalid purchase store');
    db = new DatabaseSync(path, { readOnly: true });
    db.exec('BEGIN');
    const started = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'operations'").get();
    if (requiredId) {
      // The handoff is saved before the payment is started, so a store without it is older than the note.
      if (handedOut && !db.prepare("SELECT 1 FROM operation_events WHERE operation_id = ? AND type = 'payment_handoff'").get(requiredId)) throw olderCopy(dir);
      const row = db.prepare("SELECT status, terms FROM operations WHERE kind = 'purchase' AND id = ?").get(requiredId);
      previous = JSON.parse(row.terms);
      if (buyerWallet(previous.buyer.wallet) !== buyerWallet(intent.terms.buyer.wallet) || classifySavedPurchase({ status: row.status }).state === 'unsupported') {
        throw new TypeError('the saved payer or purchase state could not be verified');
      }
    }
    if (started) {
      const { blocksPurchase } = await import('./paid-orders.mjs');
      found = await blocksPurchase(db, dir, intent);
    }
  } catch (cause) {
    if (cause?.code === 'unresolved_payment') throw cause;
    throw refusal('unresolved_payment', `The purchase store could not be checked. A payment may already have been sent in ${name}. Inspect that state directory before starting a new purchase.`, { cause });
  } finally { db?.close(); }
  if (found) {
    throw refusal('unresolved_payment', `A payment may already have been sent or delivery may still be pending in ${name}. Do not pay again. Inspect that purchase. If the handoff is open, run buy in its original state directory with a new --result to check it.`);
  }
  return previous;
}

/** Check sibling payments, and with an intent also open paid orders for this buyer, seller and Listing. */
export async function assertNoUnresolvedPayment(stateDir, fsOps = nodeFs, intent) {
  const shared = dirname(resolve(stateDir));
  const names = await fsOps.readdir(shared).catch((cause) => {
    if (cause?.code === 'ENOENT') return [];
    throw refusal('state_dir_invalid', 'the directory of the state directories could not be read', { cause });
  });
  for (const name of names) await checkPurchaseStore(join(shared, name), fsOps, intent);
}

/** hasRunLockFile(stateDir) returns true when `<stateDir>/run.lock.sqlite` is a regular file. */
export const hasRunLockFile = (stateDir, fsOps = nodeFs) => isRegularFile(join(stateDir, LOCK_FILE), fsOps);

function isBusyError(error) {
  const text = String(error?.message ?? error);
  return error?.errcode === 5 || /database is locked|SQLITE_BUSY|database table is locked/i.test(text);
}

/**
 * acquireRunLock(stateDir) acquires a kernel-released exclusive SQLite lock on `<stateDir>/run.lock.sqlite` with zero
 * busy timeout. Throws Error `state_dir_busy` when another run holds the lock, or `state_dir_invalid` if the lock file
 * cannot be opened safely. Returns `{ release() }`, which is idempotent.
 */
export async function acquireRunLock(stateDir) {
  const { release } = await lockFile(join(stateDir, LOCK_FILE));
  return Object.freeze({ release });
}

async function lockFile(path, shared = false) {
  let handle;
  try {
    handle = await nodeFs.open(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  } catch (cause) {
    throw refusal('state_dir_invalid', 'the run lock file could not be opened', { cause });
  } finally {
    await handle?.close().catch(() => {});
  }
  let db, locked = false, released = false;
  try {
    db = new DatabaseSync(path);
    db.exec('PRAGMA busy_timeout = 0');
    if (shared) {
      // Hold the lock across COMMIT so a crash leaves a durable reference before the client can hand out the payment.
      db.exec('PRAGMA locking_mode = EXCLUSIVE; PRAGMA synchronous = EXTRA; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS purchases (dir TEXT PRIMARY KEY, id TEXT NOT NULL); CREATE TABLE IF NOT EXISTS handouts (id TEXT PRIMARY KEY, given INTEGER NOT NULL)');
    } else db.exec('BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS run_lock (id INTEGER PRIMARY KEY);');
    locked = true;
  } catch (cause) {
    db?.close();
    if (isBusyError(cause)) throw refusal('state_dir_busy', 'another run is using this state directory', { cause });
    throw refusal('state_dir_invalid', 'the run lock could not be acquired', { cause });
  }
  return Object.freeze({
    db,
    release() {
      if (released) return;
      released = true;
      if (locked) {
        try { db.exec('ROLLBACK'); } catch { /* connection already rolled back */ }
        locked = false;
      }
      try { if (db.isOpen) db.close(); } catch { /* already closed */ }
    },
  });
}

function paymentLockFile(wallet) {
  let payer;
  try { payer = normalizeDemosAddress(wallet).slice(2); }
  catch { throw refusal('wallet_address_invalid', 'the buyer address must be a Demos address'); }
  return '.testnet-buy-' + createHash('sha256').update(payer).digest('hex') + '.sqlite';
}

// Serialize unpaid starts sharing a state parent or a keystore directory. The keystore directory also remembers
// handoffs across parents. A reference is never itself evidence of payment or of a safe release.
export async function acquirePaymentGuard({ stateDir, keystore, intent, unpaidId = null }) {
  const file = paymentLockFile(intent.terms.buyer.wallet);
  const dir = await nodeFs.realpath(stateDir).catch(async (error) => {
    if (error?.code === 'ENOTDIR') throw refusal('state_dir_invalid', 'the state directory parent is not a directory', { cause: error });
    if (error?.code !== 'ENOENT') throw error;
    const root = await nodeFs.realpath(dirname(resolve(stateDir))).catch(cause => {
      throw refusal('state_dir_invalid', 'the state directory parent could not be resolved', { cause });
    });
    return join(root, basename(stateDir));
  });
  const home = await nodeFs.realpath(dirname(keystore)).catch(cause => {
    throw refusal('keystore_dir_invalid', 'the keystore directory could not be resolved', { cause });
  });
  const parent = dirname(dir);
  const locks = [];
  const release = () => { for (const lock of locks) lock.release(); };
  if (unpaidId && !(await isRegularFile(join(home, file)))) throw missingNote(dir, file); // before a lock makes a new, empty note
  try {
    for (const root of new Set([parent, home])) locks.push(await lockFile(join(root, file), true));
    await assertNoUnresolvedPayment(dir, nodeFs, intent);
    const { db } = locks.at(-1);
    const forget = db.prepare('DELETE FROM purchases WHERE dir = ? AND id = ?');
    // 0: reserved, nothing handed out. 1: the payment was started; kept for good, also after the delivery. A note without a row is from
    // an earlier version and can be either, so it counts as started.
    const given = id => db.prepare('SELECT given FROM handouts WHERE id = ?').get(id)?.given;
    if (given(unpaidId) === 1) throw olderCopy(dir); // the note can be gone after the delivery
    if (unpaidId && given(unpaidId) === undefined && (given(dir) === undefined || -given(dir) > Date.parse(readSavedPurchaseMeta(dir)?.preparedAt) || readSavedPurchaseMeta(dir)?.status === 'approved')) throw missingNote(dir, file);
    if (!unpaidId) { db.prepare('INSERT OR IGNORE INTO handouts (id, given) VALUES (?, ?)').run(dir, -Date.now()); db.exec('COMMIT; BEGIN EXCLUSIVE'); } // minus the time of the folder's first start; an order from before it is not from this note
    for (const saved of db.prepare('SELECT dir, id FROM purchases').all()) {
      const terms = await checkPurchaseStore(saved.dir, nodeFs, intent, saved.id, given(saved.id) !== 0);
      // The order check applies to this seller and Listing. Never forget a different open order.
      if (terms.seller.claim === intent.terms.seller.claim && terms.listing.listingId === intent.terms.listing.listingId) {
        forget.run(saved.dir, saved.id);
      }
    }
    return {
      reserve(id) {
        if (typeof id !== 'string' || !id) throw refusal('state_dir_invalid', 'a retained purchase is required');
        db.prepare('INSERT INTO purchases (dir, id) VALUES (?, ?)').run(dir, id);
        db.prepare('INSERT OR IGNORE INTO handouts (id, given) VALUES (?, 0)').run(id);
        db.exec('COMMIT');
      },
      handOut(id) { db.prepare('INSERT OR REPLACE INTO handouts (id, given) VALUES (?, 1)').run(id); },
      delivered(id) { forget.run(dir, id); },
      release,
    };
  } catch (error) {
    release();
    throw error;
  }
}

// Paid recovery runs without the new-purchase guard. While still holding the run
// lock, retire only this handoff after verified payment and delivery. A saved
// status by itself (including an already-delivered startup) is insufficient.
export async function finishPaidResume({ stateDir, keystore, retained, record }) {
  if (!record.success || record.purchaseId !== retained.id || record.stop?.reason !== 'none'
    || !PAID_PURCHASE_STATUSES.has(retained.status)
    || !record.readback.some(row => row.read === 'verify-deal' && row.result === 'verified')
    || record.readback.some(row => row.result === 'incomplete')) return false;
  const dir = await nodeFs.realpath(stateDir);
  const home = await nodeFs.realpath(dirname(keystore));
  const path = join(home, paymentLockFile(retained.terms.buyer.wallet));
  if (!(await isRegularFile(path))) return false;
  const { db, release } = await lockFile(path, true);
  try {
    if (!db.prepare('SELECT 1 FROM purchases WHERE dir = ? AND id = ?').get(dir, retained.id)) return false;
    const file = join(dir, DATABASE_FILE);
    if (!(await isRegularFile(file))) return false;
    const store = new DatabaseSync(file, { readOnly: true });
    try {
      store.exec('BEGIN');
      const [row, extra] = store.prepare("SELECT id, account_id, status, state, terms FROM operations WHERE kind = 'purchase' LIMIT 2").all();
      if (!row || extra || row.id !== retained.id || row.account_id !== retained.accountId
        || !isDeepStrictEqual(JSON.parse(row.terms), retained.terms)
        || classifySavedPurchase({ status: row.status, state: JSON.parse(row.state) }).code !== 'purchase_already_delivered') return false;
      db.prepare('DELETE FROM purchases WHERE dir = ? AND id = ?').run(dir, retained.id);
      db.exec('COMMIT');
      return true;
    } finally { store.close(); }
  } finally { release(); }
}

/**
 * resumableHostSuspensionId(operation) returns the saved suspension id only when the suspension cause is in
 * HOST_STOP_SUSPENSION_CAUSES and the id is a non-empty string; otherwise returns null.
 */
export function resumableHostSuspensionId(operation) {
  const suspension = operation?.state?.protocol?.sellerSuspension;
  if (!suspension || typeof suspension.id !== 'string' || suspension.id.length === 0) return null;
  return HOST_STOP_SUSPENSION_CAUSES.has(suspension.cause) ? suspension.id : null;
}

/** hasNonHostSuspension(operation) returns true when a saved suspension is not a resumable host stop. */
export function hasNonHostSuspension(operation) {
  return Boolean(operation?.state?.protocol?.sellerSuspension) && resumableHostSuspensionId(operation) === null;
}

/**
 * classifySavedPurchase(operation) classifies the retained purchase as `{ state: 'open' }`,
 * `{ state: 'ended', code, status, message }`, or `{ state: 'unsupported', code, status, message }`.
 */
export function classifySavedPurchase(operation) {
  const status = operation?.status;
  const stage = operation?.state?.protocol?.stage;
  if (status === 'settled_verified') {
    if (FINAL_DELIVERY_STAGES.has(stage)) {
      return {
        state: 'ended',
        code: 'purchase_already_delivered',
        status: 'delivered',
        message: 'The saved purchase is already delivered; a new purchase needs a new state directory.',
      };
    }
    if (hasNonHostSuspension(operation)) {
      return { state: 'ended', code: 'purchase_suspended', status: 'settled_verified', message: PURCHASE_SUSPENDED_MESSAGE };
    }
    return { state: 'open' };
  }
  if (status === 'cancelled') {
    return {
      state: 'ended',
      code: 'purchase_cancelled',
      status: 'cancelled',
      message: 'The saved purchase was cancelled; a transfer sent earlier can still arrive and settle it. Check the wallet\'s payments before starting a new purchase in a new state directory.',
    };
  }
  if (status === 'expired') {
    return {
      state: 'ended',
      code: 'purchase_expired',
      status: 'expired',
      message: 'The saved purchase expired without payment; a new purchase needs a new state directory.',
    };
  }
  if (REFUSED_STATUSES.has(status)) {
    return {
      state: 'ended',
      code: 'purchase_refused',
      status,
      message: `The saved purchase ended (${status}); a new purchase needs a new state directory.${endedPaymentNote(status)}`,
    };
  }
  if (OPEN_STATUSES.has(status)) {
    if (hasNonHostSuspension(operation)) {
      return { state: 'ended', code: 'purchase_suspended', status, message: PURCHASE_SUSPENDED_MESSAGE };
    }
    return { state: 'open' };
  }
  return {
    state: 'unsupported',
    code: 'unexpected_purchase_state',
    status: typeof status === 'string' ? status : 'unknown',
    message: 'The saved purchase is in a state that this command cannot continue; this start signed and paid nothing. Check the wallet\'s payments before starting any new purchase.',
  };
}

function mismatch(field, message) {
  return refusal('resume_selector_mismatch', message, { field });
}

/**
 * checkResumeMatch({ operation, selection, buyerAddress, feeCeilingOs }) verifies before any network or seller request
 * that the command line matches the saved purchase on listingId, listingVersion, seller, buyerAddress and that the
 * fee ceiling covers the saved purchase price. Throws Error `resume_selector_mismatch` with `field` naming the difference.
 */
export function checkResumeMatch({ operation, selection, buyerAddress, feeCeilingOs }) {
  const terms = operation?.terms;
  if (terms?.listing?.listingId !== selection.listingId) {
    throw mismatch('listingId', 'the command line listingId differs from the saved purchase');
  }
  if (terms?.listing?.version !== selection.version) {
    throw mismatch('listingVersion', 'the command line listingVersion differs from the saved purchase');
  }
  if (terms?.seller?.claim !== selection.seller) {
    throw mismatch('seller', 'the command line seller differs from the saved purchase');
  }
  if (buyerWallet(terms?.buyer?.wallet) !== buyerWallet(buyerAddress)) {
    throw mismatch('buyerAddress', 'the command line buyerAddress differs from the saved purchase');
  }
  const savedPrice = terms?.price?.amountOs;
  if (typeof savedPrice !== 'string' || !POSITIVE_OS.test(savedPrice)) {
    throw mismatch('price', 'the saved purchase price is missing or malformed');
  }
  if (typeof feeCeilingOs === 'string' && POSITIVE_OS.test(feeCeilingOs) && BigInt(feeCeilingOs) < BigInt(savedPrice)) {
    throw mismatch('price', 'the command line fee ceiling is below the saved purchase price');
  }
}

/**
 * checkResumeListingMatch({ operation, verified }) verifies that the freshly verified Listing matches the saved
 * purchase's listingId, listingVersion, contentHash, seller claim, payee and price.
 */
export function checkResumeListingMatch({ operation, verified }) {
  const terms = operation?.terms;
  if (verified?.listingId !== terms?.listing?.listingId) throw mismatch('listingId', 'the verified listingId differs from the saved purchase');
  if (verified?.version !== terms?.listing?.version) throw mismatch('listingVersion', 'the verified listingVersion differs from the saved purchase');
  if (verified?.contentHash !== terms?.listing?.contentHash) throw mismatch('listing', 'the verified Listing hash differs from the saved purchase');
  if (verified?.seller !== terms?.seller?.claim) throw mismatch('seller', 'the verified seller differs from the saved purchase');
  if (verified?.payee !== terms?.seller?.payee) throw mismatch('seller', 'the verified seller payee differs from the saved purchase');
  if (verified?.price?.amountOs !== terms?.price?.amountOs) throw mismatch('price', 'the verified Listing price differs from the saved purchase');
}

/**
 * computeTokenWindowEnd(operation, { clock, now, tokenWindowMs }) derives the monotonic token window end from the saved
 * `terms.preparedAt`, using the same rule as readback. Throws Error `buyer_readback_window_invalid` for an invalid clock
 * or prepare timestamp.
 */
export function computeTokenWindowEnd(operation, { clock, now, tokenWindowMs = 840_000 }) {
  const preparedAt = operation?.terms?.preparedAt;
  const epoch = now();
  const preparedMs = typeof preparedAt === 'string' ? Date.parse(preparedAt) : NaN;
  if (!Number.isSafeInteger(epoch) || epoch < 1 || Number.isNaN(preparedMs) || new Date(preparedMs).toISOString() !== preparedAt || preparedMs > epoch) {
    throw refusal('buyer_readback_window_invalid', 'the retained purchase has no valid prepare time to bound its token window');
  }
  const remainingMs = tokenWindowMs - (epoch - preparedMs);
  return { remainingMs, tokenWindowEnd: remainingMs <= 0 ? clock.now() : clock.now() + remainingMs };
}

/**
 * readSavedPurchaseMeta(stateDir) reads `{ status, preparedAt }` for the sole saved purchase row in read-only mode,
 * or returns null when no single purchase row can be read. Never writes and never throws.
 */
export function readSavedPurchaseMeta(stateDir) {
  let db;
  try {
    db = new DatabaseSync(join(stateDir, DATABASE_FILE), { readOnly: true });
    const rows = db.prepare("SELECT status, terms FROM operations WHERE kind = 'purchase' LIMIT 2").all();
    if (rows.length !== 1) return null;
    let preparedAt = null;
    try { preparedAt = JSON.parse(rows[0].terms)?.preparedAt ?? null; } catch { preparedAt = null; }
    return { status: typeof rows[0].status === 'string' ? rows[0].status : null, preparedAt: typeof preparedAt === 'string' ? preparedAt : null };
  } catch {
    return null;
  } finally {
    try { if (db?.isOpen) db.close(); } catch { /* already closed */ }
  }
}

/**
 * formatMismatchMessage(field, options) returns one sentence naming the differing field and what this start did.
 * When the saved purchase is at or past payment handoff, it states that a payment may already have been sent and
 * names the recovery action appropriate for whether the 14-minute token window is still open.
 */
export function formatMismatchMessage(field, { status, requested = false, windowElapsed = false } = {}) {
  const thisStart = requested ? 'This start paid nothing.' : 'This start requested and paid nothing.';
  if (PAID_PURCHASE_STATUSES.has(status)) {
    const followUp = windowElapsed
      ? `The passive command can no longer read this purchase. ${LATE_RECOVERY}`
      : 'Run readback on this same state directory before starting any new purchase.';
    return `The saved purchase differs on: ${field}. ${thisStart} A payment may already have been sent for the saved purchase. ${followUp}`;
  }
  if (status === undefined || status === null || (!UNPAID_OPEN_STATUSES.has(status) && status !== 'expired' && !REFUSED_STATUSES.has(status))) {
    return `The saved purchase differs on: ${field}. ${thisStart} Check the wallet's payments before starting any new purchase.`;
  }
  return `The saved purchase differs on: ${field}. ${thisStart}${endedPaymentNote(status)}`;
}
