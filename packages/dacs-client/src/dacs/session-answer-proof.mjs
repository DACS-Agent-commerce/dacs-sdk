import { capture } from '@kynesyslabs/dacs/ingress/v1';
// The buyer's check of a seller session route's answer (`x-dacs-session-answer`): a proof the seller's identity key signs over the
// exact request the buyer sent and the exact status and body it got back. The seller claim and endpoint come from the buyer's
// already verified Listing, never from the header; nothing from an answer is kept until it passes.
import { admitRawJson, canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { assertNewText } from '../util/combining.mjs';
import { DACS_SELLER_HTTP_LIMITS, TP1_PROFILE_REVISION } from '@kynesyslabs/dacs/wire';
import { addressForClaim, verifyDemosSignature } from '../signatures.mjs';

const SESSION_ANSWER_DOMAIN = 'dacs-session-answer:v1:';
const PROOF_MEMBERS = ['bodyHash', 'endpoint', 'expiresAt', 'issuedAt', 'path', 'requestHash', 'requestId', 'seller', 'signature', 'status', 'version'];
// An Ed25519 signature in canonical unpadded base64url: 86 characters that decode to 64 bytes and encode back the same.
const SIGNATURE = /^[A-Za-z0-9_-]{86}$/;

const refused = () => { throw Object.assign(new Error('the seller session answer is not valid'), { code: 'seller_session_answer_invalid' }); };
const isBytes = (value, limit) => value instanceof Uint8Array && value.byteLength <= limit;
const isPlainRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// The proof in `header` when it is one string within the header bound holding canonical JSON of exactly the proof members.
function parsedProof(header, strict) {
  if (typeof header !== 'string' || Buffer.byteLength(header, 'utf8') > DACS_SELLER_HTTP_LIMITS.maxHeaderLength) refused();
  let proof = null;
  try {
    const parsed = strict ? admitRawJson(Buffer.from(header, 'utf8'), { maxBytes: DACS_SELLER_HTTP_LIMITS.maxHeaderLength }) : JSON.parse(header);
    assertNewText(parsed);
    if (isPlainRecord(parsed) && Object.keys(parsed).sort().join() === PROOF_MEMBERS.join() && canonicalize(parsed) === header) proof = parsed;
  } catch { /* refused below */ }
  return proof ?? refused();
}

// True when the buyer clock `at` is inside the proof's window: issued at most the clock skew after `at`, not yet past its expiry
// plus that skew, and signed for at most the wire's signed lifetime.
function inWindow({ issuedAt, expiresAt }, at) {
  const { maxClockSkewMs, maxSignedLifetimeMs } = DACS_SELLER_HTTP_LIMITS;
  return [issuedAt, expiresAt, at].every(Number.isSafeInteger) && issuedAt < expiresAt && expiresAt - issuedAt <= maxSignedLifetimeMs
    && at >= issuedAt - maxClockSkewMs && at < expiresAt + maxClockSkewMs;
}

const isCanonicalSignature = (signature) => SIGNATURE.test(signature) && Buffer.from(signature, 'base64url').toString('base64url') === signature;

/**
 * Checks a session route answer before the buyer keeps anything from it. `header` is the `x-dacs-session-answer` value, `status`
 * and `bodyBytes` the answer as received, `requestBytes`, `requestId` and `path` the exact request sent, `endpoint` and `seller`
 * the pinned Listing endpoint and seller claim, and `now()` the buyer clock. Returns `{ bodyBytes }`, an owned copy of the body.
 * Throws an Error of code `seller_session_answer_invalid`, naming no header or body, for a missing, repeated, oversized or
 * noncanonical header, a missing, extra or changed member, a request or body that does not match its hash, a proof outside its
 * window, or a signature that is not the seller key's canonical base64url signature over the signed members.
 * With `twoSided` the exact JSON is also checked, and one captured copy is hashed and returned. The caller passes the
 * kind of its saved order; without it the wire revision decides.
 */
export function verifySessionAnswer({ header, status, bodyBytes, requestBytes, requestId, path, endpoint, seller, now, twoSided: strict = TP1_PROFILE_REVISION !== 'TP-1' }) {
  const limit = DACS_SELLER_HTTP_LIMITS.maxResponseBodyBytes;
  const taken = strict ? capture(bodyBytes, { maxBytes: limit }) : null;
  if ((strict ? !taken.ok : !isBytes(bodyBytes, limit)) || !isBytes(requestBytes, DACS_SELLER_HTTP_LIMITS.maxRequestBodyBytes)) refused();
  const { signature, ...signed } = parsedProof(header, strict);
  if (signed.version !== '1' || signed.seller !== seller || signed.endpoint !== endpoint || signed.path !== path || signed.requestId !== requestId) refused();
  if (signed.requestHash !== sha256Hex(requestBytes) || signed.status !== status || signed.bodyHash !== (strict ? taken.value.originalHash : sha256Hex(bodyBytes))) refused();
  if (!inWindow(signed, now())) refused();
  if (typeof signature !== 'string' || !isCanonicalSignature(signature)) refused();
  let address = null;
  try { address = addressForClaim(seller); } catch { refused(); }
  if (!verifyDemosSignature({ address, message: SESSION_ANSWER_DOMAIN + canonicalize(signed), signature })) refused();
  return Object.freeze({ bodyBytes: strict ? taken.value.original() : Uint8Array.from(bodyBytes) });
}
