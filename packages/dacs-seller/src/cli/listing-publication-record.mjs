// The seller's Listing publication record: up to five stage files under <dataDirectory>/listing/<listingId>/, each published
// once and never replaced. Stages 1 to 4 keep a publication in progress (intent, presentation signature, draft, Listing
// signature); stage 5 keeps the published Listing's exact signed bytes, its logical address, its signed CREATE and that CREATE's reference.
import { dirname, join } from 'node:path';
import { admitRawJson, canonicalize, contentHash, isListingDraft } from '@kynesyslabs/dacs';
import { hasListingDraftShape } from '@kynesyslabs/dacs/listing/read-only';
import { assertRigWrite, readEvidence, stampEvidence } from '@kynesyslabs/dacs/rig';
import { initHistory } from '../dacs/effect-history.mjs';
import { addressForClaim } from '../dacs/demos-claims.mjs';
import { attachIdentityPresentation, attachListingSignature, buildListingDraft, buildUnsignedIdentityBundle,
  identityBundleAtSignedSize, identityPresentationInput, isOversizedListingDraft, logicalListingAddress, draftFromTerms, utf8 } from '../dacs/listing.mjs';
import { publishFileExclusive, readFileUpTo, syncDirectory } from '../devnet-demo/durable-file.mjs';
import { OperationError } from '../operations.mjs';
import { listingTermsFromListing } from './config.mjs';

const LISTING_DIRECTORY = 'listing';
const STAGE_FORMAT = 'dacs-seller-listing-stage/v1';
const STAGE_FILES = Object.freeze({ 1: '1-intent.json', 2: '2-presentation.json', 3: '3-draft.json', 4: '4-listing-signature.json', 5: '5-published.json' });
const STAGES = [1, 2, 3, 4, 5];
const PUBLISHED_STAGE = 5;
// Required terms shared by fixed and range Listings, excluding priceDem and band.
const TERMS_KEYS = ['category', 'deadlineSecAfterCommit', 'description', 'displayName', 'listingId', 'publicEndpoint', 'seller', 'tags', 'title'];
const HASH = /^[0-9a-f]{64}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

// Largest stage file read, in bytes: a 16 KiB Listing and a signed CREATE projection of 4 x 16 KiB + 1 KiB fit.
const LISTING_STAGE_MAX_BYTES = 131_072;
/**
 * Most Listing versions a history check considers: `listing publish` looks for wallet CREATEs of versions 1 to this bound,
 * and a history scan that finds more programs is refused.
 */
export const LISTING_HISTORY_SCAN_LIMIT = 50;

/** An OperationError coded `code`, with own `detail` and `cause` properties when given, as the dispatcher's refusal report reads them. */
export function listingRefusal(code, { detail, cause } = {}) {
  const error = new OperationError(code, detail === undefined ? code : `${code}{${detail}}`);
  if (detail !== undefined) error.detail = detail;
  if (cause !== undefined) error.cause = cause;
  return error;
}

const isPlainRecord = (value) => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
const hasKeys = (value, keys) => isPlainRecord(value) && canonicalize(Object.keys(value).sort()) === canonicalize([...keys].sort());
const withoutSignature = (listing) => Object.fromEntries(Object.entries(listing).filter(([key]) => key !== 'signature'));

/**
 * True when `value` is a plain record that is a Listing draft once its `signature` is removed. The signature itself is left
 * to the readback, so a Listing with a missing or bad component signature still reaches it and is refused there.
 */
export const isListingBody = (value) => isPlainRecord(value) && hasListingDraftShape(withoutSignature(value));

// With no optional credential required, credentialAges does not affect the draft.
// A requirement that uses ages needs them in stage 1 and in this rebuild.
function rangeDraft({ terms, listingVersion, notBefore, notAfter }, identityBundle) {
  return buildListingDraft({ ...terms, identityBundle, listingVersion, notBefore, notAfter });
}

/**
 * buildUnsignedIdentityBundle for a Listing with `terms`. A price-range Listing belongs to no session, so without a given
 * `sessionNonce` its identity has none under any profile. An ordinary Listing's identity is the builder's own.
 */
export function unsignedListingIdentity(terms, input) {
  const unsigned = buildUnsignedIdentityBundle(input);
  if (!Object.hasOwn(terms, 'band') || input.sessionNonce !== undefined) return unsigned;
  const { ...bundle } = unsigned.bundle;
  delete bundle.sessionNonce;
  const { recordHash: bundleHash, bytes } = identityPresentationInput(bundle);
  return { bundle, bundleHash, message: utf8(bytes) };
}

// Stage 1's message must be the presentation message the kit builds for its bundle.
function intentValid(record) {
  if (!isPlainRecord(record.terms)) return false;
  const bundle = record.unsignedIdentityBundle;
  const range = Object.hasOwn(record.terms, 'band');
  const keys = [...TERMS_KEYS, range ? 'band' : 'priceDem'];
  const knownTerms = hasKeys(record.terms, keys)
    || (hasKeys(record.terms, [...keys, 'expectedSizeBytes']) && Number.isSafeInteger(record.terms.expectedSizeBytes) && record.terms.expectedSizeBytes > 0);
  if (!Number.isSafeInteger(record.listingVersion) || record.listingVersion < 1 || !knownTerms || !isPlainRecord(bundle) || !HASH.test(record.bundleHash)
      || ![record.presentedAt, record.notBefore, record.notAfter].every(Number.isSafeInteger) || bundle.presentedAt !== record.presentedAt) return false;
  const rebuilt = unsignedListingIdentity(record.terms, { address: addressForClaim(bundle.presentedBy), presentedAt: bundle.presentedAt,
    sessionNonce: bundle.sessionNonce, claims: bundle.claims.slice(1) });
  if (range) {
    const { seller, listingId, band } = record.terms;
    if (seller !== bundle.presentedBy || listingId !== record.listingId || !isPlainRecord(band)
        || !Object.hasOwn(band, 'timeoutSec') || !Object.hasOwn(band, 'rfqInitiator')) return false;
    rangeDraft(record, identityBundleAtSignedSize(bundle));
  }
  return canonicalize(rebuilt.bundle) === canonicalize(bundle) && rebuilt.bundleHash === record.bundleHash && rebuilt.message === record.message;
}

const referenceValid = (reference) => hasKeys(reference, ['nativeAddress', 'transactionRef']) && typeof reference.nativeAddress === 'string'
  && reference.nativeAddress.length > 0 && isPlainRecord(reference.transactionRef) && typeof reference.transactionRef.value === 'string' && HASH.test(reference.transactionRef.value);

// Stage 5 is not checked with isListing: a missing or bad component signature is kept as untrusted expected bytes, which the
// readback refuses before any chain answer counts.
const publishedValid = (record) => ['adopted', 'local-stages'].includes(record.origin) && isPlainRecord(record.listing)
  && isListingDraft(withoutSignature(record.listing))
  && record.logicalAddress === logicalListingAddress(record.listing) && record.listingVersion === record.listing.listingVersion
  && referenceValid(record.reference) && isPlainRecord(record.signedProjection)
  && record.contentHash === contentHash(record.listing) && Number.isSafeInteger(record.observedAt) && record.observedAt >= 0;

const STAGE_CHECKS = Object.freeze({
  1: { fields: ['listingVersion', 'terms', 'presentedAt', 'notBefore', 'notAfter', 'unsignedIdentityBundle', 'bundleHash', 'message'], valid: intentValid },
  2: { fields: ['presentationSignature'], valid: (record) => typeof record.presentationSignature === 'string' && BASE64URL.test(record.presentationSignature) },
  // A draft over the storage limit still reads, so that its publication can refuse it for its size and other Listings can publish.
  3: { fields: ['draft'], valid: (record) => isListingDraft(record.draft) || isOversizedListingDraft(record.draft) },
  4: { fields: ['signature'], valid: ({ signature }) => hasKeys(signature, ['algorithm', 'signer', 'value']) && signature.algorithm === 'ed25519'
    && typeof signature.signer === 'string' && typeof signature.value === 'string' },
  5: { fields: ['origin', 'listing', 'logicalAddress', 'listingVersion', 'reference', 'signedProjection', 'contentHash', 'observedAt'], valid: publishedValid },
});

/**
 * Checks one stage record: its format, a stage of 1 to 5, a listingId, and exactly that stage's fields with their values.
 * Returns the record; throws a TypeError naming what is wrong.
 */
export function validateListingStageRecord(record) {
  const checks = STAGES.includes(record?.stage) ? STAGE_CHECKS[record.stage] : undefined;
  if (checks === undefined || !hasKeys(record, ['format', 'stage', 'listingId', ...checks.fields]) || record.format !== STAGE_FORMAT || typeof record.listingId !== 'string') {
    throw new TypeError('a Listing stage record must be a closed record of its stage\'s fields');
  }
  let valid;
  try { valid = checks.valid(record); } catch (cause) { throw new TypeError(`Listing stage ${record.stage} holds values its builders never produce`, { cause }); }
  if (!valid) throw new TypeError(`Listing stage ${record.stage} holds invalid values`);
  return record;
}

const stagesDirectory = (dataDirectory, listingId) => join(dataDirectory, LISTING_DIRECTORY, listingId);
const disagree = (cause) => listingRefusal('listing_records_disagree', { cause });

// The checked record in one stage file, or null when there is none.
async function readStage(dataDirectory, listingId, stage) {
  let bytes;
  try { bytes = await readFileUpTo(join(stagesDirectory(dataDirectory, listingId), STAGE_FILES[stage]), LISTING_STAGE_MAX_BYTES); } catch (cause) {
    if (cause?.code === 'ENOENT') return null;
    if (cause?.code === 'ELOOP' || cause?.code === 'listing_stage_not_regular') throw disagree(cause);
    throw listingRefusal('seller_data_directory_unavailable', { cause });
  }
  try {
    const record = validateListingStageRecord(readEvidence(admitRawJson(bytes, { maxBytes: LISTING_STAGE_MAX_BYTES })));
    if (record.stage !== stage || record.listingId !== listingId) throw new TypeError(`${STAGE_FILES[stage]} holds another stage or Listing`);
    return Object.freeze(record);
  } catch (cause) { throw disagree(cause); }
}

// A price range Listing also needs its saved signature to verify for the draft that its intent produces.
function rangeSignatureAgrees([intent, , draft, signature]) {
  if (!Object.hasOwn(intent.terms, 'band') || !signature) return true;
  return canonicalize(attachListingSignature(draft.draft, signature.signature.value).signature) === canonicalize(signature.signature);
}

// Check each available stage before a restart can sign the next one.
function localStagesAgree([intent, presentation, draft, signature, published]) {
  const { terms, listingId, listingVersion, notBefore, notAfter, unsignedIdentityBundle: bundle, bundleHash } = intent;
  if (terms.listingId !== listingId || terms.seller !== bundle.presentedBy) return false;
  if (!presentation) return true;
  const identityBundle = attachIdentityPresentation({ bundle, bundleHash }, presentation.presentationSignature);
  // A price range Listing keeps its presentation signature in the very text the Listing carries.
  if (Object.hasOwn(terms, 'band') && identityBundle.presentation.signatures[0].signature !== presentation.presentationSignature) return false;
  if (!draft) return true;
  // A stored draft over the size limit must still match. The publication then refuses it by its size.
  const expected = draftFromTerms({ ...terms, identityBundle, listingVersion, notBefore, notAfter });
  if (canonicalize(expected) !== canonicalize(draft.draft)) return false;
  if (!published) return true;
  return listingVersion === published.listingVersion && canonicalize(terms) === canonicalize(listingTermsFromListing(published.listing))
    && canonicalize({ ...draft.draft, signature: signature.signature }) === canonicalize(published.listing);
}

function assertCombination(stages, expectedSeller) {
  const numbers = stages.map((record) => record.stage), published = stages.at(-1);
  if (numbers.length === 1 && published.stage === PUBLISHED_STAGE && published.origin === 'adopted') return;
  if (!numbers.every((stage, index) => stage === index + 1)
      || (published.stage === PUBLISHED_STAGE && published.origin !== 'local-stages')) {
    throw disagree(new TypeError(`Listing stages ${numbers.join(', ')} are not a publication`));
  }
  // The operator must learn that the key is another one before the steps of that attempt are compared.
  if (expectedSeller !== undefined && published.stage !== PUBLISHED_STAGE && stages[0].terms.seller !== expectedSeller) throw listingRefusal('seller_key_claim_mismatch');
  let agree;
  try { agree = localStagesAgree(stages) && rangeSignatureAgrees(stages); } catch (cause) { throw disagree(cause); }
  if (!agree) throw disagree(new TypeError('saved Listing stages disagree'));
}

/**
 * Reads the stored stages of `listingId` in stage order and checks each and all of them together. Resolves to a frozen array
 * (empty when there is no stage). Accepted: none; stages 1 to k (k at most 4); stage 5 alone with origin `adopted`; stages 1
 * to 5 with origin `local-stages` whose first four produced stage 5's Listing. Throws `listing_records_disagree` (with the
 * cause) for anything else, a link, a non-regular file or an invalid record, and `seller_data_directory_unavailable` (with
 * the cause) for any other filesystem failure. With `expectedSeller`, an unfinished attempt of another seller is refused
 * `seller_key_claim_mismatch` before its steps are compared. It creates, syncs and repairs nothing.
 */
export async function readListingPublication(dataDirectory, listingId, { expectedSeller } = {}) {
  const stages = [];
  for (const stage of STAGES) {
    const record = await readStage(dataDirectory, listingId, stage);
    if (record !== null) stages.push(record);
  }
  if (stages.length > 0) assertCombination(stages, expectedSeller);
  return Object.freeze(stages);
}

/**
 * Publishes stage `stage` of `listingId` as `{ format, stage, listingId, ...fields }`, once: the record is checked, the
 * directories are created (mode 0700) and synced, and the file is synced before it is linked into place. The file keeps the
 * record's own key order, because a signed CREATE projection is signed over its JSON text in that order; records are
 * compared canonically. Returns the stored record; when the stage is already stored with the same record, returns it
 * without writing. Throws
 * `listing_records_disagree` for an invalid record, `listing_stage_conflict` when another record is stored there (left as
 * it is), and `listing_durability_failed` (with the cause) when a directory, the file or a sync fails.
 */
export async function publishListingStage(dataDirectory, listingId, stage, fields) {
  assertRigWrite();
  const record = { format: STAGE_FORMAT, stage, listingId, ...fields };
  try { validateListingStageRecord(record); } catch (cause) { throw disagree(cause); }
  const directory = stagesDirectory(dataDirectory, listingId);
  let published;
  try {
    await initHistory(join(dataDirectory, LISTING_DIRECTORY));
    await initHistory(directory);
    published = await publishFileExclusive(join(directory, STAGE_FILES[stage]), `${JSON.stringify(stampEvidence(record))}\n`);
  } catch (cause) { throw listingRefusal('listing_durability_failed', { cause }); }
  if (published) return Object.freeze(record);
  const stored = await readStage(dataDirectory, listingId, stage);
  if (stored === null || canonicalize(stored) !== canonicalize(record)) throw listingRefusal('listing_stage_conflict');
  return stored;
}

/**
 * Syncs the Listing's stage directory, then `listing/`, the data directory and its parent, so that a stage file that is
 * read is also durable before anything is reported or done on its strength: a crash after a link can leave a complete
 * file in a directory that was never synced. Throws `listing_durability_failed` with the sync error as `cause`.
 */
export async function syncListingStages(dataDirectory, listingId) {
  try {
    for (const directory of [stagesDirectory(dataDirectory, listingId), join(dataDirectory, LISTING_DIRECTORY), dataDirectory, dirname(dataDirectory)]) await syncDirectory(directory);
  } catch (cause) { throw listingRefusal('listing_durability_failed', { cause }); }
}
