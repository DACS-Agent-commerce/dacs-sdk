// The Listing a purchase reads again before its Agreement is on the chain: the one it stored is accepted whatever its text, and any other
// text over the combining-mark limit is refused before it is normalized. Real Listing verifier, eligibility reader and purchase service;
// the directory, the chain and the seller are stand-ins.
import { startWorld, T0 } from './helpers/wire-client-fixture.mjs'; // installs the admission hook before any client source loads
import test from 'node:test';
import assert from 'node:assert/strict';
import { contentHash } from '@kynesyslabs/dacs';
import { fixtureListing, fixtureLocator, summaryFor } from './fixtures/listings.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';
import { createListingEligibilityReader } from '../src/dacs/listing-eligibility-reader.mjs';
import { createListingVerifier } from '../src/dacs/verification.mjs';

const refused = { code: 'canonical.combining_mark_limit' };
const marks = (count) => `TEST ${'\u0315'.repeat(count)}`;

// A seller's Listing with `count` marks in its title, the scope the wire asks for, and a verifier whose directory and chain hold it.
function published(count, title = marks(count)) {
  const seller = createEphemeralWallet(), listing = fixtureListing(seller, { now: T0, title });
  const summary = summaryFor(listing, fixtureLocator('TEST-stored-listing'), { observedAt: T0 - 3_600_000 });
  const verifier = createListingVerifier({ now: () => T0,
    directory: { origin: 'https://directory.example.test', evidenceMode: 'TEST', findSummary: async () => summary, getListingDetail: async () => listing },
    chain: { rpcOrigin: 'https://rpc.example.test', network: 'testnet', evidenceMode: 'TEST', readStorageProgram: async () => ({ status: 'found', data: listing, owner: seller.address }) } });
  const scope = { seller: seller.claim, publicEndpoint: listing.seller.publicEndpoint, now: T0,
    listingPin: { listingId: listing.listingId, version: listing.listingVersion, contentHash: contentHash(listing) } };
  return { listing, read: (storedListing) => createListingEligibilityReader({ verifier, service: { kind: 'fixed-text' }, storedListing })(scope) };
}

test('the eligibility read checks a Listing that the purchase did not store before the text is normalized', async (t) => {
  const over = published(31), other = published(32).listing;
  // The stand-in chain is not the approved one, so a Listing whose text passes is still not transactable.
  await assert.rejects(over.read(over.listing), { code: 'listing_ineligible' });
  await assert.rejects(published(30).read(), { code: 'listing_ineligible' });
  const normalize = t.mock.method(String.prototype, 'normalize');
  await assert.rejects(over.read(), refused);
  assert.equal(normalize.mock.calls.some((call) => String(call.this) === marks(31)), false);
  await assert.rejects(over.read(other), refused);
});

test('a stored purchase whose Listing has thirty-one marks starts, and another text over the limit is refused', async (t) => {
  const { w, p, start } = await startWorld(t, { listing: { title: marks(31) } });
  const { listing } = p.get().state.protocol;
  p.factory.listingVerifier.verify = async () => ({ transactable: true, checks: [], listing: { ...listing, offering: { ...listing.offering, title: marks(32) } } });
  await assert.rejects(start(), refused);
  p.factory.listingVerifier.verify = async () => ({ transactable: true, checks: [], listing });
  assert.match((await start()).delegation.message, new RegExp(w.buyer.claim));
});

test('directory and chain reads recognize the stored Listing in decomposed form', async () => {
  const title = 'Cafe\u0301' + '\u0315'.repeat(30);
  const { listing, read } = published(31, title);
  const stored = structuredClone(listing);
  stored.offering.title = title.normalize('NFC');
  assert.notEqual(stored.offering.title, title);
  await assert.rejects(read(stored), { code: 'listing_ineligible' });
  stored.listingVersion++;
  await assert.rejects(read(stored), refused);
  await assert.rejects(read(), refused);
});
