import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { BASE_REQUIREMENT, canonicalize, sha256Hex } from '@kynesyslabs/dacs';

register('./whole-purchase-mode.mjs', import.meta.url);
const { assertListingFitsStorage, listingDraftTerms, buildListingDraft, listingSigningMessage, attachListingSignature } =
  await import('../../packages/dacs-seller/src/dacs/listing.mjs');
const { seller, NOW } = await import('../../packages/dacs-seller/test/helpers/protocol-fixture.mjs');
const { fixtureIdentityBundle } = await import('../../packages/dacs-seller/test/fixtures/listings.mjs');

function offer(id) {
  return { listingId: id, listingVersion: 1, notBefore: NOW, notAfter: NOW + 600000,
    identityBundle: fixtureIdentityBundle(seller, NOW, { sessionBound: false }), displayName: 'Fixture Seller',
    publicEndpoint: 'https://seller.example/agent', title: 'Market report', description: 'Simulated local report',
    category: 'services.market-report', tags: ['fixture'], priceDem: '2' };
}

test('counterparty publication keeps the DID requirement in the terms for every order', () => {
  for (const id of ['one', 'one', 'two']) {
    assert.deepEqual(listingDraftTerms(offer(id)).buyerRequirement, BASE_REQUIREMENT);
  }
});

test('each signed Listing owns the exact requirement checked by the seller', async () => {
  const publish = async id => {
    const draft = buildListingDraft(offer(id));
    await assertListingFitsStorage(draft);
    const signature = seller.signBytes(Buffer.from(listingSigningMessage(draft))).toString('base64url');
    const listing = attachListingSignature(draft, signature);
    assert.deepEqual(listing.buyerRequirement, BASE_REQUIREMENT);
    assert.notEqual(draft.buyerRequirement.required[0], BASE_REQUIREMENT.required[0]);
    const hash = sha256Hex(canonicalize(listing.buyerRequirement));
    draft.buyerRequirement.required.length = 0;
    assert.equal(hash, sha256Hex(canonicalize(BASE_REQUIREMENT)));
    assert.equal(hash, sha256Hex(canonicalize(listing.buyerRequirement)));
    return listing;
  };
  assert.deepEqual(await publish('first'), await publish('first'));
  assert.notDeepEqual((await publish('first')).signature, (await publish('next')).signature);
});

test('the seller signs the decision for the published requirement and reopens that same record', async t => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { openJoin } = await import('../../packages/dacs-seller/test/helpers/seller-directed-join.mjs');
  const { privateModule } = await import('../../packages/dacs-seller/test/helpers/private-module.mjs');
  const { simulatedBuyerRecipes } = await import('../../packages/dacs-client/test/helpers/simulated-buyer-recipes.mjs');
  const { decideBuyerAnswer } = await privateModule(new URL('../../packages/dacs-seller/src/dacs/seller-context-route.mjs', import.meta.url), ['decideBuyerAnswer']);
  const dir = mkdtempSync(join(tmpdir(), 'published-decision-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const release = { recipes: await simulatedBuyerRecipes() };
  const draft = buildListingDraft(offer('demonstration'));
  const listing = attachListingSignature(draft, seller.signBytes(Buffer.from(listingSigningMessage(draft))).toString('base64url'));
  const stop = new Error('stop before storage');
  const first = await openJoin(dir, 'create', { listing, release, read() { throw stop; }, publish: assert.fail });
  let signed;
  try {
    const { session, presented, requirements } = await first.prepare();
    await decideBuyerAnswer({ ...first.route, seller: seller.claim, jobId: session.job, answered: { presented },
      requirement: listing.buyerRequirement, base: requirements.buyerAboutSeller, running: new Map(), now: () => NOW, monotonicNow: () => 0 });
    await assert.rejects(first.finish(), error => error === stop);
    signed = await first.saved();
    assert.equal(signed.signature.signer, seller.claim);
    assert.equal(signed.body.overallDecision, 'pass');
    assert.equal(signed.body.requirementHash, sha256Hex(canonicalize(listing.buyerRequirement)));
    assert.equal(signed.receipt, null);
  } finally { first.close(); }
  const next = await openJoin(dir, 'open', { listing, release, sign: assert.fail, publish: assert.fail });
  try {
    assert.deepEqual(await next.saved(), signed);
    assert.deepEqual(await next.finish(), signed);
  } finally { next.close(); }
});
