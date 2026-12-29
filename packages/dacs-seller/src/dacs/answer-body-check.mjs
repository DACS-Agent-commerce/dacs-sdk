// What a read-only answer signature is given for: the body of a read answer, of a refusal, of the final refusal of a delegated command
// and of the answer that a payment is in progress, each under its own purpose. The seller key (seller-key.mjs) runs this check on
// every such answer before it signs. Every refusal is thrown as `refused(reason, cause)`, the error the caller makes for it.
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, isReadRoute, wireRequestHash } from '@kynesyslabs/dacs/wire';
import { isFinalRefusalText } from './final-command-refusal.mjs';

const MAX_REFUSAL_BODY_BYTES = 4096;
const isPlainRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
// Whether `check()` answers true; a throw answers false.
const holds = (check) => { try { return check() === true; } catch { return false; } };

/** Throws unless `body` is a closed refusal body: the JSON text of `{ error, message? }`, both strings, of at most 4096 bytes. */
export function assertClosedRefusalBody(body, refused) {
  if (Buffer.byteLength(body) > MAX_REFUSAL_BODY_BYTES) throw refused('refusal-body-too-large');
  let parsed;
  try { parsed = JSON.parse(body); } catch (cause) { throw refused('refusal-body-invalid', cause); }
  const members = isPlainRecord(parsed) ? Object.keys(parsed) : [];
  if (typeof parsed?.error !== 'string' || members.some((name) => name !== 'error' && name !== 'message') || (members.includes('message') && typeof parsed.message !== 'string')) {
    throw refused('refusal-body-invalid');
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

/**
 * Throws unless `body` may be signed for `purpose` in the answer `payload`, which must carry the body's hash. A `refusal` is a closed
 * refusal body with status 400 to 599, whatever the route; so a delegated command's answer, which carries its request beside its result,
 * is none. A `delegated-refusal` is the final refusal of the command `payload` answers, under the `capabilityDigest` and with the
 * `contextScopeHash` that `evidence` names; `payment-progress` the fixed answer that a payment is in progress; and a `read-answer` a 2xx answer on a read route.
 */
export function assertAnswerPurpose({ purpose, body, evidence }, payload, refused) {
  if (payload.bodyHash !== sha256Hex(body)) throw refused('body-mismatch');
  if (purpose === 'delegated-refusal') {
    // The final refusal of a delegated command, rebuilt from its signed request; its answer is a closed refusal body too.
    if (!holds(() => isFinalRefusalText(payload, body, evidence))) throw refused('not-a-final-refusal');
    assertClosedRefusalBody(canonicalize(JSON.parse(body).result.answer), refused);
    return;
  }
  if (purpose === 'payment-progress') {
    if (!holds(() => paymentProgress(payload, body))) throw refused('not-payment-progress');
    return;
  }
  if (purpose === 'read-answer') {
    if (!isReadRoute(payload.path) || payload.status < 200 || payload.status > 299) throw refused('not-a-read-answer');
    return;
  }
  if (payload.status < 400 || payload.status > 599) throw refused('not-a-refusal');
  assertClosedRefusalBody(body, refused);
}
