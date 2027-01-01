// The checks of a transport request: scopes, body, pins and session state. They read only.
import { canonicalize, createFixedPriceAgreementSigningPlan, isCanonicalJobId, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as PATHS } from '@kynesyslabs/dacs/wire';

const HASH = /^[0-9a-f]{64}$/;
export const isHash = value => typeof value === 'string' && HASH.test(value);
export const PROPOSAL = '/dacs/v1/agreements/proposals';
export const STATE = '/dacs/v1/agreements/state';
export const PAYMENT = '/dacs/v1/payments';
// The Vet and Agreement-context step (seller context route) precedes the
// Agreement, so its envelope carries the hash of the exact context scope in
// the agreementHash slot. It never binds the job's Agreement in peer_jobs.
// Presentations use a seller-issued, durable, single-use challenge bound to
// the context scope without its bundle hash. Exact retained-effect retries
// read their old answer; they never admit another presentation.
export const CONTEXT = PATHS.context;
// The plugin's Agreement-context scope without its own account and operation ids.
export const SELLER_CONTEXT_SCOPE_KEYS = Object.freeze(['source', 'wallet', 'jobId', 'buyer', 'buyerBundleHash', 'seller', 'listingPin', 'rail', 'payee', 'price', 'generatedAt']);
export const SELLER_RFQ_CONTEXT_SCOPE_KEYS = Object.freeze(SELLER_CONTEXT_SCOPE_KEYS.filter(key => key !== 'price' && key !== 'generatedAt'));
export const SELLER_RFQ_CHALLENGE_SCOPE_KEYS = Object.freeze(SELLER_RFQ_CONTEXT_SCOPE_KEYS.filter(key => key !== 'buyerBundleHash'));
export const sellerContextChallengeScope = (value) => { requireJobId(value?.jobId); const scope = { ...value }; delete scope.buyerBundleHash; return scope; };
export const sellerContextScopeHash = (scope) => { requireJobId(scope?.jobId); return sha256Hex(canonicalize(scope)); };
export const exact = (a, b) => canonicalize(a) === canonicalize(b);
export const record = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const keys = (v, expected) => record(v) && Object.keys(v).length === expected.length && expected.every((k) => Object.hasOwn(v, k));
export const uint = (v) => Number.isSafeInteger(v) && v >= 0 && !Object.is(v, -0);
export const fail = (code, status = 401) => { throw new SellerTransportError(code, status); };
export function requireJobId(jobId) {
  if (!isCanonicalJobId(jobId)) fail('peer_job_invalid', 409);
}

/** Transport refusal with a stable code, HTTP status and optional original cause. */
export class SellerTransportError extends Error {
  static isAuthorityTimeout(error) {
    // Its cause is only for the operator's line. It must not change the answer.
    if (error?.keepsAnswer === true) return false;
    return [error, error?.cause, error?.cause?.cause].some(cause => cause?.code === 'tp1_authority_timeout');
  }
  constructor(code, status = 401, options) { super(code, options); this.code = code; this.status = status; }
}

/** Internal synchronous session read: returns a state or null; throws unavailable 503 with the original cause. */
export function readSellerSessionState(source, jobId) {
  try {
    const state = source({ jobId });
    if (state === null || typeof state === 'string') return state;
    if (typeof state?.then === 'function') Promise.resolve(state).then(undefined, () => {});
    throw new TypeError('sessionState must answer a state string or null', { cause: state });
  } catch (cause) {
    if (cause instanceof SellerTransportError && cause.code === 'session_admission_unavailable' && cause.status === 503) throw cause;
    throw new SellerTransportError('session_admission_unavailable', 503, { cause });
  }
}

/** True for a Listing pin of exactly `{ listingId, version, contentHash }` with a non-empty id, a positive version and a SHA-256 hex hash. */
export function pinValid(pin) {
  return keys(pin, ['listingId', 'version', 'contentHash']) &&
    typeof pin.listingId === 'string' && pin.listingId.length > 0 && pin.listingId.length <= 256 &&
    uint(pin.version) && pin.version > 0 && typeof pin.contentHash === 'string' && isHash(pin.contentHash);
}

export function requestIdentity(p) {
  requireJobId(p?.jobId);
  return { jobId: p.jobId, buyer: p.buyer, seller: p.seller, listingPin: p.listingPin, agreementHash: p.agreementHash };
}

/**
 * The seller's own checks of an authenticated request's body against the request's payload (the wire leaves them to the
 * seller): the job and identity it names, and the proposal or payment it carries. Returns nothing; throws a SellerTransportError.
 */
export function validateBody(p, body, { retainedCommitmentWork = false, kind = 'fixed' } = {}) {
  if (!record(body)) fail('peer_body_invalid', 409);
  if (kind !== 'fixed' && kind !== 'rfq') fail('peer_context_mismatch', 409);
  if (p.path === PATHS.contextChallenge) {
    const fields = kind === 'rfq' ? SELLER_RFQ_CHALLENGE_SCOPE_KEYS : SELLER_CONTEXT_SCOPE_KEYS.filter(k => k !== 'buyerBundleHash');
    if (!keys(body, ['scope']) || !keys(body.scope, fields) ||
        body.scope.jobId !== p.jobId || body.scope.buyer !== p.buyer || body.scope.seller !== p.seller ||
        !exact(body.scope.listingPin, p.listingPin) || sellerContextScopeHash(body.scope) !== p.agreementHash) fail('peer_context_mismatch', 409);
    return;
  }
  if (p.path === CONTEXT) {
    const scope = body.scope;
    if (!record(scope) || scope.jobId !== p.jobId) fail('peer_job_mismatch', 409);
    if (!keys(body, ['scope', 'buyerIdentityBundle']) || !keys(scope, kind === 'rfq' ? SELLER_RFQ_CONTEXT_SCOPE_KEYS : SELLER_CONTEXT_SCOPE_KEYS) || scope.buyer !== p.buyer || scope.seller !== p.seller ||
        !exact(scope.listingPin, p.listingPin) || body.buyerIdentityBundle?.presentedBy !== p.buyer || sellerContextScopeHash(scope) !== p.agreementHash) fail('peer_context_mismatch', 409);
    return;
  }
  const identity = body.transportIdentity;
  // A body that names its job twice names the signed one both times, whichever field a consumer reads.
  const namedJobs = [identity?.jobId, body.jobId].filter((named) => named !== undefined);
  if (namedJobs.length === 0 || namedJobs.some((named) => named !== p.jobId)) fail('peer_job_mismatch', 409);
  // The early signature route carries exactly the job, the Agreement and the buyer's signed CREATE, as an object projection or as
  // the JSON text a delegated command carries it in (the route parses that text before it reserves anything). A body that does not
  // is refused here, before the transport reserves an effect, so every send of it is answered the same way, a repeat included.
  // A job that retains early commitment work keeps it: the request reaches recovery, which reconciles that work first.
  if (!retainedCommitmentWork && p.path === PATHS.commitmentSignature) {
    const projection = Object.hasOwn(body, 'signedProjection'), text = Object.hasOwn(body, 'signedProjectionText');
    if (projection && text) fail('bad_request', 400);
    if (!keys(body, ['agreement', 'jobId', projection ? 'signedProjection' : 'signedProjectionText']) || !record(body.agreement)) fail('signature_agreement_invalid', 422);
  }
  if (p.path === PROPOSAL || p.path === STATE) {
    if (!record(identity) || identity.buyer !== p.buyer || identity.seller !== p.seller || identity.agreementHash !== p.agreementHash) fail('peer_agreement_mismatch', 409);
  }
  if (p.path === PROPOSAL) {
    const proposal = body.proposal;
    let plan;
    try { plan = createFixedPriceAgreementSigningPlan(proposal?.plan?.draft); } catch { fail('peer_proposal_invalid', 422); }
    const material = { proposalVersion: proposal.proposalVersion, plan: proposal.plan, buyerContribution: proposal.buyerContribution };
    if (!exact(plan, proposal.plan) || plan.draft.jobId !== p.jobId || !exact(plan.draft.listingRef, p.listingPin) ||
        plan.agreementHash !== p.agreementHash || plan.planHash !== identity.planHash ||
        proposal.proposalHash !== identity.proposalHash || sha256Hex(canonicalize(material)) !== identity.proposalHash ||
        body.buyerIdentityBundle?.presentedBy !== p.buyer ||
        !exact(plan.requiredSigners, [{ role: 'buyer', party: p.buyer }, { role: 'seller', party: p.seller }])) fail('peer_proposal_mismatch', 409);
  }
  if (p.path === PAYMENT && (body.payerPayingKey !== p.buyer || typeof body.txHash !== 'string' || !/^(?:0x)?[0-9a-fA-F]{64}$/.test(body.txHash))) fail('peer_payment_mismatch', 409);
}
