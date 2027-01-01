import { BASE_REQUIREMENT } from '@kynesyslabs/dacs';
import { fixtureIdentityBundle } from '../../packages/dacs-seller/test/fixtures/listings.mjs';
import { buildListingDraft, attachListingSignature, listingSigningMessage } from '../../packages/dacs-seller/src/dacs/listing.mjs';

export function signedListing(seller, time) {
  const draft = buildListingDraft({ listingId: 'fixture-report', listingVersion: 1, notBefore: time - 1000,
    identityBundle: fixtureIdentityBundle(seller, time - 1000, { sessionBound: false }), displayName: 'Fixture Seller',
    publicEndpoint: 'https://seller.example/agent', title: 'Fixture report', description: 'Simulated report',
    category: 'services.market-report', tags: [], priceDem: '2.5' });
  draft.buyerRequirement = structuredClone(BASE_REQUIREMENT);
  draft.buyerRequirement.required.push({ scheme: 'domain', recipeVersion: 1, verificationRequired: true,
    parameters: { verificationMethod: 'demos-gcr-domain' }, maxAge: 86400 });
  return attachListingSignature(draft, seller.signBytes(Buffer.from(listingSigningMessage(draft))).toString('hex'));
}
