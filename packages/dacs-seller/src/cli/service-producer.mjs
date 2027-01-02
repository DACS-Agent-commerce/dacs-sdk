// The deliverable producer `dacs-seller start` builds from seller.json's `service`: a fixed text, or the text a module's default
// export returns for each purchase. Both go through createDevnetPurchasedReportProducer, which checks every call's result.
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { canonicalize, compositeVerificationAddress, deriveFixedPriceAgreement, identityBundleHash, sha256Hex } from '@kynesyslabs/dacs';
import { inspectListingTerms } from '@kynesyslabs/dacs/wire';
import { addressForClaim } from '../dacs/demos-claims.mjs';
import { buildUnsignedIdentityBundle, DEM_RAIL, identityBundleAtSignedSize, LISTING_WITHOUT_NONCE, rebuildListingDraft } from '../dacs/listing.mjs';
import { agreementInput, listingPin } from '../dacs/purchase-protocol.mjs';
import { MAX_STORAGE_ARTIFACT_BYTES } from '../dacs/wallet-transactions.mjs';
import { createDevnetPurchasedReportProducer, purchasedReportSize } from '../devnet-demo/deliverable.mjs';
import { OperationError } from '../operations.mjs';
import { SellerConfigError } from './config-error.mjs';
import { listingTermsFromConfig } from './config.mjs';
import { capabilityUnavailable } from './seller-approvers.mjs';

const SAMPLE_LEAD_MS = 60_000, SAMPLE_VALIDITY_MS = 30 * 24 * 3600_000, SAMPLE_SIG_BYTES = 64;
const MAX_FIXED_POINT_PASSES = 3;
const sampleSig = (byte) => Buffer.alloc(SAMPLE_SIG_BYTES, byte).toString('base64url');
const hex = (pair) => pair.repeat(32);

// Two sample purchases for sizing a `text-module` service. Every per-purchase value differs (job, buyer, times, nonces,
// hashes, signatures, settlement), while the Listing's real id, title, version and price come from seller.json. Samples
// reach no store, network or signing key.
const SAMPLE_PURCHASES = Object.freeze([
  Object.freeze({ jobId: '01J8N4YV7YVYQ4DB7M8T000001', buyer: `did:demos:agent:${hex('11')}`, presentedAt: 1_700_000_000_000,
    bound: 'lower', subnet: hex('33'), lastMessageHash: hex('44'),
    buyerPresentedAt: 1_700_000_059_000, generatedAt: 1_700_000_060_000, sessionNonce: hex('aa'), buyerSessionNonce: hex('cc'),
    buyerVetHash: hex('77'), sellerVetHash: hex('99'), settlementId: `demos:${hex('aa')}`, sigByte: 0x11 }),
  Object.freeze({ jobId: '01K9P5ZW8ZWZR5EC8N9V999999', buyer: `did:demos:agent:${hex('22')}`, presentedAt: 1_800_123_456_000,
    bound: 'upper', subnet: hex('55'), lastMessageHash: hex('66'),
    buyerPresentedAt: 1_800_123_515_000, generatedAt: 1_800_123_516_000, sessionNonce: hex('bb'), buyerSessionNonce: hex('dd'),
    buyerVetHash: hex('88'), sellerVetHash: hex('ee'), settlementId: `demos:${hex('bb')}`, sigByte: 0x22 }),
]);

/**
 * Resolves the deliverable producer for `service`, with `producerClaim` as the report's producer. `{ kind: 'fixed-text', text }`
 * answers `text` for every purchase. `{ kind: 'text-module', modulePath }` imports the module once and calls its default export
 * with a copy of `{ agreement, listing, settlementId }` for each purchase: before signing the Agreement and the first commitment,
 * again while the order is open, and at delivery. To work
 * out the report size, `listing publish`, `doctor` and every `start` also call it with two sample purchases nobody made, so the
 * export must have no side effects: save no order, use up no licence and make no network call. Loading checks that `modulePath` is absolute, that the
 * module imports and that its default export is a function. The producer refuses, at each call, a result that is a promise or
 * not bounded text (createDevnetPurchasedReportProducer). Rejects TypeError for another kind, a relative path or a default
 * export that is not a function, and the import's own error for a module that does not load.
 */
export async function loadServiceProducer(service, producerClaim) {
  if (service?.kind === 'fixed-text') return createDevnetPurchasedReportProducer({ producer: producerClaim, produce: () => service.text });
  if (service?.kind !== 'text-module') throw new TypeError('service must be { kind: "fixed-text", text } or { kind: "text-module", modulePath }');
  if (typeof service.modulePath !== 'string' || !isAbsolute(service.modulePath)) throw new TypeError('service.modulePath must be an absolute path');
  const module = await import(pathToFileURL(service.modulePath).href);
  if (typeof module.default !== 'function') throw new TypeError('the text module\'s default export must be a function');
  return createDevnetPurchasedReportProducer({ producer: producerClaim, produce: module.default });
}

function sampleRfqAgreement(listing, sample, buyer, seller) {
  const { jobId, generatedAt, subnet, lastMessageHash, bound } = sample;
  const deadline = generatedAt + listing.terms.deadlineSecAfterCommit * 1000;
  if (!Number.isSafeInteger(deadline)) throw new SellerConfigError('seller_config_invalid', 'listing.deadlineSecAfterCommit');
  const { range } = inspectListingTerms(listing);
  const { deliverable } = listing.offering;
  const party = (role, { identityBundle, vetRecordRef }) => ({
    role, bundleHash: identityBundleHash(identityBundle), primaryClaim: identityBundle.presentedBy, vetRecordRef,
  });
  return {
    payeeBoundAgreementVersion: '1', jobId, listingRef: listingPin(listing), generatedAt,
    parties: [party('buyer', buyer), party('seller', seller)],
    derivedFromPattern: 'rfq', derivedFromChannel: { subnet, lastMessageHash },
    terms: {
      price: { amount: range[bound], currency: 'DEM' }, rail: DEM_RAIL, deadline,
      payoutBindings: [{ railId: DEM_RAIL.railId, phaseIndex: 2, payeeAddress: addressForClaim(seller.identityBundle.presentedBy) }],
      deliverable: { deliverableType: deliverable.kind, hash: sha256Hex(canonicalize(deliverable)),
        ...(deliverable.schemaUrl === undefined ? {} : { schemaUrl: deliverable.schemaUrl }) },
    },
  };
}

// Builds one sample `{ agreement, listing, settlementId }` using the same Listing and Agreement builders as a real purchase,
// with canonical composite Vet references and placeholder signatures of the real length. The sample Listing's identity has a
// session nonce when `identity`, that of the published Listing being sized, has one; without `identity`, as a new Listing has.
// Derives a fixed Agreement or constructs an RFQ sample at the selected end of the range.
function samplePurchaseInput(config, sellerClaim, version, sample, expectedSizeBytes, identity) {
  const sellerAddress = addressForClaim(sellerClaim), notBefore = sample.presentedAt - SAMPLE_LEAD_MS;
  const withNonce = identity === undefined ? !LISTING_WITHOUT_NONCE && !Object.hasOwn(config.listing, 'band') : identity.sessionNonce !== undefined;
  const { bundle: sellerUnsigned } = buildUnsignedIdentityBundle({ address: sellerAddress, presentedAt: sample.presentedAt, sessionNonce: sample.sessionNonce });
  if (!withNonce) delete sellerUnsigned.sessionNonce;
  const terms = listingTermsFromConfig(config, sellerClaim, version, expectedSizeBytes);
  const draft = rebuildListingDraft({ ...terms, identityBundle: identityBundleAtSignedSize(sellerUnsigned),
    listingVersion: version, notBefore, notAfter: notBefore + SAMPLE_VALIDITY_MS });
  const sig = sampleSig(sample.sigByte);
  const listing = { ...structuredClone(draft), signature: { algorithm: 'ed25519', signer: sellerClaim, value: sig } };
  const { bundle: buyerUnsigned } = buildUnsignedIdentityBundle({ address: addressForClaim(sample.buyer), presentedAt: sample.buyerPresentedAt, sessionNonce: sample.buyerSessionNonce });
  const buyerBundle = identityBundleAtSignedSize(buyerUnsigned);
  const vetRef = (party, hash) => ({ anchor: { kind: 'storage-program', locator: compositeVerificationAddress(sample.jobId, party) }, contentHash: hash, signer: sellerClaim });
  const buyer = { identityBundle: buyerBundle, vetRecordRef: vetRef(sample.buyer, sample.buyerVetHash) };
  const seller = { identityBundle: listing.seller.identity, vetRecordRef: vetRef(sellerClaim, sample.sellerVetHash) };
  const agreementDraft = listing.pricing.kind === 'negotiable'
    ? sampleRfqAgreement(listing, sample, buyer, seller)
    : deriveFixedPriceAgreement({ ...agreementInput({ jobId: sample.jobId, listing, buyerBundle, generatedAt: sample.generatedAt }), buyer, seller });
  const agreement = JSON.parse(canonicalize({
    ...agreementDraft,
    signatures: [{ party: sample.buyer, algorithm: 'ed25519', value: sig }, { party: sellerClaim, algorithm: 'ed25519', value: sig }],
  }));
  return { agreement, listing, settlementId: sample.settlementId };
}

function declaredSizeOf(config, version) {
  if (!Object.hasOwn(config.service, 'expectedSizeBytes')) return undefined;
  const declared = config.service.expectedSizeBytes;
  if (!Number.isSafeInteger(declared) || declared < purchasedReportSize(config.listing, version, 'x') || declared > MAX_STORAGE_ARTIFACT_BYTES) {
    throw new SellerConfigError('seller_config_invalid', 'service.expectedSizeBytes');
  }
  return declared;
}

function sizeRequired(detail, message, cause) {
  return Object.assign(new OperationError('service_report_size_required', message, detail),
    { detail, field: 'service.expectedSizeBytes', ...(cause === undefined ? {} : { cause }) });
}

function sizeMismatch(declaredBytes, measuredBytes) {
  return Object.assign(new OperationError('service_report_size_mismatch',
    `service.expectedSizeBytes (${declaredBytes}) differs from the worked-out report size (${measuredBytes})`,
    { declaredBytes, measuredBytes }), { field: 'service.expectedSizeBytes' });
}

function asyncModuleRefused(cause) {
  return Object.assign(new OperationError('service_module_async',
    'the text module\'s default export must return synchronously and must not return a Promise'),
  { field: 'service.modulePath', cause });
}

function invalidReportRefused(cause) {
  return Object.assign(new OperationError('service_report_invalid',
    `the text module returned a report that cannot be published: it must be non-empty plain text, and the whole report at most ${MAX_STORAGE_ARTIFACT_BYTES} bytes`),
  { field: 'service.modulePath', cause });
}

// Measures both sample purchases with `probeSize` on the sample Listing. A module that is async or returns an unpublishable
// report is always refused; a sample the module itself refuses, or differing sample sizes, fall back to `declared` when configured.
function measureSamples(config, sellerClaim, version, produce, probeSize, declared, identity) {
  const sizes = [];
  let refused = null;
  const prepare = sample => samplePurchaseInput(config, sellerClaim, version, sample, probeSize, identity);
  // Both range deadlines must be valid before the module sees either price.
  const prepared = Object.hasOwn(config.listing, 'band') ? SAMPLE_PURCHASES.map(prepare) : undefined;
  for (const [index, sample] of SAMPLE_PURCHASES.entries()) {
    const input = prepared ? prepared[index] : prepare(sample);
    try { sizes.push(Buffer.byteLength(canonicalize(produce(input)), 'utf8')); } catch (cause) {
      if (cause?.code === 'deliverable_producer_async') throw asyncModuleRefused(cause);
      if (cause?.code === 'deliverable_report_invalid') throw invalidReportRefused(cause);
      refused ??= { cause };
    }
  }
  if (refused && declared !== undefined) return { status: 'fallback', size: declared };
  if (refused) throw sizeRequired('sample-refused', 'cannot determine a single report size because the text module refused a sample purchase; set service.expectedSizeBytes in seller.json', refused.cause);
  if (sizes.every((size) => size === sizes[0])) return { status: 'equal', size: sizes[0] };
  if (declared !== undefined) return { status: 'fallback', size: declared };
  throw sizeRequired('size-varies', 'cannot determine a single report size because the report\'s size changes from purchase to purchase; set service.expectedSizeBytes in seller.json');
}

/**
 * Works out the canonical report size for `config` at `version`, using an already-loaded `produce` for `text-module` or
 * `purchasedReportSize` for `fixed-text`. For `text-module`, samples two distinct purchases that reach no store, network or
 * signature. Throws SellerConfigError for an out-of-range size, `service_module_async` when the module returns a Promise and
 * `service_report_invalid` when it returns a report that cannot be published (both even when `service.expectedSizeBytes` is
 * set), `service_report_size_required` when sample sizes differ or a sample fails without
 * `service.expectedSizeBytes`, and `service_report_size_mismatch` naming both numbers when declared and worked-out sizes differ.
 */
export function resolveProducerReportSize(config, sellerClaim, version, produce, { expectedSizeBytes: knownSize, identity } = {}) {
  if (config.service.kind === 'fixed-text') {
    const size = purchasedReportSize(config.listing, version, config.service.text);
    if (size > MAX_STORAGE_ARTIFACT_BYTES) throw new SellerConfigError('seller_config_invalid', 'service.text');
    return size;
  }
  const minSize = purchasedReportSize(config.listing, version, 'x');
  const declared = declaredSizeOf(config, version);
  const validKnown = Number.isSafeInteger(knownSize) && knownSize >= minSize && knownSize <= MAX_STORAGE_ARTIFACT_BYTES ? knownSize : undefined;
  let probeSize = declared ?? validKnown ?? minSize;
  for (let pass = 0; pass < MAX_FIXED_POINT_PASSES; pass += 1) {
    const result = measureSamples(config, sellerClaim, version, produce, probeSize, declared, identity);
    if (result.status === 'fallback') return result.size;
    if (declared !== undefined) {
      if (declared !== result.size) throw sizeMismatch(declared, result.size);
      return result.size;
    }
    if (result.size === probeSize) return result.size;
    probeSize = result.size;
  }
  throw sizeRequired('size-varies', 'cannot determine a single report size because the report\'s size changes with the Listing size; set service.expectedSizeBytes in seller.json');
}

/**
 * Works out the canonical report size for `config` at `version`, loading `config.service` for `text-module`. With
 * `allowUnloadedFallback: true` (used by `doctor`), a module that cannot load falls back to `service.expectedSizeBytes` or
 * throws `service_report_size_required`; else it refuses `seller_capability_unavailable{deliverableProducer}`, as `start` does.
 */
export async function resolveServiceReportSize(config, sellerClaim, version, { allowUnloadedFallback = false, expectedSizeBytes, identity } = {}) {
  if (config.service.kind === 'fixed-text') return resolveProducerReportSize(config, sellerClaim, version, null);
  const declared = declaredSizeOf(config, version);
  let produce;
  try { produce = await loadServiceProducer(config.service, sellerClaim); } catch (cause) {
    if (!allowUnloadedFallback) throw capabilityUnavailable('deliverableProducer', cause);
    if (declared !== undefined) return declared;
    throw sizeRequired('sample-refused', 'cannot determine a single report size because the text module could not be loaded; set service.expectedSizeBytes in seller.json', cause);
  }
  return resolveProducerReportSize(config, sellerClaim, version, produce, { expectedSizeBytes, identity });
}
