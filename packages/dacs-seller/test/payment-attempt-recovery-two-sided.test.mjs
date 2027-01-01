import Database from 'better-sqlite3';
import { closeUnpaidOrderWithin } from '../src/dacs/unpaid-order-line.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import fs, { copyFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, completeWireEffect, inspectWireOperation, openWireRequestJournal, resumeAcceptedRequest, wireOperationBinding, wireOperationId, wireRequestHash } from '@kynesyslabs/dacs/wire';
import { leaseFile } from '../src/dacs/process-lease.mjs';
import { PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';
import { loadRecoveryStart, RECOVERY_PROFILE } from './helpers/seller-recovery-profile.mjs';

const { checkSellerStart } = await loadRecoveryStart();
const { acquireSellerStateLock } = await import('../src/devnet-demo/seller-state-lock.mjs');
const { sellerStoreInternals } = await import('../src/dacs/seller-transport-auth.mjs');
const { endExitedPaymentAttempt } = await import('../src/dacs/payment-attempts.mjs');
const { wireAuthenticator } = await import('../src/dacs/seller-wire-requests.mjs');
const { createOpenPaymentPass } = await import('../src/dacs/seller-open-payments.mjs');
const { SLOT_UNITS } = await import('../src/dacs/seller-purchase-capacity.mjs');
const { createLiveAttemptGate, createReservationCoordinator, requestNonceKey } = await import('../src/dacs/seller-reservation-accounting.mjs');
const { createSellerTransportStore } = await import('./helpers/bound-transport-store.mjs');
const { paymentChargeCases, stopAfterCharge } = await import('./helpers/payment-charge-cases.mjs');

const start = 1_793_102_400_000, leaseMs = 300_000;
const path = DACS_SELLER_HTTP_PATHS.payments, jobId = '01M5YKPJG0248H248H248H248H';
const buyer = 'did:demos:agent:' + '1'.repeat(64), seller = 'did:demos:agent:' + '2'.repeat(64);
const listingPin = { listingId: 'test-order', version: 1, contentHash: sha256Hex('listing') };
const body = { payerPayingKey: buyer, txHash: sha256Hex('payment') }, wireBody = canonicalize(body);
const payload = { version: '1', kind: 'request', method: 'POST', path, buyer, seller, listingPin, jobId, agreementHash: sha256Hex('agreement'),
  bodyHash: sha256Hex(wireBody), nonce: 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYX', expiresAt: start + 30_000, profile: RECOVERY_PROFILE };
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
  if (cut === 'prepared') child(directory, 'prepare');
  if (cut === 'committed') child(directory, 'commit');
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
  const makePass = () => createOpenPaymentPass({ agent, wire, commands, trackWork: startWork => startWork(), finishAccepted: async ({ request, reserve, recoverPending }) => {
    const checked = { body, recoverPending, reserve: () => {
      const inspection = view();
      assert.equal(gate({ payload: request, inspection }), null);
      if (recoverPending) assert.equal(inspection.state, 'ended');
      return reserve();
    } };
    const effect = await reservations.reserveCoordinated({ payload: request, checked, route: path, operationId: wireOperationId(request),
      keepProfile: request.profile, paymentTx: body.txHash, retainedWork: false });
    calls.push([elapsed, effect.state, effect.attempt, effect.leaseUntil - now()]);
    agent.deliver?.(effect);
  } });
  let pass = makePass();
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
  return { calls, view, directory, lock, agent, db, row, wire, commands, reservations, advance(ms) { elapsed = ms; }, restart() { pass = makePass(); }, sweep: async ms => {
    elapsed = ms;
    await pass();
    assert.deepEqual(errors, []);
    assert.deepEqual(holds(), held);
  } };
}

// Hold the operation mutex at the accounting call for the saved nonce. Its replay spends no unit.
async function holdOperation(t, reservations, accounting, request, claim) {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const reserve = accounting.reserveAccounted;
  t.mock.method(accounting, 'reserveAccounted', async input => {
    entered.resolve();
    await release.promise;
    return reserve(input);
  }, { times: 1 });
  const held = reservations.reserveCoordinated({ payload: request, route: path, operationId: wireOperationId(request),
    checked: { body: claim, reserve: () => assert.fail('the retained nonce stays reserved') },
    keepProfile: request.profile, paymentTx: claim.txHash, retainedWork: false });
  await Promise.race([entered.promise, held]);
  return async () => {
    release.resolve();
    await assert.rejects(held, { code: 'peer_request_replayed' });
  };
}

// Stop after preparing the next request or immediately after its charge commits.
async function prepare(directory, commit = false) {
  const now = () => start + 1000;
  await acquireSellerStateLock(directory);
  const store = transport(directory, now);
  const journal = openWireRequestJournal(join(directory, 'wire-journal'), { clock: now, leaseMs });
  const envelope = JSON.stringify({ payload, delegation: { payload: { expiresAt: payload.expiresAt } } });
  let prepared = false;
  const pass = createOpenPaymentPass({
    wire: { journal, store, signer: { claim: seller }, now, ready: () => true, stopped: () => false },
    commands: { jobs: () => [jobId], ofJob: () => [{ envelope, wireBody, includedBefore: payload.expiresAt }] },
    agent: { durableSessionOf: () => ({ nativeEvidenceWork: { intake: { settlementIdentity: { includedAt: start } } } }),
      retainsPaymentClaim: () => true, openDeliveryProblem: async () => null },
    trackWork: work => work(), finishAccepted: commit
      ? accepted => stopAfterCharge({ store, journal, body, child, directory }, accepted)
      : ({ recoverPending }) => { prepared = typeof recoverPending === 'function'; },
  });
  await pass();
  assert.equal(prepared, true);
  store.close();
}

function paymentState(w) {
  const rows = table => w.db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all();
  return { view: w.view(), entries: fs.readdirSync(w.wire.journal.directory).sort(), capacity: w.wire.store.boundCapacity.capacityReport(),
    reservations: rows('kit_reservations'), attempts: rows('kit_payment_attempts'), transactions: rows('kit_payment_transactions'),
    holds: rows('kit_job_holds') };
}

async function deliverOnce(w, ms) {
  const before = w.view(), expected = resumeAcceptedRequest(w.wire.journal, payload, before.leaseUntil).request;
  const accounting = w.wire.store.reservationAccounting, deliveries = [];
  assert.equal(accounting.reservedRequest(expected), false);
  w.agent.deliver = effect => {
    deliveries.push(effect.attempt);
    completeWireEffect(w.wire.journal, effect, { status: 200, text: '{"delivery":"delivered"}' });
  };
  w.restart();
  await w.sweep(ms);
  assert.equal(accounting.reservedRequest(expected), true);
  w.restart();
  await w.sweep(ms + 1);
  assert.deepEqual(deliveries, [before.attempt + 1]);
  assert.equal(w.view().state, 'completed');
}

if (process.argv[2] === 'retain') await retain(process.argv[3], process.argv[4]);
else if (process.argv[2] === 'prepare') await prepare(process.argv[3]);
else if (process.argv[2] === 'commit') await prepare(process.argv[3], true);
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
} else if (process.argv[2] === 'contend') {
  await assert.rejects(acquireSellerStateLock(process.argv[3]), { code: 'seller_state_locked', reason: 'held' });
} else {
  paymentChargeCases({ order, child, paymentState, payload, body, charge });
  test('startup reads the exact payment attempt table and refuses malformed or unowned attempts', async t => {
    const directory = stateDirectory(t);
    const request = { ...payload, profile: { ...payload.profile, revision: PHASE1_PROFILE_REVISION } };
    const lock = await retain(directory, 'result', { request });
    t.after(() => lock.release());
    const file = join(directory, 'transport', 'transport.sqlite');
    const check = () => checkSellerStart(directory, [request.profile.revision], { now: () => start + leaseMs + 1 });
    const read = work => {
      const db = new Database(file, { fileMustExist: true });
      try { return work(db); } finally { db.close(); }
    };
    const original = read(db => db.prepare('SELECT * FROM kit_payment_attempts').get());
    assert.equal(original.binding, wireOperationBinding(request));
    assert.throws(() => checkSellerStart(directory, []), { code: 'previous_purchase_open' });
    check();
    const refused = () => assert.throws(check, { code: 'previous_purchase_open' });
    for (const [field, value] of [
      ['binding', 'short'], ['binding', sha256Hex('another payment')], ['attempt', -1], ['attempt', 1.5],
      ['leaseUntil', 'unreadable'], ['leaseUntil', Number.MAX_SAFE_INTEGER + 1],
      ['holder', '{'], ['holder', canonicalize({ text: '{}', lease: null })],
      ['holder', canonicalize({ ...JSON.parse(original.holder), unexpected: true })],
      ['holder', canonicalize({ ...JSON.parse(original.holder), lease: 'unknown' })],
    ]) {
      const update = patch => read(db => db.prepare(`UPDATE kit_payment_attempts SET ${field} = ?`).run(patch));
      update(value);
      refused();
      update(original[field]);
    }
    const change = sql => read(db => db.exec(sql));
    change("UPDATE kit_reservations SET route = 'other'");
    refused();
    read(db => db.prepare('UPDATE kit_reservations SET route = ?').run(path));
    check();
    change(`PRAGMA foreign_keys = OFF;
      INSERT INTO kit_payment_attempts SELECT '${sha256Hex('orphan')}', binding, attempt, leaseUntil, holder FROM kit_payment_attempts`);
    refused();
    change('DROP TABLE kit_payment_attempts');
    check(); // Legacy store before the attempt table was introduced.
    change('CREATE TABLE kit_payment_attempts (key TEXT PRIMARY KEY, binding TEXT, attempt INTEGER, leaseUntil INTEGER, holder TEXT)');
    refused();
  });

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

  test('a buyer retry waits for admission and the saved claim before recovery', async t => {
    const { continuingWorld } = await import('./helpers/wire-routes-world.mjs');
    const w = await continuingWorld(t), claim = w.bodyFor(path);
    const target = { jobId: w.jobId, agreementHash: w.agreementHash };
    const accepted = w.payloadFor(path, JSON.stringify(claim), target);
    child(w.directory, 'buyer', JSON.stringify({ request: accepted, claim, at: w.clock() }));
    const lock = await acquireSellerStateLock(w.directory);
    try {
      w.reopen();
      const { wire } = w.handle, auth = wireAuthenticator(wire, w.agent);
      const accounting = wire.store.reservationAccounting;
      const view = () => inspectWireOperation(wire.journal, accepted);
      const before = view();
      let closed = true;
      wire.reservations.addPreAccountingGate(() => closed ? { code: 'context_session_terminal', status: 409 } : null);
      wire.reservations.addPreAccountingGate(createLiveAttemptGate({ accounting, now: w.clock }));
      const open = async () => {
        const signed = await w.buyerWire.signRequest(path, claim, target);
        let request;
        await auth.open({ ...signed, method: 'POST', path, rawBody: Buffer.from(signed.text), body: claim, onOpened: value => { request = value; } });
        return request;
      };
      const refused = async (request, code) => {
        await assert.rejects(auth.store.reserve(request), { code });
        assert.deepEqual(view(), before);
        assert.equal(accounting.reservedRequest(request), false);
      };
      w.agent.retains = true;
      await refused(await open(), 'context_session_terminal');
      closed = false;
      const expired = await open();
      w.state.time = expired.expiresAt;
      await refused(expired, 'peer_expired');
      w.agent.retains = false;
      await refused(await open(), 'seller_effect_pending');
      w.agent.retains = true;
      const retry = await open();
      const release = await holdOperation(t, wire.reservations, accounting, accepted, claim);
      const recovery = auth.store.reserve(retry);
      try {
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(view(), before, 'publication waits for the operation mutex');
        assert.equal(accounting.reservedRequest(retry), false);
      } finally { await release(); }
      const restored = await recovery;
      assert.equal(restored.disposition, 'uncertain');
      assert.deepEqual([view().state, view().attempt], ['pending', 1]);
    } finally { lock.release(); }
  });

  for (const code of ['peer_store_capacity', 'peer_buyer_nonce_limit', 'peer_clock_invalid']) {
    test(`a buyer retry keeps the saved attempt pending on ${code}`, async t => {
      const { continuingWorld } = await import('./helpers/wire-routes-world.mjs');
      const w = await continuingWorld(t, code === 'peer_buyer_nonce_limit' ? { maxNoncesPerBuyerPerWindow: 2 } : {});
      const claim = w.bodyFor(path), target = { jobId: w.jobId, agreementHash: w.agreementHash };
      const accepted = w.payloadFor(path, JSON.stringify(claim), target);
      child(w.directory, 'buyer', JSON.stringify({ request: accepted, claim, at: w.clock() }));
      const lock = await acquireSellerStateLock(w.directory);
      try {
        w.reopen(code === 'peer_store_capacity' ? { maxRecords: 1 } : {});
        const { wire } = w.handle, auth = wireAuthenticator(wire, w.agent), accounting = wire.store.reservationAccounting;
        wire.reservations.addPreAccountingGate(createLiveAttemptGate({ accounting, now: w.clock }));
        const before = inspectWireOperation(wire.journal, accepted);
        const signed = await w.buyerWire.signRequest(path, claim, target);
        let request;
        await auth.open({ ...signed, method: 'POST', path, rawBody: Buffer.from(signed.text), body: claim, onOpened: value => { request = value; } });
        const at = w.clock();
        w.agent.retainsPaymentClaim = () => {
          if (code === 'peer_clock_invalid') w.state.time = Number.MAX_SAFE_INTEGER;
          return true;
        };
        await assert.rejects(auth.store.reserve(request), { code });
        w.state.time = at;
        assert.equal(accounting.reservedRequest(request), false);
        assert.equal(accounting.reservedRequest(accepted), true);
        w.reopen();
        assert.deepEqual(inspectWireOperation(w.handle.wire.journal, accepted), before);
      } finally { lock.release(); }
    });
  }

  for (const source of ['buyer', 'seller']) {
    test(`the journal recovers the ${source} request when the lease ends during its charge`, async t => {
      const { continuingWorld } = await import('./helpers/wire-routes-world.mjs');
      const w = await continuingWorld(t, { leaseMs: 1000 }), claim = w.bodyFor(path);
      const target = { jobId: w.jobId, agreementHash: w.agreementHash };
      const accepted = w.payloadFor(path, JSON.stringify(claim), target);
      child(w.directory, 'buyer', JSON.stringify({ request: accepted, claim, at: w.clock(), duration: w.leaseMs }));
      const lock = await acquireSellerStateLock(w.directory);
      try {
        w.reopen();
        const { wire } = w.handle, auth = wireAuthenticator(wire, w.agent), accounting = wire.store.reservationAccounting;
        wire.reservations.addPreAccountingGate(createLiveAttemptGate({ accounting, now: w.clock }));
        const before = inspectWireOperation(wire.journal, accepted);
        w.agent.retains = true;
        let request;
        if (source === 'buyer') {
          const signed = await w.buyerWire.signRequest(path, claim, target);
          await auth.open({ ...signed, method: 'POST', path, rawBody: Buffer.from(signed.text), body: claim, onOpened: value => { request = value; } });
        } else {
          const resumed = resumeAcceptedRequest(wire.journal, accepted, before.leaseUntil);
          request = resumed.request;
          auth.reopen({ ...resumed, recoverPending: () => endExitedPaymentAttempt(wire, w.agent, request, claim) }, claim);
        }
        const { db } = sellerStoreInternals(wire.store);
        db.function('reach_lease_end', () => { w.state.time = before.leaseUntil; return 1; });
        db.exec('CREATE TEMP TRIGGER advance_clock AFTER INSERT ON kit_reservations BEGIN SELECT reach_lease_end(); END');
        assert.ok(w.clock() < before.leaseUntil && before.leaseUntil < request.expiresAt);
        const reservation = await auth.store.reserve(request);
        assert.equal(reservation.disposition, 'uncertain');
        const next = inspectWireOperation(wire.journal, accepted);
        assert.deepEqual([next.state, next.attempt, next.requestHash, next.leaseUntil],
          ['pending', 1, wireRequestHash(request), before.leaseUntil + w.leaseMs]);
        const saved = db.prepare('SELECT state, rev FROM kit_reservations WHERE key = ?').get(requestNonceKey(request));
        assert.deepEqual([saved.state, saved.rev], ['recover', 2]);
        assert.equal(accounting.reservedRequest(accepted), true);
      } finally { lock.release(); }
    });
  }

  test('seller payment admission waits for general capacity and keeps the allocated slot open', async t => {
    const { continuingWorld } = await import('./helpers/wire-routes-world.mjs');
    const w = await continuingWorld(t, { allocatedStages: true }), claim = w.bodyFor(path);
    const accepted = w.payloadFor(path, JSON.stringify(claim), { jobId: w.jobId, agreementHash: w.agreementHash });
    child(w.directory, 'buyer', JSON.stringify({ request: accepted, claim, at: w.clock() }));
    const lock = await acquireSellerStateLock(w.directory);
    try {
      w.reopen({ maxRecords: 2 + w.handle.capacity.allotment() });
      const { capacity, wire } = w.handle, auth = wireAuthenticator(wire, w.agent);
      const accounting = wire.store.reservationAccounting;
      wire.reservations.addPreAccountingGate(createLiveAttemptGate({ accounting, now: wire.journal.now }));
      sellerStoreInternals(wire.store).transaction(() => capacity.allocateWithin(accepted));
      const before = capacity.capacityReport(), view = inspectWireOperation(wire.journal, accepted);
      assert.deepEqual([before.used, before.free, before.allocations[0].slots[path]], [2, 0, { state: 'open', spent: 0 }]);
      const resumed = resumeAcceptedRequest(wire.journal, accepted, view.leaseUntil);
      w.agent.retains = true;
      auth.reopen({ ...resumed, recoverPending: () => endExitedPaymentAttempt(wire, w.agent, resumed.request, claim) }, claim);
      await assert.rejects(auth.store.reserve(resumed.request), { code: 'peer_store_capacity' });
      const after = capacity.capacityReport();
      assert.equal(accounting.reservedRequest(resumed.request), false);
      assert.deepEqual(inspectWireOperation(wire.journal, accepted), view);
      assert.deepEqual([after.used, after.free, after.allocations], [before.used, before.free, before.allocations]);
      assert.equal(after.exhausted.length, 1);
    } finally { lock.release(); }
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

  for (const condition of ['readiness', 'payment claim', 'owner row', 'exit proof', 'earlier lease', 'current lease', 'charge readiness']) {
    test(`the seller checks the saved ${condition} before charging a prepared payment`, async t => {
      const w = await order(t);
      let at = 5000;
      if (condition === 'earlier lease') {
        await w.sweep(at);
        w.db.exec('UPDATE kit_payment_attempts SET holder = (SELECT holder FROM kit_payment_attempts WHERE attempt = 0) WHERE attempt = 1');
        w.restart();
        at = leaseMs;
        w.advance(at); // Compare both capacity reports at the earlier lease boundary.
      }
      const before = paymentState(w), count = w.calls.length;
      const waiting = Promise.withResolvers(), resume = Promise.withResolvers();
      const wait = () => { waiting.resolve(); return resume.promise; };
      if (condition === 'payment claim') {
        w.commands.sessionEnded = () => true;
        w.agent.openDeliveryProblem = async () => 'the buyer can still request payment approval';
        w.agent.openPaymentProblem = wait;
      } else w.agent.openDeliveryProblem = wait;
      const diagnostics = [];
      w.agent.firstDiagnostic = (_, reason) => { diagnostics.push(JSON.parse(reason).code); return false; };
      const sweep = w.sweep(at);
      await Promise.race([waiting.promise, sweep.then(() => assert.fail('expected a prepared payment'))]);
      const { holder, binding } = before.attempts[0];
      const lease = leaseFile(w.directory, JSON.parse(JSON.parse(holder).text).process);
      let restore = () => {};
      if (condition === 'readiness' || condition === 'charge readiness') {
        const ready = t.mock.method(w.wire, 'ready', () => condition === 'charge readiness' && !w.db.inTransaction);
        restore = () => ready.mock.restore();
      } else if (condition === 'payment claim') {
        const claim = t.mock.method(w.agent, 'retainsPaymentClaim', () => false);
        restore = () => claim.mock.restore();
      } else if (condition === 'owner row') {
        const update = w.db.prepare('UPDATE kit_payment_attempts SET binding = ? WHERE attempt = 0');
        update.run(sha256Hex('other binding'));
        restore = () => update.run(binding);
      } else if (condition === 'exit proof') {
        renameSync(lease, lease + '.held');
        restore = () => renameSync(lease + '.held', lease);
      } else if (condition === 'earlier lease') {
        const update = w.db.prepare('UPDATE kit_payment_attempts SET leaseUntil = ? WHERE attempt = 0');
        update.run(start + at + 1);
        restore = () => update.run(start + at);
      } else {
        at = leaseMs;
        w.advance(at);
      }
      resume.resolve(null);
      try { await sweep; } finally { restore(); }
      assert.equal(w.calls.length, count);
      assert.deepEqual(paymentState(w), before);
      assert.deepEqual(diagnostics, ['seller_effect_pending']);
      w.agent.openDeliveryProblem = async () => null;
      await deliverOnce(w, at + 1);
    });
  }

  for (const phase of ['preparation', 'publication']) {
    test(`the journal clock decides the payment lease at ${phase}`, async t => {
      const w = await order(t), before = w.view(), now = w.wire.now;
      const count = w.db.prepare('SELECT COUNT(*) AS n FROM kit_reservations');
      w.wire.now = () => phase === 'preparation' || count.get().n === 2 ? before.leaseUntil : now();
      await deliverOnce(w, 5000);
      assert.deepEqual(w.calls, [[5000, 'recover', 1, leaseMs]]);
    });
  }

  test('the seller continues its saved charge when delivery is ready at full capacity', async t => {
    const w = await order(t, 'result', 2);
    const before = w.view(), { store, journal } = w.wire;
    const { request } = resumeAcceptedRequest(journal, payload, before.leaseUntil);
    const key = requestNonceKey(request);
    const saved = () => w.db.prepare('SELECT * FROM kit_reservations WHERE key = ?').get(key);
    const reasons = [];
    w.agent.firstDiagnostic = (_, reason) => { reasons.push(JSON.parse(reason).code); return false; };
    w.wire.ready = () => w.db.inTransaction || !saved();
    await w.sweep(5000);
    const charged = saved();
    assert.deepEqual([charged.state, charged.code, store.boundCapacity.capacityReport().free], ['refused', 'seller_effect_pending', 0]);
    assert.deepEqual(w.view(), before);
    assert.deepEqual(reasons, ['seller_effect_pending']);
    w.wire.ready = () => true;
    const deliveries = [];
    w.agent.deliver = effect => {
      deliveries.push(effect.attempt);
      completeWireEffect(journal, effect, { status: 200, text: '{"delivery":"delivered"}' });
    };
    for (const at of [5001, 5002]) { w.restart(); await w.sweep(at); }
    assert.deepEqual(deliveries, [1]);
    assert.equal(w.view().state, 'completed');
    assert.deepEqual(saved(), { ...charged, state: 'recover', code: null });
    assert.deepEqual(reasons, ['seller_effect_pending']);
    const after = paymentState(w);
    assert.deepEqual([after.reservations.length, after.transactions.length, after.capacity.used], [2, 1, 2]);
  });

  test('a restart after payment preparation leaves the next delivery to the new holder', async t => {
    const w = await order(t, 'prepared'), saved = paymentState(w);
    assert.deepEqual([saved.view.state, saved.view.attempt, saved.reservations.length, saved.attempts.length, saved.capacity.used],
      ['pending', 0, 1, 1, 1]);
    await deliverOnce(w, 5000);
  });

  test('the seller waits for the payment operation mutex before publishing an end', async t => {
    const w = await order(t), before = w.view();
    const release = await holdOperation(t, w.reservations, w.wire.store.reservationAccounting, payload, body);
    const ready = t.mock.method(w.agent, 'openDeliveryProblem');
    const sweep = w.sweep(5000);
    try {
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(ready.mock.callCount(), 1);
      assert.deepEqual(w.view(), before);
      assert.deepEqual(w.calls, []);
    } finally { await release(); }
    await sweep;
    assert.deepEqual(w.calls, [[5000, 'recover', 1, leaseMs]]);
  });

  test('the first payment pass under the successor lock recovers the recorded order', async t => {
    const w = await order(t);
    for (const ms of [5000, 65_000, 125_000, 185_000, 245_000, 305_000]) {
      await w.sweep(ms);
      if (w.calls.length) break;
    }
    assert.deepEqual(w.calls, [[5000, 'recover', 1, leaseMs]]);
  });

  test('a second restart waits for the earlier lease before another early recovery', async t => {
    const w = await order(t);
    await w.sweep(5000);
    const first = w.view();
    w.db.exec('UPDATE kit_payment_attempts SET holder = (SELECT holder FROM kit_payment_attempts WHERE attempt = 0) WHERE attempt = 1');
    w.restart();
    await w.sweep(10_000);
    await w.sweep(leaseMs - 1);
    assert.deepEqual(w.view(), first);
    await w.sweep(leaseMs);
    assert.deepEqual(w.calls, [[5000, 'recover', 1, leaseMs], [leaseMs, 'recover', 2, leaseMs]]);
  });

  test('a recorded payment continues after a pause across successive leases', async t => {
    const w = await order(t);
    let at = 0;
    for (let attempt = 1; attempt <= 20; attempt++) {
      w.restart();
      at += leaseMs;
      await w.sweep(at);
      if (attempt === 8) assert.equal(w.calls.length, 7);
      if (w.calls.length < attempt) {
        w.restart();
        at += leaseMs;
        await w.sweep(at);
      }
      assert.equal(w.calls.length, attempt);
      assert.deepEqual(w.calls.at(-1), [at, 'recover', attempt, leaseMs]);
    }
  });

  test('a second process waits for the live holder and the next sweep respects its full lease', async t => {
    const w = await order(t);
    child(w.directory, 'contend');
    await w.sweep(5000);
    const first = w.view();
    assert.equal(first.leaseUntil, start + 5000 + leaseMs);
    child(w.directory, 'contend');
    await w.sweep(305_000 - 1);
    assert.deepEqual(w.view(), first);
    assert.deepEqual(w.calls, [[5000, 'recover', 1, leaseMs]]);
  });

  test('the successor waits while the recorded process still holds its lease', async t => {
    const directory = stateDirectory(t);
    const lock = await retain(directory);
    lock.release();
    child(directory, 'observe');
  });

  test('a different host or boot, damaged record or missing lease keeps the attempt pending', async t => {
    const w = await order(t), before = w.view();
    const { holder } = w.db.prepare('SELECT holder FROM kit_payment_attempts').get();
    const saved = JSON.parse(holder), record = JSON.parse(saved.text);
    const update = w.db.prepare('UPDATE kit_payment_attempts SET holder = ?');
    const changed = fields => canonicalize({ ...saved, text: JSON.stringify({ ...record, ...fields }) + '\n' });
    const boot = record.namespace.boot === 'bt1' ? 'bt2' : 'bt1';
    for (const value of [changed({ host: record.host + '-other' }), changed({ namespace: { ...record.namespace, boot } }),
      changed({ pid: null }), '{', saved.text]) {
      update.run(value);
      await w.sweep(5000);
      assert.deepEqual(w.view(), before);
    }
    update.run(holder);
    rmSync(leaseFile(w.directory, record.process));
    await w.sweep(5000);
    assert.deepEqual(w.view(), before);
    assert.deepEqual(w.calls, []);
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

  for (const change of ['another process namespace', 'a copied lease file']) {
    test(`a saved holder with ${change} waits for the lease`, async t => {
      const w = await order(t), before = w.view();
      const { holder } = w.db.prepare('SELECT holder FROM kit_payment_attempts').get();
      const saved = JSON.parse(holder), record = JSON.parse(saved.text ?? holder);
      if (change === 'another process namespace') {
        record.namespace.ns = record.namespace.ns === '1' ? '2' : '1';
        const text = JSON.stringify(record) + '\n';
        w.db.prepare('UPDATE kit_payment_attempts SET holder = ?').run(saved.text ? canonicalize({ ...saved, text }) : text);
      } else {
        const file = leaseFile(w.directory, record.process);
        renameSync(file, file + '.original');
        copyFileSync(file + '.original', file);
      }
      await w.sweep(5000);
      assert.deepEqual(w.view(), before);
      assert.deepEqual(w.calls, []);
      await w.sweep(leaseMs);
      assert.deepEqual(w.calls, [[leaseMs, 'recover', 1, leaseMs]]);
    });
  }

  test('an earlier payment row without holder evidence waits for the journal lease', async t => {
    const w = await order(t, 'legacy');
    await w.sweep(leaseMs - 1);
    assert.deepEqual(w.calls, []);
    assert.equal(w.view().state, 'pending');
    await w.sweep(leaseMs);
    assert.deepEqual(w.calls, [[leaseMs, 'recover', 1, leaseMs]]);
  });

  for (const cut of ['charge', 'nonce', 'attempt', 'owner']) {
    test(`the payment holds survive a stop at the ${cut} save`, async t => {
      const w = await order(t, cut);
      assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM kit_payment_attempts').get().n, 0);
      const before = w.view();
      assert.equal(before.state, ['charge', 'nonce'].includes(cut) ? 'none' : 'pending');
      await w.sweep(5000);
      assert.deepEqual(w.calls, []);
      assert.deepEqual(w.view(), before);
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

  test('cleanup preserves a frozen payment publication error and the saved attempt', async t => {
    const w = await order(t), before = w.view();
    const { linkSync, unlinkSync } = fs, failure = Object.freeze(new Error('publication'));
    try {
      fs.linkSync = () => { throw failure; };
      fs.unlinkSync = () => { throw new Error('cleanup'); };
      syncBuiltinESMExports();
      assert.throws(() => endExitedPaymentAttempt(w.wire, w.agent, payload, body, before), error => error === failure);
    } finally { Object.assign(fs, { linkSync, unlinkSync }); syncBuiltinESMExports(); }
    assert.deepEqual(w.view(), before);
    w.restart();
    await w.sweep(5000);
    assert.deepEqual(w.calls, [[5000, 'recover', 1, leaseMs]]);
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

  test('the seller waits for the accepted request and the signed inclusion deadline', async t => {
    const w = await order(t), before = w.view(), original = w.row.envelope;
    const different = JSON.parse(original);
    different.payload.nonce = Buffer.alloc(24, 99).toString('base64url');
    w.row.envelope = JSON.stringify(different);
    await w.sweep(5000);
    assert.deepEqual(w.view(), before);
    w.row.envelope = original;
    w.row.includedBefore++;
    await w.sweep(5001);
    assert.deepEqual(w.view(), before);
    assert.deepEqual(w.calls, []);
  });

  test('the saved attempt stays pending until delivery is ready for recovery', async t => {
    const w = await order(t), before = w.view();
    w.agent.openDeliveryProblem = async () => 'waiting for the report';
    await w.sweep(5000);
    assert.equal(w.view().state, 'pending');
    assert.deepEqual(w.view(), before);
    assert.deepEqual(w.calls, []);
    w.restart();
    w.agent.openDeliveryProblem = async () => null;
    await w.sweep(5001);
    assert.deepEqual(w.calls, [[5001, 'recover', 1, leaseMs]]);
  });

  test('an ended session waits for the recorded payment to be ready', async t => {
    const w = await order(t), before = w.view();
    w.commands.sessionEnded = () => true;
    w.agent.firstDiagnostic = () => false;
    w.agent.openDeliveryProblem = async () => 'the buyer can still request payment approval';
    w.agent.openPaymentProblem = async () => 'waiting for the report';
    await w.sweep(5000);
    assert.deepEqual(w.view(), before);
    assert.deepEqual(w.calls, []);
    w.restart();
    w.agent.openPaymentProblem = async () => null;
    await w.sweep(5001);
    assert.deepEqual(w.calls, [[5001, 'recover', 1, leaseMs]]);
  });

  test('the saved claim, the exact accounting row and the current lock are all required', async t => {
    const w = await order(t), before = w.view();
    const claim = w.agent.retainsPaymentClaim;
    w.agent.retainsPaymentClaim = () => false;
    await w.sweep(5000);
    assert.deepEqual(w.view(), before);
    w.agent.retainsPaymentClaim = () => {
      w.db.prepare('UPDATE kit_payment_attempts SET leaseUntil = leaseUntil + 1').run();
      return true;
    };
    await w.sweep(5001);
    assert.deepEqual(w.view(), before);
    w.db.prepare('UPDATE kit_payment_attempts SET leaseUntil = leaseUntil - 1').run();
    w.agent.retainsPaymentClaim = (...args) => { w.lock.release(); return claim(...args); };
    await w.sweep(5002);
    assert.deepEqual(w.view(), before);
    assert.deepEqual(w.calls, []);
  });
}
