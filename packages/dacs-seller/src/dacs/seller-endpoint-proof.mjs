// The seller's own endpoint proof on a delegated host's command path. `signWireEnvelope` checks an endpoint proof before it calls
// the signer, so a delegated internal request is signed only after the seller has verified, with the wire's own verifier, the
// discovery document it serves against its admitted Listing. Inside the Listing window one verified proof is kept in memory and
// shared; past the window each call reads and verifies afresh with its own retained commitment evidence, so a paid purchase
// continues and a new order gets the wire's window refusal. Nothing is persisted: a restart starts with no proof.
import { canonicalize } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, TP1_CAPABILITIES, TP1_COMMIT_PHASE, retainedPurchaseContinuation, signWireEnvelope, verifyEndpointProof, wireEnvelopeSigningBytes } from '@kynesyslabs/dacs/wire';
import { boundedCall } from './bounded-call.mjs';
import { purchaseSupport } from './listing.mjs';
import { listingPin } from './purchase-protocol.mjs';
import { SellerTransportError } from './seller-transport-auth.mjs';

// A kept proof is reused only while it has at least this long left: the wire's clock skew allowance.
const PROOF_MIN_REMAINING_MS = 30_000;
// One read and verification of the discovery document settles within this deadline. The read takes no signal, so a timed-out
// read may still finish through the read-only discovery role; its result answers nothing for the command that timed out.
const PROOF_READ_TIMEOUT_MS = 10_000;
const { state, context, contextChallenge, entry, proposals, commitments, commitmentSignature } = DACS_SELLER_HTTP_PATHS;
// The routes signed with no retained commitment evidence, as a direct buyer signs them.
const WITHOUT_EVIDENCE = new Set([state, context, contextChallenge, entry]);
// The routes whose retained work may continue under a not-ready proof, given a continuation capability.
const CONTINUATION_ROUTES = new Set([contextChallenge, context, entry, proposals, commitments, commitmentSignature]);

// A challenge always needs the live session's frozen begin. It also covers context until the purchase tuple exists.
function hasRetainedWork(wire, heldSessions, lease, { path, seller, jobId }, claim) {
  if (path !== contextChallenge && wire.tuple(jobId) != null) return true;
  return (path === contextChallenge || path === context) && heldSessions != null && wire.ready()
    && heldSessions.readFrozenBegin({ seller, jobId, claim, lease }) != null;
}

const UNAVAILABLE_MESSAGE = 'The seller\'s endpoint proof is not available.';
const unavailable = (cause) => Object.assign(new SellerTransportError('seller_endpoint_proof_unavailable', 503, { cause }), { message: UNAVAILABLE_MESSAGE });

/** The seller's own admitted Listing as the wire's eligibility decision. Throws TypeError for a Listing the seller cannot sell. */
export function ownListingDecision({ wire, listing, publicEndpoint }) {
  if (!purchaseSupport(listing, wire.range ? 'rfq' : undefined).supported) throw new TypeError('the endpoint proof needs a Listing the seller can sell');
  const pricing = wire.range ? { pricingKind: 'negotiable', negotiation: 'negotiate-rfq' }
    : { pricingKind: 'fixed', negotiation: 'negotiate-fixed-price' };
  return Object.freeze({ seller: wire.signer.claim, publicEndpoint, listingPin: listingPin(listing), ...pricing, commitPhase: TP1_COMMIT_PHASE, rail: 'pay-dem',
    delivery: TP1_CAPABILITIES.delivery, service: { kind: 'fixed-text' }, output: TP1_CAPABILITIES.output, buyerRequestInput: false,
    notBefore: listing.validity.notBefore, expiresAt: listing.validity.notAfter ?? Number.MAX_SAFE_INTEGER });
}

/**
 * The endpoint proof of a delegated host. `wire` is the host's wire context, `listing` its admitted Listing, `publicEndpoint` that
 * Listing's `seller.publicEndpoint`, `readDiscovery()` the host's own discovery source (the bytes it serves), and `handle` and
 * `hostLease` the delegated custody's handle and the lease it was built with. Returns a frozen `{ current, signEnvelope }`:
 * - `current({ path, jobId, agreementHash, buyer })` resolves with a verified EndpointProof for that call. Inside the Listing
 *   window it is the kept proof while it has 30 seconds left and the wire's readiness is unchanged, else one shared refresh.
 *   Past the window nothing is kept or shared: the call's own read is verified with its retained commitment evidence.
 * - `signEnvelope({ request, delegation, session, retry })` signs `request` through `signWireEnvelope` under the proof
 *   `current` gives for it, with the job's session key (`handle.signDelegatedRequest` under `hostLease`, called only for the
 *   request's own signing bytes; any other bytes throw TypeError before the handle is reached), and resolves with
 *   `{ header, envelope }`, `envelope` being the decoded `{ payload, signature, delegation }`. `retry` names a request whose
 *   command row was already prepared. The host's authority reader names the job's buyer only inside a bootstrap scope, so the
 *   signature runs inside the one `delegation` opens: it opens only when the buyer's wallet signed `delegation` for this seller
 *   and Listing and the job is not revoked, it grants no authority beyond reading the job's parties, and it ends with the signature.
 * Both reject with SellerTransportError `seller_endpoint_proof_unavailable` (503, message "The seller's endpoint proof is not
 * available.") when the document cannot be read within 10 seconds or the wire refuses it (the cause is the timeout or the wire's
 * error); `signEnvelope` also rejects with the wire's own refusal of the request and the handle's own refusal (`seller_stopped`,
 * `seller_session_stale` and others). Construction throws TypeError for a missing input, a handle without `signDelegatedRequest`,
 * a lease that is not an object, or a Listing the seller cannot sell.
 */
export function createSellerEndpointProof({ wire, listing, publicEndpoint, readDiscovery, handle, hostLease, heldSessions } = {}) {
  if (wire == null || listing == null || typeof publicEndpoint !== 'string' || typeof readDiscovery !== 'function') throw new TypeError('the endpoint proof needs the wire, the Listing, its public endpoint and a discovery source');
  if (typeof handle?.signDelegatedRequest !== 'function') throw new TypeError('the endpoint proof needs the delegated custody handle');
  if (hostLease === null || typeof hostLease !== 'object') throw new TypeError('the endpoint proof needs the host lease');
  const own = Object.freeze({ seller: wire.signer.claim, publicEndpoint, listingPin: listingPin(listing) });
  const decision = ownListingDecision({ wire, listing, publicEndpoint }), { notBefore, expiresAt: notAfter } = decision;
  let kept = null, refreshing = null, attempts = 0;

  const inWindow = (at) => notBefore <= at && at <= notAfter;
  const evidenceFor = (call) => (WITHOUT_EVIDENCE.has(call.path) ? {} : wire.continuationFor({ request: call }));
  // One bounded read of the served bytes, verified by the wire. `onVerified` runs when verification finishes, also after the
  // caller stopped waiting at the deadline.
  const readProof = (options, onVerified = () => {}) => boundedCall(async () => {
    const proof = await verifyEndpointProof(await readDiscovery(), { listing: own, binding: wire.binding, local: wire.local(), now: wire.now(),
      readListingEligibility: () => decision, readCommitmentReceipt: wire.readCommitmentReceipt, ...options });
    onVerified(proof);
    return proof;
  }, { timeoutMs: PROOF_READ_TIMEOUT_MS }).catch((cause) => { throw unavailable(cause); });
  // The one refresh in flight, shared; its proof is kept only while its attempt is the latest.
  const refresh = () => {
    if (refreshing !== null) return refreshing;
    const attempt = ++attempts;
    const read = readProof({}, (proof) => { if (attempt === attempts) kept = proof; });
    const clear = () => { if (refreshing === read) refreshing = null; };
    refreshing = read;
    read.then(clear, clear);
    return read;
  };
  const reusable = (at) => kept !== null && kept.payload.expiresAt - at >= PROOF_MIN_REMAINING_MS && kept.ready === wire.ready();
  const current = async (call) => {
    const at = wire.now();
    if (!inWindow(at)) return readProof({ request: call, ...evidenceFor(call) });
    return reusable(at) ? kept : refresh();
  };
  const continuationOf = (proof, request, retry, session) => (proof.ready || !CONTINUATION_ROUTES.has(request.path)
    || !hasRetainedWork(wire, heldSessions, hostLease, request, session.claim) ? {} : {
    continuation: retainedPurchaseContinuation(wire.binding, { seller: request.seller, publicEndpoint, listingPin: request.listingPin, buyer: request.buyer,
      jobId: request.jobId, path: request.path, bodyHash: request.bodyHash, kind: retry ? 'retry' : 'next-stage',
      ...(request.path === contextChallenge ? { sessionClaim: session.claim } : {}) }) });

  const signEnvelope = async ({ request, delegation, session, retry }) => {
    const call = { path: request.path, jobId: request.jobId, agreementHash: request.agreementHash, buyer: request.buyer };
    // The discovery read needs no authority for the job, so it runs outside any scope.
    const endpointProof = await current(call);
    // The host's authority reader answers the job's buyer only inside a bootstrap scope: the buyer's own signed delegation opens
    // one for this signature alone, as it does for the dispatch.
    const scope = wire.bootstrap?.enter(Buffer.from(canonicalize({ delegation }), 'utf8').toString('base64url'), request.path);
    try {
      // The handle signs the request's own signing bytes, so it is called only for the bytes the wire checked; the wire then
      // verifies the signature over those bytes.
      const signer = { claim: session.claim, sign: (bytes) => {
        if (!(bytes instanceof Uint8Array) || Buffer.compare(bytes, wireEnvelopeSigningBytes(request)) !== 0) throw new TypeError('the session key signs only the request\'s own signing bytes');
        return handle.signDelegatedRequest({ jobId: session.scope.jobId, request, generation: session.generation, lease: hostLease }).signature;
      } };
      const header = await signWireEnvelope(request, { signer, binding: wire.binding, local: wire.local(), purchaseProfile: request.profile, endpointProof,
        publicEndpoint, now: wire.now(), ...evidenceFor(call), ...continuationOf(endpointProof, request, retry, session) }, delegation);
      return { header, envelope: JSON.parse(Buffer.from(header, 'base64url').toString('utf8')) };
    } finally { scope?.end(); }
  };

  return Object.freeze({ current, signEnvelope });
}
