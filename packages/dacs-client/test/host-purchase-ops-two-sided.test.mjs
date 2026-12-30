// The shipped operations adapter and the purchase operation id check, on the
// client's own schema and transaction store.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  PURCHASE_STATE_SCHEMA, createSqlitePurchaseStore, createPurchaseOperations, isPurchaseOperationId,
  sellerSessionTransitionState, OperationError, NotWiredError,
} from '../src/index.mjs';
import { sha256Hex } from '../src/util/ids.mjs';
import { openDatabase } from './helpers/purchase-integrity-database.mjs';
import { createOperationStore } from './helpers/purchase-integrity-operations.mjs';

const NOW = 1_900_000_000_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const SECRET = 'TEST-'.repeat(8);
const OTHER_SECRET = 'TEST-other-'.repeat(4);
const ACCOUNT_A = 'TEST-account-a', ACCOUNT_B = 'TEST-account-b';
const HANDOFF_HASH_PREFIX = 'dacs-handoff-hash:';

function freshDatabase(t, db = new DatabaseSync(':memory:')) {
  t.after(() => { if (db.isOpen) db.close(); });
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(PURCHASE_STATE_SCHEMA);
  addAccounts(db);
  return { db, store: createSqlitePurchaseStore() };
}
function addAccounts(db) {
  const insert = db.prepare('INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, ?, ?, ?)');
  for (const id of [ACCOUNT_A, ACCOUNT_B]) insert.run(id, 'TEST-issuer', id, new Date(NOW).toISOString());
}
function adapter(t, options = {}) {
  const { db, store } = freshDatabase(t);
  return { db, store, ops: createPurchaseOperations({ db, store, handoffSecret: SECRET, handoffTtlMs: DAY_MS, now: () => NOW, ...options }) };
}
const purchase = (overrides = {}) => ({ accountId: ACCOUNT_A, kind: 'purchase', idempotencyKey: 'TEST-key', request: { listingId: 'TEST-listing' },
  status: 'awaiting_approval', terms: { price: '2.5' }, termsHash: 'f'.repeat(64), expiresAt: new Date(NOW + 3_600_000).toISOString(), ...overrides });
const count = (db, table) => db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
const savedRow = (db, id) => ({ ...db.prepare('SELECT * FROM operations WHERE id = ?').get(id) });
const refused = (code) => (error) => error instanceof OperationError && error.code === code;

test('a pending resume keeps the seller answer private across service and store restarts', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'TEST-purchase-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const child = fileURLToPath(new URL('./helpers/resume-store-child.mjs', import.meta.url));
  const session = ['TEST', 'session', randomUUID()].join('-'), signature = Buffer.from(randomUUID() + randomUUID()).toString('base64url');
  const answer = { error: session, message: [session, 'signature', signature].join(' ') };
  for (const step of ['create', 'transition', 'read']) {
    const run = spawnSync(process.execPath, [child, join(dir, 'purchase.sqlite'), step], { input: JSON.stringify(answer), encoding: 'utf8' });
    assert.equal(run.signal ?? run.status, step === 'read' ? 0 : 'SIGKILL', run.stderr);
    for (const word of ['refusedAnswer', session, signature]) assert.ok(!(run.stdout + run.stderr).includes(word), step);
  }
});

// One scripted purchase, run against an operations store; returns every result.
function scriptedPurchase(ops, db, transaction) {
  const results = [];
  const created = ops.createIdempotent(purchase({ jobId: 'TEST-job', state: { protocol: { stage: 'TEST-stage' } } }));
  const id = created.operation.id;
  results.push(created, ops.createIdempotent(purchase({ jobId: 'TEST-job' })));
  results.push(ops.transition(id, 'awaiting_approval', 'approved', { data: { signer: 'TEST-signer' } }));
  ops.record(id, 'TEST-recorded', { index: 1 });
  transaction(db, () => ops.appendEvent(id, 'TEST-appended'));
  results.push(ops.transition(id, 'approved', 'payment_handoff', { state: { protocol: { stage: 'TEST-next' } }, event: 'TEST-handoff', data: { nonce: 7 } }));
  for (const attempt of [() => ops.transition(id, 'approved', 'cancelled'), () => ops.createIdempotent(purchase({ request: {} }))]) {
    try { attempt(); } catch (error) { results.push({ code: error.code, message: error.message, details: error.details }); }
  }
  results.push(ops.get(ACCOUNT_A, id), ops.get(ACCOUNT_B, id), ops.findByKey(ACCOUNT_A, 'purchase', 'TEST-key'), ops.getByHandoff(id, ops.handoffTokenFor(id)), ops.history(id));
  const rows = ['operations', 'operation_events'].map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map((row) => ({ ...row })));
  return { results, rows };
}
// Replaces each operation id by its order of first appearance, and its token and token hash by a label.
function normalized(value, ops) {
  let text = JSON.stringify(value);
  const ids = [...new Set(text.match(/pur_[A-Za-z0-9_-]{16}/g))];
  ids.forEach((id, index) => {
    const token = ops.handoffTokenFor(id);
    text = text.replaceAll(id, `op-${index + 1}`).replaceAll(sha256Hex(HANDOFF_HASH_PREFIX + token), `token-hash(op-${index + 1})`).replaceAll(token, `token(op-${index + 1})`);
  });
  return JSON.parse(text);
}
