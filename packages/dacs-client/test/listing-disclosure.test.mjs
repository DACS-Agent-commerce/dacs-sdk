import assert from 'node:assert/strict';
import test from 'node:test';
import { generateCanonicalJobId } from '@kynesyslabs/dacs';
import { purchaseSupport as clientSupport } from '../src/dacs/listing.mjs';
import * as client from '../src/dacs/purchase-protocol.mjs';
import { purchaseSupport as sellerSupport } from '../../dacs-seller/src/dacs/listing.mjs';
import * as seller from '../../dacs-seller/src/dacs/purchase-protocol.mjs';
import { config, stageFields } from '../../dacs-seller/test/helpers/range-listing.mjs';

const fixed = stageFields(config({ priceDem: '2.5' }))[4].listing;
const range = stageFields()[4].listing;
const generatedAt = 1700000000000;
const request = {
  jobId: generateCanonicalJobId({ timestamp: generatedAt, entropy: new Uint8Array(10).fill(1) }),
  buyerBundle: { presentedBy: 'did:demos:agent:' + '34'.repeat(32) },
  generatedAt,
};
const policies = [
  [undefined], ['none'], ['encrypted-anchored-recommended'],
  ['encrypted-anchored-required', /requires a stored transcript/],
  ['public', /transcript policy is unsupported/],
];

function withPolicy(source, policy) {
  const listing = structuredClone(source);
  if (policy === undefined) delete listing.terms.transcriptDisclosurePolicy;
  else listing.terms.transcriptDisclosurePolicy = policy;
  return listing;
}

for (const [side, purchaseSupport, protocol] of [['client', clientSupport, client], ['seller', sellerSupport, seller]]) {
  for (const support of [purchaseSupport, protocol.protocolSupport]) {
    test(`${side} ${support.name} checks fixed disclosure with and without a mode`, () => {
      for (const [policy, refusal] of policies) {
        const listing = withPolicy(fixed, policy);
        for (const result of [support(listing), support(listing, 'fixed')]) {
          assert.equal(result.supported, !refusal, policy);
          if (refusal) assert.match(result.reasons[0], refusal);
          else if (support === purchaseSupport) {
            assert.deepEqual(result.price, { amount: '2.5', currency: 'DEM', amountOs: '2500000000' });
          } else assert.deepEqual(result.phases, { commit: 1, payment: 2, delivery: 3 });
        }
        assert.equal(support(listing, 'rfq').supported, false, policy);
      }
    });

    test(`${side} ${support.name} admits private ranges only in RFQ mode without a price`, () => {
      for (const [policy, refusal] of policies) {
        const listing = withPolicy(range, policy);
        const result = support(listing, 'rfq');
        assert.equal(result.supported, !refusal, policy);
        assert.ok(!Object.hasOwn(result, 'price'));
        if (refusal) assert.match(result.reasons[0], refusal);
        for (const other of [support(listing), support(listing, 'fixed')]) {
          assert.equal(other.supported, false);
          // With BUYER_TALKS false, a buyer gets the fixed-price first reason regardless of transcript policy.
          if (side === 'client') {
            assert.equal(other.reasons[0], support === purchaseSupport ? 'pricing is not fixed-price'
              : 'pipeline is not negotiate-fixed-price -> commit-payee-bound-agreement -> pay-dem -> deliver-storage-program', policy);
            assert.doesNotMatch(other.reasons.join(' '), /price talk/);
          } else assert.match(other.reasons[0], refusal ?? /price talk is needed/);
        }
      }
    });
  }

  test(`${side} Agreement input requires a fixed price with supported disclosure`, () => {
    for (const [policy, refusal] of policies) {
      const listing = withPolicy(fixed, policy);
      const input = () => protocol.agreementInput({ ...request, listing });
      if (refusal) assert.throws(input, refusal);
      else assert.deepEqual(input().verifiedListing.listing, listing);
    }
    assert.throws(() => protocol.agreementInput({ ...request, listing: range }), /price talk is needed/);
  });
}

test('client checks disclosure on a prepared fixed Agreement input before derivation', () => {
  const input = client.agreementInput({ ...request, listing: fixed });
  for (const [policy, refusal] of policies) {
    if (!refusal) continue;
    const listing = withPolicy(fixed, policy);
    const verifiedListing = { disposition: 'verified', listing, pin: client.listingPin(listing) };
    assert.throws(() => client.planAgreementFromInput({ ...input, verifiedListing }), refusal);
  }
});
