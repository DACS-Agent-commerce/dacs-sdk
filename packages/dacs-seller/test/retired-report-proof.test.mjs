import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as paths, completeWireEffect, inspectWireOperation, listWireNonceKeys,
  wireOperationBinding, wireOperationId, wireRequestHash } from '@kynesyslabs/dacs/wire';
import { paymentReports, recordPaymentRefusal } from '../src/dacs/refused-payment-reports.mjs';
import { createPurchaseCapacity } from '../src/dacs/seller-purchase-capacity.mjs';
import { requestNonceKey } from '../src/dacs/seller-reservation-accounting.mjs';
import { createSellerTransportStore, sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import { createAccountingReconciler } from '../src/dacs/accounting-reconciliation.mjs';
import { lineRequests } from '../src/dacs/unpaid-order-line.mjs';
import { accountingFixture } from './helpers/reservation-accounting-fixture.mjs';

test('only the complete set of indexed refusals frees a retired payment across restart', async t => {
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
  const write = f.db.prepare('UPDATE kit_unpaid_reports SET reason = ? WHERE key = ?');
  for (const reason of ['unavailable', 'payment-after-deadline']) {
    write.run(reason, key);
    assert.equal(store.jobSlotReleased(jobId), false);
    assert.equal(store.jobSlotReleased(jobId), false);
    write.run('demos-transfer-payee-mismatch', key);
    assert.equal(store.jobSlotReleased(jobId), true);
  }
  f.db.prepare('DELETE FROM kit_unpaid_reports WHERE key = ?').run(key);
  f.reopen();
  assert.equal(f.store().jobSlotReleased(jobId), false);
});
