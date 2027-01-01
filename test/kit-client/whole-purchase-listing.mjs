// Use the base DID requirement for the simulated two-sided listing, including
// the CLI's independent draft reconstruction. Never patch a signed listing.
import assert from 'node:assert/strict';
import { BASE_REQUIREMENT, NO_CHOICE, requirementFor } from '@kynesyslabs/dacs';
import * as listing from '../../packages/dacs-seller/src/dacs/listing.mjs';
export * from '../../packages/dacs-seller/src/dacs/listing.mjs';

const withRequirement = makeDraft => input => {
  const draft = makeDraft(input);
  const requirement = requirementFor(BASE_REQUIREMENT, NO_CHOICE, input.credentialAges);
  assert.equal(requirement.ok, true);
  // The Listing of a counterparty build already carries exactly this requirement.
  assert.deepEqual(draft.buyerRequirement, requirement.value);
  const buyerRequirement = structuredClone(requirement.value);
  if (['dated-domain', 'dated-commitment'].includes(process.argv[4])) {
    const domain = { scheme: 'domain', verificationRequired: true, recipeVersion: 1, maxAge: 86400,
      parameters: { verificationMethod: 'demos-gcr-domain' } };
    buyerRequirement.required.push(domain);
  }
  return { ...draft, buyerRequirement };
};

export const buildListingDraft = withRequirement(listing.buildListingDraft);
export const rebuildListingDraft = withRequirement(listing.rebuildListingDraft);
export const draftFromTerms = withRequirement(listing.draftFromTerms);
export const listingDraftTerms = withRequirement(listing.listingDraftTerms);
