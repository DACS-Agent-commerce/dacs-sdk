import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as paths, completeWireEffect, inspectWireOperation, listWireNonceKeys,
  wireOperationBinding, wireOperationId, wireRequestHash } from '@kynesyslabs/dacs/wire';
import { paymentReports, recordPaymentRefusal } from '../src/dacs/refused-payment-reports.mjs';
import { transportOutcome } from '../src/dacs/seller-agent.mjs';
import { SELLER_EFFECT_ROUTES } from '../src/dacs/seller-effect-routes.mjs';
import { createPurchaseCapacity } from '../src/dacs/seller-purchase-capacity.mjs';
import { requestNonceKey } from '../src/dacs/seller-reservation-accounting.mjs';
import { createSellerTransportStore, sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import { createAccountingReconciler } from '../src/dacs/accounting-reconciliation.mjs';
import { wireAuthenticator } from '../src/dacs/seller-wire-requests.mjs';
import { lineRequests } from '../src/dacs/unpaid-order-line.mjs';
import { buyer, seller } from './helpers/protocol-fixture.mjs';
import { accountingFixture } from './helpers/reservation-accounting-fixture.mjs';
import { continuingWorld, HELD } from './helpers/wire-routes-world.mjs';
import { FIXTURE_PROFILE as profile } from './helpers/wire-authority-fixture.mjs';

// The codes of a rejected report, and whether the code proves from a confirmed block that the transfer can't pay the order.
const CODES = [
  ['demos-transfer-payee-mismatch', true], ['payment-amount-mismatch', true], ['payment_belongs_to_another_order', true],
  ...['payment-after-deadline', 'payment-before-finalized-commitment', 'demos-transfer-party-or-identity-mismatch', 'settlement-identity-replay',
    'settlement-authorization-scope-conflict', 'demos-transfer-failed', 'demos-transfer-invalid', 'demos-finality-invalid', 'payment-amount-invalid',
    'agreement-no finalized commitment for this job', 'agreement-pinned rail fail (TEST)', 'unsupported-or-malformed-agreement',
    'commitment-agreement-mismatch', 'listing-unknown-listing', 'listing-TEST', 'listing-at-commit-admission-mismatch',
    'payload-verification-producer-admission-unexpected', 'payload-verification-producer-admission-mismatch', 'agreement-listing-conformance-failed',
    'phase-is-not-supported-payment', 'phase-rail-mismatch', 'payout-binding-mismatch', 'rail-pinned rail fail (TEST)', 'rail-unknown rail',
    'unsupported-or-mismatched-rail', 'receipt-rail-kind-mismatch', 'payment-asset-mismatch', 'buyer-bundle-unknown identity bundle',
    'seller-bundle-unknown identity bundle', 'party-bundle-agreement-mismatch', 'payer-paying-key-not-in-bundle', 'payer-address-not-demos-bound',
    'payee-destination-binding-mismatch', 'an unknown code', ''].map(code => [code, false]),
];

test('a second refused report requires both answers, then a late claim uses a fresh nonce without reopening the order', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'report-retirement-'));
  const jobId = '01M5YKPJG0248H248H248H248H', path = paths.payments;
  const listingPin = { listingId: 'orders', version: 1, contentHash: sha256Hex('listing') };
  const order = { jobId, seller: seller.claim, buyer: buyer.claim, listingPin, agreementHash: sha256Hex('agreement'), profile };
  const operationId = wireOperationId({ ...order, path }), binding = wireOperationBinding(order);
  let view = { state: 'none' }, time = 1;
  const now = () => time;
  const store = createSellerTransportStore({ path: join(dir, 'store.sqlite'), now,
    wireOperationView: target => target.path === path ? { ...view, closed: false } : { state: 'none' },
    contextSessionState: () => 'aborted-by-self', retainsUnfinishedWork: () => false, retainsCommitmentWork: () => false,
    keepsPurchase: () => true, retainsOrder: () => true, holdsPayment: () => false });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const { db, sessionState, transaction, closeUnpaidOrder, retireSlots } = sellerStoreInternals(store);
  const capacity = createPurchaseCapacity({ store, sessionState, now });
  const reserve = async attempt => {
    const txHash = sha256Hex('transfer ' + attempt), body = { txHash, payerPayingKey: buyer.claim }, wireBody = canonicalize(body);
    const payload = { ...order, version: '1', kind: 'request', method: 'POST', path, bodyHash: sha256Hex(wireBody),
      nonce: Buffer.alloc(24, attempt).toString('base64url'), expiresAt: time + 30000 };
    const effect = { state: attempt ? 'recover' : 'new', attempt, operationId, leaseUntil: time + 1000 };
    const checked = { body, retainsCommitment: () => true, reserve: async () => effect };
    assert.deepEqual(await store.reservationAccounting.reserveAccounted({ payload, checked, route: path, operationId, paymentTx: txHash, keepProfile: profile }), effect);
    const key = requestNonceKey(payload);
    db.prepare('INSERT INTO kit_payment_attempts VALUES (?, ?, ?, ?, ?)').run(key, binding, attempt, effect.leaseUntil, 'test');
    view = { state: 'ended', binding, requestHash: wireRequestHash(payload), attempt, superseded: 0 };
    return { payload, txHash, wireBody, key };
  };
  const review = () => paymentReports(db, { jobId, seller: order.seller, binding, view });
  const first = await reserve(0);
  const answer = { status: 'rejected', reason: 'payment-amount-mismatch' };
  const request = { ...first.payload, route: path, wireBodyHash: first.payload.bodyHash, bodyHash: sha256Hex('command'), requestId: 'first' };
  db.exec('CREATE TABLE delegated_command_requests (jobId, route, state, status, text, envelope, wireBody, peerHeader, derivedHeader, requestId, bodyHash, wireBodyHash, nonce, pointer, resumedBy)');
  db.prepare("INSERT INTO delegated_command_requests VALUES (?, ?, 'completed', 200, ?, ?, ?, 'signed', 'derived', ?, ?, ?, ?, NULL, NULL)")
    .run(jobId, path, canonicalize({ request, result: { answer } }), canonicalize({ payload: first.payload }), first.wireBody,
      request.requestId, request.bodyHash, request.wireBodyHash, request.nonce);
  db.exec('SAVEPOINT altered');
  db.prepare('UPDATE delegated_command_requests SET text = ?').run(canonicalize({ request, result: { answer: { status: 'indeterminate', reason: 'unavailable' } } }));
  assert.equal(review(), false);
  db.exec('ROLLBACK TO altered; RELEASE altered');
  // One case for each code of the review of rows3-4, in both places that keep an answer. Saved by an earlier version or not,
  // only a proof that the transfer is another payment lets the order end.
  const saveDirect = db.prepare('INSERT INTO kit_reservation_results (key, result) VALUES (?, ?)');
  for (const [reason, proves] of CODES) {
    db.exec('SAVEPOINT code');
    db.prepare('UPDATE delegated_command_requests SET text = ?').run(canonicalize({ request, result: { answer: { status: 'rejected', reason } } }));
    assert.equal(Boolean(review()), proves, 'delegated ' + reason);
    db.exec('DELETE FROM delegated_command_requests');
    recordPaymentRefusal(db, first.payload, 0, first.txHash, JSON.stringify({ status: 'rejected', reason }));
    assert.equal(Boolean(review()), proves, 'direct ' + reason);
    db.exec('DELETE FROM kit_reservation_results');
    saveDirect.run(first.key, JSON.stringify({ kind: 'payment-refused', requestHash: wireRequestHash(first.payload), attempt: 0, txHash: first.txHash, reason }));
    assert.equal(Boolean(review()), proves, 'saved earlier ' + reason);
    db.exec('ROLLBACK TO code; RELEASE code');
  }
  const reports = review();
  assert.equal(reports.reports.length, 1);
  // The late path keeps only the claim of a second transfer. Any claim without its own proven rejection holds the order.
  db.exec('SAVEPOINT late');
  db.prepare('INSERT INTO kit_payment_transactions VALUES (?, ?, ?)').run(sha256Hex('late transfer'), jobId, operationId);
  assert.equal(review(), false);
  db.exec('ROLLBACK TO late; RELEASE late');
  const second = await reserve(1);
  recordPaymentRefusal(db, second.payload, 1, second.txHash, '{"status":"indeterminate","reason":"unavailable"}');
  assert.equal(review(), false);
  recordPaymentRefusal(db, second.payload, 1, second.txHash, JSON.stringify(answer));
  const both = review();
  assert.equal(both.reports.length, 2);
  transaction(() => {
    db.prepare("INSERT INTO kit_context_admissions VALUES (?, ?, 1, 'settled', 4, ?)").run(jobId, buyer.claim,
      canonicalize({ ...order, cleanup: { releasePending: false, holdCall: 'none', cause: null } }));
    capacity.allocateWithin({ jobId, seller: seller.claim, buyer: buyer.claim, listingPin });
  });
  time += 3600000;
  // Supply the proof reader at the transport boundary. An earlier review cannot retire the later attempt.
  const retire = saved => {
    closeUnpaidOrder(() => ({ jobId, seller: seller.claim, proof: sha256Hex('unpaid proof'), proven: () => true, reports: saved }));
    retireSlots(time, jobId, { capacity: true, jobs: [] });
  };
  retire(reports);
  assert.equal(store.jobSlotReleased(jobId), false);
  retire(both);
  assert.equal(store.jobSlotReleased(jobId), true);
  assert.equal(capacity.capacityReport().allocations[0].state, 'released');
  for (const { key, payload } of [first, second]) {
    assert.equal(lineRequests(db).get(key).requestHash, wireRequestHash(payload));
    assert.equal(store.reservationAccounting.reservedRequest(payload), true);
  }
  assert.deepEqual(db.prepare('SELECT * FROM kit_unpaid_reports ORDER BY key').all(), [first, second].map(({ key, txHash }) =>
    ({ key, jobId, tx: txHash, reason: answer.reason })).sort((a, b) => (a.key < b.key ? -1 : 1)), 'the line keeps why each report did not count');
  await reserve(2);
  assert.equal(db.prepare('SELECT count(*) FROM peer_jobs').pluck().get(), 0);
  assert.equal(db.prepare('SELECT count(*) FROM kit_payment_transactions').pluck().get(), 3);
  assert.equal(store.jobSlotReleased(jobId), true);
});

for (const answer of [
  { status: 'rejected', reason: 'payment-amount-mismatch' },
  { status: 'rejected', reason: 'payment-after-deadline' },
  HELD,
  { status: 'indeterminate', reason: 'unavailable' },
]) test(`direct payment finish saves only a proven rejection, once (${answer.status}, ${answer.reason})`, async t => {
  const w = await continuingWorld(t);
  const { wire, store } = w.handle, auth = wireAuthenticator(wire, w.agent);
  const path = paths.payments, body = w.bodyFor(path);
  const signed = await w.buyerWire.signRequest(path, body, { jobId: w.jobId, agreementHash: w.agreementHash });
  let request;
  await auth.open({ header: signed.header, method: 'POST', path, rawBody: Buffer.from(signed.text), body,
    onOpened: opened => { request = opened; } });
  const reservation = await auth.store.reserve(request);
  assert.equal(reservation.disposition, 'perform');
  const { db } = sellerStoreInternals(store);
  const results = () => db.prepare('SELECT key, result FROM kit_reservation_results').all()
    .map(({ key, result }) => ({ key, result: JSON.parse(result) }));
  assert.deepEqual(results(), []);

  const outcome = transportOutcome(path, { answer }, { retained: false });
  assert.equal(outcome.status, 200);
  assert.equal(outcome.retry, answer.status === 'held');
  assert.equal(outcome.noEffect, answer.status !== 'held');
  const text = JSON.stringify(outcome.value);
  const decision = SELLER_EFFECT_ROUTES[path].endAfter({ ...outcome, text }, { retained: 'none' });
  assert.equal(decision.kind, 'no-effect');
  const finish = () => auth.store.finish(reservation, outcome.status, text, { noEffect: outcome.noEffect, retry: outcome.retry, decision });
  finish();
  const view = inspectWireOperation(wire.journal, request);
  assert.equal(view.state, 'ended');
  assert.equal(view.requestHash, wireRequestHash(request));
  const expected = answer.reason === 'payment-amount-mismatch' ? [{ key: requestNonceKey(request), result: {
    kind: 'payment-refused', requestHash: view.requestHash, attempt: view.attempt, txHash: body.txHash, reason: answer.reason,
  } }] : [];
  assert.deepEqual(results(), expected);
  assert.throws(finish, { code: 'peer_reconciliation_conflict' });
  assert.deepEqual(results(), expected);
});

test('startup reconciles the payment nonce kept by a retired unpaid order', async t => {
  const f = await accountingFixture(t, { leaveCapacityToTest: true, contextSessionState: () => 'aborted-by-self',
    retainsCommitmentWork: () => false, keepsPurchase: () => true });
  const capacityFor = store => createPurchaseCapacity({ store, now: f.now, sessionState: sellerStoreInternals(store).sessionState });
  const capacity = capacityFor(f.store());
  const { db, transaction, closeUnpaidOrder, retireSlots } = sellerStoreInternals(f.store());
  const input = await f.payment(), { payload, paymentTx } = input;
  const { jobId, seller, buyer, listingPin, agreementHash, profile } = payload;
  const key = requestNonceKey(payload), binding = wireOperationBinding(payload);
  const effect = await f.reserve(input);
  assert.equal(effect.state, 'new');
  // The accounting fixture has no host lock to record the attempt holder.
  db.prepare('INSERT INTO kit_payment_attempts VALUES (?, ?, ?, ?, ?)').run(key, binding, effect.attempt, effect.leaseUntil, 'test');
  completeWireEffect(f.journal, effect, null);
  recordPaymentRefusal(db, payload, effect.attempt, paymentTx, '{"status":"rejected","reason":"demos-transfer-payee-mismatch"}');
  const inspectOperation = target => inspectWireOperation(f.journal, target);
  const view = inspectOperation(payload);
  assert.equal(view.state, 'ended');
  const reports = paymentReports(db, { jobId, seller, binding, view });
  assert.equal(reports.reports.length, 1);
  transaction(() => {
    db.prepare("INSERT INTO kit_context_admissions VALUES (?, ?, 1, 'settled', 4, ?)").run(jobId, buyer,
      canonicalize({ jobId, seller, buyer, listingPin, agreementHash, profile, cleanup: { releasePending: false, holdCall: 'none', cause: null } }));
    capacity.allocateWithin({ jobId, seller, buyer, listingPin });
  });
  f.setTime(f.now() + 3600000);
  closeUnpaidOrder(() => ({ jobId, seller, proof: sha256Hex('unpaid proof'), proven: () => true, reports }));
  retireSlots(f.now(), jobId, { capacity: true, jobs: [] });
  assert.equal(f.store().jobSlotReleased(jobId), true);
  f.reopen();
  const store = f.store(), restarted = capacityFor(store);
  const line = { jobId, key, operationId: wireOperationId(payload), requestHash: wireRequestHash(payload), state: 'new' };
  assert.deepEqual(f.rows(), []);
  assert.deepEqual(lineRequests(f.db).get(key), line);
  assert.deepEqual(listWireNonceKeys(f.journal), [{ key, binding, operationId: line.operationId, requestHash: line.requestHash }]);
  const reconciler = createAccountingReconciler({ store, capacity: restarted, journal: f.journal, inspectOperation });
  assert.deepEqual(await reconciler.reconcileStartup(), { ready: true, code: null, cause: null });
  assert.deepEqual(lineRequests(f.db).get(key), line);
  assert.equal(store.reservationAccounting.reservedRequest(payload), true);
  assert.equal(store.jobSlotReleased(jobId), true);
  // The order keeps its transaction claim. A damaged line holds this order alone and leaves the seller ready.
  const written = [], write = t.mock.method(process.stderr, 'write', chunk => { written.push(String(chunk)); return true; });
  f.db.prepare("UPDATE kit_unpaid_order_lines SET requests = '{' WHERE jobId = ?").run(jobId);
  assert.equal(f.db.prepare('SELECT count(*) FROM kit_payment_transactions WHERE jobId = ?').pluck().get(jobId), 1);
  const damaged = await reconciler.reconcileStartup();
  write.mock.restore();
  assert.deepEqual(damaged, { ready: true, code: null, cause: null });
  assert.equal(written.filter(text => text.includes(jobId) && text.includes('held')).length, 1);
});
