// EXPLICIT durable public wallet journal (node:sqlite). Opt-in only: nothing in
// application configuration constructs it. It stores public signed intents,
// approvals and receipts; it never holds a key, mnemonic, password or vault.
// Interface: async get(key), put(key, value), compareAndPut(key, expected, value),
// putPaymentPair(lane, key, value, expected, beforePublish?), entries(), withWalletLock(key, work),
// appendUnderLock(laneKey, key, value), withOwnedOrAcquiredLane(laneKey, work, { owner }); usage(describe) is synchronous.
// Also exports walletLane, walletLaneKey and createWalletLaneView for storage anchors.
// withWalletLock and withOwnedOrAcquiredLane pass an opaque lane owner to work.
// History keys under eb/ have their own maxRecords and maxTotalBytes budget,
// separate from native keys.
//
// Locks are rows in the same database, shared by every process that opens the
// same file. A lock is released only by its own holder after its work settles.
// A stalled holder is NEVER timed out: others see a bounded busy error. A lock
// left by a process that crashed is taken over only when that holder is proven
// dead (holder-incarnation.mjs): the dead holder's row is replaced in the
// acquiring transaction and no record changes. Death is proven, never assumed
// from time; a row nothing proves gone stays busy until an operator explicitly
// removes it. Lane records are never deleted, so an issued/unknown stage keeps
// fencing even after a lock row is reclaimed or explicitly removed.
// Lock order among these three wherever more than one is needed: the actor's
// connection fence, then the wallet lane, then the per-address claim and refusal
// keys. A native transport's source-read lock (devnet/source-read/<bindingId>) is
// outside that order: it is taken first, and the connection fence inside it.
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { archiveLists, createWriteBudget } from './journal-write-budget.mjs';
import { inspectJournal } from './journal-inspection.mjs';
import { classifyHolder, formatHolderInstance, HolderLeaseError, OS_IDENTITY, PROCESS_LEASE_ID, takeLease } from './holder-incarnation.mjs';
import { matchesPaymentPair, nativeWalletLaneKey } from './effect-history.mjs';
import { canReclose } from '@kynesyslabs/dacs/substrate';
import { validClosing } from './native-dispatch-history.mjs';
import { savingReopen } from './not-sent-refusal.mjs';
import { journalHolders, registerDurableJournal } from './journal-identity.mjs';
import { activeRig, networkStamp, rememberNetwork, selectedRig, trackNetworkWrite } from '../util/network-selection.mjs';

export const DURABLE_WALLET_JOURNAL_FORMAT = 'dacs-durable-wallet-journal';
export const DURABLE_WALLET_JOURNAL_VERSION = 1;
export { walletLane, walletLaneKey, createWalletLaneView } from './wallet-lane.mjs';

export class DurableWalletJournalError extends Error {
  constructor(code, message, options) { super(message, options); this.code = code; }
}
const fail = (code, message, options) => { throw new DurableWalletJournalError(code, message, options); };
const sha256 = (v) => createHash('sha256').update(v).digest('hex');
// The default limits of a journal, each for the eb/ history keys and again for the native keys.
const DEFAULT_LIMITS = Object.freeze({ maxRecords: 4096, maxValueBytes: 256 * 1024, maxTotalBytes: 32 * 1024 * 1024 });
// The handles this process opened and closed again. A closed one signs, sends and saves nothing more.
const CLOSED_INSTANCES = new Set();
const OPEN_FILES = new Map();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const bounded = (name, v, min, max) => { if (!Number.isSafeInteger(v) || v < min || v > max) fail('journal-invalid', `${name} must be an integer from ${min} to ${max}`); return v; };

const SCHEMA = [
  'CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT',
  'CREATE TABLE records (key TEXT PRIMARY KEY, seq INTEGER NOT NULL UNIQUE, value TEXT NOT NULL, digest TEXT NOT NULL, bytes INTEGER NOT NULL) STRICT',
  'CREATE TABLE locks (key TEXT PRIMARY KEY, token TEXT NOT NULL, instance TEXT NOT NULL, pid INTEGER NOT NULL, fence INTEGER NOT NULL, acquired_at TEXT NOT NULL) STRICT',
];

// Exact JSON only: the wallet compares JSON.stringify(readback) with what it
// wrote, so key order is preserved and anything JSON would alter is refused.
function exactJson(value) {
  const seen = new Set();
  const walk = (v, depth) => {
    if (depth > 64) fail('journal-invalid', 'record nesting exceeds 64 levels');
    if (v === null || typeof v === 'string' || typeof v === 'boolean') return;
    if (typeof v === 'number') { if (!Number.isFinite(v) || Object.is(v, -0)) fail('journal-invalid', 'record numbers must be finite JSON numbers'); return; }
    if (typeof v !== 'object') fail('journal-invalid', `record contains a non-JSON ${typeof v}`);
    if (seen.has(v)) fail('journal-invalid', 'record contains a cycle or shared reference');
    seen.add(v);
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i += 1) { if (!Object.hasOwn(v, i)) fail('journal-invalid', 'record arrays must be dense'); walk(v[i], depth + 1); }
    } else {
      const proto = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null) fail('journal-invalid', 'record objects must be plain JSON objects');
      if (Object.getOwnPropertySymbols(v).length) fail('journal-invalid', 'record objects must not have symbol keys');
      for (const k of Object.keys(v)) { if (v[k] === undefined) fail('journal-invalid', `record field ${JSON.stringify(k)} is undefined`); walk(v[k], depth + 1); }
    }
    seen.delete(v);
  };
  walk(value, 0);
  return JSON.stringify(value);
}

function translate(error) {
  if (error instanceof DurableWalletJournalError) return error;
  const text = String(error?.message ?? error);
  if (/database is locked|SQLITE_BUSY|database table is locked/i.test(text)) return new DurableWalletJournalError('journal-busy', 'the journal database is busy; nothing was changed', { cause: error });
  if (/not a database|malformed|corrupt|SQLITE_CORRUPT|SQLITE_NOTADB/i.test(text)) return new DurableWalletJournalError('journal-integrity', 'the journal database is not intact; nothing may be sent', { cause: error });
  return new DurableWalletJournalError('journal-error', 'the journal operation failed; nothing may be sent', { cause: error });
}

const digestOf = (journalId, key, text) => sha256(`${DURABLE_WALLET_JOURNAL_FORMAT}\n${journalId}\n${key}\n${text}`);

// Every read verifies identity, row count/bytes and each row digest. A
// changed, moved or removed row fails closed instead of reading as absent.
// The same scan totals the eb/ history namespace (historyRecords and
// historyBytes); the native namespace is the verified total minus those.
function readMeta(db, journalId, expectedStamp = networkStamp()) {
  const m = Object.fromEntries(db.prepare("SELECT key, value FROM meta WHERE key NOT GLOB 'archive/*'").all().map((r) => [r.key, r.value]));
  if (m.network_profile !== expectedStamp || m.format !== DURABLE_WALLET_JOURNAL_FORMAT || m.journal_id !== journalId) fail('journal-integrity', 'the journal identity changed');
  const totals = db.prepare("SELECT count(*) AS n, coalesce(sum(bytes), 0) AS bytes, coalesce(max(seq), 0) AS seq, coalesce(sum(CASE WHEN substr(key, 1, 3) = 'eb/' THEN 1 ELSE 0 END), 0) AS history_n, coalesce(sum(CASE WHEN substr(key, 1, 3) = 'eb/' THEN bytes ELSE 0 END), 0) AS history_bytes FROM records").get();
  if (String(totals.n) !== m.records || String(totals.bytes) !== m.total_bytes || totals.seq >= Number(m.next_seq)) fail('journal-integrity', 'journal record totals changed outside this journal');
  m.historyRecords = Number(totals.history_n);
  m.historyBytes = Number(totals.history_bytes);
  return m;
}
function decodeRow(journalId, row) {
  if (row.digest !== digestOf(journalId, row.key, row.value) || row.bytes !== Buffer.byteLength(row.value)) fail('journal-integrity', 'a journal record changed outside this journal; nothing may be sent');
  try { return JSON.parse(row.value); } catch (error) { fail('journal-integrity', 'a journal record is not JSON', { cause: error }); }
}

// A seller files the digests of both journals' finished rows in one commit in the transport journal.
// A digest binds the journal, key and exact value. A filed row is never overwritten with another value. Every integrity check, key lookup, ordered scan and append conflict still uses all of records, including on version 1 readers.
const transportFile = 'node2-transport.sqlite', artifactFile = 'seller-artifacts.sqlite';
function archiveMembers(connection, journalId) {
  const archived = new Set();
  for (const { value } of archiveLists(connection, journalId)) {
    let digests;
    try { digests = JSON.parse(value); } catch { /* checked below */ }
    if (!Array.isArray(digests) || !digests.length) fail('journal-integrity', 'invalid journal archive');
    for (const digest of digests) {
      if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest) || archived.has(digest)) fail('journal-integrity', 'invalid journal archive digest');
      archived.add(digest);
    }
  }
  return archived;
}

function archivedDigests(db, path, journalId, diagnostic = false) {
  const name = basename(path);
  if (name !== transportFile && name !== artifactFile) return new Set();
  const read = (connection) => archiveMembers(connection, journalId);
  if (name === transportFile) return read(db);
  const source = join(dirname(path), transportFile);
  if (!statSync(source, { throwIfNoEntry: false })) return new Set();
  if (diagnostic) return inspectJournal(source, read);
  const sibling = new DatabaseSync(source, { readOnly: true });
  try { return read(sibling); } finally { sibling.close(); }
}

// What every row takes, beside the limits: `describe(key, value)` picks what the caller needs of a row's value.
function readUsage(db, path, journalId, { maxRecords, maxValueBytes, maxTotalBytes }, describe, expectedStamp = networkStamp(), membership) {
  readMeta(db, journalId, expectedStamp);
  const archived = membership ?? archivedDigests(db, path, journalId);
  const rows = db.prepare('SELECT key, value, digest, bytes FROM records ORDER BY seq').all()
    .map((row) => Object.freeze({ key: row.key, bytes: row.bytes, history: row.key.startsWith('eb/'),
      ...(archived.has(row.digest) ? { archived: true } : {}), facts: describe(row.key, decodeRow(journalId, row)) }));
  return Object.freeze({ maxRecords, maxValueBytes, maxTotalBytes, rows: Object.freeze(rows) });
}

/**
 * Reads usage without taking a wallet lease or writing journal data. SQLite may use WAL sidecars.
 * Returns the same rows as usage(describe) with the default limits. Throws DurableWalletJournalError
 * for an absent, unreadable or damaged journal.
 */
export function readDurableWalletJournalUsage({ path, describe }) {
  if (!existsSync(path)) fail('journal-absent', 'the durable journal is absent');
  try {
    return inspectJournal(path, (db) => {
      const journalId = db.prepare("SELECT value FROM meta WHERE key = 'journal_id'").get()?.value;
      return readUsage(db, path, journalId, DEFAULT_LIMITS, describe, networkStamp(), archivedDigests(db, path, journalId, true));
    });
  } catch (error) { throw translate(error); }
}

// mode 'create' requires an absent file; mode 'open' requires an existing,
// intact journal. An absent journal is never silently recreated, because that
// would forget issued lanes. Opening takes this process's lease in a private
// `holders` directory beside the file and throws journal-lease-unavailable when
// it cannot. `identity` replaces the OS readings that decide whether a lock
// holder has exited (OS_IDENTITY); it is an internal seam for tests.
// `maxRecords` and `maxTotalBytes` apply per namespace: the eb/ history keys and
// the native keys each get that budget for active rows. Archived rows remain in the journal.
// Before the host opens either store for writing, inspect the same journal snapshot throughout the check.
export async function assertBuyerStoreReady(path, wallet, refresh) {
  const { checkBuyerFiles, refreshBuyerStart } = await import('../dacs/buyer-start.mjs');
  const entries = db => {
    const id = db.prepare("SELECT value FROM meta WHERE key = 'journal_id'").get()?.value;
    if (!/^[a-f0-9]{32}$/.test(id)) fail('journal-integrity', 'journal identity is unavailable');
    return readUsage(db, wallet, id, DEFAULT_LIMITS, (key, value) => [key, value]).rows.map(row => row.facts);
  };
  const recheck = () => checkBuyerFiles(path, wallet, DatabaseSync, entries, undefined, refresh?.now, refresh?.journal);
  try { recheck(); return recheck; }
  catch (error) {
    if (!refresh?.transport || !refresh?.journal || !await refreshBuyerStart(error, refresh.transport, refresh.journal)) throw error;
    recheck(); return recheck;
  }
}

export function openDurableWalletJournal({ path, mode, expectedJournalId, lockTimeoutMs = 2000, pollMs = 20, busyTimeoutMs = 1000,
  maxRecords = DEFAULT_LIMITS.maxRecords, maxKeyBytes = 512, maxValueBytes = DEFAULT_LIMITS.maxValueBytes, maxTotalBytes = DEFAULT_LIMITS.maxTotalBytes, identity = OS_IDENTITY } = {}) {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0') || path.startsWith('file:')) fail('journal-invalid', 'an explicit absolute caller-owned database path is required');
  if (mode !== 'create' && mode !== 'open') fail('journal-invalid', "mode must be explicitly 'create' or 'open'");
  const guard = rememberNetwork(), rigSelection = selectedRig(), expectedStamp = networkStamp(), readOnly = activeRig()?.readOnly === true;
  if (mode === 'create') guard.assertWrite();
  if (expectedJournalId !== undefined && (typeof expectedJournalId !== 'string' || !/^[a-f0-9]{32}$/.test(expectedJournalId))) fail('journal-invalid', 'expected journal id is malformed');
  bounded('lockTimeoutMs', lockTimeoutMs, 0, 60_000); bounded('pollMs', pollMs, 5, 1000); bounded('busyTimeoutMs', busyTimeoutMs, 0, 10_000);
  bounded('maxRecords', maxRecords, 1, 1_000_000); bounded('maxKeyBytes', maxKeyBytes, 16, 4096);
  bounded('maxValueBytes', maxValueBytes, 64, 16 * 1024 * 1024); bounded('maxTotalBytes', maxTotalBytes, maxValueBytes, 1024 * 1024 * 1024);
  const present = existsSync(path);
  if (mode === 'create' && present) fail('journal-exists', 'create refuses an existing database path');
  if (mode === 'open' && !present) fail('journal-absent', 'the durable journal is absent; it is not recreated');
  if (typeof identity?.runningStart !== 'function' || typeof identity.now !== 'function') fail('journal-invalid', 'identity readings must provide runningStart and now');
  const directory = dirname(path);
  if (!readOnly) {
    try { takeLease(directory); } catch (error) {
      throw error instanceof HolderLeaseError ? new DurableWalletJournalError('journal-lease-unavailable', 'the process lease for this journal directory is unavailable; nothing was opened', { cause: error }) : translate(error);
    }
  }

  let db;
  try {
    // A closed WAL journal can be read without creating shared memory or a new log.
    const immutable = readOnly && !existsSync(`${path}-wal`);
    db = new DatabaseSync(immutable ? `${pathToFileURL(path).href}?immutable=1` : path, { readOnly });
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
    if (!immutable && db.prepare(readOnly ? 'PRAGMA journal_mode' : 'PRAGMA journal_mode = WAL').get().journal_mode !== 'wal') fail('journal-error', 'WAL journal mode is unavailable for this path');
    if (!readOnly) db.exec('PRAGMA synchronous = FULL');
    if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') fail('journal-integrity', 'the journal database failed its integrity check');
  } catch (error) { try { db?.close(); } catch { /* already failed */ } throw translate(error); }

  let closed = false, writes;
  function tx(kind, fn) {
    if (closed) fail('journal-closed', 'the journal is closed');
    try {
      db.exec(kind);
      try { const result = fn(); db.exec('COMMIT'); return result; } catch (error) { writes?.reset(); try { db.exec('ROLLBACK'); } catch { /* connection already rolled back */ } throw error; }
    } catch (error) { throw translate(error); }
  }

  let journalId;
  try {
    journalId = tx(readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE', () => {
      if (mode === 'create') {
        if (db.prepare("SELECT count(*) AS n FROM sqlite_schema").get().n !== 0) fail('journal-exists', 'create found an existing schema');
        for (const statement of SCHEMA) db.exec(statement);
        const id = randomBytes(16).toString('hex');
        const insert = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)');
        for (const [k, v] of [['format', DURABLE_WALLET_JOURNAL_FORMAT], ['version', String(DURABLE_WALLET_JOURNAL_VERSION)], ['journal_id', id], ['records', '0'], ['total_bytes', '0'], ['next_seq', '1'], ['fence', '0']]) insert.run(k, v);
        if (expectedStamp !== undefined) insert.run('network_profile', expectedStamp);
        return id;
      }
      let rows;
      try { rows = db.prepare("SELECT key, value FROM meta WHERE key NOT GLOB 'archive/*'").all(); } catch (error) { fail('journal-integrity', 'the journal schema is absent or changed', { cause: error }); }
      const meta = Object.fromEntries(rows.map((r) => [r.key, r.value]));
      if (meta.network_profile !== expectedStamp || meta.format !== DURABLE_WALLET_JOURNAL_FORMAT || meta.version !== String(DURABLE_WALLET_JOURNAL_VERSION) || !/^[a-f0-9]{32}$/.test(meta.journal_id ?? '')) fail('journal-integrity', 'the journal format, version or identity is not recognized');
      if (expectedJournalId !== undefined && meta.journal_id !== expectedJournalId) fail('journal-integrity', 'the journal identity differs from the expected journal');
      return meta.journal_id;
    });
  } catch (error) { try { db.close(); } catch { /* already failed */ } closed = true; throw error; }

  const instance = formatHolderInstance(randomBytes(16).toString('hex'), { pid: process.pid, process: PROCESS_LEASE_ID, namespace: identity.self });
  const held = new AsyncLocalStorage();
  const laneOwners = new WeakMap();
  const tokenOwners = new Map();
  let active = 0;
  const digest = (key, text) => digestOf(journalId, key, text);
  const checkKey = (key) => {
    if (typeof key !== 'string' || !key || Buffer.byteLength(key) > maxKeyBytes || key.includes('\0')) fail('journal-invalid', `journal keys must be non-empty strings of at most ${maxKeyBytes} bytes`);
    return key;
  };

  const meta = () => readMeta(db, journalId, expectedStamp);
  const decode = (row) => decodeRow(journalId, row);
  const readRecord = key => {
    const row = db.prepare('SELECT key, value, digest, bytes FROM records WHERE key = ?').get(key);
    return row && decode(row);
  };

  async function get(key) {
    guard.assertSame();
    checkKey(key);
    return tx('BEGIN', () => {
      meta();
      return readRecord(key);
    });
  }

  // The key carries the wallet and chain independently of the value. A damaged value in
  // either view of that wallet must be checked even if its account number is unreadable.
  function walletEntries(direct, scoped) {
    guard.assertSame();
    return tx('BEGIN', () => {
      meta();
      const rows = db.prepare('SELECT key, value, digest, bytes FROM records WHERE instr(key, ?) = 1 OR instr(key, ?) = 1 ORDER BY seq').all(direct, scoped);
      return rows.map(row => [row.key, decode(row)]);
    });
  }

  const allRecords = () => db.prepare('SELECT key, value, digest, bytes FROM records ORDER BY seq').all().map(row => [row.key, decode(row)]);
  function readEntries() {
    guard.assertSame();
    return tx('BEGIN', () => {
      meta();
      return allRecords();
    });
  }

  async function entries() { return readEntries(); }

  // Every row's key and bytes, whether it is history, archived: true for rows outside the active budget, and `describe(key, value)` of it as `facts`, beside the limits each
  // namespace has: { maxRecords, maxValueBytes, maxTotalBytes, rows: [{ key, bytes, history, archived?, facts }] }, frozen and in the order
  // the rows were first written. A fresh read checks every row synchronously. The last answer is reused only for consecutive
  // calls with the same `describe`, unchanged journal and, for artifacts, unchanged archive membership in the transport journal.
  let lastUsage = null;
  function usage(describe) {
    guard.assertSame();
    return tx('BEGIN', () => {
      const version = `${db.prepare('PRAGMA data_version').get().data_version}/${db.prepare('SELECT total_changes() AS n').get().n}`;
      // A transport commit can also change the artifact budget without touching this file.
      const membership = basename(path) === artifactFile ? archivedDigests(db, path, journalId) : undefined;
      if (lastUsage?.version !== version || lastUsage.describe !== describe || (membership &&
          (membership.size !== lastUsage.membership.size || [...membership].some((digest) => !lastUsage.membership.has(digest))))) {
        lastUsage = { version, describe, membership, answer: readUsage(db, path, journalId, { maxRecords, maxValueBytes, maxTotalBytes }, describe, expectedStamp, membership) };
      }
      return lastUsage.answer;
    });
  }

  const name = basename(path);
  const siblingPath = name === artifactFile ? join(directory, transportFile) : undefined;
  writes = createWriteBudget(db, meta, (sibling) => {
    const source = name === transportFile ? db : sibling;
    return source ? archiveMembers(source, journalId) : new Set();
  }, siblingPath);

  function writeRecord(state, key, text, bytes) {
    const { meta: m, archived } = state;
    const old = db.prepare('SELECT bytes, digest FROM records WHERE key = ?').get(key);
    const records = Number(m.records) + (old ? 0 : 1);
    const total = Number(m.total_bytes) - (old?.bytes ?? 0) + bytes;
    const budget = key.startsWith('eb/') ? state.history : state.native;
    const counted = old && !archived.has(old.digest), nextDigest = digest(key, text);
    const active = !archived.has(nextDigest);
    const n = budget.n - (counted ? 1 : 0) + (active ? 1 : 0);
    const size = budget.bytes - (counted ? old.bytes : 0) + (active ? bytes : 0);
    if (active && (n > maxRecords || size > maxTotalBytes)) {
      fail('journal-capacity', 'journal record capacity is exhausted; nothing was written');
    }
    if (old && !counted && nextDigest !== old.digest) fail('journal-key-exists', 'the record belongs to a filed order and is never overwritten; nothing was written');
    if (old) db.prepare('UPDATE records SET value = ?, digest = ?, bytes = ? WHERE key = ?').run(text, nextDigest, bytes, key);
    else {
      db.prepare('INSERT INTO records (key, seq, value, digest, bytes) VALUES (?, ?, ?, ?, ?)').run(key, Number(m.next_seq), text, nextDigest, bytes);
      db.prepare("UPDATE meta SET value = ? WHERE key = 'next_seq'").run(String(Number(m.next_seq) + 1));
    }
    db.prepare("UPDATE meta SET value = ? WHERE key = 'records'").run(String(records));
    db.prepare("UPDATE meta SET value = ? WHERE key = 'total_bytes'").run(String(total));
    m.records = records;
    m.total_bytes = total;
    if (!old) m.next_seq = Number(m.next_seq) + 1;
    budget.n = n;
    budget.bytes = size;
  }
  const checkedRecord = (value) => {
    const text = exactJson(value);
    const bytes = Buffer.byteLength(text);
    if (bytes > maxValueBytes) fail('journal-capacity', `record exceeds ${maxValueBytes} bytes; nothing was written`);
    return { text, bytes };
  };

  // The initial broadcast and an explicit reopen under their own wallet lock also record the lane.
  // Readback, recovery and ordinary single-key writes keep their own ordering.
  function broadcastLane(key, value) {
    if (value?.stage !== 'broadcast-started' || key !== `devnet/native-transfer/${value.hash}`
        || !value.networkBinding || value.signedTransaction?.hash !== value.hash || !value.signedTransaction?.content?.from
        || value.closing !== undefined || value.storageWriteResends !== undefined
        || (value.storageWriteTries?.count > 0 && !savingReopen(value))) return null;
    const lane = nativeWalletLaneKey(value.networkBinding, value.signedTransaction.content.from);
    return held.getStore()?.has(lane) ? checkKey(lane) : null;
  }

  const put = (key, value) => store(key, value);
  const compareAndPut = (key, expected, value, locks) => store(key, value, { expected, locks });

  // A CREATE may use the paired commit only to renew an existing closing mark.
  function renewsCreate(lane, key, value, expected) {
    const tx = value?.signedTransaction;
    if (tx?.content?.type !== 'storageProgram' || !tx.content.from || !tx.hash || tx.hash !== value.hash
        || tx.content.nonce === undefined || tx.content.nonce !== value.nonce || !value.networkBinding
        || key !== `devnet/native-transfer/${tx.hash}` || lane !== nativeWalletLaneKey(value.networkBinding, tx.content.from)) return false;
    const { intent, lane: current } = JSON.parse(expected);
    return current?.hash === tx.hash && intent?.hash === tx.hash && isDeepStrictEqual(current.signedTransaction, tx)
      && isDeepStrictEqual(intent.signedTransaction, tx) && intent.stage === value.stage
      && validClosing(intent.closing) && validClosing(value.closing) && canReclose(intent.closing?.build, value.closing?.build)
      && value.closing.block?.number >= intent.closing.block?.number;
  }

  // An answer replaces only the two exact starts. A start compares the prior
  // lane and intent, which can independently be absent, under the same lock.
  async function putPaymentPair(lane, key, value, expected, beforePublish) {
    if (expected === undefined && value?.closing === undefined && ['broadcast-accepted', 'broadcast-answered'].includes(value?.stage)) {
      const started = { ...value, stage: 'broadcast-started' };
      expected = JSON.stringify({ lane: started, intent: started });
    }
    if (!held.getStore()?.has(lane) || typeof expected !== 'string'
        || !(matchesPaymentPair(lane, key, value) || renewsCreate(lane, key, value, expected))) {
      fail('journal-fenced', 'the payment needs its own locked lane and intent');
    }
    return store(key, value, { pairLane: checkKey(lane), expected, beforePublish });
  }

  // Check each lock and charge each row against the current totals in one IMMEDIATE commit.
  async function store(key, value, condition) {
    guard.assertWrite();
    checkKey(key);
    const { text, bytes } = checkedRecord(value);
    const lane = condition?.pairLane ?? broadcastLane(key, value);
    const write = () => tx('BEGIN IMMEDIATE', () => {
      const state = writes.read();
      for (const name of condition?.locks ?? []) {
        const mine = held.getStore()?.get(name);
        if (!mine || db.prepare('SELECT token FROM locks WHERE key = ?').get(name)?.token !== mine) fail('journal-fenced', 'the request lock was lost');
      }
      if (condition?.pairLane) {
        if (JSON.stringify({ lane: readRecord(lane), intent: readRecord(key) }) !== condition.expected) fail('journal-fenced', 'the payment rows changed before commit');
      } else if (condition && !isDeepStrictEqual(readRecord(key), condition.expected)) {
        fail('journal-fenced', 'the record changed before this write');
      }
      // A replacement keeps the old proof and retires only its exact source
      // cancellation in the same commit as the new prepared key.
      if (condition?.replacement) {
        for (const [name, record] of condition.replacement(allRecords())) {
          const value = checkedRecord(record);
          if (db.prepare('SELECT 1 FROM locks WHERE key = ?').get(checkKey(name))) fail('journal-fenced', 'the payment record is locked');
          writeRecord(state, name, value.text, value.bytes);
          if (!isDeepStrictEqual(readRecord(name), record)) fail('journal-fenced', 'the payment history was not retained');
        }
      }
      for (const target of lane === null ? [key] : [lane, key]) {
        const mine = held.getStore()?.get(target);
        const lock = db.prepare('SELECT token FROM locks WHERE key = ?').get(target);
        if (mine ? lock?.token !== mine : lock) fail('journal-fenced', mine ? 'this holder no longer owns the wallet lane lock; nothing was written' : 'another holder owns this key; nothing was written');
        writeRecord(state, target, text, bytes);
      }
      if (condition?.locks && !isDeepStrictEqual(readRecord(key), value)) fail('journal-fenced', 'the exact request end was not retained');
    });
    if (condition?.beforePublish) return trackNetworkWrite(guard, rigSelection, async () => {
      await condition.beforePublish();
      guard.assertWrite();
      write();
    });
    // Without a profile the write ends inside this call, so the journal can be closed right after it.
    if (!rigSelection) return void write();
    return trackNetworkWrite(guard, rigSelection, async () => { write(); });
  }

  // Adds a record that does not exist yet while this context holds `laneKey`:
  // the lane's lock row still being this holder's, the key's absence and the
  // capacity are checked in one IMMEDIATE commit. Throws journal-fenced when the
  // lane is not held, or its lock was removed or taken by another holder,
  // journal-key-exists (nothing is overwritten) and journal-capacity.
  async function appendUnderLock(laneKey, key, value) {
    guard.assertWrite();
    checkKey(laneKey); checkKey(key);
    const { text, bytes } = checkedRecord(value);
    const mine = held.getStore()?.get(laneKey);
    const mineAtKey = held.getStore()?.get(key);
    const write = () => tx('BEGIN IMMEDIATE', () => {
      const state = writes.read();
      if (!mine || db.prepare('SELECT token FROM locks WHERE key = ?').get(laneKey)?.token !== mine) fail('journal-fenced', 'this context does not own the wallet lane lock; nothing was written');
      // As `put`: a key another holder locks is not written (a key this context
      // locks itself, such as the lane, passes with its own token).
      const keyLock = db.prepare('SELECT token FROM locks WHERE key = ?').get(key);
      if (keyLock && keyLock.token !== mineAtKey) fail('journal-fenced', 'another holder owns this key; nothing was written');
      if (db.prepare('SELECT 1 FROM records WHERE key = ?').get(key)) fail('journal-key-exists', 'the record already exists and is never overwritten; nothing was written');
      writeRecord(state, key, text, bytes);
    });
    // Without a profile the write ends inside this call, so the journal can be closed right after it.
    if (!rigSelection) return void write();
    return trackNetworkWrite(guard, rigSelection, async () => { write(); });
  }

  const holderOf = (row) => classifyHolder(directory, { instance: row.instance, pid: row.pid, acquiredAt: row.acquired_at }, identity);
  // Inside the acquiring transaction: removes `lock` when its holder has exited,
  // by compare-and-set on the exact row. Any other holder keeps the lane busy.
  const reclaimedFromExited = (key, lock) => holderOf(lock) === 'exited'
    && db.prepare('DELETE FROM locks WHERE key = ? AND token = ? AND instance = ? AND fence = ?').run(key, lock.token, lock.instance, lock.fence).changes === 1;

  async function withWalletLock(key, work) {
    guard.assertWrite();
    checkKey(key);
    if (typeof work !== 'function') fail('journal-invalid', 'lock work must be a function');
    const outer = held.getStore() ?? new Map();
    // Same-key reentry is unsupported (existing in-memory journals deadlock);
    // it fails at once instead of waiting. Distinct nested keys are supported.
    if (outer.has(key)) fail('journal-reentrant', 'this context already holds this wallet lane; reentrant locking is unsupported');
    const token = randomBytes(16).toString('hex');
    const deadline = performance.now() + lockTimeoutMs;
    for (;;) {
      let acquired = false;
      try {
        acquired = tx('BEGIN IMMEDIATE', () => {
          const m = meta();
          // A lane whose own record changed is never handed to new work.
          const row = db.prepare('SELECT key, value, digest, bytes FROM records WHERE key = ?').get(key);
          if (row) decode(row);
          const lock = db.prepare('SELECT token, instance, pid, fence, acquired_at FROM locks WHERE key = ?').get(key);
          if (lock && !reclaimedFromExited(key, lock)) return false;
          const fence = Number(m.fence) + 1;
          db.prepare('INSERT INTO locks (key, token, instance, pid, fence, acquired_at) VALUES (?, ?, ?, ?, ?, ?)').run(key, token, instance, process.pid, fence, new Date().toISOString());
          db.prepare("UPDATE meta SET value = ? WHERE key = 'fence'").run(String(fence));
          return true;
        });
      } catch (error) { if (error.code !== 'journal-busy') throw error; }
      if (acquired) break;
      if (performance.now() >= deadline) fail('journal-busy', 'the wallet lane is held by another holder; no work was started');
      await sleep(Math.min(pollMs, Math.max(1, deadline - performance.now())));
    }
    active += 1;
    const owner = Object.freeze({});
    laneOwners.set(owner, { key, token });
    tokenOwners.set(token, owner);
    let outcome;
    try { outcome = { value: await held.run(new Map(outer).set(key, token), () => work(owner)) }; } catch (error) { outcome = { error }; }
    laneOwners.delete(owner);
    tokenOwners.delete(token);
    // Release happens only after this holder's work has settled. Failure to
    // release leaves the lane held (fail closed) and is reported to the caller.
    try {
      const removed = tx('BEGIN IMMEDIATE', () => db.prepare('DELETE FROM locks WHERE key = ? AND token = ?').run(key, token).changes);
      if (removed !== 1) fail('journal-fenced', 'the wallet lane lock was removed while held; results must be reconciled by readback', 'error' in outcome ? { cause: outcome.error } : undefined);
    } finally { active -= 1; }
    if ('error' in outcome) throw outcome.error;
    return outcome.value;
  }

  // The lane when this context already holds it and its lock row is still this
  // holder's (journal-fenced otherwise: a context kept past its release, or a
  // removed or taken lock, never runs `work`), else acquired once through
  // withWalletLock. An explicit owner reuses only its live lane, even outside
  // the acquiring async frame; a foreign, wrong-lane or released owner refuses
  // journal-fenced. `work(owner)` receives the lane's owner on every path, the
  // reused lane's own owner or the newly acquired one. Options that are not an
  // object refuse journal-invalid. `work` must not take the same lane again.
  async function withOwnedOrAcquiredLane(laneKey, work, options = {}) {
    guard.assertWrite();
    checkKey(laneKey);
    if (typeof work !== 'function') fail('journal-invalid', 'lock work must be a function');
    if (typeof options !== 'object' || options === null) fail('journal-invalid', 'lane options must be an object');
    const { owner } = options;
    const explicit = owner === undefined ? undefined : laneOwners.get(owner);
    if (owner !== undefined && explicit?.key !== laneKey) fail('journal-fenced', 'the supplied owner does not own this wallet lane; nothing was started');
    const mine = explicit?.token ?? held.getStore()?.get(laneKey);
    if (mine === undefined) return withWalletLock(laneKey, work);
    const liveOwner = tokenOwners.get(mine);
    if (liveOwner === undefined || tx('BEGIN', () => db.prepare('SELECT token FROM locks WHERE key = ?').get(laneKey)?.token) !== mine) fail('journal-fenced', 'this context no longer owns the wallet lane lock; nothing was started');
    return held.run(new Map(held.getStore()).set(laneKey, mine), () => work(liveOwner));
  }

  // Each lock row with its holder class (holder-incarnation.mjs): only 'exited'
  // is reclaimed on acquisition; the rest stay busy until released explicitly.
  function inspectLocks() {
    guard.assertSame();
    return tx('BEGIN', () => db.prepare('SELECT key, instance, pid, fence, acquired_at FROM locks ORDER BY fence').all()
      .map((r) => ({ key: r.key, instance: r.instance, pid: r.pid, fence: r.fence, acquiredAt: r.acquired_at, thisInstance: r.instance === instance, holder: holderOf(r) })));
  }

  // Explicit operator action after independently establishing that the holder
  // process is gone, for a row nothing here proves gone (a lock written before
  // incarnations, another boot, no identity). It removes only mutual exclusion;
  // records are untouched, so an issued or unknown lane stage still refuses
  // every new payload.
  function releaseAbandonedLock({ key, instance: holder, fence } = {}) {
    guard.assertWrite();
    checkKey(key);
    if (holder === instance) fail('journal-lock-live', 'this live journal instance owns the lock');
    return tx('BEGIN IMMEDIATE', () => {
      meta();
      if (db.prepare('DELETE FROM locks WHERE key = ? AND instance = ? AND fence = ?').run(key, holder, fence).changes !== 1) fail('journal-lock-mismatch', 'no lock row matches this exact key, holder and fence');
      return { released: true, recordsChanged: 0 };
    });
  }

  function close() {
    if (closed) return;
    if (active > 0) fail('journal-busy', 'the journal has active wallet lane work');
    closed = true;
    CLOSED_INSTANCES.add(instance);
    peers.delete(holder);
    if (!peers.size) OPEN_FILES.delete(file);
    try { writes.close(); } finally { db.close(); }
  }

  // A copied journal keeps its journal id, so a saved holder also names the file itself. 'ended' is proven: this process closed that
  // handle, or its process exited. 'unproven': nothing here can tell, as after a reboot. 'refused': it may run, or is not this file's.
  const { dev, ino } = statSync(path, { bigint: true }), file = `${dev}:${ino}`;
  function holderState(saved) {
    const found = saved?.file === file ? classifyHolder(directory, saved, identity) : null;
    if (found === 'exited' || (found === 'this-process' && CLOSED_INSTANCES.has(saved.instance))) return 'ended';
    return ['other-boot', 'no-identity', 'lease-unproven'].includes(found) ? 'unproven' : 'refused';
  }

  const journal = { journalId, instance, path, get, put, compareAndPut, putPaymentPair, entries, entriesSync: readEntries, usage, withWalletLock, appendUnderLock, withOwnedOrAcquiredLane, inspectLocks, releaseAbandonedLock, close };
  const replacePayment = (key, expected, value, locks, replacement) => store(key, value, { expected, locks, replacement });
  registerDurableJournal(journal, { maxKeyBytes, walletEntries, replacePayment });
  const holder = { instance, pid: process.pid, acquiredAt: new Date().toISOString(), file };
  const peers = OPEN_FILES.get(file) ?? new Set();
  peers.add(holder);
  OPEN_FILES.set(file, peers);
  journalHolders.set(journal, { holder, holderState, peers, usage });
  return journal;
}
