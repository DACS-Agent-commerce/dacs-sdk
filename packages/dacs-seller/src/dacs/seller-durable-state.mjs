import { admitSessionChallenge } from './session-challenge-limits.mjs';
import { assertKitOperationAdmitted } from '../kit-operation-guard.mjs';
// Opt-in host-local recovery for the SIMULATED seller adapter. This retains
// seller-authenticated application context beside the pinned SDK stores. It
// never obtains a buyer key or reconstructs facts from a cached HTTP answer.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createPublicKey, randomUUID, verify } from 'node:crypto';
import { closeSync, constants, existsSync, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import DatabaseSync from 'better-sqlite3';
import { isMainThread } from 'node:worker_threads';
import { admitRawJson, canonicalize, contentHash, createFsFencedSessionStore, createFsSellerReceiptStore, isCanonicalJobId, sha256Hex } from '@kynesyslabs/dacs';
import { anchorWriteMessage, canonicalSignature, verifyFixtureRecord } from './fixture-anchors.mjs';
import { leaseFile, leaseHolderState, PROCESS_LEASE_ID as PROCESS, PROCESS_NAMESPACE as NAMESPACE, ProcessLeaseError, takeLease as takeProcessLease } from './process-lease.mjs';

const CHALLENGE_PAGE_SIZE=128;
/** The domain every local journal-integrity signature starts with. */
export const SELLER_STATE_SIGNING_DOMAIN = 'dacs-chatgpt-plugin:offline-seller-state:v1:';
// user_version written on create and after the session-table upgrade. A larger
// value belongs to a newer runtime and is not opened.
export const SELLER_STATE_SCHEMA_VERSION = 2;
const clone = (v) => JSON.parse(JSON.stringify(v));
const same = (a, b) => canonicalize(a) === canonicalize(b);
const droppedByJson = (v) => v === undefined || typeof v === 'function' || typeof v === 'symbol';
// A challenge attempt as it is kept: its JSON form when that is an object with
// a lowercase hex presentation hash, else null (a malformed attempt).
function keptAttempt(attempt) {
  let kept;
  try { kept = clone(attempt); } catch { return null; }
  return kept && typeof kept === 'object' && !Array.isArray(kept) && typeof kept.presentationHash === 'string' && /^[0-9a-f]{64}$/.test(kept.presentationHash) ? kept : null;
}
const fail = (code, cause) => { throw new SellerRecoveryError(code, { cause }); };
const refuse = (code, detail, cause) => {
  const error = new SellerRecoveryError(code, cause === undefined ? undefined : { cause });
  error.message = `${code}: ${detail}`;
  throw error;
};
const sqliteUnreadable = (error) => {
  const text = String(error?.message ?? error);
  return error?.code === 'SQLITE_NOTADB' || error?.code === 'SQLITE_CORRUPT' || /not a database|malformed|corrupt/i.test(text);
};
// A job lock row's owner is `<pid>:<process>:<acquired ms>:<acquisition>`,
// then `:<namespace>` where this host names this process's boot and start.
// `<process>` is made once per realm and shared by every copy of this module
// and every store in it. Liveness comes from a lease the kernel releases when
// the process ends, never from the PID alone: on first opening a state
// directory the process takes an exclusive SQLite (POSIX) lock on
// `holders/<process>.sqlite` and holds it until exit. A row is live while its
// holder's lease is held; if the lease cannot be checked at all, the row is
// busy. `<namespace>` is `<PID namespace>.<boot>.<start>`: on Linux the inode
// of /proc/self/ns/pid, the boot id and the start ticks; elsewhere (macOS, the
// BSDs: one PID space per kernel) `0`, `kern.boottime` and the `ps` start
// second. A free lease proves an exit only for a holder on this boot (this
// kernel's lock table), so a row from another boot, or naming no namespace,
// stays busy. A PID names a process only inside its own namespace on its own
// boot, so a row's PID is consulted only when that matches this process's, and
// then only to keep the row busy: its PID still runs the process that took it.
// Rows written before this format (`<pid>:<uuid>`) name no lease and no
// namespace. Nothing here can prove their holder gone (its PID may be a live
// process in another PID namespace), so they stay busy until the operator's
// exact-row release. The acquisition time is shown to the operator only;
// nothing is reclaimed by age.
const OWNER = /^(\d+):([0-9a-f-]{36}):(\d{1,15}):[0-9a-f-]{36}(?::(\d{1,20})\.([0-9a-f-]{36}|bt\d{1,20})\.(\d{1,20}))?$/;
const LEGACY_OWNER = /^\d+:[0-9a-f-]{36}$/;
function lockHolder(row) {
  const match = OWNER.exec(row.owner);
  if (!match || Number(match[1]) !== row.pid) return null;
  return { process: match[2], acquiredAt: Number(match[3]), namespace: match[4] ? { ns: match[4], boot: match[5], start: match[6] } : null };
}
const thisProcessLock = (row) => lockHolder(row)?.process === PROCESS;
const sameBoot = (holder) => Boolean(NAMESPACE && holder.namespace && holder.namespace.boot === NAMESPACE.boot);
const sameNamespace = (holder) => sameBoot(holder) && holder.namespace.ns === NAMESPACE.ns;
const holderFile = leaseFile;
const privateEntry = (stat, kind) => stat[kind]() && !stat.isSymbolicLink() && stat.uid === process.getuid?.() && !(stat.mode & 0o077);
// Takes this process's lifetime lease on `dir` (process-lease.mjs), refusing as
// a recovery error when it can't be taken.
function takeLease(dir) {
  try { takeProcessLease(dir); } catch (error) { if (error instanceof ProcessLeaseError) fail(error.code); throw error; }
}
// Why a row is, or is not, reclaimable. Only 'exited' is: its holder ran on
// this boot of this kernel, so its lease is in this kernel's lock table, that
// lease can be taken, and it does not still run in this PID namespace.
// - 'this-process', 'live': its holder runs (its lease is held, or its PID here
//   still runs it);
// - 'other-boot': it names another boot (or another kernel sharing the
//   directory), whose holder no free lease here can prove gone;
// - 'no-identity': it, or this process, has no boot and start identity;
// - 'lease-unproven': it names this boot, and its lease can't be checked;
// - 'legacy-format' (`<pid>:<uuid>`) or 'unrecognised': it names no process.
function holderState(dir, row, holder) {
  if (!holder) return LEGACY_OWNER.test(row.owner) ? 'legacy-format' : 'unrecognised';
  return leaseHolderState(dir, { process: holder.process, pid: row.pid, namespace: holder.namespace });
}
const PROVEN_LIVE = new Set(['this-process', 'live']);
// Rows the operator can release: an exited holder, or one nothing here can
// check (another boot or kernel, no identity, no process), on the operator's
// word that every process that could hold it has stopped. A live holder, and a
// holder on this boot whose lease can't be checked, are refused.
const RELEASABLE = new Set(['exited', 'other-boot', 'no-identity', 'legacy-format', 'unrecognised']);
// The refusal code for a row in `state`, or null when it may be released.
const releaseRefusal = (state) => PROVEN_LIVE.has(state) ? 'seller_state_lock_live' : RELEASABLE.has(state) ? null : 'seller_state_lock_unproven';
// A busy answer on a row nothing proves alive or gone is reported once per row
// in this interval, so a held job is never silent.
const NOTICE_INTERVAL_MS = 10 * 60 * 1000;
// Pruning leaves lease files younger than this before the opening process
// started: a process takes its lease in one synchronous step after creating it.
const PRUNE_MIN_AGE_MS = 60 * 1000;
let identityWarned = false;
// The acquisition running in this async context: { api, jobId, owner }.
const running = new AsyncLocalStorage();

export class SellerRecoveryError extends Error {
  constructor(code, options) { super(code, options); this.code = code; this.status = 503; }
}

export const DEFAULT_SELLER_MAX_JOBS = 10000;

// Callback adapters must enforce maxBytes before decoding their wire reply.
const ANCHOR_REPLY_BYTES = 1024 * 1024, ANCHOR_TIMEOUT_MS = 10000;
// Room left in one anchor reply for the fixture receipt and the
// {status, artifact, receipt} wrapper around the artifact.
const ANCHOR_RECEIPT_RESERVE_BYTES = 16 * 1024;
/** Largest artifact anchor() accepts, in canonical JSON bytes, so its whole readback fits one anchor reply. */
export const SELLER_ANCHOR_ARTIFACT_BYTES = ANCHOR_REPLY_BYTES - ANCHOR_RECEIPT_RESERVE_BYTES;
const MAX_ANCHOR_ADDRESS_LENGTH = 512, MAX_BUYER_LENGTH = 512;

export async function createSellerDurableState({ dir, signer, listingPin, maxJobs = DEFAULT_SELLER_MAX_JOBS }) {
  if (typeof dir !== 'string' || !isAbsolute(dir) || !/^did:demos:agent:[0-9a-f]{64}$/.test(signer?.claim) || typeof signer.sign !== 'function' || !Number.isSafeInteger(maxJobs) || maxJobs < 1) fail('seller_state_configuration_invalid');
  // A worker shares the process's leases but not its realm: keep seller state on the main thread.
  if (!isMainThread) fail('seller_state_main_thread_required');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) || realpathSync(dir) !== dir) fail('seller_state_directory_unsafe');
  const key = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(signer.claim.slice(16), 'hex')]), format: 'der', type: 'spki' });
  const pin = clone(listingPin);
  // A store with only the session tables is upgraded once on open (below). The
  // upgrade is one way: an earlier build refuses the upgraded store as corrupt.
  const effectsSchema = [
    'CREATE TABLE seller_effects (id TEXT PRIMARY KEY, value TEXT NOT NULL)',
    'CREATE TABLE seller_settlements (id TEXT PRIMARY KEY, job TEXT NOT NULL, value TEXT NOT NULL)',
    'CREATE TABLE seller_anchors (address TEXT PRIMARY KEY, job TEXT NOT NULL, value TEXT NOT NULL)',
    'CREATE INDEX seller_anchors_job ON seller_anchors (job)',
  ];
  const sessionSchema = [
    'CREATE TABLE seller_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
    'CREATE TABLE seller_jobs (job TEXT PRIMARY KEY, revision INTEGER NOT NULL, value TEXT NOT NULL)',
    'CREATE TABLE seller_locks (job TEXT PRIMARY KEY, owner TEXT NOT NULL, pid INTEGER NOT NULL)',
  ];
  const schema = [...sessionSchema, ...effectsSchema];
  const path = join(dir, 'seller-state.sqlite');
  try {
    lstatSync(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    // Only unfinished initializers may precede the final database. Recheck
    // the path because another process may have published while we listed.
    if (readdirSync(dir).some(name => !/^seller-state-[0-9a-f-]{36}\.init(?:-journal)?$/.test(name)) && !existsSync(path)) fail('seller_state_missing_database');
    if (!existsSync(path)) {
      const pending = join(dir, `seller-state-${randomUUID()}.init`);
      const fd = openSync(pending, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      let initial;
      try {
        closeSync(fd);
        initial = new DatabaseSync(pending);
        initial.exec('PRAGMA synchronous=FULL; BEGIN IMMEDIATE');
        initial.exec(schema.join(';'));
        initial.pragma(`user_version = ${SELLER_STATE_SCHEMA_VERSION}`);
        initial.prepare('INSERT INTO seller_meta VALUES (?,?)').run('context', authenticated('context', 'context', null));
        initial.exec('COMMIT');
        initial.close(); initial = null;
        // Publish only a complete, authenticated database, without replacing
        // the winner of a concurrent initialization. No SQLite handle to the
        // temporary path remains open when the final path becomes visible.
        try { linkSync(pending, path); } catch (error) { if (error.code !== 'EEXIST') throw error; }
        const directory = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY);
        try { fsyncSync(directory); } finally { closeSync(directory); }
      } finally { try { initial?.close(); } finally { unlinkSync(pending); } }
    }
  }
  const file = lstatSync(path);
  if (!file.isFile() || file.isSymbolicLink() || file.uid !== process.getuid?.() || (file.mode & 0o077)) fail('seller_state_file_unsafe');
  if (file.size === 0) fail('seller_state_corrupt');
  takeLease(dir);
  let db;
  try { db = new DatabaseSync(path); }
  catch (error) {
    if (sqliteUnreadable(error)) refuse('seller_state_corrupt', 'seller state file is not a readable SQLite database', error);
    throw error;
  }
  const owned = new Map(); // jobId -> { owner, revision } for this store's held locks
  try {
    const peeked = Number(db.pragma('user_version', { simple: true }));
    if (Number.isSafeInteger(peeked) && peeked > SELLER_STATE_SCHEMA_VERSION) {
      refuse('seller_state_version_unsupported', `seller state schema version ${peeked} is newer than version ${SELLER_STATE_SCHEMA_VERSION}; refusing to read or downgrade it`);
    }
    db.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000');
  } catch (error) {
    try { db.close(); } catch { /* already closed */ }
    if (error instanceof SellerRecoveryError) throw error;
    if (sqliteUnreadable(error)) refuse('seller_state_corrupt', 'seller state file is not a readable SQLite database', error);
    throw error;
  }
  // The known schema the store has, from one read: 'effects', 'sessions' or null.
  function storedSchema() {
    const stored = db.prepare("SELECT sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").all().map(row => row.sql).sort();
    return same(stored, [...schema].sort()) ? 'effects' : same(stored, [...sessionSchema].sort()) ? 'sessions' : null;
  }
  function schemaVersion() {
    let version;
    try { version = Number(db.pragma('user_version', { simple: true })); }
    catch (error) { refuse('seller_state_corrupt', 'seller state schema version could not be read', error); }
    if (!Number.isSafeInteger(version) || version < 0) refuse('seller_state_corrupt', 'seller state schema version is not a usable integer');
    return version;
  }
  try {
    const version = schemaVersion();
    if (version > SELLER_STATE_SCHEMA_VERSION) refuse('seller_state_version_unsupported', `seller state schema version ${version} is newer than version ${SELLER_STATE_SCHEMA_VERSION}; refusing to read or downgrade it`);
    if (storedSchema() === null) fail('seller_state_corrupt');
  } catch (error) {
    try { db.close(); } catch { /* already closed */ }
    if (error instanceof SellerRecoveryError) throw error;
    if (sqliteUnreadable(error)) refuse('seller_state_corrupt', 'seller state file is not a readable SQLite database', error);
    throw error;
  }
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  function authenticated(kind, id, body) {
    const payload = { version: '1', kind, id, seller: signer.claim, listingPin: pin, body: clone(body) };
    const bytes = Buffer.from(`${SELLER_STATE_SIGNING_DOMAIN}${canonicalize(payload)}`);
    const signature = Buffer.from(signer.sign(bytes));
    if (signature.length !== 64 || !verify(null, bytes, key, signature)) fail('seller_state_signer_invalid');
    return JSON.stringify({ payload, signature: signature.toString('base64url') });
  }
  function verified(value, kind, id) {
    try {
      const envelope = JSON.parse(value);
      const { payload: p, signature } = envelope;
      if (Object.keys(envelope).sort().join(',') !== 'payload,signature' || Object.keys(p).sort().join(',') !== 'body,id,kind,listingPin,seller,version' || p.version !== '1' || p.kind !== kind || p.id !== id || p.seller !== signer.claim || !same(p.listingPin, pin) || typeof signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(signature)) fail('seller_state_corrupt');
      const sig = Buffer.from(signature, 'base64url');
      if (sig.toString('base64url') !== signature || !verify(null, Buffer.from(`${SELLER_STATE_SIGNING_DOMAIN}${canonicalize(p)}`), key, sig)) fail('seller_state_corrupt');
      return clone(p.body);
    } catch { fail('seller_state_corrupt'); }
  }
  try {
    const config = get('SELECT value FROM seller_meta WHERE key=?', 'context');
    if (!config) fail('seller_state_corrupt');
    verified(config.value, 'context', 'context');
    // Decided again under the write lock: another opener may have upgraded it.
    // A session-only predecessor gains the effects tables. Rows already there
    // stay. A newer user_version is refused again here, before that write.
    if (storedSchema() !== 'effects' || schemaVersion() !== SELLER_STATE_SCHEMA_VERSION) transaction(() => {
      const version = schemaVersion();
      if (version > SELLER_STATE_SCHEMA_VERSION) refuse('seller_state_version_unsupported', `seller state schema version ${version} is newer than version ${SELLER_STATE_SCHEMA_VERSION}; refusing to read or downgrade it`);
      const found = storedSchema();
      if (found === 'sessions') db.exec(effectsSchema.join(';'));
      else if (found !== 'effects') fail('seller_state_corrupt');
      if (schemaVersion() !== SELLER_STATE_SCHEMA_VERSION) db.pragma(`user_version = ${SELLER_STATE_SCHEMA_VERSION}`);
    });
    const fencedStore = await createFsFencedSessionStore({ dir: join(dir, 'sdk-agreements') });
    const receiptStore = await createFsSellerReceiptStore({ dir: join(dir, 'sdk-receipts') });
    function load(jobId) {
      const row = get('SELECT * FROM seller_jobs WHERE job=?', jobId);
      if (!row) return null;
      const stored = verified(row.value, 'session', jobId);
      if (stored.revision !== row.revision || stored.session.jobId !== jobId || !isCanonicalJobId(jobId)) fail('seller_state_corrupt');
      return stored;
    }
    function effect(id) {
      const row = get('SELECT value FROM seller_effects WHERE id=?', id);
      return row ? verified(row.value, 'effect', id) : null;
    }
    function putEffect(id, value) { run('INSERT INTO seller_effects VALUES (?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value', id, authenticated('effect', id, value)); }
    const buyerCommitment = (buyer) => typeof buyer === 'string' && buyer.length >= 1 && buyer.length <= MAX_BUYER_LENGTH
      ? `signature-buyer:${buyer}` : fail('seller_state_binding_invalid');
    const scopedJob = () => { const scope = running.getStore(); return scope?.api === api ? scope.jobId : fail('seller_state_fenced'); };
    // Called inside each job-scoped write transaction (an effect's intent and
    // its completion record alike) and as the last check before each effect:
    // the caller must be running this store's acquisition of `jobId`, and the
    // row must still be that acquisition's. A released or reclaimed holder is
    // fenced.
    function fence(jobId) {
      const held = owned.get(jobId), scope = running.getStore();
      if (held === undefined || held.finished || scope?.api !== api || scope.jobId !== jobId || scope.owner !== held.owner) fail('seller_state_fenced');
      if (get('SELECT owner FROM seller_locks WHERE job=?', jobId)?.owner !== held.owner) fail('seller_state_fenced');
      return held;
    }
    // One line per row and interval when withJob() stays busy on a row that
    // nothing here proves alive or gone; it names the job and the reason only.
    const noticed = new Map(); // `<job> <owner>` -> last notice (ms)
    function notice(jobId, owner, reason) {
      const key = `${jobId} ${owner}`, at = Date.now();
      if (at - (noticed.get(key) ?? -Infinity) < NOTICE_INTERVAL_MS) return;
      noticed.delete(key);
      if (noticed.size >= 1024) noticed.delete(noticed.keys().next().value);
      noticed.set(key, at);
      process.stderr.write(`seller-state: job ${jobId} stays busy: its lock row (${reason}) names no holder this process can prove exited; see inspectLocks() and releaseAbandonedLock()\n`);
    }
    // Removes the lease files of processes that have exited, that no row names
    // and that are older than this process by a margin (so none of its own, and
    // none still being created). It runs under the database write lock, so no
    // row can name one meanwhile, and removes each while holding its lock: a
    // process stalled between creating and locking its lease fails to open
    // instead (takeLease checks its file).
    function pruneLeases() {
      transaction(() => {
        const named = new Set(db.prepare('SELECT owner FROM seller_locks').all().map((row) => row.owner.split(':')[1]));
        for (const name of readdirSync(join(dir, 'holders'))) {
          const id = /^([0-9a-f-]{36})\.sqlite$/.exec(name)?.[1];
          if (!id || id === PROCESS || named.has(id)) continue;
          let probe;
          try {
            const stat = lstatSync(holderFile(dir, id));
            if (!privateEntry(stat, 'isFile') || stat.mtimeMs >= performance.timeOrigin - PRUNE_MIN_AGE_MS) continue;
            probe = new DatabaseSync(holderFile(dir, id), { readonly: true });
            probe.exec('PRAGMA busy_timeout=0; PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE');
            unlinkSync(holderFile(dir, id));
          } catch { /* held, unreadable or gone: kept */ } finally { try { probe?.close(); } catch { /* removed or kept either way */ } }
        }
      });
    }
    async function anchorRequest(operation, invoke) {
      const controller = new AbortController();
      let timer;
      const deadline = new Promise((_, reject) => { timer = setTimeout(() => {
        const cause = new DOMException(`anchor ${operation} timed out`, 'TimeoutError'); controller.abort(cause); reject(cause);
      }, ANCHOR_TIMEOUT_MS); });
      try {
        return await Promise.race([Promise.resolve().then(() => invoke({ signal: controller.signal, maxBytes: ANCHOR_REPLY_BYTES, timeoutMs: ANCHOR_TIMEOUT_MS })), deadline]);
      } finally { clearTimeout(timer); controller.abort(); }
    }
    async function readAnchorRecord(anchors, address) {
      const raw = await anchorRequest('read', options => anchors.read(address, options));
      let budget = ANCHOR_REPLY_BYTES;
      // Charges at most what JSON.stringify writes, so the exact byte check
      // decides: an array element writes its comma but not its index, and an
      // object member JSON drops writes nothing.
      const text = raw instanceof Uint8Array ? raw : JSON.stringify(raw, function (key, value) {
        budget -= (Array.isArray(this) ? 1 : droppedByJson(value) ? 0 : key.length + 1) + (typeof value === 'string' ? value.length : 0);
        if (budget < 0) throw new Error('anchor read exceeds decoded budget');
        return value;
      });
      if (typeof text === 'string' && Buffer.byteLength(text) > ANCHOR_REPLY_BYTES) throw new Error('anchor read exceeds byte limit');
      const record = admitRawJson(text instanceof Uint8Array ? text : Buffer.from(text), { maxBytes: ANCHOR_REPLY_BYTES });
      if (!record || typeof record !== 'object' || Array.isArray(record) || typeof record.status !== 'string') throw new Error('malformed anchor read');
      return record;
    }
    function anchorRow(address) {
      const row = typeof address === 'string' ? get('SELECT job,value FROM seller_anchors WHERE address=?', address) : null;
      if (!row) return null;
      const retained = verified(row.value, 'anchor', address);
      if (retained.jobId !== row.job || retained.logicalAddress !== address) fail('seller_state_corrupt');
      return retained;
    }
    const putAnchor = (value) => run('INSERT INTO seller_anchors VALUES (?,?,?) ON CONFLICT(address) DO UPDATE SET value=excluded.value',
      value.logicalAddress, value.jobId, authenticated('anchor', value.logicalAddress, value));
    // The exact artifact an anchor keeps, sends and compares, and its hash:
    // taken once from the caller's value, and refused before anything is kept
    // when it is not a JSON object or its readback could not fit one reply.
    function anchorArtifact(artifact) {
      let bytes, snapshot, hash;
      try { bytes = canonicalize(artifact); snapshot = JSON.parse(bytes); hash = contentHash(snapshot); } catch (error) { fail('seller_anchor_artifact_invalid', error); }
      if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) fail('seller_anchor_artifact_invalid');
      if (Buffer.byteLength(bytes) > SELLER_ANCHOR_ARTIFACT_BYTES) fail('seller_anchor_artifact_too_large');
      return { snapshot, hash };
    }
    // The writer authorization, checked before anything is kept: a throw, a
    // malformed value or a signature over another address or hash leaves no
    // intent and sends nothing. Returns its canonical base64url form.
    function authorizedWrite(logicalAddress, hash, authorize) {
      let value;
      try { value = canonicalSignature(authorize()); } catch (error) { fail('seller_anchor_authorization_invalid', error); }
      if (!verify(null, Buffer.from(anchorWriteMessage(logicalAddress, hash), 'utf8'), key, Buffer.from(value, 'base64url'))) fail('seller_anchor_authorization_invalid');
      return value;
    }
    // The one exit of an anchor readback: the receipt for exactly the retained
    // artifact, or a coded error that keeps its cause. A reply that could not
    // be read, or says anything but present, is held for reconciliation; a
    // present reply that is malformed or differs is invalid.
    async function authenticatedReadback(anchors, intent) {
      let record;
      try { record = await readAnchorRecord(anchors, intent.logicalAddress); } catch (error) { fail('seller_anchor_reconciliation_required', error); }
      if (record.status !== 'present') fail('seller_anchor_reconciliation_required', new Error(`anchor readback is ${record.status.slice(0, 64)}`));
      try {
        if (!Object.hasOwn(record, 'artifact') || !same(record.artifact, intent.artifact)) throw new Error('anchor readback differs from the retained artifact');
        if (verifyFixtureRecord(record, { logicalAddress: intent.logicalAddress, expectedWriter: signer.claim }) !== 'valid') throw new Error('anchor receipt does not authenticate the retained artifact');
      } catch (error) { fail('seller_anchor_reconciliation_invalid', error); }
      return record.receipt;
    }
    const pendingReleases = new Map();
    function release(jobId, owner) {
      run('DELETE FROM seller_locks WHERE job=? AND owner=?', jobId, owner);
      if (owned.get(jobId)?.owner === owner) owned.delete(jobId);
      pendingReleases.delete(jobId);
    }
    function releasePending() {
      for (const [jobId, owner] of pendingReleases) release(jobId, owner);
    }
    const api = {
      fencedStore,
      receiptStore,
      // The fence as a check, for a seller effect that leaves through another
      // journal (a native publication or wallet call): true while the caller
      // runs this store's acquisition of `jobId` and still holds its row,
      // otherwise seller_state_fenced. Call it with nothing awaited between
      // it and the effect (for example as that journal's authorize hook).
      assertHeld(jobId) { fence(jobId); return true; },
      context: () => {
        const row = get('SELECT value FROM seller_meta WHERE key=?', 'context');
        return row ? verified(row.value, 'context', 'context') : null;
      },
      retainContext(context) {
        transaction(() => {
          const row = get('SELECT value FROM seller_meta WHERE key=?', 'context');
          if (!row) fail('seller_state_corrupt');
          const previous = verified(row.value, 'context', 'context');
          if (previous === null) run('UPDATE seller_meta SET value=? WHERE key=?', authenticated('context', 'context', context), 'context');
          else if (!same(previous, context)) fail('seller_state_context_conflict');
        });
      },
      sessions: () => db.prepare('SELECT job FROM seller_jobs ORDER BY job').all().map(({ job }) => load(job).session),
      loadSession: (jobId) => load(jobId)?.session ?? null,
      saveSession(session) {
        const jobId = session.jobId;
        const committed = transaction(() => {
          const held = fence(jobId);
          const previous = load(jobId);
          if ((previous?.revision ?? 0) !== held.revision) fail('seller_state_fenced');
          if (!previous && get('SELECT COUNT(*) AS n FROM seller_jobs').n >= maxJobs) fail('seller_state_capacity');
          const revision = held.revision + 1;
          const value = authenticated('session', jobId, { revision, session });
          run('INSERT INTO seller_jobs VALUES (?,?,?) ON CONFLICT(job) DO UPDATE SET revision=excluded.revision,value=excluded.value', jobId, revision, value);
          return { held, revision };
        });
        committed.held.revision = committed.revision;
      },
      async withJob(jobId, action) {
        if (!isCanonicalJobId(jobId)) fail('seller_state_job_invalid');
        releasePending();
        // One acquisition per job per store, even after its row was released.
        if (owned.has(jobId)) fail('seller_state_busy');
        const owner = `${process.pid}:${PROCESS}:${Date.now()}:${randomUUID()}${NAMESPACE ? `:${NAMESPACE.ns}.${NAMESPACE.boot}.${NAMESPACE.start}` : ''}`;
        const { reclaimed, revision } = transaction(() => {
          const lock = get('SELECT * FROM seller_locks WHERE job=?', jobId);
          // Never reclaim by age, and never by PID alone. A row naming a
          // process is taken over only once that process has exited. A row
          // naming none (the earlier format) is never taken over: its PID may
          // be a live holder in another PID namespace. Only the release frees it.
          const state = lock ? holderState(dir, lock, lockHolder(lock)) : null;
          if (lock && state !== 'exited') {
            if (!PROVEN_LIVE.has(state)) notice(jobId, lock.owner, state);
            fail('seller_state_busy');
          }
          if (lock) run('DELETE FROM seller_locks WHERE job=? AND owner=?', jobId, lock.owner);
          // Reserve capacity atomically with the job lock, before admission.
          // Concurrent new jobs count as reservations until their lock releases.
          if (!load(jobId)) {
            // A process can exit before saving a session. Its reservation must
            // not occupy capacity forever just because this is a different job.
            // Use the same positive exit proof as takeover, under this write
            // transaction; live/unproven holders and saved sessions stay counted.
            for (const reservation of db.prepare('SELECT * FROM seller_locks WHERE job NOT IN (SELECT job FROM seller_jobs)').all()) {
              if (holderState(dir, reservation, lockHolder(reservation)) === 'exited') {
                run('DELETE FROM seller_locks WHERE job=? AND owner=?', reservation.job, reservation.owner);
              }
            }
            if (get(`SELECT
            (SELECT COUNT(*) FROM seller_jobs) +
            (SELECT COUNT(*) FROM seller_locks WHERE job NOT IN (SELECT job FROM seller_jobs)) AS n`).n >= maxJobs) fail('seller_state_capacity');
          }
          run('INSERT INTO seller_locks VALUES (?,?,?)', jobId, owner, process.pid);
          return { reclaimed: Boolean(lock), revision: load(jobId)?.revision ?? 0 };
        });
        owned.set(jobId, { owner, revision });
        if (reclaimed) process.stderr.write(`seller-state: reclaimed the lock on job ${jobId} left by a process that has exited\n`);
        let actionFailed = false;
        try { return await running.run({ api, jobId, owner }, () => action(load(jobId)?.session ?? null)); }
        catch (error) { actionFailed = true; throw error; }
        finally {
          // The action is over: nothing it started may write under this row,
          // whether or not the delete lands now. A failed delete keeps the entry
          // (close and the retry need it) but fenced.
          const held = owned.get(jobId);
          if (held?.owner === owner) held.finished = true;
          try { release(jobId, owner); }
          catch (error) { pendingReleases.set(jobId, owner); if (!actionFailed) throw error; }
        }
      },
      inspectLocks: () => db.prepare('SELECT job,owner,pid FROM seller_locks ORDER BY job').all().map((row) => {
        const held = lockHolder(row), reason = holderState(dir, row, held);
        return { job: row.job, owner: row.owner, pid: row.pid, process: held?.process ?? null, acquiredAt: held ? new Date(held.acquiredAt).toISOString() : null,
          boot: held?.namespace && NAMESPACE ? (sameBoot(held) ? 'this' : 'other') : null,
          pidNamespace: held?.namespace && NAMESPACE && sameBoot(held) ? (sameNamespace(held) ? 'this' : 'other') : null,
          holderExited: held ? reason === 'exited' : null, reason, thisProcess: thisProcessLock(row), thisInstance: owned.get(row.job)?.owner === row.owner };
      }),
      // Explicit operator action. It removes only that exact row: retained
      // sessions, effects and settlements are untouched. A live holder (this
      // process, a held lease, or its PID here still running it) is never
      // released (seller_state_lock_live), nor a holder on this boot whose
      // lease can't be checked (seller_state_lock_unproven). A row whose holder
      // has exited is released. A row of another boot, or naming no identity
      // or no process (the earlier format), is released on the operator's
      // word: only after every process that could hold it has stopped (for the
      // earlier format, every process of the earlier version that can open
      // this directory, in every container and PID namespace).
      releaseAbandonedLock({ job, owner } = {}) {
        if (!isCanonicalJobId(job) || typeof owner !== 'string') fail('seller_state_lock_invalid');
        return transaction(() => {
          const row = get('SELECT * FROM seller_locks WHERE job=? AND owner=?', job, owner);
          if (!row) fail('seller_state_lock_mismatch');
          const refusal = releaseRefusal(holderState(dir, row, lockHolder(row)));
          if (refusal) fail(refusal);
          run('DELETE FROM seller_locks WHERE job=? AND owner=?', job, owner);
          return { released: true, recordsChanged: 0 };
        });
      },
      // For a host that holds the seller state lock, so no other operator runs
      // on this directory: releases every row releaseAbandonedLock would
      // release, in one transaction, and returns them as [{ job, owner,
      // reason }]. A live holder (this process included) and a holder on this
      // boot whose lease can't be checked stay. Records are untouched.
      releaseStaleLocks() {
        return transaction(() => db.prepare('SELECT * FROM seller_locks ORDER BY job').all().flatMap((row) => {
          const reason = holderState(dir, row, lockHolder(row));
          if (releaseRefusal(reason)) return [];
          run('DELETE FROM seller_locks WHERE job=? AND owner=?', row.job, row.owner);
          return [{ job: row.job, owner: row.owner, reason }];
        }));
      },
      reserveSignatureCommitment(buyer, jobId) {
        const id = buyerCommitment(buyer);
        return transaction(() => {
          fence(jobId);
          const prior = effect(id);
          if (prior?.pending && prior.jobId !== jobId) fail('seller_signature_buyer_unresolved');
          putEffect(id, { kind: 'signature-buyer', pending: true, jobId });
        });
      },
      releaseSignatureCommitment(buyer, jobId) {
        const id = buyerCommitment(buyer);
        transaction(() => {
          fence(jobId);
          const prior = effect(id);
          if (prior?.pending && prior.jobId === jobId) putEffect(id, { ...prior, pending: false });
        });
      },
      bindSettlement(settlementId, jobId, claim = null) {
        if (typeof settlementId !== 'string' || settlementId.length < 1 || settlementId.length > 512 || !isCanonicalJobId(jobId)) fail('seller_state_binding_invalid');
        return transaction(() => {
          fence(jobId);
          const row = get('SELECT * FROM seller_settlements WHERE id=?', settlementId);
          const previous = row ? verified(row.value, 'settlement', settlementId) : null;
          if (previous && row.job !== previous.job) fail('seller_state_corrupt');
          const claims = previous?.claims ?? [], contested = previous?.contested === true;
          const credited = () => !contested && claims.length === 1 && claims[0].jobId === jobId && Number.isSafeInteger(claims[0].phaseIndex);
          if (claim === null) return credited();
          if (!claim || typeof claim !== 'object' || Array.isArray(claim) || !Number.isSafeInteger(claim.phaseIndex) || claim.phaseIndex < 0) fail('seller_state_binding_invalid');
          // A repeat of a kept job and phase keeps its first claim: an SB-2
          // retry may move the observation time, and the receipt store decides.
          const body = clone(claim);
          if (claims.some(c => c.jobId === jobId && c.phaseIndex === body.phaseIndex)) return credited();
          // A contested id keeps its first two claims as witnesses and grows no
          // further: no claimant is credited, however many more arrive.
          if (contested) return false;
          claims.push({ jobId, phaseIndex: body.phaseIndex, claim: body });
          const value = { job: previous?.job ?? jobId, claims, ...(claims.length > 1 ? { contested: true } : {}) };
          run('INSERT OR REPLACE INTO seller_settlements VALUES (?,?,?)', settlementId, value.job, authenticated('settlement', settlementId, value));
          return claims.length === 1;
        });
      },
      settlementJob(settlementId) {
        const row = get('SELECT * FROM seller_settlements WHERE id=?', settlementId);
        if (!row) return null;
        const retained = verified(row.value, 'settlement', settlementId);
        if (row.job !== retained.job) fail('seller_state_corrupt');
        return retained.contested !== true && retained.claims?.length === 1 && Number.isSafeInteger(retained.claims[0].phaseIndex) ? retained.job : null;
      },
      // CORE SN-1..SN-4: the seller's own challenge ledger. An issued nonce is
      // kept with its job, buyer and lifetime before any presentation exists;
      // the first attempt that carries it is kept in the same transaction
      // that reads it, so it is consumed before the attempt is validated.
      issueChallenge(nonce, value, limits=null) {
        transaction(() => {
          if (effect(`session-challenge:${nonce}`)) fail('seller_challenge_taken');
          if(limits){
            function* retained(){
              let after='';
              for(;;){
                const page=db.prepare("SELECT id,value FROM seller_effects WHERE id LIKE 'session-challenge:%' AND id>? ORDER BY id LIMIT ?").all(after,CHALLENGE_PAGE_SIZE);
                for(const row of page){after=row.id;yield[row.id,verified(row.value,'effect',row.id)];}
                if(page.length<CHALLENGE_PAGE_SIZE)return;
              }
            }
            admitSessionChallenge(retained(),value,limits);
          }
          putEffect(`session-challenge:${nonce}`, { kind: 'session-challenge', ...clone(value), attempt: null });
        });
      },
      // Read-only authenticated lookup of one challenge this seller issued, for
      // binding a retained session to the exact nonce it was admitted with.
      challenge(nonce) {
        if (typeof nonce !== 'string' || !/^[0-9a-f]{64}$/.test(nonce)) return null;
        const retained = effect(`session-challenge:${nonce}`);
        if (retained === null) return null;
        if (retained.kind !== 'session-challenge') fail('seller_state_corrupt');
        return retained;
      },
      // The challenge as it was before this attempt (null when never issued);
      // the attempt is kept only when it is the first. A malformed first
      // attempt consumes the nonce too, kept with no presentation hash so no
      // admission matches it, and is then refused (seller_challenge_attempt_invalid).
      attemptChallenge(nonce, attempt) {
        const kept = keptAttempt(attempt);
        const prior = transaction(() => {
          const prior = effect(`session-challenge:${nonce}`);
          if (prior?.kind !== 'session-challenge') return null;
          if (prior.attempt === null) putEffect(`session-challenge:${nonce}`, { ...prior, attempt: kept ?? { presentationHash: null } });
          return prior;
        });
        if (!kept) fail('seller_challenge_attempt_invalid');
        return prior;
      },
      admitChallenge(nonce, presentationHash, accepted) {
        transaction(() => {
          const prior = effect(`session-challenge:${nonce}`);
          if (prior?.kind !== 'session-challenge' || typeof presentationHash !== 'string' || prior.attempt?.presentationHash !== presentationHash) fail('seller_state_corrupt');
          // The job's one accepted presentation is reserved in this same
          // transaction: a restart or a concurrent opener can only replay that
          // exact presentation, never bind the job to another buyer or bundle.
          const jobId = prior.jobId, bundleHash = accepted?.buyerBundleHash, id = `session-job:${jobId}`, bound = effect(id);
          if (bundleHash !== undefined && typeof bundleHash !== 'string') fail('seller_state_binding_invalid');
          if (bound && (bound.kind !== 'session-job' || bound.jobId !== jobId || bound.buyer !== prior.buyer || bound.presentationHash !== presentationHash || (bundleHash !== undefined && bound.buyerBundleHash !== bundleHash))) fail('seller_job_bound');
          putEffect(`session-challenge:${nonce}`, { ...prior, attempt: { ...prior.attempt, admitted: true, ...accepted===undefined?{}:{accepted:clone(accepted)} } });
          if (!bound) putEffect(id, { kind: 'session-job', jobId, buyer: prior.buyer, presentationHash, ...(bundleHash===undefined?{}:{buyerBundleHash:bundleHash}), sessionNonce: nonce, admittedAt: accepted?.admittedAt ?? null });
        });
      },
      // Retire an unsigned candidate's capacity while retaining its accepted
      // presentation for exact retry; retirement never permits nonce reuse.
      retireChallenge(nonce,presentationHash) {
        transaction(()=>{const prior=effect(`session-challenge:${nonce}`);if(prior?.attempt?.presentationHash!==presentationHash||prior.attempt.admitted!==true)fail('seller_state_corrupt');putEffect(`session-challenge:${nonce}`,{...prior,attempt:{...prior.attempt,retired:true}});});
      },
      // The accepted presentation reserved for a job, or null. Read-only.
      jobBinding(jobId) {
        const binding = effect(`session-job:${jobId}`);
        if (!binding) return null;
        if (binding.kind !== 'session-job' || binding.jobId !== jobId || typeof binding.buyer !== 'string' || typeof binding.presentationHash !== 'string') fail('seller_state_corrupt');
        return clone(binding);
      },
      // A signature leaves signOnce only after its completion record, written
      // under the job fence. So a retained intent for the same bytes is a
      // signing that released nothing (its signer threw, or its holder died or
      // lost the job before the record): the current holder signs it again,
      // under the same fence. Without that, one signer failure would refuse
      // these bytes for good, a paid order's evidence included.
      signOnce(id, bytes) {
        assertKitOperationAdmitted('signOnce');
        const bytesHash = sha256Hex(bytes), jobId = scopedJob();
        return transaction(() => {
          fence(jobId);
          const prior = effect(id);
          if (prior) {
            if (prior.kind !== 'signature' || prior.bytesHash !== bytesHash) fail('seller_effect_conflict');
            if (prior.state === 'intent') return null;
            if (prior.state !== 'complete') fail('seller_signature_reconciliation_required');
            const signature = Buffer.from(prior.signature, 'base64url');
            if (!verify(null, Buffer.from(bytes), key, signature)) fail('seller_state_corrupt');
            return signature;
          }
          // Retain the intent in a separate durable transaction before signing.
          return null;
        }) ?? (() => {
          transaction(() => {
            fence(jobId);
            const prior = effect(id);
            if (prior && !(prior.kind === 'signature' && prior.bytesHash === bytesHash && prior.state === 'intent')) fail('seller_state_busy');
            if (!prior) putEffect(id, { kind: 'signature', bytesHash, state: 'intent' });
          });
          const signature = Buffer.from(signer.sign(Buffer.from(bytes)));
          if (signature.length !== 64 || !verify(null, Buffer.from(bytes), key, signature)) fail('seller_state_signer_invalid');
          // Fenced like the intent: a holder that lost its row while the
          // signer ran keeps neither the signature nor a completion record, and
          // its retained intent leaves the outcome to the next holder's readback.
          transaction(() => {
            fence(jobId);
            putEffect(id, { kind: 'signature', bytesHash, state: 'complete', signature: signature.toString('base64url') });
          });
          return signature;
        })();
      },
      signature(id) {
        const prior = effect(id);
        if (!prior) return { disposition: 'absent', reason: 'no retained signing intent' };
        if (prior.kind !== 'signature' || prior.state !== 'complete') return { disposition: 'indeterminate', reason: 'retained signer outcome is unknown' };
        return { disposition: 'present', value: prior.signature };
      },
      // Every check comes before anything is kept or sent: the job fence, the
      // address, the artifact size and the writer authorization. A kept intent
      // is never sent again: after it, any failure (a write refused before it
      // left this process included) holds the anchor, and recovery only reads.
      async anchor(request) {
        assertKitOperationAdmitted('anchor');
        const { jobId, logicalAddress, artifact, anchors, authorize } = request;
        if (!isCanonicalJobId(jobId) || typeof logicalAddress !== 'string' || logicalAddress.length < 1 || logicalAddress.length > MAX_ANCHOR_ADDRESS_LENGTH) fail('seller_state_binding_invalid');
        const id = `anchor:${logicalAddress}`;
        const prior = transaction(() => { fence(jobId); return anchorRow(logicalAddress); });
        const { snapshot, hash } = anchorArtifact(artifact);
        if (prior) {
          if (prior.jobId !== jobId || prior.hash !== hash || !same(prior.artifact, snapshot)) fail('seller_effect_conflict');
          return api.reconcileAnchor(id, anchors);
        }
        const writerSignature = authorizedWrite(logicalAddress, hash, authorize);
        transaction(() => {
          fence(jobId);
          if (anchorRow(logicalAddress)) fail('seller_state_busy');
          putAnchor({ jobId, logicalAddress, artifact: snapshot, hash, writer: signer.claim, writerSignature, state: 'intent' });
        });
        try { await anchorRequest('write', options => {
          fence(jobId);
          return anchors.write({ logicalAddress, artifact: clone(snapshot), writer: signer.claim, writerSignature, ...options });
        }); }
        catch (error) { fail('seller_anchor_reconciliation_required', error); }
        // A write answer is not anchor proof: the anchor is read back and authenticated.
        return api.reconcileAnchor(id, anchors);
      },
      // Read back and authenticate the anchor `anchor:<address>` again, completed
      // or not, and record its receipt. Returns the receipt; throws a coded
      // SellerRecoveryError (seller_effect_missing, or the readback's code).
      // With `record: false` the readback is authenticated and returned and
      // nothing is signed or saved.
      async reconcileAnchor(id, anchors, { record = true } = {}) {
        const prior = typeof id === 'string' && id.startsWith('anchor:') ? anchorRow(id.slice('anchor:'.length)) : null;
        if (!prior) fail('seller_effect_missing');
        const scoped = running.getStore()?.api === api;
        if (scoped) transaction(() => fence(prior.jobId));
        const receipt = await authenticatedReadback(anchors, prior);
        if (!record) return receipt;
        // Inside an acquisition the update is fenced like every job-scoped
        // write. Unscoped (the lock-free reconcile) it only records an
        // authenticated readback of a retained intent, as before.
        transaction(() => {
          if (scoped) fence(prior.jobId);
          putAnchor({ ...prior, state: 'complete', receipt });
        });
        return receipt;
      },
      hasAnchor: (logicalAddress) => anchorRow(logicalAddress) !== null,
      async readAnchor({ jobId, logicalAddress, anchors }) {
        const prior = anchorRow(logicalAddress);
        if (!prior || prior.jobId !== jobId) fail('seller_anchor_intent_missing');
        const receipt = await api.reconcileAnchor(`anchor:${logicalAddress}`, anchors);
        return { status: 'present', artifact: clone(prior.artifact), receipt };
      },
      // Reads back this job's anchors only. The answer is recovery status; it
      // grants no payment or delivery authority.
      async reconcileJob(jobId, anchors) {
        const outcomes = [];
        for (const { address } of db.prepare('SELECT address FROM seller_anchors WHERE job=? ORDER BY address').all(jobId)) {
          try { await api.reconcileAnchor(`anchor:${address}`, anchors); outcomes.push({ address, status: 'present-authenticated' }); }
          catch (error) { outcomes.push({ address, status: 'held', reason: error.code }); }
        }
        return { status: outcomes.some((v) => v.status === 'held') ? 'held' : 'reconciled', outcomes };
      },
      close: () => { releasePending(); if (owned.size) fail('seller_state_busy'); db.close(); },
    };
    try { pruneLeases(); } catch { /* the database is busy: a later open prunes */ }
    if (!NAMESPACE && !identityWarned) {
      identityWarned = true;
      process.stderr.write('seller-state: this host gives no boot and process start identity (no /proc, or kern.boottime and ps): a job lock left by a killed process is never reclaimed automatically; see inspectLocks() and releaseAbandonedLock()\n');
    }
    return api;
  } catch (error) { db.close(); throw error; }
}
