import './helpers/kit-guard-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize, generateCanonicalJobId, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as paths, TP1_APPROVED_IDENTITY_RECORD as identity, TP1_BASE_REVISION, TP1_PROFILE_ID } from '@kynesyslabs/dacs/wire';
import { sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import { checkSellerStart } from '../src/dacs/seller-start.mjs';
import { createSellerTransportStore } from './helpers/bound-transport-store.mjs';

// The order is an ordinary one. The start check reads two-sided orders only, so nothing in this order's rows stops the seller.
test('a transport-only retirement of an ordinary order keeps its released tuple and never stops the start', async t => {
  const root = mkdtempSync(join(tmpdir(), 'TEST-transport-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'transport'), { mode: 0o700 });
  const job = generateCanonicalJobId(), path = join(root, 'transport/transport.sqlite');
  const profile = { id: TP1_PROFILE_ID, revision: 'TP-1', base: TP1_BASE_REVISION,
    chainIdentity: identity.chainIdentity, pinVersion: identity.pinVersion };
  const seller = 'did:demos:agent:' + '2'.repeat(64), buyer = 'did:demos:agent:' + '1'.repeat(64);
  const pin = canonicalize({ listingId: 'test-order', version: 1, contentHash: sha256Hex('listing') });
  const store = createSellerTransportStore({ path, contextSessionState: () => 'finalised', keepsPurchase: () => true,
    wireOperationView: () => ({ state: 'none' }), retainsCommitmentWork: () => false, holdsPayment: () => false, retainsOrder: () => true });
  const { db, transaction, keepPurchaseProfileWithin, retireSlotsWithin } = sellerStoreInternals(store);
  try {
    transaction(() => {
      keepPurchaseProfileWithin(job, profile);
      db.prepare('INSERT INTO kit_job_holds VALUES (?, ?, ?, ?, 1)').run(job, buyer, seller, pin);
      db.prepare('INSERT INTO kit_job_owners VALUES (?, ?, ?, ?, ?, 0)').run(job, buyer, seller, pin, sha256Hex('old'));
      retireSlotsWithin(Date.now(), job);
    });
    assert.equal(db.prepare('SELECT job_retired FROM kit_slot_retirements WHERE job=?').get(job).job_retired, 1);
    assert.ok(db.prepare('SELECT job FROM kit_purchase_profiles WHERE job=?').get(job));
    assert.equal(db.prepare('SELECT state FROM kit_terminal_closures WHERE jobId=?').get(job).state, 'finalised');
    assert.equal(db.prepare('SELECT 1 FROM kit_unpaid_order_lines WHERE jobId=?').get(job), undefined);
  } finally { store.close(); }
  checkSellerStart(root);
  const again = createSellerTransportStore({ path });
  try {
    const { db } = sellerStoreInternals(again);
    const check = () => assert.deepEqual(checkSellerStart(root), new Set());
    const contradict = (change, restore) => {
      change();
      check();
      restore();
      check();
    };
    contradict(() => db.exec('UPDATE kit_job_owners SET closed=0'), () => db.exec('UPDATE kit_job_owners SET closed=1'));
    contradict(() => db.exec('DELETE FROM kit_terminal_closures'),
      () => db.prepare("INSERT INTO kit_terminal_closures VALUES (?, 'finalised', ?, 'cleanup')").run(job, Date.now()));
    contradict(() => db.exec("UPDATE kit_terminal_closures SET state='proposed'"),
      () => db.exec("UPDATE kit_terminal_closures SET state='finalised'"));
    contradict(() => db.prepare("INSERT INTO kit_payment_transactions VALUES ('transfer', ?, 'payment')").run(job),
      () => db.exec('DELETE FROM kit_payment_transactions'));
    contradict(() => db.prepare("INSERT INTO peer_jobs VALUES (?, '{}')").run(job), () => db.exec('DELETE FROM peer_jobs'));
    const cleanup = { releasePending: false, holdCall: 'settled', cause: null };
    db.prepare("INSERT INTO kit_context_admissions VALUES (?, ?, 1, 'settled', 1, ?)").run(job, buyer, JSON.stringify({ cleanup }));
    db.prepare("INSERT INTO kit_allocations VALUES (?, 'TEST-place', 'released', 1, '{}')").run(job);
    db.exec('CREATE TABLE delegated_command_requests (jobId TEXT, route TEXT)');
    check();
    const cases = [
      ['delegated payment', () => db.prepare('INSERT INTO delegated_command_requests VALUES (?, ?)').run(job, paths.payments),
        () => db.exec('DELETE FROM delegated_command_requests')],
      ['proposal reservation', () => db.prepare("INSERT INTO kit_reservations VALUES ('key', ?, ?, 'op', ?, NULL, 'general', 'hash', 1, 'new', NULL, 1)").run(buyer, job, paths.proposals),
        () => db.exec('DELETE FROM kit_reservations')],
      ['live allocation', () => db.exec("UPDATE kit_allocations SET state='live'"), () => db.exec("UPDATE kit_allocations SET state='released'")],
      ['unsettled context', () => db.exec("UPDATE kit_context_admissions SET state='pending'"), () => db.exec("UPDATE kit_context_admissions SET state='settled'")],
      ...[{ releasePending: true }, { holdCall: 'pending' }, { cause: 'pending' }].map(change => [
        'cleanup ' + Object.keys(change)[0], () => setCleanup({ ...cleanup, ...change }), () => setCleanup(cleanup),
      ]),
    ];
    function setCleanup(value) {
      db.prepare('UPDATE kit_context_admissions SET record=?').run(JSON.stringify({ cleanup: value }));
    }
    for (const [label, change, restore] of cases) await t.test(label, () => {
      change();
      try {
        for (let attempt = 0; attempt < 2; attempt++) check();
      } finally { restore(); }
      check();
      check();
    });
    db.exec("UPDATE kit_context_admissions SET state='aborted'");
    check();
    const next = generateCanonicalJobId(), reopened = sellerStoreInternals(again);
    reopened.transaction(() => reopened.keepPurchaseProfileWithin(next, profile));
    assert.ok(db.prepare('SELECT job FROM kit_purchase_profiles WHERE job=?').get(next));
    db.exec('DROP TABLE kit_unpaid_keys; DROP TABLE kit_unpaid_totals; DROP TABLE kit_unpaid_order_lines');
    check();
    assert.equal(db.prepare('SELECT job_retired FROM kit_slot_retirements WHERE job=?').get(job).job_retired, 1);
  } finally { again.close(); }
});
