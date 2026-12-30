import assert from 'node:assert/strict';
import test from 'node:test';
import { finalizeFixedPriceAgreementContributions, fixedPriceAgreementLogicalAddress } from '@kynesyslabs/dacs';
import { contributionVerifier } from '../src/dacs/purchase-protocol.mjs';
import { sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import { agreementCreateProjection } from './helpers/agreement-create-projection.mjs';
import { commitmentFixture } from './helpers/commitment-fixture.mjs';
import { buyer, fixtureRecord, JOB, NOW } from './helpers/protocol-fixture.mjs';
import { FIXTURE_PROFILE, PUBLIC_PROFILE } from './helpers/wire-authority-fixture.mjs';

test('ordinary and two-sided orders use their own saved profile on repeat, seller restart and the next purchase', async t => {
  const f = await commitmentFixture(t, { early: true });
  // Start with an already agreed order. The private opening is unavailable until restored.
  const seeded = await f.prepare();
  seeded.agent.close();
  const privateAgreement = f.controls.agreement;
  const ordinary = JOB.slice(0, -1) + 'B', next = JOB.slice(0, -1) + 'C';
  const { db, transaction, keepPurchaseProfileWithin } = sellerStoreInternals(f.store);
  const keep = (id, profile) => transaction(() => keepPurchaseProfileWithin(id, profile, NOW));
  keep(JOB, FIXTURE_PROFILE);
  keep(ordinary, PUBLIC_PROFILE);
  const admission = f.config.sessionAdmission, pairs = [], openings = [];
  let damaged = true;
  // Restart with only the ledger, as direct users of createSellerAgent do.
  const open = (purchaseProfile = null) => f.open({
    purchaseProfile,
    sessionAdmission: { ...admission,
      readSavedRequest(id) {
        openings.push(id);
        if (damaged) throw new Error('TEST unreadable opening');
        return admission.readSavedRequest(id);
      },
      readVetPair(input, limits) {
        pairs.push(input.jobId);
        return admission.readVetPair(input, limits);
      },
    },
  });
  let agent = await open(f.store.challenges.purchaseProfile);
  async function agree(jobId) {
    const request = await f.proposal(agent, jobId), { proposal } = request;
    const response = await agent.receiveProposal(request);
    assert.equal(response.disposition, 'complete');
    const agreement = await finalizeFixedPriceAgreementContributions(proposal.plan,
      [proposal.buyerContribution, response.contribution], contributionVerifier);
    return fixtureRecord(fixedPriceAgreementLogicalAddress(jobId), agreement, buyer);
  }
  async function commit(row) {
    f.controls.agreement = row;
    return agent.commit({ jobId: row.artifact.jobId });
  }
  const held = { code: 'PROFILE-JOB-HELD' };
  const issue = (jobId, scope) => f.store.challenges.issue({ jobId, buyer: buyer.claim }, scope.repeat(64));
  const pending = JOB.slice(0, -1) + 'D';
  keep(pending, FIXTURE_PROFILE);
  const old = issue(ordinary, '0'), privateChallenge = issue(pending, '0');
  // The proposal uses a different scope. Its acceptance leaves the first nonce untouched.
  const first = await agree(ordinary);
  keep(next, PUBLIC_PROFILE);
  const last = await agree(next);
  const early = ({ artifact: agreement }) => ({ jobId: agreement.jobId, agreement,
    signedProjection: agreementCreateProjection(agreement) });
  assert.equal((await agent.commitOnSignature(early(first))).status, 'commitment-held');
  let priorReads = 0;
  f.controls.read = () => { priorReads++; throw new Error('TEST another job cannot recover this agreement'); };
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(agent.commitOnSignature(early(last)), { code: 'seller_signature_buyer_unresolved' });
    assert.equal(priorReads, 0);
    agent.close();
    agent = await open();
  }
  f.controls.read = null;
  for (let run = 0; run < 2; run++) {
    assert.equal(f.store.challenges.retained(old.sessionNonce).state, 'issued');
    assert.deepEqual(issue(pending, '0'), privateChallenge);
    assert.throws(() => issue(pending, '1'), { code: 'context_challenge_mismatch' });
    await assert.rejects(commit(privateAgreement), held);
    assert.equal((await commit(first)).status, 'committed');
    assert.equal(f.local.writes.length, 1);
    assert.deepEqual([...new Set(openings)], [JOB]);
    assert.deepEqual(pairs, []);
    agent.close();
    agent = await open();
  }
  const update = db.prepare('UPDATE kit_purchase_profiles SET profile = ? WHERE job = ?');
  const saved = db.prepare('SELECT profile FROM kit_purchase_profiles WHERE job = ?').get(JOB);
  damaged = false;
  for (const text of ['{', 'null', JSON.stringify({ ...FIXTURE_PROFILE, modules: null })]) {
    update.run(text, JOB);
    await assert.rejects(commit(privateAgreement), held);
    assert.equal((await commit(first)).status, 'committed');
    assert.equal(f.local.writes.length, 1);
  }
  update.run(saved.profile, JOB);
  assert.equal((await commit(privateAgreement)).status, 'committed');
  assert.deepEqual(pairs, [JOB]);
  agent.close();
  agent = await open();
  assert.equal((await commit(privateAgreement)).status, 'committed');
  assert.equal(f.local.writes.length, 2);
  assert.equal((await agent.commitOnSignature(early(last))).status, 'commitment-held');
  assert.equal((await commit(last)).status, 'committed');
  assert.equal((await commit(last)).status, 'committed');
  assert.deepEqual([...new Set(openings)], [JOB]);
  assert.deepEqual(pairs, [JOB]);
  assert.equal(f.local.writes.length, 3);
});
