// Test-only signer and response verifier for the HTTPS client: the wire's own profile, proof and byte admission,
// driving one purchase's kept job and current admission. It is the normal test subset, not a product module.
import { randomBytes, randomUUID } from 'node:crypto';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { signWireRequest, signExplicitCreateResume, verifyWireResponse, wireRequestHash, WireError, isPublicEndpoint, isReadRoute,
  DACS_SELLER_HTTP_LIMITS, DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { assertPurchaseActionsAdmitted } from '../../src/dacs/action-admission.mjs';
import { OperationError } from '../../src/client-errors.mjs';
import { isRecord } from '../../src/dacs/chain.mjs';

const CLAIM = /^did:demos:agent:[0-9a-f]{64}$/;
const CONTINUING_PATHS = new Set([DACS_SELLER_HTTP_PATHS.payments, DACS_SELLER_HTTP_PATHS.bundleRequest, DACS_SELLER_HTTP_PATHS.bundleCountersignature]);
const BOOTSTRAP_PATHS = new Set([DACS_SELLER_HTTP_PATHS.contextChallenge, DACS_SELLER_HTTP_PATHS.context]);
const PROOF_NONCE_BYTES = 32;
const EVIDENCE_MEMBERS = ['commitment', 'agreement', 'signedListing'];
const evidenceMembers = (kept) => Object.fromEntries(EVIDENCE_MEMBERS.filter((member) => kept?.[member] !== undefined).map((member) => [member, kept[member]]));

// Each request is signed again with a fresh nonce, so it gets its own operation and lane.
const requestOperation = (binding) => {
  const operationId = `seller-request:${randomUUID()}`;
  return { operationId, lane: operationId, kind: 'wire', paidWrite: false, pinVersion: binding.profile.pinVersion };
};

/**
 * Returns the wire request signer and response verifier for one purchase over the current admission, for tests of
 * the HTTPS client, its response classes, its retries and the effect boundary. `effectBoundary` is where each
 * request signature is made and released (transient, with transmit guards), `evidence` optionally returns the
 * committed purchase's `{commitment, agreement, signedListing}` bytes for the continuing and read routes, and
 * `assertNotStopped(path)` runs the host stop check at request entry and before the session signature.
 * Malformed configuration throws TypeError; the wire's refusals propagate unchanged. No transport is invoked.
 * `request` takes `{signal, checkDeadline}` guards for one absolute deadline; `resumeProof` signs a one-use proof
 * for a request the client could resend; `verifyResponse` verifies the exact received bytes.
 */
export function signedPeerAuthentication(options = {}) {
  const allowed = ['admission', 'sessionSigner', 'delegation', 'seller', 'publicEndpoint', 'endpointProof', 'job', 'evidence', 'effectBoundary', 'assertNotStopped', 'now'];
  if (!isRecord(options) || ![Object.prototype, null].includes(Object.getPrototypeOf(options))
    || Reflect.ownKeys(options).some((key) => !allowed.includes(key))) throw new TypeError('seller_wire_configuration_invalid');
  const { admission, sessionSigner, delegation, seller, publicEndpoint, endpointProof, job, evidence,
    effectBoundary, assertNotStopped = () => {}, now = () => Date.now() } = options;
  if ((evidence !== undefined && typeof evidence !== 'function') || typeof assertNotStopped !== 'function') throw new TypeError('seller_wire_configuration_invalid');
  if (typeof effectBoundary?.signerFor !== 'function') throw new TypeError('effect_boundary_required');
  if (!admission?.binding || typeof admission.currentLocal !== 'function') throw new TypeError('admission_required');
  if (!CLAIM.test(sessionSigner?.claim) || typeof sessionSigner?.sign !== 'function' || !CLAIM.test(seller)
    || !isPublicEndpoint(publicEndpoint) || !job?.jobId || !job.listingPin || !job.profile || typeof now !== 'function') throw new TypeError('seller_wire_configuration_invalid');
  if (!delegation?.payload || typeof delegation.signature !== 'string') throw new TypeError('seller_wire_configuration_invalid');
  const { binding, currentLocal } = admission;
  // The session signer for one route. The wire awaits its binding and proof checks before it calls sign, so admission, the
  // connection and the delegation's expiry are read again in the same step as the signature. A caller's deadline stops the
  // signer from being called, and a signature that arrives after it is dropped.
  const signerFor = (path, localDigest, retainedDelegation, { signal, checkDeadline }) => ({ claim: sessionSigner.claim, async sign(bytes) {
    signal?.throwIfAborted(); checkDeadline();
    assertPurchaseActionsAdmitted();
    assertNotStopped(path);
    if (canonicalize(currentLocal()) !== localDigest) throw new OperationError('tp1_local_binding_changed', 'the actor connection changed before signing');
    signal?.throwIfAborted(); checkDeadline();
    const signature = await sessionSigner.sign(bytes);
    signal?.throwIfAborted(); checkDeadline();
    return signature;
  } });
  return Object.freeze({
    async request(path, body, text, { signal, checkDeadline = () => {} } = {}) {
      signal?.throwIfAborted(); checkDeadline();
      assertPurchaseActionsAdmitted();
      assertNotStopped(path);
      const bootstrap = BOOTSTRAP_PATHS.has(path);
      const jobId = bootstrap ? body.scope?.jobId : body.transportIdentity?.jobId ?? body.jobId;
      const agreementHash = bootstrap ? sha256Hex(canonicalize(body.scope)) : job.agreementHash;
      const kept = CONTINUING_PATHS.has(path) || isReadRoute(path) ? await evidence?.() : undefined;
      signal?.throwIfAborted(); checkDeadline();
      const local = currentLocal(), retainedDelegation = JSON.parse(JSON.stringify(delegation));
      const signer = effectBoundary.signerFor(requestOperation(binding), signerFor(path, canonicalize(local), retainedDelegation, { signal, checkDeadline }), { transient: true });
      const signed = await signWireRequest({ binding, local, signer, delegation: retainedDelegation, endpointProof, publicEndpoint, path, jobId, text, seller, ...evidenceMembers(kept),
        job: { listingPin: job.listingPin, agreementHash, profile: job.profile, ...(bootstrap || job.deadline === undefined ? {} : { deadline: job.deadline }) }, now: now() });
      // The wire builds the expiry from the clock read above, before its awaited authority reads; a slow read can leave it expired.
      if (signed.payload.expiresAt <= now()) throw new WireError('peer_expired', 500);
      return { ...signed, transmitGuards: signer.guardTransmit() };
    },
    /** Signs the one-use explicit-resume proof of `signed` over the retained CREATE `{operationId, lane, hash}` scope and returns its header. */
    async resumeProof({ payload }, { scope, signal, checkDeadline = () => {} } = {}) {
      signal?.throwIfAborted(); checkDeadline();
      assertPurchaseActionsAdmitted();
      assertNotStopped(payload.path);
      const local = currentLocal(), time = now(), retainedDelegation = JSON.parse(JSON.stringify(delegation));
      return signExplicitCreateResume({ version: '1', kind: 'explicit-create-resume', buyer: payload.buyer, seller: payload.seller, listingPin: payload.listingPin,
        jobId: payload.jobId, path: payload.path, agreementHash: payload.agreementHash, requestHash: wireRequestHash(payload), nonce: randomBytes(PROOF_NONCE_BYTES).toString('base64url'),
        expiresAt: Math.min(payload.expiresAt, time + DACS_SELLER_HTTP_LIMITS.maxSignedLifetimeMs), profile: payload.profile,
        operationId: scope?.operationId, lane: scope?.lane, hash: scope?.hash },
      { signer: { ...signerFor(payload.path, canonicalize(local), retainedDelegation, { signal, checkDeadline }), claim: payload.buyer }, binding, local, now: time });
    },
    /** Verifies the seller's answer over the exact received bytes and returns its receipt. */
    async verifyResponse(payload, { header, status, body }) {
      return verifyWireResponse(payload, { binding, local: currentLocal(), header, status, body, now: now() });
    },
  });
}
