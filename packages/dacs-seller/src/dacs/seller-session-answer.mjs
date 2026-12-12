// The signed answer of a seller session route (begin, bootstrap or identity). Once the delegated session store has committed a
// route's answer row with its exact status and body, completeSessionAnswer signs that answer with the seller key's read-only role and
// records the proof header in the same row, so a later read of the request ID replays the status, body and header byte for byte.
// Nothing here writes HTTP, mints a capability or advances a session generation.
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_LIMITS } from '@kynesyslabs/dacs/wire';
import { SESSION_ANSWER_DOMAIN } from '../seller-key.mjs';
import { SellerTransportError } from './seller-transport-auth.mjs';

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

/**
 * Completes the answer row of one admitted session request and returns the frozen `{ status, bodyBytes, proofHeader }` to write.
 * `store` is the delegated session store (`sellerSessionStore(internals)`), `internals` and `lease` the custody's handle and host
 * lease, and `path`, `requestId` and `requestBytes` the admitted request; `wire`, `publicEndpoint` and `now` are signSessionAnswer's.
 * A completed row returns its stored answer with no signature and no write. An answer-pending row is signed, then completed in one
 * transaction at the revision read; when another completion of the request ID landed first, its stored answer is returned.
 * Throws a SellerTransportError: `seller_session_answer_unavailable` (503) for no row, a reserved row, a refused signature, a lost
 * lease, a stopped host or a failed write, with the row left answer-pending; `seller_session_request_conflict` (409) when the
 * request's hash, ID or path differs from the row's; `seller_session_row_invalid` from the store, unchanged, for a row that fails
 * its checks, including an identity answer whose sealed body does not open.
 */
export async function completeSessionAnswer({ internals, store, lease, wire, publicEndpoint, path, requestId, requestBytes, now }) {
  const seller = wire.signer.claim;
  const row = storeCall(() => store.readAnswerRow({ seller, requestId, lease }));
  if (row === null || row.state === 'reserved') unavailable();
  if (!(requestBytes instanceof Uint8Array) || sha256Hex(requestBytes) !== row.bodyHash || row.request.requestId !== requestId || row.request.path !== path) conflict();
  if (row.state === 'completed') return Object.freeze({ status: row.status, bodyBytes: row.bodyBytes, proofHeader: row.proofHeader });
  let proofHeader;
  try {
    proofHeader = await signSessionAnswer({ wire, publicEndpoint, path, requestId, requestBytes, status: row.status, bodyBytes: row.bodyBytes,
      jobId: row.request.jobId, buyer: row.request.buyer, now });
  } catch (cause) {
    unavailable(cause);
  }
  if (wire.stopped?.() === true) unavailable();
  return storeCall(() => internals.transaction((tx) => store.completeAnswerRow({ tx, seller, requestId, expectedRevision: row.revision, proofHeader, lease })));
}
