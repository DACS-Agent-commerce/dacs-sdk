// The signed CREATEs an answer offers the buyer: the seller's own retained signed CREATE of the job's commitment (in the commit answer)
// and of the job's Deliverable (in a payments answer that says its delivery is ready), each read from its artifact anchor's journal.
// The buyer authenticates those bytes on chain itself (dacs-client buyer-chain-readback.mjs); with them it can confirm the commitment
// and read the Deliverable without asking the seller again.
import { finalityCommitmentAddress } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { deliverableAddress } from './purchase-protocol.mjs';

const COMMITMENT_KIND = 'FinalityCommitmentRecord';
const DELIVERABLE_KIND = 'Deliverable';
// The delivery states in which a payments answer points at the Deliverable; the buyer reads the Deliverable for the same two.
const DELIVERY_READY = new Set(['delivery-ready', 'delivered']);

// `answer` with the signed CREATE the anchor retains for one address and kind, or `answer` itself when it retains none (`null`).
// Rejects with the lookup's own error, and with an Error when the retained CREATE names another address or kind.
async function withRetainedCreate(anchor, answer, logicalAddress, artifactKind) {
  const projection = await anchor.retainedSignedCreate({ logicalAddress, artifactKind });
  if (projection === null || projection === undefined) return answer;
  const metadata = projection.content?.data?.[1]?.metadata;
  if (metadata?.logicalAddress !== logicalAddress || metadata.artifactKind !== artifactKind) {
    throw new Error('the retained signed CREATE names another address or kind than the one it was read for');
  }
  return { ...answer, publicSignedCreates: { [logicalAddress]: projection } };
}

/**
 * Returns the handler's `publicSignedCreates` callback over `anchor`, an artifact anchor with `retainedSignedCreate`. The callback
 * `(jobId, answer, path)` resolves with a copy of `answer` whose `publicSignedCreates` names one address, its value the projection exactly
 * as the anchor returned it: on the commit route the job's commitment; on the payments route, when `answer.delivery` is `delivery-ready` or
 * `delivered` for the job's Deliverable address, the job's Deliverable. It resolves with `answer` itself on every other route and answer,
 * and when the anchor holds no signed CREATE for the address (`null`). It rejects with the lookup's own error when the lookup throws, with
 * an Error when the projection names another address or kind, and when `jobId` is not canonical on a route that looks it up.
 */
export function publicSignedCreatesFor(anchor) {
  return async (jobId, answer, path) => {
    if (path === DACS_SELLER_HTTP_PATHS.commitments) return withRetainedCreate(anchor, answer, finalityCommitmentAddress(jobId), COMMITMENT_KIND);
    if (path !== DACS_SELLER_HTTP_PATHS.payments || !DELIVERY_READY.has(answer?.delivery?.status)) return answer;
    const logicalAddress = deliverableAddress(jobId);
    return answer.delivery.logicalAddress === logicalAddress ? withRetainedCreate(anchor, answer, logicalAddress, DELIVERABLE_KIND) : answer;
  };
}
