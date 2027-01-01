// `doctor`'s Listing check: the Listing seller.json names, as its stored stage 5 holds it, counts only once it is read back
// fresh from the chain through the passive Listing reader and its terms match seller.json. Stage 5 is only the expected bytes.
// The check builds no wallet, signer, anchor, journal or recovery capability, and the kit writes nothing. A `text-module` service
// is loaded and called with two sample purchases, so the module's own code runs.
import { sameCanonicalClaimIdentity } from '@kynesyslabs/dacs';
import { selectedNodeEndpoint } from '@kynesyslabs/dacs/wire';
import { authenticatedListingReadback } from '../devnet-demo/listing.mjs';
import { createPassiveListingReader } from '../devnet-demo/passive-listing-reader.mjs';
import { differingListingTerms, listingTermsFromConfig, listingTermsFromListing } from './config.mjs';
import { checkResult, failedCheck } from './doctor-result.mjs';
import { keptCreatesIn } from './held-write-report.mjs';
import { readListingPublication } from './listing-publication-record.mjs';
import { resolveServiceReportSize } from './service-producer.mjs';

const LISTING = 'listing';
const PUBLISHED_STAGE = 5;
// Open orders need the service their Listing was published with; a new Listing serves only new sales.
const RESTORE_SERVICE = Object.freeze({ hint: 'restore-published-service' });
// The stage reader's refusals, shown as they are; any other refusal is listing_records_unavailable.
const STAGE_READ_CODES = ['listing_records_disagree', 'seller_data_directory_unavailable'];
// The readback's own reasons a Listing is unconfirmed, and the passive reader's codes for a failed read.
const READBACK_DETAILS = ['listing-invalid', 'read-failed', 'absent', 'not-final', 'mismatch', 'reference-differs', 'reference-block-unproven'];
const READ_CAUSES = ['writer-required', 'invalid', 'indeterminate', 'transport_closed'];

const unconfirmed = (detail, evidence) => failedCheck(LISTING, 'listing_publication_unconfirmed', detail, evidence);

// An unconfirmed readback's result: its reason, and for a failed read the reader's code as `readCause`.
function readbackFailure(error) {
  const detail = READBACK_DETAILS.includes(error?.detail) ? error.detail : 'read-failed';
  const cause = error?.cause?.code;
  return unconfirmed(detail, detail === 'read-failed' ? { readCause: READ_CAUSES.includes(cause) ? cause : 'other' } : undefined);
}
const withoutListing = (result) => ({ result, authenticatedListing: null });

// The stored stages, or a failed result for a stage reader refusal.
async function storedStages(dataDirectory, listingId) {
  try {
    return { stages: await readListingPublication(dataDirectory, listingId) };
  } catch (error) {
    return { failure: failedCheck(LISTING, STAGE_READ_CODES.includes(error?.code) ? error.code : 'listing_records_unavailable') };
  }
}

// A passive reader on seller.json's node root, admitted by the selected node endpoint rule with seller.json's own chain pin.
function passiveReader(dataDirectory, config, fetchImpl) {
  const endpoint = selectedNodeEndpoint(`${new URL(config.rpcUrl).origin}/`, { chainIdentity: config.rpcChainIdentity ?? null });
  if (!endpoint) throw new Error('node-endpoint-refused');
  return createPassiveListingReader({ endpoint, fetchImpl, keptBy: keptCreatesIn(dataDirectory) });
}

// Compares the published Listing against seller.json, checking operator terms first and then the resolved report size.
async function listingTermsFailure(config, sellerClaim, listing) {
  let fromListing;
  try { fromListing = listingTermsFromListing(listing); } catch { return failedCheck(LISTING, 'listing_terms_differ', 'listing_terms_unrecognized'); }
  let nonSizeFromConfig;
  try { nonSizeFromConfig = listingTermsFromConfig(config, sellerClaim, listing.listingVersion); } catch {
    return failedCheck(LISTING, 'listing_expected_size_mismatch', undefined, RESTORE_SERVICE);
  }
  const differing = differingListingTerms(fromListing, nonSizeFromConfig).sort();
  if (differing.length > 0 && differing[0] !== 'expectedSizeBytes') return failedCheck(LISTING, 'listing_terms_differ', differing.join(','));
  if (fromListing.expectedSizeBytes === undefined) return failedCheck(LISTING, 'listing_expected_size_mismatch', 'missing-size', { hint: 'publish-with-new-listing-id' });
  let expectedSizeBytes;
  try { expectedSizeBytes = await resolveServiceReportSize(config, sellerClaim, listing.listingVersion, { allowUnloadedFallback: true, expectedSizeBytes: fromListing.expectedSizeBytes, identity: listing.seller.identity }); } catch (error) {
    if (['service_module_async', 'service_report_invalid'].includes(error?.code)) return failedCheck(LISTING, error.code, 'service.modulePath', RESTORE_SERVICE);
    if (error?.code === 'service_report_size_required') return failedCheck(LISTING, 'service_report_size_required', 'service.expectedSizeBytes', RESTORE_SERVICE);
    if (error?.code === 'service_report_size_mismatch') return failedCheck(LISTING, 'service_report_size_mismatch', 'service.expectedSizeBytes', { ...error.details, ...RESTORE_SERVICE });
    return failedCheck(LISTING, 'listing_expected_size_mismatch', undefined, RESTORE_SERVICE);
  }
  if (fromListing.expectedSizeBytes !== expectedSizeBytes) return failedCheck(LISTING, 'listing_expected_size_mismatch', undefined, RESTORE_SERVICE);
  return null;
}

/**
 * Check 11. Reads the stage records of seller.json's Listing without a lock and resolves `{ result, authenticatedListing }`.
 * No record is NOT-APPLICABLE-YET; stages without stage 5 fail listing_publication_incomplete; a stage reader refusal fails with
 * its code. Stage 5, of either origin, must name `sellerClaim` as its seller (else listing_terms_differ{seller}), and is then
 * read back through a passive reader on seller.json's node over `fetchImpl` against its retained Listing, logical address,
 * reference and signed projection; a refused node root or an unconfirmed readback fails listing_publication_unconfirmed with
 * the readback's reason, and a failed read also with the reader's code as `readCause`. A confirmed Listing whose terms differ from seller.json fails listing_terms_differ naming the
 * members, and one the kit does not build fails it with listing_terms_unrecognized. A match passes with its version, logical
 * address and origin. `authenticatedListing` is the confirmed Listing on a pass and null otherwise; it is never in `result`.
 */
export async function checkPublishedListing({ dataDirectory, config, sellerClaim, fetchImpl }) {
  const { stages, failure } = await storedStages(dataDirectory, config.listing.listingId);
  if (failure !== undefined) return withoutListing(failure);
  if (stages.length === 0) return withoutListing(checkResult(LISTING, 'NOT-APPLICABLE-YET', 'listing_unpublished'));
  const published = stages.find((record) => record.stage === PUBLISHED_STAGE);
  if (published === undefined) return withoutListing(failedCheck(LISTING, 'listing_publication_incomplete'));
  if (!sameCanonicalClaimIdentity(published.listing.seller?.identity?.presentedBy, sellerClaim)) return withoutListing(failedCheck(LISTING, 'listing_terms_differ', 'seller'));
  let reader;
  try { reader = passiveReader(dataDirectory, config, fetchImpl); } catch { return withoutListing(unconfirmed('node-endpoint-refused')); }
  try {
    await authenticatedListingReadback({ reader, logicalAddress: published.logicalAddress, listing: published.listing, expectedReference: published.reference,
      signedProjection: published.signedProjection });
  } catch (error) {
    return withoutListing(readbackFailure(error));
  } finally {
    await reader.close();
  }
  const termsFailure = await listingTermsFailure(config, sellerClaim, published.listing);
  if (termsFailure !== null) return withoutListing(termsFailure);
  const evidence = { version: published.listingVersion, address: published.logicalAddress, origin: published.origin };
  return { result: checkResult(LISTING, 'PASS', undefined, undefined, evidence), authenticatedListing: published.listing };
}
