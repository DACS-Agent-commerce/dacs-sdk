import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { sha256Hex } from '@kynesyslabs/dacs';
import { PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';
import { DACS_SELLER_HTTP_PATHS as PATHS, completeWireEffect, inspectWireOperation, openWireRequestJournal, wireOperationBinding, wireOperationId } from '@kynesyslabs/dacs/wire';
import { createAbandonedPurchaseState } from '../src/dacs/abandoned-purchase.mjs';
import { createReservationCoordinator } from '../src/dacs/seller-reservation-accounting.mjs';
import { sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import { bindPurchaseCapacity, createSellerTransportStore } from './helpers/bound-transport-store.mjs';
import { createSellerDurableState } from '../src/dacs/seller-durable-state.mjs';
import { buyer, seller, fixtureRecord } from './helpers/protocol-fixture.mjs';
import { finish } from '../../dacs-client/test/helpers/purchase-start-delivery.mjs';
import { accountingFixture, BUYER, JOB, JOB2, nonceKey, PIN, T0 } from './helpers/reservation-accounting-fixture.mjs';
import { PUBLIC_PROFILE } from './helpers/wire-authority-fixture.mjs';

const directory = t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-final-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};
function child(file, args, killed) {
  const run = spawnSync(process.execPath, [...process.execArgv.filter(x => !x.startsWith('--test')), file, ...args],
    { encoding: 'utf8', timeout: 120_000, killSignal: 'SIGKILL' });
  assert.ifError(run.error);
  assert.equal(killed ? run.signal : run.status, killed ? 'SIGKILL' : 0, run.stderr);
  return run.stdout;
}

function readPlace(path) {
  const db = new Database(path, { readonly: true });
  try {
    return [db.prepare('SELECT state FROM kit_allocations').get().state,
      db.prepare('SELECT state FROM kit_terminal_closures').get()?.state ?? null,
      db.prepare('SELECT job_retired FROM kit_slot_retirements').get()?.job_retired ?? 0];
  } finally { db.close(); }
}

// A long-idle purchase. Each process opens the same store and reads the evidence anew.
async function checkOrder(path, kind, step) {
  const paid = ['delivered', 'paid'].includes(kind), now = () => T0 + 365 * 86400000;
  const state = ({ path }) => path === PATHS.commitmentSignature && kind === 'open' ? 'pending'
    : path === PATHS[kind] || (path === PATHS.payments && paid) ? 'completed' : 'none';
  // The unstarted order has an admission but no seller session, commitment or payment.
  const unpaid = { retainsOrder: () => false, retainsCommitmentWork: () => false, holdsPayment: () => false };
  const abandoned = createAbandonedPurchaseState({ now, admissionRecord: () => ({ state: 'settled', admittedAt: T0 }),
    ...unpaid, agreementDeadline: () => T0, operationState: state });
  const store = createSellerTransportStore({ path, now, ...(kind === 'unpaid' ? unpaid : {}),
    contextSessionState: target => kind === 'unpaid' ? abandoned(target) : kind === 'open' ? 'commit-failed'
      : kind === 'unconfirmed finalisation' ? null : PATHS[kind] || kind === 'unexplained effect' ? 'aborted-by-self' : 'finalised',
    readPaymentState: () => {
      if (kind === 'unreadable') throw new Error('test read unavailable');
      return { started: paid, paid };
    },
    wireOperationView: target => ({ state: state(target), known: paid || Boolean(PATHS[kind]) || kind === 'unexplained effect', delivered: kind === 'delivered' }) });
  const { db, transaction, keepPurchaseProfileWithin, retireSlotsWithin, sessionState } = sellerStoreInternals(store);
  if (step === 'close') {
    const root = dirname(dirname(path));
    const durable = await createSellerDurableState({ dir: join(root, 'seller'), listingPin: PIN,
      integritySigner: { claim: seller.claim, sign: seller.signBytes } });
    transaction(() => {
      store.boundCapacity.allocateWithin({ jobId: JOB, seller: seller.claim, buyer: buyer.claim, listingPin: PIN });
      keepPurchaseProfileWithin(JOB, PUBLIC_PROFILE, T0);
      db.prepare('INSERT INTO kit_job_holds VALUES (?, ?, ?, ?, 1)').run(JOB, buyer.claim, seller.claim, JSON.stringify(PIN));
      db.prepare('INSERT INTO kit_job_owners (job, buyer, seller, pin) VALUES (?, ?, ?, ?)').run(JOB, buyer.claim, seller.claim, JSON.stringify(PIN));
      if (kind === 'unexplained effect') db.prepare('INSERT INTO peer_effect_jobs VALUES (?, ?)').run('TEST-effect', JOB);
    });
    // On restart the seller checks its signed context even for an unstarted order.
    // A delivered order also needs a consumed permit, settlement and journal answer.
    try {
      if (kind === 'delivered') await durable.withJob(JOB, () => {
        const bytes = Buffer.from('TEST-proposal-' + JOB), key = 'signature:' + sha256Hex(bytes);
        durable.signOnce(key, bytes, seller.signBytes);
        finish(root, durable, JOB, key, 'delivered', 'handoff');
        const session = durable.loadSession(JOB), work = session.nativeEvidenceWork;
        const { receipt } = fixtureRecord(work.address, work.intake.evidenceInput);
        assert.equal(receipt.contentHash, work.intake.evidenceHash);
        Object.assign(work, { nativeReceipt: receipt, deliveryFirst: false, deliveryEvidenceRecord: 1, deliveryEvidenceRequired: true });
        durable.saveSession(session);
      });
    } finally { durable.close(); }
    if (kind === 'unconfirmed finalisation') sessionState({ jobId: JOB }, 'cleanup', 'finalised');
    else store.boundCapacity.releaseTerminalAllocations();
  } else {
    transaction(() => retireSlotsWithin(now()));
    if (step === 'read') {
      assert.equal(store.jobSlotReleased(JOB), ['delivered', 'unpaid'].includes(kind));
      store.close();
      return;
    }
  }
  process.kill(process.pid, 'SIGKILL');
}

async function savedTwoSidedOrder(f) {
  const profile = { ...f.payload().profile, revision: PHASE1_PROFILE_REVISION, modules: PHASE1_MODULE_VERSIONS, recordWrites: 'before-agreement/v1' };
  await f.reserve(f.args(f.payload({ profile }), { keepProfile: profile }));
  return profile;
}

function direct(f, profile, jobId = JOB) {
  const paymentTx = sha256Hex(jobId);
  const request = f.args(f.payload({ jobId, profile, path: PATHS.payments }), { keepProfile: profile, paymentTx });
  request.checked.body.txHash = paymentTx;
  request.checked.wireBody = JSON.stringify(request.checked.body);
  request.payload.bodyHash = sha256Hex(request.checked.wireBody);
  return request;
}

function repeat(store, payload, wireBody) {
  const body = JSON.parse(wireBody);
  return store.reservationAccounting.reserveAccounted({ payload, route: payload.path, operationId: wireOperationId(payload),
    paymentTx: body.txHash, keepProfile: payload.profile, checked: { body, wireBody, reserve: () => assert.fail('second reservation') } });
}

if (process.argv[2] === 'order') await checkOrder(...process.argv.slice(3));
else {
  // Phase 0 records a terminal observation even when releasing the place is still unsafe.
  for (const [kind, allocation, closure] of [
    ['paid', 'live', 'finalised'],
    ['open', 'live', 'commit-failed'],
    ['unreadable', 'live', 'finalised'],
    ['delivered', 'released', 'finalised'],
    ['unpaid', 'released', 'aborted-by-self'],
    ['payments', 'live', 'aborted-by-self'],
    ['commitments', 'live', 'aborted-by-self'],
    ['commitmentSignature', 'live', 'aborted-by-self'],
    ['unconfirmed finalisation', 'live', 'finalised'],
    ['unexplained effect', 'live', 'aborted-by-self'],
  ]) {
    test(`the ${kind} order ${allocation === 'released' ? 'closes and retires' : 'keeps its place'} across restarts`, t => {
      const transport = join(directory(t), 'transport');
      mkdirSync(transport, { mode: 0o700 });
      const path = join(transport, 'transport.sqlite'), file = fileURLToPath(import.meta.url);
      for (const step of ['close', 'retire', 'read']) {
        child(file, ['order', path, kind, step], step !== 'read');
        const retired = allocation === 'released' && step !== 'close';
        assert.deepEqual(readPlace(path), [allocation, closure, Number(retired)], step);
      }
    });
  }

  test('a charged payment needs a proven closure to repeat its exact answer even at capacity', async t => {
    let delivered = true;
    const inspect = target => inspectWireOperation(f.journal, target);
    const f = await accountingFixture(t, { leaveCapacityToTest: true, maxRecords: 1,
      readPaymentState: () => ({ started: true, paid: true }), wireOperationView: target => ({ ...inspect(target), delivered }) });
    const store = bindPurchaseCapacity(f.store(), f.now, 1);
    const { checked, ...input } = await f.payment();
    const wireBody = JSON.stringify({ payerPayingKey: BUYER.claim, txHash: input.paymentTx });
    const request = { ...input, checked: { body: checked.body, wireBody, reserve: () => checked.reserve() } };
    const outcome = { status: 200, text: '{"status":"delivered"}' };
    completeWireEffect(f.journal, await f.reserve(request), outcome);
    const replay = { code: 'peer_request_replayed', status: 409 };
    const coordinator = createReservationCoordinator({ accounting: store.reservationAccounting, capacity: store.boundCapacity, inspectOperation: inspect });
    await assert.rejects(coordinator.reserveCoordinated({ ...request, retainedWork: true, answersCompletedAtCapacity: true }), replay);
    sellerStoreInternals(store).sessionState({ jobId: JOB }, 'cleanup', 'finalised');
    assert.deepEqual((await repeat(store, input.payload, wireBody)).outcome, outcome);
    await assert.rejects(repeat(store, input.payload, wireBody + ' '), replay);
    const changed = JSON.stringify({ ...checked.body, txHash: sha256Hex('other payment') });
    await assert.rejects(repeat(store, { ...input.payload, bodyHash: sha256Hex(changed) }, changed), replay);
    delivered = false;
    await assert.rejects(repeat(store, input.payload, wireBody), replay);
    assert.equal(f.rows().length, 1);
  });

  test('a completed payment reservation removes superseded direct requests', async t => {
    const f = await accountingFixture(t);
    const profile = await savedTwoSidedOrder(f);
    const count = () => f.db.prepare('SELECT COUNT(*) AS n FROM kit_payment_requests').get().n;
    await f.reserve(direct(f, f.payload().profile, JOB2));
    assert.equal(count(), 0);
    await f.reserve(direct(f, profile));
    assert.equal(count(), 1);
    const next = direct(f, profile);
    next.checked.reserve = async () => ({ state: 'completed' });
    await f.reserve(next);
    assert.equal(count(), 0);
  });

  test('the saved two-sided request survives delivery and the seller’s answer until retirement', async t => {
    let payment = { state: 'none' };
    const f = await accountingFixture(t, {
      readPaymentState: () => ({ started: true, paid: true }),
      wireOperationView: ({ jobId, path }) => jobId === JOB && path === PATHS.payments ? payment
        : { state: jobId === JOB && path === PATHS.proposals ? 'completed' : 'none' },
    });
    const request = direct(f, await savedTwoSidedOrder(f));
    await f.reserve(request);
    const original = { key: nonceKey(request.payload), payload: JSON.stringify(request.payload), wireBody: request.checked.wireBody };
    const saved = () => f.db.prepare('SELECT * FROM kit_payment_requests').all();
    payment = { state: 'pending', binding: wireOperationBinding(request.payload), delivered: true };
    f.reopen();
    assert.deepEqual(saved(), [original]);
    const outcome = { status: 200, text: '{"status":"delivered"}' };
    payment = { ...payment, state: 'completed', outcome };
    sellerStoreInternals(f.store()).sessionState({ jobId: JOB }, 'cleanup', 'finalised');
    f.reopen();
    assert.deepEqual(saved(), [original]);
    const replay = () => repeat(f.store(), JSON.parse(original.payload), original.wireBody);
    assert.deepEqual((await replay()).outcome, outcome);
    f.setTime(T0 + 365 * 86400000);
    const { transaction, retireSlotsWithin } = sellerStoreInternals(f.store());
    transaction(() => retireSlotsWithin(f.now()));
    f.reopen();
    assert.equal(f.store().jobSlotReleased(JOB), true);
    assert.deepEqual(saved(), []);
    assert.deepEqual((await replay()).outcome, outcome);
  });

  test('the seller saves a self-signed payment answer once and replays its bytes across retirement and restart', async t => {
    const root = directory(t), tape = join(root, 'events'), file = join(root, 'spec.json');
    const directories = { data: join(root, 'data'), wallet: join(root, 'wallet') };
    for (const path of Object.values(directories)) mkdirSync(path, { mode: 0o700 });
    const path = join(directories.data, 'transport', 'transport.sqlite');
    const spec = { tape, directories, job: null, retained: null, looks: 6 };
    const run = options => {
      writeFileSync(file, JSON.stringify({ ...spec, ...options }));
      return child(fileURLToPath(new URL('./helpers/own-run-host-child.mjs', import.meta.url)), [file], Boolean(options.kill));
    };
    let stored, original;
    for (const kill of ['delivered 1', 'own answer 1', 'retirement 1']) {
      run({ kill, captureRequest: kill === 'delivered 1', retire: kill === 'retirement 1' });
      const events = readFileSync(tape, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      const last = events.at(-1);
      assert.equal(last.killed, kill);
      spec.retained = last.retained;
      spec.job = events.find(event => event.job).job;
      if (kill === 'own answer 1') {
        stored = events.at(-2).stored;
        assert.equal(JSON.parse(stored).delivery.status, 'delivered');
      }
      if (kill === 'retirement 1') {
        assert.equal(events.at(-2).stored, stored);
        assert.deepEqual(readPlace(path), ['released', 'finalised', 1]);
      }
      const db = new Database(path, { readonly: true });
      try {
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM kit_payment_requests').get().n, 0);
        if (kill === 'delivered 1') {
          original = events.find(event => event.original).original;
          assert.equal(original.payload.jobId, spec.job.jobId);
          assert.equal(original.payload.bodyHash, sha256Hex(original.wireBody));
        }
      }
      finally { db.close(); }
    }
    const { answer, counts, own } = JSON.parse(run({ replay: true }).trim().split('\n').at(-1));
    assert.equal(answer.stored, stored);
    for (const reply of [answer.first, answer.repeat]) {
      assert.equal(reply.status, 200, reply.body.error);
      assert.equal(reply.text, stored);
    }
    for (const other of [answer.changed, answer.foreign]) {
      assert.notEqual(other.status, 200);
      assert.notEqual(other.text, stored);
    }
    assert.deepEqual(counts, { deliverable: 1, evidence: 1, deliveryEvidence: 1, signedDeliverables: 1 });
    assert.deepEqual(Object.values(own), [0, 0, 0, 0]);
    // At the accounting boundary repeat the original admitted payload, including its nonce.
    const journal = openWireRequestJournal(join(directories.data, 'wire-journal'));
    const store = createSellerTransportStore({ path, readPaymentState: () => ({ started: true, paid: true }),
      wireOperationView: target => ({ ...inspectWireOperation(journal, target), delivered: true }) });
    try {
      const answer = await repeat(store, original.payload, original.wireBody);
      assert.deepEqual(answer.outcome, { status: 200, text: stored });
      const { db, transaction, retireSlotsWithin } = sellerStoreInternals(store);
      db.prepare('INSERT INTO kit_payment_requests VALUES (?, ?, ?)').run(nonceKey(original.payload), JSON.stringify(original.payload), original.wireBody);
      transaction(() => retireSlotsWithin(Date.now()));
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM kit_payment_requests').get().n, 0);
    } finally { store.close(); }
  });
}
