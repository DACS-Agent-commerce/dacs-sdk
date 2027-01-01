import './helpers/kit-guard-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as paths, wireOperationId } from '@kynesyslabs/dacs/wire';
import { PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';
import { checkSellerStart } from '../src/dacs/seller-start.mjs';
import { acquireSellerStateLock } from '../src/devnet-demo/seller-state-lock.mjs';
import { createSellerTransportStore } from './helpers/bound-transport-store.mjs';
import { FIXTURE_PROFILE } from './helpers/wire-authority-fixture.mjs';

const seller = 'did:demos:agent:' + '2'.repeat(64), buyer = 'did:demos:agent:' + '1'.repeat(64);
const listingPin = { listingId: 'test-order', version: 1, contentHash: sha256Hex('listing') };
const profile = { ...FIXTURE_PROFILE, revision: PHASE1_PROFILE_REVISION };
const now = () => 1_793_102_400_000;

test('a live payment and a retired unpaid order survive the same startup check', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-start-accounting-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'transport'), { mode: 0o700 });
  const path = join(root, 'transport/transport.sqlite');
  const lock = await acquireSellerStateLock(root, { now });
  const store = createSellerTransportStore({ path, now });
  const jobId = '01M5YKPJG0248H248H248H248H', retired = '01M5YKPJG048H248H248H248H2';
  try {
    store.bind({ seller, listingPin });
    const body = { payerPayingKey: buyer, txHash: sha256Hex('payment') };
    const payload = { version: '1', kind: 'request', method: 'POST', path: paths.payments, seller, buyer, jobId, listingPin,
      agreementHash: sha256Hex('agreement'), bodyHash: sha256Hex(canonicalize(body)), nonce: 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYX',
      expiresAt: now() + 30_000, profile };
    const operationId = wireOperationId(payload);
    await store.reservationAccounting.reserveAccounted({ payload, operationId, route: paths.payments, keepProfile: profile,
      paymentTx: body.txHash, checked: { body, reserve: () => ({ operationId, state: 'recover', attempt: 1, leaseUntil: now() + 300_000 }) } });
  } finally { store.close(); lock.release(); }

  const write = work => {
    const db = new Database(path, { fileMustExist: true });
    try { return work(db); } finally { db.close(); }
  };
  const key = sha256Hex('old nonce');
  write(db => {
    assert.equal(db.prepare('SELECT attempt FROM kit_payment_attempts').get().attempt, 1);
    db.prepare('INSERT INTO kit_purchase_profiles VALUES (?, ?, ?)').run(retired, canonicalize(profile), now());
    db.prepare('INSERT INTO kit_job_holds VALUES (?, ?, ?, ?, 1)').run(retired, buyer, seller, canonicalize(listingPin));
    db.prepare('INSERT INTO kit_job_owners VALUES (?, ?, ?, ?, ?, 1)').run(retired, buyer, seller, canonicalize(listingPin), sha256Hex('old'));
    db.prepare('INSERT INTO kit_slot_retirements (job, job_retired, context_retired) VALUES (?, 1, 1)').run(retired);
    const operation = wireOperationId({ seller, jobId: retired, path: paths.proposals });
    db.prepare('INSERT INTO kit_unpaid_order_lines VALUES (?, ?, ?)').run(retired, sha256Hex('proof'),
      JSON.stringify([[key, operation, sha256Hex('request'), 'completed']]));
  });
  assert.throws(() => checkSellerStart(root, [], { now }), { code: 'previous_purchase_open' });
  const check = () => checkSellerStart(root, [profile.revision], { now });
  check();
  const refused = () => assert.throws(check, { code: 'previous_purchase_open' });
  // The journal check works without the built-in database module and leaves no file beside the journal.
  const journal = join(root, 'seller-artifacts.sqlite'), builtin = process.getBuiltinModule;
  const make = columns => {
    const db = new Database(journal);
    try { db.exec(`CREATE TABLE meta (key); CREATE TABLE records (key); CREATE TABLE locks (${columns})`); } finally { db.close(); }
  };
  make('instance, pid, acquired_at');
  const hidden = t.mock.method(process, 'getBuiltinModule', name => (name === 'node:sqlite' ? undefined : builtin(name)));
  check();
  hidden.mock.restore();
  assert.deepEqual(readdirSync(root).filter(name => name.includes('seller-artifacts')), ['seller-artifacts.sqlite']);
  // A journal that cannot be read still refuses the start, and the refusal keeps the real cause.
  rmSync(journal);
  make('other');
  assert.throws(check, error => error.code === 'previous_purchase_open' && error.cause?.code === 'SQLITE_ERROR');
  rmSync(journal);
  check();
  const change = sql => write(db => db.exec(sql));
  for (const [table, column, value] of [
    ['kit_payment_attempts', 'attempt', -1], ['kit_payment_attempts', 'binding', sha256Hex('other')],
    ['kit_payment_attempts', 'holder', '{}'], ['kit_payment_attempts', 'leaseUntil', 'invalid'],
    ['kit_reservations', 'route', paths.proposals], ['kit_unpaid_totals', 'requests', 0],
    ['kit_unpaid_order_lines', 'requests', '[]'], ['kit_unpaid_order_lines', 'proof', 'invalid'],
  ]) {
    const old = write(db => db.prepare(`SELECT ${column} FROM ${table}`).pluck().get());
    const set = next => write(db => db.prepare(`UPDATE ${table} SET ${column} = ?`).run(next));
    set(value);
    refused();
    set(old);
    check();
  }
  change('DELETE FROM kit_unpaid_keys');
  refused();
  write(db => db.prepare('INSERT INTO kit_unpaid_keys VALUES (unhex(?), ?)').run(key, retired));
  check();
  change('CREATE TABLE checked_record_starts (genesis_hash TEXT)');
  check();
  change('CREATE TABLE unknown_accounting (id INTEGER)');
  refused();
  change('DROP TABLE unknown_accounting; ALTER TABLE kit_payment_attempts ADD COLUMN unexpected TEXT');
  refused();
});
