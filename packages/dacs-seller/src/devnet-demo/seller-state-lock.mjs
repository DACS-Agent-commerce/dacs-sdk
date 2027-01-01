// Seller records: one process owns a seller state directory (its approval
// ledger, journal binding and issuance journals) for its whole lifetime.
// The lock file is published whole (a synced temporary file linked into
// place, so it is never seen partly written) and names its holder's host,
// process lease, pid and namespace. The holder's exit is proven only by its
// kernel lease on this directory (process-lease.mjs) being free on this boot;
// then the lock is taken over. Anything else refuses.
import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { leaseFile, leaseHolderState, PROCESS_LEASE_ID, PROCESS_NAMESPACE, takeLease } from '../dacs/process-lease.mjs';

export const SELLER_STATE_LOCK_FILE = 'seller-state.lock';
const FORMAT = 'dacs-seller-state-lock/v2';
const FIELDS = ['format', 'host', 'process', 'pid', 'namespace', 'acquiredAt'];
const NAMESPACE_FIELDS = { ns: /^\d{1,20}$/, boot: /^(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|bt\d{1,20})$/, start: /^\d{1,20}$/ };
const TAKEOVER = 'takeover';
export const SELLER_STATE_LOCK_REFUSALS = Object.freeze({
  held: 'seller state directory is in use by another live operator process (seller-state.lock); nothing was read or written: stop that operator first, one operator per state directory',
  doubt: 'seller state directory is locked by an operator process that cannot be proven gone (seller-state.lock names another host or boot, is unreadable, or its holder lease cannot be checked); nothing was read or written: confirm that no operator uses this state directory on any host, then remove seller-state.lock by hand',
  takeover: 'seller state directory\'s previous operator process has exited, but the takeover section (holders/takeover.sqlite) could not be entered: this error\'s cause says why (for example a damaged or unreadable file); fix that, then start again; seller-state.lock is not the problem and need not be removed',
});

// The message ends with the lock file's path: the ledger's writer lock has the same file name in another directory.
const refuse = (reason, path, cause) => Object.assign(new Error(`${SELLER_STATE_LOCK_REFUSALS[reason]}; lock file: ${path}`, cause ? { cause } : undefined), { code: 'seller_state_locked', reason });
const plainObject = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const exactNamespace = (value) => value === null || (plainObject(value, Object.keys(NAMESPACE_FIELDS))
  && Object.entries(NAMESPACE_FIELDS).every(([key, pattern]) => typeof value[key] === 'string' && pattern.test(value[key])));
const exactRecord = (value) => plainObject(value, FIELDS) && value.format === FORMAT && typeof value.host === 'string'
  && typeof value.process === 'string' && Number.isSafeInteger(value.pid) && value.pid > 0
  && Number.isSafeInteger(value.acquiredAt) && value.acquiredAt >= 0 && exactNamespace(value.namespace);
// A retained attempt records the text we published. Validate its shape without probing a past holder.
export function isSellerLockText(text) {
  if (typeof text !== 'string') return false;
  const record = JSON.parse(text);
  return exactRecord(record) && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(record.process)
    && text === JSON.stringify(record) + '\n';
}
const lockRecord = (at) => ({ format: FORMAT, host: hostname(), process: PROCESS_LEASE_ID, pid: process.pid,
  namespace: PROCESS_NAMESPACE && { ns: PROCESS_NAMESPACE.ns, boot: PROCESS_NAMESPACE.boot, start: PROCESS_NAMESPACE.start }, acquiredAt: at });
function acquiredAtOrThrow(at) {
  if (!Number.isSafeInteger(at) || at < 0) throw new TypeError(`seller state lock clock must return a non-negative safe integer, got ${typeof at === 'number' ? at : typeof at}`);
  return at;
}

/** The largest holder lease file a reader lets SQLite open: SQLite's largest page. */
export const HOLDER_LEASE_PROBE_MAX_BYTES = 65_536;
// The files SQLite reads beside a database on its own, which no bound on the database file covers.
const SQLITE_SIDE_FILES = ['-journal', '-wal', '-shm'];

const holderAnswer = (state, liveness, holder) => Object.freeze({ state, liveness, holder });
const ABSENT = holderAnswer('absent', null, null);

// The holder classification: 'held' while the lock's holder runs (this
// process included), 'exited' when its lease on this directory proves it gone
// on this host and boot, and 'doubt' for anything else: another host, no
// identity, a malformed record, an unprovable lease. `probe(directory, record)`
// answers the holder's liveness.
function holderState(directory, text, probe) {
  if (text === null) return ABSENT;
  let record = null;
  try { record = JSON.parse(text); } catch { /* malformed below */ }
  if (!exactRecord(record)) return holderAnswer('doubt', 'malformed', null);
  const holder = Object.freeze({ host: record.host, pid: record.pid, acquiredAt: record.acquiredAt });
  if (record.host !== hostname()) return holderAnswer('doubt', 'other-host', holder);
  if (!record.namespace || !PROCESS_NAMESPACE) return holderAnswer('doubt', 'no-identity', holder);
  const liveness = probe(directory, record);
  const state = liveness === 'this-process' || liveness === 'live' ? 'held' : liveness === 'exited' ? 'exited' : 'doubt';
  return holderAnswer(state, liveness, holder);
}

const lockState = (directory, text) => holderState(directory, text, leaseHolderState).state;

// lstat's answer, null for ENOENT; any other failure throws.
const lstatOrNull = (path) => { try { return lstatSync(path); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };
// leaseHolderState, run only when SQLite would read at most HOLDER_LEASE_PROBE_MAX_BYTES: the lease file is missing or not a
// regular file (then nothing is opened), or a regular file within the bound with no side file beside it.
function boundedLeaseProbe(directory, record) {
  const file = leaseFile(directory, record.process);
  try {
    const stat = lstatOrNull(file);
    if (stat?.isFile() && (stat.size > HOLDER_LEASE_PROBE_MAX_BYTES || SQLITE_SIDE_FILES.some((suffix) => lstatOrNull(file + suffix) !== null))) return 'lease-unbounded';
  } catch { return 'lease-unbounded'; }
  return leaseHolderState(directory, record);
}

/**
 * Classifies the seller state lock's holder from `text`, the lock file's text the caller read (null when there is none), in the
 * canonical state directory `directory`. Returns a frozen `{ state, liveness, holder }`:
 * - `state` is 'absent' (no lock), 'held' (its holder runs), 'exited' (its lease proves it gone) or 'doubt' (anything else);
 * - `liveness` is null when absent, 'malformed', 'other-host', 'no-identity', 'lease-unbounded', or leaseHolderState's answer;
 * - `holder` is a frozen `{ host, pid, acquiredAt }` from a well-formed record, else null.
 * The holder's lease file is opened (read-only, by leaseHolderState) only when it is at most HOLDER_LEASE_PROBE_MAX_BYTES with no
 * SQLite journal, WAL or shared-memory file beside it; otherwise liveness is 'lease-unbounded'. Never throws; writes nothing.
 */
export const sellerStateHolderState = (directory, text) => holderState(directory, text, boundedLeaseProbe);

// The lock's text, or null when there is none.
const readLock = (path) => { try { return readFileSync(path, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };
const readLockOrRefuse = (path) => { try { return readLock(path); } catch (error) { throw refuse('doubt', path, error); } };
const removeQuietly = (path) => { try { unlinkSync(path); } catch { /* already gone */ } };
function syncDirectory(directory) {
  const fd = openSync(directory, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
// Writes text to a new private temporary file beside path, synced to disk.
function writeTemporary(path, text) {
  const temporary = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const fd = openSync(temporary, 'wx', 0o600);
  let written = false;
  try { writeFileSync(fd, text); fsyncSync(fd); written = true; } finally { closeSync(fd); if (!written) removeQuietly(temporary); }
  return temporary;
}
// Removes the lock at path only while it still holds text. Returns whether it
// removed it.
function unlinkOwnLock(path, text) {
  if (readLock(path) !== text) return false;
  unlinkSync(path);
  return true;
}
// Removes the lock at path only while it still holds text, then syncs.
function removeOwnLock(directory, path, text) {
  if (unlinkOwnLock(path, text)) syncDirectory(directory);
}
// Publishes text at path, linked (never replacing) or renamed over the lock
// judged exited. Returns false when a lock was already there to link over. If
// any step after publication fails, the lock is removed while it is still this
// one before the error is rethrown: no published lock is left without a handle.
function publish(directory, path, text, replace) {
  const temporary = writeTemporary(path, text);
  try {
    if (replace) renameSync(temporary, path); else linkSync(temporary, path);
  } catch (error) {
    removeQuietly(temporary);
    if (error.code === 'EEXIST' && !replace) return false;
    throw error;
  }
  try {
    if (!replace) unlinkSync(temporary);
    syncDirectory(directory);
  } catch (error) {
    removeQuietly(temporary);
    try { removeOwnLock(directory, path, text); } catch { /* the first error explains the failure */ }
    throw error;
  }
  return true;
}
// Replaces the lock judged exited, inside a takeover section that one process
// at a time holds (SQLite's one write lock, which the kernel frees if it crashes).
// Inside it the lock is read again: a lock changed meanwhile is judged afresh.
// Returns false when the lock disappeared meanwhile.
function takeOver(directory, path, text) {
  const section = new Database(leaseFile(directory, TAKEOVER));
  try {
    // Not EXCLUSIVE: two starters that both hold the shared lock it begins with would refuse each other.
    try { section.exec('PRAGMA busy_timeout=0; PRAGMA journal_mode=MEMORY; BEGIN IMMEDIATE'); } catch (error) {
      const held = error?.code === 'SQLITE_BUSY' || error?.code === 'SQLITE_LOCKED';
      throw refuse(held ? 'held' : 'takeover', path, error);
    }
    const found = readLockOrRefuse(path);
    if (found === null) return false;
    const state = lockState(directory, found);
    if (state !== 'exited') throw refuse(state, path);
    return publish(directory, path, text, true);
  } finally {
    try { if (section.inTransaction) section.exec('ROLLBACK'); } finally { section.close(); }
  }
}

/**
 * Checks the lock, takes the process lease and publishes or takes over an exited lock,
 * then checks the store once and releases the lock on failure.
 * Rejects with code seller_state_locked and `reason` 'held' while another live
 * process (or this one) holds it, 'doubt' when its holder can't be proven
 * gone, or 'takeover' when its holder is proven gone but the takeover section
 * can't be entered for a reason other than contention (the error's cause says
 * which). The message names the lock file's path. Returns `{ path, held(), release() }`; held() is true while the lock is
 * not released and the lock file still holds this holder's record (a missing
 * file is false; any other read failure throws). release() is synchronous and idempotent,
 * removes the lock only while it is still this one, and throws if the lock
 * can't be removed or the directory can't be synced; after a throw, calling it
 * again retries. This process's lease is kept until it exits. Throws a
 * TypeError, before anything in `directory` is touched, when `now()` does not
 * return a non-negative safe integer (the lock's own check would not read it back).
 */
export async function acquireSellerStateLock(directory, { now = Date.now } = {}) {
  const { checkStoredOrders } = await import('../dacs/seller-start.mjs');
  return acquireLock(directory, now, checkStoredOrders);
}

// Backup reads a consistent snapshot under the same exclusive lock. It opens no orders.
export async function acquireSellerBackupLock(directory) {
  return acquireLock(directory, Date.now, null);
}

function acquireLock(directory, now, checkStart) {
  const text = `${JSON.stringify(lockRecord(acquiredAtOrThrow(now())))}\n`;
  const canonical = realpathSync(directory), path = join(canonical, SELLER_STATE_LOCK_FILE);
  const existing = readLockOrRefuse(path);
  if (existing !== null) { const state = lockState(canonical, existing); if (state !== 'exited') throw refuse(state, path); }
  takeLease(canonical);
  // One check, under the published lock: no other process can change the store after it.
  const finish = lock => {
    try { checkStart?.(canonical, undefined, { now }); return lock; }
    catch (error) { lock.release(); throw error; }
  };
  // A lock that vanishes between the failed link and its read was just
  // released: one fresh attempt follows.
  for (let attempt = 0; attempt < 2; attempt++) {
    if (publish(canonical, path, text, false)) return finish(lockHandle(canonical, path, text));
    const found = readLockOrRefuse(path);
    if (found === null) continue;
    const state = lockState(canonical, found);
    if (state !== 'exited') throw refuse(state, path);
    if (takeOver(canonical, path, text)) return finish(lockHandle(canonical, path, text));
  }
  throw refuse('doubt', path);
}
// A store opened under a state lock keeps that handle's proof, even across a later reopen of the directory.
const currentLocks = new Map();
export const sellerLockProof = directory => currentLocks.get(directory);

function lockHandle(directory, path, text) {
  let removed = false, released = false;
  // Each step is marked done only after it returns, so a call that threw can be
  // repeated: a failed removal is tried again, a failed sync is synced again.
  // held() is the ownership proof a composition re-reads: true only while the
  // lock is not released and its file still holds this holder's text.
  const held = () => !removed && !released && readLock(path) === text;
  currentLocks.set(directory, Object.freeze({ held, text }));
  return Object.freeze({ path, held, release: () => {
    if (released) return;
    if (!removed) removed = unlinkOwnLock(path, text);
    if (removed) syncDirectory(directory);
    released = true;
    if (currentLocks.get(directory)?.held === held) currentLocks.delete(directory);
  } });
}
