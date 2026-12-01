// Schema admission on open: an unknown or newer version, and a corrupt header
// or JSON body, refuse before any row is rewritten. A known predecessor upgrades
// in place and keeps the rows it already had.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createSellerDurableState, SELLER_STATE_SCHEMA_VERSION } from '../src/dacs/seller-durable-state.mjs';
import { createSellerTransportStore, SELLER_TRANSPORT_SCHEMA_VERSION } from '../src/dacs/seller-transport-auth.mjs';
import { createPaymentEvidenceWalletJournal, WALLET_JOURNAL_FORMAT_VERSION } from '../src/dacs/payment-evidence-wallet-journal.mjs';
import { openPartyVetStore, PARTY_VET_STORE_VERSION } from '../src/devnet-demo/party-vet-store.mjs';
import { JOB, seller } from './helpers/protocol-fixture.mjs';

const directory = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'schema-version-'));
  chmodSync(dir, 0o700);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const code = (expected) => (error) => error?.code === expected && typeof error.message === 'string' && error.message.length > 0;
const sellerConfig = (dir) => ({ dir, signer: { claim: seller.claim, sign: seller.signBytes }, listingPin: { contentHash: 'a'.repeat(64) } });
const walletOptions = (path) => ({
  path,
  signCreate: async () => null,
  broadcast: async () => null,
  readAccountNonce: async () => 0,
  readTransactionState: async () => 'absent',
  now: () => 1,
});

function privateDatabase(path) {
  const db = new Database(path);
  chmodSync(path, 0o600);
  return db;
}

test('transport store refuses a newer schema and a corrupt header without rewriting them, and upgrades an unstamped predecessor', (t) => {
  const dir = directory(t);
  const current = join(dir, 'current.sqlite');
  const store = createSellerTransportStore({ path: current });
  store.close();
  const marked = privateDatabase(current);
  marked.prepare('INSERT INTO peer_meta VALUES (?, ?)').run('kept', 'row');
  marked.pragma(`user_version = ${SELLER_TRANSPORT_SCHEMA_VERSION + 1}`);
  marked.close();
  assert.throws(() => createSellerTransportStore({ path: current }), code('seller_transport_schema_unsupported'));
  const after = privateDatabase(current);
  try {
    assert.equal(after.prepare("SELECT value FROM peer_meta WHERE key = 'kept'").get().value, 'row');
    assert.equal(after.pragma('user_version', { simple: true }), SELLER_TRANSPORT_SCHEMA_VERSION + 1);
  } finally { after.close(); }

  const header = join(dir, 'header.sqlite');
  writeFileSync(header, 'not a database', { mode: 0o600 });
  assert.throws(() => createSellerTransportStore({ path: header }), code('seller_transport_schema_corrupt'));
  assert.equal(readFileSync(header, 'utf8'), 'not a database');

  const legacy = join(dir, 'legacy.sqlite');
  const older = privateDatabase(legacy);
  older.exec(`CREATE TABLE peer_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE peer_jobs (job TEXT PRIMARY KEY, context TEXT NOT NULL);
    CREATE TABLE peer_effects (effect TEXT PRIMARY KEY, owner TEXT NOT NULL, state TEXT NOT NULL, status INTEGER, response TEXT);
    CREATE TABLE peer_slots (slot TEXT PRIMARY KEY, effect TEXT NOT NULL);
    CREATE TABLE peer_transactions (tx TEXT PRIMARY KEY, job TEXT NOT NULL, effect TEXT NOT NULL);
    CREATE TABLE peer_nonces (nonce TEXT PRIMARY KEY, request_hash TEXT NOT NULL, effect TEXT NOT NULL, status INTEGER, response TEXT);`);
  older.prepare('INSERT INTO peer_nonces VALUES (?, ?, ?, NULL, NULL)').run('buyer:nonce', 'a'.repeat(64), 'effect');
  older.pragma('user_version = 0');
  older.close();
  const upgraded = createSellerTransportStore({ path: legacy });
  upgraded.close();
  const stamped = privateDatabase(legacy);
  try {
    assert.equal(stamped.pragma('user_version', { simple: true }), SELLER_TRANSPORT_SCHEMA_VERSION);
    assert.equal(stamped.prepare("SELECT request_hash FROM peer_nonces WHERE nonce = 'buyer:nonce'").get().request_hash, 'a'.repeat(64));
    assert.equal(stamped.prepare("SELECT name FROM sqlite_master WHERE name = 'kit_purchase_profiles'").get().name, 'kit_purchase_profiles');
  } finally { stamped.close(); }

  const unknown = join(dir, 'unknown.sqlite');
  const foreign = privateDatabase(unknown);
  foreign.exec('CREATE TABLE future_rows (id TEXT)');
  foreign.prepare('INSERT INTO future_rows VALUES (?)').run('kept');
  foreign.close();
  assert.throws(() => createSellerTransportStore({ path: unknown }), code('seller_transport_schema_corrupt'));
  const untouched = privateDatabase(unknown);
  try {
    assert.equal(untouched.prepare('SELECT id FROM future_rows').get().id, 'kept');
    assert.equal(untouched.prepare("SELECT name FROM sqlite_master WHERE name = 'peer_jobs'").get(), undefined);
  } finally { untouched.close(); }
});

test('seller state refuses a newer schema, a corrupt header and corrupt JSON, and upgrades a session-only predecessor', async (t) => {
  const dir = directory(t);
  const config = sellerConfig(dir);
  const store = await createSellerDurableState(config);
  await store.withJob(JOB, () => store.saveSession({ jobId: JOB }));
  store.close();
  const path = join(dir, 'seller-state.sqlite');
  const current = new Database(path);
  const context = current.prepare("SELECT value FROM seller_meta WHERE key = 'context'").get().value;
  current.pragma(`user_version = ${SELLER_STATE_SCHEMA_VERSION + 1}`);
  current.close();
  await assert.rejects(createSellerDurableState(config), code('seller_state_version_unsupported'));
  const newer = new Database(path, { readonly: true });
  try {
    assert.equal(newer.prepare("SELECT value FROM seller_meta WHERE key = 'context'").get().value, context);
    assert.equal(newer.pragma('user_version', { simple: true }), SELLER_STATE_SCHEMA_VERSION + 1);
    assert.equal(newer.prepare('SELECT job FROM seller_jobs').get().job, JOB);
  } finally { newer.close(); }

  const restored = new Database(path);
  restored.pragma(`user_version = 0`);
  restored.exec('DROP TABLE seller_effects; DROP TABLE seller_settlements; DROP TABLE seller_anchors');
  restored.close();
  const upgraded = await createSellerDurableState(config);
  try {
    assert.equal(upgraded.loadSession(JOB).jobId, JOB);
  } finally { upgraded.close(); }
  const stamped = new Database(path, { readonly: true });
  try {
    assert.equal(stamped.pragma('user_version', { simple: true }), SELLER_STATE_SCHEMA_VERSION);
    assert.equal(stamped.prepare("SELECT name FROM sqlite_master WHERE name = 'seller_effects'").get().name, 'seller_effects');
  } finally { stamped.close(); }

  const broken = new Database(path);
  broken.prepare("UPDATE seller_meta SET value = ? WHERE key = 'context'").run('{');
  broken.close();
  await assert.rejects(createSellerDurableState(config), code('seller_state_corrupt'));
  const keptJson = new Database(path, { readonly: true });
  try { assert.equal(keptJson.prepare("SELECT value FROM seller_meta WHERE key = 'context'").pluck().get(), '{'); }
  finally { keptJson.close(); }

  const junkDir = directory(t);
  const junk = join(junkDir, 'seller-state.sqlite');
  writeFileSync(junk, 'not a database', { mode: 0o600 });
  await assert.rejects(createSellerDurableState(sellerConfig(junkDir)), code('seller_state_corrupt'));
  assert.equal(readFileSync(junk, 'utf8'), 'not a database');
});

test('wallet journal refuses a newer version, corrupt JSON and a corrupt header, and stamps an unversioned current journal', (t) => {
  const dir = directory(t);
  const path = join(dir, 'evidence.sqlite');
  const opened = createPaymentEvidenceWalletJournal(walletOptions(path));
  opened.close();
  const legacy = privateDatabase(path);
  legacy.prepare("DELETE FROM journal_meta WHERE key = 'format-version'").run();
  legacy.prepare('INSERT INTO evidence_creates VALUES (?, ?, ?, ?, ?, ?, NULL)').run('addr', 'ab'.repeat(32), 'cd'.repeat(32), 1, '{"kept":true}', 1);
  legacy.close();
  const upgraded = createPaymentEvidenceWalletJournal(walletOptions(path));
  upgraded.close();
  const stamped = privateDatabase(path);
  try {
    assert.equal(stamped.prepare("SELECT value FROM journal_meta WHERE key = 'format-version'").get().value, String(WALLET_JOURNAL_FORMAT_VERSION));
    assert.equal(stamped.prepare('SELECT signed_transaction FROM evidence_creates').get().signed_transaction, '{"kept":true}');
  } finally { stamped.close(); }

  const newer = privateDatabase(path);
  newer.prepare("UPDATE journal_meta SET value = ? WHERE key = 'format-version'").run(String(WALLET_JOURNAL_FORMAT_VERSION + 1));
  newer.close();
  assert.throws(() => createPaymentEvidenceWalletJournal(walletOptions(path)), code('wallet_journal_version_unsupported'));
  const keptVersion = privateDatabase(path);
  try { assert.equal(keptVersion.prepare("SELECT value FROM journal_meta WHERE key = 'format-version'").pluck().get(), String(WALLET_JOURNAL_FORMAT_VERSION + 1)); }
  finally { keptVersion.close(); }

  const reset = privateDatabase(path);
  reset.prepare("UPDATE journal_meta SET value = '1' WHERE key = 'format-version'").run();
  reset.prepare("UPDATE evidence_creates SET signed_transaction = '{'").run();
  reset.close();
  assert.throws(() => createPaymentEvidenceWalletJournal(walletOptions(path)), code('wallet_journal_corrupt'));
  const keptJson = privateDatabase(path);
  try { assert.equal(keptJson.prepare('SELECT signed_transaction FROM evidence_creates').pluck().get(), '{'); }
  finally { keptJson.close(); }

  const header = join(dir, 'header.sqlite');
  writeFileSync(header, 'not a database', { mode: 0o600 });
  assert.throws(() => createPaymentEvidenceWalletJournal(walletOptions(header)), code('wallet_journal_corrupt'));
  assert.equal(readFileSync(header, 'utf8'), 'not a database');
});

test('party Vet store refuses a newer or unknown version and a corrupt header without rewriting rows', async (t) => {
  const dir = directory(t);
  const path = join(dir, 'party.sqlite');
  const store = openPartyVetStore({ path, mode: 'create' });
  await store.update('kept', () => ({ checkpoint: 'issued' }));
  store.close();
  const newer = privateDatabase(path);
  newer.prepare("UPDATE meta SET value = ? WHERE key = 'version'").run(String(PARTY_VET_STORE_VERSION + 1));
  newer.close();
  const before = readFileSync(path);
  assert.throws(() => openPartyVetStore({ path, mode: 'open' }), code('journal-version-unsupported'));
  assert.deepEqual(readFileSync(path), before);

  const unknown = privateDatabase(path);
  unknown.prepare("UPDATE meta SET value = 'beta' WHERE key = 'version'").run();
  unknown.close();
  const unknownBytes = readFileSync(path);
  assert.throws(() => openPartyVetStore({ path, mode: 'open' }), code('journal-integrity'));
  assert.deepEqual(readFileSync(path), unknownBytes);

  const header = join(dir, 'header.sqlite');
  writeFileSync(header, 'not a database', { mode: 0o600 });
  const headerBytes = readFileSync(header);
  assert.throws(() => openPartyVetStore({ path: header, mode: 'open' }), code('journal-integrity'));
  assert.deepEqual(readFileSync(header), headerBytes);
});
