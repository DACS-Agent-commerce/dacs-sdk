// Buyer authentication uses the wire's profile, proof and byte admission.
import { randomBytes, randomUUID } from 'node:crypto';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { signWireRequest, signExplicitCreateResume, verifyWireResponse, wireRequestHash, WireError, isPublicEndpoint, isReadRoute, DACS_SELLER_HTTP_LIMITS, DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { assertPurchaseActionsAdmitted } from './action-admission.mjs';
import { brandWireWrapper, isBrandedBinding, isKeylessBoundary } from './keyless-brands.mjs';
import { OperationError } from '../client-errors.mjs';
const CLAIM = /^did:demos:agent:[0-9a-f]{64}$/;
// The wire's CONTINUING_PATHS (discovery.ts) is not a public export; the wire-continuation-evidence test compares this set with it.
const CONTINUING_PATHS = new Set([DACS_SELLER_HTTP_PATHS.payments, DACS_SELLER_HTTP_PATHS.bundleRequest, DACS_SELLER_HTTP_PATHS.bundleCountersignature]);
// The pre-Agreement routes: their body is `{scope, …}`, and they are signed for the scope's job under the scope's own hash.
const BOOTSTRAP_PATHS = new Set([DACS_SELLER_HTTP_PATHS.contextChallenge, DACS_SELLER_HTTP_PATHS.context]);
// 32 random bytes name one proof in the seller's one-use ledger.
const PROOF_NONCE_BYTES = 32;
const EVIDENCE_MEMBERS = ['commitment', 'agreement', 'signedListing'];
const evidenceMembers = (kept) => Object.fromEntries(EVIDENCE_MEMBERS.filter((member) => kept?.[member] !== undefined).map((member) => [member, kept[member]]));
// The routes a committed purchase signs with its commitment evidence: the continuing routes and the two read routes.
const carriesEvidence = (path) => CONTINUING_PATHS.has(path) || isReadRoute(path);
// The four request members a committed proof is verified for, which the signed payload must repeat.
const REQUEST_MEMBERS = ['path', 'jobId', 'agreementHash', 'buyer'];
const sameRequest = (payload, request) => REQUEST_MEMBERS.every((member) => payload[member] === request[member]);
// Each signature is an effect of its own: every request is signed again with a fresh nonce, so it gets its own operation and lane.
// `approval` holds a keyless request's approval reference and whether it carries payment evidence.
function requestOperation(binding, approval) {
  const operationId = `seller-request:${randomUUID()}`;
  return { operationId, lane: operationId, kind: 'wire', paidWrite: false, pinVersion: binding.profile.pinVersion, ...approval };
}
const resumeForbidden = () => new OperationError('keyless_explicit_resume_forbidden', 'a keyless seller transport signs no explicit resume; nothing was signed or sent');

/**
 * Returns a wire request signer and async response verifier using the kept job and current admission.
 * `effectBoundary` (required) is the client's effect boundary: every request signature is made and released through its `signerFor` (transient: a request that goes out leaves no record, and one a stop, re-hold or reconnect refuses after it was signed is kept unreleased), and the returned signed request carries `transmitGuards`, the boundary's last checks for the transport to run before the first byte.
 * `evidence` (optional) is an async function returning `{commitment, agreement, signedListing}` bytes for a committed purchase, or undefined before commitment.
 * It is asked only for the continuing routes and the two ordinary read routes; every other route is signed with none, and the wire refuses a continuing route without it.
 * Without `evidence` it signs only the routes up to the commitment (proposals, state, context, context challenge, commitments and commitment signature); the payment routes, the bundle routes and the buyer's bundle copy are refused with continuation_commitment_invalid before the signer is called, and a read of an already committed purchase is signed as a read of a new one.
 * The challenge and context routes are signed for `body.scope.jobId` with `agreementHash = sha256(JCS(body.scope))`; every other route needs `job.agreementHash`
 * (the retained plan's) and is refused with OperationError(seller_plan_required) without it.
 * `assertNotStopped(path)` (optional) is the host stop check: it runs after each hold check, at request entry and in the step that ends at the session signature, and throws to refuse.
 * Rejects with wire errors, profile_not_admitted or the host stop's refusal (writes_stopped, stop_check_failed, stop_check_invalid); malformed configuration throws TypeError, and a missing delegation throws OperationError(seller_delegation_unavailable). No transport is invoked.
 * `request` takes optional `{ signal, checkDeadline }` guards for one absolute deadline: once it aborts, the session signer is not called and a late signature is dropped.
 * On a keyless effect boundary (one from `createKeylessEffectBoundary`) the wire also needs `approvalRef` `{ purchaseId, rev }`, the retained signed delegation's
 * revision, and `admission.binding` must be a binding from a keyless factory: without them it throws OperationError(approval_missing) or
 * TypeError(admission_required). Construction checks only that the binding is keyless-branded; a keyless binding that does not match the boundary
 * builds the wire and is refused when a request is made, with tp1_binding_required, before anything is signed. Every request then carries `approvalRef` and `needsApproval` (true when it is signed with commitment evidence), `sessionSigner`
 * must come from the boundary's guarded registry, read routes are refused too once the delegation expired, and no explicit resume is signed
 * (`assertResumeAllowed` and `resumeProof` refuse with OperationError(keyless_explicit_resume_forbidden)).
 * `proofForRoute(path, {signal, expired, request})` (optional, the protocol service's own) selects each route's proof: it resolves
 * `{endpointProof, session}`, where `session` is a discovery proof session (endpoint-proof.mjs); given `expired`, it resolves a
 * refreshed session in its place. Only with it does the authentication have `prepareRoute(path, {signal, checkDeadline, request,
 * expired})`, which makes that selection under the hold, the host stop and the caller's deadline; the caller hands its result to
 * `request` as `route`. Without it every route is signed with `endpointProof`. A route with a session is signed in one `runSign`
 * pass through the session's guard, right before the key call; the guard refuses OperationError(tp1_local_binding_changed) when
 * the connection is no longer the one the pass read at its start. A `discovery_expired` refusal refreshes the session once and
 * signs one new pass, which reads the connection again; no other refusal does.
 * `committedRoute(path)` (optional, with `proofForRoute`) answers whether the purchase signs `path` as a committed request. Only with
 * both does the authentication have the committed request path: `committedRequest(path, text)` returns the `{path, jobId,
 * agreementHash, buyer}` the request's proof is verified for (it rejects `peer_job_mismatch` for another job), and
 * `withCommittedReadAuthorization(path, work)` makes the request's one effect operation, holds and releases its fence through
 * `effectBoundary.holdFence` and only then calls `work(operation)`; a refused hold or release rejects with nothing read or signed.
 * `request` given `committed: {operation, request}` signs with that operation, guards the key call without a Listing decision,
 * rejects OperationError(committed_request_mismatch) before sending a payload that does not repeat the four members, and on
 * `discovery_expired` holds and releases the fence again and selects through `prepareRoute` before its one new pass.
 * `request` given `retained: {decide, authorizeCurrent, retryWhileReady}` calls `decide({binding, endpoint})` under a not-ready proof,
 * or for a proposals replay with `retryWhileReady: true`. Other ready requests ask for no capability. It calls
 * `authorizeCurrent()` right before the key call; the signed request carries `continuation`, its kind or null.
 */
export function createSellerWireAuthentication({ admission, sessionSigner, delegation, seller, publicEndpoint, endpointProof, proofForRoute, committedRoute, job, evidence, effectBoundary, approvalRef, assertNotStopped = () => {}, now = () => Date.now() }) {
  if (typeof effectBoundary?.signerFor !== 'function') throw new TypeError('effect_boundary_required');
  if (!admission?.binding || typeof admission.currentLocal !== 'function') throw new TypeError('admission_required');
  if (!CLAIM.test(sessionSigner?.claim) || typeof sessionSigner?.sign !== 'function' || !CLAIM.test(seller)
    || !isPublicEndpoint(publicEndpoint) || !job?.jobId || !job.listingPin || !job.profile || typeof now !== 'function') throw new TypeError('seller_wire_configuration_invalid');
  if (!delegation?.payload || typeof delegation.signature !== 'string') throw new OperationError('seller_delegation_unavailable', 'a retained wallet-signed session delegation is required');
  const keyless = isKeylessBoundary(effectBoundary);
  if (keyless && !isBrandedBinding(admission.binding)) throw new TypeError('admission_required');
  if (keyless && approvalRef === undefined) throw new OperationError('approval_missing', 'a keyless seller request needs the approval reference of its retained delegation; nothing was signed');
  const { binding, currentLocal } = admission;
  // The session signer for one route. The wire awaits its binding and proof checks before it calls sign, so admission, the connection
  // and the delegation's expiry (readback routes excepted, except on a keyless boundary) are read again in the same step as the signature.
  // A caller's deadline stops the signer from being called, and a signature that arrives after it is dropped.
  // A keyless boundary takes only a signer the wire branded over a key of its own guarded registry.
  const branded = (signer) => (keyless ? brandWireWrapper(signer, sessionSigner) : signer);
  // A discovery session's guard is the last step before the key call: no await separates them. It checks the connection again
  // against this signing pass's `localDigest`, after the checks above. A committed request's guard checks the proof's window
  // without a Listing decision (`newPurchase: false`): its Listing was decided when the purchase committed.
  const signerFor = (path, localDigest, retainedDelegation, { signal, checkDeadline, session, newPurchase = true, authorizeCurrent }) => branded({ claim: sessionSigner.claim, async sign(bytes) {
    signal?.throwIfAborted(); checkDeadline();
    assertPurchaseActionsAdmitted();
    assertNotStopped(path);
    if (canonicalize(currentLocal()) !== localDigest) throw new OperationError('tp1_local_binding_changed', 'the actor connection changed before signing');
    if ((keyless || !isReadRoute(path)) && now() >= retainedDelegation.payload.expiresAt) throw new WireError('peer_delegation_expired', 500);
    signal?.throwIfAborted(); checkDeadline();
    const fenced = authorizeCurrent ? { claim: sessionSigner.claim, sign: (signed) => { authorizeCurrent(); return sessionSigner.sign(signed); } } : sessionSigner;
    const keySigner = session ? session.guardSigner(fenced, { newPurchase, currentLocal, localDigest }) : fenced;
    const signature = await keySigner.sign(bytes);
    signal?.throwIfAborted(); checkDeadline();
    return signature;
  } });
  const assertOpen = (path, { signal, checkDeadline }) => {
    signal?.throwIfAborted(); checkDeadline();
    assertPurchaseActionsAdmitted();
    assertNotStopped(path);
  };
  // The job and Agreement hash a request on `path` with `body` is signed for.
  const requestIdentity = (path, body) => {
    const bootstrap = BOOTSTRAP_PATHS.has(path);
    const jobId = bootstrap ? body.scope?.jobId : body.transportIdentity?.jobId ?? body.jobId;
    if (jobId !== job.jobId) throw new OperationError('peer_job_mismatch', 'request differs from the retained purchase');
    const agreementHash = bootstrap ? sha256Hex(canonicalize(body.scope)) : job.agreementHash;
    if (!agreementHash) throw new OperationError('seller_plan_required', 'a retained Agreement plan is required');
    return { bootstrap, jobId, agreementHash };
  };
  const prepareRoute = async (path, { signal, checkDeadline = () => {}, request, expired } = {}) => {
    assertOpen(path, { signal, checkDeadline });
    const route = await proofForRoute(path, { signal, ...(request ? { request } : {}), ...(expired ? { expired } : {}) });
    assertOpen(path, { signal, checkDeadline });
    return route;
  };
  // Takes and releases the committed request's fence: stop, admission, binding and lease are checked before any receipt source read,
  // and the fence is never held across those reads.
  const holdReleased = async (operation) => {
    const hold = await effectBoundary.holdFence(operation);
    await hold.release();
  };
  const committedPath = committedRoute && proofForRoute ? {
    committedRoute,
    committedRequest(path, text) {
      const { jobId, agreementHash } = requestIdentity(path, JSON.parse(text));
      return { path, jobId, agreementHash, buyer: delegation.payload.buyer };
    },
    async withCommittedReadAuthorization(path, work) {
      // A keyless request's approval members are fixed here, before any read: a committed request on these routes carries its evidence.
      const operation = requestOperation(binding, keyless ? { approvalRef, needsApproval: carriesEvidence(path) } : {});
      await holdReleased(operation);
      return work(operation);
    },
  } : {};
  return Object.freeze({
    ...(proofForRoute ? { prepareRoute } : {}),
    ...committedPath,
    async request(path, body, text, { signal, checkDeadline = () => {}, route = { endpointProof, session: null }, committed, retained } = {}) {
      assertOpen(path, { signal, checkDeadline });
      const { bootstrap, jobId, agreementHash } = requestIdentity(path, body);
      const kept = carriesEvidence(path) ? await evidence?.() : undefined;
      // The wire treats a read with no commitment as a new purchase; evidence that is supplied but lacks its commitment never drops to that branch.
      if (kept && kept.commitment === undefined) throw new WireError('continuation_commitment_invalid', 500, 'CONTINUATION-EVIDENCE-REQUIRED');
      // One signing pass over `text` with the route's proof. Each pass of a new purchase is its own effect operation; a committed
      // request's passes share the one operation its fence was held for.
      const signPass = async ({ endpointProof: proof, session }) => {
        signal?.throwIfAborted(); checkDeadline();
        const local = currentLocal(), retainedDelegation = JSON.parse(JSON.stringify(delegation));
        // The effect boundary's signer runs the final stop check, then admission and the connection, before it calls the route's session signer.
        const operation = committed?.operation ?? requestOperation(binding, keyless ? { approvalRef, needsApproval: kept !== undefined } : {});
        // A capability made for this pass only; with none a not-ready proof makes the wire refuse seller_not_ready before any signature.
        const needsContinuation = !proof.ready || (path === DACS_SELLER_HTTP_PATHS.proposals && retained?.retryWhileReady === true);
        const continuation = retained?.decide && needsContinuation ? await retained.decide({ binding, endpoint: publicEndpoint }) : null;
        const routeSigner = signerFor(path, canonicalize(local), retainedDelegation, { signal, checkDeadline, session, newPurchase: !committed, authorizeCurrent: retained?.authorizeCurrent });
        const signer = effectBoundary.signerFor(operation, routeSigner, { transient: true });
        const signing = () => signWireRequest({ binding, local, signer, delegation: retainedDelegation, endpointProof: proof, publicEndpoint, path, jobId, text, seller, ...evidenceMembers(kept),
          ...(continuation ? { continuation } : {}),
          job: { listingPin: job.listingPin, agreementHash, profile: job.profile, ...(bootstrap || job.deadline === undefined ? {} : { deadline: job.deadline }) }, now: now() });
        const signed = await (session ? session.runSign(signing) : signing());
        // The wire builds the expiry from the clock read above, before its awaited authority reads; a slow read can leave the request already expired.
        if (signed.payload.expiresAt <= now()) throw new WireError('peer_expired', 500);
        if (committed && !sameRequest(signed.payload, committed.request)) throw new OperationError('committed_request_mismatch', 'the signed request differs from the request its proof was verified for; nothing was sent');
        return { ...signed, transmitGuards: signer.guardTransmit(), continuation: continuation?.kind ?? null };
      };
      try { return await signPass(route); } catch (error) {
        if (!route.session || error?.code !== 'discovery_expired') throw error;
        if (!committed) return signPass(await proofForRoute(path, { signal, expired: route.session }));
        // A committed request refetches its proof under a second released hold of the same operation, through the same selection.
        await holdReleased(committed.operation);
        return signPass(await prepareRoute(path, { signal, checkDeadline, request: committed.request, expired: route.session }));
      }
    },
    /**
     * Signs the one-use proof of an explicit resume for `signed`, the request `request` just returned, and returns its
     * `x-dacs-seller-resume` header. The proof names that request's hash and lives no longer than the request or the wire's
     * signed lifetime. `scope` is the retained CREATE `{operationId, lane, hash}` the seller reported in its signed Agreement
     * state; the proof signs those three members, and the seller checks them against the CREATE it retained.
     * Rejects with the wire's `explicit_resume_invalid` for a missing or malformed scope or a route that is not an effect
     * route, with `profile_not_admitted` while purchases are held, and with the signer's own refusals; nothing is signed then.
     * It takes the same deadline guards as `request`.
     * On a keyless boundary it rejects with OperationError(keyless_explicit_resume_forbidden) before anything is signed.
     */
    async resumeProof({ payload }, { scope, signal, checkDeadline = () => {} } = {}) {
      if (keyless) throw resumeForbidden();
      signal?.throwIfAborted(); checkDeadline();
      assertPurchaseActionsAdmitted();
      assertNotStopped(payload.path);
      const local = currentLocal(), time = now(), retainedDelegation = JSON.parse(JSON.stringify(delegation));
      return signExplicitCreateResume({ version: '1', kind: 'explicit-create-resume', buyer: payload.buyer, seller: payload.seller, listingPin: payload.listingPin,
        jobId: payload.jobId, path: payload.path, agreementHash: payload.agreementHash, requestHash: wireRequestHash(payload), nonce: randomBytes(PROOF_NONCE_BYTES).toString('base64url'),
        expiresAt: Math.min(payload.expiresAt, time + DACS_SELLER_HTTP_LIMITS.maxSignedLifetimeMs), profile: payload.profile,
        operationId: scope?.operationId, lane: scope?.lane, hash: scope?.hash },
      // The session key signs for the buyer the request names; the wire checks the proof's signer is that buyer.
      { signer: { ...signerFor(payload.path, canonicalize(local), retainedDelegation, { signal, checkDeadline }), claim: payload.buyer }, binding, local, now: time });
    },
    /** Throws OperationError(keyless_explicit_resume_forbidden) on a keyless boundary, which signs no explicit resume; returns nothing otherwise. */
    assertResumeAllowed() {
      if (keyless) throw resumeForbidden();
    },
    async verifyResponse(payload, { header, status, body }) {
      return verifyWireResponse(payload, { binding, local: currentLocal(), header, status, body, now: now() });
    },
  });
}
