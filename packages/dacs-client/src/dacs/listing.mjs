// Listing construction (for wallet signing), the purchase-support policy and the DEM rail a purchase uses.
// Standard validation lives in ./listing-read-only.mjs and is re-exported here.
//
// Contracts: DACS-Standard d45c0a292006b2fd2e40d2dbe0cd7ed518ad0f20,
// CORE CF-1 / CF-2 / SIG-1 and DACS-1 Listing reader. Implementation imports
// resolve to this repository's SDK workspace; no historical demo is authority.
import { canonicalize, contentHash, sha256Hex, listingAddress, baseUnits, canonicalizeDecimal, stripSignature } from '@kynesyslabs/dacs/canonical';
import { PLACEHOLDER_SIGNATURE_VALUE, signingBytesFor } from '@kynesyslabs/dacs/ingress/v1';
import { evaluateRailAvailabilitySelection } from '@kynesyslabs/dacs/registry';
import { inspectListingTerms, listingExplanation } from '@kynesyslabs/dacs/wire';
import {
  signedBytes,
  isIdentityBundle,
  hasListingDraftShape,
  isListingDraft,
  listingEnvelopeShapeRefusal,
  LISTING_SIZE_LIMIT_OCTETS,
  oversizedListingOctets,
  DACS_STANDARD_PIN,
  VERSION as DACS_SDK_VERSION,
} from '@kynesyslabs/dacs/listing/read-only';
import { addressForClaim, claimForAddress, decodeSignature } from '../signatures.mjs';
import { OS_INTEGER, OS_VERIFIABLE_MAX } from './chain.mjs';
import { DEM_RAIL, verifyComponent } from './listing-read-only.mjs';
import { BUYER_TALKS } from './negotiation-switch.mjs';
import { purchaseActionsAdmitted } from './purchase-actions-admitted.mjs';
import { OperationError } from '../client-errors.mjs';

export { DEM_RAIL, verifyComponent, validateListing } from './listing-read-only.mjs';

export const DEM_DECIMALS = 9;
export const SDK_PROVENANCE = Object.freeze({
  package: '@kynesyslabs/dacs',
  version: DACS_SDK_VERSION,
  source: '@kynesyslabs/dacs package implementation',
  standardPin: DACS_STANDARD_PIN,
});

/**
 * The steward-signed DEM rail record a purchase uses: the exact text of the seller package's `vectors/testnet-records/rail-record.json`,
 * its SHA-256 and the steward's Ed25519 key. Only a reviewed release changes them; no option, file or network reply does.
 */
export const DEM_RAIL_RECORD = Object.freeze({
  text: '{"production":false,"rail":{"asset":{"decimals":9,"kind":"native-dem","symbol":"DEM"},"availability":"live","governance":{"acceptedAt":1795392000,"anchoring":"in-code","proposedBy":"did:demos:agent:b394613ff268d1148f7d51dbab06264a20442db085fe2aaa014e8031b17f0793"},"network":{"kind":"demos"},"parameters":{},"phaseHandler":"pay-dem","railId":"demos-native:DEM","railType":"demos-native","railVersion":1,"signature":{"algorithm":"ed25519","signer":"did:demos:agent:b394613ff268d1148f7d51dbab06264a20442db085fe2aaa014e8031b17f0793","value":"iTXdLiD1HUnI0vEwldUmKUlRIFuWTW4Q_MonVYiNmcm1MXLRIUnsy4hW_Ni5m3QB3TtlFOlOlL83SpeXcf0VDQ"}},"railRegistryVersion":1,"stewardClaim":"did:demos:agent:b394613ff268d1148f7d51dbab06264a20442db085fe2aaa014e8031b17f0793","stewardPublicKey":"s5RhP_Jo0RSPfVHbqwYmSiBELbCF_iqqAU6AMbF_B5M"}',
  sha256: '952fc8ea90c84bf9625d452fd975d70706605f5158a7c6c7e7cc0c677e898d0b',
  stewardPublicKey: 's5RhP_Jo0RSPfVHbqwYmSiBELbCF_iqqAU6AMbF_B5M',
});

const LISTING_SEPARATOR = 'dacs-listing:v1:';
const SESSION_NONCE = /^[0-9a-f]{64}$/;

export function utf8(bytes) {
  return Buffer.from(bytes).toString('utf8');
}

// A session nonce belongs to a session, and a Listing to none (DACS-1 §6.3.2), so a draft to sign has none in its seller's identity.
function assertNoSessionNonce(draft) {
  if (draft?.seller?.identity?.sessionNonce !== undefined) throw new OperationError('listing_identity_session_nonce', 'A Listing\'s identity must not carry a session nonce.');
}

// Wallets sign raw UTF-8 messages; DACS signed_bytes are UTF-8(separator || hex hash),
// so the wallet message is exactly that string. A draft that attachListingSignature
// refuses for its size or shape has no message.
export function listingSigningMessage(draft) {
  assertListingDraft(draft);
  return utf8(signedBytes(LISTING_SEPARATOR, contentHash(draft)));
}

// A `signature` that `draft` already has is left out, because signing replaces it.
function assertListingDraft(draft) {
  assertNoSessionNonce(draft);
  const unsigned = { ...draft };
  delete unsigned.signature;
  if (!hasListingDraftShape(unsigned)) throw new Error('the pinned SDK rejected this listing draft');
  const bytes = oversizedListingOctets(unsigned);
  if (bytes === null) return;
  throw new Error(`the Listing draft has ${bytes} canonical bytes without its signature, over the ${LISTING_SIZE_LIMIT_OCTETS} bytes of DACS-1 §6.3.4; `
    + 'shorten its text, or publish the long text elsewhere and name it in offering.extendedDescriptionUrl with offering.extendedDescriptionHash');
}

/**
 * Whether `value` is a whole signed Listing. It says nothing about who signed it or whether its signature verifies.
 * An ordinary order takes the Phase 0 check of the draft, which sets no size limit. `twoSided: true` checks the whole envelope.
 */
export function isSignedListing(value, { twoSided = false } = {}) {
  if (!twoSided) {
    const { signature, ...unsigned } = value ?? {};
    return typeof signature?.value === 'string' && isListingDraft(unsigned);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const draft = { ...value };
  if (listingEnvelopeShapeRefusal(draft) !== null) return false;
  delete draft.signature;
  return hasListingDraftShape(draft);
}

function identityPresentationInput(bundle) {
  const input = signingBytesFor(bundle, 'IdentityBundle', (draft) => isIdentityBundle({
    ...draft, presentation: { kind: 'per-claim', signatures: [{ ref: draft.presentedBy, signature: PLACEHOLDER_SIGNATURE_VALUE }] },
  }));
  if (!input.ok) throw new Error(`the identity bundle cannot be signed (${input.error.code})`);
  return input.value;
}

/**
 * Builds the unsigned identity bundle `address` presents to the seller, with its hash and the wallet message that signs it.
 * `sessionNonce` is the nonce of the seller's challenge; the client derives none. Throws TypeError unless it is 64 lowercase hex.
 * `claims` are further claims to show; they stand after the presenting identity.
 */
export function buildUnsignedIdentityBundle({ address, presentedAt, sessionNonce, claims = [] }) {
  if (typeof sessionNonce !== 'string' || !SESSION_NONCE.test(sessionNonce)) throw new TypeError('the session nonce must be the seller challenge nonce: 64 lowercase hex');
  const claim = claimForAddress(address);
  const bundle = { bundleVersion: '1', presentedBy: claim, presentedAt, sessionNonce, claims: [{ ref: claim }, ...claims] };
  const { recordHash: bundleHash, bytes } = identityPresentationInput(bundle);
  return { bundle, bundleHash, message: utf8(bytes) };
}

export function attachIdentityPresentation({ bundle, bundleHash }, walletSignature) {
  const value = decodeSignature(walletSignature).toString('base64url');
  const copy = structuredClone(bundle);
  const signed = { ...copy, presentation: { kind: 'per-claim', signatures: [{ ref: copy.presentedBy, signature: value }] } };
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
  const amount = canonicalizeDecimal(String(value));
  const os = baseUnits(amount, DEM_DECIMALS);
  // No balance has more OS digits (chain.mjs), so a longer price could never be
  // paid.
  if (!OS_INTEGER.test(os)) throw new Error('price is longer than any Demos balance');
  if (BigInt(os) <= 0n) throw new Error('price must be positive');
  // A payment above OS_VERIFIABLE_MAX could be sent but never read back
  // (chain.mjs). Rejecting it here keeps it out of every listing draft, buyer
  // purchase (purchaseSupport) and seller session (protocolSupport).
  if (BigInt(os) > OS_VERIFIABLE_MAX) throw Object.assign(new Error(`price exceeds ${OS_VERIFIABLE_MAX} OS, the largest payment a Demos transaction read can verify`), { code: 'price_unverifiable' });
  return { amount, amountOs: os };
}

// Why a Listing's price is not a payable and verifiable DEM amount, or null.
export function demPriceProblem(listing) {
  try {
    normalizeDemAmount(listing?.pricing?.price?.amount);
    return null;
  } catch (error) {
    return error?.code === 'price_unverifiable' ? error.message : 'price amount is not a positive DEM decimal';
  }
}

export function buildListingDraft({
  identityBundle,
  displayName,
  publicEndpoint,
  listingId,
  listingVersion,
  title,
  description,
  category,
  tags,
  priceDem,
  notBefore,
  notAfter,
  deadlineSecAfterCommit = 3600,
}) {
  const { amount } = normalizeDemAmount(priceDem);
  const draft = {
    dacsVersion: '1',
    listingVersion,
    listingId,
    requiredCapabilities: ['SR-1', 'SR-2'],
    seller: { identity: structuredClone(identityBundle), displayName, publicEndpoint },
    offering: {
      title,
      description,
      category,
      tags,
      deliverable: { kind: 'storage-program', schemaUrl: 'urn:dacs-chatgpt-plugin:v0.1:seller-defined-delivery', accessModel: 'public' },
    },
    buyerRequirement: { requirementVersion: '1', required: [], preferredPresentation: 'any' },
    pipeline: [
      { kind: 'negotiate-fixed-price' },
      { kind: 'commit-payee-bound-agreement' },
      { kind: 'pay-dem', parameters: { rail: DEM_RAIL.railId } },
      { kind: 'deliver-storage-program' },
    ],
    pricing: { kind: 'fixed', price: { amount, currency: 'DEM' } },
    acceptedRails: [{ ...DEM_RAIL }],
    terms: { deadlineSecAfterCommit, cancellationPolicy: 'pre-commit', transcriptDisclosurePolicy: 'encrypted-anchored-recommended' },
    validity: notAfter === undefined ? { notBefore } : { notBefore, notAfter },
  };
  assertListingDraft(draft);
  return draft;
}

export function attachListingSignature(draft, walletSignature) {
  assertListingDraft(draft);
  const signer = draft.seller.identity.presentedBy;
  const value = decodeSignature(walletSignature).toString('base64url');
  const listing = { ...structuredClone(draft), signature: { algorithm: 'ed25519', signer, value } };
  if (!verifyComponent({ signedBytes: signedBytes(LISTING_SEPARATOR, contentHash(draft)), signature: listing.signature })) {
    throw new Error('listing signature does not verify for the agent wallet');
  }
  return listing;
}

export function logicalListingAddress(listing) {
  return listingAddress(listing.seller.identity.presentedBy, listing.listingId, listing.listingVersion);
}

// The Listing's declared deliverable access model. Absent means public (as
// the SDK fulfilment reader); any other value, including an unknown one, is
// returned as declared and treated as non-public.
export function deliverableAccessModel(listing) {
  const deliverable = listing?.offering?.deliverable;
  return deliverable?.accessModel === undefined ? 'public' : deliverable.accessModel;
}

// This client writes and reads only public storage programs, so it can never
// satisfy a declared non-public deliverable (DACS-4 §9.6.1 DV-2).
export function deliverableAccessProblem(listing) {
  const model = deliverableAccessModel(listing);
  return model === 'public' ? null : `deliverable accessModel ${typeof model === 'string' ? model.slice(0, 64) : 'is malformed and'} is not public; this client reads only public deliverables (DACS-4 §9.6.1 DV-2)`;
}

// v0.1 transacts only fixed-price native DEM listings. Anything else stays
// discoverable but is reported as unsupported for purchase. While purchase
// actions are held, every listing carries the hold reason first.
// An explicit RFQ check admits a talk without selecting a price. Without price talks no reason names one.
export function purchaseSupport(listing, mode) {
  const reasons = purchaseActionsAdmitted() ? [] : ['rail availability is not authenticated; purchase actions are held'];
  const pipeline = Array.isArray(listing?.pipeline) ? listing.pipeline : [];
  if (mode === 'rfq' || (BUYER_TALKS && (listing?.pricing?.kind === 'negotiable' ||
      (listing?.pricing?.kind === 'fixed' && pipeline.some(step => step?.kind === 'negotiate-rfq'))))) {
    const selection = inspectListingTerms(listing);
    if (selection.ok === false) reasons.push(listingExplanation(listing, selection.code));
    else if (selection.kind !== 'rfq') reasons.push('A price range is required.');
    else if (mode !== 'rfq') reasons.push('A price talk is needed. No price is agreed.');
    const payee = selection.kind === 'rfq' ? addressForClaim(listing.seller.identity.presentedBy) : null;
    return { supported: reasons.length === 0, reasons, payee };
  }
  const access = deliverableAccessProblem(listing);
  if (access) reasons.push(access);
  if (listing?.pricing?.kind !== 'fixed') reasons.push('pricing is not fixed-price');
  if (listing?.pricing?.price?.currency !== 'DEM') reasons.push('price currency is not DEM');
  const priceProblem = demPriceProblem(listing);
  if (priceProblem) reasons.push(priceProblem);
  const amount = priceProblem ? null : normalizeDemAmount(listing.pricing.price.amount);
  const rails = Array.isArray(listing?.acceptedRails) ? listing.acceptedRails : [];
  // DACS-1 LRR-3 / LRR-6: a present railVersion must be exactly the version
  // this client implements; an absent one means the latest version, which in
  // the client's in-code PA-1 resolution (validateListing) is that same one.
  if (!rails.some((rail) => rail?.railId === DEM_RAIL.railId && (rail?.railVersion === undefined || rail.railVersion === DEM_RAIL.railVersion))) reasons.push(`listing does not accept demos-native:DEM version ${DEM_RAIL.railVersion}`);
  if (!pipeline.some((phase) => phase?.kind === 'pay-dem' && phase?.parameters?.rail === DEM_RAIL.railId)) reasons.push('pipeline has no pay-dem phase on demos-native:DEM');
  if (pipeline.some((phase) => /^negotiate-/.test(phase?.kind ?? '') && phase.kind !== 'negotiate-fixed-price')) reasons.push('negotiation is not fixed-price');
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

// The SDK passes a rail only in its signed shape, where the type demos-native means native DEM on the demos network through pay-dem.
const isLiveDemRail = (rail) => rail.railId === DEM_RAIL.railId && rail.railVersion === DEM_RAIL.railVersion && rail.railType === 'demos-native'
  && rail.governance.anchoring === 'in-code' && rail.availability === 'live';

/**
 * Returns the `loadRailResolution` a purchase verdict gives validateListing, or undefined, which keeps the held default. It returns one only
 * while purchase actions are admitted and `record` (`{ text, sha256, stewardPublicKey }`, normally DEM_RAIL_RECORD) matches both of its pins,
 * is a testnet record and holds the DEM rail this client implements, signed by that steward and live for a new session.
 */
export function purchaseRailResolution(record) {
  if (!purchaseActionsAdmitted() || sha256Hex(record.text) !== record.sha256) return undefined;
  const { rail, stewardClaim, stewardPublicKey, production } = JSON.parse(record.text);
  // Testnet only: a production record releases nothing here.
  if (production !== false || stewardPublicKey !== record.stewardPublicKey) return undefined;
  // The SHA-256 above pins the whole record, so the rail's own digest is the pinned one.
  const { decision } = evaluateRailAvailabilitySelection(rail, {
    stewardClaim, stewardPublicKey, pinnedRailDigest: contentHash(stripSignature(rail)), sessionState: 'new',
    operatorContext: { source: 'local-operator-policy', production }, operatorPreflightOk: false,
  });
  if (decision !== 'pass' || !isLiveDemRail(rail)) return undefined;
  const definition = { railId: rail.railId, railVersion: rail.railVersion, phaseHandler: rail.phaseHandler, governanceAnchoring: rail.governance.anchoring, signatureValid: true };
  return () => ({ trustPhase: 'PA-1', trustPolicyAcceptsPA1: true, registry: { state: 'not-used', entries: [], definitions: [] }, inCodeDefinitions: [definition] });
}

export { contentHash, canonicalize };
