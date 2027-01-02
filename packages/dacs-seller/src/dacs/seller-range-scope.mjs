import { canonicalize } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_LIMITS, classifyPurchase } from '@kynesyslabs/dacs/wire';

// Only the seller's verified Listing and its local pin select the unpriced scope.
export function sellerRangeScope(listing, seller, listingPin) {
  if (listing?.pricing?.kind !== 'negotiable') return null;
  const selection = classifyPurchase({ disposition: 'verified', listing, pin: listingPin });
  if (selection.kind !== 'rfq' || listing.seller.identity.presentedBy !== seller) {
    throw new TypeError('a seller range needs its own buyer-first Listing');
  }
  const { notAfter } = listing.validity;
  return Object.freeze({ seller, listingPin: Object.freeze({ ...listingPin }), ...(notAfter === undefined ? { openEnded: true } : { notAfter }) });
}

/** The end a store keeps for its range: `{ openEnded: true }` or `{ notAfter }`. The signed Listing decides it when it is given. */
export function sellerRangeEnd({ signedListing, seller, listingPin, notAfter }) {
  let end = notAfter;
  if (signedListing !== undefined) {
    const pinned = sellerRangeScope(signedListing, seller, listingPin);
    if (!pinned || (notAfter !== undefined && notAfter !== pinned.notAfter)) throw new TypeError('inconsistent range Listing');
    if (pinned.openEnded) return { openEnded: true };
    end = pinned.notAfter;
  }
  if (!Number.isSafeInteger(end) || end < 0) throw new TypeError('a range needs the Listing end');
  return { notAfter: end };
}

export function matchesRange(range, scope) {
  return scope?.seller === range.seller && canonicalize(scope.listingPin ?? null) === canonicalize(range.listingPin);
}

export function rangeEndAllowed(range, expiresAt, now) {
  return Number.isSafeInteger(now) && now >= 0 && Number.isSafeInteger(expiresAt) && expiresAt > now
    && expiresAt - now <= 7_200_000 + DACS_SELLER_HTTP_LIMITS.maxClockSkewMs
    && (range.notAfter === undefined ? range.openEnded === true : Number.isSafeInteger(range.notAfter) && expiresAt <= range.notAfter);
}
