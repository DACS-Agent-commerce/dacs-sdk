// Discovery document and endpoint proof (new).
//
// The seller serves GET /.well-known/dacs-seller.json: a document signed by
// its Listing key under `dacs-seller-http:v1:discovery:`. Before anything is
// signed for a purchase, the buyer accepts the endpoint only if the signer is
// the verified Listing's seller and `publicEndpoint` equals the Listing's value
// byte for byte. This stops a Listing from aiming buyer traffic at a server its
// seller does not control. The document carries the TP-1 profile and states
// the TP-1 restrictions as its capabilities.
import { activeRig } from "../internal/rig-context.js";
import { types } from "node:util";
import { snapshotWireJsonRead } from "../canonical/snapshot.js";
import { isCanonicalJobId } from "../negotiate/jobId.js";
import { canonicalize } from "../canonical/jcs.js";
import { PLACEHOLDER_SIGNATURE_VALUE } from "../ingress/v1/signing/record-signing-bytes.js";
import { commitmentReceiptTime, MAX_WIRE_ARTIFACT_BYTES, TP1_COMMIT_PHASE, type CommitmentReceiptReader } from "./commitment.js";
import type { SellerSessionDelegationPayload } from "./delegation.js";
import { assertPeerProfile, assertTp1Binding, assertTp1Authority, isTp1WireProfile, TP1_CAPABILITIES, TP1_RFQ_CAPABILITIES, type Tp1Binding, type Tp1WireProfile } from "./profile.js";
import { phaseOneWire } from "./revision.js";
import { DACS_SELLER_HTTP_DOMAINS, DACS_SELLER_HTTP_LIMITS, DACS_SELLER_HTTP_PATHS, DACS_SELLER_HTTP_V1, isReadRoute } from "./routes.js";
import {
  admitWireJson, readOrderJson, claimKey, cloneJson, envelopeSignatureBytes, fail, hasKeys, isClaim, isHash, isListingPin, isRecord, isUint,
  lacksProfile, ownedArtifact, ownedBytes, ownedConfig, ownedFields, uncurry, sameCanonical, verifyEd25519, WireError, withCanonicalClaims, type JsonRecord, type ListingPin, type WireSigner,
} from "./validate.js";
import { deepFreeze } from "../internal/deepFreeze.js";

export const DACS_SELLER_DISCOVERY_FORMAT = "dacs-seller-discovery/v1";

export interface DiscoveryPayload {
  format: typeof DACS_SELLER_DISCOVERY_FORMAT;
  profile: Tp1WireProfile;
  seller: string;
  publicEndpoint: string;
  transport: [typeof DACS_SELLER_HTTP_V1];
  listings: ListingPin[];
  capabilities: typeof TP1_CAPABILITIES | typeof TP1_RFQ_CAPABILITIES;
  ready: boolean;
  issuedAt: number;
  expiresAt: number;
}

export interface DiscoveryDocument {
  payload: DiscoveryPayload;
  signature: string;
}

const FIELDS = ["format", "profile", "seller", "publicEndpoint", "transport", "listings", "capabilities", "ready", "issuedAt", "expiresAt"];
const MAX_LISTINGS = 32;
/** Clock skew tolerated on issuedAt. */
const ISSUED_SKEW_MS = 60_000;

/**
 * An HTTPS origin: `https://` and an authority, then at most one `/`, with no
 * credentials, path, query or fragment. A request goes to the origin followed
 * by the signed route path, and discovery to its `/.well-known/dacs-seller.json`
 * (RFC 8615), so a path would leave two buyers forming different URLs.
 * Compared byte for byte, never normalized. Before parsing, the spellings the
 * URL parser would repair into another URL are refused: a backslash, a tab or
 * line break anywhere, and a trailing space or control character. Otherwise
 * the parser repairs spellings such as `https:host` or `https:\\host` that a
 * browser resolves against its own page. Spellings it only normalizes (letter
 * case, a default port) are accepted as written; byte equality with the
 * Listing's endpoint is what binds them.
 */
export function isPublicEndpoint(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) return false;
  const rig = activeRig();
  if (rig) return rig.sellerOrigins.includes(value);
  if (!/^https:\/\/[^/\\]/.test(value) || /[\\\t\n\r]/.test(value) || value.charCodeAt(value.length - 1) <= 0x20) return false;
  if (!/^https:\/\/[^/]+\/?$/.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash && !value.includes("#") && !value.includes("?");
  } catch {
    return false;
  }
}

function payloadValid(p: unknown): p is DiscoveryPayload {
  return hasKeys(p, FIELDS) && p.format === DACS_SELLER_DISCOVERY_FORMAT && isTp1WireProfile(p.profile) && isClaim(p.seller) &&
    isPublicEndpoint(p.publicEndpoint) && Array.isArray(p.transport) && p.transport.length === 1 && p.transport[0] === DACS_SELLER_HTTP_V1 &&
    Array.isArray(p.listings) && p.listings.length > 0 && p.listings.length <= MAX_LISTINGS && p.listings.every(isListingPin) &&
    typeof p.ready === "boolean" && isUint(p.issuedAt) && isUint(p.expiresAt) && p.expiresAt > p.issuedAt &&
    p.expiresAt - p.issuedAt <= DACS_SELLER_HTTP_LIMITS.maxDiscoveryLifetimeMs;
}

// Price ranges and the sentences for people belong to the Phase 1 revision. TP-1 names a refusal by its code alone.
type ListingPair =
  | { pricingKind: "fixed"; negotiation: "negotiate-fixed-price" }
  | { pricingKind: "negotiable"; negotiation: "negotiate-rfq" };

// Price ranges and the two sentences below belong to the Phase 1 revision. Without it only the fixed price is known.
function unsupportedListing(error = new WireError("listing_unsupported", 500)): never {
  if (phaseOneWire) error.message = "This Listing cannot be used for this purchase.";
  throw error;
}

function unsupportedCapabilities(status: number): never {
  const error = new WireError("discovery_capabilities_unsupported", status);
  if (phaseOneWire) error.message = "The seller does not support this purchase.";
  throw error;
}

function advertisedPricing(capabilities: unknown, status: number): ListingPair["pricingKind"] {
  if (isRecord(capabilities)) {
    if (sameCanonical(capabilities, TP1_CAPABILITIES)) return "fixed";
    if (phaseOneWire && sameCanonical(capabilities, TP1_RFQ_CAPABILITIES)) return "negotiable";
  }
  return unsupportedCapabilities(status);
}

function listingPair(pricingKind: unknown, negotiation: unknown): ListingPair {
  if (pricingKind === "fixed" && negotiation === "negotiate-fixed-price") return { pricingKind, negotiation };
  if (phaseOneWire && pricingKind === "negotiable" && negotiation === "negotiate-rfq") return { pricingKind, negotiation };
  return unsupportedListing();
}

/** The bytes a discovery signature covers, from one owned copy of the payload. */
export function discoverySigningBytes(supplied: DiscoveryPayload): Buffer {
  const payload = ownedArtifact(supplied, "discovery_invalid", 502);
  if (!payloadValid(payload)) fail("discovery_invalid", 502);
  return Buffer.from(`${DACS_SELLER_HTTP_DOMAINS.discovery}${canonicalize(payload)}`, "utf8");
}

/**
 * Seller side: the exact bytes to serve. Signed only under a current TP-1
 * binding. The payload is copied once: the checks, the signed bytes and the
 * served document all come from that copy. For each advertised range pin,
 * the seller reads the retained signed Listing, even after expiry or
 * revocation, so committed purchases can still obtain discovery.
 */
export async function signDiscoveryDocument(supplied: DiscoveryPayload, signer: WireSigner, binding: Tp1Binding, local: unknown, readListingEligibility?: ListingEligibilityReader): Promise<Uint8Array> {
  const payload = ownedArtifact(supplied, "discovery_invalid", 500) as DiscoveryPayload;
  await assertTp1Binding(binding, local);
  await assertPeerProfile((payload as unknown as JsonRecord | null)?.profile, binding, 500);
  const pricing = advertisedPricing(payload.capabilities, 500);
  if (signer.claim !== payload.seller) fail("discovery_signer_wrong", 500);
  // A document this signer built is its own fault (500); a received one is the seller's (502).
  if (!payloadValid(payload)) fail("discovery_invalid", 500);
  if (phaseOneWire && (pricing === "negotiable" || readListingEligibility !== undefined)) {
    for (const listingPin of payload.listings) {
      const listing = { seller: payload.seller, publicEndpoint: payload.publicEndpoint, listingPin };
      const decision = await readListingDecision(readListingEligibility, listing, payload.issuedAt, pricing);
      if (decision.pricingKind !== pricing) unsupportedCapabilities(500);
      if (pricing === "fixed") assertListingWindow(decision, payload.issuedAt);
    }
  }
  const signingBytes = discoverySigningBytes(payload);
  // Defence in depth: the field bounds keep the largest valid document under 16 KiB (test/wire/admission.test.ts),
  // so this refuses only if those bounds are widened without the buyer's limit.
  if (Buffer.byteLength(canonicalize({ payload, signature: PLACEHOLDER_SIGNATURE_VALUE })) > DACS_SELLER_HTTP_LIMITS.maxDiscoveryBytes) fail("discovery_too_large", 500);
  await assertTp1Authority(binding, local, [payload.seller], DACS_SELLER_DISCOVERY_FORMAT);
  const signature = envelopeSignatureBytes(await signer.sign(signingBytes), "discovery_signature_invalid").toString("base64url");
  await assertTp1Authority(binding, local, [payload.seller], DACS_SELLER_DISCOVERY_FORMAT);
  return Buffer.from(canonicalize({ payload, signature }), "utf8");
}

/** What the buyer read from the verified Listing's own chain bytes. */
export interface VerifiedListingEndpoint {
  seller: string;
  publicEndpoint: string;
  listingPin: ListingPin;
}

export interface EndpointProof {
  readonly payload: DiscoveryPayload;
  readonly ready: boolean;
}

/**
 * An authenticated local reader's selection for one exact Listing content hash.
 * The reader must derive this from the verified full Listing and locally
 * configured service, including pipeline/accepted-rail resolution. Never
 * populate it from discovery or other unverified seller assertions. Return
 * it only for a TP-1 Listing with fixed or negotiable DEM pricing, one `pay-dem` phase,
 * and exactly one `deliver-storage-program` phase with a `storage-program`
 * `offering.deliverable` (DACS-4 §9.6.1 step 1). A continuation checks the
 * same from the Listing's own bytes (commitment.ts), so no payment follows a
 * purchase whose Listing is not one.
 */
export type VerifiedListingEligibility = VerifiedListingEndpoint & ListingPair & {
  /**
   * The commit phase kind of the Listing's pipeline. It selects the Agreement
   * type a continuation must carry (DACS-3 §8.5.2 check 9, CA-7); TP-1
   * commits only `commit-payee-bound-agreement` (a PayeeBoundAgreementDocument).
   */
  commitPhase: typeof TP1_COMMIT_PHASE;
  rail: "pay-dem";
  delivery: typeof TP1_CAPABILITIES.delivery;
  service: { kind: "fixed-text" } | {
    kind: "pure-synchronous-text-module"; configured: true; pure: true; deterministic: true; synchronous: true;
  };
  output: typeof TP1_CAPABILITIES.output;
  buyerRequestInput: false;
  notBefore: number;
  expiresAt: number;
};

/**
 * Trusted local integration, not a peer-supplied callback. Authenticate the
 * Listing and its content hash before returning its selected terms. The wire
 * awaits the decision and preserves reader errors. For range discovery the
 * seller reads the retained signed Listing for each pin.
 *
 * For new purchases the buyer must refuse missing, revoked or unavailable
 * Listings and return the actual window for the wire to check at proof
 * creation and reuse. A verified continuation uses its pinned signed Listing
 * instead. Later revocation cannot cancel fulfillment.
 */
export type ListingEligibilityReader = (scope: Readonly<VerifiedListingEndpoint & { now: number }>) => unknown;

type KeptProof = { binding: Tp1Binding; listing: VerifiedListingEndpoint; readListingEligibility: ListingEligibilityReader; readCommitmentReceipt: unknown };
const proofs = new WeakMap<object, KeptProof>();
const proofGet = uncurry(WeakMap.prototype.get) as (map: typeof proofs, key: object) => KeptProof | undefined;
const proofSet = uncurry(WeakMap.prototype.set) as (map: typeof proofs, key: object, value: KeptProof) => unknown;

/** The signed request a continuation is checked against. `bodyHash` is the one a continuation capability names. */
interface ContinuedRequest { path: string; jobId: string; agreementHash: string; buyer: string; bodyHash?: string }

/**
 * Effect routes that continue a committed purchase: its payment and delivery.
 * With the read routes (its readback), the only ones a commitment continues;
 * a proposal, commitment or context request never does. The seller's checks
 * (checkWireRequest) classify routes by this same list: each of these needs
 * the job's finalized commitment there too.
 */
export const CONTINUING_PATHS: readonly string[] = Object.freeze([DACS_SELLER_HTTP_PATHS.payments, DACS_SELLER_HTTP_PATHS.bundleRequest, DACS_SELLER_HTTP_PATHS.bundleCountersignature]);
const listHas = uncurry(Array.prototype.includes) as (list: readonly string[], value: string) => boolean;
export const isContinuingRoute = (path: string): boolean => listHas(CONTINUING_PATHS, path);

/** Every route that needs the job's full commitment evidence: the continuing effect routes, and the buyer's copy of the bundle (a read of the committed result). */
export const isCommittedRoute = (path: string): boolean => isContinuingRoute(path) || path === DACS_SELLER_HTTP_PATHS.bundleBuyerCopy;

/** The effect routes that start or commit a purchase: later stages of one the seller retains, which it still admits while it drains. */
const STAGE_PATHS: readonly string[] = Object.freeze([DACS_SELLER_HTTP_PATHS.proposals, DACS_SELLER_HTTP_PATHS.commitments, DACS_SELLER_HTTP_PATHS.commitmentSignature]);
export const isStageRoute = (path: string): boolean => listHas(STAGE_PATHS, path);

/** Only a delegated session can continue a challenge for a purchase it already began. */
const CONTINUATION_PATHS: readonly string[] = Object.freeze([DACS_SELLER_HTTP_PATHS.contextChallenge, DACS_SELLER_HTTP_PATHS.context, ...STAGE_PATHS]);
const CONTINUATION_SCOPE = ["seller", "publicEndpoint", "listingPin", "buyer", "jobId", "path", "bodyHash", "kind"];
const CHALLENGE_SCOPE = [...CONTINUATION_SCOPE, "sessionClaim"];

/** The exact request a continuation capability lets the buyer sign: `bodyHash` is SHA-256 of its body bytes; `kind`, work already dispatched or the next stage. */
export interface RetainedPurchaseScope {
  seller: string; publicEndpoint: string; listingPin: ListingPin; buyer: string; jobId: string; path: string; bodyHash: string; kind: "retry" | "next-stage";
  /** Required only for a context challenge. Must match the live delegation verified before signing. */
  sessionClaim?: string;
}

/** A capability retainedPurchaseContinuation registered; a copy, a clone or a literal is not one. */
export interface RetainedPurchaseContinuation { readonly kind: RetainedPurchaseScope["kind"] }

type KeptContinuation = { binding: Tp1Binding; scope: RetainedPurchaseScope };
// The capabilities made, with the binding and scope each was made for; membership is the only proof (see profile.ts).
const continuations = new WeakMap<object, KeptContinuation>();
const continuationGet = uncurry(WeakMap.prototype.get) as (map: typeof continuations, key: object) => KeptContinuation | undefined;
const continuationSet = uncurry(WeakMap.prototype.set) as (map: typeof continuations, key: object, value: KeptContinuation) => unknown;

/**
 * Buyer side: the capability to sign one retained purchase request under a `ready: false` proof. The scope must be exactly a RetainedPurchaseScope, on
 * the delegated challenge, context or a stage (`wire_input_invalid`, 500, otherwise). It lifts the readiness refusal only: proof expiry, the Listing window and
 * current authority still apply.
 */
export function retainedPurchaseContinuation(binding: Tp1Binding, suppliedScope: RetainedPurchaseScope): RetainedPurchaseContinuation {
  const scope = ownedConfig(suppliedScope, "wire_input_invalid") as RetainedPurchaseScope;
  const challenge = scope?.path === DACS_SELLER_HTTP_PATHS.contextChallenge;
  if (typeof binding !== "object" || binding === null || !hasKeys(scope, challenge ? CHALLENGE_SCOPE : CONTINUATION_SCOPE) ||
      (challenge && !isClaim(scope.sessionClaim)) || !isClaim(scope.seller) || !isClaim(scope.buyer) ||
      !isPublicEndpoint(scope.publicEndpoint) || !isListingPin(scope.listingPin) || !isCanonicalJobId(scope.jobId) || !isHash(scope.bodyHash) ||
      !listHas(CONTINUATION_PATHS, scope.path) || (scope.kind !== "retry" && scope.kind !== "next-stage")) fail("wire_input_invalid", 500);
  const capability = deepFreeze({ kind: scope.kind });
  continuationSet(continuations, capability, { binding, scope: deepFreeze(scope) });
  return capability;
}

/** A supplied capability must be registered for this binding and exactly this request, at any readiness; anything else is the buyer's own fault. */
interface ProofScope extends VerifiedListingEndpoint {
  binding: Tp1Binding;
  now: number;
  request: ContinuedRequest;
  delegation?: SellerSessionDelegationPayload | null;
  commitment?: unknown;
  agreement?: unknown;
  signedListing?: unknown;
  continuation?: unknown;
}

function assertContinuation(continuation: unknown, scope: ProofScope): void {
  const kept = typeof continuation === "object" && continuation !== null ? continuationGet(continuations, continuation) : undefined;
  const { request } = scope, held = kept?.scope;
  if (kept === undefined || held === undefined || kept.binding !== scope.binding || !listHas(CONTINUATION_PATHS, request.path) || held.seller !== scope.seller ||
      held.publicEndpoint !== scope.publicEndpoint || !sameCanonical(held.listingPin, scope.listingPin) || held.buyer !== request.buyer || held.jobId !== request.jobId ||
      held.path !== request.path || held.bodyHash !== request.bodyHash) fail("continuation_capability_invalid", 500);
  if (held.path === DACS_SELLER_HTTP_PATHS.contextChallenge && (scope.delegation == null || scope.delegation.expiresAt <= scope.now ||
      held.sessionClaim !== `did:demos:agent:${scope.delegation.sessionPublicKey}`)) fail("continuation_capability_invalid", 500);
}

/**
 * The time that continues a committed purchase: the receipt time of the job's
 * finalized commitment (`committedAt`, DACS-3 §8.6 CA-8), never a time the
 * caller states. `commitment` is the job's finality commitment as received
 * bytes or a value the wire admitted (the gate's result, the seller's copy,
 * or one read again after a restart). Under the commit phase of `signedListing`
 * (the Listing the purchase pins, never the reader's statement of it, and
 * TP-1's shape), the wire checks its record, the seller's signature, the
 * signed Agreement it commits (`agreement`: both parties' signatures, CA-7),
 * the finalized receipt, the Listing's window and deadline at its receipt
 * time (DACS-3 §8.5.2 checks 5 and 6) and the Agreement's terms against the
 * Listing (checks 1-4), and asks the buyer's receipt reader to authenticate
 * it, every time (commitment.ts). At signing it must name the request's job,
 * Agreement hash and buyer. A payment or delivery request without a
 * commitment is refused. At signing, a request on any other route is a new
 * purchase: undefined.
 */
async function commitmentTime(commitment: unknown, agreement: unknown, listing: unknown, reader: unknown, scope: { seller: string; listingPin: ListingPin; publicEndpoint: string; now: number; binding: Tp1Binding; request?: ContinuedRequest }): Promise<({ committedAt: number } & ListingPair) | undefined> {
  const { request } = scope;
  if (commitment === undefined && request && isCommittedRoute(request.path)) fail("continuation_commitment_invalid", 500, "CONTINUATION-EVIDENCE-REQUIRED");
  if (commitment === undefined || (request && !isContinuingRoute(request.path) && !isReadRoute(request.path))) return undefined;
  if (!request) fail("continuation_commitment_invalid", 500, "CONTINUATION-REQUEST-REQUIRED");
  // Verify and compare the endpoint from the same admitted, frozen Listing.
  const signedListing = types.isUint8Array(listing) ? readOrderJson(ownedBytes(listing, "continuation_listing_invalid", 500,
    { maxBytes: MAX_WIRE_ARTIFACT_BYTES, code: "continuation_listing_invalid", status: 500 }), MAX_WIRE_ARTIFACT_BYTES, "continuation_listing_invalid", 500, "artifact") : listing;
  const committedAt = await commitmentReceiptTime(commitment, agreement, signedListing, reader, { binding: scope.binding, seller: scope.seller, listingPin: scope.listingPin,
    request: { jobId: request.jobId, agreementHash: request.agreementHash, buyer: request.buyer } });
  if (!isRecord(signedListing) || !isRecord(signedListing.seller) || signedListing.seller.publicEndpoint !== scope.publicEndpoint) {
    fail("continuation_listing_invalid", 500, "ENDPOINT");
  }
  // The commitment check above already held a TP-1 Listing to its fixed-price phases.
  if (!phaseOneWire) return { committedAt, pricingKind: "fixed", negotiation: "negotiate-fixed-price" };
  const { pricing, pipeline } = signedListing;
  if (!isRecord(pricing) || !Array.isArray(pipeline) || !isRecord(pipeline[0])) unsupportedListing();
  return { committedAt, ...listingPair(pricing.kind, pipeline[0].kind) };
}

/**
 * Check the authenticated reader's terms for discovery or a new purchase.
 * Callers check the window when a current Listing is required.
 */
async function readListingDecision(reader: unknown, listing: VerifiedListingEndpoint, now: number, pricing: ListingPair["pricingKind"]): Promise<VerifiedListingEligibility> {
  if (typeof reader !== "function") fail("listing_eligibility_required", 500);
  const scope = deepFreeze({ ...cloneJson(listing), now });
  // Reader failures retain their cause (for example timeout, not-found or
  // revocation). Only malformed or unsupported decisions get a wire error.
  const value = await (reader as ListingEligibilityReader)(scope);
  let decision: VerifiedListingEligibility;
  try { decision = ownedArtifact(value, "listing_unsupported", 500) as VerifiedListingEligibility; }
  catch (error) {
    if (pricing === "negotiable" && error instanceof WireError) unsupportedListing(error);
    throw error;
  }
  if (!hasKeys(decision, ["seller", "publicEndpoint", "listingPin", "pricingKind", "negotiation", "commitPhase", "rail", "delivery", "service", "output", "buyerRequestInput", "notBefore", "expiresAt"])) unsupportedListing();
  if (decision.seller !== listing.seller || decision.publicEndpoint !== listing.publicEndpoint ||
      !sameCanonical(decision.listingPin, listing.listingPin)) fail("listing_eligibility_mismatch", 500);
  const service = decision.service;
  const fixedText = hasKeys(service, ["kind"]) && service.kind === "fixed-text";
  const module = hasKeys(service, ["kind", "configured", "pure", "deterministic", "synchronous"]) &&
    service.kind === "pure-synchronous-text-module" && service.configured === true && service.pure === true &&
    service.deterministic === true && service.synchronous === true;
  listingPair(decision.pricingKind, decision.negotiation);
  if (decision.commitPhase !== TP1_COMMIT_PHASE ||
      decision.rail !== "pay-dem" || !sameCanonical(decision.delivery, TP1_CAPABILITIES.delivery) || (!fixedText && !module) ||
      !sameCanonical(decision.output, TP1_CAPABILITIES.output) || decision.buyerRequestInput !== false) unsupportedListing();
  return decision;
}

function hasListingWindow(decision: VerifiedListingEligibility | (ListingPair & { committedAt: number })): decision is VerifiedListingEligibility {
  return Object.hasOwn(decision, "notBefore");
}

/**
 * A new purchase requires a current Listing window. A continuation checks
 * the signed Listing's window at commitment time in commitment.ts instead.
 */
function assertListingWindow(decision: VerifiedListingEligibility, now: number): void {
  if (!isUint(decision.notBefore) || !isUint(decision.expiresAt) || !isUint(now) ||
      decision.notBefore > now || decision.expiresAt < now) {
    if (decision.pricingKind === "negotiable") unsupportedListing();
    fail("listing_unsupported", 500);
  }
}

/**
 * Purchase signing accepts only a proof this module verified for the buyer's
 * binding. `ready: false` and the Listing's window ending stop new purchases
 * only: neither refuses a continuing request given the job's finalized
 * commitment (commitmentTime). A `ready: false` proof also signs a stage of
 * retained purchase work given its `continuation` capability, and reads
 * `agreements/state` with none. A supplied capability is always checked.
 */
export async function assertEndpointProof(proof: unknown, scope: ProofScope): Promise<void> {
  const kept = typeof proof === "object" && proof !== null ? proofGet(proofs, proof) : undefined;
  if (!kept || kept.binding !== scope.binding) fail("endpoint_proof_required", 500);
  const p = proof as EndpointProof;
  if (kept.listing.seller !== scope.seller || kept.listing.publicEndpoint !== scope.publicEndpoint ||
      !sameCanonical(kept.listing.listingPin, scope.listingPin)) fail("endpoint_proof_mismatch", 500);
  // The buyer's own kept proof has lapsed: fetching discovery again clears it (transient), not the seller's fault.
  if (!isUint(scope.now) || p.payload.issuedAt > scope.now + ISSUED_SKEW_MS || p.payload.expiresAt <= scope.now) fail("discovery_expired", 503);
  if (scope.continuation !== undefined) assertContinuation(scope.continuation, scope);
  const pricing = advertisedPricing(p.payload.capabilities, 502);
  const decision = await commitmentTime(scope.commitment, scope.agreement, scope.signedListing, kept.readCommitmentReceipt, scope)
    ?? await readListingDecision(kept.readListingEligibility, kept.listing, scope.now, pricing);
  if (decision.pricingKind !== pricing) unsupportedCapabilities(502);
  if (hasListingWindow(decision)) {
    if (!p.ready && scope.continuation === undefined && !isReadRoute(scope.request.path)) fail("seller_not_ready", 503);
    assertListingWindow(decision, scope.now);
  }
  await assertTp1Authority(scope.binding, scope.binding.local, [p.payload.seller], DACS_SELLER_DISCOVERY_FORMAT);
}

/**
 * Buyer side. `bytes` are the exact received document bytes. Refuses before
 * any request is prepared or signed: a wrong profile, signer, signature,
 * endpoint, Listing, capability set, authenticated eligibility or validity
 * window. On receipt and reuse the advertised capabilities must match the
 * pricing and negotiation pair from the fresh reader for a new purchase or
 * the pinned signed Listing for a committed purchase. First the wire checks
 * the buyer's own binding from bindTp1Profile and its current connection
 * (`local`). The options are read once (ownedFields) and the Listing copied.
 * `commitment` (a job's finalized commitment, as signing for that job takes
 * it, with `agreement`, the signed Agreement it commits, and `signedListing`,
 * the signed Listing it pins) compares the Listing's window at its receipt time. `readCommitmentReceipt`,
 * the buyer's own SR-2 receipt reader (commitment.ts), authenticates that
 * commitment here and is kept with the proof: purchase signing asks it again
 * for every continuing request. Without it no request continues a purchase.
 */
export async function verifyEndpointProof(bytes: Uint8Array, options: {
  listing: VerifiedListingEndpoint; binding: Tp1Binding; local: unknown; now: number; readListingEligibility: ListingEligibilityReader;
  request?: ContinuedRequest; commitment?: unknown; agreement?: unknown; signedListing?: unknown; readCommitmentReceipt?: CommitmentReceiptReader;
}): Promise<EndpointProof> {
  const { listing: suppliedListing, binding, local, now, readListingEligibility, commitment, agreement, signedListing, readCommitmentReceipt, request: suppliedRequest } =
    ownedFields(options, ["listing", "binding", "local", "now", "readListingEligibility", "commitment", "agreement", "signedListing", "readCommitmentReceipt", "request"]);
  const received = ownedBytes(bytes, "wire_input_invalid", 500, { maxBytes: DACS_SELLER_HTTP_LIMITS.maxDiscoveryBytes, code: "discovery_json_rejected", status: 502 });
  const request = suppliedRequest === undefined ? undefined : ownedArtifact(suppliedRequest, "wire_input_invalid", 500) as ContinuedRequest;
  let listing: VerifiedListingEndpoint;
  try { listing = snapshotWireJsonRead(suppliedListing, "verified Listing") as VerifiedListingEndpoint; }
  catch { return fail("wire_input_invalid", 500); }
  await assertTp1Binding(binding, local);
  const document = admitWireJson(received, DACS_SELLER_HTTP_LIMITS.maxDiscoveryBytes, "discovery_json_rejected", 502) as JsonRecord;
  if (!hasKeys(document, ["payload", "signature"])) fail("discovery_invalid", 502);
  const asReceived = document.payload as JsonRecord;
  if (lacksProfile(asReceived, FIELDS)) fail("tp1_profile_missing", 502);
  // With exactly the wire's members, the profile gate comes before every other payload check, so a revision fault is named as one.
  if (hasKeys(asReceived, FIELDS)) await assertPeerProfile(asReceived.profile, binding as Tp1Binding, 502);
  // DACS-1 reader rule: a `DID:` scheme resolves as `did:` and is canonicalised before hashing, signing or comparison (CF-2), so the signature is verified over the canonical copy.
  const p = withCanonicalClaims(asReceived, ["seller"]);
  if (!payloadValid(p)) fail("discovery_invalid", 502);
  if (!hasKeys(listing, ["seller", "publicEndpoint", "listingPin"]) || !isClaim(listing.seller) ||
      !isPublicEndpoint(listing.publicEndpoint) || !isListingPin(listing.listingPin)) fail("wire_input_invalid", 500);
  if (p.seller !== listing.seller) fail("discovery_signer_wrong", 502);
  if (!verifyEd25519(discoverySigningBytes(p as unknown as DiscoveryPayload), envelopeSignatureBytes(document.signature, "discovery_signature_invalid"), claimKey(p.seller))) {
    fail("discovery_signature_invalid", 502);
  }
  // The trusted reader is asked only about the verified Listing's seller, once its signature verified.
  await assertTp1Authority(binding as Tp1Binding, local, [p.seller], DACS_SELLER_DISCOVERY_FORMAT);
  if (p.publicEndpoint !== listing.publicEndpoint) fail("discovery_endpoint_mismatch", 502);
  if (!p.listings.some((pin) => sameCanonical(pin, listing.listingPin))) fail("discovery_listing_missing", 502);
  const pricing = advertisedPricing(p.capabilities, 502);
  if (!isUint(now) || p.issuedAt > now + ISSUED_SKEW_MS || p.expiresAt <= now) fail("discovery_expired", 502);
  const decision = await commitmentTime(commitment, agreement, signedListing, readCommitmentReceipt,
    { binding: binding as Tp1Binding, request, ...listing, now: now as number })
    ?? await readListingDecision(readListingEligibility, listing, now as number, pricing);
  if (decision.pricingKind !== pricing) unsupportedCapabilities(502);
  if (hasListingWindow(decision)) assertListingWindow(decision, now as number);
  await assertTp1Authority(binding as Tp1Binding, local, [p.seller], DACS_SELLER_DISCOVERY_FORMAT);
  const proof = deepFreeze({ payload: cloneJson(p), ready: p.ready });
  proofSet(proofs, proof, { binding: binding as Tp1Binding, listing: deepFreeze(listing), readListingEligibility: readListingEligibility as ListingEligibilityReader, readCommitmentReceipt });
  return proof;
}
