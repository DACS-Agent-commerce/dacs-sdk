import test from 'node:test';
import assert from 'node:assert/strict';

import { join } from 'node:path';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { completeWireEffect, inspectWireOperation, wireOperationBinding, wireOperationId } from '@kynesyslabs/dacs/wire';
import { sellerStoreInternals, SellerTransportError } from '../src/dacs/seller-transport-auth.mjs';

import { createReservationAccounting, createReservationCoordinator } from '../src/dacs/seller-reservation-accounting.mjs';
import { createSellerDurableState } from '../src/dacs/seller-durable-state.mjs';

import { accountingFixture, T0, JOB, JOB2, BUYER, SELLER, PIN, PAYMENTS, PAYMENT_TX, CONTEXT } from './helpers/reservation-accounting-fixture.mjs';
import { saveTwoSidedAdmission } from './helpers/saved-two-sided-order.mjs';
import { FIXTURE_PROFILE } from './helpers/wire-authority-fixture.mjs';

const refused = (code, status) => ({ code, ...(status === undefined ? {} : { status }) });

const claimCount = (f) => f.payments().length;

// A request admitted at `at` has expired by `at` plus this, so its accounting row can no longer stand for a live request.

// A read route takes no effect slot, so it shares a job with an old-path proposal.

// The retained context admission the old path wrote; its table exists only after a first admission commits.
const admitContextRecord = (f, jobId) => {
  f.db.exec(`CREATE TABLE peer_context_admissions (job TEXT PRIMARY KEY, buyer TEXT NOT NULL, seller TEXT NOT NULL,
    listing_pin TEXT NOT NULL, scope_hash TEXT NOT NULL, effect TEXT NOT NULL, admitted_at INTEGER NOT NULL)`);
  f.db.prepare('INSERT INTO peer_context_admissions VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(jobId, BUYER.claim, SELLER.claim, JSON.stringify(PIN), sha256Hex('context scope'), sha256Hex('context effect'), T0);
};
const contextPayload = (f, change = {}) => f.payload({ path: CONTEXT, agreementHash: sha256Hex('context scope'), ...change });

// A wrong binding that reaches the wire: the context start of a job, presented again with another scope hash. (A changed
// Agreement on a job that has its job row is refused by the store, before a row; see the job Agreement tests.)

test('P11b1-T10 one payment transaction for two jobs credits the first to claim it in either order and after restart; an inadmissible claim gains nothing', async t => {
  for (const jobs of [[JOB, JOB2], [JOB2, JOB]]) {
    const f = await accountingFixture(t, { transportSubdir: 'transport' });
    const durableDir = join(f.dir, 'seller');
    const config = { dir: durableDir, integritySigner: { claim: SELLER.claim, sign: SELLER.signBytes }, listingPin: PIN };
    let durable = await createSellerDurableState(config);
    t.after(() => durable.close());
    let intake = 0;
    for (const [index, jobId] of jobs.entries()) {
      const input = await f.payment(jobId, {}, sha256Hex('one payment transaction'));
      const effect = await f.reserve(input);
      assert.equal(effect.state, 'new'); intake++;
      assert.equal(await durable.withJob(jobId, () => durable.bindSettlement(input.paymentTx, jobId, { phaseIndex: 0, jobId, evidenceHash: sha256Hex(jobId) })), index === 0);
      if (index === 0) {
        // Correctly signed but not admitted against the host's own retained job.
        await assert.rejects(f.payment(jobs[1], { retained: { buyer: BUYER.claim, seller: SELLER.claim, jobId, agreementHash: input.payload.agreementHash } }), refused('peer_job_mismatch'));
        assert.equal(f.rows().length, 1); assert.equal(durable.settlementJob(input.paymentTx), jobId);
      }
      f.reopen(); durable.close(); durable = await createSellerDurableState(config);
    }
    assert.equal(intake, 2); assert.equal(f.rows().length, 2); assert.equal(f.nonces().length, 2); assert.equal(claimCount(f), 1);
    assert.equal(f.payments()[0].jobId, jobs[0]); assert.equal(durable.settlementJob(sha256Hex('one payment transaction')), jobs[0]);
    for (const jobId of jobs) assert.equal(await durable.withJob(jobId, () => durable.bindSettlement(sha256Hex('one payment transaction'), jobId)), jobId === jobs[0]);
  }
});

test('a fresh rival transfer on a closed delivered order is refused before retirement', async t => {
  let closed = false;
  const f = await accountingFixture(t, {
    contextSessionState: () => closed ? 'finalised' : null,
    wireOperationView: target => ({ ...inspectWireOperation(f.journal, target), delivered: closed }),
  });
  saveTwoSidedAdmission(f.db, JOB, BUYER.claim, T0);
  const first = await f.payment();
  completeWireEffect(f.journal, await f.reserve(first), { status: 200, text: '{"status":"delivered"}' });
  closed = true;
  f.db.prepare('UPDATE kit_job_owners SET closed = 1 WHERE job = ?').run(JOB);
  f.db.prepare("INSERT INTO kit_terminal_closures VALUES (?, 'finalised', ?, 'cleanup')").run(JOB, T0);
  assert.equal((await f.reserve(await f.payment())).state, 'completed');
  await assert.rejects(f.reserve(await f.payment(JOB, {}, sha256Hex('rival transfer'))), refused('payment_already_recorded', 409));
  assert.deepEqual(f.payments().map(row => row.tx), [first.paymentTx]);
  assert.equal(f.rows().length, 1);
  assert.equal(f.nonces().length, 1);
});

test('accounting-payment-tuple-commit-cuts', async t => {
  for (const table of ['kit_job_holds', 'kit_payment_transactions', 'kit_reservations', 'peer_jobs', 'kit_purchase_profiles']) {
    const f = await accountingFixture(t);
    f.db.exec(`CREATE TRIGGER cut_insert BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'TEST insert cut'); END`);
    await assert.rejects(f.reserve(f.args(f.payload({ path: PAYMENTS }))), /TEST insert cut/);
    f.reopen(); f.assertEmpty(); assert.equal(claimCount(f), 0);
  }
  // Deferred FK violation reaches COMMIT after all step-6 statements succeeded.
  const f = await accountingFixture(t);
  f.db.exec('CREATE TABLE commit_guard (job TEXT REFERENCES kit_purchase_profiles(job) DEFERRABLE INITIALLY DEFERRED)');
  await assert.rejects(f.reserve(f.args(f.payload({ path: PAYMENTS }), { checkCapacityWithin: ({ run }) => {
    run('INSERT INTO commit_guard VALUES (?)', 'TEST-missing-job'); return { class: 'general', allocationId: null };
  } })), /FOREIGN KEY constraint failed/);
  f.db.exec('DROP TABLE commit_guard');
  f.reopen(); f.assertEmpty(); assert.equal(claimCount(f), 0);
});

test('P11b1-T14 with maxJobs full and ready true, fresh-job refusals at steps 1–5 (job capacity, buyer rate, context records, the step-5 hook) and a failed commit each leave the tuple count unchanged, also after restart; an admitted new job keeps exactly one tuple in step 6; an absent keepProfile, on the context route as on the others, is refused before step 1 with no row, unit or file', async t => {
  for (const path of [CONTEXT, PAYMENTS]) {
    const f = await accountingFixture(t); f.setTime(NaN);
    await assert.rejects(f.reserve(f.args(f.payload({ path }), { keepProfile: undefined })), refused('tp1_purchase_profile_mismatch', 500));
    f.setTime(T0); f.reopen(); f.assertEmpty();
  }
  const checks = [
    { time: -1, code: 'peer_clock_invalid' },
    { sql: "CREATE TRIGGER no_tuple BEFORE INSERT ON kit_purchase_profiles BEGIN SELECT RAISE(ABORT, 'TEST tuple write failed'); END", code: /TEST tuple write failed/ },
    { hook: () => { throw new SellerTransportError('peer_store_capacity', 503); }, code: 'peer_store_capacity' },
  ];
  for (const check of checks) {
    const f = await accountingFixture(t);
    if (check.sql) f.db.exec(check.sql);
    if (check.time !== undefined) f.setTime(check.time);
    const input = f.args(undefined, { checkCapacityWithin: check.hook });
    await assert.rejects(f.reserve(input), typeof check.code === 'string' ? refused(check.code) : check.code);
    f.reopen(); f.assertEmpty();
  }
  const f = await accountingFixture(t, { maxJobs: 1, maxNoncesPerBuyerPerWindow: 1 });
  await f.reserve(f.args()); assert.equal(f.tuples(), 1);
  await assert.rejects(f.reserve(f.args(f.payload({ jobId: JOB2 }))), refused('peer_buyer_nonce_limit'));
  f.reopen(); assert.equal(f.tuples(), 1);
  f.setTime(T0 + 60000);
  await assert.rejects(f.reserve(f.args(f.payload({ jobId: JOB2 }))), refused('peer_job_capacity'));
  f.reopen(); assert.equal(f.tuples(), 1);
  const changed = { ...FIXTURE_PROFILE, pinVersion: 'TEST-other-pin' };
  await assert.rejects(f.reserve(f.args(undefined, { keepProfile: changed })), refused('tp1_purchase_profile_mismatch'));
  assert.equal(f.tuples(), 1); assert.equal(f.rows().length, 1);
  const context = await accountingFixture(t, { maxContextRecords: 1 });
  admitContextRecord(context, JOB2);
  await assert.rejects(context.reserve(context.args(contextPayload(context))), refused('peer_context_capacity'));
  context.reopen(); context.assertEmpty();
});

// One job identity rule for both paths: a job row fixes the job's Agreement, so another Agreement for the job is refused
// before any charge, unit, file or write.

// A `reserving` row is a retry only when the wire's own record holds the operation. Each start goes through the real wire.

// Expired polls and refusals stop counting toward capacity while their records remain durable.

test('a job without its saved profile replays its completed answer: an ordinary one on every route, as in Phase 0, a two-sided one for its payment only with its saved admission and the recorded transfer', async t => {
  const cases = [
    { closed: 0, retired: 1, hasTx: 0, route: '/dacs/v1/agreements/proposals' },
    { closed: 0, retired: 1, hasTx: 0, route: PAYMENTS },
    { closed: 0, retired: 1, hasTx: 1, route: '/dacs/v1/agreements/proposals' },
    { closed: 1, retired: 0, hasTx: 0, route: PAYMENTS },
    { closed: 1, retired: 1, hasTx: 0, route: '/dacs/v1/agreements/proposals' },
    { closed: 1, retired: 1, hasTx: 0, route: PAYMENTS },
    { closed: 1, retired: 1, hasTx: 1, route: '/dacs/v1/agreements/proposals' },
  ];
  // A two-sided order is known by its saved admission, or only by its request's own profile. For the latter nothing stands for the order.
  for (const [profile, admitted] of [[undefined, false], [FIXTURE_PROFILE, false], [undefined, true]]) for (const c of cases) {
    let view = null, reserveCalls = 0;
    const f = await accountingFixture(t, {
      contextSessionState: () => null,
      readPaymentState: () => ({ started: false, paid: true }),
      wireOperationView: target => target.path === c.route ? view : null,
    });
    const own = profile ? { profile } : {}, keep = profile ? { keepProfile: profile } : {};
    const p = f.payload({ path: c.route, ...own });
    const outcome = { status: 200, text: `{"saved":"${c.route}"}` };
    view = { state: 'completed', binding: wireOperationBinding(p), outcome };
    const { db, transaction } = sellerStoreInternals(f.store());
    if (admitted) saveTwoSidedAdmission(db, JOB, BUYER.claim, T0);
    const recordPayment = () => db.prepare('INSERT INTO kit_payment_transactions VALUES (?, ?, ?)')
      .run(PAYMENT_TX, JOB, wireOperationId({ ...p, path: PAYMENTS }));
    transaction(() => {
      db.prepare('INSERT INTO kit_job_owners (job, buyer, seller, pin, agreement_hash, closed) VALUES (?, ?, ?, ?, ?, ?)')
        .run(JOB, BUYER.claim, SELLER.claim, canonicalize(PIN), p.agreementHash, c.closed);
      db.prepare('INSERT INTO peer_jobs VALUES (?, ?)').run(JOB, canonicalize({
        jobId: JOB, buyer: BUYER.claim, seller: SELLER.claim, listingPin: PIN, agreementHash: p.agreementHash,
      }));
      if (c.retired) db.prepare('INSERT INTO kit_slot_retirements (job, job_retired, context_retired) VALUES (?, 1, 1)').run(JOB);
      if (c.hasTx) recordPayment();
    });
    const beforeRows = f.rows().length, beforeProfiles = db.prepare('SELECT COUNT(*) AS n FROM kit_purchase_profiles').get().n;
    const beforePeers = db.prepare('SELECT COUNT(*) AS n FROM peer_jobs').get().n;
    const request = f.args(p, {
      ...keep,
      checked: {
        reserve: async () => { reserveCalls++; return { state: 'completed', outcome }; },
        body: c.route === PAYMENTS ? { payerPayingKey: p.buyer, txHash: PAYMENT_TX } : {},
      },
    });
    if (!profile && !admitted && !c.retired) {
      await assert.rejects(f.reserve(request), refused('tp1_purchase_profile_mismatch', 500));
      assert.equal(f.rows().length, beforeRows);
      continue;
    }
    if ((profile || admitted) && c.route === PAYMENTS) {
      // Neither a saved answer nor its delivery identifies the transfer.
      const held = refused('PROFILE-JOB-HELD', 503), used = refused('peer_request_replayed', 409);
      const unproven = c.retired ? used : admitted ? refused('context_job_closed', 409) : held;
      await assert.rejects(f.reserve(request), unproven);
      db.prepare("INSERT INTO kit_terminal_closures VALUES (?, 'finalised', ?, 'cleanup')").run(JOB, T0);
      view.delivered = true;
      await assert.rejects(f.reserve(request), admitted ? used : unproven);
      assert.equal(reserveCalls, 0);
      assert.equal(f.rows().length, beforeRows);
      assert.equal(f.payments().length, 0);
      recordPayment();
      if (!admitted) { await assert.rejects(f.reserve(request), held); continue; }
    }
    const result = await f.reserve(request);
    assert.equal(result.state, 'completed', JSON.stringify(c));
    assert.deepEqual(result.outcome, outcome, JSON.stringify(c));
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM kit_purchase_profiles').get().n, beforeProfiles);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM peer_jobs').get().n, beforePeers);
    if (!c.retired) {
      assert.equal(reserveCalls, 0, JSON.stringify(c));
      assert.equal(f.rows().length, beforeRows, JSON.stringify(c));
    }
  }
  // An open two-sided job without its profile holds as 503 PROFILE-JOB-HELD; non-null profile mismatch still throws 500.
  const open = await accountingFixture(t, { contextSessionState: () => null, wireOperationView: () => null });
  const p = open.payload();
  const { db, transaction } = sellerStoreInternals(open.store());
  transaction(() => {
    db.prepare('INSERT INTO kit_job_owners (job, buyer, seller, pin, agreement_hash, closed) VALUES (?, ?, ?, ?, ?, 0)')
      .run(JOB, BUYER.claim, SELLER.claim, canonicalize(PIN), p.agreementHash);
    db.prepare('INSERT INTO peer_jobs VALUES (?, ?)').run(JOB, canonicalize({
      jobId: JOB, buyer: BUYER.claim, seller: SELLER.claim, listingPin: PIN, agreementHash: p.agreementHash,
    }));
  });
  await assert.rejects(open.reserve(open.args(open.payload({ profile: FIXTURE_PROFILE }), { keepProfile: FIXTURE_PROFILE })), refused('PROFILE-JOB-HELD', 503));
  // An ordinary order in the same store keeps the refusal of Phase 0.
  await assert.rejects(open.reserve(open.args(p)), refused('tp1_purchase_profile_mismatch', 500));
  db.prepare('INSERT INTO kit_purchase_profiles VALUES (?, ?, ?)').run(JOB, canonicalize({ ...FIXTURE_PROFILE, revision: 'TP-1' }), T0);
  await assert.rejects(open.reserve(open.args(open.payload())), refused('tp1_purchase_profile_mismatch', 500));
});

test('a repeated direct payment in a full store meets the limit first for an ordinary order, and its own earlier request for a two-sided one', async t => {
  for (const [twoSided, code, status] of [[false, 'peer_store_capacity', 503], [true, 'peer_request_replayed', 409]]) {
    const f = await accountingFixture(t, { maxRecords: 1 });
    const input = await f.payment(), wireBody = JSON.stringify({ payerPayingKey: BUYER.claim, txHash: input.paymentTx });
    const direct = { ...input, checked: { body: input.checked.body, wireBody, reserve: () => input.checked.reserve() } };
    assert.equal((await f.reserve(direct)).state, 'new');
    if (twoSided) saveTwoSidedAdmission(f.db, input.payload.jobId, BUYER.claim, f.now());
    await assert.rejects(f.reserve(direct), refused(code, status));
    assert.equal(f.rows().length, 1);
  }
});

test('a completed payment at capacity without an order reader is answered for an ordinary order and held for a two-sided one', async t => {
  const f = await accountingFixture(t), outcome = { status: 200, text: '{}' }, port = { ...sellerStoreInternals(f.store()) };
  delete port.orderKind;
  const unused = () => assert.fail('no ledger work');
  const accounting = createReservationAccounting({ store: { ...port, get: unused, run: unused, transaction: unused, ledger: {} }, now: f.now,
    limits: { maxRecords: 1, maxJobs: 1, maxContextRecords: 1, maxNoncesPerBuyerPerWindow: 1 } });
  const answer = profile => {
    const payload = f.payload({ path: PAYMENTS, ...(profile ? { profile } : {}) });
    const coordinator = createReservationCoordinator({ accounting, inspectOperation: () => ({ state: 'completed', binding: wireOperationBinding(payload), outcome }),
      capacity: { flushTerminalObservations() {}, recordExhaustion() {}, terminalSession: () => ({ terminal: false }), classify: () => ({ class: 'completed-at-capacity', outcome }) } });
    const input = f.args(payload, { keepProfile: payload.profile });
    return coordinator.reserveCoordinated({ ...input, checked: { ...input.checked, wireBody: '{}' }, retainedWork: false, answersCompletedAtCapacity: true });
  };
  assert.deepEqual(await answer(), { state: 'completed', outcome });
  await assert.rejects(answer(FIXTURE_PROFILE), refused('PROFILE-JOB-HELD', 503));
});
