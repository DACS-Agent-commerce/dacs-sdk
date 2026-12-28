import Database from 'better-sqlite3';
import { closeUnpaidOrderWithin } from '../src/dacs/unpaid-order-line.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import fs, { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, inspectWireOperation, openWireRequestJournal, resumeAcceptedRequest, wireOperationBinding, wireOperationId, wireRequestHash } from '@kynesyslabs/dacs/wire';
import { acquireSellerStateLock } from '../src/devnet-demo/seller-state-lock.mjs';
import { sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import { endExitedPaymentAttempt } from '../src/dacs/payment-attempts.mjs';
import { SLOT_UNITS } from '../src/dacs/seller-purchase-capacity.mjs';
import { createLiveAttemptGate, createReservationCoordinator, requestNonceKey } from '../src/dacs/seller-reservation-accounting.mjs';
import { createSellerTransportStore } from './helpers/bound-transport-store.mjs';
import { paymentChargeCases } from './helpers/payment-charge-cases.mjs';
import { FIXTURE_PROFILE } from './helpers/wire-authority-fixture.mjs';

const start = 1_793_102_400_000, leaseMs = 300_000;
const path = DACS_SELLER_HTTP_PATHS.payments, jobId = '01M5YKPJG0248H248H248H248H';
const buyer = 'did:demos:agent:' + '1'.repeat(64), seller = 'did:demos:agent:' + '2'.repeat(64);
const listingPin = { listingId: 'test-order', version: 1, contentHash: sha256Hex('listing') };
const body = { payerPayingKey: buyer, txHash: sha256Hex('payment') }, wireBody = canonicalize(body);
const payload = { version: '1', kind: 'request', method: 'POST', path, buyer, seller, listingPin, jobId, agreementHash: sha256Hex('agreement'),
  bodyHash: sha256Hex(wireBody), nonce: 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYX', expiresAt: start + 30_000, profile: FIXTURE_PROFILE };
const charge = (store, request, reserve, claim = body) => store.reservationAccounting.reserveAccounted({ payload: request, checked: { body: claim, reserve },
  route: path, operationId: wireOperationId(request), keepProfile: request.profile, paymentTx: claim.txHash });
function transport(directory, now, request = payload, capacityUnits) {
  const store = createSellerTransportStore({ path: join(directory, 'transport', 'transport.sqlite'), now, capacityUnits });
  store.bind({ seller: request.seller, listingPin: request.listingPin });
  return store;
}

// The accepted payment's two immutable entries and its accounting result. Leave the state lock to the next process.
async function retain(directory, cut, { request = payload, claim = body, at = start, duration = leaseMs } = {}) {
  const operation = wireOperationId(request), scope = wireOperationBinding(request);
  const prior = cut === 'legacy' ? transport(directory, () => start) : null;
  const lock = await acquireSellerStateLock(directory);
  const store = prior ?? transport(directory, () => at, request);
  const { db } = sellerStoreInternals(store);
  if (cut === 'owner') db.exec(`CREATE TRIGGER pause_result AFTER INSERT ON kit_payment_attempts
    BEGIN SELECT RAISE(ABORT, 'pause result'); END`);
  const key = requestNonceKey(request), requestHash = wireRequestHash(request), leaseUntil = at + duration;
  const save = (name, value) => writeFileSync(join(directory, 'wire-journal', name), canonicalize(value), { mode: 0o600, flag: 'wx' });
  const stopped = new Error('stop');
  const first = charge(store, request, () => {
    if (cut === 'charge') throw stopped;
    save(`k-${key}`, { key, operationId: operation, binding: scope, requestHash });
    if (cut === 'nonce') throw stopped;
    save(`o-${operation}-0`, { operationId: operation, attempt: 0, requestHash, leaseUntil, binding: scope, superseded: 0 });
    if (cut === 'attempt') throw stopped;
    return { state: 'new', operationId: operation, attempt: 0, leaseUntil };
  }, claim);
  if (cut === 'owner') {
    await assert.rejects(first, /pause result/);
    db.exec('DROP TRIGGER pause_result');
  } else if (['charge', 'nonce', 'attempt'].includes(cut)) await assert.rejects(first, error => error === stopped);
  else await first;
  store.close();
  return lock;
}

function child(directory, action, cut = 'result') {
  const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), action, directory, cut], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(result.status, 0, result.stderr);
}

function stateDirectory(t) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'payment-attempt-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const name of ['transport', 'wire-journal']) mkdirSync(join(directory, name), { mode: 0o700 });
  return directory;
}

async function order(t, cut, capacityUnits) {
  const directory = stateDirectory(t);
  if (cut === 'short lease') child(directory, 'buyer', JSON.stringify({ duration: 10_000 }));
  else child(directory, 'retain', cut);
  const lock = await acquireSellerStateLock(directory);
  t.after(() => lock.release());
  let elapsed = 5000;
  const now = () => start + elapsed;
  const store = transport(directory, now, payload, capacityUnits);
  t.after(() => store.close());
  const journal = openWireRequestJournal(join(directory, 'wire-journal'), { clock: now, leaseMs });
  const view = () => inspectWireOperation(journal, payload);
  const gate = createLiveAttemptGate({ accounting: store.reservationAccounting, now });
  const reservations = createReservationCoordinator({ accounting: store.reservationAccounting, capacity: store.boundCapacity, inspectOperation: view });
  reservations.addPreAccountingGate(gate);
  const calls = [], errors = [];
  const agent = {
    retainsPaymentClaim: (job, claim) => job === jobId && canonicalize(claim) === wireBody,
    durableSessionOf: () => ({ nativeEvidenceWork: { intake: { settlementIdentity: { includedAt: start } } } }),
    holdsRecordedPayment: () => true,
    openDeliveryProblem: async () => null,
    firstDiagnostic: (_, error) => { errors.push(error); return false; },
  };
  const wire = { journal, store, signer: { claim: seller }, now, stopped: () => false, ready: () => true };
  const envelope = JSON.stringify({ payload, delegation: { payload: { expiresAt: payload.expiresAt } } });
  const row = { wireBody, envelope, includedBefore: payload.expiresAt };
  const commands = { sessionEnded: () => false, jobs: () => [jobId], ofJob: () => [row] };
  const { db } = sellerStoreInternals(store);
  const holds = () => ({
    job: db.prepare('SELECT * FROM kit_job_holds WHERE jobId = ?').get(jobId),
    transaction: db.prepare('SELECT * FROM kit_payment_transactions WHERE tx = ?').get(body.txHash),
    reservation: db.prepare('SELECT * FROM kit_reservations WHERE key = ?').get(requestNonceKey(payload)),
  });
  const held = holds();
  assert.ok(held.job && held.transaction && held.reservation);
  if (['charge', 'nonce', 'attempt', 'owner'].includes(cut)) {
    assert.deepEqual([held.reservation.state, held.reservation.rev], ['reserving', 1]);
  }
  return { calls, view, directory, lock, agent, db, row, wire, commands, reservations, advance(ms) { elapsed = ms; } };
}

function paymentState(w) {
  const rows = table => w.db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all();
  return { view: w.view(), entries: fs.readdirSync(w.wire.journal.directory).sort(), capacity: w.wire.store.boundCapacity.capacityReport(),
    reservations: rows('kit_reservations'), attempts: rows('kit_payment_attempts'), transactions: rows('kit_payment_transactions'),
    holds: rows('kit_job_holds') };
}

if (process.argv[2] === 'retain') await retain(process.argv[3], process.argv[4]);
else if (process.argv[2] === 'buyer') await retain(process.argv[3], 'result', JSON.parse(process.argv[4]));
else if (process.argv[2] === 'observe') {
  const directory = process.argv[3], now = () => start + 5000;
  const lock = await acquireSellerStateLock(directory);
  const store = transport(directory, now);
  try {
    const journal = openWireRequestJournal(join(directory, 'wire-journal'), { clock: now, leaseMs });
    const before = inspectWireOperation(journal, payload);
    assert.equal(before.state, 'pending');
    const wire = { journal, store, now, ready: () => true };
    assert.equal(endExitedPaymentAttempt(wire, { retainsPaymentClaim: () => true }, payload, body, before), false);
    assert.deepEqual(inspectWireOperation(journal, payload), before);
  } finally { store.close(); lock.release(); }
} else {
  paymentChargeCases({ order, paymentState, payload, body, charge });
  for (const proof of [false, true]) test(`unpaid order accounting with ${proof ? 'a payment transaction' : 'an unconfirmed proof'}`, t => {
    const db = new Database(':memory:');
    t.after(() => db.close());
    db.exec(`CREATE TABLE kit_reservations (key, operationId, route, requestHash, state, jobId);
      INSERT INTO kit_reservations VALUES ('key','id','route','hash','pending','job');
      CREATE TABLE kit_payment_transactions (jobId);
      CREATE TABLE allocations (jobId);
      INSERT INTO allocations VALUES ('job');
      BEGIN IMMEDIATE`);
    const allocated = () => db.prepare('SELECT count(*) AS n FROM allocations').get().n;
    if (proof) db.exec("INSERT INTO kit_payment_transactions VALUES ('job')");
    const finish = closeUnpaidOrderWithin({ db, inspect: () => ({ state: 'pending' }) }, {
      jobId: 'job', seller: 'seller', proof: 'ab'.repeat(32),
      proven: () => { assert.equal(allocated(), 0); return proof; },
    }, () => db.exec('DELETE FROM allocations'));
    assert.equal(finish([]), false);
    db.exec('COMMIT');
    assert.equal(allocated(), 1);
  });


  test('a verified handover uses the retained payment slot when general capacity is full', async t => {
    const w = await order(t, 'result', 1 + 4 * SLOT_UNITS);
    const { store, journal } = w.wire, capacity = store.boundCapacity;
    const allocation = sellerStoreInternals(store).transaction(() => capacity.allocateWithin(payload));
    const before = capacity.capacityReport(), inspection = w.view();
    assert.deepEqual([before.used, before.free, allocation.state, allocation.slots[path].spent], [1, 0, 'live', 0]);
    const { request, reserve } = resumeAcceptedRequest(journal, payload, inspection.leaseUntil);
    const binding = wireOperationBinding(request), retainedWork = capacity.retainedAllocated({ ...request, route: path, stageAuthorized: true });
    assert.equal(retainedWork, true);
    assert.throws(() => capacity.classify({ ...request, route: path, binding, inspection, retainedWork }), { code: 'peer_store_capacity' });
    const checked = { body, reserve, recoverPending: () => endExitedPaymentAttempt(w.wire, w.agent, request, body) };
    const effect = await w.reservations.reserveCoordinated({ payload: request, checked, route: path, operationId: wireOperationId(request),
      keepProfile: request.profile, paymentTx: body.txHash, retainedWork });
    assert.deepEqual([effect.state, effect.attempt], ['recover', 1]);
    const after = capacity.capacityReport();
    assert.deepEqual([after.used, after.free, after.allocations[0].slots[path], after.exhausted], [2, 0, { state: 'open', spent: 1 }, []]);
    assert.equal(after.allotted, before.allotted - 1);
  });

  test('the successor waits while the recorded process still holds its lease', async t => {
    const directory = stateDirectory(t);
    const lock = await retain(directory);
    lock.release();
    child(directory, 'observe');
  });

  test('early recovery needs readiness, the bound journal, an active lease and a saved result', async t => {
    const w = await order(t), before = w.view();
    const end = wire => endExitedPaymentAttempt(wire, w.agent, payload, body, before);
    assert.equal(end({ ...w.wire, ready: () => false }), false);
    assert.equal(end({ ...w.wire, journal: { directory: w.directory } }), false);
    w.advance(leaseMs);
    assert.equal(end({ ...w.wire, now: () => before.leaseUntil }), false);
    w.advance(5000);
    w.db.exec("UPDATE kit_reservations SET state = 'reserving'");
    assert.equal(end(w.wire), false);
    assert.deepEqual(w.view(), before);
  });

  for (const stop of ['operation', 'lock']) {
    test(`the payment result waits for the matching ${stop} at save time`, async t => {
      const w = await order(t);
      const request = { ...payload, nonce: Buffer.alloc(24, 53).toString('base64url') };
      await assert.rejects(charge(w.wire.store, request, () => {
        if (stop === 'lock') w.lock.release();
        return { operationId: stop === 'lock' ? wireOperationId(request) : sha256Hex('other'), state: 'recover', attempt: 1, leaseUntil: start + leaseMs };
      }), /payment attempt requires the seller state lock/);
      const key = requestNonceKey(request);
      const row = w.db.prepare('SELECT state, rev FROM kit_reservations WHERE key = ?').get(key);
      assert.deepEqual([row.state, row.rev], ['reserving', 1]);
      assert.equal(w.db.prepare('SELECT holder FROM kit_payment_attempts WHERE key = ?').get(key), undefined);
    });
  }

  test('an exclusive end keeps the first publication and preserves a publication error through cleanup', async t => {
    const w = await order(t), before = w.view();
    const publish = () => endExitedPaymentAttempt(w.wire, w.agent, payload, body, before);
    const { linkSync, unlinkSync } = fs;
    const failure = new Error('publication'), cleanup = new Error('cleanup');
    try {
      fs.linkSync = () => { throw failure; };
      fs.unlinkSync = () => { throw cleanup; };
      syncBuiltinESMExports();
      assert.throws(publish, error => error === failure && error.cleanupError === cleanup);
      assert.deepEqual(w.view(), before);
      fs.unlinkSync = unlinkSync;
      fs.linkSync = (file, end) => { linkSync(file, end); linkSync(file, end); };
      syncBuiltinESMExports();
      assert.equal(publish(), false);
      assert.equal(w.view().state, 'ended');
    } finally { Object.assign(fs, { linkSync, unlinkSync }); syncBuiltinESMExports(); }
  });

  test('payment recovery verifies the journal directory after syncing the end', async t => {
    const w = await order(t), before = w.view();
    const { fsyncSync } = fs, directory = w.wire.journal.directory;
    try {
      fs.fsyncSync = fd => {
        fsyncSync(fd);
        if (fs.fstatSync(fd).isDirectory()) {
          renameSync(directory, directory + '.saved');
          mkdirSync(directory, { mode: 0o700 });
        }
      };
      syncBuiltinESMExports();
      assert.throws(() => endExitedPaymentAttempt(w.wire, w.agent, payload, body, before), { code: 'seller_replay_guard_invalid' });
    } finally { fs.fsyncSync = fsyncSync; syncBuiltinESMExports(); }
  });

  test('a reservation waits for the seller lock before charging the payment', async t => {
    const w = await order(t), before = w.view();
    const request = { ...payload, nonce: Buffer.alloc(24, 42).toString('base64url') };
    let calls = 0;
    w.lock.release();
    await assert.rejects(charge(w.wire.store, request, () => {
      calls++;
      return { operationId: wireOperationId(request), state: 'recover', attempt: 1, leaseUntil: start + leaseMs };
    }), /payment attempt requires the seller state lock/);
    assert.equal(calls, 0);
    assert.equal(w.wire.store.reservationAccounting.reservedRequest(request), false);
    assert.deepEqual(w.view(), before);
  });

}
