// Seller key custody (K10): the one place the kit loads its seller key. The key
// comes only from loadDacsSecretV1, from one absolute file in the kit's private
// data directory, in the closed record `init` writes. Every mutable copy this
// module owns is zeroed, and the key then signs only through three closed roles:
// effect signing (guarded at every call), a read-only role for one answer, refusal,
// session route answer or discovery document (begin and identity answers use discovery
// authority; other job answers use job authority; ready documents and session successes also need the kit guard), and a
// local journal-integrity role.
import { createHash, createPrivateKey, createPublicKey, sign as signEd25519 } from 'node:crypto';
import { dirname, isAbsolute } from 'node:path';
import { canonicalize } from '@kynesyslabs/dacs';
import { DACS_SELLER_DISCOVERY_FORMAT, DACS_SELLER_HTTP_DOMAINS, DACS_SELLER_HTTP_LIMITS, DACS_SELLER_HTTP_PATHS, wireRequestHash, assertTp1Authority, assertTp1Binding, discoverySigningBytes, isReadRoute, wireEnvelopeSigningBytes } from '@kynesyslabs/dacs/wire';
import { loadDacsSecretV1 } from '@kynesyslabs/dacs-node/secrets';
import { SELLER_STATE_SIGNING_DOMAIN } from './dacs/seller-durable-state.mjs';
import { assertKitOperationAdmitted } from './kit-operation-guard.mjs';
import { OperationError } from './operations.mjs';
import { isPrivateDirectory } from './private-directory.mjs';
import { runtimeSupported } from './seller-runtime.mjs';

export const SELLER_KEY_FORMAT = 'dacs-seller-key/v1';
export const SELLER_KEY_ALGORITHM = 'ed25519';
const SELLER_KEY_RECORD_FIELDS = ['algorithm', 'format', 'mnemonic'];
const SELLER_KEY_SECRET_NAME = 'dacs-seller-key';
const CLAIM_PREFIX = 'did:demos:agent:';
const ED25519_SEED_BYTES = 32;
const ED25519_PUBLIC_KEY_BYTES = 32;
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const PKCS8_ED25519_BYTES = PKCS8_ED25519_PREFIX.length + ED25519_SEED_BYTES;
const MAX_REFUSAL_BODY_BYTES = 4096;
const SESSION_ANSWER = 'session-answer';
const READ_ONLY_PURPOSES = Object.freeze(['discovery', 'read-answer', 'refusal', 'payment-progress', SESSION_ANSWER]);
/** The domain of a session route answer's signing bytes: this text, then the canonical JSON of its ten signed members. */
export const SESSION_ANSWER_DOMAIN = 'dacs-session-answer:v1:';
// The three session routes whose answers the session-answer purpose signs, as the delegated session store records them, and the
// commands route, where it signs a payment answer only (assertPaymentAnswer).
const COMMANDS_PATH = '/dacs/v1/sessions/commands';
const SESSION_ANSWER_PATHS = Object.freeze(['/dacs/v1/sessions/begin', '/dacs/v1/sessions/bootstrap', '/dacs/v1/sessions/identity', COMMANDS_PATH]);
const SESSION_ANSWER_FIELDS = ['bodyHash', 'endpoint', 'expiresAt', 'issuedAt', 'path', 'requestHash', 'requestId', 'seller', 'status', 'version'];
const SESSION_EVIDENCE_FIELDS = ['buyer', 'endpoint', 'expiresAt', 'issuedAt', 'jobId', 'path', 'requestBytes', 'requestId', 'status'];
const JOURNAL_DOMAIN_BYTES = Buffer.from(SELLER_STATE_SIGNING_DOMAIN);
const FIXED_CODE = /^[a-z][a-z0-9_-]{0,63}$/;

/**
 * Every seller key refusal. `code` is a fixed `seller_key_*` or
 * `runtime_unsupported` code. `details` is nonsecret context: a loader reason
 * code, a wire code, a failed step or a Node version. Only a loader or wire
 * failure is kept as `cause` (not enumerable, never serialized): a step that sees
 * the key record or mnemonic keeps none, since its error text can quote them.
 */
export class SellerKeyError extends OperationError {
  constructor(code, details, cause) {
    super(code, code, details);
    this.name = 'SellerKeyError';
    if (cause !== undefined) Object.defineProperty(this, 'cause', { value: cause, enumerable: false, writable: true, configurable: true });
  }
}

const fixedCode = (value) => (typeof value === 'string' && FIXED_CODE.test(value) ? value : undefined);
const isPlainRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasExactMembers = (value, sortedNames) => isPlainRecord(value) && Object.keys(value).sort().join() === sortedNames.join();
const refusedRole = (details, cause) => new SellerKeyError('seller_key_role_refused', details, cause);
const formatInvalid = (step) => new SellerKeyError('seller_key_format_invalid', step);
// The SHA-256 hex of a string's UTF-8 bytes, or of bytes.
const sha256Hex = (value) => createHash('sha256').update(value, 'utf8').digest('hex');
// The text of strict UTF-8 `bytes`, a leading byte order mark kept, so text that is not exactly the bytes never passes.
const strictText = (bytes) => refusing((cause) => refusedRole('not-text', cause), () => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));

// Runs one step; its failure becomes `refusal(cause)`. A step that sees the key record or mnemonic passes a refusal that drops the cause, whose text can quote them.
function refusing(refusal, run) {
  try {
    return run();
  } catch (cause) {
    throw refusal(cause);
  }
}

export { runtimeSupported };

function assertKeyLocation(filePath, dataDirectory) {
  if (typeof filePath !== 'string' || typeof dataDirectory !== 'string' || !isAbsolute(filePath) || dirname(filePath) !== dataDirectory || !isPrivateDirectory(dataDirectory)) {
    throw new SellerKeyError('seller_key_location_invalid');
  }
}

/** Loads the seller key file through the custody loader; returns the live loader (the caller destroys it) or throws SellerKeyError `seller_key_unavailable`. */
export async function loadKeyFile(filePath) {
  let loader;
  try {
    loader = await loadDacsSecretV1({ name: SELLER_KEY_SECRET_NAME, mode: 'live-demos', filePath });
  } catch (cause) {
    throw new SellerKeyError('seller_key_unavailable', fixedCode(cause?.reasonCode), cause);
  }
  if (loader.source !== 'file') {
    loader.destroy();
    throw new SellerKeyError('seller_key_unavailable', 'secret-source-not-file');
  }
  return loader;
}

/**
 * Parses the closed key record `init` writes: exactly `format`
 * ("dacs-seller-key/v1"), `algorithm` ("ed25519") and a `mnemonic` the injected
 * BIP-39 check accepts. Returns the record; throws SellerKeyError
 * `seller_key_format_invalid` for anything else. The caller zeroes `bytes`.
 */
export function parseSellerKeyRecord(bytes, validateMnemonic) {
  const text = refusing(() => formatInvalid('utf8'), () => new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  const record = refusing(() => formatInvalid('json'), () => JSON.parse(text));
  const closed = isPlainRecord(record) && Object.keys(record).sort().join() === SELLER_KEY_RECORD_FIELDS.join();
  if (!closed || record.format !== SELLER_KEY_FORMAT || record.algorithm !== SELLER_KEY_ALGORITHM || typeof record.mnemonic !== 'string') throw formatInvalid();
  if (refusing(() => formatInvalid('validate'), () => validateMnemonic(record.mnemonic)) !== true) throw formatInvalid();
  return record;
}

async function deriveOwned(derive, mnemonic) {
  try {
    return await derive(mnemonic);
  } catch {
    throw new SellerKeyError('seller_key_derivation_failed', 'derive');
  }
}

const derivationShapeValid = (derived) => isPlainRecord(derived) && typeof derived.claim === 'string' && derived.ed25519PrivateKey instanceof Uint8Array &&
  derived.ed25519PrivateKey.length >= ED25519_SEED_BYTES && typeof derived.cleanup === 'function';

// The Node key object for the derived seed, built from one named PKCS8 buffer that the caller zeroes.
function keyObjectFromSeed(ed25519PrivateKey, der) {
  der.set(PKCS8_ED25519_PREFIX);
  der.set(ed25519PrivateKey.subarray(0, ED25519_SEED_BYTES), PKCS8_ED25519_PREFIX.length);
  return refusing(() => new SellerKeyError('seller_key_derivation_failed', 'pkcs8'), () => createPrivateKey({ key: der, format: 'der', type: 'pkcs8' }));
}

function claimOfPublicKey(keyObject) {
  return `${CLAIM_PREFIX}${createPublicKey(keyObject).export({ format: 'der', type: 'spki' }).subarray(-ED25519_PUBLIC_KEY_BYTES).toString('hex')}`;
}

// Runs the derivation's cleanup; answers whether it completed, so its failure can never replace the original one.
function cleanUpDerivation(derived) {
  try {
    derived?.cleanup?.();
    return true;
  } catch {
    return false;
  }
}

// Reads the record, derives the key and checks its claim. Every owned mutable copy is zeroed on every path.
async function keyFromKeyFile(loader, { listingSeller, validateMnemonic, derive }) {
  const recordBytes = loader.bytes();
  const der = Buffer.alloc(PKCS8_ED25519_BYTES);
  let derived = null, keyObject = null, failure = null;
  try {
    derived = await deriveOwned(derive, parseSellerKeyRecord(recordBytes, validateMnemonic).mnemonic);
    if (!derivationShapeValid(derived)) throw new SellerKeyError('seller_key_derivation_failed');
    keyObject = keyObjectFromSeed(derived.ed25519PrivateKey, der);
    const claim = claimOfPublicKey(keyObject);
    if (derived.claim !== claim || claim !== listingSeller) throw new SellerKeyError('seller_key_claim_mismatch');
  } catch (error) {
    failure = error;
  }
  recordBytes.fill(0);
  der.fill(0);
  if (derived?.ed25519PrivateKey instanceof Uint8Array) derived.ed25519PrivateKey.fill(0);
  const cleanedUp = cleanUpDerivation(derived);
  if (failure !== null) throw failure;
  if (!cleanedUp) throw new SellerKeyError('seller_key_derivation_failed', 'cleanup');
  return { keyObject, claim: derived.claim };
}

function hasPrefix(bytes, prefix) {
  return bytes instanceof Uint8Array && bytes.length >= prefix.length && Buffer.from(bytes.buffer, bytes.byteOffset, prefix.length).equals(prefix);
}

// The bytes the wire's own builder gives for `payload`, or a refusal when it rejects the payload.
function wireBytesFor(purpose, text) {
  return refusing((cause) => refusedRole('payload-invalid', cause), () => {
    const payload = JSON.parse(text);
    return { payload, bytes: purpose === 'discovery' ? discoverySigningBytes(payload) : wireEnvelopeSigningBytes(payload) };
  });
}

function assertClosedRefusalBody(body) {
  if (Buffer.byteLength(body) > MAX_REFUSAL_BODY_BYTES) throw refusedRole('refusal-body-too-large');
  const parsed = refusing((cause) => refusedRole('refusal-body-invalid', cause), () => JSON.parse(body));
  const members = isPlainRecord(parsed) ? Object.keys(parsed) : [];
  if (typeof parsed?.error !== 'string' || members.some((name) => name !== 'error' && name !== 'message') || (members.includes('message') && typeof parsed.message !== 'string')) {
    throw refusedRole('refusal-body-invalid');
  }
}

// The one non-final 200 on an effect route. Rebuild the whole delegated answer, including the projection of
// the signed request. Neither extra members nor an alternative encoding may travel under this purpose.
function paymentProgress(payload, body) {
  if (payload.path !== DACS_SELLER_HTTP_PATHS.payments || payload.status !== 200) return false;
  const { request } = JSON.parse(body);
  const { requestId, generation, contextScopeHash, bodyHash, wireBodyHash, expiresAt } = request;
  if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(requestId) || !Number.isSafeInteger(generation) || generation < 0
    || ![contextScopeHash, bodyHash].every((hash) => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash))) return false;
  const { method, path, jobId, buyer, seller, listingPin, agreementHash, nonce, profile } = payload;
  const common = { method, path, jobId, buyer, seller, listingPin, agreementHash, nonce, expiresAt };
  if (wireRequestHash({ ...common, version: '1', kind: 'request', bodyHash: wireBodyHash, profile }) !== payload.requestHash) return false;
  return body === canonicalize({ request: { ...common, route: path, requestId, bodyHash, wireBodyHash, generation, contextScopeHash },
    result: { answer: { status: 'held', reason: 'payment_in_progress' } } });
}

function assertAnswerPurpose(purpose, payload, body) {
  if (payload.bodyHash !== sha256Hex(body)) throw refusedRole('body-mismatch');
  if (purpose === 'payment-progress') {
    if (!refusing(() => refusedRole('not-payment-progress'), () => paymentProgress(payload, body))) throw refusedRole('not-payment-progress');
    return;
  }
  if (purpose === 'read-answer') {
    if (!isReadRoute(payload.path) || payload.status < 200 || payload.status > 299) throw refusedRole('not-a-read-answer');
    return;
  }
  if (payload.status < 400 || payload.status > 599) throw refusedRole('not-a-refusal');
  assertClosedRefusalBody(body);
}

// The `requestId` member of the admitted request bytes, which must be canonical JSON.
function admittedRequestId(requestBytes) {
  const text = strictText(requestBytes);
  const request = refusing((cause) => refusedRole('request-invalid', cause), () => JSON.parse(text));
  if (!isPlainRecord(request) || canonicalize(request) !== text) throw refusedRole('request-invalid');
  return request.requestId;
}

// The one answer signed for the commands path: status 200 and the payment answer to the payments command in the request bytes. It
// names that command's request ID, route, job and body hash and nothing else of it, so the proof fits no other request or purpose.
function assertPaymentAnswer({ requestBytes, jobId, status }, body) {
  const fits = refusing((cause) => refusedRole('not-a-payment-answer', cause), () => {
    const { requestId, bodyHash, body: { route, jobId: commandJob } } = JSON.parse(strictText(requestBytes)), { answer } = JSON.parse(body).result;
    return status === 200 && route === DACS_SELLER_HTTP_PATHS.payments && commandJob === jobId && isPlainRecord(answer)
      && body === canonicalize({ request: { requestId, route, jobId, bodyHash }, result: { answer } });
  });
  if (!fits) throw refusedRole('not-a-payment-answer');
}

// Returns the payload of `text` only when it is the canonical proof this seller owes for the caller's own admitted request,
// stored answer, endpoint, path, status and proof window; a success needs the job and buyer, and a refusal a closed refusal body.
function assertSessionAnswer({ claim, body, evidence }, text) {
  const payload = refusing((cause) => refusedRole('payload-invalid', cause), () => {
    const parsed = JSON.parse(text);
    return hasExactMembers(parsed, SESSION_ANSWER_FIELDS) && canonicalize(parsed) === text ? parsed : null;
  });
  if (payload === null) throw refusedRole('payload-invalid');
  const { version, seller, endpoint, path, requestId, requestHash, status, bodyHash, issuedAt, expiresAt } = payload;
  if (version !== '1' || seller !== claim) throw refusedRole('wrong-binding-or-seller');
  if (!SESSION_ANSWER_PATHS.includes(path) || path !== evidence.path || endpoint !== evidence.endpoint || requestId !== evidence.requestId) throw refusedRole('wrong-request');
  if (requestHash !== sha256Hex(evidence.requestBytes) || admittedRequestId(evidence.requestBytes) !== requestId) throw refusedRole('request-mismatch');
  if (bodyHash !== sha256Hex(body) || status !== evidence.status) throw refusedRole('body-mismatch');
  if (issuedAt !== evidence.issuedAt || expiresAt !== evidence.expiresAt || !Number.isSafeInteger(issuedAt) || !Number.isSafeInteger(expiresAt)
    || issuedAt >= expiresAt || expiresAt - issuedAt > DACS_SELLER_HTTP_LIMITS.maxSignedLifetimeMs) throw refusedRole('proof-window');
  const success = status === 200;
  if (!success && !(Number.isInteger(status) && status >= 400 && status <= 599)) throw refusedRole('status');
  if ((evidence.jobId === null) !== (evidence.buyer === null) || (success && evidence.jobId === null)) throw refusedRole('job');
  if (!success) assertClosedRefusalBody(body);
  if (path === COMMANDS_PATH) assertPaymentAnswer(evidence, body);
  return payload;
}

// Returns the payload of `bytes` only when they are exactly the wire's signing bytes for an answer, refusal or discovery document of
// this seller under this binding, or the session-answer signing bytes assertSessionAnswer admits.
function assertReadOnlyBytes(scope, bytes) {
  const { purpose, binding, claim, body } = scope;
  const discovery = purpose === 'discovery', session = purpose === SESSION_ANSWER;
  const domain = discovery ? DACS_SELLER_HTTP_DOMAINS.discovery : session ? SESSION_ANSWER_DOMAIN : DACS_SELLER_HTTP_DOMAINS.response;
  if (bytes.length > (discovery ? DACS_SELLER_HTTP_LIMITS.maxDiscoveryBytes : DACS_SELLER_HTTP_LIMITS.maxHeaderLength)) throw refusedRole('bytes-too-large');
  const text = strictText(bytes);
  if (!text.startsWith(domain)) throw refusedRole('wrong-domain');
  if (session) return assertSessionAnswer(scope, text.slice(domain.length));
  const { payload, bytes: recomputed } = wireBytesFor(purpose, text.slice(domain.length));
  if (!Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).equals(recomputed)) throw refusedRole('not-the-wire-bytes');
  if (canonicalize(payload.profile) !== canonicalize(binding.profile) || payload.seller !== claim) throw refusedRole('wrong-binding-or-seller');
  if (!discovery) assertAnswerPurpose(purpose, payload, body);
  return payload;
}

// Runs one of the wire's TP-1 checks; its refusal (or the authority reader's own error) becomes a role refusal.
async function wireAuthority(check) {
  try {
    await check();
  } catch (cause) {
    throw refusedRole(fixedCode(cause?.code), cause);
  }
}

// A session answer's evidence, copied: the admitted request bytes (at most the request bound), the expected endpoint, path and
// request ID, the job and buyer it answers for (both null for a refusal with no job), the stored status and the proof window.
function ownedSessionEvidence(evidence) {
  if (!hasExactMembers(evidence, SESSION_EVIDENCE_FIELDS) || !(evidence.requestBytes instanceof Uint8Array)
    || evidence.requestBytes.byteLength > DACS_SELLER_HTTP_LIMITS.maxRequestBodyBytes) throw refusedRole('evidence');
  return Object.freeze({ ...evidence, requestBytes: Uint8Array.from(evidence.requestBytes) });
}

// The request's inputs, read once and copied, after the wire's binding check passes for them.
async function readOnlyScope(request) {
  const { purpose, binding, local, body, live, evidence } = isPlainRecord(request) ? request : {};
  if (!READ_ONLY_PURPOSES.includes(purpose)) throw refusedRole('purpose');
  if (purpose === 'discovery' ? body !== undefined : typeof body !== 'string' || Buffer.byteLength(body) > DACS_SELLER_HTTP_LIMITS.maxResponseBodyBytes) throw refusedRole('body');
  if (purpose === 'payment-progress' && typeof live !== 'function') throw refusedRole('not-live');
  const session = purpose === SESSION_ANSWER;
  if (!session && evidence !== undefined) throw refusedRole('evidence');
  const scope = Object.freeze({ purpose, binding, local: isPlainRecord(local) ? Object.freeze({ ...local }) : local, body, live,
    evidence: session ? ownedSessionEvidence(evidence) : undefined });
  await wireAuthority(() => assertTp1Binding(scope.binding, scope.local));
  return scope;
}

// The wire's signing-time check, read fresh from the reader: this seller's discovery session, the payload's job for its buyer and
// seller, or for a bootstrap answer the evidence's job and buyer. Begin and identity precede job admission, so they check the
// seller's discovery authority; their routes authenticate the buyer's request before staging the answer. A no-job refusal checks
// the connection alone.
function assertSigningAuthority({ purpose, binding, local, evidence }, payload) {
  if (purpose === SESSION_ANSWER) {
    const { jobId, buyer } = evidence;
    if (jobId !== null && (evidence.path === '/dacs/v1/sessions/begin' || evidence.path === '/dacs/v1/sessions/identity')) {
      return wireAuthority(() => assertTp1Authority(binding, local, [payload.seller], DACS_SELLER_DISCOVERY_FORMAT));
    }
    return wireAuthority(() => (jobId === null ? assertTp1Authority(binding, local, [], null) : assertTp1Authority(binding, local, [buyer, payload.seller], jobId)));
  }
  const discovery = purpose === 'discovery';
  return wireAuthority(() => assertTp1Authority(binding, local, discovery ? [payload.seller] : [payload.buyer, payload.seller],
    discovery ? DACS_SELLER_DISCOVERY_FORMAT : payload.jobId));
}

// A discovery document that says ready lets buyers start purchases, and a session success lets a buyer start a session, so each
// signs only while the kit operation guard admits.
const needsAdmission = ({ purpose }, payload) => purpose === 'payment-progress' || (purpose === 'discovery' && payload.ready !== false) || (purpose === SESSION_ANSWER && payload.status === 200);
const assertReadyAdmitted = (scope, payload) => { if (needsAdmission(scope, payload)) assertKitOperationAdmitted('sellerKey.readOnlyAnswerSigner'); };

// A caller's `live`, when given, answers whether its signature is still wanted: a throw or any answer but `true` refuses.
function assertCallerLive({ live }) {
  if (live === undefined) return;
  let answer;
  try { answer = live(); } catch (cause) { throw refusedRole('not-live', cause); }
  if (answer !== true) throw refusedRole('not-live');
}

// The three signing roles over one key object. `close()` drops the key, after which every role refuses.
function createSigningRoles(keyObject, claim) {
  let key = keyObject;
  const requireOpen = () => { if (key === null) throw new SellerKeyError('seller_key_closed'); };
  const signBytes = (bytes) => signEd25519(null, bytes, key);
  return Object.freeze({
    claim,
    sign(bytes) {
      requireOpen();
      assertKitOperationAdmitted('sellerKey.sign');
      if (!(bytes instanceof Uint8Array)) throw new TypeError('sign takes bytes');
      return signBytes(bytes);
    },
    async readOnlyAnswerSigner(request) {
      requireOpen();
      const scope = { ...(await readOnlyScope(request)), claim };
      requireOpen(); // custody may have closed while the binding check was pending
      let used = false;
      return Object.freeze({
        claim,
        // Async (always await it), single-use: it signs its own copy of `bytes` only after the signing-time authority check for their job or discovery scope.
        async sign(bytes) {
          requireOpen();
          if (used) throw refusedRole('single-use');
          used = true;
          if (!(bytes instanceof Uint8Array)) throw refusedRole('not-bytes');
          const owned = Uint8Array.from(bytes);
          const payload = assertReadOnlyBytes(scope, owned);
          assertReadyAdmitted(scope, payload);
          await assertSigningAuthority(scope, payload);
          requireOpen(); // custody may have closed while the authority check was pending
          assertReadyAdmitted(scope, payload); // and the guard may have re-held
          assertCallerLive(scope); // and the caller may no longer want this signature
          return signBytes(owned); // no await between the three rechecks and the signature
        },
      });
    },
    integritySigner: Object.freeze({
      claim,
      sign(bytes) {
        requireOpen();
        if (!hasPrefix(bytes, JOURNAL_DOMAIN_BYTES)) throw refusedRole('journal-domain');
        return signBytes(bytes);
      },
    }),
    close() { key = null; },
  });
}

// A diagnostic is a fixed code and nonsecret context; while the loader is live each value passes through its redact (K10 Logging).
function reportFailure(log, failure, loader) {
  const entry = { code: failure.code, ...(failure.details === undefined ? {} : { details: failure.details }) };
  const live = loader !== null && !loader.destroyed;
  try {
    log(live ? Object.fromEntries(Object.entries(entry).map(([name, value]) => [name, loader.redact(value)])) : entry);
  } catch {
    // A failing log sink never replaces the custody failure being reported.
  }
}

/**
 * Opens the seller key: runtime floor, `keyFormat`, location in the private `dataDirectory`, `loadDacsSecretV1`,
 * closed-record parse with `validateMnemonic`, `derive(mnemonic)` (which hands over `{ claim, ed25519PrivateKey,
 * cleanup }`), then `claim === listingSeller`. Returns `{ claim, sign(bytes), readOnlyAnswerSigner(request), integritySigner, close() }`;
 * `readOnlyAnswerSigner` returns a Promise of `{ claim, sign(bytes) }` whose `sign` returns a Promise of the signature: await both.
 * A request may carry `live`, which the role calls right before it signs; a throw or any answer but `true` refuses `not-live`.
 * Purpose `session-answer` alone takes `evidence` `{ requestBytes, endpoint, path, requestId, jobId, buyer, status, issuedAt, expiresAt }`
 * and signs only `SESSION_ANSWER_DOMAIN` plus the canonical ten-member proof of exactly that request, answer body and window; for
 * the commands path only when the request is a payments command and the body its payment answer.
 * Throws TypeError without the three functions, else SellerKeyError, whose fixed code and nonsecret details alone go to
 * `log`. The roles throw `seller_key_closed` after close() and `seller_key_role_refused` outside their purpose.
 */
export async function openSellerKey({ filePath, dataDirectory, keyFormat, listingSeller, validateMnemonic, derive, log = () => {} }) {
  if (typeof validateMnemonic !== 'function' || typeof derive !== 'function' || typeof log !== 'function') throw new TypeError('openSellerKey needs validateMnemonic, derive and log functions');
  let loader = null;
  try {
    if (!runtimeSupported(process.version)) throw new SellerKeyError('runtime_unsupported', process.version);
    if (keyFormat !== SELLER_KEY_FORMAT) throw new SellerKeyError('seller_key_format_invalid');
    assertKeyLocation(filePath, dataDirectory);
    loader = await loadKeyFile(filePath);
    const { keyObject, claim } = await keyFromKeyFile(loader, { listingSeller, validateMnemonic, derive });
    return createSigningRoles(keyObject, claim);
  } catch (error) {
    if (error instanceof SellerKeyError) reportFailure(log, error, loader);
    throw error;
  } finally {
    loader?.destroy();
  }
}
