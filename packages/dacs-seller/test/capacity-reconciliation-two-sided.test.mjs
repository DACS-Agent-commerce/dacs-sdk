// Startup reconciliation of the accounting store with the real wire journal: a charge cut before, inside or after its journal steps,
// a slot whose operation completed before its return, a terminal purchase, and a journal whose nonce keys do not match the rows.
// The store, the purchase capacity, the reservation coordinator and the journal are real; a request is cut by failing its reserve step.
// The purchase is the card fixture: `maxRecords` 100, one allocation of four routes (68 units), the context slot already returned.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize, generateCanonicalJobId, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_DISCOVERY_PATH, DACS_SELLER_HTTP_PATHS as PATHS, completeWireEffect, inspectWireOperation, wireOperationBinding, wireRequestHash } from '@kynesyslabs/dacs/wire';
import { journalStore, reserveEffect } from '../../../dist/wire/journal.js';
import { createAccountingReconciler } from '../src/dacs/accounting-reconciliation.mjs';
import { createPurchaseCapacity } from '../src/dacs/seller-purchase-capacity.mjs';
import { createReservationCoordinator, requestNonceKey } from '../src/dacs/seller-reservation-accounting.mjs';
import { TERMINAL_CONTEXT_STATES, sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import { startSellerHost } from '../src/host.mjs';
import { KIT_TP1_VET_MODE } from './helpers/seller-vet-mode.mjs';
import { commitmentFixture, paymentEvidenceFor, withoutPaymentEvidence } from './helpers/commitment-fixture.mjs';
import { NOW, buyer, seller } from './helpers/protocol-fixture.mjs';
import { BUYER, JOB, JOB2, OTHER, PIN, SELLER, T0, accountingFixture } from './helpers/reservation-accounting-fixture.mjs';
import { hostAuthority } from './helpers/kit-wallet-session.mjs';
import { FIXTURE_ENDPOINT, wireBuyer } from './helpers/wire-buyer.mjs';
import { fetchAsHost, proxyListener } from './helpers/listener-host.mjs';

const MISMATCH = 'kit_journal_accounting_mismatch';
const CUTS = 17, PAST_LEASE_MS = 300001;
const OUTCOME = { status: 200, text: '{"disposition":"present"}' };
const cutError = new Error('TEST cut');
const hash = text => sha256Hex(String(text));
const labelOf = result => (result === null ? 'unclassified' : result.kind === 'not-published' ? 'not-published' : result.attempt === null ? result.effectState : `${result.effectState}/${result.attempt}`);

// The card fixture on real storage. `restart()` closes and reopens the store, builds the capacity on it (with a new `maxRecords` when
// given) and runs the reconciliation, as host startup does. `fillers` are completed accounting rows of other work that still count.
async function purchase(t, { maxRecords = 100, fillers = 33, commitOnSignature = false } = {}) {
  const control = { state: () => null }, f = await accountingFixture(t, { leaveCapacityToTest: true, contextSessionState: input => control.state(input) });
  const w = { f, control, limit: maxRecords, inspect: target => inspectWireOperation(f.journal, target) };
  w.build = () => {
    w.store = f.store(); w.internals = sellerStoreInternals(w.store);
    w.capacity = createPurchaseCapacity({ store: w.store, now: f.now, maxRecords: w.limit, commitOnSignature, sessionState: w.internals.sessionState });
    w.coordinator = createReservationCoordinator({ accounting: w.store.reservationAccounting, capacity: w.capacity, inspectOperation: target => w.inspect(target) });
    w.reconciler = createAccountingReconciler({ store: w.store, capacity: w.capacity, journal: f.journal, inspectOperation: target => w.inspect(target) });
  };
  w.restart = async (limit = w.limit) => { w.limit = limit; f.reopen(); w.build(); return w.reconciler.reconcileStartup(); };
  w.within = work => w.internals.transaction(work);
  // Completed accounting rows of other buyers' jobs, one job each so none is superseded by another: every one keeps counting against `maxRecords`.
  w.fill = count => {
    const { db } = f;
    const base = db.prepare('SELECT COUNT(*) AS n FROM kit_reservations').get().n;
    for (let n = 0; n < count; n++) {
      const jobId = generateCanonicalJobId({ timestamp: T0, entropy: Buffer.from(hash(`filler job ${base + n}`), 'hex').subarray(0, 10) });
      db.prepare('INSERT INTO kit_job_holds VALUES (?, ?, ?, ?, 0)').run(jobId, OTHER.claim, SELLER.claim, canonicalize(PIN));
      db.prepare(`INSERT INTO kit_reservations (key, buyer, jobId, operationId, route, allocationId, class, requestHash, at, state, rev)
        VALUES (?, ?, ?, ?, ?, NULL, 'general', ?, ?, 'completed', 2)`).run(hash(`filler ${base + n}`), OTHER.claim, jobId, hash('filler operation'), PATHS.proposals, hash('filler request'), T0);
    }
  };
  w.build();
  const held = w.within(() => w.capacity.allocateWithin({ jobId: JOB, buyer: BUYER.claim, seller: SELLER.claim, listingPin: PIN }));
  w.within(() => w.capacity.returnRouteSlotWithin({ allocationId: held.allocationId, allocationRev: held.rev, route: PATHS.context }));
  w.fill(fillers);
  return w;
}

// One request on `route`, charged through the coordinator and reserved in the real journal. `cut` stops it: 'accounting' before the journal
// is touched, 'nonce' after the nonce key with the attempt not published, 'attempt' after the attempt, and none runs it to its result.
async function request(w, route, cut = null, { retainedWork = true } = {}) {
  const payload = w.f.payload({ path: route }), op = w.f.args(payload);
  let effect = null;
  const checked = { ...op.checked, reserve: async () => {
    if (cut === 'accounting') throw cutError;
    effect = reserveEffect(journalStore(w.f.journal), { key: requestNonceKey(payload), binding: wireOperationBinding(payload), requestHash: wireRequestHash(payload), seller: payload.seller, jobId: payload.jobId, path: route });
    if (cut === 'nonce' || cut === 'attempt') throw cutError;
    return effect;
  } };
  const input = { ...op, checked, retainedWork };
  if (cut === null) return { payload, effect: await w.coordinator.reserveCoordinated(input) };
  await assert.rejects(w.coordinator.reserveCoordinated(input), cutError);
  if (cut === 'nonce') rmSync(join(w.f.journalDir, `o-${op.operationId}-0`));
  return { payload, effect };
}
const finish = (w, route, effect) => { completeWireEffect(w.f.journal, effect, OUTCOME); return giveBack(w, route); };
function giveBack(w, route) {
  w.within(() => { const held = w.capacity.allocationWithin(JOB); w.capacity.returnRouteSlotWithin({ allocationId: held.allocationId, allocationRev: held.rev, route }); });
}
const totals = w => { const { used, allotted, free } = w.capacity.capacityReport(); return { used, allotted, free }; };
const slot = (w, route) => w.capacity.capacityReport().allocations.find(allocation => allocation.jobId === JOB).slots[route];
const allocationId = w => w.capacity.capacityReport().allocations.find(allocation => allocation.jobId === JOB).allocationId;
const results = w => w.f.db.prepare('SELECT k.route, k.state, x.result FROM kit_reservations k LEFT JOIN kit_reservation_results x ON x.key = k.key WHERE k.state = ? ORDER BY k.rowid')
  .all('reserving').map(row => ({ route: row.route, label: labelOf(row.result === null ? null : JSON.parse(row.result)) }));
const labels = (w, route) => results(w).filter(row => row.route === route).map(row => row.label);
const fileBytes = w => new Map(readdirSync(w.f.journalDir).map(name => [name, readFileSync(join(w.f.journalDir, name)).toString('hex')]));
const nonceFiles = w => readdirSync(w.f.journalDir).filter(name => name.startsWith('k-'));
const reconciliationRow = w => w.f.db.prepare('SELECT * FROM kit_accounting_reconciliation').get();
// Two further restarts must change nothing: the counters, each slot, the files and the classifications.
async function assertStable(w, restarts = 2) {
  const before = { totals: totals(w), id: allocationId(w), results: results(w), files: fileBytes(w), allocations: JSON.stringify(w.capacity.capacityReport().allocations) };
  for (let n = 1; n <= restarts; n++) {
    assert.equal((await w.restart()).ready, true, `restart ${n}`);
    assert.deepEqual({ totals: totals(w), id: allocationId(w), results: results(w), files: fileBytes(w), allocations: JSON.stringify(w.capacity.capacityReport().allocations) }, before, `restart ${n}`);
  }
}
const CARD_START = { used: 33, allotted: 51, free: 16 };

test('a terminal purchase stays released after each restart and starts no new effect', async t => {
  const w = await purchase(t), id = allocationId(w);
  // The job hold identifies the seller whose journal proves that no attempt started.
  w.f.db.prepare('INSERT INTO kit_job_holds VALUES (?, ?, ?, ?, 1)').run(JOB, BUYER.claim, SELLER.claim, canonicalize(PIN));
  w.within(() => { const held = w.capacity.allocationWithin(JOB); w.capacity.releaseAllWithin({ allocationId: held.allocationId, allocationRev: held.rev }); });
  assert.deepEqual(totals(w), { used: 33, allotted: 0, free: 67 });
  await assertStable(w);
  const released = w.capacity.capacityReport().allocations.find(allocation => allocation.jobId === JOB);
  assert.equal(released.state, 'released'); assert.equal(released.allocationId, id);
  w.control.state = () => [...TERMINAL_CONTEXT_STATES][0];
  await assert.rejects(request(w, PATHS.proposals), { code: 'context_session_terminal' });
  assert.deepEqual(readdirSync(w.f.journalDir), []);
});

test('a payment that completed in the journal before the allocation was released releases the allocation once', async t => {
  const w = await purchase(t), { effect } = await request(w, PATHS.payments);
  completeWireEffect(w.f.journal, effect, { status: 200, text: '{"status":"payment-evidenced","delivery":{"status":"delivered"}}' });
  w.within(() => {
    const held = w.capacity.allocationWithin(JOB);
    assert.equal(w.capacity.releaseAllWithin({ allocationId: held.allocationId, allocationRev: held.rev }), 0, 'the session is still unknown');
  });
  assert.deepEqual(totals(w), { used: 34, allotted: 50, free: 16 });
  w.control.state = ({ jobId }) => jobId === JOB ? 'finalised' : null;
  assert.equal((await w.restart()).ready, true);
  const released = w.capacity.capacityReport().allocations[0];
  assert.equal(released.state, 'released'); assert.deepEqual(totals(w), { used: 34, allotted: 0, free: 66 });
  await assertStable(w);
});

// The state after each cut, then the same state after a first and a second restart, then the purchase continues.
const CUT_STATES = { accounting: ['not-published', 50], nonce: ['no-attempt', 50], attempt: ['new/0', 50] };

// ------------------------------------------------------------------ journal evidence that does not match

const plantNonce = (w, key, { operationId = hash('planted operation'), binding = hash('planted binding'), requestHash = hash('planted request') } = {}) =>
  writeFileSync(join(w.f.journalDir, `k-${key}`), canonicalize({ key, operationId, binding, requestHash }), { mode: 0o600 });

const manyKeys = (w, count, { as = 'matched' } = {}) => {
  const { db } = w.f;
  db.prepare('INSERT OR IGNORE INTO kit_job_holds VALUES (?, ?, ?, ?, 0)').run(JOB2, OTHER.claim, SELLER.claim, canonicalize(PIN));
  const base = db.prepare('SELECT COUNT(*) AS n FROM kit_reservations').get().n;
  for (let n = 0; n < count; n++) {
    const key = hash(`matched key ${base + n}`), operationId = hash('matched operation'), requestHash = hash('matched request');
    if (as === 'matched') db.prepare(`INSERT INTO kit_reservations (key, buyer, jobId, operationId, route, allocationId, class, requestHash, at, state, rev)
      VALUES (?, ?, ?, ?, ?, NULL, 'general', ?, ?, 'completed', 2)`).run(key, OTHER.claim, JOB2, operationId, PATHS.proposals, requestHash, T0);
    plantNonce(w, key, { operationId, requestHash, binding: hash('matched binding') });
  }
};

// ------------------------------------------------------------------ the exhausted slot

const filesSnapshot = w => new Map([...fileBytes(w)]);
const unchanged = (earlier, now) => { for (const [name, bytes] of earlier) assert.equal(now.get(name), bytes, `${name} is byte-identical`); };
// Alternating cuts on `route`: accounting before the journal call, then nonce key before the attempt, a restart after each, then two more.
async function exhaustSlot(w, route, base, { cuts = CUTS } = {}) {
  const id = allocationId(w), baseFiles = filesSnapshot(w), baseNonces = nonceFiles(w).length;
  let earlier = baseFiles;
  for (let i = 1; i <= cuts; i++) {
    await request(w, route, i % 2 === 1 ? 'accounting' : 'nonce');
    assert.equal((await w.restart()).ready, true, `cut ${i}`);
    assert.deepEqual(totals(w), { used: base.used + i, allotted: base.allotted - i, free: base.free }, `cut ${i}`);
    assert.equal(slot(w, route).spent, i, `cut ${i}`); assert.equal(allocationId(w), id);
    assert.deepEqual([labels(w, route).filter(label => label === 'not-published').length, labels(w, route).filter(label => label === 'no-attempt').length], [Math.ceil(i / 2), Math.floor(i / 2)], `cut ${i}`);
    assert.equal(nonceFiles(w).length - baseNonces, Math.floor(i / 2), `cut ${i}`);
    assert.equal([...fileBytes(w).keys()].filter(name => name.startsWith('o-')).length, [...baseFiles.keys()].filter(name => name.startsWith('o-')).length, `cut ${i} publishes no attempt`);
    unchanged(earlier, fileBytes(w)); earlier = filesSnapshot(w);
  }
  await w.restart(); await w.restart();
  return { id, baseFiles, baseNonces };
}
const newPurchase = w => () => w.within(() => w.capacity.allocateWithin({ jobId: generateCanonicalJobId({ timestamp: T0, entropy: Buffer.alloc(10, 7) }), buyer: BUYER.claim, seller: SELLER.claim, listingPin: PIN }));
const NOT_READY = { code: 'seller_not_ready' };

// A purchase whose proposals completed: one more row, and the proposals slot's unspent units returned.
async function afterProposals(t, options) {
  const w = await purchase(t, options), { effect } = await request(w, PATHS.proposals);
  finish(w, PATHS.proposals, effect);
  return w;
}

const HOUR_MS = 3_600_000;
const sweepJob = (w, jobId = JOB) => w.within(() => w.internals.retireSlotsWithin(w.f.now(), jobId));
