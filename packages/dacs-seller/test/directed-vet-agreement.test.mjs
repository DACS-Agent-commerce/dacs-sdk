import test from 'node:test';
import assert from 'node:assert/strict';
import { expectedEvaluations, finalizeFixedPriceAgreementContributions, fixedPriceAgreementLogicalAddress } from '@kynesyslabs/dacs';
import { loadRecoveryStart } from './helpers/seller-recovery-profile.mjs';

await loadRecoveryStart();
const { contributionVerifier } = await import('../src/dacs/purchase-protocol.mjs');
const { sellerPairReader } = await import('../src/dacs/two-sided-host.mjs');
const { JOB, NOW, fixtureRecord, buyer, protocolFixture } = await import('./helpers/protocol-fixture.mjs');
const { setup, next } = await import('./helpers/directed-vet-agreement.mjs');

test('T35 and T18 — replay the signed DID demand at proposal, reopen and commitment', async t => {
  const { f, p, starts, reopen, proposal, hidePeer } = await setup(t);
  let provider = reopen(), agent = await f.open();
  const request = await proposal(agent, provider, JOB);
  const response = await agent.receiveProposal(request);
  assert.equal(response.disposition, 'complete', response.reason);
  const agreement = await finalizeFixedPriceAgreementContributions(request.proposal.plan,
    [request.proposal.buyerContribution, response.contribution], contributionVerifier);
  f.controls.agreement = fixtureRecord(fixedPriceAgreementLogicalAddress(JOB), agreement, buyer);
  assert.deepEqual((await agent.receiveProposal(request)).contribution, response.contribution);
  agent.close();
  provider = reopen();
  // The job fence restores the session first. Lose the proof only after
  // reading the anchored Agreement, so it is the commitment gate that holds.
  let loseProof = true;
  const read = f.config.agreementAnchor.readAgreement;
  f.config.agreementAnchor.readAgreement = async query => {
    const reply = await read(query);
    if (loseProof) hidePeer(true);
    return reply;
  };
  agent = await f.open();
  await assert.rejects(agent.commit({ jobId: JOB }), { code: 'VET_RECORD_UNVERIFIED' });
  assert.deepEqual(starts, []);
  assert.equal(f.local.writes.length, 0);
  loseProof = false;
  hidePeer(false);
  assert.equal((await agent.commit({ jobId: JOB })).status, 'committed');
  assert.deepEqual(starts, [JOB]);
  const later = await proposal(agent, provider, next);
  assert.equal((await agent.receiveProposal(later)).disposition, 'complete');
  assert.equal(p.controls.presentationSigns, 2);
});

test('an ordinary job uses only the ordinary Vet reader even when a directed reader is ready', async t => {
  const { f, reopen } = await setup(t);
  reopen();
  const reader = sellerPairReader(f.config.demDeliveryContext);
  assert.equal(reader.ready(), true);
  const reads = [];
  t.mock.method(reader, 'readPair', async () => {
    reads.push('directed');
    throw new Error('unexpected directed read');
  });
  const agent = await f.open({
    purchaseProfile: () => undefined,
    sessionAdmission: {
      ...f.config.sessionAdmission, expectedEvaluations,
      async readVetPair({ jobId }) {
        reads.push(['ordinary', jobId]);
        throw new Error('ordinary records unavailable');
      },
    },
  });
  // Both public callers require two-sided orders. Exercise the inner guard directly.
  const { buyerBundle, input } = await protocolFixture();
  await assert.rejects(agent.checkPair({ jobId: JOB, buyerBundle }, { input }, input, NOW + 60_000),
    { code: 'VET_RECORD_UNVERIFIED', status: 503 });
  assert.deepEqual(reads, [['ordinary', JOB]]);
});
