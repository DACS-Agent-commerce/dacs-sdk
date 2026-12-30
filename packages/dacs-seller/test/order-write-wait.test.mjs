import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { composeSellerApproval, createExactOperatorApproval, hourlyShare, parsePolicyLedger,
  sellerApprovalSettings, SELLER_POLICY_WINDOW_MS } from '../src/devnet-demo/operator-approval.mjs';
import { address, seller, buyer, pin, agreementHash, sourceBinding, artifactAuthority, JOBS, PAYMENT_TX_REF,
  deliveredHashFor, requestFor, confirmationFor, T0 } from './helpers/d5-policy-fixtures.mjs';
import { FIXTURE_PROFILE } from './helpers/wire-authority-fixture.mjs';
import { phaseOneReader } from './helpers/phase-one-seller-reader.mjs';

test('private minimum buys a whole purchase and an odd write and OS stay on the paid side', async () => {
  const { sellerApprovalSettings: privateSettings, sellerStartsPerHour } =
    await phaseOneReader('../../src/devnet-demo/operator-approval.mjs');
  const limits = { mode: 'policy', maxWritesPerHour: 6, maxWriteTotalOs: '50', maxTotalOsPerHour: '300' };
  for (const change of [{ maxWritesPerHour: 5 }, { maxTotalOsPerHour: '299' }]) {
    const input = { ...limits, ...change };
    assert.deepEqual(sellerApprovalSettings(input), input);
    assert.throws(() => privateSettings(input), /six writes per hour/);
  }
  assert.equal(sellerStartsPerHour(privateSettings(limits)), 1);
  assert.equal(sellerStartsPerHour(privateSettings()), 4);
  const odd = privateSettings({ ...limits, maxWritesPerHour: 7, maxTotalOsPerHour: '301' });
  assert.deepEqual(hourlyShare(odd, false), { writes: 3, totalOs: 150n });
  assert.deepEqual(hourlyShare(odd, true), { writes: 4, totalOs: 151n });
});

test('three unpaid approvals cannot take the paid half and a full paid buyer waits without a manual waiver', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'order-wait-'));
  const evidencePath = join(dir, 'ledger.jsonl');
  let at = T0, policy, approve, observed = false;
  const make = () => {
    policy = createExactOperatorApproval({ evidencePath, now: () => at, maxTotalOs: '50000000000',
      sellerApproval: { mode: 'policy', maxWritesPerHour: 6, maxTotalOsPerHour: '300000000000' },
      policy: { address, seller, sourceBinding, artifactAuthority, listingPin: () => pin, purchaseProfile: () => FIXTURE_PROFILE,
        paymentPhaseIndex: () => 2, deliveryPhaseIndex: () => 3, deliveredPayloadHash: deliveredHashFor,
        resolvePurchase: jobId => ({ jobId, seller, buyer, listingPin: pin, sourceBinding, verifiedAgreementBinding: sourceBinding,
          agreementHash, amountOs: '1000000000', paymentObserved: observed,
          paymentTxRef: observed ? PAYMENT_TX_REF : null, prePaymentOpen: !observed }) } });
    approve = composeSellerApproval({ mode: 'policy', policy, manual: () => assert.fail('share is not waivable') });
  };
  make();
  t.after(async () => { await policy.stop(); rmSync(dir, { recursive: true, force: true }); });
  const spend = async r => {
    assert.equal(await approve(r), true);
    assert.equal(await approve.confirm(confirmationFor(r)), true);
    await approve.settle(r, 'spent');
  };
  const wait = r => assert.rejects(approve(r), { code: 'operator_closing', detail: 'hourly-write-limit' });
  const commitment = i => requestFor({ artifactKind: 'FinalityCommitmentRecord', job: JOBS[i], nonce: i + 1 });
  for (let i = 0; i < 3; i++) await spend(commitment(i));
  await wait(commitment(3));
  const later = requestFor({ job: JOBS[4], nonce: 10 });
  assert.equal(await approve(later), false);
  observed = true;
  await spend(requestFor({ artifactKind: 'SettlementEvidence', phase: 'pay-dem', nonce: 5 }));
  await spend(requestFor({ artifactKind: 'Deliverable', nonce: 6 }));
  await spend(requestFor({ artifactKind: 'SettlementEvidence', nonce: 7 }));
  await wait(later);
  await policy.stop();
  make();
  await wait(later);
  at += SELLER_POLICY_WINDOW_MS;
  await spend(later);
  await spend(requestFor({ job: JOBS[5], nonce: 11 }));
  const { rows } = parsePolicyLedger(readFileSync(evidencePath, 'utf8'));
  assert.equal(rows.filter(row => row.signAuthorized && row.jobId === JOBS[4]).length, 1);
});
