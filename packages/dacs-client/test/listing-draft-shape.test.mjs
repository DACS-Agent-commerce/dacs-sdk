import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalize } from '@kynesyslabs/dacs';
import { isSignedListing, listingSigningMessage, attachListingSignature } from '../src/dacs/listing.mjs';
import { createListingVerifier } from '../src/dacs/verification.mjs';
import { fixtureListing, summaryFor } from './fixtures/listings.mjs';

const now = 1_800_000_000_000;
const owner = '0x' + 'ab'.repeat(32);
const seller = 'did:demos:agent:' + owner.slice(2);
const listing = fixtureListing({ claim: seller, signBytes: () => Buffer.alloc(64) }, { now });
const { signature, ...draft } = listing;
const padded = { ...draft, extension: '' };
const over = { ...padded, extension: 'x'.repeat(16_385 - Buffer.byteLength(canonicalize(padded))) };
const damaged = { ...over, listingVersion: 0 };

test('only a whole Listing with a signature value can answer a fresh chain read', async () => {
  const directory = {
    findSummary: async () => summaryFor(listing, 'fixture', { observedAt: now }),
    getListingDetail: async () => listing,
  };
  // A Listing over the size limit counts as whole only for a two-sided order; an ordinary recheck asks again, as in Phase 0.
  for (const [data, answered, twoSided = answered] of [
    [{ seller: listing.seller, signature, extension: 'x'.repeat(17_000) }, false],
    [{ ...damaged, signature }, false], [over, false], [{ ...over, signature }, false, true], [listing, true],
  ]) {
    const chain = { readStorageProgram: async () => ({ status: 'found', owner, data }) };
    const verifier = createListingVerifier({ directory, chain, now: () => now });
    const result = await verifier.verify({ listingId: draft.listingId, version: 1, seller, fresh: true });
    if (data !== listing) assert.equal(result.transactable, false);
    assert.equal(result.chainAnswered, answered);
    assert.equal(isSignedListing(data), answered);
    assert.equal(isSignedListing(data, { twoSided: true }), twoSided);
  }
});

test('the envelope and the draft use the same read of the Listing fields', () => {
  let reads = 0;
  const data = { ...listing, get signature() { reads++; return signature; } };
  assert.equal(isSignedListing(data, { twoSided: true }), true);
  assert.equal(reads, 1);
});

test('the draft shape precedes the byte count in both signing checks', () => {
  for (const check of [listingSigningMessage, (value) => attachListingSignature(value, signature.value)]) {
    assert.throws(() => check(damaged), { message: 'the pinned SDK rejected this listing draft' });
    assert.throws(() => check(over), /16385 canonical bytes without its signature, over the 16384 bytes/);
  }
});
