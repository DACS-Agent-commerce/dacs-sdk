import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import { DACS_SELLER_HTTP_PATHS as paths, wireOperationBinding, wireOperationId } from '@kynesyslabs/dacs/wire';
import {
  ABSENT_IN_WINDOW, openLateReports, paymentReports, recordLateAbsence, recordLateRefusal, startLateReport,
} from '../src/dacs/refused-payment-reports.mjs';

function makeDb(t, profile = { id: 'tp1', modules: {} }) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE kit_purchase_profiles (job TEXT PRIMARY KEY, profile TEXT NOT NULL, kept_at INTEGER NOT NULL);
    CREATE TABLE kit_late_payment_reports (jobId TEXT NOT NULL, tx TEXT NOT NULL, binding TEXT NOT NULL, reason TEXT, PRIMARY KEY(jobId, tx));
    CREATE TABLE kit_payment_transactions (tx TEXT PRIMARY KEY, jobId TEXT NOT NULL, operationId TEXT NOT NULL);
    CREATE TABLE kit_reservations (key TEXT PRIMARY KEY, jobId TEXT NOT NULL, route TEXT NOT NULL, operationId TEXT NOT NULL, requestHash TEXT NOT NULL, state TEXT NOT NULL);
    CREATE TABLE kit_payment_attempts (key TEXT PRIMARY KEY, binding TEXT NOT NULL, attempt INTEGER NOT NULL);
    CREATE TABLE kit_reservation_results (key TEXT PRIMARY KEY, result TEXT NOT NULL);`);
  if (profile) db.prepare('INSERT INTO kit_purchase_profiles VALUES (?, ?, 0)').run('TEST-f3-job', JSON.stringify(profile));
  return db;
}

const jobId = 'TEST-f3-job';
const seller = 'demos:seller:TEST';
const buyer = 'demos:buyer:TEST';
const agreementHash = 'a'.repeat(64);
const binding = wireOperationBinding({ profile: { id: 'tp1' }, buyer, agreementHash });
const otherBinding = wireOperationBinding({ profile: { id: 'tp1' }, buyer: 'demos:buyer:OTHER', agreementHash });
const opId = wireOperationId({ jobId, seller, path: paths.payments });
const txAt = (n) => n.toString(16).padStart(64, '0');

test('open late reports that never land end with ABSENT_IN_WINDOW after the full time proof so the list does not fill up', (t) => {
  const db = makeDb(t);
  for (let i = 1; i <= 8; i++) {
    const txHash = txAt(i);
    assert.equal(startLateReport(db, { jobId, txHash }, binding), true);
    db.prepare('INSERT INTO kit_payment_transactions VALUES (?, ?, ?)').run(txHash, jobId, opId);
  }
  // At the cap of 8 open reports, a 9th is refused until the full time proof ends them.
  assert.equal(startLateReport(db, { jobId, txHash: txAt(9) }, binding), false);
  // Default paymentReports refuses while reason IS NULL.
  assert.equal(paymentReports(db, { jobId, seller, binding, view: { state: 'none' } }), false);
  // Full time proof inspects with allowOpenLate: true.
  const openView = paymentReports(db, { jobId, seller, binding, view: { state: 'none' }, allowOpenLate: true });
  assert.ok(openView && openView.reports.length === 8);
  const open = openLateReports(db, jobId, binding);
  assert.equal(open.length, 8);
  // Once the full time proof confirms absence, recordLateAbsence ends all 8 rows.
  assert.equal(recordLateAbsence(db, jobId, binding, open), 8);
  assert.deepEqual(openLateReports(db, jobId, binding), []);
  // Now default paymentReports (allowOpenLate: false) accepts the exact same reports shape.
  const finalView = paymentReports(db, { jobId, seller, binding, view: { state: 'none' } });
  assert.deepEqual(finalView, openView);
  // The list is no longer full.
  assert.equal(startLateReport(db, { jobId, txHash: txAt(9) }, binding), true);
});

test('refused and mismatched late reports are still refused without matching binding, claim, or confirmed rejection', (t) => {
  const db = makeDb(t);
  const txGood = txAt(1), txBadClaim = txAt(2), txRefused = txAt(3);
  assert.equal(startLateReport(db, { jobId, txHash: txGood }, binding), true);
  // recordLateRefusal must not accept ABSENT_IN_WINDOW as an intake rejection reason.
  recordLateRefusal(db, { jobId, txHash: txGood }, { status: 'rejected', reason: ABSENT_IN_WINDOW });
  assert.deepEqual(openLateReports(db, jobId, binding), [txGood]);
  // Missing claim row keeps paymentReports returning false even with allowOpenLate.
  assert.equal(paymentReports(db, { jobId, seller, binding, view: { state: 'none' }, allowOpenLate: true }), false);
  db.prepare('INSERT INTO kit_payment_transactions VALUES (?, ?, ?)').run(txGood, jobId, opId);
  // Wrong binding cannot be accepted or ended by recordLateAbsence.
  assert.equal(paymentReports(db, { jobId, seller, binding: otherBinding, view: { state: 'none' }, allowOpenLate: true }), false);
  assert.equal(recordLateAbsence(db, jobId, otherBinding, [txGood]), 0);
  assert.deepEqual(openLateReports(db, jobId, binding), [txGood]);
  // Wrong claim operationId is refused even with allowOpenLate.
  assert.equal(startLateReport(db, { jobId, txHash: txBadClaim }, binding), true);
  db.prepare('INSERT INTO kit_payment_transactions VALUES (?, ?, ?)').run(txBadClaim, jobId, 'f'.repeat(64));
  assert.equal(paymentReports(db, { jobId, seller, binding, view: { state: 'none' }, allowOpenLate: true }), false);
  // A confirmed-block refusal is never overwritten by recordLateAbsence.
  assert.equal(startLateReport(db, { jobId, txHash: txRefused }, binding), true);
  recordLateRefusal(db, { jobId, txHash: txRefused }, { status: 'rejected', reason: 'demos-transfer-payee-mismatch' });
  assert.equal(recordLateAbsence(db, jobId, binding, [txRefused]), 0);
  assert.equal(db.prepare('SELECT reason FROM kit_late_payment_reports WHERE tx = ?').get(txRefused).reason, 'demos-transfer-payee-mismatch');
});

test('an ordinary order is still held by a late report that never landed', (t) => {
  for (const profile of [{ id: 'tp1' }, null]) {
    const db = makeDb(t, profile), txHash = txAt(1), read = (allowOpenLate) => paymentReports(db, { jobId, seller, binding, view: { state: 'none' }, allowOpenLate });
    assert.equal(startLateReport(db, { jobId, txHash }, binding), true);
    db.prepare('INSERT INTO kit_payment_transactions VALUES (?, ?, ?)').run(txHash, jobId, opId);
    assert.equal(read(true), false);
    assert.equal(recordLateAbsence(db, jobId, binding, [txHash]), 1);
    assert.equal(read(true), false);
    assert.equal(read(false), false);
    // A transfer proven to be another order's still ends the wait, as before.
    db.prepare('UPDATE kit_late_payment_reports SET reason = ?').run('payment_belongs_to_another_order');
    assert.equal(read(false).reports.length, 1);
  }
});
