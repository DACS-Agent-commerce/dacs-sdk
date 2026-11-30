// The signed CREATE a commit answer offers the buyer: the seller's own retained signed CREATE of the job's commitment, read from its
// artifact anchor's journal. The buyer authenticates those bytes on chain itself (dacs-client buyer-chain-readback.mjs); with them it can
// confirm the commitment without asking the seller again.
import { finalityCommitmentAddress } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';

const COMMITMENT_KIND = 'FinalityCommitmentRecord';

/**
 * Returns the handler's `publicSignedCreates` callback over `anchor`, an artifact anchor with `retainedSignedCreate`. The callback
 * `(jobId, answer, path)` resolves with `answer` itself on any route but the commit route, and when the anchor holds no signed CREATE
 * of the job's commitment (`null`). Otherwise it resolves with a copy of `answer` whose `publicSignedCreates` names that one address,
 * its value the projection exactly as the anchor returned it. Rejects with the lookup's own error when the lookup throws, and with an
 * Error when the projection names another address or kind.
 */
export function publicSignedCreatesFor(anchor) {
  return async (jobId, answer, path) => {
    if (path !== DACS_SELLER_HTTP_PATHS.commitments) return answer;
    const logicalAddress = finalityCommitmentAddress(jobId);
    const projection = await anchor.retainedSignedCreate({ logicalAddress, artifactKind: COMMITMENT_KIND });
    if (projection === null || projection === undefined) return answer;
    const metadata = projection.content?.data?.[1]?.metadata;
    if (metadata?.logicalAddress !== logicalAddress || metadata.artifactKind !== COMMITMENT_KIND) {
      throw new Error('the retained signed CREATE names another address or kind than the one it was read for');
    }
    return { ...answer, publicSignedCreates: { [logicalAddress]: projection } };
  };
}
