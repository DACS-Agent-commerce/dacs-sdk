// P11a1a: the signed read, proposal and commitment routes on `./wire`. Every request is opened and every answer signed by
// the wire; reservation accounting commits before the wire journal publishes each effect. The handler runs over a real transport store, a bound TP1
// profile and a counting stub agent; the buyer signs with `signWireRequest` (helpers/wire-buyer.mjs).
//
// Journal-opening cases need a runner where `/` is root-owned (K5-J0).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import 'better-sqlite3';
// Two-sided orders carry the private module profile. It is chosen before the SDK is loaded.
const privateProfile = new URL('../../../test/wire/privateProfile.mjs', import.meta.url).href;
await import(privateProfile);
const { canonicalize, contentHash } = await import('@kynesyslabs/dacs');
const { journalStore, reserveEffect } = await import('../../../dist/wire/journal.js');
const { completeWireEffect } = await import('@kynesyslabs/dacs/wire');
const { createAbandonedPurchaseState, operationStateForAbandonment, ABANDONED_PURCHASE_MS } = await import('../src/dacs/abandoned-purchase.mjs');
const { inspectWireOperation, wireOperationBinding, wireOperationId } = await import('@kynesyslabs/dacs/wire');
const { PROFILE_JOB_HELD_MESSAGE } = await import('../src/dacs/seller-saved-request.mjs');
const { NOW, buyer, seller } = await import('./helpers/protocol-fixture.mjs');
const { WIRE_ROUTE_PATHS } = await import('../src/dacs/seller-wire-requests.mjs');
const { sellerStoreInternals } = await import('../src/dacs/seller-transport-auth.mjs');

const { PATHS, continuingWorld, PIN, derive, jobFor, identityBody, world, proposeJob } = await import('./helpers/wire-routes-world.mjs');
const { saveBuyerAdmission, sellerRecords, startTwoSidedOrder } = await import('./helpers/two-sided-order.mjs');
const { saveTwoSidedAdmission } = await import('./helpers/saved-two-sided-order.mjs');

// The buyer's key as a wire signer with all of its roles: another seller than the agent's.

/** A transport store over its own file that belongs to no seller yet, closed when the test ends. */

/** The authority reads a request makes before its agent runs: its last one is the final recheck before the reservation. */

// P11a1b: real durable continuation artifacts, counting effects and injected clocks.

const assertRefusedWithoutWork = async (w, path, work, code) => {
  const before = w.journalFiles(), calls = { ...w.agent.calls };
  const answer = await work();
  assert.equal(answer.body.error, code, `${path}: ${JSON.stringify(answer.body)}`);
  assert.deepEqual(w.journalFiles(), before, 'no journal change');
  assert.deepEqual(w.agent.calls, calls, 'no agent effects');
  return answer;
};

const orderOf = (w, jobId) => ({ jobId, buyer: buyer.claim, seller: seller.claim, listingPin: PIN, profile: w.buyerWire.binding.profile });

async function heldState(t, evidence, { twoSided = false, ...options }) {
  const w = await world(t, { ...options, readOnly: true });
  const { jobId, agreementHash, body } = await proposeJob(w, 'held-state');
  await w.agent.receiveProposal(body);
  if (twoSided) {
    // The order keeps the buyer's saved admission and has lost its profile.
    saveBuyerAdmission(w.handle.store, orderOf(w, jobId), NOW);
    assert.equal(sellerStoreInternals(w.handle.store).db.prepare('DELETE FROM kit_purchase_profiles WHERE job = ?').run(jobId).changes, 1);
  }
  const operation = wireOperationId({ seller: seller.claim, jobId, path: PATHS.payments });
  const source = `
    import Database from 'better-sqlite3';
    const [file, job, evidence, operation, route, buyer, seller, pin, agreement] = process.argv.slice(1);
    const db = new Database(file);
    db.transaction(() => {
      db.prepare('INSERT INTO kit_job_owners VALUES (?, ?, ?, ?, ?, 0)').run(job, buyer, seller, pin, agreement);
      if (evidence === 'claim') db.prepare('INSERT INTO kit_payment_transactions VALUES (?, ?, ?)').run('c'.repeat(64), job, operation);
      if (evidence === 'retired') db.prepare('INSERT INTO kit_slot_retirements VALUES (?, 1, 1, NULL)').run(job);
      if (evidence === 'reservation') {
        db.prepare('INSERT INTO kit_job_holds VALUES (?, ?, ?, ?, 0)').run(job, buyer, seller, pin);
        db.prepare('INSERT INTO kit_reservations VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 1, ?, NULL, 1)')
          .run(['test', 'row'].join('-'), buyer, job, operation, route, 'general', operation, 'reserving');
      }
    })();
    process.kill(process.pid, 'SIGKILL');`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', source, w.storePath, jobId, evidence, operation,
    PATHS.payments, buyer.claim, seller.claim, canonicalize(PIN), agreementHash]);
  assert.equal(child.signal, 'SIGKILL', child.stderr.toString());
  return { ...w, jobId, agreementHash, request: () => w.post(PATHS.state, identityBody(jobId, agreementHash), { jobId, agreementHash }) };
}

async function checkMissingProfile(w, held, unreadable = false) {
  for (const restart of [false, true]) {
    if (restart) w.reopen();
    const { db } = sellerStoreInternals(w.handle.store);
    if (unreadable) db.exec('CREATE TEMP TABLE kit_payment_transactions (unavailable)');
    const changes = () => db.prepare('SELECT total_changes() AS n').get().n;
    const error = held ? 'PROFILE-JOB-HELD' : 'tp1_purchase_profile_mismatch';
    const calls = w.signing.calls;
    if (held && !restart) {
      const before = changes();
      const first = await assertRefusedWithoutWork(w, PATHS.state, w.request, error);
      assert.deepEqual([first.status, first.signed, first.text], [503, false, JSON.stringify({ error, message: PROFILE_JOB_HELD_MESSAGE })]);
      assert.equal(changes(), before + 1);
      assert.equal(db.prepare('SELECT job FROM kit_profile_holds').get()?.job, w.jobId);
    }
    const writes = changes();
    const answer = await assertRefusedWithoutWork(w, PATHS.state, w.request, error);
    assert.equal(answer.status, held ? 503 : 500);
    assert.equal(answer.text, JSON.stringify({ error, message: held ? PROFILE_JOB_HELD_MESSAGE : error }));
    assert.equal(answer.signed, !held);
    if (held) assert.equal(w.handle.store.jobSlotReleased(w.jobId), false);
    if (held) assert.equal(w.signing.calls, calls);
    else await w.verified(answer);
    assert.equal(db.prepare('SELECT total_changes() AS n').get().n, writes);
  }
}

test('without a payment reader a matching payment binding still needs a kept profile', async t => {
  let binding;
  const w = await heldState(t, 'claim', { wireOperationView: () => ({ state: 'ended', binding }) });
  binding = wireOperationBinding({ buyer: buyer.claim, agreementHash: w.agreementHash, profile: w.buyerWire.binding.profile });
  await checkMissingProfile(w, false);
});

for (const [label, evidence, open, readPaymentState, unreadable, delivered] of [
  ['no payment reader', 'retired', false, null],
  ['proposal', 'none', false, () => ({})],
  ['reported payment without a claim or reservation', 'none', true, () => ({ started: true, paid: true })],
  ['retirement', 'retired', true, () => { throw new Error('unavailable'); }],
  ['payment reservation', 'reservation', true, () => ({})],
  ['payment claim', 'claim', true, () => ({ started: true, paid: true })],
  ['unreadable claim', 'none', true, () => ({}), true],
  ['delivery', 'claim', false, () => ({ started: true, paid: true }), false, true],
  ['confirmed nonpayment', 'claim', false, () => ({ started: false, paid: false })],
  ['an open payment of an ordinary order', 'claim', false, () => ({ started: true, paid: true })],
]) test('missing profile responses across restart with ' + label, async t => {
  // The orders with a sign of payment are two-sided. The others stay ordinary: only an ordinary order without its profile is not held.
  const w = await heldState(t, evidence, { twoSided: open || Boolean(delivered), readPaymentState,
    ...(delivered ? { wireOperationView: ({ path }) => path === PATHS.payments ? { state: 'completed', delivered: true } : { state: 'none' } } : {}) });
  if (delivered) w.state.session = ['final', 'ised'].join('');
  await checkMissingProfile(w, open, unreadable);
});

test('a held purchase records one diagnostic per job across repeated requests and restart', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'TEST-held-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { mock } from 'node:test';
    import { PATHS, PIN, world, proposeJob, identityBody } from "${new URL('./helpers/wire-routes-world.mjs', import.meta.url)}";
    import { NOW, buyer, seller } from "${new URL('./helpers/protocol-fixture.mjs', import.meta.url)}";
    import { saveBuyerAdmission } from "${new URL('./helpers/two-sided-order.mjs', import.meta.url)}";
    import { sellerStoreInternals } from "${new URL('../src/dacs/seller-transport-auth.mjs', import.meta.url)}";
    const w = await world({ after() {} }, { existingDirectory: process.argv[1], readOnly: true, readPaymentState: () => ({ started: true, paid: true }) });
    const lines = [];
    mock.method(fs, 'write', (fd, line, done) => { assert.equal(fd, 2); lines.push(line.trim()); done(); });
    for (const label of ['first', 'second']) {
      const { jobId, agreementHash, body } = await proposeJob(w, label);
      await w.agent.receiveProposal(body);
      // The order keeps the buyer's saved admission and has lost its profile.
      const { db } = sellerStoreInternals(w.handle.store);
      if (!db.prepare('SELECT 1 FROM kit_saved_requests WHERE job = ?').get(jobId)) {
        saveBuyerAdmission(w.handle.store, { jobId, buyer: buyer.claim, seller: seller.claim, listingPin: PIN, profile: w.buyerWire.binding.profile }, NOW);
        assert.equal(db.prepare('DELETE FROM kit_purchase_profiles WHERE job = ?').run(jobId).changes, 1);
      }
      for (let i = 0; i < 2; i++) {
        const answer = await w.post(PATHS.state, identityBody(jobId, agreementHash), { jobId, agreementHash });
        assert.deepEqual([answer.status, answer.body.error, answer.signed], [503, 'PROFILE-JOB-HELD', false]);
      }
    }
    assert.equal(w.signing.calls, 0);
    process.stdout.write(JSON.stringify(lines), () => process.kill(process.pid, 'SIGKILL'));`;
  const expected = ['first', 'second'].map(label => 'seller-profile-gate: ' + JSON.stringify({ code: 'PROFILE-JOB-HELD', jobId: jobFor(label) }));
  for (const lines of [expected, []]) {
    const child = spawnSync(process.execPath, ['--import', privateProfile, '--input-type=module', '-e', source, directory]);
    assert.equal(child.signal, 'SIGKILL', child.stderr.toString());
    assert.deepEqual(JSON.parse(child.stdout), lines);
  }
});

test('every wire route checks the payment evidence of a purchase without a kept profile', async t => {
  let paid = false, delivered = false;
  const w = await continuingWorld(t, { readPaymentState: () => ({ started: paid, paid }),
    wireOperationView: ({ path }) => delivered && path === PATHS.payments ? { state: 'completed', delivered: true } : { state: 'none' } });
  const { db, orderKind } = sellerStoreInternals(w.handle.store);
  assert.equal(new Set(WIRE_ROUTE_PATHS).size, 8);
  assert.equal(db.prepare('DELETE FROM kit_purchase_profiles WHERE job = ?').run(w.jobId).changes, 1);
  db.prepare('INSERT INTO kit_payment_transactions VALUES (?, ?, ?)').run(derive('reported'), w.jobId, wireOperationId({ seller: seller.claim, jobId: w.jobId, path: PATHS.payments }));
  paid = true;
  // A two-sided order is held until its end is proven, here by its delivery. An ordinary order is never held, even with its payment open.
  const mismatch = [500, 'tp1_purchase_profile_mismatch', true];
  for (const [kind, ended, status, error, signed] of [['two-sided', false, 503, 'PROFILE-JOB-HELD', false], ['ordinary', false, ...mismatch], ['two-sided', true, ...mismatch]]) {
    db.prepare('DELETE FROM kit_saved_requests WHERE job = ?').run(w.jobId);
    if (kind === 'two-sided') saveTwoSidedAdmission(db, w.jobId, buyer.claim, NOW);
    assert.equal(orderKind(w.jobId), kind);
    delivered = ended;
    w.state.session = ended ? ['final', 'ised'].join('') : null;
    for (const path of WIRE_ROUTE_PATHS) {
      const calls = w.signing.calls;
      const answer = await assertRefusedWithoutWork(w, path, () => w.request(path), error);
      assert.deepEqual([answer.status, answer.body.error, answer.signed], [status, error, signed], path);
      if (signed) await w.verified(answer);
      else assert.equal(w.signing.calls, calls);
    }
  }
});

// Without its profile a two-sided order is answered only once its end is proven, and that proof also gives its place back. Until then it is
// held (seller-wire-requests.mjs, admitWireRoute). An ordinary order's own completed answer needs no second proof.
const unpaidRecords = view => sellerRecords(() => ({ started: false, paid: false }), view);

test('a final payment answer alone cannot end an older two-sided proposal as abandoned', async t => {
  let observe = () => null;
  const records = unpaidRecords(target => inspectWireOperation(w.handle.wire.journal, target));
  const w = await world(t, { records: { ...records, contextSessionState: input => observe(input) } });
  const { store, wire, capacity } = w.handle;
  const port = sellerStoreInternals(store);
  const job = await proposeJob(w, 'abandonment');
  const order = orderOf(w, job.jobId);
  startTwoSidedOrder(store, order, NOW);
  port.transaction(() => capacity.allocateWithin(order));
  assert.equal((await job.post()).status, 200);
  const target = { jobId: job.jobId, seller: seller.claim, path: PATHS.payments };
  const effect = reserveEffect(journalStore(wire.journal), { ...target, key: contentHash({ target }),
    binding: contentHash(target), requestHash: contentHash({ jobId: job.jobId }) });
  completeWireEffect(wire.journal, effect, { status: 200, text: JSON.stringify({ status: 'delivered' }) });
  assert.equal(records.wireOperationView(target).state, 'completed');
  const start = port.db.prepare('SELECT record FROM kit_context_admissions WHERE jobId = ?').get(job.jobId);
  const deadline = NOW + 60_000;
  observe = createAbandonedPurchaseState({ ...records, now: w.clock, agreementDeadline: () => deadline,
    admissionRecord: () => JSON.parse(start.record),
    operationState: input => operationStateForAbandonment(input.path, records.wireOperationView({ ...input, seller: seller.claim })) });
  w.state.time = deadline + ABANDONED_PURCHASE_MS;
  assert.equal(port.orderKind(job.jobId), 'two-sided');
  assert.deepEqual(port.terminalSession(job.jobId, PATHS.payments), { terminal: false, state: null });
  assert.equal(port.db.prepare('SELECT state FROM kit_allocations WHERE jobId = ?').get(job.jobId).state, 'live');
});

for (const [label, closure, claim, readPaymentState, expected, kind = 'two-sided', released = false] of [
  ['aborted proposal without payment reader', ['aborted', 'by', 'self'].join('-'), false, null, 'replay', 'proven', true],
  ['aborted proposal without payment reader or seller records', ['aborted', 'by', 'self'].join('-'), false, null, 'held'],
  ['finalised payment with null session and without payment reader', ['final', 'ised'].join(''), true, null, 'replay', 'ordinary'],
  ['aborted proposal with payment reader on', ['aborted', 'by', 'self'].join('-'), false, () => ({ started: true, paid: true }), 'held'],
  ['finalised payment with null session and payment reader on', ['final', 'ised'].join(''), true, () => ({ started: true, paid: true }), 'held'],
  // A real retirement also removes the saved request, so this ordinary order's place is released.
  ['aborted proposal with its place released and payment reader on', ['aborted', 'by', 'self'].join('-'), false, () => ({ started: false, paid: false }), 'replay', 'ordinary', true],
]) test('completed proposal replay of a retired job without its tuple or job row: ' + label, async t => {
  let journal = null;
  const wireOperationView = target => (journal ? inspectWireOperation(journal, target) : null);
  const w = await world(t, { readPaymentState, ...(kind === 'proven' ? { records: unpaidRecords(wireOperationView) } : {}), wireOperationView });
  journal = w.handle.wire.journal;
  const job = await proposeJob(w, 'retired-replay');
  if (kind !== 'ordinary') startTwoSidedOrder(w.handle.store, orderOf(w, job.jobId), NOW);
  const first = await job.post();
  assert.equal(first.status, 200);
  assert.equal(w.agent.calls.proposals, 1);
  const paymentOp = wireOperationId({ seller: seller.claim, jobId: job.jobId, path: PATHS.payments });
  const txId = [derive('paid-tx').slice(0, 32), derive('paid-tx').slice(32)].join('');
  const retire = `
    import Database from 'better-sqlite3';
    const [file, jobId, closure, claim, txId, paymentOp, at, released] = process.argv.slice(1);
    const db = new Database(file);
    db.transaction(() => {
      db.prepare('INSERT INTO kit_slot_retirements VALUES (?, 1, 1, NULL)').run(jobId);
      db.prepare("INSERT INTO kit_terminal_closures VALUES (?, ?, ?, 'cleanup')").run(jobId, closure, Number(at));
      if (claim === '1') db.prepare('INSERT INTO kit_payment_transactions VALUES (?, ?, ?)').run(txId, jobId, paymentOp);
      db.prepare('DELETE FROM kit_purchase_profiles WHERE job = ?').run(jobId);
      db.prepare('DELETE FROM peer_jobs WHERE job = ?').run(jobId);
      if (released === '1') db.prepare('DELETE FROM kit_saved_requests WHERE job = ?').run(jobId);
    })();
    process.kill(process.pid, 'SIGKILL');`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', retire, w.storePath, job.jobId, closure, claim ? '1' : '0', txId, paymentOp, String(NOW), released && kind === 'ordinary' ? '1' : '0']);
  assert.equal(child.signal, 'SIGKILL', child.stderr.toString());
  for (const restart of [false, true]) {
    if (restart) { w.reopen(); journal = w.handle.wire.journal; }
    w.state.session = kind === 'proven' ? closure : null;
    assert.equal(w.handle.store.jobSlotReleased(job.jobId), released);
    const calls = w.signing.calls;
    const replay = await job.post();
    if (expected === 'replay') {
      assert.deepEqual([replay.status, replay.signed, replay.text], [200, true, first.text]);
      await w.verified(replay);
      assert.equal(w.agent.calls.proposals, 1);
      assert.equal(sellerStoreInternals(w.handle.store).slotReleasedForReplay(job.jobId), true);
    } else {
      assert.deepEqual([replay.status, replay.signed, replay.body.error], [503, false, 'PROFILE-JOB-HELD']);
      assert.equal(w.signing.calls, calls);
      // Without a payment reader this reads the retirement marker alone. The missing proof is what holds the order then.
      assert.equal(sellerStoreInternals(w.handle.store).slotReleasedForReplay(job.jobId), readPaymentState === null);
      assert.equal(w.agent.calls.proposals, 1);
    }
  }
});

/**
 * The final recheck in the deferred wire reservation, after accounting commits. `send` makes one request that expires
 * BARRIER_REQUEST_MS after the check starts; time passes at that request's last authority read before the reservation. One
 * millisecond short of the expiry it is answered, at the expiry it is refused `peer_expired`, and a withdrawn authority there
 * keeps its own code; both stay charged without publishing or reaching the agent.
 */



