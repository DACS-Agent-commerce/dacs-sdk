import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as paths, wireOperationBinding, wireOperationId, wireRequestHash } from '@kynesyslabs/dacs/wire';
import { loadRecoveryStart } from './helpers/seller-recovery-profile.mjs';

await loadRecoveryStart();
const { paymentReports, recordPaymentRefusal, requestNonceKey, startLateReport, recordLateRefusal } = await import('../src/dacs/refused-payment-reports.mjs');
const { createPurchaseCapacity } = await import('../src/dacs/seller-purchase-capacity.mjs');
const { createSellerTransportStore, sellerStoreInternals } = await import('../src/dacs/seller-transport-auth.mjs');
const { buyer, seller } = await import('./helpers/protocol-fixture.mjs');
const { buyerAdmission } = await import('./helpers/two-sided-order.mjs');
const { FIXTURE_PROFILE: profile } = await import('./helpers/wire-authority-fixture.mjs');

for (const twoSided of [false, true]) for (const state of ['new', 'recover']) {
  test(`${twoSided ? 'two-sided' : 'ordinary'} retired slot with an unproven claim and a ${state} reservation`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'retired-claim-'));
    mkdirSync(join(dir, 'transport'), { mode: 0o700 });
    const jobId = '01M5YKPJG0248H248H248H248H', path = paths.payments;
    const listingPin = { listingId: 'orders', version: 1, contentHash: sha256Hex('listing') };
    const order = { jobId, seller: seller.claim, buyer: buyer.claim, listingPin, agreementHash: sha256Hex('agreement'), profile };
    const operationId = wireOperationId({ ...order, path }), binding = wireOperationBinding(order);
    let time = 1, view = { state: 'none' }, store, db, capacity;
    const now = () => time;
    const open = () => {
      store?.close();
      store = createSellerTransportStore({ path: join(dir, 'transport/transport.sqlite'), now, maxJobs: 1,
        buyerAdmission: twoSided ? buyerAdmission : null,
        wireOperationView: target => target.jobId === jobId && target.path === path ? { ...view, closed: false } : { state: 'none' },
        contextSessionState: ({ jobId: id }) => id === jobId ? 'aborted-by-self' : null, retainsUnfinishedWork: () => false, retainsCommitmentWork: () => false,
        keepsPurchase: () => true, retainsOrder: () => true, holdsPayment: () => false });
      db = sellerStoreInternals(store).db;
      capacity = createPurchaseCapacity({ store, sessionState: sellerStoreInternals(store).sessionState, now });
    };
    t.after(() => { store?.close(); rmSync(dir, { recursive: true, force: true }); });
    open();
    const txHash = sha256Hex('first'), late = sha256Hex('second');
    const body = { txHash, payerPayingKey: buyer.claim };
    const payload = { ...order, version: '1', kind: 'request', method: 'POST', path, bodyHash: sha256Hex(canonicalize(body)),
      nonce: Buffer.alloc(24, 1).toString('base64url'), expiresAt: time + 30000 };
    const reserve = (p, paymentTx) => store.reservationAccounting.reserveAccounted({ payload: p, route: p.path,
      operationId: wireOperationId(p), paymentTx, keepProfile: profile, checked: { body, retainsCommitment: () => true,
        reserve: async () => ({ state: 'new', attempt: 0, operationId: wireOperationId(p), leaseUntil: time + 1000 }) } });
    const first = await reserve(payload, txHash);
    const key = requestNonceKey(payload);
    db.prepare('INSERT INTO kit_payment_attempts VALUES (?, ?, ?, ?, ?)').run(key, binding, 0, first.leaseUntil, 'test');
    view = { state: 'ended', binding, requestHash: wireRequestHash(payload), attempt: 0, superseded: 0 };
    const answer = { status: 'rejected', reason: 'demos-transfer-payee-mismatch' };
    recordPaymentRefusal(db, payload, 0, txHash, JSON.stringify(answer));
    db.prepare('INSERT INTO kit_payment_transactions VALUES (?, ?, ?)').run(late, jobId, operationId);
    const recordLate = () => {
      assert.equal(startLateReport(db, { jobId, txHash: late }, binding), true);
      recordLateRefusal(db, { jobId, txHash: late }, answer);
    };
    recordLate();
    const reports = paymentReports(db, { jobId, seller: seller.claim, binding, view });
    assert.equal(reports.reports.length, 2);
    const { transaction, closeUnpaidOrder, retireSlots } = sellerStoreInternals(store);
    transaction(() => {
      db.prepare("INSERT INTO kit_context_admissions VALUES (?, ?, 1, 'settled', 4, ?)").run(jobId, buyer.claim,
        canonicalize({ ...order, vetOperationId: twoSided ? sha256Hex('vet ' + jobId) : null,
          cleanup: { releasePending: false, holdCall: 'none', cause: null } }));
      capacity.allocateWithin({ jobId, seller: seller.claim, buyer: buyer.claim, listingPin });
    });
    time += 3600000;
    closeUnpaidOrder(() => ({ jobId, seller: seller.claim, proof: sha256Hex('unpaid proof'), proven: () => true, reports }));
    retireSlots(time, jobId, { capacity: true, jobs: [] });
    assert.equal(store.jobSlotReleased(jobId), true);
    // Keep both claims but only the first refusal. A later reservation has no refusal of its own.
    const saved = db.prepare('DELETE FROM kit_unpaid_reports WHERE tx = ? RETURNING *').get(late);
    db.prepare('DELETE FROM kit_late_payment_reports WHERE tx = ?').run(late);
    db.prepare(`INSERT INTO kit_reservations
      (key, buyer, jobId, operationId, route, class, requestHash, at, state, rev)
      VALUES (?, ?, ?, ?, ?, 'general', ?, ?, ?, 1)`).run(sha256Hex('later'), buyer.claim, jobId, operationId,
        path, sha256Hex('later request'), time, state);
    const next = () => reserve({ ...payload, jobId: '01M5YKPJG048H248H248H248H2', path: paths.proposals,
      nonce: Buffer.alloc(24, 2).toString('base64url'), expiresAt: time + 30000 }, null);
    for (const restart of [false, true]) {
      if (restart) open();
      assert.equal(sellerStoreInternals(store).orderKind(jobId), twoSided ? 'two-sided' : 'ordinary');
      for (let i = 0; i < 2; i++) assert.equal(store.jobSlotReleased(jobId), !twoSided);
      if (twoSided) await assert.rejects(next(), { code: 'peer_job_capacity' });
    }
    if (twoSided) {
      const { retiredReports } = await import('../src/dacs/unpaid-order-line.mjs');
      assert.equal(retiredReports(db, jobId, seller.claim), false);
      recordLate();
      assert.equal(store.jobSlotReleased(jobId), false);
      db.prepare('INSERT INTO kit_unpaid_reports VALUES (?, ?, ?, ?)').run(saved.key, jobId, late, saved.reason);
      open();
      assert.equal(retiredReports(db, jobId, seller.claim).reports.length, 2);
      assert.equal(store.jobSlotReleased(jobId), true);
    }
    assert.equal((await next()).state, 'new');
  });
}
