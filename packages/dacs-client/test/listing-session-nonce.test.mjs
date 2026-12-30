// A session nonce belongs to a session, and a Listing to none (DACS-1 §6.3.2): the client's Listing functions refuse a draft
// whose identity has one, the readers accept a signed Listing whatever its identity holds, and a session's own presentation
// carries the nonce the seller issued.
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, contentHash, ed25519Sign, isListing, isListingDraft, privateKeyFromSeed, publicKeyFromSeed, rawPublicKey, readListingArtifact, sha256Hex, signedBytes } from '@kynesyslabs/dacs';
import { attachListingSignature, buildListingDraft, buildUnsignedIdentityBundle, listingSigningMessage, validateListing } from '../src/dacs/listing.mjs';
import { displayRailResolution } from '../src/dacs/listing-read-only.mjs';
import { fixtureListing } from './fixtures/listings.mjs';

const NOW = 1_780_000_000_000, NONCE = '0123456789abcdef'.repeat(4);
const seed = new Uint8Array(32).fill(17), privateKey = privateKeyFromSeed(seed);
const address = `0x${Buffer.from(rawPublicKey(publicKeyFromSeed(seed))).toString('hex')}`;
const wallet = { claim: `did:demos:agent:${address.slice(2)}`, signBytes: (bytes) => Buffer.from(ed25519Sign(bytes, privateKey)) };
const sign = (separator, hash) => wallet.signBytes(signedBytes(separator, hash));

/** A valid draft whose identity has `identity`'s members, and the terms the builder takes for it. */
function draftWith(identity) {
  const draft = fixtureListing(wallet, { now: NOW });
  delete draft.signature;
  Object.assign(draft.seller.identity, identity);
  const terms = { identityBundle: draft.seller.identity, displayName: 'TEST seller', publicEndpoint: 'https://seller.example/dacs', listingId: 'TEST-listing', listingVersion: 1,
    title: 'TEST report', description: 'TEST description', category: 'data.test', tags: ['test'], priceDem: '1', notBefore: NOW };
  return { draft, terms };
}

for (const [label, sessionNonce] of [['a nonce', NONCE], ['an empty text', ''], ['128 characters', 'a'.repeat(128)]]) {
  test(`a Listing's identity must not carry a session nonce: with ${label}, the draft, its signing message and its signature are each refused`, () => {
    const { draft, terms } = draftWith({ sessionNonce }), signature = `0x${sign('dacs-listing:v1:', contentHash(draft)).toString('hex')}`;
    const refused = { name: 'OperationError', code: 'listing_identity_session_nonce', message: 'A Listing\'s identity must not carry a session nonce.' };
    assert.throws(() => buildListingDraft(terms), refused, 'the draft');
    assert.throws(() => listingSigningMessage(draft), refused, 'the signing message');
    assert.throws(() => attachListingSignature(draft, signature), refused, 'the signature');
    const category = 'x'.repeat(16_385);
    const oversized = { ...draft, offering: { ...draft.offering, category } };
    assert.throws(() => buildListingDraft({ ...terms, category }), refused);
    assert.throws(() => listingSigningMessage(oversized), refused);
    assert.throws(() => attachListingSignature(oversized, signature), refused);
  });
}

test('a session nonce member of value undefined is answered as the draft check and the canonical form answer it', () => {
  const { draft, terms } = draftWith({ sessionNonce: undefined }), unstable = { code: 'canonical.json_unstable' };
  assert.equal(isListingDraft(draft), true);
  assert.equal(isListingDraft(buildListingDraft(terms)), true);
  assert.throws(() => listingSigningMessage(draft), unstable);
  assert.throws(() => attachListingSignature(draft, `0x${'11'.repeat(64)}`), unstable);
});

test('a draft whose identity has no session nonce is built and signed', () => {
  const draft = buildListingDraft(draftWith({}).terms), message = listingSigningMessage(draft);
  assert.equal(message, `dacs-listing:v1:${contentHash(draft)}`);
  const listing = attachListingSignature(draft, `0x${wallet.signBytes(Buffer.from(message)).toString('hex')}`);
  assert.equal(isListing(listing), true);
  assert.equal(Object.hasOwn(listing.seller.identity, 'sessionNonce'), false);
});

test('a signed Listing whose identity has a session nonce is read and verified as any other', async () => {
  const { draft } = draftWith({ sessionNonce: NONCE }), { presentation, ...unsigned } = draft.seller.identity;
  presentation.signatures[0].signature = sign('dacs-bundle-presentation:v1:', sha256Hex(canonicalize(unsigned))).toString('base64url');
  const listing = { ...draft, signature: { algorithm: 'ed25519', signer: wallet.claim, value: sign('dacs-listing:v1:', contentHash(draft)).toString('base64url') } };
  assert.equal(isListingDraft(draft), true);
  assert.equal(isListing(listing), true);
  assert.equal(readListingArtifact(listing).compatibility, 'normative');
  const verdict = await validateListing(listing, { now: () => NOW, revocationSurfaces: [{ kind: 'well-known', status: 'active', integrity: 'verified' }], readMarker: async () => null, loadRailResolution: displayRailResolution });
  assert.equal(verdict.disposition, 'verified');
});

test('a session presentation carries the issued session nonce byte for byte', () => {
  const { bundle, bundleHash, message } = buildUnsignedIdentityBundle({ address, presentedAt: NOW, sessionNonce: NONCE });
  assert.equal(canonicalize(bundle), canonicalize({ bundleVersion: '1', presentedBy: wallet.claim, presentedAt: NOW, sessionNonce: NONCE, claims: [{ ref: wallet.claim }] }));
  assert.equal(message, `dacs-bundle-presentation:v1:${bundleHash}`);
});
