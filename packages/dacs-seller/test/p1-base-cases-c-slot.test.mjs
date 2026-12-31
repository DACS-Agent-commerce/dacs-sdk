import assert from 'node:assert/strict';
import test from 'node:test';
import { finalizeFixedPriceAgreementContributions, sha256Hex } from '@kynesyslabs/dacs';
import { loadRecoveryStart, RECOVERY_PROFILE } from './helpers/seller-recovery-profile.mjs';

await loadRecoveryStart();
const { contributionVerifier } = await import('../src/dacs/purchase-protocol.mjs');
const { agreementCreateProjection } = await import('./helpers/agreement-create-projection.mjs');
const { commitmentFixture } = await import('./helpers/commitment-fixture.mjs');
const { buyer, JOB } = await import('./helpers/protocol-fixture.mjs');

function withReferenceBlock(tx, referenceBlock = 100) {
  tx.content.reference_block = referenceBlock;
  tx.hash = sha256Hex(JSON.stringify(tx.content));
  tx.signature.data = '0x' + buyer.signBytes(Buffer.from(tx.hash)).toString('hex');
  return tx;
}

// P1.9 — Only a complete room-10 window proof frees the buyer's early slot; a used number does not.
test('a second early commitment can replace an excluded Agreement for the same buyer', async t => {
  const f = await commitmentFixture(t, { early: true, vetMode: 'counterparty', recoveryProfile: RECOVERY_PROFILE });
  let exclusion = { kind: 'number-used', hash: sha256Hex('other transaction'), blockNumber: 104 };
  const check = t.mock.fn(() => exclusion);
  f.native.agreementExclusion = check;
  const { agent, agreement } = await f.prepare();
  const nextId = '01J8N4YV7YVYQ4DB7M8T4C7W0B';
  const request = await f.proposal(agent, nextId);
  const response = await agent.receiveProposal(request);
  assert.equal(response.disposition, 'complete');
  const next = await finalizeFixedPriceAgreementContributions(request.proposal.plan,
    [request.proposal.buyerContribution, response.contribution], contributionVerifier);

  f.controls.agreement = null;
  const first = withReferenceBlock(agreementCreateProjection(agreement));
  assert.equal((await agent.commitOnSignature({ jobId: JOB, agreement, signedProjection: first })).status, 'commitment-held');
  const second = { jobId: nextId, agreement: next, signedProjection: withReferenceBlock(agreementCreateProjection(next)) };
  await assert.rejects(agent.commitOnSignature(second), { code: 'seller_signature_buyer_unresolved' });
  assert.equal(agent.durableSessionOf(JOB).signatureCommitmentClosed, undefined);
  exclusion = { kind: 'room-10', hash: first.hash, blockNumber: 115, blockHash: sha256Hex('early block'), checkedThroughBlock: 115 };
  await assert.rejects(agent.commitOnSignature(second), { code: 'seller_signature_buyer_unresolved' });
  assert.equal(agent.durableSessionOf(JOB).signatureCommitmentClosed, undefined);
  exclusion = { kind: 'room-10', hash: first.hash, blockNumber: 116, blockHash: sha256Hex('closing block'), checkedThroughBlock: 116 };
  const answer = await agent.commitOnSignature(second);
  assert.equal(answer.status, 'commitment-held');
  assert.equal(check.mock.callCount(), 3);
  assert.equal(check.mock.calls[2].arguments[0].hash, first.hash);
  assert.deepEqual(agent.durableSessionOf(JOB).signatureCommitmentClosed, exclusion);
});
