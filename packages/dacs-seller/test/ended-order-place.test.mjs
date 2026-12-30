// When an ended order gives up its place: only when it is delivered, or when complete records prove that nothing was paid for it and
// nothing can still be. Real transport store and wire journal; `records` is what the seller's own records say of the order.
import test from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, completeWireEffect, inspectWireOperation } from '@kynesyslabs/dacs/wire';
import { createAbandonedPurchaseState } from '../src/dacs/abandoned-purchase.mjs';
import { DEFAULT_SELLER_MAX_JOBS } from '../src/dacs/seller-capacity-defaults.mjs';
import { createPurchaseCapacity, SLOT_UNITS } from '../src/dacs/seller-purchase-capacity.mjs';
import { createReservationCoordinator } from '../src/dacs/seller-reservation-accounting.mjs';
import { sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import { nativePaymentWorld } from './helpers/native-payment-wire-fixture.mjs';
import { accountingFixture, BUYER, CONTEXT, JOB, JOB2, PAYMENTS, PIN, PROPOSALS, SELLER, T0 } from './helpers/reservation-accounting-fixture.mjs';

const HOUR = 3_600_000;
const COMMITMENTS = '/dacs/v1/commitments';
const PAID_TX = sha256Hex('the transfer of the order');
const DELIVERED = { status: 200, text: '{"status":"payment-evidenced","delivery":{"status":"delivered"}}' };
const KEPT = { code: 'peer_job_capacity', status: 503 };
const fails = () => { throw new Error('TEST the record cannot be read'); };

/**
 * A store with room for one order, whose operator names `session.state` for JOB. JOB's proposal is answered and, unless `commit` is
 * false, its commitment too; `records` then says so. A test changes `records` to say something else, or a reader to fail.
 */
async function orderWorld(t, { commit = true, options = {} } = {}) {
  const session = { state: null }, records = { commitment: commit, payment: false, order: true };
  const read = (name) => () => (typeof records[name] === 'function' ? records[name]() : records[name]);
  const f = await accountingFixture(t, { maxJobs: 1, contextSessionState: ({ jobId }) => (jobId === JOB ? session.state : null),
    retainsCommitmentWork: read('commitment'), holdsPayment: read('payment'), retainsOrder: read('order'), ...options });
  const { agreementHash, listingPin, evidence } = await f.continuation(JOB);
  const step = async (path, retained) => f.reserve(await f.admit(f.payload({ path, agreementHash, listingPin }), retained));
  const answered = async (path) => completeWireEffect(f.journal, await step(path), { status: 200, text: '{"status":"done"}' });
  await answered(PROPOSALS);
  if (commit) await answered(COMMITMENTS);
  const internals = () => sellerStoreInternals(f.store());
  let deliveries = 0;
  return { f, session, records, step: path => step(path, evidence),
    deliveries: () => deliveries,
    /** Ends the order's session as `state`, with every window over. */
    end: (state) => { session.state = state; f.setTime(f.now() + 2 * HOUR); },
    /** The buyer sends an answered step again, which writes its stored answer into the accounting. */
    repeat: async (path) => (await step(path)).state,
    /** Another order asks for the place. */
    next: async () => (await f.reserve(await f.admit(f.payload({ jobId: JOB2 })))).state,
    /** The store opens again and clears what it can, as a restart does. */
    restart: () => { f.reopen(); internals().transaction(() => internals().retireSlotsWithin(f.now())); },
    retired: () => f.db.prepare('SELECT job FROM kit_slot_retirements WHERE job_retired = 1').all().map(({ job }) => job),
    /** The buyer reports the payment. The seller delivers unless the operation already has its answer, which it then gives again. */
    report: async ({ visible = true } = {}) => {
      const effect = await f.reserve(await f.payment(JOB, {}, PAID_TX));
      if (effect.state === 'completed') return effect.outcome;
      if (!visible) { completeWireEffect(f.journal, effect, null); return null; }
      deliveries++;
      completeWireEffect(f.journal, effect, DELIVERED);
      return DELIVERED;
    } };
}

test('the default reader returns the place of a delivered order after retention and keeps its completed answer', async t => {
  let state = () => null;
  const w = await orderWorld(t, { options: { contextSessionState: target => state(target), keepsPurchase: jobId => jobId === JOB } });
  state = createAbandonedPurchaseState({
    admissionRecord: jobId => jobId === JOB ? { jobId, state: 'settled', contextOutcome: 'success', admittedAt: T0 } : null,
    operationState: target => inspectWireOperation(w.f.journal, { ...target, seller: SELLER.claim }).state,
    retainsCommitmentWork: () => w.records.commitment, holdsPayment: () => w.records.payment, retainsOrder: () => w.records.order,
    agreementDeadline: () => T0 + HOUR, now: w.f.now,
  });
  assert.deepEqual(await w.report(), DELIVERED);
  w.records.payment = true;
  w.f.setTime(T0 + HOUR - 1);
  assert.equal(state({ jobId: JOB }), null);
  w.f.setTime(T0 + HOUR);
  assert.equal(state({ jobId: JOB }), 'finalised');
  w.restart();
  assert.deepEqual(w.retired(), [JOB]);
  assert.equal(await w.next(), 'new');
  assert.deepEqual(await w.report(), DELIVERED);
  assert.equal(w.deliveries(), 1);
});

for (const route of ['bundleRequest', 'bundleCountersignature']) {
  test(`a delivered order keeps its place while ${route} is open`, async t => {
    let state = () => null;
    const w = await orderWorld(t, { options: { contextSessionState: target => state(target) } });
    const { f } = w, path = DACS_SELLER_HTTP_PATHS[route];
    state = createAbandonedPurchaseState({
      admissionRecord: () => ({ state: 'settled', contextOutcome: 'success', admittedAt: T0 }),
      operationState: target => inspectWireOperation(f.journal, { ...target, seller: SELLER.claim }).state,
      retainsCommitmentWork: () => true, holdsPayment: () => w.records.payment, retainsOrder: () => true,
      agreementDeadline: () => T0 + HOUR, now: f.now,
    });
    assert.deepEqual(await w.report(), DELIVERED);
    w.records.payment = true;
    const attempt = await w.step(path);
    f.setTime(T0 + 2 * HOUR);
    w.restart();
    assert.equal(inspectWireOperation(f.journal, { seller: SELLER.claim, jobId: JOB, path }).state, 'pending');
    assert.deepEqual(w.retired(), []);
    await assert.rejects(w.next(), KEPT);
    completeWireEffect(f.journal, attempt, { status: 200, text: '{}' });
    w.restart();
    assert.deepEqual(w.retired(), [JOB]);
    assert.equal(await w.next(), 'new');
  });
}

test('an ended order with no proof that nothing was paid keeps its place, and with that proof gives it up', async (t) => {
  const kept = await orderWorld(t);
  kept.end('settle-failed');
  kept.restart();
  const retired = kept.retired(), own = await kept.report().catch(({ code }) => code);
  assert.deepEqual({ retired, own }, { retired: [], own: DELIVERED }, 'the order\'s next request is not refused context_job_closed');

  const unpaid = await orderWorld(t, { commit: false });
  unpaid.end('settle-failed');
  assert.equal(await unpaid.next(), 'new', 'the place is free for another order');
  assert.deepEqual(unpaid.retired(), [JOB]);
});

for (const [name, state, reportedBefore] of [
  ['a paid order whose first report found no transfer yet', 'settle-failed', true],
  ['a payment on the chain that is not yet reported', 'settle-failed', false],
  ['an order named finalised without a delivery', 'finalised', false],
  ['an order the other side ended', 'aborted-by-other', false],
]) test(`${name} keeps its place when another order needs it and at a restart, and is delivered once (${state})`, async (t) => {
  const w = await orderWorld(t);
  if (reportedBefore) assert.equal(await w.report({ visible: false }), null);
  w.end(state);
  const other = await w.next().catch(({ code }) => code);
  w.restart();
  assert.deepEqual({ other, retired: w.retired() }, { other: KEPT.code, retired: [] });

  assert.deepEqual(await w.report(), DELIVERED);
  assert.deepEqual(await w.report(), DELIVERED, 'a second report gets the same answer');
  assert.equal(w.deliveries(), 1);

  w.f.setTime(w.f.now() + 2 * HOUR);
  assert.equal(await w.next(), 'new', 'the delivered order gives up its place');
  assert.deepEqual(w.retired(), [JOB]);
});

for (const [name, change] of [
  ['a payment is held or recorded', { commitment: false, payment: true }],
  ['the commitment record cannot be read', { commitment: fails }],
  ['the payment record cannot be read', { commitment: false, payment: fails }],
  ['the order record cannot be read', { commitment: false, order: fails }],
  ['the commitment reader gives no answer', { commitment: undefined }],
  ['the payment reader gives no answer', { commitment: false, payment: undefined }],
  ['the order record is missing although its steps were answered', { commitment: false, order: false }],
]) test(`an ended order keeps its place while ${name}`, async (t) => {
  const w = await orderWorld(t);
  Object.assign(w.records, change);
  w.end('settle-failed');
  await assert.rejects(w.next(), KEPT);
  w.restart();
  assert.deepEqual(w.retired(), []);
});

test('a store that is given no reader of the order\'s records frees an ended order only once its payment is answered', async (t) => {
  const w = await orderWorld(t, { commit: false, options: { retainsCommitmentWork: undefined, holdsPayment: undefined, retainsOrder: undefined } });
  w.end('finalised');
  await assert.rejects(w.next(), KEPT);
  assert.deepEqual(await w.report(), DELIVERED);
  w.f.setTime(w.f.now() + 2 * HOUR);
  assert.equal(await w.next(), 'new');
});

test('an ended order that never had an answered step gives up its place, with or without a record of it', async (t) => {
  for (const order of [true, false]) {
    const session = { state: null };
    const f = await accountingFixture(t, { maxJobs: 1, contextSessionState: ({ jobId }) => (jobId === JOB ? session.state : null),
      retainsCommitmentWork: () => false, holdsPayment: () => false, retainsOrder: () => order });
    completeWireEffect(f.journal, await f.reserve(await f.admit()), null);
    session.state = 'aborted-by-self'; f.setTime(T0 + 2 * HOUR);
    assert.equal((await f.reserve(await f.admit(f.payload({ jobId: JOB2 })))).state, 'new', `record kept: ${order}`);
  }
});

test('an ended order admitted by the earlier admission table keeps its job and context places on the same terms', async (t) => {
  for (const commitment of [true, false]) {
    const f = await accountingFixture(t, { maxJobs: 1, maxContextRecords: 1, contextSessionState: ({ jobId }) => (jobId === JOB ? 'settle-failed' : null),
      retainsCommitmentWork: () => commitment, holdsPayment: () => false, retainsOrder: () => true });
    const effect = sha256Hex('earlier context effect');
    f.db.exec(`CREATE TABLE peer_context_admissions (job TEXT PRIMARY KEY, buyer TEXT NOT NULL, seller TEXT NOT NULL,
      listing_pin TEXT NOT NULL, scope_hash TEXT NOT NULL, effect TEXT NOT NULL, admitted_at INTEGER NOT NULL)`);
    f.db.prepare('INSERT INTO peer_context_admissions VALUES (?, ?, ?, ?, ?, ?, ?)').run(JOB, BUYER.claim, SELLER.claim, JSON.stringify(PIN), sha256Hex('scope'), effect, T0);
    f.db.prepare("INSERT INTO peer_effects VALUES (?, 'earlier', 'complete', 200, '{}')").run(effect);
    f.db.prepare('INSERT INTO peer_effect_jobs VALUES (?, ?)').run(effect, JOB);
    f.setTime(T0 + 2 * HOUR);
    const next = f.reserve(await f.admitContext(f.payload({ jobId: JOB2, path: CONTEXT })));
    if (commitment) await assert.rejects(next, KEPT);
    else assert.equal((await next).state, 'new');
    const freed = f.db.prepare('SELECT job, job_retired, context_retired FROM kit_slot_retirements').all();
    assert.deepEqual(freed, commitment ? [] : [{ job: JOB, job_retired: 1, context_retired: 1 }]);
  }
});

for (const commit of [false, true]) test(`a host whose operator names a session ended ${commit ? 'keeps the place of a committed order paid on the chain' : 'frees the place of an order that was never committed'}`, async (t) => {
  const ended = new Set();
  const w = await nativePaymentWorld(t, { contextSessionState: ({ jobId }) => (ended.has(jobId) ? 'settle-failed' : null) });
  const p = await w.purchase({ commit });
  if (commit) p.pay();
  ended.add(p.jobId);
  w.advance(2 * HOUR);
  await w.restart();
  assert.equal(w.closure(p), 'settle-failed', 'the store has read the session as ended');
  assert.equal(w.snapshot(p).releases, commit ? 0 : 1);
});

test('the payments route is the one whose answer shows the delivery', async (t) => {
  const w = await orderWorld(t), asked = [];
  w.f.reopen();
  w.records.commitment = () => { asked.push('commitment'); return true; };
  assert.deepEqual(await w.report(), DELIVERED);
  w.end('finalised');
  assert.equal(await w.next(), 'new');
  assert.deepEqual(asked, [], `an answered ${PAYMENTS} operation needs no other record`);
});

async function earlierOrder(t, readers) {
  const f = await accountingFixture(t, { maxJobs: 1, maxContextRecords: 1, contextSessionState: ({ jobId }) => (jobId === JOB ? 'finalised' : null),
    retainsCommitmentWork: () => false, holdsPayment: () => false, retainsOrder: () => false, ...readers });
  f.db.exec(`CREATE TABLE peer_context_admissions (job TEXT PRIMARY KEY, buyer TEXT NOT NULL, seller TEXT NOT NULL,
    listing_pin TEXT NOT NULL, scope_hash TEXT NOT NULL, effect TEXT NOT NULL, admitted_at INTEGER NOT NULL)`);
  const answer = (path) => {
    const effect = sha256Hex(path);
    f.db.prepare("INSERT INTO peer_effects VALUES (?, 'earlier', 'complete', 200, '{}')").run(effect);
    f.db.prepare('INSERT INTO peer_effect_jobs VALUES (?, ?)').run(effect, JOB);
    return effect;
  };
  f.db.prepare('INSERT INTO peer_context_admissions VALUES (?, ?, ?, ?, ?, ?, ?)').run(JOB, BUYER.claim, SELLER.claim, JSON.stringify(PIN), sha256Hex('scope'), answer(CONTEXT), T0);
  f.setTime(T0 + 2 * HOUR);
  const cleanup = () => {
    f.reopen();
    const store = sellerStoreInternals(f.store());
    store.transaction(() => store.retireSlotsWithin(f.now()));
    return f.db.prepare('SELECT job_retired, context_retired FROM kit_slot_retirements WHERE job = ?').get(JOB);
  };
  return { answer, cleanup, next: async () => (await f.reserve(await f.admitContext(f.payload({ jobId: JOB2, path: CONTEXT })))).state };
}

test('an earlier admission with a missing order record keeps both places for any answered purchase step', async (t) => {
  for (const path of [PROPOSALS, COMMITMENTS, PAYMENTS]) {
    const w = await earlierOrder(t);
    w.answer(path);
    assert.equal(w.cleanup(), undefined, path);
    await assert.rejects(w.next(), KEPT);
  }
  const contextOnly = await earlierOrder(t);
  assert.deepEqual(contextOnly.cleanup(), { job_retired: 1, context_retired: 1 });
  assert.equal(await contextOnly.next(), 'new');
});

test('an earlier payment with a finished delivery gives both places back without a wire answer', async (t) => {
  let delivered = false;
  const w = await earlierOrder(t, { retainsOrder: () => true, retainsCommitmentWork: () => true, holdsPayment: () => true,
    wireOperationView: ({ path }) => ({ state: 'none', delivered: path === PAYMENTS && delivered }) });
  w.answer(PAYMENTS);
  assert.equal(w.cleanup(), undefined);
  await assert.rejects(w.next(), KEPT);
  delivered = true;
  assert.deepEqual(w.cleanup(), { job_retired: 1, context_retired: 1 });
  assert.equal(await w.next(), 'new');
});

test('an ended order with an unreadable operation state keeps its place beside a stored proposal', async (t) => {
  const w = await orderWorld(t, { commit: false, options: { wireOperationView: ({ path }) => (path === PROPOSALS ? { state: 'completed' } : {}) } });
  w.end('finalised');
  await assert.rejects(w.next(), KEPT);
  w.restart();
  assert.deepEqual(w.retired(), []);
});

test('an empty binding with no effect, admission or hold gives its place back without observing a session', async (t) => {
  const reads = [];
  const f = await accountingFixture(t, { maxJobs: 1, contextSessionState: ({ jobId }) => { reads.push(jobId); return null; } });
  f.db.prepare('INSERT INTO peer_jobs VALUES (?, ?)').run(JOB, JSON.stringify(f.payload()));
  const store = sellerStoreInternals(f.store());
  store.transaction(() => store.retireSlotsWithin(f.now()));
  assert.deepEqual(reads, []);
  assert.deepEqual(f.jobRows(), []);
  assert.equal((await f.reserve(await f.admit(f.payload({ jobId: JOB2 })))).state, 'new');
});

test('a completed signature step beside a missing order keeps the place until the seller can verify the order', async (t) => {
  let known = false, closed = false;
  const w = await earlierOrder(t, { retainsOrder: () => known,
    wireOperationView: ({ path }) => (path === '/dacs/v1/commitments/signature' ? { state: 'completed', closed } : { state: 'none' }) });
  await assert.rejects(w.next(), KEPT);
  known = true;
  await assert.rejects(w.next(), KEPT, 'the seller\'s record shows no commitment beside its own answer');
  closed = true;
  await assert.rejects(w.next(), KEPT, 'no reader of the unpaid proof is bound');
});

test('an ended order with an answered commitment and no commitment in the seller\'s record keeps its place until its proof is saved, and is delivered', async (t) => {
  const w = await orderWorld(t);
  w.records.commitment = false;
  w.end('settle-failed');
  await assert.rejects(w.next(), KEPT);
  w.restart();
  assert.deepEqual(w.retired(), []);
  assert.deepEqual(await w.report(), DELIVERED);
  assert.equal(w.deliveries(), 1);
});

test('a store without a journal reader keeps the place of an ended order whose commitment was answered', async (t) => {
  for (const commit of [true, false]) {
    const w = await orderWorld(t, { commit, options: { wireOperationView: () => null } });
    for (const path of commit ? [PROPOSALS, COMMITMENTS] : [PROPOSALS]) assert.equal(await w.repeat(path), 'completed');
    w.records.commitment = false;
    w.end('settle-failed');
    if (commit) await assert.rejects(w.next(), KEPT);
    else assert.equal(await w.next(), 'new');
  }
});

test('the admission table counts retained routes and the free units for each purchase configuration', async (t) => {
  const admission = readFileSync(new URL('../ADMISSION.md', import.meta.url), 'utf8');
  // The order ends with a verified delivery.
  let ended = false;
  const f = await accountingFixture(t, { leaveCapacityToTest: true, retainsCommitmentWork: () => true,
    wireOperationView: (target) => ({ ...inspectWireOperation(f.journal, target), delivered: ended && target.path === PAYMENTS }),
    contextSessionState: () => (ended ? 'finalised' : null) });
  const capacity = (commitOnSignature, maxRecords) => createPurchaseCapacity({ store: f.store(), now: f.now, maxRecords,
    sessionState: sellerStoreInternals(f.store()).sessionState, commitOnSignature });
  const initial = capacity(false);
  assert.deepEqual([DEFAULT_SELLER_MAX_JOBS, sellerStoreInternals(f.store()).limits.maxContextRecords, initial.capacityReport().maxRecords, SLOT_UNITS],
    [10000, 10000, 10000, 17]);
  const context = await f.admitContext();
  sellerStoreInternals(f.store()).transaction(() => initial.allocateWithin(context.payload));
  for (const step of [context, await f.admit(), await f.admit(f.payload({ path: COMMITMENTS }))]) {
    completeWireEffect(f.journal, await f.reserve(step), { status: 200, text: '{}' });
  }
  ended = true;
  f.setTime(f.now() + 2 * HOUR);
  initial.releaseTerminalAllocations();
  assert.equal(initial.capacityReport().allotted, 0);
  for (const [enabled, needed] of [[false, 68], [true, 85]]) {
    for (const free of [needed - 1, needed]) {
      f.reopen();
      const { used, allotment, ready } = capacity(enabled, 3 + free).capacityReport();
      assert.deepEqual([used, allotment, ready], [3, needed, free === needed]);
      assert.ok(admission.includes(`| \`${enabled}\` | ${used} | ${allotment} |`));
    }
  }
});

for (const [name, commitment, delivered, state, commitments = { state: 'none' }] of [
  ['a commitment and no delivery keeps', () => true, false, 'live'],
  ['a commitment record that cannot be read keeps', fails, false, 'live'],
  ['a commitment reader that gives no answer keeps', () => undefined, false, 'live'],
  ['an answered commitment that the seller\'s record does not show keeps', () => false, false, 'live', { state: 'completed' }],
  ['a verified delivery gives back', () => true, true, 'released'],
  ['a closed commitment and no reader of its unpaid proof keeps', () => false, false, 'live', { state: 'completed', closed: true }],
]) test(`an ended order with ${name} its units, at every cleanup`, async (t) => {
  let ended = false;
  const f = await accountingFixture(t, { leaveCapacityToTest: true, contextSessionState: () => (ended ? 'settle-failed' : null), retainsCommitmentWork: commitment,
    wireOperationView: ({ path }) => (path === COMMITMENTS ? commitments : { state: 'none', delivered: path === PAYMENTS && delivered }) });
  const store = sellerStoreInternals(f.store()), capacity = createPurchaseCapacity({ store: f.store(), now: f.now, sessionState: store.sessionState });
  const context = await f.admitContext();
  store.transaction(() => capacity.allocateWithin(context.payload));
  await f.reserve(context);
  ended = true;
  for (const clean of [() => store.terminalSession(JOB), () => capacity.releaseTerminalAllocations()]) {
    clean();
    assert.equal(capacity.capacityReport().allocations[0].state, state);
  }
});

test('the coordinator requires the commitment to remain available after wire verification on a closed order', async (t) => {
  const f = await accountingFixture(t, { contextSessionState: () => 'finalised' });
  const input = await f.payment();
  const coordinator = createReservationCoordinator({ accounting: f.store().reservationAccounting, capacity: f.store().boundCapacity,
    inspectOperation: target => inspectWireOperation(f.journal, target) });
  const reserve = retained => coordinator.reserveCoordinated({ ...input, retainedWork: false, checked: {
    body: input.checked.body, reserve: () => input.checked.reserve(), retainsCommitment: () => retained } });
  await assert.rejects(reserve(false), { code: 'context_session_terminal', status: 409 });
  assert.deepEqual([f.rows(), f.nonces(), f.payments()], [[], [], []]);
  assert.equal((await reserve(true)).state, 'new');
});
