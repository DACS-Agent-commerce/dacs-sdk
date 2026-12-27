// Continuation checks and exclusive run lock for `testnet-buy.mjs buy` on an existing state directory.
// Uses only Node built-ins; touches no package code.
import { constants } from 'node:fs';
import * as nodeFs from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const LOCK_FILE = 'run.lock.sqlite';
const DATABASE_FILE = 'purchases.sqlite';
const POSITIVE_OS = /^[1-9][0-9]*$/;
const FINAL_DELIVERY_STAGES = new Set(['delivery-ready', 'delivered']);
/** PAID_PURCHASE_STATUSES names saved statuses at or past the payment handoff. */
export const PAID_PURCHASE_STATUSES = new Set(['payment_handoff', 'broadcast_reported', 'payment_uncertain', 'settled_verified']);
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

/** formatTokenWindowElapsedMessage({ status }) explains that this version can no longer read the purchase after 14 minutes. */
export function formatTokenWindowElapsedMessage({ status } = {}) {
  const paymentLine = PAID_PURCHASE_STATUSES.has(status) || PAID_ENDED_STATUSES.has(status)
    ? 'A payment was handed out for the saved purchase.'
    : (UNPAID_OPEN_STATUSES.has(status) || status === 'expired' || UNPAID_REFUSED_STATUSES.has(status)
      ? 'No payment was handed out for the saved purchase.'
      : 'Whether a payment was handed out could not be determined from the saved state.');
  return `The 14-minute token window has ended; this version can no longer read this purchase. This start signed and sent nothing. ${paymentLine} Check the wallet's payments before starting any new purchase.`;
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
  const path = join(stateDir, LOCK_FILE);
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
    db.exec('BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS run_lock (id INTEGER PRIMARY KEY);');
    locked = true;
  } catch (cause) {
    db?.close();
    if (isBusyError(cause)) throw refusal('state_dir_busy', 'another run is using this state directory', { cause });
    throw refusal('state_dir_invalid', 'the run lock could not be acquired', { cause });
  }
  return Object.freeze({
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
  if (terms?.buyer?.wallet !== buyerAddress) {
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
      ? 'This version can no longer read this purchase; check the wallet\'s payments before starting any new purchase.'
      : 'Run readback on this same state directory before starting any new purchase.';
    return `The saved purchase differs on: ${field}. ${thisStart} A payment may already have been sent for the saved purchase. ${followUp}`;
  }
  if (status === undefined || status === null || (!UNPAID_OPEN_STATUSES.has(status) && status !== 'expired' && !REFUSED_STATUSES.has(status))) {
    return `The saved purchase differs on: ${field}. ${thisStart} Check the wallet's payments before starting any new purchase.`;
  }
  return `The saved purchase differs on: ${field}. ${thisStart}${endedPaymentNote(status)}`;
}
