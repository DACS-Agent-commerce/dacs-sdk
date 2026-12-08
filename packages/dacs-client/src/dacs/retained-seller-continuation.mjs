// The one place the buyer makes the wire's continuation capability. While the seller drains (its discovery proof says
// `ready: false`), it admits a request on a retained route only as a retry of work that may already have reached it, or as the
// next stage of a purchase whose previous stage is durably verified. A capability lives for one signing pass and is never saved.
import { contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as PATHS, retainedPurchaseContinuation } from '@kynesyslabs/dacs/wire';
import { OperationError } from '../client-errors.mjs';
import { claimForAddress } from '../signatures.mjs';
import { AGREEMENT_CONTEXT_SOURCE, agreementContextScope } from './agreement-context-consumer.mjs';
import { DEM_DELIVERY_CONTEXT_SOURCE, readBackDemDeliveryContext } from './dem-delivery-context-consumer.mjs';
import { SELLER_ANSWER_CLASS } from './seller-response-class.mjs';

const UNRESOLVED = new Set([SELLER_ANSWER_CLASS.UNKNOWN, SELLER_ANSWER_CLASS.SUSPENDED]);
const COMMITMENT_ROUTES = new Set([PATHS.commitments, PATHS.commitmentSignature]);

/** The Listing pin a purchase's terms fix: `{listingId, version, contentHash}`. */
export const purchaseListingPin = ({ terms: { listing } }) => ({ listingId: listing.listingId, version: listing.version, contentHash: listing.contentHash });

/**
 * Checks that `operation`'s saved DEM delivery context is still the one `demDeliveryContext` (the configured capability)
 * gives: the saved authority is the capability's, the saved scope hash is the purchase's context scope, and the capability's
 * readback answers present. Resolves `{disposition: 'present'}`. Throws OperationError(retained_context_unverified) for a
 * mismatch or any other readback answer; it reads, signs and sends nothing else.
 */
export async function revalidateClientContext({ operation, demDeliveryContext }) {
  const p = operation.state.protocol, saved = p.agreementContext;
  const unverified = (reason) => new OperationError('retained_context_unverified', `the purchase's DEM delivery context ${reason}; nothing was signed or sent`);
  if (!demDeliveryContext || saved?.source !== DEM_DELIVERY_CONTEXT_SOURCE || saved.authority !== demDeliveryContext.authority || !p.buyerBundle
    || saved.scopeHash !== contentHash(agreementContextScope({ operation, buyerBundle: p.buyerBundle, generatedAt: p.challengeScope?.generatedAt }))) throw unverified('differs from the configured one');
  const answer = await readBackDemDeliveryContext(demDeliveryContext, { jobId: operation.terms.protocol.jobId, buyer: claimForAddress(operation.terms.buyer.wallet) });
  if (answer.disposition !== 'present') throw unverified(`does not read back as present (${answer.reason})`);
  return { disposition: 'present' };
}

// The kind of continuation the purchase's durable records grant on `path`, or null. A stored request that may have reached the
// seller is a retry when its outcome is unresolved, and a proposal also when no saved result verifies, since only its answer
// gives that result. This holds after a verified context too: the seller may hold the proposal already. Otherwise a proposal
// follows a verified context, and a commitment a saved verified proposal result.
async function continuationKind({ operation, path, history, demDeliveryContext, savedResultValid }) {
  const p = operation.state.protocol, possible = history.classification.status === 'earlier-possible';
  if (possible && (UNRESOLVED.has(p.sellerRequests?.[path]?.lastClass) || (path === PATHS.proposals && !await savedResultValid()))) return 'retry';
  if (path === PATHS.proposals) {
    if (!p.planned || p.agreementContext?.source !== DEM_DELIVERY_CONTEXT_SOURCE) return null;
    await revalidateClientContext({ operation, demDeliveryContext });
    return 'next-stage';
  }
  return COMMITMENT_ROUTES.has(path) && await savedResultValid() ? 'next-stage' : null;
}

/**
 * Returns the wire's continuation capability for one request on a retained route (context, proposals, commitments or
 * commitments/signature) signed under a not-ready proof, or null when the purchase's records grant none; the wire then refuses
 * seller_not_ready before any signature. `operation` is the stored purchase, `text` the exact body bytes to sign, `endpoint`
 * the seller URL and `binding` the authentication's own TP-1 binding. `readHistory()` resolves the route's dispatch log
 * `{rows, classification, full}`; it is read only after the operator context check. `demDeliveryContext` is the configured
 * DEM delivery capability, and `savedResultValid()` resolves whether a saved proposal result still verifies.
 * Throws OperationError(operator_context_drain_refused) for a purchase with the operator Agreement context, before anything is
 * read, and OperationError(seller_dispatch_history_full) for a route with no room left; rejects with the history reader's, the
 * context check's or the result check's own refusal.
 */
export async function retainedSellerContinuation({ operation, path, text, readHistory, endpoint, binding, demDeliveryContext, savedResultValid }) {
  if ([operation.terms.protocol.agreementContext, operation.state.protocol.agreementContext?.source].includes(AGREEMENT_CONTEXT_SOURCE)) {
    throw new OperationError('operator_context_drain_refused', 'a purchase with the operator Agreement context is not continued while the seller drains; nothing was signed or sent');
  }
  const history = await readHistory();
  if (history.full) throw new OperationError('seller_dispatch_history_full', 'this seller route has registered its last attempt; nothing was signed or sent');
  const kind = await continuationKind({ operation, path, history, demDeliveryContext, savedResultValid });
  if (kind === null) return null;
  return retainedPurchaseContinuation(binding, { seller: operation.terms.seller.claim, publicEndpoint: endpoint, listingPin: purchaseListingPin(operation),
    buyer: operation.state.protocol.sessionDelegation.payload.buyer, jobId: operation.terms.protocol.jobId, path, bodyHash: sha256Hex(text), kind });
}
