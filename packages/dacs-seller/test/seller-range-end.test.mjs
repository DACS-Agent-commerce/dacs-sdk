import assert from 'node:assert/strict';
import test from 'node:test';
import { listingPin } from '../src/dacs/purchase-protocol.mjs';
import { rangeEndAllowed, sellerRangeScope } from '../src/dacs/seller-range-scope.mjs';
import { sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import { accountingFixture } from './helpers/reservation-accounting-fixture.mjs';
import { seller, stageFields } from './helpers/range-listing.mjs';

const { listing } = stageFields().at(-1);
const base = { seller, listingPin: listingPin(listing), kind: 'rfq' };
const { notAfter, notBefore } = listing.validity;

test('A range bind requires a known end or the pinned Listing that omits it', async t => {
  const f = await accountingFixture(t);
  const bind = extra => f.store().bind({ ...base, ...extra });
  assert.throws(() => bind({}), TypeError);
  for (const end of [undefined, null, -1, 0.5, '200', Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => bind({ notAfter: end }), TypeError);
  }
  assert.throws(() => bind({ signedListing: listing, notAfter: notAfter + 1 }), TypeError);
  assert.equal(sellerStoreInternals(f.store()).range, null);
  bind({ signedListing: listing });
  assert.equal(sellerStoreInternals(f.store()).range.notAfter, notAfter);
});

test('A missing end in store metadata is not evidence of an open Listing', async t => {
  const f = await accountingFixture(t);
  f.store().bind({ ...base, notAfter });
  const { db } = sellerStoreInternals(f.store());
  db.exec("UPDATE peer_meta SET value = json_remove(value, '$.notAfter') WHERE key = 'config'");
  f.reopen();
  const read = () => sellerStoreInternals(f.store()).range;
  assert.equal(rangeEndAllowed(read(), notAfter + 1, notAfter - 1), false);
  assert.throws(() => f.store().bind({ ...base, notAfter: notAfter + 1 }));
  f.store().bind({ ...base, signedListing: listing });
  assert.equal(rangeEndAllowed(read(), notAfter, notAfter - 1), true);
  assert.equal(rangeEndAllowed(read(), notAfter + 1, notAfter - 1), false);
});

test('Only an exact pin for a Listing with no upper bound permits an open end', async t => {
  const f = await accountingFixture(t);
  const signedListing = { ...listing, validity: { notBefore } };
  const pin = listingPin(signedListing);
  assert.throws(() => f.store().bind({ ...base, signedListing }), TypeError);
  f.store().bind({ ...base, listingPin: pin, signedListing });
  f.reopen();
  const range = sellerStoreInternals(f.store()).range;
  assert.deepEqual(range, sellerRangeScope(signedListing, seller, pin));
  assert.equal(rangeEndAllowed(range, notAfter + 1, notAfter), true);
  assert.equal(rangeEndAllowed(range, notAfter + 7_230_001, notAfter), false);
});
