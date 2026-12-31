import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';

// Two-sided orders carry the private module profile. It is chosen before the SDK is loaded, here and in every restarted process.
const privateProfile = new URL('../../../test/wire/privateProfile.mjs', import.meta.url).href;
await import(privateProfile);
const { DACS_SELLER_HTTP_PATHS: PATHS, wireOperationBinding, wireOperationId } = await import('@kynesyslabs/dacs/wire');
const { ABANDONED_PURCHASE_MS, createAbandonedPurchaseState } = await import('../src/dacs/abandoned-purchase.mjs');
const { admissionRecordReader } = await import('../src/dacs/seller-admission-transaction.mjs');
const { sellerStoreInternals, TERMINAL_CONTEXT_STATES } = await import('../src/dacs/seller-transport-auth.mjs');
const { checkSellerStart } = await import('../src/dacs/seller-start.mjs');
const { createSellerTransportStore } = await import('./helpers/bound-transport-store.mjs');
const { createTwoSidedStore, saveBuyerAdmission, sellerRecords, settledStart, startTwoSidedOrder } = await import('./helpers/two-sided-order.mjs');
const { saveSellerOrder } = await import('./helpers/closure-order.mjs');
const { createReservationCoordinator } = await import('../src/dacs/seller-reservation-accounting.mjs');
const { BUYER, JOB, OTHER, PIN, SELLER } = await import('./helpers/reservation-accounting-fixture.mjs');
const { testWallet } = await import('./helpers/protocol-fixture.mjs');
const { FIXTURE_PROFILE } = await import('./helpers/wire-authority-fixture.mjs');
const { digest } = await import('../../dacs-client/test/helpers/purchase-start-files.mjs');
const childArgs = ['--import', privateProfile, '--input-type=module', '-e'];

test('a completed proposal replay confirms delivery in the store transaction and commits the allocation return with it', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'TEST-delivery-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'transport.sqlite'), time = 1790000000000;
  const payload = { version: '1', kind: 'request', method: 'POST', path: PATHS.proposals, jobId: JOB, buyer: BUYER.claim,
    seller: SELLER.claim, listingPin: PIN, agreementHash: 'f'.repeat(64), nonce: 'A'.repeat(32), profile: FIXTURE_PROFILE,
    bodyHash: 'b'.repeat(64), expiresAt: time + 30000 };
  const request = { payload, route: payload.path, operationId: wireOperationId(payload), keepProfile: FIXTURE_PROFILE };
  const view = { state: 'completed', binding: wireOperationBinding(payload), outcome: { status: 200, text: '{}' } };
  // The host adds the verified delivery to its view of the payment step. A two-sided order gives nothing back without it.
  const viewOf = target => target.path === PATHS.payments ? { ...view, delivered: true } : view;
  const store = createTwoSidedStore({ path, now: () => time });
  try {
    saveBuyerAdmission(store, payload, time);
    sellerStoreInternals(store).transaction(() => store.boundCapacity.allocateWithin(payload));
    await store.reservationAccounting.reserveAccounted({ ...request, checked: { reserve: async () => ({ state: 'new' }) } });
  } finally { store.close(); }
  for (const cut of ['INSERT ON kit_terminal_closures', 'UPDATE ON kit_allocations', null]) {
    const source = `
      import { createTwoSidedStore } from "${new URL('./helpers/two-sided-order.mjs', import.meta.url)}";
      import { createReservationCoordinator } from "${new URL('../src/dacs/seller-reservation-accounting.mjs', import.meta.url)}";
      import { sellerStoreInternals } from "${new URL('../src/dacs/seller-transport-auth.mjs', import.meta.url)}";
      const request = ${JSON.stringify(request)}, view = ${JSON.stringify(view)};
      const inspectOperation = target => target.path === ${JSON.stringify(PATHS.payments)} ? { ...view, delivered: true } : view;
      const reads = [];
      const store = createTwoSidedStore({ path: ${JSON.stringify(path)}, now: () => ${time}, wireOperationView: inspectOperation,
        contextSessionState: () => { reads.push(db.inTransaction); return 'finalised'; } });
      const { db } = sellerStoreInternals(store);
      const die = () => process.kill(process.pid, 'SIGKILL');
      db.function('stop_process', die);
      if (${Boolean(cut)}) db.exec("CREATE TEMP TRIGGER stop AFTER ${cut} BEGIN SELECT stop_process(); END");
      const coordinator = createReservationCoordinator({ capacity: store.boundCapacity, accounting: store.reservationAccounting, inspectOperation });
      request.payload.nonce = 'C'.repeat(32);
      const effect = await coordinator.reserveCoordinated({ ...request, retainedWork: true, checked: { reserve: async () => view } });
      process.stdout.write(JSON.stringify([effect.state, reads]), die);`;
    const child = spawnSync(process.execPath, [...childArgs, source]);
    assert.equal(child.signal, 'SIGKILL', child.stderr.toString());
    if (cut) assert.equal(child.stdout.length, 0);
    else assert.deepEqual(JSON.parse(child.stdout), ['completed', [true]]);
    let available = false;
    const reopened = createTwoSidedStore({ path, now: () => time + 7200000, wireOperationView: viewOf,
      contextSessionState: () => { if (available) return 'finalised'; throw new Error('unavailable'); } });
    try {
      const { db, transaction, retireSlotsWithin } = sellerStoreInternals(reopened);
      assert.equal(db.prepare('SELECT state FROM kit_terminal_closures').get()?.state, cut ? undefined : 'finalised');
      assert.equal(reopened.boundCapacity.capacityReport().allocations[0].state, cut ? 'live' : 'released');
      transaction(() => retireSlotsWithin(time + 7200000));
      assert.equal(reopened.jobSlotReleased(JOB), false);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM peer_jobs').get().n, 1);
      if (!cut) {
        available = true;
        transaction(() => retireSlotsWithin(time + 7200000));
      }
      assert.equal(reopened.jobSlotReleased(JOB), !cut);
    } finally { reopened.close(); }
  }
});

const order = { version: '1', kind: 'request', method: 'POST', jobId: JOB, buyer: BUYER.claim, seller: SELLER.claim,
  listingPin: PIN, agreementHash: 'f'.repeat(64), profile: FIXTURE_PROFILE, bodyHash: 'b'.repeat(64) };
const time = 1790000000000;
const failed = ['settle', 'failed'].join('-');
const other = OTHER.claim;
const paid = { started: true, paid: true };
const unpaid = { started: false, paid: false };

/** The seller's own two answers behind a payment state. Whatever the state does not say plainly stays unknown. */
function factsOf(state) {
  return { started: state?.started, paid: state?.paid };
}

function database(t) {
  const directory = mkdtempSync(join(tmpdir(), 'TEST-closure-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'transport'), { mode: 0o700 });
  return join(directory, 'transport', 'transport.sqlite');
}

function stop(path, run, args = [], cut = '') {
  const source = `
    import assert from 'node:assert/strict';
    import { writeSync } from 'node:fs';
    import Database from 'better-sqlite3';
    import { saveSellerOrder } from "${new URL('./helpers/closure-order.mjs', import.meta.url)}";
    import { DACS_SELLER_HTTP_PATHS as PATHS, wireOperationBinding, wireOperationId } from '@kynesyslabs/dacs/wire';
    import { createSellerTransportStore } from "${new URL('./helpers/bound-transport-store.mjs', import.meta.url)}";
    import { createTwoSidedStore, saveBuyerAdmission, sellerRecords, settledStart, startTwoSidedOrder } from "${new URL('./helpers/two-sided-order.mjs', import.meta.url)}";
    import { testWallet } from "${new URL('./helpers/protocol-fixture.mjs', import.meta.url)}";
    import { admissionRecordReader } from "${new URL('../src/dacs/seller-admission-transaction.mjs', import.meta.url)}";
    import { ABANDONED_PURCHASE_MS, createAbandonedPurchaseState } from "${new URL('../src/dacs/abandoned-purchase.mjs', import.meta.url)}";
    import { createReservationCoordinator } from "${new URL('../src/dacs/seller-reservation-accounting.mjs', import.meta.url)}";
    import { sellerStoreInternals, TERMINAL_CONTEXT_STATES } from "${new URL('../src/dacs/seller-transport-auth.mjs', import.meta.url)}";
    import { checkSellerStart } from "${new URL('../src/dacs/seller-start.mjs', import.meta.url)}";
    import { dirname } from 'node:path';
    const { order, time, paid, unpaid, failed, other, path, args, cut } = ${JSON.stringify({ order, time, paid, unpaid, failed, other, path, args, cut })};
    const die = () => process.kill(process.pid, 'SIGKILL');
    const interrupt = (db, answersDb = null) => {
      db.function('stop_process', die);
      if (cut === 'INSERT ON answers' && answersDb) {
        answersDb.function('stop_process', die);
        answersDb.exec("CREATE TEMP TRIGGER stop AFTER INSERT ON answers BEGIN SELECT stop_process(); END");
      } else if (cut) db.exec("CREATE TEMP TRIGGER stop AFTER " + cut + " BEGIN SELECT stop_process(); END");
    };
    const seedPeer = ${seedPeer};
    const saveOrder = ${saveOrder};
    const refuseRetired = ${refuseRetired};
    const factsOf = ${factsOf};
    const heldAtStart = ${heldAtStart};
    await (${run})(path, ...args, interrupt);
    assert.equal(cut, '');
    die();`;
  const child = spawnSync(process.execPath, [...childArgs, source]);
  assert.equal(child.signal, 'SIGKILL', child.stderr.toString());
  return child.stdout;
}

function admissionStep(path, maxJobs, paidIndex, total, step) {
  const index = Math.floor(step / 2);
  const input = i => ({ ...order, jobId: order.jobId.slice(0, -1) + i, buyer: testWallet(i + 21).claim });
  const holdsPayment = job => paidIndex >= 0 && job === input(paidIndex).jobId;
  let clock = time + index * ABANDONED_PURCHASE_MS;
  const now = () => clock;
  const store = createSellerTransportStore({ path, maxJobs, maxContextRecords: maxJobs, now,
    contextSessionState: target => session(target), readPaymentState: job => holdsPayment(job) ? paid : unpaid,
    ...sellerRecords(job => holdsPayment(job) ? paid : unpaid) });
  const session = createAbandonedPurchaseState({ admissionRecord: admissionRecordReader(store), now, retainsOrder: () => true,
    operationState: () => 'none', retainsCommitmentWork: holdsPayment, holdsPayment, agreementDeadline: () => null });
  const { db, transaction, reserveAdmissionWithin, retireSlotsWithin, admissionCounts } = sellerStoreInternals(store);

  function check(completed) {
    const admitted = Math.ceil(completed / 2);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM kit_context_admissions').get().n, admitted);
    let held = 0;
    for (let i = 0; i < admitted; i++) {
      const { jobId } = input(i);
      const released = i < Math.floor(completed / 2) && i !== paidIndex;
      assert.deepEqual(store.purchaseProfile(jobId), released ? null : order.profile);
      assert.equal(store.jobSlotReleased(jobId), released, 'agent slot for buyer ' + i);
      if (!released) held++;
    }
    assert.equal(transaction(() => admissionCounts().contextRecords), held);
    if (held === maxJobs) assert.throws(() => transaction(() => reserveAdmissionWithin(input(total), clock)),
      { code: 'peer_job_capacity', status: 503 });
  }

  check(step);
  if (index === total) return;
  const request = input(index);
  const { jobId, buyer } = request;
  if (step % 2 === 0) transaction(() => {
    reserveAdmissionWithin(request, clock);
    const row = settledStart(request, clock);
    db.prepare('INSERT INTO kit_context_admissions VALUES (?, ?, ?, ?, ?, ?)').run(jobId, buyer, clock, row.state, row.rev, JSON.stringify(row));
    saveBuyerAdmission(store, request, clock);
    if (index === paidIndex) {
      // An undelivered purchase can already have a retirement marker on disk.
      db.prepare('UPDATE kit_job_owners SET agreement_hash = ?, closed = 1 WHERE job = ?').run(order.agreementHash, jobId);
      db.prepare('INSERT INTO kit_slot_retirements VALUES (?, 1, 1, NULL)').run(jobId);
    }
  });
  else {
    clock += ABANDONED_PURCHASE_MS;
    transaction(() => retireSlotsWithin(clock));
  }
  check(step + 1);
}

for (const paidIndex of [-1, 1]) test('abandoned starts return seller and agent slots across restart' +
  (paidIndex < 0 ? '' : ' while a paid purchase keeps its slot'), t => {
  const path = database(t), maxJobs = 2;
  const total = 2 * maxJobs + Number(paidIndex >= 0);
  for (let step = 0; step <= 2 * total; step++) stop(path, admissionStep, [maxJobs, paidIndex, total, step]);
});

function priorMarkers(path, write) {
  const next = { ...order, jobId: order.jobId.slice(0, -1) + '2' };
  // No payment reader. The seller's own records still say which order has an Agreement and with it commitment work.
  const store = createSellerTransportStore({ path, contextSessionState: () => failed,
    ...sellerRecords(jobId => jobId === next.jobId ? { started: true, paid: false } : unpaid) });
  const { db, transaction, reserveAdmissionWithin, admissionCounts } = sellerStoreInternals(store);
  if (write) transaction(() => {
    for (const request of [order, next]) {
      reserveAdmissionWithin(request, time);
      saveBuyerAdmission(store, request, time);
      db.prepare('INSERT INTO kit_job_holds VALUES (?, ?, ?, ?, 1)').run(request.jobId, request.buyer, request.seller, JSON.stringify(request.listingPin));
      db.prepare('INSERT INTO kit_slot_retirements VALUES (?, 1, 1, NULL)').run(request.jobId);
      db.prepare("INSERT INTO kit_terminal_closures VALUES (?, ?, ?, 'cleanup')").run(request.jobId, failed, time);
    }
    db.prepare('UPDATE kit_job_owners SET agreement_hash = ? WHERE job = ?').run(order.agreementHash, next.jobId);
  });
  assert.equal(store.jobSlotReleased(order.jobId), true);
  assert.equal(store.jobSlotReleased(next.jobId), false);
  assert.equal(admissionCounts().contextRecords, 1);
}

test('a retired start without an Agreement keeps its slot free across restart without a payment reader', t => {
  const path = database(t);
  stop(path, priorMarkers, [true]);
  stop(path, priorMarkers, [false]);
});

function proofTable(path) {
  let read, answer;
  const store = createSellerTransportStore({ path, contextSessionState: () => read(), readPaymentState: () => answer(), ...sellerRecords(() => unpaid) });
  const withoutReader = createSellerTransportStore({ path, contextSessionState: () => read() });
  const withHoldReader = createSellerTransportStore({ path, contextSessionState: () => read(), holdsPayment: () => false });
  const legacy = sellerStoreInternals(withHoldReader);
  const noReader = sellerStoreInternals(withoutReader);
  const finalState = ['final', 'ised'].join('');
  const { db, transaction, finishedOrUnpaid } = sellerStoreInternals(store);
  const throws = () => { throw new Error('unavailable'); };
  const flags = [false, true, 'false', undefined];
  const answers = flags.flatMap(started => flags.map(paid => () => ({ started, paid })));
  answers.push(() => undefined, () => null, () => ({}), () => ({ paid: false }), () => ({ started: false }), throws,
    () => ({ ...paid, finished: true }), () => ({ ...unpaid, finished: true }), () => ({ ...unpaid, [Symbol()]: true }),
    () => Object.create(unpaid), () => Promise.resolve(unpaid), () => Promise.reject(new Error('unavailable')));
  const closures = [undefined, ...TERMINAL_CONTEXT_STATES];
  const sessions = [null, ...TERMINAL_CONTEXT_STATES, ['nego', 'tiating'].join(''), throws, () => Promise.resolve('finalised')];
  let total = 0;
  for (const [index, closed] of closures.entries()) {
    const job = order.jobId.slice(0, -1) + index;
    read = () => null;
    startTwoSidedOrder(store, { ...order, jobId: job }, time);
    if (closed) db.prepare("INSERT OR IGNORE INTO kit_terminal_closures VALUES (?, ?, ?, 'cleanup')").run(job, closed, time);
    for (const live of sessions) {
      read = typeof live === 'function' ? live : () => live;
      // A committed order keeps its units until its delivery is verified or complete records prove that nothing was paid, whatever ended its
      // session (seller-transport-auth.mjs, the comment above needsUnits). So a reader of held payments alone returns nothing, and a
      // finalised session returns the units of an order closed for another reason only with its delivery (the comment above `final` there).
      const consistent = !closed || live === closed || (closed === finalState && live === null);
      assert.equal(noReader.transaction(() => noReader.finishedOrUnpaid(job)), false, [closed, live, 'no reader'].join(' / '));
      assert.equal(legacy.transaction(() => legacy.finishedOrUnpaid(job)), false, [closed, live, 'no payment held'].join(' / '));
      for (const [i, response] of answers.entries()) {
        answer = response;
        const expected = i === 0 && typeof live !== 'function' && consistent;
        assert.equal(transaction(() => finishedOrUnpaid(job)), expected, [closed, live, i].join(' / '));
        total++;
      }
    }
  }
  assert.equal(total, 3024);
  const { jobId, buyer, seller, listingPin, bodyHash } = order;
  read = () => finalState;
  for (const [source, reader] of [[withoutReader, noReader], [withHoldReader, legacy]]) {
    for (const save of [() => source.boundCapacity.allocateWithin(order), () => {}]) {
      reader.transaction(() => {
        startTwoSidedOrder(source, order, time);
        save();
        assert.equal(reader.finishedOrUnpaid(jobId), false);
        assert.equal(reader.paymentMayBeOpen(jobId), true);
      }, true);
    }
  }
  for (const save of [
    db => db.prepare('INSERT INTO peer_effect_jobs VALUES (?, ?)').run(bodyHash, jobId),
    () => {}, // The saved request itself, with the buyer's admission.
    db => {
      db.prepare('INSERT INTO kit_job_holds VALUES (?, ?, ?, ?, 1)').run(jobId, buyer, seller, JSON.stringify(listingPin));
      db.prepare("INSERT INTO kit_reservations VALUES (?, ?, ?, ?, ?, NULL, 'purchase', ?, ?, 'new', NULL, 1)")
        .run(['test', 'reservation'].join('-'), buyer, jobId, bodyHash, PATHS.proposals, bodyHash, time);
    },
  ]) {
    for (const [source, reader] of [[withHoldReader, legacy], [withoutReader, noReader]]) reader.transaction(() => {
      startTwoSidedOrder(source, order, time);
      save(reader.db);
      assert.equal(reader.finishedOrUnpaid(jobId), false);
    }, true);
    for (answer of [() => paid, throws, () => Promise.reject(new Error('unavailable'))]) transaction(() => {
      startTwoSidedOrder(store, order, time);
      save(db);
      assert.equal(finishedOrUnpaid(jobId), false);
      assert.equal(sellerStoreInternals(store).paymentMayBeOpen(jobId), true);
    }, true);
  }
  withHoldReader.close();
  withoutReader.close();
  return store;
}

test('live session and payment evidence decide every closure combination across restart', t => {
  const path = database(t);
  stop(path, proofTable);
  proofTable(path).close();
});

function paymentReads(path) {
  const reads = [];
  let answer = unpaid;
  const store = createSellerTransportStore({ path, readPaymentState: () => { reads.push(db.inTransaction); return answer; }, ...sellerRecords(() => answer) });
  const { db, transaction, finishedOrUnpaid } = sellerStoreInternals(store);
  startTwoSidedOrder(store, order, time);
  reads.length = 0;
  const check = () => [finishedOrUnpaid(order.jobId), finishedOrUnpaid(order.jobId)];
  assert.deepEqual(transaction(check), [true, true]);
  answer = paid;
  assert.deepEqual(transaction(check), [false, false]);
  assert.deepEqual(reads, [true, true]);
  store.close();
}

test('one payment observation per job and transaction across restart', t => {
  const path = database(t);
  stop(path, paymentReads);
  paymentReads(path);
});

function saveAllocation(path, closure, interrupt) {
  const store = createTwoSidedStore({ path, now: () => time });
  const { db, transaction } = sellerStoreInternals(store);
  // Started long enough ago for its place to be due.
  startTwoSidedOrder(store, order, time - 2 * ABANDONED_PURCHASE_MS);
  interrupt(db);
  transaction(() => {
    store.boundCapacity.allocateWithin(order);
    db.prepare('INSERT INTO kit_job_holds VALUES (?, ?, ?, ?, 1)').run(order.jobId, order.buyer, order.seller, JSON.stringify(order.listingPin));
    if (closure) db.prepare("INSERT INTO kit_terminal_closures VALUES (?, ?, ?, 'cleanup')").run(order.jobId, closure, time);
  });
}

test('a finalised session with an ended attempt keeps the allocation and order without readable payment facts', t => {
  const path = database(t);
  stop(path, saveAllocation, [null]);
  const unavailable = () => { throw new Error('payment unavailable'); };
  for (const readers of [{}, { holdsPayment: unavailable }, { holdsPayment: () => undefined },
    { readPaymentState: () => paid }, { readPaymentState: () => ({}) }, { readPaymentState: unavailable }]) {
    const store = createTwoSidedStore({ path, now: () => time, contextSessionState: () => 'finalised',
      wireOperationView: () => ({ state: 'ended' }), ...readers });
    try {
      const { db, transaction, finishedOrUnpaid, paymentMayBeOpen, retireSlotsWithin, admissionCounts } = sellerStoreInternals(store);
      store.boundCapacity.releaseTerminalAllocations();
      transaction(() => {
        assert.equal(finishedOrUnpaid(JOB), false);
        assert.equal(paymentMayBeOpen(JOB), true);
        retireSlotsWithin(time + 2 * ABANDONED_PURCHASE_MS);
      });
      assert.equal(store.boundCapacity.capacityReport().allotted, 68);
      assert.deepEqual(store.purchaseProfile(JOB), order.profile);
      assert.equal(admissionCounts().contextRecords, 1);
      assert.equal(store.jobSlotReleased(JOB), false);
      // The store saves the ended session it has seen (sellerStoreInternals, sessionState). That alone gives nothing back.
      assert.equal(db.prepare('SELECT state FROM kit_terminal_closures WHERE jobId = ?').get(JOB).state, 'finalised');
    } finally { store.close(); }
  }
});

function hiddenFlag(path) {
  let state = unpaid;
  const store = createSellerTransportStore({ path, readPaymentState: () => state, ...sellerRecords(() => unpaid) });
  const { transaction, finishedOrUnpaid } = sellerStoreInternals(store);
  startTwoSidedOrder(store, order, time);
  assert.equal(transaction(() => finishedOrUnpaid(order.jobId)), true);
  state = Object.defineProperty({ started: false }, 'paid', { value: false });
  assert.equal(transaction(() => finishedOrUnpaid(order.jobId)), false);
  store.close();
}

test('nonpayment proof needs two enumerable flags across restart', t => {
  const path = database(t);
  stop(path, hiddenFlag);
  hiddenFlag(path);
});

function paymentShape(path) {
  let state = unpaid, accesses = 0;
  const store = createSellerTransportStore({ path, readPaymentState: () => state, ...sellerRecords(() => unpaid) });
  const { transaction, finishedOrUnpaid } = sellerStoreInternals(store);
  startTwoSidedOrder(store, order, time);
  assert.equal(transaction(() => finishedOrUnpaid(order.jobId)), true);
  for (state of [new Proxy(unpaid, {}), new Proxy(unpaid, { get() { accesses++; } }),
    { started: false, get paid() { accesses++; return false; } }, Object.create(unpaid)]) {
    assert.equal(transaction(() => finishedOrUnpaid(order.jobId)), false);
  }
  assert.equal(accesses, 0);
  store.close();
}

test('proof of nonpayment uses plain data without invoking traps or getters across restart', t => {
  const path = database(t);
  stop(path, paymentShape);
  paymentShape(path);
});

function changingSession(path, restart) {
  const jobId = order.jobId;
  let observed = true;
  const store = createSellerTransportStore({ path, readPaymentState: () => unpaid, ...sellerRecords(() => unpaid), contextSessionState: () => {
    if (observed) return ['nego', 'tiating'].join('');
    observed = true;
    return failed;
  } });
  const { db, sessionState, transaction, finishedOrUnpaid } = sellerStoreInternals(store);
  startTwoSidedOrder(store, order, time);
  observed = restart;
  transaction(() => {
    assert.equal(sessionState({ jobId }), failed);
    assert.equal(finishedOrUnpaid(jobId), false);
  });
  assert.equal(db.prepare('SELECT state FROM kit_terminal_closures WHERE jobId = ?').get(jobId).state, failed);
  if (restart) store.close();
}

test('a pending terminal observation and its saved closure both require a consistent live read', t => {
  const path = database(t);
  stop(path, changingSession, [false]);
  changingSession(path, true);
});

async function seedPeer(path, store, copy) {
  const { order: request } = await saveSellerOrder(path, order, 'proposed');
  const { jobId } = request;
  const { db, transaction, sessionState } = sellerStoreInternals(store);
  startTwoSidedOrder(store, request, time - 2 * ABANDONED_PURCHASE_MS);
  transaction(() => {
    sessionState({ jobId });
    db.prepare('INSERT INTO kit_slot_retirements VALUES (?, 1, 1, NULL)').run(jobId);
    db.prepare('INSERT INTO peer_jobs VALUES (?, ?)').run(jobId, JSON.stringify(request));
    // Only a damaged store has the saved request without its profile.
    if (copy) assert.equal(db.prepare('DELETE FROM kit_purchase_profiles WHERE job = ?').run(jobId).changes, 1);
  });
}

async function retiredCopy(path, seedOnly, interrupt) {
  const store = createSellerTransportStore({ path, now: () => time, contextSessionState: () => failed, readPaymentState: () => unpaid,
    ...sellerRecords(() => unpaid) });
  const { db, transaction, retireSlotsWithin } = sellerStoreInternals(store);
  const { jobId } = order;
  await seedPeer(path, store, true);
  if (seedOnly) return;
  interrupt(db);
  for (let pass = 0; pass < 2; pass++) {
    transaction(() => retireSlotsWithin(time, jobId));
    for (const table of ['kit_saved_requests', 'peer_jobs']) assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ' + table).get().n, 0, table);
    assert.equal(store.jobSlotReleased(jobId), true);
  }
  store.close();
}

test('confirmed nonpayment clears a retired copy and an interrupted deletion holds the order at restart', async t => {
  await retiredCopy(database(t), false, () => {});
  const path = database(t);
  stop(path, retiredCopy, [false], 'DELETE ON kit_saved_requests');
  assertHeldRestart(path);
});

function retiredPeer(path, step, interrupt) {
  const { jobId } = order;
  const store = createSellerTransportStore({ path, now: () => time, contextSessionState: () => failed,
    readPaymentState: () => step === 'paid' ? paid : unpaid, ...sellerRecords(() => step === 'paid' ? paid : unpaid) });
  const { db, transaction, retireSlotsWithin } = sellerStoreInternals(store);
  if (step === 'seed') return seedPeer(path, store, false);
  const present = () => Boolean(db.prepare('SELECT 1 FROM peer_jobs WHERE job = ?').get(jobId));
  assert.equal(present(), step !== 'restart');
  interrupt(db);
  transaction(() => retireSlotsWithin(time, jobId));
  assert.equal(present(), step === 'paid');
  assert.equal(store.jobSlotReleased(jobId), step !== 'paid');
  store.close();
}

test('a retired peer row stays until nonpayment is proven across restart', t => {
  const path = database(t);
  stop(path, retiredPeer, ['seed']);
  stop(path, retiredPeer, ['paid']);
  stop(path, retiredPeer, ['unpaid'], 'DELETE ON peer_jobs');
  stop(path, retiredPeer, ['unpaid']);
  retiredPeer(path, 'restart', () => {});
});

function clean(path, response, interrupt) {
  const store = createTwoSidedStore({ path, contextSessionState: () => failed, readPaymentState: () => response,
    ...sellerRecords(() => factsOf(response), () => ({ state: 'ended' })) });
  const { db, transaction, retireSlotsWithin } = sellerStoreInternals(store);
  interrupt(db);
  store.boundCapacity.releaseTerminalAllocations();
  transaction(() => retireSlotsWithin(time));
  return store;
}

for (const [label, closure, response] of [
  ['a payment with an additional flag', null, { ...paid, finished: true }],
  ['a delivery observation with a different live state', 'finalised', paid],
  ['a conflicting observation with two negative flags', 'finalised', unpaid],
]) test(label + ' retains the purchase and its allocation across restart', t => {
  const path = database(t);
  stop(path, saveAllocation, [closure]);
  stop(path, clean, [response]);
  const store = clean(path, response, () => {});
  try {
    const { db, transaction, finishedOrUnpaid } = sellerStoreInternals(store);
    assert.equal(transaction(() => finishedOrUnpaid(JOB)), false);
    assert.equal(store.boundCapacity.capacityReport().allotted, 68);
    assert.deepEqual(store.purchaseProfile(JOB), order.profile);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM kit_slot_retirements').get().n, 0);
    assert.equal(store.jobSlotReleased(JOB), false);
  } finally { store.close(); }
});

async function saveOrder(path, { mode, response, answered, finished = answered }, interrupt, opened) {
  const store = opened ?? createSellerTransportStore({ path, now: () => time });
  const { db, transaction } = sellerStoreInternals(store);
  const stage = finished ? 'finish' : response.paid === false ? 'proposed' : 'paid';
  const { order: request, txHash } = await saveSellerOrder(path, order, stage);
  const answersDb = new Database(path + '-answers.sqlite');
  interrupt(db, answersDb);
  try {
    transaction(() => {
      const { buyer, seller, listingPin, jobId, agreementHash } = request;
      const pin = JSON.stringify(listingPin);
      saveBuyerAdmission(store, request, time);
      store.boundCapacity.allocateWithin(request);
      answersDb.exec('CREATE TABLE IF NOT EXISTS answers(route TEXT PRIMARY KEY, binding TEXT NOT NULL)');
      db.prepare('INSERT INTO kit_job_owners VALUES (?, ?, ?, ?, ?, ?)').run(jobId, buyer, seller, pin, agreementHash, Number(mode !== 'active'));
      db.prepare('INSERT INTO kit_job_holds VALUES (?, ?, ?, ?, 1)').run(jobId, buyer, seller, pin);
      if (mode === 'active') {
        const row = settledStart(request, time);
        db.prepare('INSERT INTO kit_context_admissions VALUES (?, ?, ?, ?, 1, ?)').run(jobId, buyer, time, row.state, JSON.stringify(row));
      } else db.prepare('INSERT INTO kit_slot_retirements VALUES (?, 1, 1, NULL)').run(jobId);
      // The other modes are a damaged store that lost the order's profile.
      if (mode !== 'profile' && mode !== 'active') assert.equal(db.prepare('DELETE FROM kit_purchase_profiles WHERE job = ?').run(jobId).changes, 1);
      if (mode !== 'missing' && txHash) {
        const operation = wireOperationId({ ...request, path: PATHS.payments });
        db.prepare('INSERT INTO kit_payment_transactions VALUES (?, ?, ?)').run(txHash, jobId, operation);
        answersDb.prepare('INSERT INTO answers VALUES (?, ?)').run(PATHS.payments,
          wireOperationBinding(mode === 'different' ? { ...request, agreementHash: 'e'.repeat(64) } : request));
      }
    });
    if (opened) return request;
    writeSync(1, JSON.stringify(request));
  } finally { answersDb.close(); }
}

async function routes(path, options, interrupt) {
  const { response, live, mode } = options;
  const job = options.order.jobId;
  const answersDb = new Database(path + '-answers.sqlite');
  const inspect = ({ path }) => {
    const row = answersDb.prepare('SELECT binding FROM answers WHERE route = ?').get(path);
    if (row && path === PATHS.payments && !options.answered) return { state: 'ended', binding: row.binding };
    return row ? { state: 'completed', binding: row.binding, outcome: { status: 200, text: path }, ...(path === PATHS.payments ? { delivered: true } : {}) } : { state: 'none' };
  };
  // The seeded order is a two-sided one, so a two-sided seller opens the store: only that store reads a lost profile back from the payment.
  const open = options.seed ? createTwoSidedStore : createSellerTransportStore;
  const store = open({ path, maxJobs: 1, maxContextRecords: 1, now: () => time, wireOperationView: inspect,
    keepsPurchase: jobId => jobId === job && response.paid !== false,
    contextSessionState: ({ jobId }) => jobId === job ? live : null, readPaymentState: () => response, ...sellerRecords(() => factsOf(response), inspect) });
  const order = options.seed ? await saveOrder(path, options, () => {}, store) : options.order;
  const { db, terminalSession, admissionCounts, transaction, retireSlotsWithin } = sellerStoreInternals(store);
  const capacity = store.boundCapacity;
  const coordinator = createReservationCoordinator({ capacity, accounting: store.reservationAccounting, inspectOperation: inspect });
  store.bind({ seller: order.seller, listingPin: order.listingPin }, order.profile);
  interrupt(db, answersDb);
  const count = table => db.prepare('SELECT COUNT(*) AS n FROM ' + table).get().n;
  const submit = (route, changes) => {
    const payload = { ...order, path: route, expiresAt: time + 30000, nonce: String(count('kit_reservations')).padStart(32, 'B'), ...changes };
    const paymentTx = route === PATHS.payments ? 'd'.repeat(64) : null;
    const checked = { body: { txHash: paymentTx }, reserve: async () => {
      const view = inspect(payload);
      if (view.state === 'completed') return view;
      answersDb.prepare('INSERT INTO answers VALUES (?, ?)').run(route, wireOperationBinding(payload));
      return { state: 'new' };
    } };
    return coordinator.reserveCoordinated({ payload, route, operationId: wireOperationId(payload), checked, retainedWork: true, paymentTx, keepProfile: payload.profile });
  };
  const delivery = [PATHS.bundleRequest, PATHS.bundleCountersignature, PATHS.bundleBuyerCopy, PATHS.state];
  const ended = options.answered || response.paid === false;
  const unknown = mode === 'missing' || mode === 'different';
  const held = { code: 'PROFILE-JOB-HELD', status: 503 };
  async function checkRoutes(route, repeat) {
    for (const name of Object.values(PATHS)) {
      const check = () => terminalSession(job, name);
      if (unknown && delivery.includes(name)) assert.throws(check, held);
      else assert.equal(check().terminal, ended || !delivery.includes(name), name);
    }
    capacity.releaseTerminalAllocations();
    transaction(() => retireSlotsWithin(time));
    assert.equal(store.jobSlotReleased(job), ended);
    assert.equal(admissionCounts().contextRecords, Number(!ended));
    assert.equal(capacity.capacityReport().allotted, ended ? 0 : 68);
    if (ended) {
      assert.equal(count('kit_purchase_profiles'), Number(response.paid === true));
      return;
    }
    assert.deepEqual(store.purchaseProfile(job), unknown ? null : order.profile);
    await assert.rejects(submit(PATHS.payments), { code: 'context_session_terminal' });
    await assert.rejects(submit(PATHS.proposals), { code: 'context_session_terminal' });
    await assert.rejects(submit(PATHS.proposals, { jobId: job.slice(0, -1) + '1' }), { code: 'peer_job_capacity' });
    if (unknown) {
      for (const name of delivery) await assert.rejects(submit(name), held);
      assert.equal(count('kit_reservations'), 0);
    } else {
      await assert.rejects(submit(PATHS.bundleRequest, { buyer: other }), { code: 'peer_job_conflict' });
      await assert.rejects(submit(PATHS.bundleRequest, { agreementHash: 'e'.repeat(64) }), { code: 'peer_job_conflict' });
      if (route) {
        const result = await submit(route);
        assert.equal(result.state, repeat ? 'completed' : 'new');
        if (repeat) assert.equal(result.outcome.text, route);
        assert.equal(answersDb.prepare('SELECT COUNT(*) AS n FROM answers WHERE route = ?').get(route).n, 1);
      }
    }
    assert.equal(count('kit_payment_transactions'), Number(mode !== 'missing'));
    assert.equal(count('kit_purchase_profiles'), Number(mode === 'profile'));
    assert.equal(count('peer_jobs'), 0);
  }
  try {
    if (!options.seed) return await checkRoutes(options.route, options.repeat);
    for (const route of unknown ? [null] : delivery) {
      await checkRoutes(route, false);
      await checkRoutes(route, true);
    }
  } finally { answersDb.close(); if (options.repeat || options.seed) store.close(); }
}

test('the terminal check admits bound reads and delivery for paid and uncertain orders across restart', async t => {
  // A saved finish alone used to close an ended attempt. Require the payment answer separately.
  for (const [response, live, answered = false, finished = answered] of [
    [paid, 'finalised', true], [paid, 'finalised', false, true], [paid, 'finalised'], [{}, 'finalised'],
    [paid, failed], [{}, failed], [unpaid, failed],
  ]) {
    const path = database(t);
    const options = { response, live, answered, finished, mode: 'profile', route: PATHS.bundleBuyerCopy };
    options.order = JSON.parse(stop(path, saveOrder, [options]));
    const sellerFiles = () => digest(join(dirname(dirname(path)), 'seller'));
    const before = sellerFiles();
    stop(path, routes, [options]);
    assert.deepEqual(sellerFiles(), before, 'checking the retained order wrote no seller work or signatures');
    await routes(path, { ...options, repeat: true }, () => {});
    assert.deepEqual(sellerFiles(), before, 'replaying the check wrote no seller work or signatures');
  }
});

test('a recorded payment binds delivery without a profile row and holds the order at restart at each reservation write', async t => {
  const options = { order, seed: true, response: paid, live: failed, mode: 'payment' };
  const path = database(t);
  await routes(path, options, () => {});
  assertHeldRestart(path);
  for (const cut of ['INSERT ON kit_terminal_closures', 'INSERT ON kit_reservations', 'INSERT ON answers', 'UPDATE ON kit_reservations']) {
    const interrupted = database(t);
    stop(interrupted, routes, [options], cut);
    assertHeldRestart(interrupted);
  }
});

test('a missing or different payment binding keeps both places with an unsigned held refusal', async t => {
  for (const mode of ['missing', 'different']) {
    const path = database(t);
    await routes(path, { order, seed: true, response: paid, live: failed, mode }, () => {});
    assertHeldRestart(path);
  }
});

test('a retired job with a finalised closure needs its payment answer and a consistent session after restart', async t => {
  const closedState = ['final', 'ised'].join('');
  const failedState = ['settle', 'failed'].join('-');
  const writeRetired = (path, closedState) => {
    const store = createSellerTransportStore({ path, maxJobs: 1, maxContextRecords: 1, now: () => time,
      contextSessionState: () => closedState, readPaymentState: () => paid,
      keepsPurchase: () => true,
      ...sellerRecords(() => paid, ({ path }) => ({ state: 'completed', ...(path === PATHS.payments ? { delivered: true } : {}) })) });
    const { db, transaction, retireSlotsWithin } = sellerStoreInternals(store);
    transaction(() => {
      db.prepare('INSERT INTO kit_job_owners (job, buyer, seller, pin, agreement_hash, closed) VALUES (?, ?, ?, ?, ?, 1)')
        .run(order.jobId, order.buyer, order.seller, JSON.stringify(order.listingPin), order.agreementHash);
      db.prepare('INSERT INTO kit_payment_transactions VALUES (?, ?, ?)').run('c'.repeat(64), order.jobId, wireOperationId({ ...order, path: PATHS.payments }));
      db.prepare('INSERT INTO kit_context_admissions (jobId, buyer, admittedAt, state, rev, record) VALUES (?, ?, ?, ?, 1, ?)')
        .run(order.jobId, order.buyer, time - 3_600_001, 'settled', JSON.stringify(settledStart(order, time - 3_600_001)));
      db.prepare('INSERT INTO kit_job_holds VALUES (?, ?, ?, ?, 1)').run(order.jobId, order.buyer, order.seller, JSON.stringify(order.listingPin));
      db.prepare('INSERT INTO kit_terminal_closures VALUES (?, ?, ?, ?)').run(order.jobId, closedState, time, 'cleanup');
      saveBuyerAdmission(store, order, time - 3_600_001);
      retireSlotsWithin(time);
    });
  };
  const checkAfterRestart = (path, liveMode, expectedCount, failedState, answered) => {
    const read = liveMode === 'null' ? () => null : liveMode === 'failed' ? () => failedState : () => { throw new Error('reader down'); };
    const store = createSellerTransportStore({ path, maxJobs: 1, maxContextRecords: 1, now: () => time,
      contextSessionState: read, readPaymentState: () => paid,
      ...(answered === null ? {} : sellerRecords(() => paid, ({ path }) => ({ state: answered ? 'completed' : 'ended',
        ...(answered && path === PATHS.payments ? { delivered: true } : {}) }))) });
    const { db, admissionCounts, transaction, retireSlotsWithin } = sellerStoreInternals(store);
    const tables = ['kit_slot_retirements', 'kit_terminal_closures', 'kit_job_owners', 'kit_job_holds', 'kit_purchase_profiles', 'kit_context_admissions', 'kit_payment_transactions'];
    const snapshot = () => Object.fromEntries(tables.map(name => [name, db.prepare('SELECT COUNT(*) AS n FROM ' + name).get().n]));
    const before = snapshot();
    assert.equal(admissionCounts().contextRecords, expectedCount, liveMode);
    assert.equal(store.jobSlotReleased(order.jobId), expectedCount === 0, liveMode);
    transaction(() => retireSlotsWithin(time));
    assert.deepEqual(snapshot(), expectedCount === 0 ? { ...before, kit_purchase_profiles: 0 } : before, liveMode);
    assert.equal(before.kit_slot_retirements, 1);
    assert.equal(before.kit_purchase_profiles, 1);
  };
  for (const [liveMode, expectedCount] of [['null', 0], ['failed', 1], ['throw', 1]]) {
    const path = database(t);
    stop(path, writeRetired, [closedState]);
    stop(path, checkAfterRestart, [liveMode, 1, failedState, null]);
    stop(path, checkAfterRestart, [liveMode, 1, failedState, false]);
    stop(path, checkAfterRestart, [liveMode, expectedCount, failedState, true]);
  }
});

test('a retired finalised job with no retained rows still counts when the payment reader reports paid without delivery', t => {
  const closedState = ['final', 'ised'].join('');
  const failedState = ['settle', 'failed'].join('-');
  for (const [liveMode, read] of [['null', () => null], ['failed', () => failedState], ['throw', () => { throw new Error('reader down'); }]]) {
    for (const withReader of [false, true]) {
      const path = database(t);
      let reads = 0;
      const store = createSellerTransportStore({ path, maxJobs: 1, maxContextRecords: 1, now: () => time,
        contextSessionState: () => { reads++; return read(); }, ...(withReader ? { readPaymentState: () => paid } : {}) });
      const { db, transaction, admissionCounts } = sellerStoreInternals(store);
      transaction(() => {
        db.prepare('INSERT INTO kit_job_holds VALUES (?, ?, ?, ?, 1)').run(order.jobId, order.buyer, order.seller, JSON.stringify(order.listingPin));
        db.prepare('INSERT INTO kit_slot_retirements (job, job_retired, context_retired) VALUES (?, 1, 1)').run(order.jobId);
        db.prepare('INSERT INTO kit_terminal_closures VALUES (?, ?, ?, ?)').run(order.jobId, closedState, time, 'cleanup');
      });
      assert.equal(admissionCounts().contextRecords, Number(withReader), `${liveMode} withReader=${withReader}`);
      assert.equal(store.jobSlotReleased(order.jobId), !withReader, `${liveMode} withReader=${withReader}`);
      assert.equal(reads, withReader ? 2 : 0, `${liveMode} withReader=${withReader}`);
      store.close();
    }
  }
});

function refuseRetired(path) {
  assert.throws(() => createTwoSidedStore({ path, now: () => time + 2 * ABANDONED_PURCHASE_MS }),
    { code: 'previous_purchase_open', message: new RegExp(order.jobId.slice(0, 10)) });
}

// One damaged order holds itself, not the seller, and the others go on (seller-transport-auth.mjs, the comment above `damaged`). An order
// that lost its profile row is one. Its saved session still names it to the check before the start, and the seller agent refuses its work.
function heldAtStart(path) {
  assert.deepEqual([...checkSellerStart(dirname(dirname(path)))], [order.jobId]);
}

function heldByStore(path) {
  const store = createTwoSidedStore({ path, now: () => time + 2 * ABANDONED_PURCHASE_MS });
  try {
    const { admissionCounts, orderKind, transaction, retireSlotsWithin } = sellerStoreInternals(store);
    for (let pass = 0; pass < 2; pass++) {
      assert.equal(orderKind(order.jobId), 'two-sided');
      assert.equal(store.jobSlotReleased(order.jobId), false);
      assert.equal(admissionCounts().contextRecords, 1);
      store.boundCapacity.releaseTerminalAllocations();
      transaction(() => retireSlotsWithin(time + 2 * ABANDONED_PURCHASE_MS));
    }
  } finally { store.close(); }
}

function assertHeldRestart(path) {
  const root = dirname(dirname(path)), before = digest(root), records = digest(join(root, 'seller'));
  const output = stop(path, function restart(path) {
    let sent = 0;
    globalThis.fetch = () => { sent++; throw new Error('unexpected request during seller startup'); };
    heldAtStart(path);
    assert.equal(sent, 0);
  });
  assert.equal(output.length, 0);
  assert.deepEqual(digest(root), before);
  stop(path, heldByStore);
  heldByStore(path);
  assert.deepEqual(digest(join(root, 'seller')), records);
}

test('seller start refuses a retired order with a retained profile and payment without delivery across restart', t => {
  const path = database(t), root = dirname(dirname(path));
  stop(path, saveOrder, [{ mode: 'profile', response: paid, live: failed }]);
  const before = digest(root);
  stop(path, refuseRetired);
  assert.deepEqual(digest(root), before);
  refuseRetired(path);
  assert.deepEqual(digest(root), before);
});

for (const [reason, seed, args] of [
  ['a peer without a profile', retiredCopy, [true]],
  ['a payment without delivery', saveOrder, [{ mode: 'payment', response: paid, live: failed }]],
]) {
  test('seller start holds a retired order that lost its profile, with ' + reason + ', across restart', t => {
    const path = database(t);
    stop(path, seed, args);
    assertHeldRestart(path);
  });
}

test('a payment reader keeps a retired payment open across restart until delivery is recorded', t => {
  const path = database(t);
  stop(path, saveOrder, [{ mode: 'profile', response: paid, live: failed }]);
  function observe(path, delivered) {
    let reads = 0;
    const store = createSellerTransportStore({ path, now: () => time, contextSessionState: () => failed,
      readPaymentState: () => { reads++; return paid; },
      ...sellerRecords(() => paid, ({ path }) => ({ state: 'ended', delivered: path === PATHS.payments && delivered })) });
    const { transaction, sessionState, finishedOrUnpaid, paymentMayBeOpen } = sellerStoreInternals(store);
    transaction(() => {
      assert.equal(sessionState(order), failed);
      assert.equal(finishedOrUnpaid(order.jobId), false);
      assert.equal(paymentMayBeOpen(order.jobId), !delivered);
      assert.equal(store.jobSlotReleased(order.jobId), delivered);
    });
    assert.equal(reads, 1);
    assert.equal(store.boundCapacity.capacityReport().allotted, 68);
    store.close();
  }
  stop(path, observe, [false]);
  stop(path, observe, [true]);
  observe(path, true);
});

function ageOrder(path, kind) {
  const now = () => time + 2 * ABANDONED_PURCHASE_MS;
  const holdsPayment = () => {
    if (kind === 'unreadable') throw new Error('payment unavailable');
    return kind === 'paid';
  };
  const operationState = target => kind === 'open' && target.path === PATHS.proposals ? 'pending' : 'none';
  const store = createSellerTransportStore({ path, now, contextSessionState: target => session(target),
    readPaymentState: () => holdsPayment() ? paid : unpaid, ...sellerRecords(() => holdsPayment() ? paid : unpaid, target => ({ state: operationState(target) })) });
  const admissionRecord = admissionRecordReader(store);
  const session = createAbandonedPurchaseState({ admissionRecord, now, holdsPayment,
    operationState, retainsOrder: () => true, retainsCommitmentWork: () => holdsPayment(), agreementDeadline: () => null });
  const { db, transaction, retireSlotsWithin, admissionCounts } = sellerStoreInternals(store);
  const { jobId } = order;
  try {
    assert.equal(admissionRecord(jobId).admittedAt, time);
    store.boundCapacity.releaseTerminalAllocations();
    transaction(() => retireSlotsWithin(now()));
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM kit_terminal_closures').get().n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM kit_slot_retirements').get().n, 0);
    assert.equal(db.prepare('SELECT closed FROM kit_job_owners WHERE job = ?').get(jobId).closed, 0);
    assert.equal(store.jobSlotReleased(jobId), false);
    assert.equal(admissionCounts().contextRecords, 1);
    assert.equal(store.boundCapacity.capacityReport().allotted, 68);
    assert.deepEqual(store.purchaseProfile(jobId), order.profile);
  } finally { store.close(); }
}

for (const [kind, label] of [['paid', 'a paid order awaiting delivery'], ['open', 'an open proposal'], ['unreadable', 'an order with an unreadable payment']]) {
  test('elapsed time cannot close or retire ' + label + ' across restart', t => {
    const path = database(t);
    stop(path, saveOrder, [{ mode: 'active', response: kind === 'open' ? unpaid : paid }]);
    stop(path, ageOrder, [kind]);
    ageOrder(path, kind);
  });
}

function paymentWrite(path, withReader, restart, interrupt) {
  const { jobId } = order;
  let facts = unpaid;
  const store = createTwoSidedStore({ path, contextSessionState: () => ['final', 'ised'].join(''), ...sellerRecords(() => facts, () => ({ state: 'ended' })),
    readPaymentState: withReader ? () => facts : null });
  const { db, transaction, sessionState, finishedOrUnpaid } = sellerStoreInternals(store);
  if (!restart) {
    startTwoSidedOrder(store, order, time);
    // Commitment work that is still kept holds the units, whatever ended the session (the comment above needsUnits in the store).
    facts = { started: true, paid: false };
    assert.equal(transaction(() => finishedOrUnpaid(jobId)), false);
    facts = unpaid;
  }
  interrupt(db);
  transaction(() => {
    sessionState({ jobId });
    if (!restart) {
      assert.equal(finishedOrUnpaid(jobId), true);
      db.prepare('INSERT INTO kit_payment_transactions VALUES (?, ?, ?)').run(order.bodyHash, jobId, wireOperationId({ ...order, path: PATHS.payments }));
    }
    assert.equal(finishedOrUnpaid(jobId), false);
  });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM kit_payment_transactions WHERE jobId = ?').get(jobId).n, 1);
  // The ended session is saved, and it alone gives nothing back.
  assert.equal(db.prepare('SELECT state FROM kit_terminal_closures WHERE jobId = ?').get(jobId).state, 'finalised');
  store.close();
}

test('a payment transaction holds the units immediately and across restart', t => {
  for (const withReader of [false, true]) {
    const path = database(t);
    stop(path, paymentWrite, [withReader, false], 'INSERT ON kit_payment_transactions');
    stop(path, paymentWrite, [withReader, false]);
    paymentWrite(path, withReader, true, () => {});
  }
});
