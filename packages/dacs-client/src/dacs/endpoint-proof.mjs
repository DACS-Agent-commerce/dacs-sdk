// The buyer's endpoint proof for a purchase: the seller's signed discovery document, read from the
// verified chain Listing's exact public endpoint and verified by the wire. Internal: not exported from
// index.mjs, and it takes no endpoint, connector or proof option. Nothing here is saved: the proof
// exists only in the returned session, in this process.
import { checkSellerAnswer } from './seller-answer-text.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { canonicalize } from '@kynesyslabs/dacs';
import { DACS_SELLER_DISCOVERY_PATH, DACS_SELLER_HTTP_LIMITS, WireError, verifyEndpointProof } from '@kynesyslabs/dacs/wire';
import { OperationError } from '../client-errors.mjs';
import { createSellerHttpsConnector } from './seller-https-connector.mjs';

/** The whole discovery read, from before DNS to the last body byte. */
const DISCOVERY_DEADLINE_MS = 15_000;
/** The most response header bytes a discovery reply may carry. */
const DISCOVERY_RESPONSE_HEADER_BYTES = 16 * 1024;
const DISCOVERY_STATUS = 200;
const JSON_MEDIA_TYPE = 'application/json';
/** How far a proof's issue time may run ahead of the buyer's clock: the wire's own allowance at signing. */
const ISSUED_SKEW_MS = 60_000;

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
  checkSellerAnswer(response.body, DACS_SELLER_HTTP_LIMITS.maxDiscoveryBytes);
  return { bytes: response.body, orderRefusal: response.headers['dacs-order-refusal'] };
}

// The checks the wire makes at signing, repeated with no await before the key call: the proof is inside its own window and,
// for a new purchase, the Listing decision this signing pass read is inside the Listing's window.
function assertSignable(proof, pass, newPurchase, time) {
  if (!Number.isSafeInteger(time) || time < 0 || proof.payload.issuedAt > time + ISSUED_SKEW_MS || proof.payload.expiresAt <= time) throw new WireError('discovery_expired', 503);
  const decision = pass?.decision;
  if (newPurchase && !(decision && decision.notBefore <= time && decision.expiresAt >= time)) throw new WireError('listing_unsupported', 500);
}

// The actor connection, read again right before the key call, must still be the one this signing pass captured. A connection that
// cannot be read or canonicalized cannot authorize a signature either.
function assertSameConnection(currentLocal, localDigest) {
  let current;
  try { current = canonicalize(currentLocal()); } catch (cause) {
    throw new OperationError('tp1_local_binding_changed', 'the actor connection could not be read before signing', undefined, { cause });
  }
  if (current !== localDigest) throw new OperationError('tp1_local_binding_changed', 'the actor connection changed before signing');
}

/**
 * Reads the seller's discovery document at `listing.publicEndpoint`, the verified chain Listing's exact
 * string, and verifies the received bytes with the wire's `verifyEndpointProof`. `listing` is
 * `{seller, publicEndpoint, listingPin}`; `binding` and `local` are the buyer's TP-1 binding and current
 * connection; `now` is a clock function. `readListingEligibility` is the trusted Listing reader;
 * `readCommitmentReceipt`, `request`, `commitment`, `agreement` and `signedListing` are the wire's optional
 * continuation inputs. Returns the purchase's proof session:
 * - `proof`, the wire's opaque proof (`ready` may be false), and `readListingEligibility`, the reader it keeps;
 * - `runSign(work)` runs one signing pass with its own record of the Listing decision the wire reads in it;
 * - `guardSigner(inner, {newPurchase, currentLocal, localDigest})` returns a signer with `inner.claim` that, immediately
 *   before `inner.sign`, refuses WireError `discovery_expired` (503) outside the proof's window; when `newPurchase` is true,
 *   `listing_unsupported` (500) unless this pass read a decision whose window holds now; and last, with no await before the
 *   key call, OperationError `tp1_local_binding_changed` unless `canonicalize(currentLocal())` is still `localDigest`, the
 *   canonical connection the signing pass captured (a failed read is kept as the refusal's `cause`);
 * - `assertCurrent()` reads the Listing decision again and makes the same checks with no key call;
 * - `refresh()` reads and verifies discovery again and returns a new session; this one is unchanged.
 * Throws the connector's SellerHttpsConnectorError (timeout, address, TLS, network, oversized), WireError
 * `discovery_status_invalid` or `discovery_content_type_invalid` (503), the wire's own refusal, or the
 * reader's error, unchanged.
 */
export async function obtainEndpointProof(options) {
  const { listing, binding, local, now, readListingEligibility: reader, readCommitmentReceipt, request, commitment, agreement, signedListing } = options;
  const passes = new AsyncLocalStorage();
  // The wire keeps this reader with the proof; a decision it reads inside a signing pass is recorded for that pass only.
  const readListingEligibility = async (scope) => {
    const decision = await reader(scope);
    const pass = passes.getStore();
    if (pass) pass.decision = decision;
    return decision;
  };
  const { bytes, orderRefusal } = await readDiscovery(listing.publicEndpoint);
  const proof = await verifyEndpointProof(bytes, { listing, binding, local, now: now(), readListingEligibility, readCommitmentReceipt, request, commitment, agreement, signedListing });
  const runSign = (work) => passes.run({ decision: null }, work);
  return Object.freeze({
    proof, orderRefusal, readListingEligibility, runSign,
    guardSigner: (inner, { newPurchase, currentLocal, localDigest }) => ({ claim: inner.claim, sign(...args) {
      assertSignable(proof, passes.getStore(), newPurchase, now());
      assertSameConnection(currentLocal, localDigest);
      return inner.sign(...args);
    } }),
    assertCurrent: () => runSign(async () => {
      await readListingEligibility({ ...listing, now: now() });
      assertSignable(proof, passes.getStore(), true, now());
    }),
    refresh: () => obtainEndpointProof(options),
  });
}
