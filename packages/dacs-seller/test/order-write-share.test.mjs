import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { canonicalize } from '@kynesyslabs/dacs';
import { createExactOperatorApproval, parsePolicyLedger, SELLER_POLICY_WINDOW_MS } from '../src/devnet-demo/operator-approval.mjs';
import { createSellerTransportStore, sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import { address, seller, buyer, pin, agreementHash, sourceBinding, artifactAuthority, JOBS, PAYMENT_TX_REF, deliveredHashFor, requestFor, T0 } from './helpers/d5-policy-fixtures.mjs';
import { FIXTURE_PROFILE, PUBLIC_PROFILE } from './helpers/wire-authority-fixture.mjs';
import { spendPaidWrites } from './helpers/paid-write-budget.mjs';

test('a saved two-sided payment waits at twelve writes across restart and an ordinary neighbor keeps its own policy', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'seller-order-share-'));
  const ledgerPath = join(directory, 'ledger.jsonl');
  let at = T0, store, approval;
  const now = () => at;
  const open = () => {
    store = createSellerTransportStore({ path: join(directory, 'transport.sqlite'), now });
    const policy = { address, seller, sourceBinding, artifactAuthority, listingPin: () => pin,
      purchaseProfile: store.challenges.purchaseProfile, paymentPhaseIndex: () => 2, deliveryPhaseIndex: () => 3,
      deliveredPayloadHash: deliveredHashFor, resolvePurchase: jobId => ({
        jobId, seller, buyer, listingPin: pin, sourceBinding, verifiedAgreementBinding: sourceBinding,
        agreementHash, amountOs: '1000000000', paymentObserved: true, paymentTxRef: PAYMENT_TX_REF, prePaymentOpen: false,
      }) };
    approval = createExactOperatorApproval({ evidencePath: ledgerPath, now, maxTotalOs: '50000000000', sellerApproval: { mode: 'policy' }, policy });
  };
  const close = async () => { await approval.stop(); store.close(); };
  open();
  t.after(async () => { await close(); rmSync(directory, { recursive: true, force: true }); });
  const sql = sellerStoreInternals(store).db.prepare('INSERT INTO kit_purchase_profiles VALUES (?, ?, ?)');
  sql.run(JOBS[4], canonicalize(FIXTURE_PROFILE), at);
  sql.run(JOBS[5], canonicalize(PUBLIC_PROFILE), at);
  await spendPaidWrites({ ledgerPath, clock: { now } }, 12);
  const waiting = requestFor({ job: JOBS[4], nonce: 112 });
  const signs = () => parsePolicyLedger(readFileSync(ledgerPath, 'utf8')).rows.filter(row => row.signAuthorized);
  const wait = async () => {
    const result = await approval.decide(waiting);
    assert.equal(result.outcome, 'refused');
    assert.equal(result.reason, 'hourly-write-limit');
    assert.equal(result.attemptId, null);
  };
  await wait();
  await wait();
  await close();
  open();
  await wait();
  assert.equal(signs().length, 12);
  const next = requestFor({ job: JOBS[5], nonce: 113 });
  assert.equal((await approval.decide(next)).outcome, 'approved');
  await approval.settle(next, 'spent');
  at += SELLER_POLICY_WINDOW_MS - 1;
  await wait();
  at++;
  assert.equal((await approval.decide(waiting)).outcome, 'approved');
  await approval.settle(waiting, 'spent');
  assert.equal(signs().filter(row => row.jobId === JOBS[4]).length, 1);
});

test('both shares enforce count and OS before any waiver, also with a full unpaid side', async () => {
  const { privateModule } = await import('./helpers/private-module.mjs');
  const { budgetRefusal, sellerApprovalSettings } = await privateModule(
    new URL('../src/devnet-demo/operator-approval.mjs', import.meta.url), ['budgetRefusal']);
  const limits = sellerApprovalSettings();
  const before = 'FinalityCommitmentRecord', after = 'Deliverable';
  const ask = (rows, artifactKind, totalOs, waived = null, profile = FIXTURE_PROFILE) =>
    budgetRefusal({ jobId: JOBS[4], totalOs, at: T0, limits, writes: 1, snapshot: { rows, attempts: new Map() },
      converting: { artifactKind }, waived, profile });
  const spent = (artifactKind, totalOs) => ({ policy: true, jobId: JOBS[0], artifactKind, totalOs,
    decision: 'approved', outcome: 'spent', completedAt: T0 });
  for (const kind of [before, after]) {
    const rows = Array.from({ length: 12 }, () => spent(kind, '1'));
    assert.equal(ask(rows, kind, '1'), 'hourly-write-limit');
    assert.equal(ask(rows, kind, '1', 'hourly-write-limit'), 'hourly-write-limit');
    assert.equal(ask(rows, kind, '1', null, PUBLIC_PROFILE), null);
    assert.equal(ask(rows, kind === before ? after : before, '1'), null);
    const small = sellerApprovalSettings({ mode: 'policy', maxWritesPerHour: 72, maxTotalOsPerHour: '1200000000000' });
    const full = Array.from({ length: 12 }, () => spent(kind, '50000000000'));
    assert.equal(budgetRefusal({ jobId: JOBS[4], totalOs: '1', at: T0, limits: small, writes: 1,
      snapshot: { rows: full, attempts: new Map() }, converting: { artifactKind: kind },
      waived: 'hourly-dem-limit', profile: FIXTURE_PROFILE }), 'hourly-dem-limit');
    assert.throws(() => ask([], kind, '1', null, { modules: null }));
  }
});
