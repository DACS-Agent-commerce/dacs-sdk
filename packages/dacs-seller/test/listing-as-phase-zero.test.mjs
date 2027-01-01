// With Phase 1 switched off, a newly made Listing has the content and hash of the public phase0-completion. The expected
// values were made with that branch's own Listing builder from the same input.
import test from 'node:test';
import assert from 'node:assert/strict';
import { contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { TP1_PROFILE_REVISION } from '@kynesyslabs/dacs/wire';
import { LISTING_WITHOUT_NONCE, buildListingDraft, buildUnsignedIdentityBundle, identityBundleAtSignedSize, listingSigningMessage } from '../src/dacs/listing.mjs';
import { readListingPublication } from '../src/cli/listing-publication-record.mjs';
import { commandWorld } from './helpers/listing-publish-command-world.mjs';

const TERMS = { displayName: 'TEST seller', publicEndpoint: 'https://seller.example', listingId: 'TEST-listing', listingVersion: 1,
  title: 'TEST report', description: 'TEST description', category: 'data.test', tags: ['test'], priceDem: '1', expectedSizeBytes: 321,
  notBefore: 1_779_999_940_000, notAfter: 1_782_591_940_000 };
const EXPECTED = [
  ['dacs-seller-listing:TEST-listing:1', 'e8cdfb261aed94be92073fa98f9b53786635961a32dec316e071991217ba66bc',
    'bc435af69e4c03969096c221f570e268505e4d42c6a0e9530c1b1f7f46ed4da2', '605cf1ab5a42cfdca73029656e999f66392cf74aa654be45b0e1fd4699baf96d'],
  [undefined, '161a8de99718cdcaf1af79d35d37774300f4f2cf642999f10c2bab705607f50f',
    '571b2afb3f2fe0290ba6d8e435d917305191283cedb499870b27b80333945a3e', '626bbbc93f589b8dc69d6116e52fb8cd517264c36d301843bd8c7933148fd518'],
];

test('the Listing builders give the nonce, identity hash and Listing hash of phase0-completion', () => {
  assert.equal(TP1_PROFILE_REVISION, 'TP-1');
  assert.equal(LISTING_WITHOUT_NONCE, false);
  for (const [sessionSeed, nonce, bundleHash, listingHash] of EXPECTED) {
    const built = buildUnsignedIdentityBundle({ address: `0x${'ab'.repeat(32)}`, presentedAt: 1_780_000_000_000, sessionSeed });
    assert.equal(built.bundle.sessionNonce, nonce);
    assert.equal(built.bundleHash, bundleHash);
    assert.equal(built.message, `dacs-bundle-presentation:v1:${bundleHash}`);
    const draft = buildListingDraft({ ...TERMS, identityBundle: identityBundleAtSignedSize(built.bundle) });
    assert.equal(contentHash(draft), listingHash);
    assert.equal(listingSigningMessage(draft), `dacs-listing:v1:${listingHash}`);
  }
});

test('listing publish makes the identity phase0-completion makes, with the nonce of this Listing and presentation time', async (t) => {
  const w = await commandWorld(t);
  await w.run();
  const { listing } = (await readListingPublication(w.dataDirectory, w.config.listing.listingId)).at(-1), { identity } = listing.seller;
  assert.deepEqual(Object.keys(identity).sort(), ['bundleVersion', 'claims', 'presentation', 'presentedAt', 'presentedBy', 'sessionNonce']);
  assert.equal(identity.sessionNonce, sha256Hex(`dacs-chatgpt-plugin:dacs-seller-listing:${listing.listingId}:${listing.listingVersion}:${w.claim}:${identity.presentedAt}`));
  assert.ok(JSON.stringify(w.node.broadcasts).includes(listing.signature.value), 'the node was sent this Listing');
});
