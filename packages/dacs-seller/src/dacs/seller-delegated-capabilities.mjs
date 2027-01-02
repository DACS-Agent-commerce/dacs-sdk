// The capability side of the self-hosted seller's delegated session routes. Over the custody handle and the session store's rows,
// `sellerCapabilityStore` mints the identity route's bearer capability, gates each delegated command with it, returns the stored
// identity presentation, and binds the purchase's Agreement to it.
import { randomBytes } from 'node:crypto';
import { canonicalize, isCanonicalJobId, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { deepFreeze } from '../util/plain-values.mjs';
import { matchesRange } from './seller-range-scope.mjs';
import { delegatedSessionRows } from './seller-delegated-keys.mjs';

const { refuse, requestInvalid, rowInvalid, conflict, uint, isPlainObject, exactKeys, isClaim, isHash, isRequestId, isLeaseToken, canonicalText, storedJson,
  liveClaim, delegatedDigest, delegationDigest, projectionProblem, answerView, openedIdentityBody, capabilityMeta, ROUTES, REQUEST_KEYS, CLAIM_PREFIX,
  SESSION_STORE_TABLES, ANSWER_ROW_SQL, HOLDING_BEGIN_SQL, USE_ROW_SQL } = delegatedSessionRows;

/**
 * The nine Base paths a delegated capability may call on any host: the seven command routes and the two context routes. A host
 * that commits on signature also delegates the commitment signature route (`delegatedCommandRoutes(true)`). A capability's
 * `allowedRoutes` come only from this frozen array or that one. For a range, entry takes the place of the public proposal.
 */
export const DELEGATED_COMMAND_ROUTES = Object.freeze(['proposals', 'state', 'commitments', 'payments', 'bundleRequest', 'bundleCountersignature',
  'bundleBuyerCopy', 'contextChallenge', 'context'].map((name) => DACS_SELLER_HTTP_PATHS[name]));
const RANGE_ROUTES = Object.freeze([DACS_SELLER_HTTP_PATHS.entry, ...DELEGATED_COMMAND_ROUTES.filter(route => route !== DACS_SELLER_HTTP_PATHS.proposals)]);
// The nine routes and the commitment signature route, for a host that commits on signature.
const SIGNATURE_COMMAND_ROUTES = Object.freeze([...DELEGATED_COMMAND_ROUTES, DACS_SELLER_HTTP_PATHS.commitmentSignature]);

/**
 * The routes a delegated host's capabilities name: `DELEGATED_COMMAND_ROUTES` for `commitOnSignature` false, and a frozen list of
 * those nine and the commitment signature route for true. Throws a TypeError unless `commitOnSignature` is a boolean.
 * A range has its own list. Only a fixed purchase may commit on signature.
 */
export function delegatedCommandRoutes(commitOnSignature, kind = 'fixed') {
  if (typeof commitOnSignature !== 'boolean') throw new TypeError('commitOnSignature must be boolean');
  if (kind === 'rfq') return RANGE_ROUTES;
  if (kind !== 'fixed') throw new TypeError('unsupported purchase kind');
  return commitOnSignature ? SIGNATURE_COMMAND_ROUTES : DELEGATED_COMMAND_ROUTES;
}
// A canonical match must be one of the lists for this store.
const admittedRoutes = (routes, range) => (range ? [RANGE_ROUTES] : [DELEGATED_COMMAND_ROUTES, SIGNATURE_COMMAND_ROUTES]).find((list) => canonicalText(routes) === canonicalize(list));
// A capability is a bearer of 32 random bytes as unpadded base64url.
const BEARER_BYTES = 32;
const BEARER = /^[A-Za-z0-9_-]{43}$/;
// The largest identity presentation kept: half the 64 KiB request bound, so the context body that carries it still fits.
const MAX_PRESENTATION_BYTES = 32 * 1024;
const MAX_ENDPOINT_LENGTH = 2048;
const MINT_KEYS = ['store', 'jobId', 'nonce', 'presentationHash', 'presentationBytes', 'scope', 'verifiedEndpoint', 'requestId', 'request', 'expectedRevision', 'lease'];
const MINT_SCOPE_KEYS = ['buyer', 'seller', 'jobId', 'listingPin', 'contextScopeHash', 'allowedRoutes', 'expiresAt'];
const GATE_KEYS = ['capability', 'delegation', 'requestId', 'route', 'bodyHash', 'now', 'lease'];
const BIND_KEYS = ['jobId', 'capabilityDigest', 'agreementHash', 'expectedGeneration', 'lease'];
const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const presentationInvalid = () => refuse('seller_session_presentation_invalid', 400);
const capabilityExpired = () => refuse('seller_session_capability_expired', 408);
const isEndpoint = (value) => typeof value === 'string' && value.length <= MAX_ENDPOINT_LENGTH && URL.canParse(value);
// The `sessionNonce` of identity presentation bytes that are canonical UTF-8 JSON of at most 32 KiB; undefined for any other value.
function presentationNonce(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_PRESENTATION_BYTES) return undefined;
  try {
    const text = STRICT_UTF8.decode(bytes), value = JSON.parse(text);
    return isPlainObject(value) && canonicalize(value) === text ? value.sessionNonce : undefined;
  } catch { return undefined; }
}
// True unless `scope` is a mint's closed scope: two claims, a job ID, a Listing pin record, a context hash, one of the delegated
// command route lists and a safe-integer expiry.
const mintScopeProblem = (scope, range) => !exactKeys(scope, MINT_SCOPE_KEYS) || !isClaim(scope.buyer) || !isClaim(scope.seller) || !isCanonicalJobId(scope.jobId)
  || !isPlainObject(scope.listingPin) || !isHash(scope.contextScopeHash) || !Number.isSafeInteger(scope.expiresAt)
  || admittedRoutes(scope.allowedRoutes, range) === undefined;

/**
 * The capability side of the session routes over `internals`, the handle `openDelegatedCustody` returns, beside `sellerSessionStore`
 * over the same handle; it registers the same tables. Each member takes one closed argument object and runs in one transaction of
 * the handle that first asserts its `lease`. Refusals are SellerTransportErrors of fixed code and no cause, thrown before any write:
 * `seller_session_request_invalid` for a missing or malformed member, `seller_session_request_conflict` for one that disagrees with a
 * stored binding, `seller_session_row_invalid` for a stored row that fails its own checks, `seller_session_presentation_invalid` for
 * an identity presentation that fails its checks, `seller_session_capability_expired` once the handle's clock reaches a capability's
 * or its delegation's expiry, and `seller_stopped` for a `lease` that is not the host's current one. Returns a frozen store:
 * - `mintCapability({ store, jobId, nonce, presentationHash, presentationBytes, scope, verifiedEndpoint, requestId, request,
 *   expectedRevision, lease })` -> `{ capability, generation, expiresAt, status, bodyBytes }`. For the reserved identity row, in one
 *   commit: consumes the nonce's challenge use through `store` (the session store), stores the capability with the exact presentation
 *   bytes, `verifiedEndpoint` and the bootstrap's delegation, stages the answer `{ capability, scope, generation, expiresAt, request }`
 *   sealed, and advances the job's generation by one. `scope` is `{ buyer, seller, jobId, listingPin, contextScopeHash, allowedRoutes,
 *   expiresAt }` as the begin row holding the job has them, with `allowedRoutes` one of the `delegatedCommandRoutes` lists, which
 *   the capability stores; `request` is the fifteen-member request
 *   with `generation` null and `expiresAt` the bootstrap's stored delegation expiry. The answer's expiry is the earliest of the
 *   session, nonce, delegation and scope expiries for fixed prices. A range uses the common session and delegation end.
 * - `readCapabilityJob({ jobId, lease })` reads the unique live range capability's digest, generation, ends and bound hash.
 * - `requireDelegatedCapability({ capability, delegation, requestId, route, bodyHash, now, lease })` -> `{ jobId, scope, generation }`:
 *   the command gate. The capability must be unexpired and of the live session's generation, `route` one of its routes, and the
 *   delegation the one stored at bootstrap, naming the session's key. `scope` is `{ buyer, seller, listingPin, contextScopeHash,
 *   agreementHash, allowedRoutes, identityPresentationHash, endpoint }`. `now` is not read: the handle's clock decides.
 * - `requirePaymentReadback(input)` -> the same: the gate of a payment lookup, which starts nothing. It makes every check of the
 *   command gate but one: the capability and its delegation may have expired. Any other route is a conflict.
 * - `readIdentityPresentation({ jobId, capabilityDigest, lease })` -> `{ presentationBytes, presentationHash, nonce, expiresAt }`: a
 *   copy of the presentation bytes an unexpired capability of the live generation stores.
 * - `bindDelegatedAgreement({ jobId, capabilityDigest, agreementHash, expectedGeneration, lease })` -> `{ agreementHash, generation }`:
 *   binds the Agreement once; the same hash again returns the stored pair, and another hash is a conflict.
 * - `readCapabilityJob(digest, { includeEnded })` -> `{ jobId, stage } | null`: identifies a purchase for request limits. Only an
 *   opted-in lookup includes ended codes with a signed agreement in the live generation.
 * - `readBootstrapDelegation({ jobId, nonce, lease })` -> `{ delegationHash, delegationExpiresAt, consumed }`: the delegation that the
 *   completed bootstrap answer of the nonce's challenge use stored, and whether that nonce is consumed.
 * `capabilityDigest` is the session store's `delegatedDigest` of the capability's UTF-8 bytes.
 */
export function sellerCapabilityStore(internals) {
  const { db, transaction, registerSchema, now, seal, open } = internals;
  registerSchema('delegated-session-store', SESSION_STORE_TABLES);
  const answerRow = delegatedSessionRows.scopedRows(internals, ANSWER_ROW_SQL);
  const holdingBegin = delegatedSessionRows.scopedRows(internals, HOLDING_BEGIN_SQL);
  // The job hold expires, but payment readback still needs the begin that issued this session.
  const sessionBegin = delegatedSessionRows.scopedRows(internals, `SELECT * FROM seller_delegated_answers
    WHERE seller = ? AND jobId = ? AND claim = ? AND route = '${ROUTES.begin}' AND outcome = 'success'`);
  const useRow = db.prepare(USE_ROW_SQL);
  const capabilityOf = db.prepare('SELECT * FROM seller_delegated_capabilities WHERE capabilityDigest = ?');
  const insertCapability = db.prepare('INSERT INTO seller_delegated_capabilities VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, 1)');
  const stageIdentity = db.prepare(`UPDATE seller_delegated_answers SET state = 'answer-pending', outcome = 'success', status = 200, request = ?, claim = ?,
    nonce = ?, nonce_expires_at = ?, delegation_expires_at = ?, revision = revision + 1 WHERE seller = ? AND requestId = ? AND state = 'reserved' AND revision = ?`);
  const advanceGeneration = db.prepare(`UPDATE seller_delegated_keys SET generation = generation + 1, revision = revision + 1
    WHERE jobId = ? AND status = 'live' AND revision = ? AND generation = ?`);
  const bindRow = db.prepare('UPDATE seller_delegated_capabilities SET agreementHash = ?, revision = revision + 1 WHERE capabilityDigest = ? AND agreementHash IS NULL AND revision = ?');

  // The completed bootstrap answer a challenge use names, with its delegation; a refusal or an altered row is no bootstrap answer.
  const bootstrapOf = (use) => {
    const row = answerRow.get(use.seller, use.bootstrapRequestId);
    if (row?.route !== ROUTES.bootstrap) conflict();
    if (row.outcome === 'refusal') rowInvalid();
    if (row.state !== 'completed' || row.claim !== use.claim) conflict();
    answerView(row);
    if (!isHash(row.delegationHash) || !Number.isSafeInteger(row.delegation_expires_at) || row.nonce !== use.nonce) rowInvalid();
    return row;
  };
  // The only generation writer: one conditional update of the live session at the revision and generation read in this transaction.
  const advanceDelegatedGeneration = ({ tx, jobId, expectedRevision, expectedGeneration, lease }) => {
    tx.assertLease(lease);
    const session = tx.readSession(jobId);
    if (session?.status !== 'live' || session.revision !== expectedRevision || session.generation !== expectedGeneration || session.expiresAt <= now()
      || advanceGeneration.run(jobId, expectedRevision, expectedGeneration).changes !== 1) conflict();
    return Object.freeze({ generation: expectedGeneration + 1, revision: expectedRevision + 1 });
  };
  // True when a mint scope disagrees with the begin row holding its job.
  const scopeConflict = (scope, begin) => scope.buyer !== begin.buyer || scope.seller !== begin.seller || scope.expiresAt !== begin.scope_expires_at
    || canonicalText(scope.listingPin) !== canonicalize(storedJson(begin.challengeScope).listingPin) || scope.contextScopeHash !== storedJson(begin.scope).contextScopeHash;
  // A staged identity row's answer, for a mint retried with the same nonce, presentation and request.
  const mintedAnswer = (row, { nonce, presentationHash, request }) => {
    if (row.outcome !== 'success') conflict();
    const opened = openedIdentityBody(open, row);
    try {
      const staged = answerView({ ...row, bodyBytes: opened }), body = JSON.parse(opened.toString('utf8'));
      if (request.expiresAt !== row.delegation_expires_at) requestInvalid();
      if (row.nonce !== nonce || body.scope.identityPresentationHash !== presentationHash || !exactKeys(request, REQUEST_KEYS) || request.generation !== null
        || projectionProblem(row, ROUTES.identity, { ...request, expiresAt: staged.request.expiresAt, generation: staged.request.generation })) conflict();
      return Object.freeze({ capability: body.capability, generation: body.generation, expiresAt: body.expiresAt, status: staged.status, bodyBytes: staged.bodyBytes });
    } finally { opened.fill(0); }
  };

  const mintCapability = (input) => {
    if (!exactKeys(input, MINT_KEYS)) requestInvalid();
    const { store, jobId, nonce, presentationHash, presentationBytes, scope, verifiedEndpoint, requestId, request, expectedRevision, lease } = input;
    if (typeof store?.consumeChallengeUse !== 'function' || !isCanonicalJobId(jobId) || !isHash(nonce) || !isHash(presentationHash) || mintScopeProblem(scope, internals.range)
      || !isEndpoint(verifiedEndpoint) || !isRequestId(requestId) || !isPlainObject(request) || !Number.isSafeInteger(request.expiresAt) || !uint(expectedRevision)
      || !isLeaseToken(lease)) requestInvalid();
    if (presentationNonce(presentationBytes) !== nonce || sha256Hex(presentationBytes) !== presentationHash) presentationInvalid();
    if (scope.jobId !== jobId) conflict();
    const random = randomBytes(BEARER_BYTES), capability = random.toString('base64url');
    random.fill(0);
    return transaction((tx) => {
      tx.assertLease(lease);
      const session = tx.readSession(jobId), seller = session?.scope.seller ?? null, row = answerRow.get(seller, requestId);
      if (row?.route !== ROUTES.identity || row.jobId !== jobId) conflict();
      const begin = holdingBegin.get(seller, jobId), range = internals.range;
      if (range && (!begin || session.scope.buyer !== scope.buyer || scopeConflict(scope, begin) || session.expiresAt !== begin.scope_expires_at
        || request.expiresAt !== session.expiresAt || !matchesRange(range, session.scope))) conflict();
      if (row.state !== 'reserved') return mintedAnswer(row, input);
      if (row.revision !== expectedRevision || !liveClaim(session, begin?.claim) || scopeConflict(scope, begin)) conflict();
      store.consumeChallengeUse({ tx, jobId, nonce, seller, buyer: begin.buyer, contextScopeHash: scope.contextScopeHash, consumedBy: requestId });
      const use = useRow.get(jobId, nonce), bootstrap = bootstrapOf(use);
      if (bootstrap.delegationHash !== row.delegationHash) conflict();
      if (request.expiresAt !== bootstrap.delegation_expires_at) requestInvalid();
      const expiresAt = range ? session.expiresAt : Math.min(session.expiresAt, use.nonceExpiresAt, bootstrap.delegation_expires_at, begin.scope_expires_at);
      const generation = session.generation + 1;
      const stored = { ...request, expiresAt, generation };
      if (!exactKeys(request, REQUEST_KEYS) || request.generation !== null
        || projectionProblem({ ...row, nonce, capability_expires_at: expiresAt, capability_generation: generation }, ROUTES.identity, stored)) conflict();
      const capabilityScope = { buyer: begin.buyer, seller, listingPin: scope.listingPin, contextScopeHash: scope.contextScopeHash, allowedRoutes: admittedRoutes(scope.allowedRoutes, range),
        identityPresentationHash: presentationHash };
      const bodyBytes = Buffer.from(canonicalize({ capability, scope: { ...capabilityScope, jobId, agreementHash: null, expiresAt, generation,
        delegationHash: bootstrap.delegationHash }, generation, expiresAt, request: stored }), 'utf8');
      try {
        const sealed = seal(bodyBytes, capabilityMeta(jobId));
        insertCapability.run(delegatedDigest(Buffer.from(capability, 'utf8')), jobId, nonce, generation, expiresAt, verifiedEndpoint, presentationBytes, sealed.ciphertext,
          sealed.nonce, bootstrap.delegationHash, bootstrap.delegation_expires_at, canonicalize(capabilityScope));
        if (stageIdentity.run(canonicalize(stored), session.claim, nonce, use.nonceExpiresAt, bootstrap.delegation_expires_at, seller, requestId, expectedRevision).changes !== 1
          || advanceDelegatedGeneration({ tx, jobId, expectedRevision: session.revision, expectedGeneration: session.generation, lease }).generation !== generation) conflict();
        return Object.freeze({ capability, generation, expiresAt, status: 200, bodyBytes: Buffer.from(bodyBytes) });
      } finally { bodyBytes.fill(0); }
    });
  };

  // The capability row a bearer digest names, with its stored scope; an unknown digest is a conflict.
  const capabilityRow = (digest) => {
    const row = capabilityOf.get(digest);
    return row === undefined ? conflict() : { ...row, scope: storedJson(row.scope) };
  };
  const liveGeneration = (session, row) => {
    if (session?.status !== 'live' || session.generation !== row.generation) return false;
    const range = internals.range;
    if (!range) return true;
    const scope = typeof row.scope === 'string' ? storedJson(row.scope) : row.scope;
    const begin = sessionBegin.get(range.seller, row.jobId, session.claim);
    return begin !== undefined && matchesRange(range, session.scope) && matchesRange(range, scope)
      && row.expiresAt === session.expiresAt && row.delegation_expires_at === row.expiresAt && begin.scope_expires_at === row.expiresAt
      && session.scope.jobId === row.jobId && session.scope.buyer === scope.buyer
      && begin.buyer === scope.buyer && storedJson(begin.scope).contextScopeHash === scope.contextScopeHash
      && admittedRoutes(scope.allowedRoutes, range) !== undefined;
  };
  const capabilityJobOf = db.prepare('SELECT jobId, generation, expiresAt, delegation_expires_at, agreementHash, scope FROM seller_delegated_capabilities WHERE capabilityDigest = ?');
  const byJob = db.prepare('SELECT * FROM seller_delegated_capabilities WHERE jobId = ? AND generation = ? LIMIT 2');
  // A range worker has the job and lease, never the buyer's bearer.
  const readCapabilityJob = (digest, { includeEnded = false } = {}) => {
    if (internals.range && exactKeys(digest, ['jobId', 'lease'])) return transaction(tx => {
      const { jobId, lease } = digest;
      tx.assertLease(lease);
      const session = tx.readSession(jobId);
      if (!session) return null;
      const rows = byJob.all(jobId, session.generation), row = rows[0];
      if (rows.length !== 1 || !liveGeneration(session, row) || row.expiresAt <= now()) return null;
      if (!presentationIntact({ ...row, scope: storedJson(row.scope) })) rowInvalid();
      return Object.freeze({ jobId, capabilityDigest: row.capabilityDigest, generation: row.generation, agreementHash: row.agreementHash,
        expiresAt: row.expiresAt, delegationExpiresAt: row.delegation_expires_at });
    });
    if (!isHash(digest)) return null;
    const row = capabilityJobOf.get(digest);
    if (row === undefined) return null;
    const time = now(), ended = row.expiresAt <= time || row.delegation_expires_at <= time;
    if (ended && (!includeEnded || row.agreementHash === null)) return null;
    if (!liveGeneration(internals.readSession(row.jobId), row)) return null;
    return Object.freeze({ jobId: row.jobId, stage: ended ? 'ended' : row.agreementHash === null ? 'open' : 'signed' });
  };
  const assertUnexpired = (row) => { const time = now(); if (row.expiresAt <= time || row.delegation_expires_at <= time) capabilityExpired(); };
  const presentationIntact = (row) => sha256Hex(row.presentationBytes) === row.scope.identityPresentationHash && presentationNonce(row.presentationBytes) === row.nonce;

  const gate = (input, { ended }) => {
    if (!exactKeys(input, GATE_KEYS)) requestInvalid();
    const { capability, delegation, requestId, route, bodyHash, lease } = input;
    if (typeof capability !== 'string' || !BEARER.test(capability) || !isRequestId(requestId) || typeof route !== 'string' || !isHash(bodyHash)
      || !isLeaseToken(lease)) requestInvalid();
    const delegationHash = delegationDigest(delegation), { payload } = delegation;
    return transaction((tx) => {
      tx.assertLease(lease);
      const row = capabilityRow(delegatedDigest(Buffer.from(capability, 'utf8'))), { scope } = row, session = tx.readSession(row.jobId);
      if (!liveGeneration(session, row)) conflict();
      if (!ended) assertUnexpired(row);
      if (internals.range && (!uint(payload.notBefore) || payload.notBefore > now())) conflict();
      // The delegation hash already binds the parties, job, Listing pin and session key; each is still compared with the session's.
      const routes = internals.range ? admittedRoutes(scope.allowedRoutes, internals.range) : scope.allowedRoutes;
      if (!routes?.includes(route) || delegationHash !== row.delegationHash || payload.expiresAt !== row.delegation_expires_at || payload.buyer !== scope.buyer
        || payload.seller !== scope.seller || payload.jobId !== row.jobId || canonicalize(payload.listingPin) !== canonicalize(scope.listingPin)
        || `${CLAIM_PREFIX}${payload.sessionPublicKey}` !== session.claim) conflict();
      if (!presentationIntact(row)) rowInvalid();
      return deepFreeze({ jobId: row.jobId, generation: row.generation, scope: { buyer: scope.buyer, seller: scope.seller, listingPin: scope.listingPin,
        contextScopeHash: scope.contextScopeHash, agreementHash: row.agreementHash, allowedRoutes: scope.allowedRoutes,
        identityPresentationHash: scope.identityPresentationHash, endpoint: row.endpoint } });
    });
  };
  const requireDelegatedCapability = (input) => gate(input, { ended: false });
  const requirePaymentReadback = (input) => (input?.route === DACS_SELLER_HTTP_PATHS.payments ? gate(input, { ended: true }) : conflict());

  const readIdentityPresentation = (input) => {
    if (!exactKeys(input, ['jobId', 'capabilityDigest', 'lease']) || !isCanonicalJobId(input.jobId) || !isLeaseToken(input.lease)) requestInvalid();
    if (!isHash(input.capabilityDigest)) presentationInvalid();
    return transaction((tx) => {
      tx.assertLease(input.lease);
      const found = capabilityOf.get(input.capabilityDigest), row = found === undefined ? null : { ...found, scope: storedJson(found.scope) };
      if (row?.jobId !== input.jobId || row.expiresAt <= now() || !liveGeneration(tx.readSession(input.jobId), row) || !presentationIntact(row)) presentationInvalid();
      return Object.freeze({ presentationBytes: Buffer.from(row.presentationBytes), presentationHash: row.scope.identityPresentationHash, nonce: row.nonce,
        expiresAt: row.expiresAt });
    });
  };

  const bindDelegatedAgreement = (input) => {
    if (!exactKeys(input, BIND_KEYS)) requestInvalid();
    const { jobId, capabilityDigest, agreementHash, expectedGeneration, lease } = input;
    if (!isCanonicalJobId(jobId) || !isHash(capabilityDigest) || !isHash(agreementHash) || !uint(expectedGeneration) || !isLeaseToken(lease)) requestInvalid();
    return transaction((tx) => {
      tx.assertLease(lease);
      const row = capabilityRow(capabilityDigest);
      if (row.jobId !== jobId) conflict();
      assertUnexpired(row);
      if (!liveGeneration(tx.readSession(jobId), row) || row.generation !== expectedGeneration || (row.agreementHash ?? agreementHash) !== agreementHash) conflict();
      if (row.agreementHash === null && bindRow.run(agreementHash, capabilityDigest, row.revision).changes !== 1) conflict();
      return Object.freeze({ agreementHash, generation: row.generation });
    });
  };

  const readBootstrapDelegation = (input) => {
    if (!exactKeys(input, ['jobId', 'nonce', 'lease']) || !isCanonicalJobId(input.jobId) || !isHash(input.nonce) || !isLeaseToken(input.lease)) requestInvalid();
    return transaction((tx) => {
      tx.assertLease(input.lease);
      const use = useRow.get(input.jobId, input.nonce);
      if (use === undefined || !liveClaim(tx.readSession(input.jobId), use.claim)) conflict();
      const row = bootstrapOf(use);
      return Object.freeze({ delegationHash: row.delegationHash, delegationExpiresAt: row.delegation_expires_at, consumed: use.state === 'consumed' });
    });
  };

  return Object.freeze({ mintCapability, readCapabilityJob, requireDelegatedCapability, requirePaymentReadback, readIdentityPresentation, bindDelegatedAgreement, readBootstrapDelegation });
}
