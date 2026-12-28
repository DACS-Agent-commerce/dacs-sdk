import { types as nodeTypes } from 'node:util';
import { admitRawJson } from '@kynesyslabs/dacs/canonical';
import { DACS_SELLER_HTTP_LIMITS, DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { assertNewText } from '../util/combining.mjs';
import { isSavedText } from '../util/saved-text.mjs';

const PAYMENT_OR_LATER_ROUTES = new Set([
  DACS_SELLER_HTTP_PATHS.payments,
  DACS_SELLER_HTTP_PATHS.bundleRequest,
  DACS_SELLER_HTTP_PATHS.bundleCountersignature,
  DACS_SELLER_HTTP_PATHS.bundleBuyerCopy,
]);
const HANDED_OUT_STATUSES = new Set([
  'payment_handoff',
  'broadcast_reported',
  'payment_uncertain',
  'payment_mismatch',
  'settled_verified',
]);

export const isPaymentOrLaterRoute = (route) => PAYMENT_OR_LATER_ROUTES.has(route);

export function hasOrderPayment(row) {
  const protocol = row?.state?.protocol;
  return Boolean(
    HANDED_OUT_STATUSES.has(row?.status)
    || protocol?.transfer?.txHash
    || protocol?.sellerRequests?.[DACS_SELLER_HTTP_PATHS.payments]
    || protocol?.sellerSuspension?.path === DACS_SELLER_HTTP_PATHS.payments
    || Object.values(protocol?.delegatedCommandHandoffs ?? {}).some((entry) => entry?.route === DACS_SELLER_HTTP_PATHS.payments),
  );
}

/** The signing plan a purchase row saved, whose Agreement a seller's state answer repeats, or null before one is saved. */
export const savedPlanOf = (row) => row?.state?.protocol?.planned?.plan ?? null;

// Only saved fields for this route are omitted from the text check.
function withoutSavedText(answer, savedPlan, savedListing) {
  const input = answer?.value?.input;
  if (savedListing && isSavedText(input?.verifiedListing?.listing, savedListing)) {
    const checked = { ...input, verifiedListing: { ...input.verifiedListing } };
    delete checked.verifiedListing.listing;
    if (isSavedText(input.seller?.identityBundle, savedListing.seller?.identity)) {
      checked.seller = { ...input.seller };
      delete checked.seller.identityBundle;
    }
    return { ...answer, value: { ...answer.value, input: checked } };
  }
  if (!isSavedText(answer?.proposal?.plan, savedPlan)) return answer;
  const proposal = { ...answer.proposal };
  delete proposal.plan;
  return { ...answer, proposal };
}

// Check newly received answers on routes before payment. Payment, post-payment,
// late, lookup and resume answers skip this check. The authenticator still owns
// the original bytes and the classification of an answer it cannot admit as JSON.
// State can repeat the saved plan and context can repeat the saved Listing and its seller identity.
export function checkSellerAnswer(bytes, maxBytes = DACS_SELLER_HTTP_LIMITS.maxResponseBodyBytes, savedPlan = null, savedListing = null) {
  let value;
  try { value = admitRawJson(bytes, { maxBytes }); }
  catch {
    // Session answers use JSON.parse. Check that view too when another
    // profile rule (for example a number) leaves it to the route to refuse.
    if (!nodeTypes.isUint8Array(bytes) || bytes.byteLength > maxBytes) return;
    try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { return; }
  }
  const answer = value?.result?.answer;
  try { assertNewText(value); } catch (error) {
    if (savedPlan === null && savedListing === null) throw error;
    const checked = withoutSavedText(answer === undefined ? value : answer, savedPlan, savedListing);
    assertNewText(answer === undefined ? checked : { ...value, result: { ...value.result, answer: checked } });
  }
  const creates = answer?.publicSignedCreates;
  const texts = creates && typeof creates === 'object' ? Object.values(creates) : [];
  for (const text of [answer?.signedProjection, ...texts]) {
    if (typeof text !== 'string') continue;
    let create;
    try { create = JSON.parse(text); } catch { continue; }
    assertNewText(create);
  }
}
