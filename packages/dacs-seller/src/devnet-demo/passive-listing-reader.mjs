// The passive Listing reader: one read-only connection to a node on the approved TP-1 chain, over which a published Listing is
// read back and authenticated. It opens no wallet, key, journal or anchor, signs nothing and recovers nothing.
import { networkIdentityRecord } from '@kynesyslabs/dacs/rig';
import { rememberNetwork } from '@kynesyslabs/dacs/wire';
import { createNodeObserver, createNodeTransportOwner } from '@kynesyslabs/dacs-client/node-wallet';
import { createDemosSr2Adapter, createInMemoryDemosSr2Journal, refuseSimulatedReply } from '../dacs/demos-sr2-adapter.mjs';

// The transport authority of the reader's own connection; it names that connection and binds nothing.
const PASSIVE_LISTING_READER_AUTHORITY = 'dacs-passive-listing-reader';

/**
 * Opens a read-only connection at a canonical HTTPS root or an HTTP root pinned to the approved testnet.
 * Returns frozen `{ readPublishedListing, close }`. Throws OperationError(transport_mismatch) before any read
 * for other endpoints or a missing or non-function `fetchImpl`.
 *
 * `readPublishedListing({ logicalAddress, writer, signedProjection, nativeAddress, signal })` first checks the node's chain against
 * the approved identity record, then reads the Listing CREATE of `writer` and authenticates it against the included transaction
 * and, when given, the writer's `signedProjection`. Without one, and when the node's program answer names no creating transaction,
 * the CREATE is found in the writer's storage history and rebuilt; only a rebuilt content with the transaction's hash counts. It
 * resolves frozen `{ status: 'present', listing, receipt, signedProjection, demosEvidence, evidenceMode, finality: 'not-established' }`:
 * `signedProjection` is the signed CREATE that proved the Listing, and the receipt keeps the Demos labels but the read establishes no finality. It
 * rejects with the SR-2 adapter's `DemosSr2Error` (`writer-required`, `invalid`, or `indeterminate` with its cause, also for a node
 * on another chain), with `signal`'s reason once it is aborted, and with transport_closed after `close()`. Identity replies are limited
 * to 4 MiB, adapter replies to 1 MiB, name-index pages to 50 rows and the storage history to 2,000 rows in pages of 50 rows and 4 MiB. One 10 s deadline covers the read. Closing releases the reader.
 *
 * `keptBy(signedProjection, logicalAddress)` (optional) gives the adapter's `isKept` for a given `signedProjection`, from the host's journals.
 */
export function createPassiveListingReader({ endpoint, fetchImpl, keptBy } = {}) {
  // The observer's identity reads go through the same marker check as the adapter's later reads. A missing `fetchImpl`, or
  // one that is not a function, becomes `null`, which the owner refuses (it would otherwise fall back to the global `fetch`).
  const readFetch = typeof fetchImpl === 'function'
    ? async (url, options) => { const response = await fetchImpl(url, options); await refuseSimulatedReply(response); return response; }
    : null;
  // Pin the owner to the same approved chain the observer checks on every read.
  const network = rememberNetwork();
  const identityRecord = networkIdentityRecord();
  const owner = createNodeTransportOwner({ endpoint, transportAuthority: PASSIVE_LISTING_READER_AUTHORITY,
    chainIdentity: identityRecord.chainIdentity, fetchImpl: readFetch });
  const observer = createNodeObserver({ owner, reviewedNodeReplies: true });
  const adapter = createDemosSr2Adapter({ rpcUrl: endpoint, journal: createInMemoryDemosSr2Journal(), fetchImpl: owner.fetchImpl,
    identityRecord, observeIdentity: async ({ signal }) => (await observer.observe({ signal })).chainIdentity });

  async function readPublishedListing({ logicalAddress, writer, signedProjection, nativeAddress, signal } = {}) {
    network.assertSame();
    signal?.throwIfAborted();
    owner.currentLocal();
    const { artifact, receipt, signedProjection: proven, demosEvidence, evidenceMode } = await adapter.read(logicalAddress,
      { expectedWriter: writer, expectedArtifactKind: 'Listing', signedProjection, nativeAddress, signal, isKept: keptBy?.(signedProjection, logicalAddress) });
    return Object.freeze({ status: 'present', listing: artifact, receipt, signedProjection: proven, demosEvidence, evidenceMode, finality: 'not-established' });
  }

  return Object.freeze({ readPublishedListing, close: () => owner.close() });
}
