// The deliverable producer `dacs-seller start` builds from seller.json's `service`: a fixed text, or the text a module's default
// export returns for each purchase. Both go through createDevnetPurchasedReportProducer, which checks every call's result.
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { canonicalize, contentHash } from '@kynesyslabs/dacs';
import { addressForClaim } from '../dacs/demos-claims.mjs';
import { DEM_RAIL, buildListingDraft, buildUnsignedIdentityBundle, identityBundleAtSignedSize } from '../dacs/listing.mjs';
import { MAX_STORAGE_ARTIFACT_BYTES } from '../dacs/wallet-transactions.mjs';
import { createDevnetPurchasedReportProducer, purchasedReportSize } from '../devnet-demo/deliverable.mjs';
import { OperationError } from '../operations.mjs';
import { SellerConfigError } from './config-error.mjs';
import { listingTermsFromConfig } from './config.mjs';

const SAMPLE_LEAD_MS = 60_000, SAMPLE_VALIDITY_MS = 30 * 24 * 3600_000, SAMPLE_SIG_BYTES = 64;
const sampleSig = (byte) => Buffer.alloc(SAMPLE_SIG_BYTES, byte).toString('base64url');
const hex = (pair) => pair.repeat(32);

// Two sample purchases for sizing a `text-module` service. Every per-purchase value differs (job, buyer, times, hashes,
// settlement), while the Listing's real id, title, version and price come from seller.json. Samples reach no store, network
// or signing key.
const SAMPLE_PURCHASES = Object.freeze([
  Object.freeze({ sample: true, jobId: '01J8N4YV7YVYQ4DB7M8T000001', buyer: `did:demos:agent:${hex('11')}`, presentedAt: 1_700_000_000_000,
    generatedAt: 1_700_000_060_000, sessionNonce: 'aa'.repeat(16), buyerBundleHash: hex('33'), sellerBundleHash: hex('55'),
    buyerVetHash: hex('77'), sellerVetHash: hex('99'), settlementId: `demos:${hex('aa')}`, sigByte: 0x11 }),
  Object.freeze({ sample: true, jobId: '01K9P5ZW8ZWZR5EC8N9V999999', buyer: `did:demos:agent:${hex('22')}`, presentedAt: 1_800_123_456_000,
    generatedAt: 1_800_123_516_000, sessionNonce: 'bb'.repeat(16), buyerBundleHash: hex('44'), sellerBundleHash: hex('66'),
    buyerVetHash: hex('88'), sellerVetHash: hex('cc'), settlementId: `demos:${hex('bb')}`, sigByte: 0x22 }),
]);

/**
 * Resolves the deliverable producer for `service`, with `producerClaim` as the report's producer. `{ kind: 'fixed-text', text }`
 * answers `text` for every purchase. `{ kind: 'text-module', modulePath }` imports the module once and calls its default export
 * with a copy of `{ agreement, listing, settlementId }` for each purchase, and possibly more than once for one purchase. To work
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

// Builds one sample `{ agreement, listing, settlementId }` from the real Listing terms and placeholder signatures.
function samplePurchaseInput(config, sellerClaim, version, sample) {
  const sellerAddress = addressForClaim(sellerClaim), notBefore = sample.presentedAt - SAMPLE_LEAD_MS;
  const { bundle } = buildUnsignedIdentityBundle({ address: sellerAddress, presentedAt: sample.presentedAt, sessionNonce: sample.sessionNonce });
  const terms = listingTermsFromConfig(config, sellerClaim, version);
  const draft = buildListingDraft({ ...terms, identityBundle: identityBundleAtSignedSize(bundle),
    listingVersion: version, notBefore, notAfter: notBefore + SAMPLE_VALIDITY_MS });
  const sig = sampleSig(sample.sigByte);
  const listing = { ...draft, signature: { algorithm: 'ed25519', signer: sellerClaim, value: sig } };
  const listingRef = { listingId: listing.listingId, version: listing.listingVersion, contentHash: contentHash(listing) };
  const vet = (role, hash) => ({ anchor: { kind: 'storage-program', locator: `dacs4:vet:${sample.jobId}:${role}` }, contentHash: hash });
  const agreement = {
    payeeBoundAgreementVersion: '1', jobId: sample.jobId, listingRef, derivedFromPattern: 'fixed-price', generatedAt: sample.generatedAt,
    parties: [
      { role: 'buyer', primaryClaim: sample.buyer, bundleHash: sample.buyerBundleHash, vetRecordRef: vet('buyer', sample.buyerVetHash) },
      { role: 'seller', primaryClaim: sellerClaim, bundleHash: sample.sellerBundleHash, vetRecordRef: vet('seller', sample.sellerVetHash) },
    ],
    terms: { deliverable: { ...listing.offering.deliverable }, price: { ...listing.pricing.price }, rail: { ...DEM_RAIL },
      deadline: sample.generatedAt + config.listing.deadlineSecAfterCommit * 1000,
      payoutBindings: [{ railId: DEM_RAIL.railId, phaseIndex: 2, payeeAddress: sellerAddress }] },
    signatures: [{ party: sample.buyer, algorithm: 'ed25519', value: sig }, { party: sellerClaim, algorithm: 'ed25519', value: sig }],
  };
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

/**
 * Works out the canonical report size for `config` at `version`, using an already-loaded `produce` for `text-module` or
 * `purchasedReportSize` for `fixed-text`. For `text-module`, samples two distinct purchases that reach no store, network or
 * signature. Throws SellerConfigError for an out-of-range size, `service_report_size_required` when sample sizes differ or a
 * sample fails without `service.expectedSizeBytes`, and `service_report_size_mismatch` naming both numbers when declared and
 * worked-out sizes differ.
 */
export function resolveProducerReportSize(config, sellerClaim, version, produce) {
  if (config.service.kind === 'fixed-text') {
    const size = purchasedReportSize(config.listing, version, config.service.text);
    if (size > MAX_STORAGE_ARTIFACT_BYTES) throw new SellerConfigError('seller_config_invalid', 'service.text');
    return size;
  }
  const declared = declaredSizeOf(config, version), sizes = [];
  for (const sample of SAMPLE_PURCHASES) {
    const input = samplePurchaseInput(config, sellerClaim, version, sample);
    try { sizes.push(Buffer.byteLength(canonicalize(produce(input)), 'utf8')); } catch (cause) {
      if (declared !== undefined) return declared;
      throw sizeRequired('sample-refused', 'cannot determine a single report size because the text module refused a sample purchase; set service.expectedSizeBytes in seller.json', cause);
    }
  }
  if (sizes.every((size) => size === sizes[0])) {
    if (declared !== undefined && declared !== sizes[0]) throw sizeMismatch(declared, sizes[0]);
    return sizes[0];
  }
  if (declared !== undefined) return declared;
  throw sizeRequired('size-varies', 'cannot determine a single report size because the report\'s size changes from purchase to purchase; set service.expectedSizeBytes in seller.json');
}

/**
 * Works out the canonical report size for `config` at `version`, loading `config.service` for `text-module`. With
 * `allowUnloadedFallback: true` (used by `doctor`), a module that cannot load falls back to `service.expectedSizeBytes` or
 * throws `service_report_size_required`.
 */
export async function resolveServiceReportSize(config, sellerClaim, version, { allowUnloadedFallback = false } = {}) {
  if (config.service.kind === 'fixed-text') return resolveProducerReportSize(config, sellerClaim, version, null);
  const declared = declaredSizeOf(config, version);
  let produce;
  try { produce = await loadServiceProducer(config.service, sellerClaim); } catch (cause) {
    if (!allowUnloadedFallback) throw cause;
    if (declared !== undefined) return declared;
    throw sizeRequired('sample-refused', 'cannot determine a single report size because the text module could not be loaded; set service.expectedSizeBytes in seller.json', cause);
  }
  return resolveProducerReportSize(config, sellerClaim, version, produce);
}
