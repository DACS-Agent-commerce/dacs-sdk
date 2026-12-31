// The signed answer of a seller session route (begin, bootstrap or identity). Once the delegated session store has committed a
// route's answer row with its exact status and body, completeSessionAnswer signs that answer with the seller key's read-only role and
// records the first proof header in the same row. Only a saved two-sided purchase renews that proof on replay.
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_LIMITS, DACS_SELLER_SESSION_PATHS } from '@kynesyslabs/dacs/wire';
import { SESSION_ANSWER_DOMAIN } from '../seller-key.mjs';
import { twoSidedChallenge } from './seller-challenge-ledger.mjs';
import { SellerTransportError } from './seller-transport-auth.mjs';
import { twoSidedProfile } from './session-admission.mjs';

const ROW_INVALID = 'seller_session_row_invalid';
const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const unavailable = (cause) => { throw new SellerTransportError('seller_session_answer_unavailable', 503, cause === undefined ? undefined : { cause }); };
const conflict = () => { throw new SellerTransportError('seller_session_request_conflict', 409); };
// The text of `bytes`, which must be strict UTF-8 of at most `limit` bytes that encodes back to the same bytes.
function exactText(bytes, limit) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > limit) throw new TypeError('a session answer takes bytes within their bound');
  const text = STRICT_UTF8.decode(bytes);
  if (!Buffer.from(text, 'utf8').equals(bytes)) throw new TypeError('a session answer takes bytes that encode back exactly');
  return text;
}
const isCanonicalJson = (text) => { try { return canonicalize(JSON.parse(text)) === text; } catch { return false; } };

/**
 * Signs the answer to one admitted session request. `requestBytes` are the exact canonical request bytes the route admitted,
 * `status` and `bodyBytes` the stored answer, `publicEndpoint` the host's Listing-pinned endpoint, `jobId` and `buyer` the job the
 * answer is for (both null for a refusal that names none) and `now()` the seller clock. The proof is valid from `now()` for the
 * wire's signed lifetime. Returns the `x-dacs-session-answer` header value: canonical JSON of the ten signed members and
 * `signature`, the seller key's base64url Ed25519 signature over SESSION_ANSWER_DOMAIN and their canonical JSON. Throws a
 * TypeError for bytes out of bound, not strict UTF-8 or not canonical, and the read-only role's refusal when it does not sign.
 */
export async function signSessionAnswer({ wire, publicEndpoint, path, requestId, requestBytes, status, bodyBytes, jobId, buyer, now }) {
  const requestText = exactText(requestBytes, DACS_SELLER_HTTP_LIMITS.maxRequestBodyBytes);
  if (!isCanonicalJson(requestText)) throw new TypeError('a session answer takes canonical request bytes');
  const bodyText = exactText(bodyBytes, DACS_SELLER_HTTP_LIMITS.maxResponseBodyBytes);
  const issuedAt = now(), expiresAt = issuedAt + DACS_SELLER_HTTP_LIMITS.maxSignedLifetimeMs;
  const signed = { version: '1', seller: wire.signer.claim, endpoint: publicEndpoint, path, requestId, requestHash: sha256Hex(requestBytes), status,
    bodyHash: sha256Hex(bodyBytes), issuedAt, expiresAt };
  const evidence = { requestBytes, endpoint: publicEndpoint, path, requestId, jobId, buyer, status, issuedAt, expiresAt };
  const signer = await wire.readSigner('session-answer', bodyText, undefined, evidence);
  const signature = await signer.sign(Buffer.from(SESSION_ANSWER_DOMAIN + canonicalize(signed), 'utf8'));
  return canonicalize({ ...signed, signature: Buffer.from(signature).toString('base64url') });
}

// Runs one store call; `seller_session_row_invalid` passes through unchanged and any other failure is an unavailable answer.
function storeCall(run) {
  try {
    return run();
  } catch (cause) {
    if (cause?.code === ROW_INVALID) throw cause;
    return unavailable(cause);
  }
}

// A refusal's public request projection can omit the job. Use the actual answer's
// job in both cases. Before admission there is no purchase profile to renew under,
// but the job's challenge already tells whether the start is two-sided.
function answerRules(db, seller, requestId) {
  const { jobId, profile } = db.prepare(`SELECT a.jobId, p.profile FROM seller_delegated_answers a
    LEFT JOIN kit_purchase_profiles p ON p.job = a.jobId WHERE a.seller = ? AND a.requestId = ?`).get(seller, requestId);
  if (profile === null) return { renew: false, checked: jobId !== null && twoSidedChallenge(db, jobId) };
  const saved = JSON.parse(profile);
  if (!saved || canonicalize(saved) !== profile) unavailable();
  const renew = twoSidedProfile(saved);
  return { renew, checked: renew };
}

/**
 * Completes or replays one admitted session answer and returns the frozen `{ status, bodyBytes, proofHeader }` to write.
 * `store` is the delegated session store (`sellerSessionStore(internals)`), `internals` and `lease` the custody's handle and host
 * lease, and `path`, `requestId` and `requestBytes` the admitted request; `wire`, `publicEndpoint` and `now` are signSessionAnswer's.
 * The row read checks the lease. Ordinary repeats return the committed proof. For a two-sided host (`twoSided`) or start, the
 * saved scope and permission are checked before and after signing; an ordinary answer is signed and replayed without that check.
 * Then the host and lease are checked. Only a two-sided caller returns its own proof in a race.
 * Missing or reserved rows, refused signatures, a lost lease, a stopped host or a failed write leave the row untouched and throw
 * `seller_session_answer_unavailable` (503). A different request hash, ID or path throws `seller_session_request_conflict` (409).
 * A failed row check, including a sealed identity body that does not open, passes through as `seller_session_row_invalid`.
 */
export async function completeSessionAnswer({ internals, store, lease, wire, publicEndpoint, path, requestId, requestBytes, now, twoSided = false }) {
  const seller = wire.signer.claim;
  const row = storeCall(() => store.readAnswerRow({ seller, requestId, lease }));
  if (row === null || row.state === 'reserved') unavailable();
  if (!(requestBytes instanceof Uint8Array) || sha256Hex(requestBytes) !== row.bodyHash || row.request.requestId !== requestId || row.request.path !== path) conflict();
  const checkTime = () => {
    const { scopeExpiresAt, permissionExpiresAt } = row, time = storeCall(now);
    if (![scopeExpiresAt, permissionExpiresAt, time].every(Number.isSafeInteger) || scopeExpiresAt <= 0 || permissionExpiresAt <= 0 || time < 0) unavailable();
    if (time < Math.min(scopeExpiresAt, permissionExpiresAt)) return time;
    if (path === DACS_SELLER_SESSION_PATHS.begin) throw new SellerTransportError('seller_session_request_invalid', 400);
    throw new SellerTransportError(permissionExpiresAt <= scopeExpiresAt ? 'peer_delegation_expired' : 'seller_session_expired', 408);
  };
  const { renew, checked } = storeCall(() => answerRules(internals.db, seller, requestId)), strict = twoSided || checked;
  const issuedAt = strict ? checkTime() : null;
  if (row.state === 'completed' && !renew) {
    return Object.freeze({ status: row.status, bodyBytes: row.bodyBytes, proofHeader: row.proofHeader });
  }
  let proofHeader;
  try {
    proofHeader = await signSessionAnswer({ wire, publicEndpoint, path, requestId, requestBytes, status: row.status, bodyBytes: row.bodyBytes,
      jobId: row.request.jobId, buyer: row.request.buyer, now: strict ? () => issuedAt : now });
  } catch (cause) {
    unavailable(cause);
  }
  if (strict) checkTime();
  if (wire.stopped?.() === true) unavailable();
  if (row.state === 'completed') {
    storeCall(() => internals.assertLease(lease));
    return Object.freeze({ status: row.status, bodyBytes: row.bodyBytes, proofHeader });
  }
  const completed = storeCall(() => internals.transaction((tx) => store.completeAnswerRow({ tx, seller, requestId, expectedRevision: row.revision, proofHeader, lease })));
  return renew ? Object.freeze({ status: completed.status, bodyBytes: completed.bodyBytes, proofHeader }) : completed;
}
