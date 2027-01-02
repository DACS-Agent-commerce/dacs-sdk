// The buyer's trusted Listing eligibility reader for a new purchase. The wire asks it when an endpoint
// proof is made and again at each new-purchase request signature; every call re-reads the Listing from
// the chain, so no earlier answer is reused. The decision comes from the verified chain Listing and the
// locally configured service, never from the seller's discovery document.
import { BUYER_TALKS } from './negotiation-switch.mjs';
import { canonicalize } from '@kynesyslabs/dacs';
import { classifyPurchase, TP1_CAPABILITIES, TP1_COMMIT_PHASE } from '@kynesyslabs/dacs/wire';
import { isRecord } from './chain.mjs';
import { listingPin, protocolSupport } from './purchase-protocol.mjs';
import { observeWithDeadline, settleOnAbort } from '../util/http.mjs';
import { verifyNewListing } from '../util/purchase-text.mjs';

/** The aggregate deadline of one Listing eligibility read. */
const LISTING_READ_DEADLINE_MS = 10_000;
const LISTING_READ_TIMEOUT_MESSAGE = 'Listing eligibility read timed out';
// The two services a TP-1 seller can declare; a reader is built for exactly one of them.
const TP1_SERVICES = Object.freeze([
  Object.freeze({ kind: 'fixed-text' }),
  Object.freeze({ kind: 'pure-synchronous-text-module', configured: true, pure: true, deterministic: true, synchronous: true }),
]);

/** A Listing that cannot authorize a new purchase. `checks` are the failed checks, each `{name, ok: false, detail?}`. */
export class ListingIneligibleError extends Error {
  constructor(message, checks) {
    super(message);
    this.name = 'ListingIneligibleError';
    this.code = 'listing_ineligible';
    this.checks = checks;
  }
}

function tp1Service(service) {
  const declared = isRecord(service) ? canonicalize(service) : null;
  const match = TP1_SERVICES.find((shape) => canonicalize(shape) === declared);
  if (!match) throw new TypeError('service must be {kind: "fixed-text"} or the configured pure synchronous text module');
  return match;
}

const safeTime = (value) => Number.isSafeInteger(value) && value >= 0;
const check = (name, ok, detail) => ({ name, ok, ...(ok || detail === undefined ? {} : { detail }) });

// The Listing's validity in milliseconds; a Listing without `notAfter` does not end.
function listingWindow(listing) {
  const { notBefore, notAfter = Number.MAX_SAFE_INTEGER } = isRecord(listing.validity) ? listing.validity : {};
  return { notBefore, expiresAt: notAfter };
}

// The chain Listing must be the one the proof names, and a TP-1 purchase with a usable window.
function chainListingChecks(listing, scope, window, mode) {
  const support = protocolSupport(listing, mode);
  const validWindow = safeTime(window.notBefore) && safeTime(window.expiresAt);
  // The RFQ window must cover both the request and the completed read.
  const completedAt = mode === 'rfq' ? Date.now() : undefined;
  const current = mode !== 'rfq' || (safeTime(scope.now) && safeTime(completedAt) &&
    window.notBefore <= scope.now && scope.now <= completedAt && completedAt <= window.expiresAt);
  return [
    check('chain-listing-seller', listing.seller?.identity?.presentedBy === scope.seller),
    check('chain-listing-endpoint', listing.seller?.publicEndpoint === scope.publicEndpoint),
    check('chain-listing-pin', canonicalize(listingPin(listing)) === canonicalize(scope.listingPin)),
    check('tp1-protocol-support', support.supported, support.reasons.join('; ')),
    check('listing-validity-window', validWindow && current,
      validWindow ? 'the Listing is outside its validity window' : 'validity is not safe integer milliseconds'),
  ];
}

function eligibilityFrom(result, scope, service) {
  const fixed = isRecord(result) && result.transactable === true && isRecord(result.listing) && result.listing.pricing?.kind === 'fixed';
  const rfq = BUYER_TALKS && isRecord(result) && result.transactable === false && result.disposition === 'verified' &&
    classifyPurchase(result.verifiedListing).kind === 'rfq';
  if (!fixed && !rfq) {
    const failed = Array.isArray(result?.checks) ? result.checks.filter((entry) => entry?.ok !== true) : [];
    throw new ListingIneligibleError('the Listing is not transactable', failed);
  }
  const listing = rfq ? result.verifiedListing.listing : result.listing;
  const window = listingWindow(listing);
  const failed = chainListingChecks(listing, scope, window, rfq ? 'rfq' : undefined).filter((entry) => !entry.ok);
  if (failed.length > 0) throw new ListingIneligibleError('the chain Listing does not support this purchase', failed);
  return {
    seller: listing.seller.identity.presentedBy, publicEndpoint: listing.seller.publicEndpoint, listingPin: listingPin(listing),
    pricingKind: listing.pricing.kind, negotiation: listing.pipeline[0].kind, commitPhase: TP1_COMMIT_PHASE, rail: 'pay-dem', delivery: TP1_CAPABILITIES.delivery,
    service, output: TP1_CAPABILITIES.output, buyerRequestInput: false, ...window,
  };
}

/**
 * Creates the wire's `readListingEligibility` for one host. `verifier` is the host's trusted
 * `createListingVerifier` instance; `service` is `{kind: 'fixed-text'}` or `{kind:
 * 'pure-synchronous-text-module', configured: true, pure: true, deterministic: true, synchronous: true}`.
 * Throws TypeError for any other service or a verifier without `verify`. The reader takes the wire's
 * `{seller, publicEndpoint, listingPin, now}` and resolves the wire's VerifiedListingEligibility, with the
 * Listing's own validity window. It rejects with ListingIneligibleError when the Listing is
 * unsupported or its chain bytes do not match the scope, with OutboundError 'timeout' after 10,000 ms
 * (a later verifier answer is discarded), and with the verifier's own error unchanged. `storedListing` is the
 * Listing the purchase stored: it is read again whatever its text, and any other Listing over the
 * combining-mark limit rejects with canonical.combining_mark_limit before it is normalized. `partyCheck` is the saved
 * check of the order the reader is for; without it the Listing is read as for an ordinary order.
 */
export function createListingEligibilityReader({ verifier, service, storedListing = null, partyCheck }) {
  const selected = tp1Service(service);
  if (typeof verifier?.verify !== 'function') throw new TypeError('verifier must be the host Listing verifier');
  return async (scope) => {
    const query = { listingId: scope.listingPin.listingId, version: scope.listingPin.version, seller: scope.seller, fresh: true, ...(partyCheck === 'two-sided' && { partyCheck }) };
    const result = await observeWithDeadline(({ signal }) => settleOnAbort(verifyNewListing(verifier, query, storedListing), signal),
      { timeoutMs: LISTING_READ_DEADLINE_MS, timeoutMessage: LISTING_READ_TIMEOUT_MESSAGE });
    return eligibilityFrom(result, scope, selected);
  };
}
