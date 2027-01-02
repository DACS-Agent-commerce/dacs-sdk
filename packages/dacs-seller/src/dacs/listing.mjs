import { signedBytes } from '@kynesyslabs/dacs';
// Run-time port of http-mcp/src/dacs/listing.mjs at DACS-Agent-commerce/frontend 15fdf23: the
// whole file.
// Listing construction (for wallet signing) and Standard validation.
//
// Provenance:
//  - Signing bytes, hashing and the ordered reader come from this repository's
//    @kynesyslabs/dacs peer at the seller package's version, with its embedded
//    Standard pin exposed as DACS_STANDARD_PIN. This is not a claim of complete
//    Standard v0.4 conformance.
//  - validateListingArtifact dependency wiring is adapted from
//    agent-commerce-demo v2/live/sdk-admission.mjs (ab41d3a).
//  - Identity bundle shape is adapted from agent-commerce-demo lib/workflow.mjs identity().
import { assertNewText } from '../util/combining.mjs';
import {
  canonicalize,
  contentHash,
  signComponentArtifact,
  ed25519Verify,
  publicKeyFromRaw,
  canonicalDemosAgentPublicKey,
  isIdentityBundle,
  isListingDraft,
  sha256Hex,
  validateListingArtifact,
  listingAddress,
  baseUnits,
  canonicalizeDecimal,
  DACS_STANDARD_PIN,
  BASE_REQUIREMENT, NO_CHOICE, requirementFor, SELLER_FULFILMENT_VET_MODES,
  VERSION as DACS_SDK_VERSION,
} from '@kynesyslabs/dacs';
import { PHASE1_PROFILE_REVISION, PLACEHOLDER_SIGNATURE_VALUE, signingBytesFor } from '@kynesyslabs/dacs/ingress/v1';
import { hasListingDraftShape, oversizedListingOctets } from '@kynesyslabs/dacs/listing/read-only';
import { TP1_PROFILE_REVISION, inspectListingTerms, listingExplanation } from '@kynesyslabs/dacs/wire';
import { addressForClaim, claimForAddress, claimIdentityMatcher, decodeSignature, isCanonicalEd25519Signature, isSmallOrderPublicKey } from './demos-claims.mjs';
import { OS_INTEGER } from './chain.mjs';
import { MAX_STORAGE_ARTIFACT_BYTES } from './wallet-transactions.mjs';
import { OperationError } from '../operations.mjs';
// Listing publication runs before a host exists. Select the same build mode
// here without importing the host, whose protocol depends on DEM_RAIL below.
// A start refuses when it differs from the host's KIT_TP1_VET_MODE.
export const LISTING_VET_MODE = SELLER_FULFILMENT_VET_MODES.tp1G3Orchestrator;

export const DEM_RAIL = Object.freeze({ railId: 'demos-native:DEM', railVersion: 1 });
export const DEM_DECIMALS = 9;
export const SDK_PROVENANCE = Object.freeze({
  package: '@kynesyslabs/dacs',
  version: DACS_SDK_VERSION,
  source: 'the @kynesyslabs/dacs peer dependency at this package\'s own version, built from the same repository',
  standardPin: DACS_STANDARD_PIN,
});

const LISTING_SEPARATOR = 'dacs-listing:v1:';

/** Whether a new Listing's identity has no session nonce: only under the two-sided profile. Otherwise it is made as in Phase 0. */
export const LISTING_WITHOUT_NONCE = TP1_PROFILE_REVISION === PHASE1_PROFILE_REVISION;

// Zero bytes of an ed25519 signature's length, for sizes needed before anything is signed. Only measured, never stored or sent.
const signaturePlaceholder = () => new Uint8Array(64);
const canonicalBytes = (value) => Buffer.byteLength(canonicalize(value), 'utf8');

export function utf8(bytes) {
  return Buffer.from(bytes).toString('utf8');
}

function listingDraftBytes(draft) {
  assertNoSessionNonce(draft?.seller?.identity);
  if (draft == null || draft.seller?.identity) assertSignableDraft(draft);
  const input = signingBytesFor(draft, 'Listing', isListingDraft);
  if (!input.ok) {
    // Surface the canonical form's refusal without using its hash for signing.
    if (draft?.seller?.identity) contentHash(draft);
    throw new Error(`the listing draft cannot be signed (${input.error.code})`);
  }
  return input.value.bytes;
}

/**
 * Under the two-sided profile, throws OperationError `listing_identity_session_nonce` when `identity`, the seller's identity of
 * a Listing to be signed, has a `sessionNonce`: a session nonce belongs to a session, and a Listing to none (DACS-1 §6.3.2).
 */
export function assertNoSessionNonce(identity) {
  if (LISTING_WITHOUT_NONCE && identity?.sessionNonce !== undefined) throw new OperationError('listing_identity_session_nonce', 'A Listing\'s identity must not carry a session nonce.');
}
// Wallets sign raw UTF-8 messages; DACS signed_bytes are UTF-8(separator || hex hash),
// so the wallet message is exactly that string. A draft that attachListingSignature
// refuses for its size or shape has no message.
export function listingSigningMessage(draft) {
  assertNewText(draft);
  return utf8(listingDraftBytes(draft));
}

export function storedListingMessage(draft) {
  return utf8(signedBytes(LISTING_SEPARATOR, contentHash(draft)));
}

export function verifyComponent(input) {
  try {
    const { signedBytes: bytes, signature } = input;
    if (signature?.algorithm !== 'ed25519' || !isCanonicalEd25519Signature(signature.value)) return false;
    const raw = canonicalDemosAgentPublicKey(signature.signer);
    if (!raw || isSmallOrderPublicKey(raw)) return false;
    return ed25519Verify(bytes, Buffer.from(signature.value, 'base64url'), publicKeyFromRaw(raw));
  } catch {
    return false;
  }
}

// `sessionNonce`, when given, is the challenge the seller issued for this
// presentation (CORE SN-1..SN-3: lowercase hex, 32 to 128 characters) and is
// presented as it is; without it the nonce is derived from `sessionSeed`, which
// a seller host that issues its own challenges refuses. Under the two-sided
// profile the bundle then has no such field.
export function buildUnsignedIdentityBundle({ address, presentedAt, sessionSeed, sessionNonce, claims = [] }) {
  const claim = claimForAddress(address);
  if (sessionNonce !== undefined && (typeof sessionNonce !== 'string' || !/^[0-9a-f]{32,128}$/.test(sessionNonce))) throw new TypeError('sessionNonce must be the issued challenge: lowercase hex of 32 to 128 characters');
  const nonce = sessionNonce ?? (LISTING_WITHOUT_NONCE ? undefined : sha256Hex(`dacs-chatgpt-plugin:${sessionSeed}:${claim}:${presentedAt}`));
  const bundle = {
    bundleVersion: '1',
    presentedBy: claim,
    presentedAt,
    ...(nonce === undefined ? {} : { sessionNonce: nonce }),
    claims: [{ ref: claim }, ...claims],
  };
  const { recordHash: bundleHash, bytes } = identityPresentationInput(bundle);
  return { bundle, bundleHash, message: utf8(bytes) };
}

export function identityPresentationInput(bundle) {
  const input = signingBytesFor(bundle, 'IdentityBundle', value => isIdentityBundle(presentedBundle(value, PLACEHOLDER_SIGNATURE_VALUE)));
  if (!input.ok) throw new Error(`the identity bundle cannot be signed (${input.error.code})`);
  return input.value;
}

const presentedBundle = (bundle, value) => {
  const copy = structuredClone(bundle);
  return { ...copy, presentation: { kind: 'per-claim', signatures: [{ ref: copy.presentedBy, signature: value }] } };
};

/**
 * The unsigned identity `bundle` at the canonical size attachIdentityPresentation gives it, with a placeholder where the
 * signature goes. For sizes needed before anything is signed; it is not a valid presentation.
 */
export function identityBundleAtSignedSize(bundle) {
  return presentedBundle(bundle, PLACEHOLDER_SIGNATURE_VALUE);
}

export function attachIdentityPresentation({ bundle, bundleHash }, walletSignature) {
  const value = decodeSignature(walletSignature).toString('base64url');
  const signed = presentedBundle(bundle, value);
  const input = signingBytesFor(signed, 'IdentityBundle', isIdentityBundle);
  if (!input.ok || input.value.recordHash !== bundleHash) throw new Error('identity bundle does not preserve its signed scope');
  const ok = verifyComponent({
    signedBytes: input.value.bytes,
    signature: { algorithm: 'ed25519', signer: input.value.record.presentedBy, value },
  });
  if (!ok) throw new Error('identity presentation signature does not verify for the agent wallet');
  return signed;
}

export function normalizeDemAmount(value) {
  if (typeof value !== 'string') throw new TypeError('DEM price must be decimal text');
  const amount = canonicalizeDecimal(value);
  const os = baseUnits(amount, DEM_DECIMALS);
  // No balance has more OS digits (chain.mjs), so a longer price could never be
  // paid; rejecting it here keeps it out of every listing, purchase and result.
  if (!OS_INTEGER.test(os)) throw new Error('price is longer than any Demos balance');
  if (BigInt(os) <= 0n) throw new Error('price must be positive');
  return { amount, amountOs: os };
}

export function buildListingDraft(input) {
  assertNoSessionNonce(input.identityBundle);
  assertNewText(input);
  const draft = rebuildListingDraft(input);
  assertNewText(draft);
  return draft;
}

export function rebuildListingDraft(input) {
  const draft = draftFromTerms(input);
  assertSignableDraft(draft);
  return draft;
}

/** The draft of these terms before its form and size are checked, only to compare it with a stored draft. */
export function draftFromTerms(input) {
  const { listingId, listingVersion, notBefore, notAfter } = input;
  return {
    dacsVersion: '1',
    listingVersion,
    listingId,
    requiredCapabilities: ['SR-1', 'SR-2'],
    ...listingDraftTerms(input),
    validity: notAfter === undefined ? { notBefore } : { notBefore, notAfter },
  };
}

const REQUIRED_BAND_FIELDS = ['bandCenter', 'minPct', 'maxPct', 'maxTurns'];
const BAND_FIELDS = [...REQUIRED_BAND_FIELDS, 'timeoutSec', 'rfqInitiator'];

function priceAndPhase(input) {
  const range = Object.hasOwn(input, 'band');
  if (range === Object.hasOwn(input, 'priceDem')) throw new TypeError('Give either priceDem or one complete band.');
  if (!range) {
    const { amount } = normalizeDemAmount(input.priceDem);
    return { pricing: { kind: 'fixed', price: { amount, currency: 'DEM' } }, phase: { kind: 'negotiate-fixed-price' } };
  }
  const { band } = input;
  if (!band || typeof band !== 'object' || Array.isArray(band) || Object.keys(band).some(key => !BAND_FIELDS.includes(key))
      || !REQUIRED_BAND_FIELDS.every(key => Object.hasOwn(band, key))) throw new TypeError('Give either priceDem or one complete band.');
  const { bandCenter, minPct, maxPct, maxTurns } = band;
  const timeoutSec = Object.hasOwn(band, 'timeoutSec') ? band.timeoutSec : 600;
  const rfqInitiator = Object.hasOwn(band, 'rfqInitiator') ? band.rfqInitiator : 'buyer';
  if (rfqInitiator !== 'buyer') throw new TypeError('The buyer must start the price talk.');
  return {
    pricing: { kind: 'negotiable', bandCenter: structuredClone(bandCenter), minPct, maxPct },
    phase: { kind: 'negotiate-rfq', parameters: { maxTurns, timeoutSec, rfqInitiator } },
  };
}

export function listingDraftTerms(input) {
  const { tags } = input;
  const tagCount = Array.isArray(tags) ? tags.length : undefined;
  if (!Number.isInteger(tagCount) || tagCount < 0 || tagCount > 16) {
    throw new Error('the pinned SDK rejected this listing draft');
  }
  const { identityBundle, displayName, publicEndpoint, title, description, category,
    deadlineSecAfterCommit = 3600, expectedSizeBytes, credentialAges } = input;
  const { pricing, phase } = priceAndPhase(input);
  const requirement = requirementFor(BASE_REQUIREMENT, NO_CHOICE, credentialAges);
  if (!requirement.ok) throw new TypeError(requirement.error.code);
  const fields = {
    seller: { identity: structuredClone(identityBundle), displayName, publicEndpoint },
    offering: {
      title,
      description,
      category,
      tags: Array.from({ length: tagCount }, (_, index) => tags[index]),
      deliverable: { ...(expectedSizeBytes === undefined ? {} : { expectedSizeBytes }), kind: 'storage-program', schemaUrl: 'urn:dacs-chatgpt-plugin:v0.1:seller-defined-delivery', accessModel: 'public' },
    },
    buyerRequirement: LISTING_VET_MODE === SELLER_FULFILMENT_VET_MODES.counterparty
      ? structuredClone(requirement.value)
      : requirement.value.required.length === BASE_REQUIREMENT.required.length
        ? { requirementVersion: '1', required: [], preferredPresentation: 'any' } : requirement.value,
    pipeline: [
      phase,
      { kind: 'commit-payee-bound-agreement' },
      { kind: 'pay-dem', parameters: { rail: DEM_RAIL.railId } },
      { kind: 'deliver-storage-program' },
    ],
    pricing,
    acceptedRails: [{ ...DEM_RAIL }],
    terms: { deadlineSecAfterCommit, cancellationPolicy: 'pre-commit',
      transcriptDisclosurePolicy: pricing.kind === 'fixed' ? 'encrypted-anchored-recommended' : 'none' },
  };
  if (pricing.kind === 'negotiable' && inspectListingTerms(fields).kind !== 'rfq') throw new TypeError('Invalid price range or RFQ terms.');
  return fields;
}

// Measure with a placeholder signature. Only an unsigned draft passes the subsequent record check.
function assertSignableDraft(draft) {
  const unsigned = { ...draft };
  delete unsigned.signature;
  const isDraft = isListingDraft(unsigned);
  if (isDraft || isOversizedListingDraft(unsigned)) {
    refuseOverStorageLimit(unsigned, measuredBytes({ ...unsigned, signature: { algorithm: 'ed25519', signer: unsigned.seller.identity.presentedBy, value: PLACEHOLDER_SIGNATURE_VALUE } }));
  }
  if (!isDraft) {
    // The size predicate also returns false when the signed scope has no canonical form.
    if (hasListingDraftShape(unsigned)) contentHash(unsigned);
    throw new Error('the pinned SDK rejected this listing draft');
  }
}

export function attachListingSignature(draft, walletSignature) {
  const bytes = listingDraftBytes(draft);
  const signer = draft.seller.identity.presentedBy;
  const value = decodeSignature(walletSignature).toString('base64url');
  const listing = { ...structuredClone(draft), signature: { algorithm: 'ed25519', signer, value } };
  if (!verifyComponent({ signedBytes: bytes, signature: listing.signature })) {
    throw new Error('listing signature does not verify for the agent wallet');
  }
  return listing;
}

/**
 * The canonical size in bytes of the Listing its seller makes by signing `draft`. The SDK builds the signature as it does for
 * a publication, over a placeholder value of the same length, so no key is used. Rejects as signComponentArtifact does.
 */
export async function signedListingBytes(draft) {
  return canonicalBytes(await signComponentArtifact(draft, LISTING_SEPARATOR, { algorithm: 'ed25519', signer: draft.seller.identity.presentedBy, sign: signaturePlaceholder }));
}

// The canonical bytes of `value`, or 0 for one without a canonical form, which its hash refuses.
function measuredBytes(value) {
  try { return canonicalBytes(value); } catch { return 0; }
}

/** Whether a Listing draft exceeds the unsigned body limit. */
export function isOversizedListingDraft(value) {
  return hasListingDraftShape(value) && oversizedListingOctets(value) !== null;
}

function refuseOverStorageLimit(draft, signedBytes) {
  const limitBytes = MAX_STORAGE_ARTIFACT_BYTES;
  if (signedBytes <= limitBytes) return;
  const unsignedBytes = canonicalBytes(draft);
  throw new OperationError('listing_too_large', `the signed Listing would be ${signedBytes} bytes (${unsignedBytes} without its signature), over the ${limitBytes} bytes one storage CREATE carries; `
    + 'shorten its text, or publish the long text elsewhere and name it in offering.extendedDescriptionUrl with offering.extendedDescriptionHash; the Listing was not signed, stored or sent',
  { unsignedBytes, signedBytes, limitBytes });
}

/**
 * Refuses a Listing draft that the seller could not store once signed: one storage CREATE carries the signed Listing in at
 * most MAX_STORAGE_ARTIFACT_BYTES. Rejects with OperationError `listing_too_large` and `details` `{ unsignedBytes, signedBytes,
 * limitBytes }`. A smaller value that is not a Listing draft is left to the publication's own checks.
 */
export async function assertListingFitsStorage(draft) {
  if (!isListingDraft(draft) && !isOversizedListingDraft(draft)) return;
  refuseOverStorageLimit(draft, await signedListingBytes(draft));
}

export function logicalListingAddress(listing) {
  return listingAddress(listing.seller.identity.presentedBy, listing.listingId, listing.listingVersion);
}

// Ordered DACS-1 reader via the SDK. Revocation surfaces come from the caller;
// a missing or stale catalog observation yields `indeterminate`, never `absent`.
// Rail authority must be authenticated by the caller; missing authority is indeterminate.
export async function validateListing(listing, { now, revocationSurfaces, readMarker, loadRailResolution }) {
  return validateListingArtifact(listing, {
    nowMs: () => now(),
    verifyListingSignature: verifyComponent,
    verifyIdentityPresentation: ({ bundle, signedBytes: bytes }) => {
      const isPresenter = claimIdentityMatcher(bundle.presentedBy);
      const proof = bundle.presentation?.kind === 'per-claim' && bundle.presentation.signatures.find((entry) => isPresenter(entry.ref));
      return Boolean(proof && verifyComponent({ signedBytes: bytes, signature: { algorithm: 'ed25519', signer: bundle.presentedBy, value: proof.signature } }));
    },
    verifySellerControl: ({ bundle, signer }) => {
      const isSigner = claimIdentityMatcher(signer);
      return isSigner(bundle.presentedBy) && bundle.claims.some((claim) => isSigner(claim.ref));
    },
    revocation: { surfaces: revocationSurfaces, readMarker, verifyMarkerSignature: verifyComponent },
    loadRailResolution,
  });
}

const SUPPORTED_PHASES = Object.freeze(['negotiate-fixed-price', 'commit-payee-bound-agreement', 'pay-dem', 'deliver-storage-program']);

export const MAX_OFFERING_TITLE_LENGTH = 200;

// True for a title the purchased report can carry: a string of 1 to MAX_OFFERING_TITLE_LENGTH characters.
export function isReportableTitle(title) {
  return typeof title === 'string' && title.length > 0 && title.length <= MAX_OFFERING_TITLE_LENGTH;
}

// v0.1 transacts only fixed-price native DEM listings. Anything else stays
// discoverable but is reported as unsupported for purchase. A Listing whose
// title the purchased report would refuse is unsupported too: the Standard
// admits an empty title, but no Deliverable could be produced for that order.
// An explicit RFQ check (`mode`) admits a talk without selecting a price.
export function purchaseSupport(listing, mode) {
  const reasons = [];
  const pipeline = Array.isArray(listing?.pipeline) ? listing.pipeline : [];
  if (mode === 'rfq' || listing?.pricing?.kind === 'negotiable' ||
      (listing?.pricing?.kind === 'fixed' && pipeline.some(step => step?.kind === 'negotiate-rfq'))) {
    const selection = inspectListingTerms(listing);
    if (selection.ok === false) reasons.push(listingExplanation(listing, selection.code));
    else if (selection.kind !== 'rfq') reasons.push('A price range is required.');
    else if (mode !== 'rfq') reasons.push('A price talk is needed. No price is agreed.');
    const payee = selection.kind === 'rfq' ? addressForClaim(listing.seller.identity.presentedBy) : null;
    return { supported: reasons.length === 0, reasons, payee };
  }
  if (!isReportableTitle(listing?.offering?.title)) reasons.push(`offering title is not 1 to ${MAX_OFFERING_TITLE_LENGTH} characters`);
  if (listing?.pricing?.kind !== 'fixed') reasons.push('pricing is not fixed-price');
  if (listing?.pricing?.price?.currency !== 'DEM') reasons.push('price currency is not DEM');
  let amount = null;
  try {
    amount = normalizeDemAmount(listing?.pricing?.price?.amount);
  } catch {
    reasons.push('price amount is not a positive DEM decimal');
  }
  const rails = Array.isArray(listing?.acceptedRails) ? listing.acceptedRails : [];
  if (!rails.some((rail) => rail?.railId === DEM_RAIL.railId && rail.railVersion === DEM_RAIL.railVersion)) reasons.push('listing does not accept demos-native:DEM');
  if (!pipeline.some((phase) => phase?.kind === 'pay-dem' && phase?.parameters?.rail === DEM_RAIL.railId)) reasons.push('pipeline has no pay-dem phase on demos-native:DEM');
  if (pipeline.length !== SUPPORTED_PHASES.length || !SUPPORTED_PHASES.every((kind, index) => pipeline[index]?.kind === kind)) reasons.push('pipeline is outside the fixed-price DEM storage profile');
  if (listing?.offering?.deliverable?.kind !== 'storage-program' || listing.offering.deliverable.accessModel !== 'public') reasons.push('delivery is not public storage-program');
  let payee = null;
  try {
    payee = addressForClaim(listing?.seller?.identity?.presentedBy);
  } catch {
    reasons.push('seller is not a did:demos:agent claim');
  }
  return {
    supported: reasons.length === 0,
    reasons,
    price: amount ? { amount: amount.amount, currency: 'DEM', amountOs: amount.amountOs } : null,
    payee,
  };
}

export { contentHash, canonicalize };
