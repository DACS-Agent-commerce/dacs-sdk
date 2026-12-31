import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { policyHostWorld } from './helpers/seller-policy-host-world.mjs';
import { FIXTURE_PROFILE } from './helpers/wire-authority-fixture.mjs';
import { T0 } from './helpers/seller-node-wallet-world.mjs';
import { address, seller, buyer, pin, agreementHash, sourceBinding, artifactAuthority, JOBS, PAYMENT_TX_REF, deliveredHashFor, requestFor } from './helpers/d5-policy-fixtures.mjs';
import { createExactOperatorApproval, createSellerContextAdmission } from '../src/devnet-demo/operator-approval.mjs';

const PRIOR_JOB = '01J8N4YV7YVYQ4DB7M8T000003';
const requestKind = (line) => JSON.parse(line.requestBytes).content.artifactKind;

// Restores the 12-write / 4-write-reservation restart check from cli-approval-public.test.mjs for the
// two-sided policy (where the 12-write hourly limit splits into 6 unpaid and 6 paid writes). The ordinary
// 2-write TP-1 restart check remains in cli-approval-public.test.mjs.
test('two-sided policy retains a 4-write unpaid reservation across restart and leaves paid room', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'TEST-cli-approval-two-sided-'));
  const files = { dataDirectory: join(dir, 'seller'), vetDirectory: join(dir, 'vet') };
  const stateFile = join(dir, 'chain.json');
  mkdirSync(files.dataDirectory, { recursive: true, mode: 0o700 });
  mkdirSync(files.vetDirectory, { recursive: true, mode: 0o700 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const sellerApproval = { mode: 'policy', maxWritesPerHour: 12 };
  const host = await policyHostWorld(t, {
    files,
    stateFile,
    limits: { maxWritesPerHour: 12 },
    purchaseProfile: () => FIXTURE_PROFILE,
  });
  const admission = createSellerContextAdmission({ evidencePath: host.ledgerPath, sellerApproval, now: () => T0 });
  assert.equal(await admission.reserve({ jobId: PRIOR_JOB, effect: 'a'.repeat(64), writes: 4, hold: 'TEST prior' }), null);

  // The two Vet writes take the last two places of the 6-write unpaid share.
  await host.commit();
  const approvedBefore = (await host.ledger()).filter((line) => line.decision === 'approved');
  assert.deepEqual(approvedBefore.map(requestKind), ['CompositeVerificationRecord', 'CompositeVerificationRecord']);
  const firstRefusal = (await host.ledger()).filter((line) => line.policyReason === 'hourly-write-limit');
  assert.equal(firstRefusal.length, 1, 'next unpaid write (commitment) hits the 6-write unpaid share');
  assert.equal(requestKind(firstRefusal[0]), 'FinalityCommitmentRecord');

  const sentBefore = host.node.broadcasts.length;
  const saved = host.snapshot();
  await host.world.close();

  // After restart over the same ledger, the unpaid share stays full while the 6-write paid share still has room.
  const reopened = await policyHostWorld(t, {
    files,
    stateFile,
    saved,
    limits: { maxWritesPerHour: 12 },
    purchaseProfile: () => FIXTURE_PROFILE,
  });
  const paidCheck = createExactOperatorApproval({
    evidencePath: reopened.ledgerPath,
    now: () => T0,
    maxTotalOs: '50000000000',
    sellerApproval,
    policy: {
      address,
      seller,
      sourceBinding,
      artifactAuthority,
      listingPin: () => pin,
      paymentPhaseIndex: () => 2,
      deliveryPhaseIndex: () => 3,
      deliveredPayloadHash: deliveredHashFor,
      purchaseProfile: () => FIXTURE_PROFILE,
      resolvePurchase: (jobId) => ({
        jobId,
        seller,
        buyer,
        listingPin: pin,
        sourceBinding,
        verifiedAgreementBinding: sourceBinding,
        agreementHash,
        amountOs: '1000000000',
        paymentObserved: true,
        paymentTxRef: PAYMENT_TX_REF,
        prePaymentOpen: false,
      }),
    },
  });
  try {
    const unpaidAttempt = await reopened.world.job.runTo('commitment').then(() => null, (error) => error);
    const unpaidRefusals = (await reopened.ledger()).filter((line) => line.policyReason === 'hourly-write-limit');
    assert.ok(unpaidRefusals.length >= 1, 'unpaid share remains exhausted after restart');
    assert.notEqual(unpaidAttempt, null, 'reopening cannot start another unpaid debit on the same job');
    assert.equal(reopened.node.broadcasts.length, sentBefore, 'no extra unpaid write is sent after restart');
    const paidRequest = requestFor({ artifactKind: 'SettlementEvidence', phase: 'pay-dem', job: JOBS[0], nonce: 100 });
    assert.deepEqual(await paidCheck.decide(paidRequest), { outcome: 'approved' }, 'paid share still has room');
  } finally {
    await paidCheck.stop();
    await reopened.world.close();
  }
});
