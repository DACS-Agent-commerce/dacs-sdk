import test from 'node:test';
import assert from 'node:assert/strict';
import { BASE_REQUIREMENT, compositeVerificationAddress, sellerFulfilmentVetRequirementsViolation } from '@kynesyslabs/dacs';
import { sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import { privateModule } from './helpers/private-module.mjs';
import { proposalAdmissionFixture } from './helpers/proposal-admission-fixture.mjs';
import { buyer, seller, JOB, NOW } from './helpers/protocol-fixture.mjs';
import { FIXTURE_PROFILE, PUBLIC_PROFILE } from './helpers/wire-authority-fixture.mjs';

// Exercise the real order selector and the options given to the core without claiming a payment.
test('delivery accepts the DID invocation only for the job whose saved profile allows it', async t => {
  const f = await proposalAdmissionFixture(t, { assembled: true, vetMode: 'counterparty' });
  const { db, transaction, keepPurchaseProfileWithin } = sellerStoreInternals(f.store);
  const ordinary = JOB.slice(0, -1) + 'B';
  transaction(() => {
    keepPurchaseProfileWithin(JOB, FIXTURE_PROFILE, NOW);
    keepPurchaseProfileWithin(ordinary, PUBLIC_PROFILE, NOW);
  });
  const { createSellerAgent } = await privateModule(new URL('../src/dacs/seller-agent.mjs', import.meta.url), [], source => {
    const start = source.indexOf('const deps = {', source.indexOf('async function runSdkDeliveryReady('));
    const end = source.indexOf('const durability = {', start);
    const build = source.slice(start, end);
    assert.ok(build.includes('auditSourceProfile'));
    return source.replace('  return api;', '  return { ...api, forDelivery(session) { const verifySellerComponent = null; ' +
      build + ' return deps; } };');
  });
  const check = (agent, jobId, enabled) => {
    const sellerRef = { contentHash: '2'.repeat(64), signer: buyer.claim,
      anchor: { kind: 'storage-program', locator: compositeVerificationAddress(jobId, seller.claim) } };
    const deps = agent.forDelivery({ jobId, demDeliveryContext: {
      input: { seller: { vetRecordRef: sellerRef } },
      vetRequirements: [{ vetRecordRef: sellerRef, requirement: BASE_REQUIREMENT }],
    } });
    assert.equal(Object.hasOwn(deps, 'acceptsPresenceOnlyVetRequirements'), enabled);
    const party = (primaryClaim, signer, digit) => ({ primaryClaim, vetRecordRef: { contentHash: digit.repeat(64), signer,
      anchor: { kind: 'storage-program', locator: compositeVerificationAddress(jobId, primaryClaim) } } });
    const buyerRequirement = f.listing.buyerRequirement;
    const input = { jobId, buyerRequirement, buyer: party(buyer.claim, seller.claim, '1'), seller: party(seller.claim, buyer.claim, '2'),
      vetMode: deps.vetMode, acceptsPresenceOnly: deps.acceptsPresenceOnlyVetRequirements };
    const requirements = [input.buyer, input.seller].map(({ primaryClaim, vetRecordRef }, i) => ({
      evaluatedParty: primaryClaim, verifier: vetRecordRef.signer, vetRecordRef, freshness: [], dealSpecific: [],
      requirement: i === 0 ? buyerRequirement : BASE_REQUIREMENT,
    }));
    const issue = sellerFulfilmentVetRequirementsViolation(requirements, input);
    if (enabled) assert.equal(issue, null);
    else assert.match(issue, /presence-only/);
  };
  for (const restart of [false, true]) {
    const agent = await createSellerAgent({ ...f.config, ...f.signing, closedBootstrapGate: () => null,
      twoSided: () => ({ readSavedRequest: () => null, ownList: [], readVetPair: () => null }) });
    try {
      check(agent, JOB, true);
      check(agent, ordinary, false);
      if (restart) {
        db.prepare('UPDATE kit_purchase_profiles SET profile = ? WHERE job = ?').run('{}', JOB);
        assert.throws(() => agent.forDelivery({ jobId: JOB }), { code: 'PROFILE-JOB-HELD' });
        check(agent, ordinary, false);
      }
    } finally { agent.close(); }
  }
});
