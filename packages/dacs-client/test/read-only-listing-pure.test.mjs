// The Listing validation the purchase verifier uses also loads from a module
// with no purchase policy, and keeps the verdicts it had. The bounded JSON
// transport marks an over-limit body with one code a caller can map.
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, contentHash, encodeAddressSegment, isListing, signedBytes } from '@kynesyslabs/dacs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';
import { fixtureListing, fixtureLocator, summaryFor } from './fixtures/listings.mjs';
import { installPurchaseAdmissionHook, loadAdmissionDouble } from './helpers/purchase-admission-hook.mjs';

// These cases run with purchase actions held, set through the test seam, whatever the shipped constant says.
installPurchaseAdmissionHook();
(await loadAdmissionDouble()).setPurchaseAdmission('held');
const readOnly = await import('../src/dacs/listing-read-only.mjs');
const listingModule = await import('../src/dacs/listing.mjs');
const verificationModule = await import('../src/dacs/verification.mjs');
const { createDirectoryClient } = await import('../src/dacs/directory.mjs');
const { fetchBoundedJson, RESPONSE_BYTE_LIMIT } = await import('../src/util/http.mjs');
const { addressForClaim } = await import('../src/signatures.mjs');

const CHECKED_AT = Date.UTC(2026, 2, 1);
const HOUR_MS = 3_600_000;
const HELD = 'rail availability is not authenticated; purchase actions are held';
const ORIGIN = 'https://directory.invalid';

const wallet = createEphemeralWallet();
const seller = wallet.claim;
const listing = fixtureListing(wallet, { now: CHECKED_AT });
const listingHash = contentHash(listing);
const listingLocator = fixtureLocator('read-only-pure-listing');
const markerLocator = fixtureLocator('read-only-pure-marker');

const signWith = (separator, body) => ({ ...body, signature: { algorithm: 'ed25519', signer: seller, value: wallet.signBytes(signedBytes(separator, contentHash(body))).toString('base64url') } });
const marker = signWith('dacs-revocation:v1:', { listingId: listing.listingId, listingVersion: listing.listingVersion, listingContentHash: listingHash, revokedAt: CHECKED_AT - HOUR_MS, reason: 'withdrawn' });
const activeSurface = [{ kind: 'catalog', status: 'active', readStatus: 'ok', catalogObservedAt: CHECKED_AT - HOUR_MS }];
const revokedSurface = [{ kind: 'catalog', status: 'revoked', readStatus: 'ok', catalogObservedAt: CHECKED_AT - HOUR_MS, binding: {
  sellerPrimaryClaim: seller, listingId: listing.listingId, listingVersion: listing.listingVersion, listingContentHash: listingHash,
  logicalAddress: `dacs1-revoked:${encodeAddressSegment(seller)}:${listing.listingId}:v${listing.listingVersion}`,
  markerAnchor: { kind: 'storage-program', locator: markerLocator }, markerContentHash: contentHash(marker),
} }];
const readMarker = async (anchor) => (anchor?.locator === markerLocator ? marker : null);

async function verdict(candidate, revocationSurfaces = activeSurface, read = readMarker, extra = {}) {
  const result = await readOnly.validateListing(candidate, { now: () => CHECKED_AT, revocationSurfaces, readMarker: read, ...extra });
  return { disposition: result.disposition, step: result.step, reason: result.reason };
}

function withBadIdentitySignature() {
  const draft = structuredClone(listing);
  delete draft.signature;
  draft.seller.identity.presentation.signatures[0].signature = listing.signature.value;
  return signWith('dacs-listing:v1:', draft);
}

const jsonResponse = (body) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });

// The purchase verifier over a Directory row and a chain that both serve the fixture Listing.
function purchaseVerifier() {
  const directory = createDirectoryClient({
    origin: ORIGIN,
    fetchImpl: async (input) => jsonResponse(new URL(input).pathname === '/api/dacs/listings'
      ? { listings: [summaryFor(listing, listingLocator, { observedAt: CHECKED_AT - HOUR_MS })] }
      : listing),
  });
  const chain = {
    rpcOrigin: 'https://rpc.invalid', network: 'testnet', evidenceMode: 'TEST',
    readStorageProgram: async (locator) => (locator === listingLocator
      ? { status: 'found', data: listing, owner: addressForClaim(seller) }
      : { status: 'indeterminate', reason: 'not served' }),
  };
  return verificationModule.createListingVerifier({ directory, chain, now: () => CHECKED_AT });
}

test('pure Listing validation retains the existing signature revocation and purchase-verifier verdicts', async () => {
  // The old paths hand out the pure module's own functions, so both callers run one implementation.
  assert.equal(listingModule.validateListing, readOnly.validateListing);
  assert.equal(listingModule.verifyComponent, readOnly.verifyComponent);
  assert.equal(listingModule.DEM_RAIL, readOnly.DEM_RAIL);
  assert.equal(verificationModule.checkCatalogObservation, readOnly.checkCatalogObservation);
  assert.equal(Object.hasOwn(readOnly, 'purchaseSupport'), false);

  // Signature and revocation verdicts. A good Listing passes its signature,
  // identity and revocation steps and stops at the rail step, as before.
  assert.deepEqual(await verdict(listing), { disposition: 'indeterminate', step: 8, reason: 'malformed-rail-authority' });
  const forged = { ...listing, signature: { ...listing.signature, value: withBadIdentitySignature().signature.value } };
  // The display resolution verifies the same Listing and keeps every earlier step's verdict.
  const display = { loadRailResolution: readOnly.displayRailResolution };
  assert.equal((await verdict(listing, activeSurface, readMarker, display)).disposition, 'verified');
  assert.deepEqual(await verdict(forged, activeSurface, readMarker, display), { disposition: 'rejected', step: 4, reason: 'listing-signature-invalid' });
  assert.deepEqual(await verdict(listing, revokedSurface, readMarker, display), { disposition: 'revoked', step: 5, reason: 'verified-revocation-marker' });
  assert.deepEqual(await verdict(forged), { disposition: 'rejected', step: 4, reason: 'listing-signature-invalid' });
  assert.deepEqual(await verdict(withBadIdentitySignature()), { disposition: 'rejected', step: 6, reason: 'identity-presentation-invalid' });
  assert.deepEqual(await verdict(listing, revokedSurface), { disposition: 'revoked', step: 5, reason: 'verified-revocation-marker' });
  assert.deepEqual(await verdict(listing, revokedSurface, async () => null), { disposition: 'indeterminate', step: 5, reason: 'marker-unreadable' });

  // The purchase-support policy keeps its held reason first, its reason order and its result shape.
  assert.deepEqual(listingModule.purchaseSupport(listing), {
    supported: false, reasons: [HELD], price: { amount: '2.5', currency: 'DEM', amountOs: '2500000000' }, payee: addressForClaim(seller),
  });
  const unsupported = { ...listing, pricing: { kind: 'auction', price: { amount: 'x', currency: 'USD' } }, acceptedRails: [], pipeline: [{ kind: 'negotiate-auction' }] };
  assert.deepEqual(listingModule.purchaseSupport(unsupported).reasons, [
    HELD, 'pricing is not fixed-price', 'price currency is not DEM', 'price amount is not a positive DEM decimal',
    'listing does not accept demos-native:DEM version 1', 'pipeline has no pay-dem phase on demos-native:DEM', 'negotiation is not fixed-price',
  ]);

  // The purchase verifier still reports that support check and is never transactable while it holds.
  const result = await purchaseVerifier().verify({ listingId: listing.listingId, version: listing.listingVersion, seller });
  assert.deepEqual(result.checks.filter((check) => !check.ok).map((check) => check.name), ['standard-reader-verified', 'v0.1-purchase-support']);
  assert.equal(result.checks.find((check) => check.name === 'v0.1-purchase-support').detail, HELD);
  assert.equal(result.transactable, false);
  assert.equal(result.eligibility, 'not-transactable');
  assert.equal(result.listing, undefined);
});

/** The fixture's draft with an extension padded to `bytes` canonical bytes. */
function draftOf(bytes) {
  const unsigned = structuredClone(listing);
  delete unsigned.signature;
  const padded = (text) => ({ ...unsigned, futureOptionalMetadata: text });
  return padded('x'.repeat(bytes - Buffer.byteLength(canonicalize(padded('')), 'utf8')));
}
/** Signs `draft` as a wallet does over the client's message, and counts how often the wallet is asked. */
function signThroughWallet(draft) {
  let asked = 0;
  const sign = (message) => { asked += 1; return wallet.signBytes(Buffer.from(message)).toString('base64url'); };
  try { return { listing: listingModule.attachListingSignature(draft, sign(listingModule.listingSigningMessage(draft))), asked }; } catch (error) { return { error, asked }; }
}

test('a wallet is asked once for a Listing draft of 16,384 canonical bytes, which readers accept once signed', () => {
  const draft = draftOf(16_384), signed = signThroughWallet(draft);
  assert.equal(signed.asked, 1);
  assert.deepEqual(signed.listing, signWith('dacs-listing:v1:', draft));
  assert.equal(isListing(signed.listing), true);
});

test('a wallet is never asked for a Listing draft of 16,385 canonical bytes, and its signature is not attached', () => {
  const draft = draftOf(16_385), message = 'the Listing draft has 16385 canonical bytes without its signature, over the 16384 bytes of DACS-1 §6.3.4; shorten its text, or publish the long text elsewhere '
    + 'and name it in offering.extendedDescriptionUrl with offering.extendedDescriptionHash';
  const { error, asked } = signThroughWallet(draft);
  assert.deepEqual([error.message, asked], [message, 0]);
  assert.throws(() => listingModule.attachListingSignature(draft, signWith('dacs-listing:v1:', draft).signature.value), { message });
});

test('a wallet is never asked for a value that is not a Listing draft, and its signature is not attached', () => {
  for (const draft of [{ ...draftOf(2_000), listingVersion: 0 }, { ...listing, listingVersion: 0 }, null]) {
    const { error, asked } = signThroughWallet(draft);
    assert.deepEqual([error.message, asked], ['the pinned SDK rejected this listing draft', 0]);
    assert.throws(() => listingModule.attachListingSignature(draft, listing.signature.value), { message: error.message });
  }
});

test('a signature the draft already has is replaced and does not count towards its size', () => {
  const draft = draftOf(16_384), signed = signWith('dacs-listing:v1:', draft);
  assert.deepEqual(signThroughWallet(signed), { listing: signed, asked: 1 });
  assert.deepEqual(signThroughWallet({ ...draft, signature: { value: 'A'.repeat(16_384) } }), { listing: signed, asked: 1 });
});

test('buildListingDraft names the size of a draft over 16,384 canonical bytes', () => {
  const build = (category) => listingModule.buildListingDraft({ identityBundle: listing.seller.identity, displayName: 'TEST seller', publicEndpoint: 'https://seller.example.test', listingId: 'TEST-size',
    listingVersion: 1, title: 'TEST title', description: 'TEST description', category, tags: ['test'], priceDem: '1', notBefore: CHECKED_AT });
  const padding = 16_384 - Buffer.byteLength(canonicalize(build('test.a')), 'utf8') + 1;
  assert.equal(Buffer.byteLength(canonicalize(build(`test.${'a'.repeat(padding)}`)), 'utf8'), 16_384);
  assert.throws(() => build(`test.${'a'.repeat(padding + 1)}`), /^Error: the Listing draft has 16385 canonical bytes/);
});

test('a signed Listing on chain can be whole for either order even when its size fails validation', () => {
  for (const bytes of [2_000, 16_384, 16_385]) {
    const signed = signWith('dacs-listing:v1:', draftOf(bytes));
    assert.equal(listingModule.isSignedListing(signed, { twoSided: false }), true);
    assert.equal(listingModule.isSignedListing(signed, { twoSided: true }), true);
    assert.equal(isListing(signed), bytes <= 16_384);
  }
  for (const twoSided of [false, true]) {
    assert.equal(listingModule.isSignedListing({ ...listing, listingVersion: 0 }, { twoSided }), false);
    assert.equal(listingModule.isSignedListing(draftOf(16_385), { twoSided }), false);
  }
});

test('bounded JSON transport marks declared and streamed oversized responses response_byte_limit', async () => {
  const MAX_BYTES = 64;
  const read = (response) => fetchBoundedJson('https://rpc.invalid/read', { fetchImpl: async () => response, timeoutMs: 1_000, maxBytes: MAX_BYTES });
  const assertTooLarge = (error) => {
    assert.equal(error.kind, 'invalid');
    assert.equal(error.code, RESPONSE_BYTE_LIMIT);
    assert.equal(error.message, 'response exceeds byte limit');
    return true;
  };

  // Declared: the content-length alone is over the limit.
  const declared = new Response('{}', { headers: { 'content-type': 'application/json', 'content-length': String(MAX_BYTES + 1) } });
  await assert.rejects(read(declared), assertTooLarge);

  // Streamed: the declaration is within the limit, the body that arrives is not.
  const chunk = new TextEncoder().encode(`"${'a'.repeat(MAX_BYTES)}"`);
  const streamed = new Response(new ReadableStream({ start(controller) { controller.enqueue(chunk); controller.close(); } }),
    { headers: { 'content-type': 'application/json', 'content-length': '2' } });
  await assert.rejects(read(streamed), assertTooLarge);
});
