import assert from 'node:assert/strict';
import { withRigProfile } from '@kynesyslabs/dacs/rig';
import { createSellerDurableState } from '../../src/dacs/seller-durable-state.mjs';
import { replacement, signed, windowProof } from './agreement-exclusion.mjs';
import { JOBS, pin } from './d5-policy-fixtures.mjs';
import { privateModule } from './private-module.mjs';
import { buyer, seller } from './protocol-fixture.mjs';

// Isolate the place check with an absent Agreement and a real seller store.
const agent = new URL('../../src/dacs/seller-agent.mjs', import.meta.url);
const { placeCheck } = await privateModule(agent, [], source => `
  import { SellerAgentError } from './seller-agent.mjs';
  export function placeCheck(durable, nativeArtifactAnchor) {
    const sessions = new Map(), restore = () => {}, persist = session => durable.saveSession(session);
    const twoSidedOrder = () => true, runVetStep = work => work();
    const commit = async () => { throw new SellerAgentError('agreement_not_anchored', 'absent'); };
    ${source.slice(source.indexOf('async function checkSignaturePlace('), source.indexOf('async function commit('))}
    return checkSignaturePlace;
  }
`);

const [profile, dir, step] = process.argv.slice(2);
await withRigProfile(profile, async () => {
  let integritySignatures = 0;
  const integritySigner = { claim: seller.claim, sign(bytes) { integritySignatures++; return seller.signBytes(bytes); } };
  const store = await createSellerDurableState({ dir, integritySigner, listingPin: pin });
  const [jobId, next] = JOBS;
  if (step === 'reserve') {
    await store.withJob(jobId, () => store.saveSession({
      twoSidedProfile: true, jobId, buyerBundle: { presentedBy: buyer.claim }, signatureCommitmentAttempt: true, agreementSignedProjection: signed,
    }));
    process.kill(process.pid, 'SIGKILL');
  }
  const current = () => store.pendingSignatureCommitment(buyer.claim);
  const closure = () => store.loadSession(jobId).signatureCommitmentClosed;
  if (step !== 'reopen') {
    assert.equal(current(), jobId);
    assert.equal(closure(), undefined);
    const pending = replacement(104, { checkedThroughBlock: 105, resultCommittedInBlock: 105 });
    const early = windowProof({ head: 115, through: 115, usedBlock: 104 });
    for (const read of [pending.read, early.read]) {
      const check = placeCheck(store, { agreementExclusion: read });
      await assert.rejects(check(buyer.claim, next), { code: 'seller_signature_buyer_unresolved' });
      assert.equal(current(), jobId);
      assert.equal(closure(), undefined);
      assert.equal(integritySignatures, 0);
    }
  }
  if (step === 'final' || step === 'reopen') {
    const tx = windowProof({ head: 116, through: 116, usedBlock: 104 });
    const check = placeCheck(store, { agreementExclusion: tx.read });
    if (step === 'reopen') assert.deepEqual(closure(), tx.proof);
    await check(buyer.claim, next);
    assert.equal(current(), null);
    assert.deepEqual(closure(), tx.proof);
    assert.equal(integritySignatures, step === 'final' ? 2 : 0);
  }
  if (step !== 'reopen') process.kill(process.pid, 'SIGKILL');
  store.close();
});
