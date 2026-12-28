import { assertNewText } from './combining.mjs';
import { canonicalize } from '@kynesyslabs/dacs/canonical';

// The verifications a purchase asks for, each with the Listing the purchase
// already stored, or null at prepare. Public reads share the verifier.
const selections = new WeakMap();

// A directory may spell the order's signed Listing in decomposed form.
// Compare the whole Listing, including its signature, with bounded NFC.
function checkListing(listing, stored) {
  try { assertNewText(listing); } catch (error) {
    if (!stored || error.code !== 'canonical.combining_mark_limit' || canonicalize(listing) !== canonicalize(stored)) throw error;
  }
}

export function checkSelectedListing(query, listing) {
  if (selections.has(query)) checkListing(listing, selections.get(query));
}

export async function verifyNewListing(verifier, query, storedListing = null) {
  selections.set(query, storedListing);
  try {
    const result = await verifier.verify(query);
    checkListing(result?.listing, storedListing);
    return result;
  } finally {
    selections.delete(query);
  }
}

// The account and key have already selected this row. Only exact saved
// coordinates can reach the usual request-hash comparison above the limit.
export function checkPurchaseInput(request, accountId, idempotencyKey, existing) {
  const terms = existing?.terms;
  if (terms?.listing && request.listingId === terms.listing.listingId && request.version === terms.listing.version
    && request.seller === terms.seller?.claim && request.wallet === terms.buyer?.wallet) {
    assertNewText(request.protocol);
    return;
  }
  assertNewText({ request, accountId, idempotencyKey });
}
