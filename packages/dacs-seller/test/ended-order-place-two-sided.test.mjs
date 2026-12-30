// When an ended order gives up its place: only when it is delivered, or when complete records prove that nothing was paid for it and
// nothing can still be. Real transport store and wire journal; `records` is what the seller's own records say of the order.
import test, { describe } from 'node:test';
import { spawnSync } from 'node:child_process';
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
  w.restart();
  assert.deepEqual(w.retired(), [JOB]);
  assert.equal(await w.next(), 'new', 'the delivered order gives up its place');
  assert.deepEqual(w.retired(), [JOB]);
});

test('a finalised order with effects keeps its place without a wire or order reader', async (t) => {
  const w = await earlierOrder(t, { wireOperationView: undefined, retainsOrder: undefined,
    retainsCommitmentWork: undefined, holdsPayment: undefined });
  w.answer(PROPOSALS);
  assert.equal(w.cleanup(), undefined);
  await assert.rejects(w.next(), KEPT);
});

test('a delivery record frees an ended order even with negative payment flags', async (t) => {
  const w = await orderWorld(t, { options: { readPaymentState: () => ({ started: false, paid: false }) } });
  assert.deepEqual(await w.report(), DELIVERED);
  w.end('settle-failed');
  w.restart();
  assert.deepEqual(w.retired(), [JOB]);
  assert.equal(await w.next(), 'new');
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

function bindEmptyOrder(f) {
  const store = sellerStoreInternals(f.store()), payload = f.payload();
  store.transaction(() => {
    store.keepPurchaseProfileWithin(JOB, payload.profile);
    store.db.prepare('INSERT INTO peer_jobs VALUES (?, ?)').run(JOB, JSON.stringify(payload));
  });
}

for (const [name, state] of [
  ['the session ends and the records prove that nothing was paid', ['settle', 'failed'].join('-')],
  ['a finalised session has a recorded delivery', 'finalised'],
]) test(`an empty binding with no effect, admission or hold gives its place back only once ${name}`, async (t) => {
  const reads = [];
  const delivery = state === 'finalised';
  let ended = false, proven = false;
  const f = await accountingFixture(t, { maxJobs: 1, retainsCommitmentWork: () => delivery || !proven,
    wireOperationView: ({ path }) => ({ state: 'none', delivered: path === PAYMENTS && delivery && proven }),
    contextSessionState: ({ jobId }) => { reads.push(jobId); return ended && jobId === JOB ? state : null; } });
  bindEmptyOrder(f);
  const cleanup = () => { const store = sellerStoreInternals(f.store()); store.transaction(() => store.retireSlotsWithin(f.now())); };
  cleanup();
  assert.ok(reads.includes(JOB), 'the session is read first');
  assert.deepEqual(f.jobRows().map(({ job }) => job), [JOB]);
  await assert.rejects(f.reserve(await f.admit(f.payload({ jobId: JOB2 }))), KEPT);
  ended = delivery;
  proven = !delivery;
  cleanup();
  assert.deepEqual(f.jobRows().map(({ job }) => job), [JOB]);
  f.reopen();
  await assert.rejects(f.reserve(await f.admit(f.payload({ jobId: JOB2 }))), KEPT);
  ended = true;
  proven = true;
  cleanup();
  assert.deepEqual(f.jobRows(), []);
  assert.equal((await f.reserve(await f.admit(f.payload({ jobId: JOB2 })))).state, 'new');
});

test('empty binding cleanup survives a process exit with each recorded proof', async (t) => {
  const f = await accountingFixture(t, { maxJobs: 1 });
  bindEmptyOrder(f);
  for (const proof of ['missing', 'delivered']) {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { createSellerTransportStore } from './helpers/bound-transport-store.mjs';
      import { sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
      const [, path, proof] = process.argv;
      const store = createSellerTransportStore({ path, maxJobs: 1, contextSessionState: () => 'finalised',
        wireOperationView: () => ({ state: 'none', delivered: proof === 'delivered' }) });
      const inside = sellerStoreInternals(store);
      inside.transaction(() => inside.retireSlotsWithin(Date.now()));
      process.kill(process.pid, 'SIGKILL');
    `, f.path, proof], { cwd: new URL('.', import.meta.url), encoding: 'utf8' });
    assert.equal(child.signal, 'SIGKILL', child.stderr);
    f.reopen();
    assert.deepEqual(f.jobRows().map(({ job }) => job), proof === 'missing' ? [JOB] : []);
  }
  assert.equal((await f.reserve(await f.admit(f.payload({ jobId: JOB2 })))).state, 'new');
});

describe('Delivery under the reported session state', () => {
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
});
