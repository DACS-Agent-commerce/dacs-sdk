import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, fixedPriceAgreementLogicalAddress, generateCanonicalJobId, sha256Hex } from '@kynesyslabs/dacs';
import { approvalWindowElapsed, expireElapsed } from '../src/host/purchase-ops.mjs';
import { createAgreementCreateClaim } from '../src/dacs/agreement-create-claim.mjs';

const now = () => Date.parse('2099-01-01');
const jobId = generateCanonicalJobId(), logicalAddress = fixedPriceAgreementLogicalAddress(jobId);
const writer = 'did:demos:agent:' + 'a'.repeat(64), wallet = '0x' + 'a'.repeat(64);
const intent = { jobId, logicalAddress, writer, receiptContentHash: 'hash', artifact: {} };
function pending(walletAnchor) {
  return { id: 'purchase', accountId: 'owner', terms: { protocol: { partyCheck: 'two-sided', jobId }, buyer: { wallet } },
    status: 'agreement_pending', expiresAt: new Date(now()).toISOString(),
    state: { protocol: { walletAnchor, planned: { plan: { agreementHash: 'hash' } } } } };
}

test('expiry needs proof of nonpayment and a resolved CREATE', () => {
  for (const anchor of [null, undefined, intent]) {
    const row = pending(anchor);
    assert.equal(approvalWindowElapsed(row, now, true), !anchor);
    assert.equal(expireElapsed({}, row, now), row);
    assert.equal(approvalWindowElapsed({ ...row, status: 'awaiting_approval' }, now, false), false);
  }
});

test('a pending CREATE holds its plan after the deadline and cannot take a new claim', async () => {
  const row = pending(intent);
  const plan = { stage: 'prepared', planId: 'plan', logicalAddress, writer, hash: 'hash',
    artifact: { jobId }, envelopeHash: sha256Hex(canonicalize(intent.artifact)) };
  const ops = { get: () => row, history: () => [], transition: () => assert.fail('unexpected transition') };
  const claim = createAgreementCreateClaim({
    db: { prepare: () => ({ get: () => ({ id: row.id, account_id: row.accountId, withdrawn_at: null }) }) },
    transaction: (_, work) => work(), ops, now, pins: {}, isStopped: () => false, sameProgress: () => true,
    isEnded: current => current.status === 'expired', preparedPlans: () => [plan], retire: () => assert.fail('unexpected release'),
  });
  await claim.releaseUnusedPlans(writer, 'next');
  assert.throws(() => claim.claim(row, plan), /approval window has passed/);
});
