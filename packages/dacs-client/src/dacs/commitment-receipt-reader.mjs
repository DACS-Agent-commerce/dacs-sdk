// The commitment receipt reader a committed purchase hands the wire. The wire
// calls it with the seller's offered anchored commitment on every continuing or
// committed read request; each call authenticates that exact offer afresh
// against the chain through the buyer's own pinned source and the purchase's
// retained Listing, Agreement and original signed CREATE. Nothing is cached.
// Its chain identity comes from the source pin, never from discovery or an
// offered receipt.
import { canonicalize, contentHash, isCanonicalJobId } from '@kynesyslabs/dacs';
import { isDevnetAgreementTransport } from '../wallet/devnet-native-transport.mjs';
import { signedCreateBytes } from './buyer-chain-readback.mjs';

// One deadline for all the source reads of one receipt check, in ms.
const COMMITMENT_RECEIPT_READ_DEADLINE_MS = 10_000;
const SUBSTRATE = 'demos';
const PURCHASE_KEYS = ['agreement', 'jobId', 'listing', 'seller', 'signedProjection'];

// The rejection of a receipt check that passed its deadline; a later answer is discarded.
class CommitmentReceiptTimeoutError extends Error {
  constructor() { super(`the commitment receipt check passed its ${COMMITMENT_RECEIPT_READ_DEADLINE_MS} ms deadline`); this.name = 'CommitmentReceiptTimeoutError'; this.code = 'commitment_receipt_timeout'; }
}

// Settles as `work` does, or rejects with a timeout once the deadline passes. An answer that arrives after the
// deadline, by `now` or by the timer, is discarded.
function withinDeadline(work, now) {
  const startedAt = now();
  let timer;
  const expired = new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new CommitmentReceiptTimeoutError()), COMMITMENT_RECEIPT_READ_DEADLINE_MS); });
  const answered = work().then((verdict) => {
    if (now() - startedAt >= COMMITMENT_RECEIPT_READ_DEADLINE_MS) throw new CommitmentReceiptTimeoutError();
    return verdict;
  });
  return Promise.race([answered, expired]).finally(() => clearTimeout(timer));
}

// Whether the offered record is the retained CREATE's own: the same canonical bytes, and both the record's and the
// receipt's content hash equal to the one the CREATE names. A record that fails to hash is not the retained one.
function offersRetainedRecord(signedProjection, anchored) {
  const op = signedCreateBytes(signedProjection)?.content?.data?.[1];
  if (op?.data === undefined || typeof op.metadata?.contentHash !== 'string') return false;
  try {
    return canonicalize(anchored.record) === canonicalize(op.data) && contentHash(anchored.record) === op.metadata.contentHash
      && anchored.anchorReceipt?.contentHash === op.metadata.contentHash;
  } catch { return false; }
}

/**
 * Builds the receipt reader of one committed purchase. `purchase` is exactly `{ agreement, listing, seller, jobId,
 * signedProjection }` from the retained purchase; `signedProjection` is its original signed commitment CREATE, and
 * without it each call answers `indeterminate`. An offered record whose canonical bytes, content hash or receipt content
 * hash differ from that CREATE's stored record also answers `indeterminate`, before any source read. `now` measures the deadline. Returns the wire's reader function with
 * its own read-only `chainIdentity`, the source pin's. Each call answers `valid`, `invalid` or `indeterminate`, or
 * rejects with a failed source read's refusal (its `cause` is the read's error) or, after 10,000 ms, an error with code
 * `commitment_receipt_timeout`.
 * Throws TypeError for a readback without `verifyOfferedCommitment`, a source that is not the buyer's pinned
 * Agreement transport, or another purchase shape; nothing is read then.
 */
export function createCommitmentReceiptReader({ chainReadback, sourceCapability, purchase, now }) {
  if (typeof chainReadback?.verifyOfferedCommitment !== 'function') throw new TypeError('the commitment receipt reader requires a chain readback that verifies an offered commitment');
  if (!isDevnetAgreementTransport(sourceCapability)) throw new TypeError('the commitment receipt reader requires the buyer\'s own pinned source transport');
  if (purchase === null || typeof purchase !== 'object' || Object.keys(purchase).sort().join() !== PURCHASE_KEYS.join() || !isCanonicalJobId(purchase.jobId)) {
    throw new TypeError('the commitment receipt reader requires exactly the retained agreement, listing, seller, jobId and signedProjection');
  }
  if (typeof now !== 'function') throw new TypeError('the commitment receipt reader requires a clock');
  const { chainIdentity } = sourceCapability.pins;
  const { agreement, listing, seller, jobId, signedProjection } = purchase;
  const read = async (anchored, chain) => {
    if (chain?.chainIdentity !== chainIdentity || chain.substrate !== SUBSTRATE || signedProjection === undefined
      || agreement?.jobId !== jobId || anchored?.record?.jobId !== jobId || !offersRetainedRecord(signedProjection, anchored)) return 'indeterminate';
    return withinDeadline(() => chainReadback.verifyOfferedCommitment({ agreement, listing, seller, signedProjection, anchored }), now);
  };
  Object.defineProperty(read, 'chainIdentity', { value: chainIdentity, enumerable: true });
  return Object.freeze(read);
}
