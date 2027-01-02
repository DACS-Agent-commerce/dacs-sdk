import assert from 'node:assert/strict';
import test from 'node:test';
import { purchaseSupport } from '../src/dacs/listing.mjs';
import { DELEGATED_COMMAND_ROUTES, delegatedCommandRoutes } from '../src/dacs/seller-delegated-capabilities.mjs';
import { listingPin } from '../src/dacs/purchase-protocol.mjs';
import { matchesRange, rangeEndAllowed, sellerRangeScope } from '../src/dacs/seller-range-scope.mjs';
import { config, seller, stageFields } from './helpers/range-listing.mjs';

const { listing } = stageFields().at(-1);
const pin = listingPin(listing);
const range = sellerRangeScope(listing, seller, pin);

test('Only the local seller and exact Listing version select a range', () => {
  const other = { ...pin, version: pin.version + 1 };
  assert.throws(() => sellerRangeScope(listing, seller, other), TypeError);
  assert.throws(() => sellerRangeScope(listing, 'other', pin), TypeError);
  assert.equal(matchesRange(range, { seller, listingPin: pin }), true);
  assert.equal(matchesRange(range, { seller, listingPin: other }), false);
  assert.equal(matchesRange(range, { seller: 'other', listingPin: pin }), false);
  const fixed = stageFields(config({ priceDem: '2' })).at(-1).listing;
  assert.equal(sellerRangeScope(fixed, seller, listingPin(fixed)), null);
  assert.equal(purchaseSupport(fixed).supported, true);
  assert.equal(purchaseSupport(listing).supported, false);
  assert.deepEqual(purchaseSupport(listing).reasons, ['A price talk is needed. No price is agreed.']);
  assert.equal(delegatedCommandRoutes(false), DELEGATED_COMMAND_ROUTES);
  assert.equal(delegatedCommandRoutes(true, 'fixed'), delegatedCommandRoutes(true));
  const talk = delegatedCommandRoutes(true, 'rfq');
  assert.notDeepEqual(talk, delegatedCommandRoutes(true, 'fixed'));
  assert.equal(talk, delegatedCommandRoutes(false, 'rfq'));
  assert.throws(() => delegatedCommandRoutes(true, 'unknown'), TypeError);
});

test('Range sessions fit two hours plus clock skew and the Listing lifetime', () => {
  const now = listing.validity.notBefore;
  const last = listing.validity.notAfter;
  assert.equal(rangeEndAllowed(range, now, now), false);
  assert.equal(rangeEndAllowed(range, now + 7_230_000, now), true);
  assert.equal(rangeEndAllowed(range, now + 7_230_001, now), false);
  assert.equal(rangeEndAllowed(range, last, last - 1), true);
  assert.equal(rangeEndAllowed(range, last + 1, last - 1), false);
  assert.equal(rangeEndAllowed({ openEnded: true }, last + 1, last - 1), true);
  assert.equal(rangeEndAllowed({}, last + 1, last - 1), false, 'a range that names no end is not open-ended');
});
