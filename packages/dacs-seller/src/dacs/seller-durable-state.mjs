// Opt-in host-local recovery for the SIMULATED seller adapter. This retains
// seller-authenticated application context beside the pinned SDK stores. It
// never obtains a buyer key or reconstructs facts from a cached HTTP answer.
import { mayPublishAgain } from './native-dem-delivery-consumer.mjs';
import { assertKitOperationAdmitted } from '../kit-operation-guard.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createPublicKey, randomUUID, verify } from 'node:crypto';
import { closeSync, constants, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, unlinkSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import DatabaseSync from 'better-sqlite3';
import { isMainThread } from 'node:worker_threads';
import { sellerFulfilmentVetModeOf, admitRawJson, canonicalize, contentHash, createFsFencedSessionStore, createFsSellerReceiptStore, finalityCommitmentAddress, isCanonicalJobId, sha256Hex } from '@kynesyslabs/dacs';
import { readEvidence, stampEvidence } from '@kynesyslabs/dacs/rig';
import { rememberNetwork } from '@kynesyslabs/dacs/wire';
import { anchorWriteMessage, canonicalSignature, verifyFixtureRecord } from './fixture-anchors.mjs';
import { DEFAULT_SELLER_MAX_JOBS } from './seller-capacity-defaults.mjs';
import { cutText } from '../util/text.mjs';
import { leaseFile, leaseHolderState, PROCESS_LEASE_ID as PROCESS, PROCESS_NAMESPACE as NAMESPACE, ProcessLeaseError, takeLease as takeProcessLease } from './process-lease.mjs';

const publicKey = sellerClaim => createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(sellerClaim.slice(16), 'hex')]), format: 'der', type: 'spki' });
export function sellerRecordReader(sellerClaim, pin, network = rememberNetwork(), key = publicKey(sellerClaim)) {
  return function verified(value, kind, id) {
    network.assertSame();
    try {
      const envelope = JSON.parse(value);
      const { payload: p, signature } = envelope;
      if (Object.keys(envelope).sort().join(',') !== 'payload,signature' || Object.keys(readEvidence(p)).sort().join(',') !== 'body,id,kind,listingPin,seller,version' || p.version !== '1' || p.kind !== kind || p.id !== id || p.seller !== sellerClaim || !same(p.listingPin, pin) || typeof signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(signature)) fail('seller_state_corrupt');
      const sig = Buffer.from(signature, 'base64url');
      if (sig.toString('base64url') !== signature || !verify(null, Buffer.from(`${SELLER_STATE_SIGNING_DOMAIN}${canonicalize(p)}`), key, sig)) fail('seller_state_corrupt');
      return clone(p.body);
    } catch { fail('seller_state_corrupt'); }
  };
}
// The transport store's job reader identifies this open host. Only its wallet's
// completed proof can end a pending early commitment without an inclusion.
const commitmentExpiry = new WeakMap();
export function bindCommitmentExpiry(jobSlotReleased, ended) {
  commitmentExpiry.set(jobSlotReleased, ended);
}

/** The domain every local journal-integrity signature starts with. */
export const SELLER_STATE_SIGNING_DOMAIN = 'dacs-chatgpt-plugin:offline-seller-state:v1:';
const clone = (v) => JSON.parse(JSON.stringify(v));
const same = (a, b) => canonicalize(a) === canonicalize(b);
const droppedByJson = (v) => v === undefined || typeof v === 'function' || typeof v === 'symbol';
const fail = (code, cause, detail) => { throw new SellerRecoveryError(code, { cause, detail }); };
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
  try { takeProcessLease(dir); } catch (error) { if (error instanceof ProcessLeaseError) fail(error.code, error); throw error; }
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
// Room for the fixed reasons and every known refusal code paired with each error class.
const MAX_UNSAVED_REASONS_PER_JOB = 8192;
// Pruning leaves lease files younger than this before the opening process
// started: a process takes its lease in one synchronous step after creating it.
const PRUNE_MIN_AGE_MS = 60 * 1000;
let identityWarned = false;
// The acquisition running in this async context: { api, jobId, owner }.
const running = new AsyncLocalStorage();

/** A refused seller store: `code` names the refusal, and the message is that code, then any `detail` for the operator. */
export class SellerRecoveryError extends Error {
  constructor(code, { cause, detail } = {}) { super(detail ? `${code}: ${detail}` : code, { cause }); this.code = code; this.status = 503; }
}

// Names the first few entries of a directory that holds no seller database, each quoted and cut.
const MAX_NAMED_ENTRIES = 3, MAX_ENTRY_NAME = 64;
const namedEntries = (names) => names.slice(0, MAX_NAMED_ENTRIES).map(name => JSON.stringify(cutText(name, MAX_ENTRY_NAME))).join(', ')
  + (names.length > MAX_NAMED_ENTRIES ? ` and ${names.length - MAX_NAMED_ENTRIES} more` : '');
// The Listing pin every record is signed with: a JSON object with canonical bytes.
function pinCopy(listingPin) {
  try {
    const copy = clone(listingPin);
    if (copy === null || typeof copy !== 'object' || Array.isArray(copy)) throw new TypeError('listingPin must be a JSON object');
    canonicalize(copy);
    return copy;
  } catch (error) { return fail('seller_state_configuration_invalid', error); }
}

// Callback adapters must enforce maxBytes before decoding their wire reply.
const ANCHOR_REPLY_BYTES = 1024 * 1024, ANCHOR_TIMEOUT_MS = 10000;
// Room left in one anchor reply for the fixture receipt and the
// {status, artifact, receipt} wrapper around the artifact.
const ANCHOR_RECEIPT_RESERVE_BYTES = 16 * 1024;
/** Largest artifact anchor() accepts, in canonical JSON bytes, so its whole readback fits one anchor reply. */
export const SELLER_ANCHOR_ARTIFACT_BYTES = ANCHOR_REPLY_BYTES - ANCHOR_RECEIPT_RESERVE_BYTES;
const MAX_ANCHOR_ADDRESS_LENGTH = 512, MAX_BUYER_LENGTH = 512;

// The store signs only its own journal records, with `integritySigner` (the key's integrity role). It holds no
// signer that can sign an effect: signOnce's fresh signature comes from the effect boundary pass's signer.
// `integritySigner.sign(bytes)` must be synchronous and return the 64 signature bytes. A Promise, or anything else
// that is not a valid signature, is refused as seller_state_signer_invalid at the first record it signs. That is
// after `dir` exists; every other configuration error is refused before the filesystem is touched.
export async function createSellerDurableState({ dir, twoSided = true, signaturesNameJob = true, integritySigner, listingPin, maxJobs = DEFAULT_SELLER_MAX_JOBS, jobSlotReleased = () => false }) {
  if (typeof dir !== 'string' || !isAbsolute(dir) || !/^did:demos:agent:[0-9a-f]{64}$/.test(integritySigner?.claim) || typeof integritySigner.sign !== 'function' || !Number.isSafeInteger(maxJobs) || maxJobs < 1) fail('seller_state_configuration_invalid');
  const sellerClaim = integritySigner.claim, pin = pinCopy(listingPin);
  // A worker shares the process's leases but not its realm: keep seller state on the main thread.
  if (!isMainThread) fail('seller_state_main_thread_required');
  if (twoSided) (await import('./seller-start.mjs')).checkSellerStart(dirname(dir), undefined, { statePath: join(dir, 'seller-state.sqlite') });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const network = rememberNetwork();
  if (realpathSync(dir) !== dir) fail('seller_state_directory_unsafe', undefined, 'dir must be the real path, without symbolic links, `.` or `..` parts or a trailing slash');
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) fail('seller_state_directory_unsafe');
  const key = publicKey(sellerClaim);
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
    const unexpected = readdirSync(dir).filter(name => !/^seller-state-[0-9a-f-]{36}\.init(?:-journal)?$/.test(name)).sort();
    if (unexpected.length && !existsSync(path)) {
      fail('seller_state_missing_database', undefined, `the directory has no seller-state.sqlite but holds ${namedEntries(unexpected)}; restore the database, or use an empty directory for a new store`);
    }
    if (!existsSync(path)) {
      network.assertWrite();
      const pending = join(dir, `seller-state-${randomUUID()}.init`);
      const fd = openSync(pending, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      let initial;
      try {
        closeSync(fd);
        initial = new DatabaseSync(pending);
        initial.exec('PRAGMA synchronous=FULL; BEGIN IMMEDIATE');
        initial.exec(schema.join(';'));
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
  const db = new DatabaseSync(path);
  const owned = new Map(); // jobId -> { owner, revision } for this store's held locks
  // The known schema the store has, from one read: 'effects', 'sessions' or null.
  function storedSchema() {
    const stored = db.prepare("SELECT sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").all().map(row => row.sql).sort();
    return same(stored, [...schema].sort()) ? 'effects' : same(stored, [...sessionSchema].sort()) ? 'sessions' : null;
  }
  try {
    db.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000');
    if (storedSchema() === null) fail('seller_state_corrupt');
  } catch (error) {
    db.close();
    if (error.code === 'SQLITE_NOTADB') fail('seller_state_corrupt', error);
    throw error;
  }
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  function transaction(fn) {
    network.assertWrite();
    db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.exec('COMMIT'); return result; } catch (error) {
      // SQLite rolls some failures back itself (a full disk, an I/O error); a second ROLLBACK would replace their error.
      try { if (db.inTransaction) db.exec('ROLLBACK'); } catch { /* the first error stands */ }
      throw error;
    }
  }
  function authenticated(kind, id, body) {
    network.assertWrite();
    const payload = stampEvidence({ version: '1', kind, id, seller: sellerClaim, listingPin: pin, body: clone(body) });
    const bytes = Buffer.from(`${SELLER_STATE_SIGNING_DOMAIN}${canonicalize(payload)}`);
    const signed = integritySigner.sign(bytes);
    if (!ArrayBuffer.isView(signed)) {
      if (typeof signed?.then === 'function') Promise.resolve(signed).catch(() => {}); // Refused here, so its own rejection must not end the process.
      fail('seller_state_signer_invalid', undefined, 'integritySigner.sign must return the signature bytes synchronously');
    }
    const signature = Buffer.from(signed);
    if (signature.length !== 64 || !verify(null, bytes, key, signature)) fail('seller_state_signer_invalid');
    return JSON.stringify({ payload, signature: signature.toString('base64url') });
  }
  const verified = sellerRecordReader(sellerClaim, pin, network, key);
  try {
    const config = get('SELECT value FROM seller_meta WHERE key=?', 'context');
    if (!config) fail('seller_state_corrupt');
    verified(config.value, 'context', 'context');
    // Decided again under the write lock: another opener may have upgraded it.
    if (storedSchema() !== 'effects') transaction(() => {
      const found = storedSchema();
      if (found === 'sessions') db.exec(effectsSchema.join(';'));
      else if (found === null) fail('seller_state_corrupt');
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
    // Retain sessions for retries; only the transport's released slots stop counting.
    const activeSessionCount = () => db.prepare('SELECT job FROM seller_jobs').all()
      .reduce((count, { job }) => count + Number(!jobSlotReleased(job)), 0);
    function effect(id) {
      const row = get('SELECT value FROM seller_effects WHERE id=?', id);
      return row ? verified(row.value, 'effect', id) : null;
    }
    function settlement(id) {
      const row = get('SELECT * FROM seller_settlements WHERE id=?', id);
      if (!row) return null;
      const retained = verified(row.value, 'settlement', id);
      return row.job === retained.job ? retained : fail('seller_state_corrupt');
    }
    function putEffect(id, value) { run('INSERT INTO seller_effects VALUES (?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value', id, authenticated('effect', id, value)); }
    const buyerCommitment = (buyer) => typeof buyer === 'string' && buyer.length >= 1 && buyer.length <= MAX_BUYER_LENGTH
      ? `signature-buyer:${buyer}` : fail('seller_state_binding_invalid');
    function releaseBuyer(id, jobId) {
      const prior = effect(id);
      if (prior?.pending && prior.jobId === jobId) putEffect(id, { ...prior, pending: false });
    }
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
      // The saved record holds the artifact two levels deeper (`payload.body.artifact`), which the canonical depth limit counts.
      try { canonicalize({ body: { artifact: snapshot } }); } catch (error) { fail('seller_anchor_artifact_invalid', error); }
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
        if (verifyFixtureRecord(record, { logicalAddress: intent.logicalAddress, expectedWriter: sellerClaim }) !== 'valid') throw new Error('anchor receipt does not authenticate the retained artifact');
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
    // The slot and the signed job advance in the same SQLite transaction.
    function saveSignaturePlace(session) {
      const { jobId, signatureCommitmentClosed, commitment } = session;
      const id = buyerCommitment(session.buyerBundle.presentedBy), prior = effect(id);
      if (signatureCommitmentClosed || commitment) {
        if (prior?.pending && prior.jobId === jobId) putEffect(id, { ...prior, pending: false });
      } else if (session.signatureCommitmentAttempt) {
        if (prior?.pending && prior.jobId !== jobId && commitmentExpiry.get(jobSlotReleased)?.(prior.jobId) !== true) fail('seller_signature_buyer_unresolved');
        if (!prior?.pending || prior.jobId !== jobId) putEffect(id, { kind: 'signature-buyer', pending: true, jobId });
      }
    }
    // Only unsaved receipts need memory. Keep the fixed reasons together for at most maxJobs orders.
    const unsavedNotices = new Map();
    const api = {
      fencedStore,
      receiptStore,
      // The fence as a check, for a seller effect that leaves through another
      // journal (a native publication or wallet call): true while the caller
      // runs this store's acquisition of `jobId` and still holds its row,
      // otherwise seller_state_fenced. Call it with nothing awaited between
      // it and the effect (for example as that journal's authorize hook).
      assertHeld(jobId) { fence(jobId); return true; },
      // A diagnostic key is only a receipt for the operator's log. It has no authority over a job or a wallet.
      // With `save` false it only answers whether the line is still to be given; the receipt of a line already given is saved in any case.
      firstDiagnostic(jobId, reason, save = true) {
        const pending = unsavedNotices.get(jobId);
        let key, first;
        try {
          key = 'notice:' + sha256Hex(canonicalize([jobId, reason]));
          network.assertWrite();
          if (!save && !pending?.has(key)) return get('SELECT 1 FROM seller_meta WHERE key=?', key) === undefined;
          first = run("INSERT INTO seller_meta (key,value) VALUES (?, '') ON CONFLICT(key) DO NOTHING", key).changes === 1;
        } catch {
          if (!key || pending?.has(key)) return false;
          // At capacity, leave new lines for a later check and keep every receipt already given.
          if (pending ? pending.size >= MAX_UNSAVED_REASONS_PER_JOB : unsavedNotices.size >= maxJobs) return false;
          if (save) unsavedNotices.set(jobId, (pending ?? new Set()).add(key));
          return true;
        }
        // A retry can save the receipt for a line already given to the operator.
        if (!pending?.delete(key)) return first;
        if (!pending.size) unsavedNotices.delete(jobId);
        return false;
      },
      context: () => {
        const row = get('SELECT value FROM seller_meta WHERE key=?', 'context');
        return row ? verified(row.value, 'context', 'context') : null;
      },
      retainContext(context) {
        // The stored form is the JSON copy, so the comparison uses that copy too. A stored null means no context yet.
        let snapshot;
        try { snapshot = clone(context); } catch (error) { fail('seller_state_context_invalid', error); }
        if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) fail('seller_state_context_invalid');
        transaction(() => {
          const row = get('SELECT value FROM seller_meta WHERE key=?', 'context');
          if (!row) fail('seller_state_corrupt');
          const previous = verified(row.value, 'context', 'context');
          if (previous === null) run('UPDATE seller_meta SET value=? WHERE key=?', authenticated('context', 'context', snapshot), 'context');
          else if (!same(previous, snapshot)) fail('seller_state_context_conflict');
        });
      },
      sessions: () => db.prepare('SELECT job FROM seller_jobs ORDER BY job').all().map(({ job }) => load(job).session),
      /** Yields signed legacy acceptances for migration only; corrupt signed state throws seller_state_corrupt, and a signed job binding that cannot migrate throws seller_job_bound. */
      *legacyAcceptedChallenges() {
        for (const row of db.prepare("SELECT id, value FROM seller_effects WHERE id LIKE 'session-challenge:%' ORDER BY id").iterate()) {
          const challenge = verified(row.value, 'effect', row.id);
          if (challenge?.kind !== 'session-challenge' || row.id !== `session-challenge:${challenge.sessionNonce}`) fail('seller_state_corrupt');
          if (challenge.attempt?.admitted !== true) continue;
          const binding = effect(`session-job:${challenge.jobId}`);
          const buyerBundleHash = binding?.buyerBundleHash ?? load(challenge.jobId)?.session.buyerBundleHash;
          if (challenge.attempt.accepted === undefined && buyerBundleHash === undefined) {
            // The signed binding holds the job for its first buyer, but without a bundle hash it cannot move into the ledger: refuse rather than free the job.
            if (binding !== null) fail('seller_job_bound', new Error(`the signed binding of job ${challenge.jobId} names no bundle hash and no session was saved`));
            // No session and no binding names nothing to restore or hold, and it never authorizes.
            continue;
          }
          yield { ...challenge, buyerBundleHash };
        }
      },
      loadSession: (jobId) => load(jobId)?.session ?? null,
      pendingSignatureCommitment(buyer) {
        const prior = effect(buyerCommitment(buyer));
        return prior?.pending && commitmentExpiry.get(jobSlotReleased)?.(prior.jobId) !== true ? prior.jobId : null;
      },
      saveSession(session, publicationProof, releaseSignaturePlace = false) {
        const jobId = session.jobId;
        // The row is keyed by `jobId` but signed over this copy: they must agree.
        const snapshot = clone(session);
        if (snapshot.jobId !== jobId) fail('seller_state_job_invalid');
        const committed = transaction(() => {
          const held = fence(jobId);
          const previous = load(jobId);
          if ((previous?.revision ?? 0) !== held.revision) fail('seller_state_fenced');
          if (!previous && activeSessionCount() >= maxJobs) fail('seller_state_capacity');
          if (publicationProof !== undefined) {
            if (!mayPublishAgain(publicationProof, finalityCommitmentAddress(jobId)) || !previous || previous.session.commitment || previous.session.signatureCommitmentHeld) fail('seller_state_binding_invalid');
            releaseBuyer(buyerCommitment(previous.session.buyerBundle.presentedBy), jobId);
          }
          if (snapshot.signatureCommitmentAttempt || releaseSignaturePlace) {
            // An ordinary attempt reserves its place explicitly, never by re-saving an old job.
            const retained = (previous?.session ?? snapshot).demDeliveryContext;
            const incoming = snapshot.demDeliveryContext;
            for (const context of [retained, incoming]) {
              if (context !== undefined && (!context || typeof context !== 'object' || Array.isArray(context))) fail('seller_state_binding_invalid');
            }
            const mode = sellerFulfilmentVetModeOf(retained?.vetMode);
            if (!mode || mode !== sellerFulfilmentVetModeOf(incoming?.vetMode)) fail('seller_state_binding_invalid');
            // Absence means counterparty, but an existing context must keep its exact stamp.
            if (retained && (!incoming || retained.vetMode !== incoming.vetMode)) fail('seller_state_binding_invalid');
            if (mode === 'counterparty') saveSignaturePlace(snapshot);
          }
          const revision = held.revision + 1;
          const value = authenticated('session', jobId, { revision, session: snapshot });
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
            const reserved = () => get('SELECT COUNT(*) AS n FROM seller_locks WHERE job NOT IN (SELECT job FROM seller_jobs)').n;
            const active = activeSessionCount();
            if (active + reserved() >= maxJobs) {
              // A process can exit before saving a session. At capacity, its
              // reservation is cleared here so it does not hold a slot for a
              // different job. Below capacity no lease is probed, so the row of
              // an exited process stays. If the machine reboots first, the row
              // names another boot and this loop never clears it: it keeps its
              // slot until releaseStaleLocks() or releaseAbandonedLock() frees it.
              // Live and unproven holders and active sessions stay counted.
              for (const reservation of db.prepare('SELECT * FROM seller_locks WHERE job NOT IN (SELECT job FROM seller_jobs)').all()) {
                if (holderState(dir, reservation, lockHolder(reservation)) === 'exited') {
                  run('DELETE FROM seller_locks WHERE job=? AND owner=?', reservation.job, reservation.owner);
                }
              }
              if (active + reserved() >= maxJobs) fail('seller_state_capacity');
            }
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
          if (prior?.pending && prior.jobId !== jobId && commitmentExpiry.get(jobSlotReleased)?.(prior.jobId) !== true) {
            fail('seller_signature_buyer_unresolved');
          }
          putEffect(id, { kind: 'signature-buyer', pending: true, jobId });
        });
      },
      releaseSignatureCommitment(buyer, jobId) {
        const id = buyerCommitment(buyer);
        transaction(() => {
          fence(jobId);
          releaseBuyer(id, jobId);
        });
      },
      bindSettlement(settlementId, jobId, claim = null) {
        if (typeof settlementId !== 'string' || settlementId.length < 1 || settlementId.length > 512 || !isCanonicalJobId(jobId)) fail('seller_state_binding_invalid');
        return transaction(() => {
          fence(jobId);
          const previous = settlement(settlementId);
          const claims = previous?.claims ?? [], contested = previous?.contested === true;
          const credited = () => !contested && claims.length === 1 && claims[0].jobId === jobId && Number.isSafeInteger(claims[0].phaseIndex);
          if (claim === null) return credited();
          if (!claim || typeof claim !== 'object' || Array.isArray(claim) || !Number.isSafeInteger(claim.phaseIndex) || claim.phaseIndex < 0) fail('seller_state_binding_invalid');
          // The job of the first claim keeps the payment: another job's claim is refused with nothing written.
          if (claims.length > 0 && claims[0].jobId !== jobId) return false;
          // A repeat of a kept job and phase keeps its first claim: an SB-2
          // retry may move the observation time, and the receipt store decides.
          const body = clone(claim);
          if (claims.some(c => c.jobId === jobId && c.phaseIndex === body.phaseIndex)) return credited();
          // An id contested by two phases of its job keeps both claims as witnesses
          // and grows no further: neither is credited, however many more arrive.
          if (contested) return false;
          claims.push({ jobId, phaseIndex: body.phaseIndex, claim: body });
          const value = { job: previous?.job ?? jobId, claims, ...(claims.length > 1 ? { contested: true } : {}) };
          run('INSERT OR REPLACE INTO seller_settlements VALUES (?,?,?)', settlementId, value.job, authenticated('settlement', settlementId, value));
          return claims.length === 1;
        });
      },
      settlementJob(settlementId) {
        const retained = settlement(settlementId);
        return retained && retained.contested !== true && retained.claims?.length === 1 && Number.isSafeInteger(retained.claims[0].phaseIndex) ? retained.job : null;
      },
      // The receipt claim that bound the settlement first, whose job keeps the payment, or null.
      keptSettlementClaim: (settlementId) => settlement(settlementId)?.claims[0].claim ?? null,
      // Diagnostic only. Verify the signed settlement before naming its transfer
      // when the session containing the payment was lost.
      recordedTransfer(jobId) {
        const rows = db.prepare('SELECT id FROM seller_settlements WHERE job=? LIMIT 2').all(jobId);
        if (rows.length !== 1) return null;
        const kept = settlement(rows[0].id);
        if (!kept || kept.contested === true || kept.claims?.length !== 1) return null;
        const [entry] = kept.claims;
        if (entry?.jobId !== jobId || !Number.isSafeInteger(entry.phaseIndex)) return null;
        const claim = entry.claim;
        return claim?.jobId === jobId ? claim.authorization?.settlementIdentity?.txHash : null;
      },
      // Whether a verified payment was first claimed for this job, credited or contested.
      settlementBoundTo: (jobId) => Boolean(get('SELECT 1 FROM seller_settlements WHERE job=?', jobId)),
      // A signature leaves signOnce only after its completion record, written
      // under the job fence. So a retained intent for the same bytes is a
      // signing that released nothing (its signer threw, or its holder died or
      // lost the job before the record): the current holder signs it again,
      // under the same fence. Without that, one signer failure would refuse
      // these bytes for good, a paid order's evidence included.
      // A fresh signature comes only from `passSigner`, the synchronous inner
      // signer of the current effect boundary pass; without one nothing is kept.
      signOnce(id, bytes, passSigner) {
        assertKitOperationAdmitted('signOnce');
        if (typeof passSigner !== 'function') fail('seller_effect_signer_required');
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
            // Without the two-sided check the record keeps its Phase 0 form.
            if (!prior) putEffect(id, { kind: 'signature', ...(signaturesNameJob && { jobId }), bytesHash, state: 'intent' });
          });
          const signature = Buffer.from(passSigner(Buffer.from(bytes)));
          if (signature.length !== 64 || !verify(null, Buffer.from(bytes), key, signature)) fail('seller_state_signer_invalid');
          // Fenced like the intent: a holder that lost its row while the
          // signer ran keeps neither the signature nor a completion record, and
          // its retained intent leaves the outcome to the next holder's readback.
          transaction(() => {
            fence(jobId);
            putEffect(id, { kind: 'signature', ...(signaturesNameJob && { jobId }), bytesHash, state: 'complete', signature: signature.toString('base64url') });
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
      // address, the anchors adapter, the artifact and the writer authorization. A kept intent
      // is never sent again: after it, any failure (a write refused before it
      // left this process included) holds the anchor, and recovery only reads.
      async anchor(request) {
        assertKitOperationAdmitted('anchor');
        const { jobId, logicalAddress, artifact, anchors, authorize } = request;
        if (!isCanonicalJobId(jobId) || typeof logicalAddress !== 'string' || logicalAddress.length < 1 || logicalAddress.length > MAX_ANCHOR_ADDRESS_LENGTH) fail('seller_state_binding_invalid');
        if (typeof anchors?.write !== 'function' || typeof anchors.read !== 'function') fail('seller_anchor_adapter_invalid');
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
          putAnchor({ jobId, logicalAddress, artifact: snapshot, hash, writer: sellerClaim, writerSignature, state: 'intent' });
        });
        try { await anchorRequest('write', options => {
          fence(jobId);
          return anchors.write({ logicalAddress, artifact: clone(snapshot), writer: sellerClaim, writerSignature, ...options });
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
