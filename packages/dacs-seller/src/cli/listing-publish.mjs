// `dacs-seller listing publish`: reads a stored stage 5 back freshly through the passive Listing reader against its exact
// Listing, CREATE reference and signed projection, and reports it. With no stage and no wallet CREATE for this Listing, it
// scans the seller's complete Listing history on the node and adopts the highest version as stage 5 once it reads back. It
// signs and sends nothing, and writes only an adopted stage 5. Terms no TP-1 Listing may carry are refused on every path,
// before any state is chosen. Every other state is refused: records that disagree, a wallet CREATE for this Listing without stage records, a
// history it cannot read whole, a stored intent of another seller or other terms, a new Listing past the seller's 32 Listing
// pins, an empty history and an unfinished publication.
import { join } from 'node:path';
import { canonicalize, contentHash, listingAddress, sha256Hex } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD, isPublicEndpoint } from '@kynesyslabs/dacs/wire';
import { addressForClaim } from '../dacs/demos-claims.mjs';
import { createEffectHistory } from '../dacs/effect-history.mjs';
import { isReportableTitle, normalizeDemAmount } from '../dacs/listing.mjs';
import { SELLER_WALLET_LANE } from '../devnet-demo/artifact-anchor.mjs';
import { authenticatedListingReadback } from '../devnet-demo/listing.mjs';
import { createPassiveListingReader } from '../devnet-demo/passive-listing-reader.mjs';
import { acquireSellerStateLock } from '../devnet-demo/seller-state-lock.mjs';
import { assertKitOperationAdmitted } from '../kit-operation-guard.mjs';
import { runtimeSupported } from '../seller-key.mjs';
import { SELLER_CONFIG_FILE, SellerConfigError, assertConfigBindsDirectory, assertSellerConfigComplete, listingTermsFromConfig, listingTermsFromListing,
  parseSellerConfig } from './config.mjs';
import { readConfigBytes, readStoredIdentity } from './init.mjs';
import { createListingHistoryScanner, scanListingHistory } from './listing-history-scan.mjs';
import { LISTING_HISTORY_SCAN_LIMIT, listingRefusal, publishListingStage, readListingPublication, syncListingStages } from './listing-publication-record.mjs';

const PUBLISHED_STAGE = 5;
// A seller's discovery document names at most this many Listing pins.
const MAX_RETAINED_LISTING_PINS = 32;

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
  try { return canonicalize(listingTermsFromListing(listing)) === canonicalize(listingTermsFromConfig(config, claim)); } catch (error) {
    if (error?.code === 'listing_terms_unrecognized') return false;
    throw error;
  }
}

/**
 * Refuses Listing terms (listingTermsFromConfig's projection) that no TP-1 Listing may carry, before anything is signed:
 * SellerConfigError `seller_config_invalid` at `publicOrigin` for an endpoint that is not a public https origin, at
 * `listing.priceDem` for a price that is not a positive DEM amount of at most 2^53 - 1 OS, and at `listing.title` for a title
 * the purchased report cannot carry (empty or over 200 characters). Returns nothing.
 */
export function assertTp1ListingTerms(terms) {
  let origin = null;
  try { origin = new URL(terms.publicEndpoint).origin; } catch { /* refused below */ }
  if (!isPublicEndpoint(terms.publicEndpoint) || origin !== terms.publicEndpoint) throw new SellerConfigError('seller_config_invalid', 'publicOrigin');
  try {
    if (BigInt(normalizeDemAmount(terms.priceDem).amountOs) > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('the price is over the bound');
  } catch (cause) { throw new SellerConfigError('seller_config_invalid', 'listing.priceDem', cause); }
  if (!isReportableTitle(terms.title)) throw new SellerConfigError('seller_config_invalid', 'listing.title');
}

// Refuses listing_pin_capacity when a new Listing would take the seller past MAX_RETAINED_LISTING_PINS published ones; an
// unreadable or inconsistent pin view refuses listing_publication_unresolved{history-unavailable}. The view's module also builds
// the seller wallet, so it is loaded only here, where it is needed.
async function assertPinCapacity(dataDirectory) {
  const { readRetainedListingPins } = await import('./seller-composition.mjs');
  if ((await readRetainedListingPins(dataDirectory)).size >= MAX_RETAINED_LISTING_PINS) throw listingRefusal('listing_pin_capacity');
}

// Adopts the highest version of the seller's complete on-chain history: its seller and terms must be the config's, and a fresh
// authenticated readback yields the reference that stage 5 keeps. A history with no version is a new Listing: a full set of
// pins refuses it, and otherwise it stops, because new publication is not built here. Returns the published stage 5 after the
// stage barrier.
async function adoptPublishedListing({ dataDirectory, config, claim, reader }) {
  const { listingId } = config.listing;
  const scanOwnedListings = createListingHistoryScanner({ endpoint: config.rpcUrl });
  const { highest } = await scanListingHistory({ scanOwnedListings, owner: addressForClaim(claim), claim, listingId });
  if (highest === null) {
    await assertPinCapacity(dataDirectory);
    throw listingRefusal('listing_publication_unresolved');
  }
  const { listing, logicalAddress } = highest;
  if (!sameTerms(listing, config, claim)) throw listingRefusal('listing_already_published');
  const { reference, receipt } = await authenticatedListingReadback({ reader, logicalAddress, listing, expectedReference: null, signedProjection: null });
  const published = await publishListingStage(dataDirectory, listingId, PUBLISHED_STAGE, { origin: 'adopted', listing, logicalAddress,
    listingVersion: listing.listingVersion, reference, signedProjection: null, contentHash: contentHash(listing), observedAt: receipt.observedAt });
  await syncListingStages(dataDirectory, listingId);
  return published;
}

// Refuses a stored, unfinished attempt that this key and seller.json cannot continue: seller_key_claim_mismatch for an intent of
// another seller, and listing_terms_differ_from_attempt for one whose terms seller.json no longer gives. The attempt is kept.
function assertSameAttempt([intent], config, claim) {
  if (intent.terms.seller !== claim) throw listingRefusal('seller_key_claim_mismatch');
  if (canonicalize(intent.terms) !== canonicalize(listingTermsFromConfig(config, claim))) throw listingRefusal('listing_terms_differ_from_attempt');
}

// The stored publication's stage 5 after a fresh authenticated readback and the stage barrier, or an adopted one when there
// is no stage and no wallet CREATE for this Listing; refuses every other state.
async function confirmStoredPublication({ dataDirectory, config, claim, reader }) {
  const { listingId } = config.listing;
  const stages = await readListingPublication(dataDirectory, listingId);
  const laneHoldsCreate = await laneHoldsListingCreate(dataDirectory, claim, listingId);
  assertTp1ListingTerms(listingTermsFromConfig(config, claim));
  const published = stages.find((record) => record.stage === PUBLISHED_STAGE);
  if (published === undefined) {
    if (stages.length > 0) {
      assertSameAttempt(stages, config, claim);
      throw listingRefusal('listing_publication_unresolved');
    }
    if (laneHoldsCreate) throw listingRefusal('listing_records_disagree');
    return adoptPublishedListing({ dataDirectory, config, claim, reader });
  }
  if (!sameTerms(published.listing, config, claim)) throw listingRefusal('listing_already_published');
  await authenticatedListingReadback({ reader, logicalAddress: published.logicalAddress, listing: published.listing,
    expectedReference: published.reference, signedProjection: published.signedProjection });
  await syncListingStages(dataDirectory, listingId);
  return published;
}

/**
 * Confirms the Listing publication stored in `dataDirectory` for its seller.json, or adopts the seller's Listing already on
 * chain when nothing is stored, and writes `listing: <logical address>` and `version: <listing version>` to `stdout`. It reads
 * seller.json and checks it before it takes the seller state lock, then holds the lock until the passive reader has closed; a
 * reader that fails to close keeps the lock until this process exits. `identity` supplies `validateMnemonic` and
 * `deriveWalletIdentity`. It signs and sends nothing. Throws, among others, kit_operation_guard_off, runtime_unsupported,
 * SellerConfigError refusals (assertTp1ListingTerms' included), seller_state_locked, seller_identity_unavailable, seller_key_*,
 * listing_records_disagree, listing_already_published, listing_terms_differ_from_attempt, listing_pin_capacity,
 * listing_publication_unconfirmed{detail}, listing_publication_unresolved (with detail history-unavailable when the history or
 * the retained pins cannot be read whole), listing_durability_failed and eb_history_unavailable.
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
