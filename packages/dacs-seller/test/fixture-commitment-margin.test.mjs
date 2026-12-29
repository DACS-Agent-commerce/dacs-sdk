import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from '@kynesyslabs/dacs';
import { createSellerAgent } from '../src/dacs/seller-agent.mjs';
import { agentSigning } from './helpers/agent-signing.mjs';
import { localAnchor, signAnchorWrite } from './helpers/local-anchor-fixture.mjs';
import { buyer, seller, JOB, NOW, protocolFixture } from './helpers/protocol-fixture.mjs';

test('the fixture anchor checks the recording margin after the commitment record signature', async t => {
  const { listing, buyerBundle, draft, agreement } = await protocolFixture();
  let at = NOW, committing = false, signatures = 0;
  const now = () => at, anchors = localAnchor({ now });
  const sign = bytes => {
    const signed = seller.signBytes(bytes);
    if (committing) {
      signatures++;
      at = agreement.terms.deadline - 60_000;
    }
    return signed;
  };
  const agent = await createSellerAgent({ ...agentSigning({ claim: seller.claim, sign }), listing, anchors, simulatedFixture: true, now });
  t.after(() => agent.close());
  const plan = core.createFixedPriceAgreementSigningPlan(draft);
  const buyerContribution = await core.createFixedPriceAgreementSignatureContribution(plan, 'buyer', { party: buyer.claim, algorithm: 'ed25519', sign: buyer.signBytes });
  const material = { proposalVersion: '1', plan, buyerContribution }, proposalHash = core.sha256Hex(core.canonicalize(material));
  const transportIdentity = { jobId: JOB, planHash: plan.planHash, agreementHash: plan.agreementHash, buyer: buyer.claim, seller: seller.claim, proposalHash };
  assert.equal((await agent.receiveProposal({ proposal: { ...material, proposalHash }, transportIdentity, buyerIdentityBundle: buyerBundle })).disposition, 'complete');
  const address = core.fixedPriceAgreementLogicalAddress(JOB);
  await anchors.write({ logicalAddress: address, artifact: agreement, writer: buyer.claim, writerSignature: signAnchorWrite(buyer.signBytes, address, core.contentHash(agreement)) });
  committing = true;
  await assert.rejects(agent.commit({ jobId: JOB }), { code: 'agreement_deadline_passed' });
  assert.equal(signatures, 1);
  assert.deepEqual(anchors.writes, [address]);
});
