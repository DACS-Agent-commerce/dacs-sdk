// The seller's complete Listing history, read from its TP-1 node without a key: the storage programs the seller's address owns
// under the Listing's name prefix, through one bounded search page and bounded program reads. Nothing is signed or written.
import { listingAddress, logicalToStorageProgramName } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { LISTING_HISTORY_SCAN_LIMIT, isListingBody, listingRefusal } from './listing-publication-record.mjs';

const VERSION_SUFFIX = /^[1-9][0-9]*$/;

const historyUnavailable = (reason) => listingRefusal('listing_publication_unresolved', { detail: 'history-unavailable', cause: new Error(reason) });

/**
 * A keyless history scanner of the node at `endpoint` (the seller config's rpcUrl). Returns `scanOwnedListings({ owner,
 * prefix })`, which first checks the node's chain against the approved TP-1 identity, then resolves `{ status: 'ok', anchors:
 * [{ address, programName, value }] }` with the programs `owner` holds under the logical `prefix`, or `{ status:
 * 'indeterminate', reason }` for another chain, more than LISTING_HISTORY_SCAN_LIMIT candidates, or any failed or malformed
 * read. It opens no wallet, signer or journal.
 */
export function createListingHistoryScanner({ endpoint }) {
  let adapter = null;
  return async function scanOwnedListings({ owner, prefix }) {
    // The core adapter loads the chain SDK, which a Node wallet must load first in any process that builds one, so it loads
    // only when a scan runs.
    adapter ??= new (await import('@kynesyslabs/dacs/substrate')).DemosAdapter({ rpc: endpoint, chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity });
    try { await adapter.getChainIdentity(); } catch (error) { return { status: 'indeterminate', reason: `chain identity: ${error?.message ?? error}` }; }
    return adapter.scanOwnAnchorsByNamePrefix(prefix, { expectedOwner: owner, maxCandidates: LISTING_HISTORY_SCAN_LIMIT });
  };
}

// The version a scanned program holds. Throws history-unavailable unless it has an address, a name of the prefix and a version,
// and a Listing body of `listingId` and that version.
function programVersion(program, programPrefix, listingId) {
  const name = program?.programName;
  const suffix = typeof name === 'string' && name.startsWith(programPrefix) ? name.slice(programPrefix.length) : '';
  const version = VERSION_SUFFIX.test(suffix) ? Number(suffix) : Number.NaN;
  if (typeof program?.address !== 'string' || program.address.length === 0 || !Number.isSafeInteger(version)) {
    throw historyUnavailable(`the history holds a program named ${String(name)} that is not a Listing version`);
  }
  if (!isListingBody(program.value) || program.value.listingId !== listingId || program.value.listingVersion !== version) {
    throw historyUnavailable(`the history's program ${name} does not hold Listing ${listingId} version ${version}`);
  }
  return version;
}

/**
 * The complete history of the Listing `listingId` of `claim`, as `scanOwnedListings` finds it under `owner`: frozen `{ size,
 * highest }`, where `highest` is null for no version and otherwise frozen `{ listing, logicalAddress }` of version `size`.
 * Every program must be named for a version, versions must run from 1 with no gap or repeat, and each must hold a Listing body
 * of this id and version; its signature is left to the readback and its seller to the terms check. Throws
 * listing_publication_unresolved{history-unavailable}, with the reason as `cause`, for an indeterminate, malformed or
 * over-bound scan and for any program that breaks these rules.
 */
export async function scanListingHistory({ scanOwnedListings, owner, claim, listingId }) {
  const logicalPrefix = listingAddress(claim, listingId, 0).slice(0, -1);
  const programPrefix = logicalToStorageProgramName(logicalPrefix);
  const scan = await scanOwnedListings({ owner, prefix: logicalPrefix });
  if (scan?.status !== 'ok') throw historyUnavailable(`the history scan was not complete: ${scan?.reason ?? 'no answer'}`);
  if (!Array.isArray(scan.anchors) || scan.anchors.length > LISTING_HISTORY_SCAN_LIMIT) throw historyUnavailable('the history scan answered no list of at most the bound');
  const listings = new Map();
  for (const program of scan.anchors) {
    const version = programVersion(program, programPrefix, listingId);
    if (listings.has(version)) throw historyUnavailable(`the history holds version ${version} twice`);
    listings.set(version, program.value);
  }
  const size = listings.size;
  for (let version = 1; version <= size; version += 1) if (!listings.has(version)) throw historyUnavailable(`the history has no version ${version}`);
  if (size === 0) return Object.freeze({ size, highest: null });
  return Object.freeze({ size, highest: Object.freeze({ listing: listings.get(size), logicalAddress: listingAddress(claim, listingId, size) }) });
}
