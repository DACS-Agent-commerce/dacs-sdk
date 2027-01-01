// Test world for signed session answers: the seller key's real read-only role under a TP-1 binding whose authority reader the
// test controls, a wire that hands the role its arguments as createWireContext's readSigner does, the delegated custody with its
// session and capability stores, and a real answer-pending identity row built in the order the session routes write one.
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_DOMAINS } from '@kynesyslabs/dacs/wire';
import { DELEGATED_COMMAND_ROUTES, sellerCapabilityStore } from '../../src/dacs/seller-delegated-capabilities.mjs';
import { sellerSessionStore } from '../../src/dacs/seller-delegated-keys.mjs';
import { buildUnsignedIdentityBundle } from '../../src/dacs/listing.mjs';
import { sellerContextScopeHash } from '../../src/dacs/seller-transport-auth.mjs';
import { countedKeyRoles } from './counted-key-roles.mjs';
import { LIFETIME_MS, NOW, PIN, buyer, custodyWorld, jobOf, seller } from './delegated-custody-fixture.mjs';
import { LOCAL, controlledBinding, importSellerKey } from './seller-key-fixture.mjs';

// The seller key module is loaded through the fixture's loader spy before anything that imports it.
await importSellerKey();
const { completeSessionAnswer, signSessionAnswer } = await import('../../src/dacs/seller-session-answer.mjs');

export { NOW, buyer, seller, signSessionAnswer };
export const ENDPOINT = 'https://seller.example.invalid';
export const PATHS = Object.freeze({ begin: '/dacs/v1/sessions/begin', bootstrap: '/dacs/v1/sessions/bootstrap', identity: '/dacs/v1/sessions/identity' });
const DELEGATION_EXPIRES_AT = NOW + 86_400_000;

/** The canonical request bytes of `requestId` for job `jobId`. */
export const requestBytesOf = (requestId, jobId) => Buffer.from(canonicalize({ jobId, requestId }), 'utf8');

/**
 * The seller key's read-only role (counted) under a controlled binding, and `wire`: `{ signer: { claim }, readSigner, stopped }`,
 * whose readSigner passes `(purpose, body, live, evidence)` to the role with the binding and the fixture connection. `flags.stopped`
 * is what `wire.stopped()` answers; `control` is the binding's authority control.
 */
export async function signingWorld(t) {
  const roles = await countedKeyRoles(t);
  const { binding, control } = await controlledBinding();
  const flags = { stopped: false };
  const wire = Object.freeze({ signer: Object.freeze({ claim: roles.key.claim }), stopped: () => flags.stopped,
    readSigner: (purpose, body, live, evidence) => roles.readOnlyAnswerSigner({ purpose, binding, local: LOCAL, body, live, evidence }) });
  return { roles, binding, control, flags, wire };
}

/**
 * A signing world over a delegated custody (custodyWorld) with its session and capability stores. `complete(path, requestId,
 * requestBytes, twoSided)` runs completeSessionAnswer at the world's clock, for a two-sided host when asked; `restart()` closes the host side and opens the same files anew,
 * keeping the key roles, binding and wire.
 */
export async function sessionAnswerWorld(t, signing = null, dataDirectory = undefined) {
  const keys = signing ?? await signingWorld(t);
  const custody = await custodyWorld(t, dataDirectory === undefined ? {} : { dataDirectory });
  const answers = sellerSessionStore(custody.custody.internals), capabilities = sellerCapabilityStore(custody.custody.internals);
  const lease = custody.custody.hostLease;
  const complete = (path, requestId, requestBytes, twoSided = false) => completeSessionAnswer({ twoSided, internals: custody.custody.internals, store: answers, lease, wire: keys.wire,
    publicEndpoint: ENDPOINT, path, requestId, requestBytes, now: () => custody.clock.time });
  const restart = async () => {
    custody.close();
    const next = await sessionAnswerWorld(t, keys, custody.dataDirectory);
    next.clock.time = custody.clock.time;
    return next;
  };
  return { ...keys, ...custody, answers, capabilities, lease, complete, restart };
}

function jobFor(n) {
  const challengeScope = { source: 'TEST-source', wallet: 'TEST-wallet', jobId: jobOf(n), buyer: buyer.claim, seller: seller.claim, listingPin: PIN,
    rail: { railId: 'TEST-rail', railVersion: 1 }, payee: 'TEST-payee', price: { amount: '1' }, generatedAt: NOW };
  const scope = { jobId: jobOf(n), buyer: buyer.claim, seller: seller.claim, listingPin: PIN, contextScopeHash: sellerContextScopeHash(challengeScope),
    expiresAt: NOW + 2 * LIFETIME_MS };
  return { jobId: scope.jobId, challengeScope, scope, scopeHash: sha256Hex(canonicalize(scope)) };
}

// Reserves `requestId` on `route` for `job` and returns its canonical request bytes and the reservation.
function reserve(w, job, requestId, route, delegationHash) {
  const requestBytes = requestBytesOf(requestId, job.jobId);
  const input = { seller: seller.claim, jobId: job.jobId, buyer: buyer.claim, requestId, route, bodyHash: sha256Hex(requestBytes), delegationHash,
    scope: job.scope, scopeHash: job.scopeHash, challengeScope: job.challengeScope, lease: w.lease };
  return { requestBytes, input, row: w.answers.reservePreCapability(input) };
}
/** Reserves job `n`'s begin request and stages nothing; returns `{ requestId, requestBytes }`. */
export function reservedBegin(w, n = 1) {
  const { requestBytes, input } = reserve(w, jobFor(n), `TEST-begin-${n}`, PATHS.begin, null);
  return { requestId: input.requestId, requestBytes };
}
const projection = (job, input, tail) => ({ requestId: input.requestId, method: 'POST', path: input.route, route: input.route, bodyHash: input.bodyHash,
  wireBodyHash: null, jobId: job.jobId, buyer: buyer.claim, seller: seller.claim, listingPin: PIN, contextScopeHash: job.scope.contextScopeHash,
  agreementHash: null, nonce: null, expiresAt: job.scope.expiresAt, generation: null, ...tail });
// The buyer wallet's delegation of `job` to the session key of `claim`.
function delegationFor(job, claim, expiresAt) {
  const payload = { version: '1', kind: 'seller-session-delegation', buyer: buyer.claim, seller: seller.claim, sessionPublicKey: claim.split(':').at(-1),
    listingPin: PIN, jobId: job.jobId, notBefore: NOW, expiresAt, profile: 'TEST-profile' };
  return { payload, signature: buyer.signBytes(Buffer.from(DACS_SELLER_HTTP_DOMAINS.delegation + canonicalize(payload))).toString('base64url') };
}

/**
 * Builds job `n`'s answer-pending identity row: begin reservation, session begin, begin answer, bootstrap reservation, the ledger
 * issue with the store's callback, the bootstrap answer completed by completeSessionAnswer, the bootstrap delegation read, the
 * identity reservation and the capability mint. Returns `{ jobId, requestId, requestBytes, minted }`, `minted` being mint's result.
 */
export async function pendingIdentity(w, n = 1, permissionEnd = DELEGATION_EXPIRES_AT) {
  const job = jobFor(n);
  const begin = reserve(w, job, `TEST-begin-${n}`, PATHS.begin, null);
  const { claim } = w.custody.sessions.begin({ jobId: job.jobId, buyer: buyer.claim, listingPin: PIN, expiresAt: job.scope.expiresAt });
  w.answers.stageBeginAnswer({ seller: seller.claim, requestId: begin.input.requestId, claim, request: projection(job, begin.input, {}), expectedRevision: 1,
    lease: w.lease });
  const delegation = delegationFor(job, claim, permissionEnd);
  const boot = reserve(w, job, `TEST-bootstrap-${n}`, PATHS.bootstrap, w.answers.delegationDigest(delegation));
  const requestBase = Object.fromEntries(Object.entries(projection(job, boot.input, {})).filter(([key]) => key !== 'nonce' && key !== 'expiresAt'));
  const { sessionNonce: nonce } = w.store.challenges.issue({ jobId: job.jobId, buyer: buyer.claim }, job.scope.contextScopeHash, { assertStillLive() {} },
    w.answers.bootstrapAnswerOnIssue({ seller: seller.claim, requestId: boot.input.requestId, requestBase, delegationExpiresAt: permissionEnd,
      expectedRevision: 1, lease: w.lease }));
  await w.complete(PATHS.bootstrap, boot.input.requestId, boot.requestBytes);
  const { delegationHash, delegationExpiresAt } = w.capabilities.readBootstrapDelegation({ jobId: job.jobId, nonce, lease: w.lease });
  const identity = reserve(w, job, `TEST-identity-${n}`, PATHS.identity, delegationHash);
  const { bundle } = buildUnsignedIdentityBundle({ address: buyer.address, presentedAt: NOW, sessionNonce: nonce });
  const presentationBytes = Buffer.from(canonicalize(bundle), 'utf8');
  const minted = w.capabilities.mintCapability({ store: w.answers, jobId: job.jobId, nonce, presentationHash: sha256Hex(presentationBytes), presentationBytes,
    scope: { buyer: buyer.claim, seller: seller.claim, jobId: job.jobId, listingPin: PIN, contextScopeHash: job.scope.contextScopeHash,
      allowedRoutes: [...DELEGATED_COMMAND_ROUTES], expiresAt: job.scope.expiresAt },
    verifiedEndpoint: ENDPOINT, requestId: identity.input.requestId, request: projection(job, identity.input, { nonce, expiresAt: delegationExpiresAt }),
    expectedRevision: identity.row.revision, lease: w.lease });
  return { jobId: job.jobId, requestId: identity.input.requestId, requestBytes: identity.requestBytes, minted, delegation };
}
