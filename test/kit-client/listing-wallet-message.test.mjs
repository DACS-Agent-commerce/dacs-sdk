import test from 'node:test';
import assert from 'node:assert/strict';
import { contentHash } from '@kynesyslabs/dacs';
import { listingSigningMessage } from '../../packages/dacs-seller/src/index.mjs';
import { fixtureIdentityBundle, fixtureListing } from '../../packages/dacs-seller/test/fixtures/listings.mjs';
import { NOW, seller } from '../../packages/dacs-seller/test/helpers/protocol-fixture.mjs';
import { verifyDemosSignature } from '../../packages/dacs-client/src/signatures.mjs';

test('a seller wallet receives only an unsigned Listing and the buyer can verify the next one', () => {
  const calls = [];
  function offer(record) {
    const message = listingSigningMessage(record);
    calls.push(message);
    const signature = seller.signBytes(Buffer.from(message)).toString('base64url');
    assert.ok(verifyDemosSignature({ address: seller.address, message, signature }));
  }
  for (const now of [NOW, NOW + 1]) {
    const listing = fixtureListing(seller, { now });
    const draft = { ...listing };
    delete draft.signature;
    for (const other of [fixtureIdentityBundle(seller, now), listing]) {
      assert.throws(() => offer(other), /listing draft cannot be signed/);
    }
    const before = calls.length;
    offer(draft);
    assert.deepEqual(calls.slice(before), ['dacs-listing:v1:' + contentHash(draft)]);
  }
  assert.equal(calls.length, 2);
});
