import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize, contentHash, generateCanonicalJobId } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as paths } from '@kynesyslabs/dacs/wire';
import { createOrderProof } from '../src/dacs/abandoned-purchase.mjs';
import { createPurchaseCapacity } from '../src/dacs/seller-purchase-capacity.mjs';
import { createSellerTransportStore, sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';

const listingPin = { listingId: 'listing', version: 1, contentHash: contentHash({ listingId: 'listing' }) };
const readPaymentState = () => ({ started: false, paid: false });
// `kind` marks the order: an ordinary order has no Vet operation, a two-sided one names it.
function fixture(t, options, kind = 'ordinary') {
  const root = mkdtempSync(join(tmpdir(), 'TEST-order-proof-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'transport'), { mode: 0o700 });
  const store = createSellerTransportStore({ path: join(root, 'transport/transport.sqlite'),
    contextSessionState: () => 'finalised', readPaymentState, ...options });
  t.after(() => store.close());
  const { db, transaction, sessionState, finishedOrUnpaid, orderKind } = sellerStoreInternals(store);
  const capacity = createPurchaseCapacity({ store, now: Date.now, sessionState });
  const jobId = generateCanonicalJobId();
  const allocation = transaction(() => capacity.allocateWithin({ jobId, seller: 'seller', buyer: 'buyer', listingPin }));
  if (kind !== 'ordinary') db.prepare("INSERT INTO kit_context_admissions VALUES (?, 'buyer', 1, 'settled', 1, ?)")
    .run(jobId, kind === 'two-sided' ? canonicalize({ jobId, vetOperationId: 'a'.repeat(64) }) : 'unreadable');
  assert.equal(orderKind(jobId), kind === 'unreadable' ? null : kind);
  const release = () => transaction(() => capacity.releaseAllWithin({ allocationId: allocation.allocationId, allocationRev: allocation.rev }));
  return { store, db, jobId, release, cleanup: () => capacity.releaseTerminalAllocations(), allocation, current: () => transaction(() => capacity.allocationWithin(jobId)),
    finished: () => transaction(() => finishedOrUnpaid(jobId)) };
}

test('completed wire payment alone holds the allocation until verified delivery', t => {
  const payment = { state: 'completed' };
  const w = fixture(t, { wireOperationView: ({ path }) => path === paths.payments ? payment : { state: 'none' },
    readPaymentState: () => ({ started: true, paid: true }) }, 'two-sided');
  for (const value of [undefined, false, null, 1, 'true']) {
    if (value !== undefined) payment.delivered = value;
    assert.equal(w.finished(), false);
    assert.equal(w.release(), 0);
    assert.deepEqual(w.current(), w.allocation);
  }
  payment.delivered = true;
  assert.equal(w.finished(), true);
  assert.ok(w.release() > 0);
  assert.equal(w.release(), 0);
  assert.equal(w.current().state, 'released');
});

for (const [label, proven, released, change = {}, state = 'refused', claim = false] of [
  ['an ended order with the full unpaid proof', true, true],
  ['an order whose session is still open', false, false, { contextSessionState: () => null }],
  ['no wire reader', false, true, { wireOperationView: () => null }],
  ['a payment that the seller recorded', false, true, { holdsPayment: () => true }],
  ['a paid order', false, true, { readPaymentState: () => ({ started: true, paid: true }) }],
  ['an unfinished report', false, true, {}, 'reserving'],
  ['a claimed transfer', false, true, {}, 'refused', true],
]) {
  const title = 'a refused payment report beside ' + label;
  test(title + (released ? ' returns the ordinary allocation' : ' keeps the ordinary allocation'), t => {
    const w = paymentReport(t, 'ordinary', change, state, claim);
    assert.equal(w.finished(), proven);
    w.cleanup();
    assert.equal(w.current().state, released ? 'released' : 'live');
  });
  test(title + ' frees nothing on a two-sided order', t => {
    const w = paymentReport(t, 'two-sided', change, state, claim);
    assert.equal(w.finished(), false);
    w.cleanup();
    assert.deepEqual(w.current(), w.allocation);
  });
}

function paymentReport(t, kind, change, state, claim) {
  const w = fixture(t, { contextSessionState: () => 'aborted-by-self', wireOperationView: () => ({ state: 'none' }),
    retainsCommitmentWork: () => false, holdsPayment: () => false, retainsOrder: () => true, ...change }, kind);
  const { db } = sellerStoreInternals(w.store);
  db.prepare('INSERT INTO kit_job_owners(job, buyer, seller, pin) VALUES (?, ?, ?, ?)').run(w.jobId, 'buyer', 'seller', canonicalize(listingPin));
  db.prepare('INSERT INTO kit_job_holds VALUES (?, ?, ?, ?, 0)').run(w.jobId, 'buyer', 'seller', canonicalize(listingPin));
  db.prepare('INSERT INTO kit_reservations VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 1, ?, NULL, 1)')
    .run('report', 'buyer', w.jobId, 'a'.repeat(64), paths.payments, 'general', 'a'.repeat(64), state);
  if (claim) db.prepare('INSERT INTO kit_payment_transactions VALUES (?, ?, ?)').run('c'.repeat(64), w.jobId, 'a'.repeat(64));
  return w;
}

test('a return after the final payment answer gives the place of an ordinary order back, and of no other order', t => {
  for (const [kind, freed] of [['ordinary', true], ['two-sided', false], ['unreadable', false]]) {
    const w = fixture(t, { contextSessionState: () => null, readPaymentState: () => ({ started: true, paid: true }),
      wireOperationView: ({ path }) => ({ state: path === paths.payments ? 'completed' : 'none' }) }, kind);
    w.cleanup();
    assert.deepEqual(w.current(), w.allocation, 'an open session keeps the place until the answer returns it');
    assert.equal(w.release() > 0, freed);
    assert.equal(w.current().state, freed ? 'released' : 'live');
  }
});

test('missing journal reader and no reservations cannot prove nonpayment', t => {
  const w = fixture(t, {}, 'two-sided');
  assert.equal(w.finished(), false);
  assert.equal(w.release(), 0);
  assert.deepEqual(w.current(), w.allocation);
});

test('a closure requiring a fresh journal check cannot substitute completed reservations', () => {
  const id = generateCanonicalJobId();
  let answer = null, ledgerReads = 0;
  const proof = createOrderProof({ sellerOf: () => 'seller', readPaymentState,
    hasPurchaseEffect: () => false, holdsPayment: () => false, retainsCommitmentWork: () => false,
    retainsOrder: () => true, ledgerEnded: () => { ledgerReads++; return true; },
    wireOperationView: () => answer });
  assert.equal(proof(id, true, { requireJournal: true }), null);
  assert.equal(ledgerReads, 0);
  answer = { state: 'none' };
  assert.deepEqual(proof(id, true, { requireJournal: true }), { unpaid: true });
  assert.equal(ledgerReads, 0);
});

test('a pending or unreadable payment blocks even a positive delivery flag', () => {
  for (const state of ['pending', 'unknown', undefined]) {
    const proof = createOrderProof({ sellerOf: () => 'seller', readPaymentState,
      wireOperationView: () => ({ state, delivered: true }) });
    assert.equal(proof(generateCanonicalJobId(), true), null);
  }
});

test('an exact allocation id and revision cannot return units while work remains open', t => {
  const w = fixture(t, { contextSessionState: () => null, wireOperationView: () => ({ state: 'pending' }) }, 'two-sided');
  assert.equal(w.release(), 0);
  assert.deepEqual(w.current(), w.allocation);
});

for (const [label, ended, released, { operator = true, twoSided = false, paid = false, answered = false } = {}] of [
  ['an ordinary order on the operator\'s own word', true, true],
  ['an ordinary order whose reader is not the operator\'s', false, true, { operator: false }],
  ['a two-sided order', false, false, { twoSided: true }],
  ['a paid ordinary order', false, true, { paid: true }],
  ['an ordinary order with an answered commitment', false, false, { answered: true }],
]) test(`after its closure is saved and the reader names nothing more, ${label} ${released ? 'gives back' : 'keeps'} its place`, t => {
  const session = { state: 'aborted-by-self' };
  let committed = true;
  const w = fixture(t, { operatorEndsSessions: operator, contextSessionState: () => session.state,
    wireOperationView: ({ path }) => ({ state: answered && path === paths.commitments ? 'completed' : 'none' }),
    retainsCommitmentWork: () => committed, holdsPayment: () => paid, retainsOrder: () => true }, twoSided ? 'two-sided' : 'ordinary');
  const { db, sessionState, paymentMayBeOpen } = sellerStoreInternals(w.store);
  db.prepare('INSERT INTO kit_job_owners(job, buyer, seller, pin) VALUES (?, ?, ?, ?)').run(w.jobId, 'buyer', 'seller', canonicalize(listingPin));

  assert.equal(sessionState({ jobId: w.jobId }), 'aborted-by-self');
  assert.deepEqual(w.current(), w.allocation, 'commitment work keeps the units when the closure is saved');
  committed = false; session.state = null;
  assert.equal(paymentMayBeOpen(w.jobId), !ended);
  w.cleanup();
  assert.equal(w.current().state, released ? 'released' : 'live');
});
