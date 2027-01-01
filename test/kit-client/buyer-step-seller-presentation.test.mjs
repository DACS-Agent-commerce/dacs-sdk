import test from 'node:test';
import assert from 'node:assert/strict';
import { world } from './buyer-step-world.mjs';

const dacs = await import('@kynesyslabs/dacs');
const { createDemDeliveryContext, resolveDemDeliveryBuyerContext } = await import('../../packages/dacs-client/src/dacs/dem-delivery-context-consumer.mjs');

const { CLOCK_SKEW_MS } = await import('../../packages/dacs-client/src/public/ingress/check.mjs');
const { BUYER_CHALLENGE_LIFETIME_MS } = await import('../../packages/dacs-client/src/dacs/buyer-presentation.mjs');

const state = w => w.get().state.protocol;
const accepted = w => JSON.parse(w.db.prepare("SELECT answer FROM identity_challenges WHERE operation_id = ? AND state = 'accepted'").get(w.id).answer);

async function resolve(w, bundle, operation = w.get()) {
  const { listing, buyerBundle, contextAcceptance } = operation.state.protocol;
  const input = structuredClone(contextAcceptance.resolved.input);
  input.seller.identityBundle = bundle;
  const provider = createDemDeliveryContext({
    authority: 'TEST-presentation', resolveSeller: assert.fail,
    resolveBuyer: ({ scope }) => ({ disposition: 'present', value: { scope, input } }),
  });
  return resolveDemDeliveryBuyerContext(provider, { db: w.db, operation, listing, buyerBundle, generatedAt: input.generatedAt });
}

function keep(w, resolved) {
  w.patch({ contextAcceptance: { ...state(w).contextAcceptance, resolved } });
}

test('the checked seller presentation reaches the context, plan and repeated signing text after restart', async t => {
  const w = await world(t);
  await w.protocol.refreshCredentials(w.get());
  const bundle = accepted(w);
  const hash = dacs.identityBundleHash(bundle);
  assert.notEqual(hash, dacs.identityBundleHash(state(w).listing.seller.identity));
  const result = await resolve(w, bundle);
  assert.equal(result.disposition, 'present', result.reason);
  keep(w, result);
  const { request } = await w.plan();
  assert.equal(state(w).planned.draft.parties.find(p => p.role === 'seller').bundleHash, hash);
  assert.deepEqual((await w.plan()).request, request);
  await w.reopen();
  assert.deepEqual((await w.plan()).request, request);
  assert.deepEqual([w.signatures, w.exchanges, w.writes], [0, 0, 0]);
});

function signed(wallet, source, changes) {
  const bundle = { ...source, ...changes };
  delete bundle.presentation;
  const signature = wallet.signBytes(dacs.presentationSignedBytes(bundle)).toString('base64url');
  return { ...bundle, presentation: { kind: 'per-claim', signatures: [{ ref: wallet.claim, signature }] } };
}

test('the seller must have answered this order with this exact signed presentation', async t => {
  const w = await world(t);
  await w.protocol.refreshCredentials(w.get());
  const bundle = accepted(w);
  const good = state(w).contextAcceptance.resolved;
  const change = w.db.prepare("UPDATE identity_challenges SET answer = ?, answer_hash = ? WHERE operation_id = ? AND state = 'accepted'");
  const replace = text => change.run(text, dacs.sha256Hex(text), w.id);
  const original = JSON.stringify(bundle);
  const challenge = w.db.prepare("SELECT challenge FROM identity_challenges WHERE operation_id = ? AND state = 'accepted'").get(w.id).challenge;
  const { until } = JSON.parse(challenge);
  const issuedAt = until - BUYER_CHALLENGE_LIFETIME_MS;
  const damaged = structuredClone(bundle);
  damaged.presentation.signatures[0].signature = 'A'.repeat(86);
  assert.equal(dacs.identityBundleHash(damaged), dacs.identityBundleHash(bundle));
  for (const [why, other, expected = 'rejected'] of [
    ['foreign presenter', signed(w.buyer, bundle, { presentedBy: w.buyer.claim, claims: [{ ref: w.buyer.claim }] })],
    ['changed claims', signed(w.seller, bundle, { claims: [...bundle.claims, { ref: w.buyer.claim }] })],
    ['damaged signature', damaged],
    ['wrong nonce', signed(w.seller, bundle, { sessionNonce: 'f'.repeat(64) })],
    ['before issue within skew', signed(w.seller, bundle, { presentedAt: issuedAt - 1 }), 'present'],
    ['before allowed skew', signed(w.seller, bundle, { presentedAt: issuedAt - CLOCK_SKEW_MS - 1 })],
    ['at expiry', signed(w.seller, bundle, { presentedAt: until })],
  ]) {
    // Clock skew is allowed only for the exact presentation in the accepted answer.
    replace(JSON.stringify(other));
    assert.equal((await resolve(w, other)).disposition, expected, why);
    replace(original);
    const changed = structuredClone(good);
    changed.input.seller.identityBundle = other;
    keep(w, changed);
    await assert.rejects(w.plan(), { code: 'agreement_context_held' }, why);
    assert.equal(state(w).planned, undefined);
  }
  const changedChallenge = JSON.parse(challenge);
  changedChallenge.for.session.job = '01J8N4YV7YVYQ4DB7M8T4C7W0B';
  const saveChallenge = text => w.db.prepare('UPDATE identity_challenges SET challenge = ?, digest = ? WHERE operation_id = ?')
    .run(text, dacs.sha256Hex(text), w.id);
  saveChallenge(dacs.canonicalize(changedChallenge));
  assert.equal((await resolve(w, bundle)).disposition, 'rejected');
  saveChallenge(challenge);
  replace('{');
  assert.notEqual((await resolve(w, bundle)).disposition, 'present');
  replace(original);
  const unproven = signed(w.seller, bundle, { presentedAt: w.at + 1 });
  w.at += 2;
  assert.equal((await resolve(w, unproven)).disposition, 'rejected');
  const resolved = await resolve(w, bundle);
  assert.equal(resolved.disposition, 'present', resolved.reason);
  keep(w, resolved);
  const { request } = await w.plan();
  keep(w, good);
  await assert.rejects(w.text(), { code: 'vet_not_passed' });
  keep(w, resolved);
  assert.equal((await w.text()).agreementMessage, request.agreementMessage);
  assert.deepEqual([w.signatures, w.exchanges, w.writes], [0, 0, 0]);
});

test('the next purchase cannot borrow a presentation, and an ordinary neighbour still requires exact equality', async t => {
  const w = await world(t);
  await w.protocol.refreshCredentials(w.get());
  const bundle = accepted(w);
  const listingBundle = state(w).listing.seller.identity;
  for (const ordinary of [false, true]) {
    const { terms, state: saved, accountId, status, expiresAt } = w.get();
    const jobId = terms.protocol.jobId.slice(0, -1) + (ordinary ? 'C' : 'B');
    terms.protocol.jobId = jobId;
    const { input } = saved.protocol.contextAcceptance.resolved;
    input.jobId = jobId;
    for (const role of ['seller', 'buyer']) input[role].vetRecordRef.anchor.locator = dacs.compositeVerificationAddress(jobId, w[role].claim);
    if (ordinary) {
      for (const key of ['partyCheck', 'requirement', 'requirementHash', 'credentialLimits']) delete terms.protocol[key];
      for (const key of ['versionAdmission', 'recipeSnapshotHash', 'vet']) delete saved.protocol[key];
      input.seller.vetRecordRef.signer = w.seller.claim;
    }
    const next = w.ops.createIdempotent({ accountId, kind: 'purchase', jobId, idempotencyKey: jobId, request: {},
      terms, termsHash: dacs.contentHash(terms), state: saved, status, expiresAt }).operation;
    assert.equal((await resolve(w, bundle, next)).disposition, 'rejected');
    if (ordinary) {
      const result = await resolve(w, listingBundle, next);
      assert.equal(result.disposition, 'present', result.reason);
    }
  }
  const damaged = w.get();
  delete damaged.terms.protocol.partyCheck;
  damaged.state.protocol.contextAcceptance.resolved.input.seller.vetRecordRef.signer = w.seller.claim;
  assert.notEqual((await resolve(w, listingBundle, damaged)).disposition, 'present');
  assert.equal((await resolve(w, bundle)).disposition, 'present');
});
