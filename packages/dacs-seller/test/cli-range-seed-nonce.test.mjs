import assert from 'node:assert/strict';
import test from 'node:test';
// The shipped profile, in which an ordinary Listing keeps its session nonce. cli-range.test.mjs loads the two-sided one.
import { listingTermsFromConfig } from '../src/cli/config.mjs';
import { unsignedListingIdentity } from '../src/cli/listing-publication-record.mjs';
import { buildUnsignedIdentityBundle } from '../src/dacs/listing.mjs';
import { config, seller } from './helpers/range-listing.mjs';

test('only a price-range Listing drops the session nonce of its seed', () => {
  const input = { address: seller.split(':').at(-1), presentedAt: 1700000000000, sessionSeed: 'dacs-seller-listing:text:1' };
  const ordinary = buildUnsignedIdentityBundle(input);
  assert.deepEqual(unsignedListingIdentity(listingTermsFromConfig(config({ priceDem: '2.5' }), seller), input), ordinary);
  const range = unsignedListingIdentity(listingTermsFromConfig(config(), seller), input), { sessionNonce, ...bundle } = ordinary.bundle;
  assert.match(sessionNonce, /^[0-9a-f]{32,64}$/);
  assert.deepEqual(range.bundle, bundle);
  assert.notEqual(range.bundleHash, ordinary.bundleHash);
  assert.ok(!range.message.includes(sessionNonce));
});
