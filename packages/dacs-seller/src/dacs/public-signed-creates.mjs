// The seller offers the retained signed CREATE of a fixed-price commitment
// and of the job's Deliverable and delivery evidence (in a payments answer that says its delivery is ready), each read from its artifact
// anchor's journal. The buyer authenticates those bytes on chain itself (dacs-client buyer-chain-readback.mjs); with them it can confirm
// the commitment and read the Deliverable and its evidence without asking the seller again.
import { finalityCommitmentAddress } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { deliverableAddress, deliveryEvidenceAddress } from './purchase-protocol.mjs';

const COMMITMENT_KIND = 'FinalityCommitmentRecord';
const DELIVERABLE_KIND = 'Deliverable';
const EVIDENCE_KIND = 'SettlementEvidence';
// The delivery states in which a payments answer points at the Deliverable; the buyer reads the Deliverable for the same two.
const DELIVERY_READY = new Set(['delivery-ready', 'delivered']);

// `answer` with the signed CREATE the anchor retains for one address and kind added to its `publicSignedCreates`, or `answer` itself
// when it retains none (`null`). Rejects with the lookup's own error, and with an Error when the retained CREATE names another address
// or kind.
async function withRetainedCreate(anchor, answer, logicalAddress, artifactKind) {
  const projection = await anchor.retainedSignedCreate({ logicalAddress, artifactKind });
  if (projection === null || projection === undefined) return answer;
  const metadata = projection.content?.data?.[1]?.metadata;
  if (metadata?.logicalAddress !== logicalAddress || metadata.artifactKind !== artifactKind) {
    throw new Error('the retained signed CREATE names another address or kind than the one it was read for');
  }
  return { ...answer, publicSignedCreates: { ...answer.publicSignedCreates, [logicalAddress]: projection } };
}

/**
 * Returns the handler's `publicSignedCreates` callback over `anchor`, an artifact anchor with `retainedSignedCreate`. The callback
 * `(jobId, answer, path)` resolves with a copy of `answer` whose `publicSignedCreates` names each address the anchor holds a signed
 * CREATE for, its value the projection exactly as the anchor returned it: on the commit route the fixed-price commitment; on the payments
 * route, when `answer.delivery` is `delivery-ready` or `delivered` for the job's Deliverable address, the job's Deliverable and then its
 * delivery evidence, looked up in that order. It resolves with `answer` itself on every other route and answer, and when the anchor holds
 * no signed CREATE for any looked-up address (`null`). It rejects with the lookup's own error when a lookup throws (a failed Deliverable
 * lookup starts no evidence lookup), with an Error when a projection names another address or kind, and when `jobId` is not canonical
 * on a route that looks it up.
 */
export function publicSignedCreatesFor(anchor) {
  return async (jobId, answer, path) => {
    if (path === DACS_SELLER_HTTP_PATHS.commitments) {
      if (answer?.commitment?.record?.pattern === 'rfq') return answer;
      return withRetainedCreate(anchor, answer, finalityCommitmentAddress(jobId), COMMITMENT_KIND);
    }
    if (path !== DACS_SELLER_HTTP_PATHS.payments) return answer;
    const pending = answer?.status === 'held' && answer.reason === 'payment_evidence_pending';
    const delivery = pending ? answer.deliveredEvidencePending?.delivery : answer?.delivery;
    if (!DELIVERY_READY.has(delivery?.status)) return answer;
    const logicalAddress = deliverableAddress(jobId);
    if (delivery.logicalAddress !== logicalAddress) return answer;
    if (pending) {
      try { return await withRetainedCreate(anchor, answer, logicalAddress, DELIVERABLE_KIND); }
      catch { return answer; }
    }
    const withDeliverable = await withRetainedCreate(anchor, answer, logicalAddress, DELIVERABLE_KIND);
    return withRetainedCreate(anchor, withDeliverable, deliveryEvidenceAddress(jobId), EVIDENCE_KIND);
  };
}
