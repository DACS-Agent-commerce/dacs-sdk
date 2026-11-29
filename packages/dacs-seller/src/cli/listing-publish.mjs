// `dacs-seller listing publish`: confirms the seller's stored Listing publication from the chain and reports it. A stored
// stage 5 is read back freshly through the passive Listing reader against its exact Listing, CREATE reference and signed
// projection; nothing is signed, sent or written. Every other state is refused: records that disagree, a wallet CREATE for
// this Listing without stage records, and a publication that is not finished, which this command cannot yet resolve.
import { join } from 'node:path';
import { canonicalize, listingAddress, sha256Hex } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { createEffectHistory } from '../dacs/effect-history.mjs';
import { SELLER_WALLET_LANE } from '../devnet-demo/artifact-anchor.mjs';
import { authenticatedListingReadback } from '../devnet-demo/listing.mjs';
import { createPassiveListingReader } from '../devnet-demo/passive-listing-reader.mjs';
import { acquireSellerStateLock } from '../devnet-demo/seller-state-lock.mjs';
import { assertKitOperationAdmitted } from '../kit-operation-guard.mjs';
import { runtimeSupported } from '../seller-key.mjs';
import { SELLER_CONFIG_FILE, assertConfigBindsDirectory, assertSellerConfigComplete, listingTermsFromConfig, listingTermsFromListing, parseSellerConfig } from './config.mjs';
import { readConfigBytes, readStoredIdentity } from './init.mjs';
import { LISTING_HISTORY_SCAN_LIMIT, listingRefusal, readListingPublication, syncListingStages } from './listing-publication-record.mjs';

const PUBLISHED_STAGE = 5;

// The artifact anchor's operation ID of a wallet CREATE at `logicalAddress` for `claim` on the approved TP-1 chain, the only
// chain the seller's wallet and the passive reader accept.
const createOperationId = (claim, logicalAddress) => `demo/artifact/${sha256Hex(canonicalize([TP1_APPROVED_IDENTITY_RECORD.network,
  TP1_APPROVED_IDENTITY_RECORD.chainIdentity, claim, logicalAddress]))}`;

// True when the wallet CREATE lane holds a record for one of this Listing's first versions. Throws the history's own
// refusal for a lane that cannot be read whole: that is never proof that nothing was sent.
async function laneHoldsListingCreate(dataDirectory, claim, listingId) {
  const operations = new Set();
  for (let version = 1; version <= LISTING_HISTORY_SCAN_LIMIT; version += 1) operations.add(createOperationId(claim, listingAddress(claim, listingId, version)));
  const records = await createEffectHistory({ dataDirectory }).read(SELLER_WALLET_LANE);
  return records.some((record) => operations.has(record.operationId));
}

// True when `listing` has the seller `claim` and the terms the config gives; a Listing the kit would not build differs.
function sameTerms(listing, config, claim) {
  let terms;
  try { terms = listingTermsFromListing(listing); } catch (error) {
    if (error?.code === 'listing_terms_unrecognized') return false;
    throw error;
  }
  return canonicalize(terms) === canonicalize(listingTermsFromConfig(config, claim));
}

// The stored publication's stage 5 after a fresh authenticated readback and the stage barrier; refuses every other state.
async function confirmStoredPublication({ dataDirectory, config, claim, reader }) {
  const { listingId } = config.listing;
  const stages = await readListingPublication(dataDirectory, listingId);
  const laneHoldsCreate = await laneHoldsListingCreate(dataDirectory, claim, listingId);
  const published = stages.find((record) => record.stage === PUBLISHED_STAGE);
  if (published === undefined) {
    if (stages.length === 0 && laneHoldsCreate) throw listingRefusal('listing_records_disagree');
    throw listingRefusal('listing_publication_unresolved');
  }
  if (!sameTerms(published.listing, config, claim)) throw listingRefusal('listing_already_published');
  await authenticatedListingReadback({ reader, logicalAddress: published.logicalAddress, listing: published.listing,
    expectedReference: published.reference, signedProjection: published.signedProjection });
  await syncListingStages(dataDirectory, listingId);
  return published;
}

/**
 * Confirms the Listing publication stored in `dataDirectory` for its seller.json and writes `listing: <logical address>` and
 * `version: <listing version>` to `stdout`. It reads seller.json and checks it before it takes the seller state lock, then
 * holds the lock until the passive reader has closed; a reader that fails to close keeps the lock until this process exits.
 * `identity` supplies `validateMnemonic` and `deriveWalletIdentity`. It signs and sends nothing. Throws, among others,
 * kit_operation_guard_off, runtime_unsupported, SellerConfigError refusals, seller_state_locked, seller_identity_unavailable,
 * seller_key_*, listing_records_disagree, listing_already_published, listing_publication_unconfirmed{detail},
 * listing_publication_unresolved, listing_durability_failed and eb_history_unavailable.
 */
export async function runListingPublish({ dataDirectory, stdout, identity }) {
  assertKitOperationAdmitted('runListingPublish');
  if (!runtimeSupported(process.version)) throw listingRefusal('runtime_unsupported');
  const config = parseSellerConfig(await readConfigBytes(join(dataDirectory, SELLER_CONFIG_FILE)));
  assertConfigBindsDirectory(config, dataDirectory);
  assertSellerConfigComplete(config);
  const lock = await acquireSellerStateLock(dataDirectory);
  let reader = null, published;
  try {
    if (identity === undefined) throw listingRefusal('seller_identity_unavailable');
    const { claim } = await readStoredIdentity(config.keyPath, identity);
    reader = createPassiveListingReader({ endpoint: config.rpcUrl, fetchImpl: globalThis.fetch });
    published = await confirmStoredPublication({ dataDirectory, config, claim, reader });
  } finally {
    // A close that throws skips the release: the lock stays until this process exits.
    await reader?.close();
    lock.release();
  }
  stdout.write(`listing: ${published.logicalAddress}\nversion: ${published.listingVersion}\n`);
}
