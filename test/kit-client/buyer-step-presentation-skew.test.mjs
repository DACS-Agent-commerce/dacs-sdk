import test from 'node:test';
import assert from 'node:assert/strict';
import { world } from './buyer-step-world.mjs';

const dacs = await import('@kynesyslabs/dacs');
const { createDemDeliveryContext, resolveDemDeliveryBuyerContext } = await import('../../packages/dacs-client/src/dacs/dem-delivery-context-consumer.mjs');
const { BUYER_CHALLENGE_LIFETIME_MS } = await import('../../packages/dacs-client/src/dacs/buyer-presentation.mjs');
const { CLOCK_SKEW_MS } = await import('../../packages/dacs-client/src/public/ingress/check.mjs');

const state = w => w.get().state.protocol;
const accepted = w => JSON.parse(w.db.prepare("SELECT answer FROM identity_challenges WHERE operation_id = ? AND state = 'accepted'").get(w.id).answer);

async function resolve(w, bundle, operation = w.get()) {
  const { listing, buyerBundle, contextAcceptance } = operation.state.protocol;
  const input = structuredClone(contextAcceptance.resolved.input);
  input.seller.identityBundle = bundle;
  const provider = createDemDeliveryContext({
    authority: 'TEST-presentation-skew', resolveSeller: assert.fail,
    resolveBuyer: ({ scope }) => ({ disposition: 'present', value: { scope, input } }),
  });
  return resolveDemDeliveryBuyerContext(provider, { db: w.db, operation, listing, buyerBundle, generatedAt: input.generatedAt });
}

function keep(w, resolved) {
  w.patch({ contextAcceptance: { ...state(w).contextAcceptance, resolved } });
}

function signed(wallet, source, changes) {
  const bundle = { ...source, ...changes };
  delete bundle.presentation;
  const signature = wallet.signBytes(dacs.presentationSignedBytes(bundle)).toString('base64url');
  return { ...bundle, presentation: { kind: 'per-claim', signatures: [{ ref: wallet.claim, signature }] } };
}

function replaceAnswer(w, other) {
  const text = JSON.stringify(other);
  w.db.prepare("UPDATE identity_challenges SET answer = ?, answer_hash = ? WHERE operation_id = ? AND state = 'accepted'")
    .run(text, dacs.sha256Hex(text), w.id);
}

function setAdmittedAt(w, admittedAt) {
  w.patch({ versionAdmission: { ...state(w).versionAdmission, admittedAt } });
}

for (const [label, offset] of [
  ['seller 1 ms behind at issue', -1],
  ['seller 1 ms ahead at admission', 1],
  ['seller 5 minutes behind at issue', -CLOCK_SKEW_MS],
  ['seller 5 minutes ahead at admission', CLOCK_SKEW_MS],
]) {
  test(`${label} is accepted through resolve, plan, repeat and restart`, async t => {
    const w = await world(t, { sellerClockOffsetMs: offset });
    await w.protocol.refreshCredentials(w.get());
    const bundle = accepted(w);
    const issued = JSON.parse(w.db.prepare("SELECT challenge FROM identity_challenges WHERE operation_id = ? AND state = 'accepted'").get(w.id).challenge);
    const issuedAt = issued.until - BUYER_CHALLENGE_LIFETIME_MS;
    const admittedAt = state(w).versionAdmission.admittedAt;
    assert.equal(bundle.presentedAt, (offset < 0 ? issuedAt : admittedAt) + offset);
    const result = await resolve(w, bundle);
    assert.equal(result.disposition, 'present', result.reason);
    keep(w, result);
    const { request } = await w.plan();
    assert.equal(state(w).planned.draft.parties.find(p => p.role === 'seller').bundleHash, dacs.identityBundleHash(bundle));
    assert.deepEqual((await w.plan()).request, request);
    await w.reopen();
    assert.deepEqual((await w.plan()).request, request);
    assert.deepEqual([w.signatures, w.exchanges, w.writes], [0, 0, 0]);
  });
}

test('seller 1 ms ahead near challenge expiry is accepted; 5 minutes past expiry is refused', async t => {
  const w = await world(t);
  await w.protocol.refreshCredentials(w.get());
  const bundle = accepted(w);
  const issued = JSON.parse(w.db.prepare("SELECT challenge FROM identity_challenges WHERE operation_id = ? AND state = 'accepted'").get(w.id).challenge);
  setAdmittedAt(w, issued.until - 1);
  const nearExpiry = signed(w.seller, bundle, { presentedAt: issued.until });
  replaceAnswer(w, nearExpiry);
  assert.equal((await resolve(w, nearExpiry)).disposition, 'present');
  const atSkewedExpiry = signed(w.seller, bundle, { presentedAt: issued.until + CLOCK_SKEW_MS });
  replaceAnswer(w, atSkewedExpiry);
  assert.equal((await resolve(w, atSkewedExpiry)).disposition, 'rejected');
  const pastSkewedExpiry = signed(w.seller, bundle, { presentedAt: issued.until + CLOCK_SKEW_MS + 1 });
  replaceAnswer(w, pastSkewedExpiry);
  assert.equal((await resolve(w, pastSkewedExpiry)).disposition, 'rejected');
});

test('more than five minutes skew either way, foreign nonce, and changed terms are still refused', async t => {
  const w = await world(t);
  await w.protocol.refreshCredentials(w.get());
  const bundle = accepted(w);
  const issued = JSON.parse(w.db.prepare("SELECT challenge FROM identity_challenges WHERE operation_id = ? AND state = 'accepted'").get(w.id).challenge);
  const issuedAt = issued.until - BUYER_CHALLENGE_LIFETIME_MS;
  const admittedAt = state(w).versionAdmission.admittedAt;
  const original = structuredClone(bundle);
  const fractional = { presentedAt: issuedAt + 0.5 };
  assert.throws(() => signed(w.seller, bundle, fractional), /SIGNING-RECORD-INVALID/);
  for (const [why, other] of [
    ['more than 5 min behind at issue', signed(w.seller, bundle, { presentedAt: issuedAt - CLOCK_SKEW_MS - 1 })],
    ['more than 5 min ahead at admission', signed(w.seller, bundle, { presentedAt: admittedAt + CLOCK_SKEW_MS + 1 })],
    ['foreign nonce', signed(w.seller, bundle, { sessionNonce: 'f'.repeat(64) })],
    ['non-integer presentedAt', { ...bundle, ...fractional }],
  ]) {
    replaceAnswer(w, other);
    assert.equal((await resolve(w, other)).disposition, 'rejected', why);
  }
  replaceAnswer(w, original);
  const changedTermsOp = structuredClone(w.get());
  changedTermsOp.terms.price.amount = '2';
  changedTermsOp.termsHash = dacs.contentHash(changedTermsOp.terms);
  assert.equal((await resolve(w, original, changedTermsOp)).disposition, 'rejected', 'changed terms');
  assert.equal((await resolve(w, original)).disposition, 'present', 'original still accepted');
  const badHashOp = structuredClone(w.get());
  badHashOp.termsHash = '0'.repeat(64);
  assert.equal((await resolve(w, original, badHashOp)).disposition, 'rejected', 'mismatched termsHash');
});

test('ordinary neighbour still requires exact identity equality without sellerIdentityMatches', async t => {
  const w = await world(t, { ordinary: true });
  const listingBundle = state(w).listing.seller.identity;
  assert.equal((await resolve(w, listingBundle)).disposition, 'present');
  const shifted = signed(w.seller, listingBundle, { presentedAt: w.at - 1 });
  assert.equal((await resolve(w, shifted)).disposition, 'rejected');
  // As in Phase 0, an ordinary order is planned with the wallet's own signature over the saved identity message.
  await assert.rejects(w.plan(), { code: 'bad_signature' });
  assert.equal(state(w).planned, undefined);
  await w.protocol.planRequest(w.get(), w.buyer.signHex(state(w).identity.message));
  assert.ok(state(w).planned);
});
