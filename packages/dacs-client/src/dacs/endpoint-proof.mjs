// The buyer's endpoint proof for a purchase: the seller's signed discovery document, read from the
// verified chain Listing's exact public endpoint and verified by the wire. Internal: not exported from
// index.mjs, and it takes no endpoint, connector or proof option. Nothing here is saved: the proof
// exists only in the returned value.
import { DACS_SELLER_DISCOVERY_PATH, DACS_SELLER_HTTP_LIMITS, WireError, verifyEndpointProof } from '@kynesyslabs/dacs/wire';
import { createSellerHttpsConnector } from './seller-https-connector.mjs';

/** The whole discovery read, from before DNS to the last body byte. */
const DISCOVERY_DEADLINE_MS = 15_000;
/** The most response header bytes a discovery reply may carry. */
const DISCOVERY_RESPONSE_HEADER_BYTES = 16 * 1024;
const DISCOVERY_STATUS = 200;
const JSON_MEDIA_TYPE = 'application/json';

// The media type before any parameters, without letter case; a missing header has none.
const mediaType = (contentType) => (typeof contentType === 'string' ? contentType.split(';')[0].trim().toLowerCase() : '');

// One bounded GET. Any status but 200 is refused unread, so a redirect is never followed.
async function readDiscovery(publicEndpoint) {
  const response = await createSellerHttpsConnector().send({
    origin: publicEndpoint, path: DACS_SELLER_DISCOVERY_PATH, method: 'GET', headers: { accept: JSON_MEDIA_TYPE },
    deadlineMs: DISCOVERY_DEADLINE_MS, maxResponseBytes: DACS_SELLER_HTTP_LIMITS.maxDiscoveryBytes, maxResponseHeaderBytes: DISCOVERY_RESPONSE_HEADER_BYTES,
  });
  if (response.status !== DISCOVERY_STATUS) throw new WireError('discovery_status_invalid', 503);
  if (mediaType(response.headers['content-type']) !== JSON_MEDIA_TYPE) throw new WireError('discovery_content_type_invalid', 503);
  return response.body;
}

/**
 * Reads the seller's discovery document at `listing.publicEndpoint`, the verified chain Listing's exact
 * string, and verifies the received bytes with the wire's `verifyEndpointProof`. `listing` is
 * `{seller, publicEndpoint, listingPin}`; `binding` and `local` are the buyer's TP-1 binding and current
 * connection; `now` is a clock function read once for the wire. `readListingEligibility` is the trusted
 * Listing reader; `readCommitmentReceipt`, `request`, `commitment`, `agreement` and `signedListing` are
 * the wire's optional continuation inputs. Returns `{proof, readListingEligibility}`, with the wire's
 * opaque proof (`ready` may be false). Throws the connector's SellerHttpsConnectorError (timeout, address,
 * TLS, network, oversized), WireError `discovery_status_invalid` or `discovery_content_type_invalid`
 * (503), or the wire's own refusal, or the reader's error, unchanged.
 */
export async function obtainEndpointProof({ listing, binding, local, now, readListingEligibility, readCommitmentReceipt, request, commitment, agreement, signedListing }) {
  const bytes = await readDiscovery(listing.publicEndpoint);
  const proof = await verifyEndpointProof(bytes, { listing, binding, local, now: now(), readListingEligibility, readCommitmentReceipt, request, commitment, agreement, signedListing });
  return { proof, readListingEligibility };
}
