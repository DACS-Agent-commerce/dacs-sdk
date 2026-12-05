// The seller policy's write budget across approval instances: two approvers over one approval ledger, as two processes would
// hold it, spend one budget under the ledger's writer lock. One data directory serves one public host at a time (its state lock);
// this is the ledger's own guarantee beneath that.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { address, artifactAuthority, buyer, deliveredHashFor, JOBS, PAYMENT_TX_REF, pin, requestFor, seller, sourceBinding, T0 } from './helpers/d5-policy-fixtures.mjs';

const { createExactOperatorApproval, parsePolicyLedger } = await import('../src/devnet-demo/operator-approval.mjs');
const { SELLER_APPROVAL_LEDGER_FILE } = await import('../src/cli/config.mjs');

const SIGN_FORMAT = 'dacs-node2-seller-policy-sign-authorization/v1';
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const paidPurchase = () => ({ jobId: JOBS[0], seller, buyer, listingPin: pin, sourceBinding, verifiedAgreementBinding: sourceBinding, agreementHash: 'e'.repeat(64),
  amountOs: '1000000000', paymentObserved: true, paymentTxRef: { ...PAYMENT_TX_REF }, prePaymentOpen: false });
const policyInputs = { address, seller, sourceBinding, artifactAuthority, listingPin: () => pin, resolvePurchase: async () => paidPurchase(), paymentPhaseIndex: () => 2,
  deliveryPhaseIndex: () => 3, deliveredPayloadHash: deliveredHashFor };

test('two seller approval instances share one write budget under concurrent requests', async (t) => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-shared-budget-')));
  chmodSync(directory, 0o700);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const evidencePath = join(directory, SELLER_APPROVAL_LEDGER_FILE);
  // A budget of one write an hour, so the second write anywhere is over it.
  const instance = () => {
    const approval = createExactOperatorApproval({ maxTotalOs: '10000000000', evidencePath, now: () => T0, policy: policyInputs,
      sellerApproval: { mode: 'policy', maxWritesPerHour: 1 } });
    t.after(() => approval.stop());
    return approval;
  };
  const requests = [requestFor({ nonce: 1 }), requestFor({ nonce: 2 })];
  const answers = await Promise.all([instance()(requests[0]), instance()(requests[1])]);
  assert.deepEqual(answers.toSorted(), [false, true], 'one write is approved and the other is over the shared budget');
  const text = readFileSync(evidencePath, 'utf8'), lines = text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(parsePolicyLedger(text).rows.filter((row) => row.signAuthorized).length, 1, 'one sign authorization in the one ledger');
  const hashOf = (request) => sha256(JSON.stringify(request)), [approved, other] = answers[0] ? requests : requests.toReversed();
  assert.deepEqual(lines.filter((line) => line.format === SIGN_FORMAT).map((line) => [line.approvalHash, sha256(line.requestBytes)]), [[hashOf(approved), hashOf(approved)]],
    'its sign line holds the approved write\'s exact bytes');
  assert.deepEqual(lines.filter((line) => line.decision === 'rejected').map(({ approvalHash, policyReason }) => [approvalHash, policyReason]), [[hashOf(other), 'hourly-write-limit']],
    'the other is refused by the hourly limit');
});
