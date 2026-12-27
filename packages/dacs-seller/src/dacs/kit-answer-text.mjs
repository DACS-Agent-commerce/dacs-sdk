import { finalityCommitmentAddress, isCanonicalJobId } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { isSavedText } from '../util/saved-text.mjs';
import { assertNewText } from '../util/combining.mjs';

const KIT_PAYMENT_OR_LATER_ROUTES = new Set([
  DACS_SELLER_HTTP_PATHS.payments,
  DACS_SELLER_HTTP_PATHS.bundleRequest,
  DACS_SELLER_HTTP_PATHS.bundleCountersignature,
  DACS_SELLER_HTTP_PATHS.bundleBuyerCopy,
]);

export const isPaymentOrLaterRoute = path => KIT_PAYMENT_OR_LATER_ROUTES.has(path);

// The loopback client has no purchase store. Only successful reads carry these
// retained fields. Check everything beside them and return the original answer.
function kitAnswerText(path, body, answer) {
  if (path === DACS_SELLER_HTTP_PATHS.state && answer?.proposal?.plan) {
    const proposal = { ...answer.proposal };
    delete proposal.plan;
    return { ...answer, proposal };
  }
  const input = answer?.value?.input;
  if (path === DACS_SELLER_HTTP_PATHS.context && answer?.disposition === 'present' && input?.verifiedListing?.listing) {
    const checked = { ...input, verifiedListing: { ...input.verifiedListing } };
    delete checked.verifiedListing.listing;
    if (isSavedText(input.seller?.identityBundle, input.verifiedListing.listing.seller?.identity)) {
      checked.seller = { ...input.seller };
      delete checked.seller.identityBundle;
    }
    return { ...answer, value: { ...answer.value, input: checked } };
  }
  if (path === DACS_SELLER_HTTP_PATHS.commitments && answer?.status === 'committed' && answer.publicSignedCreates && isCanonicalJobId(body.jobId)) {
    const publicSignedCreates = { ...answer.publicSignedCreates };
    delete publicSignedCreates[finalityCommitmentAddress(body.jobId)];
    return { ...answer, publicSignedCreates };
  }
  return answer;
}

export function assertKitAnswerText(path, status, body, answer) {
  if (isPaymentOrLaterRoute(path)) return;
  assertNewText(status === 200 ? kitAnswerText(path, body, answer) : answer);
}
