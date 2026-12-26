// The refusals of a delegated command that are final, and the one text such a refusal is signed in. A refusal is final only when it
// follows from the body of a signed proposal alone: that body is refused at any time and under any request, and the refused request
// wrote and paid nothing. After any other refusal the same proposal may still be accepted, or its outcome is unknown (a wait, a stop,
// a failed read, a clock, the seller's settings or records, a later step of the purchase): it is answered unsigned and stays open.
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, wireRequestHash } from '@kynesyslabs/dacs/wire';

const FINAL_REFUSALS = new Set(['409 peer_job_mismatch', '409 peer_proposal_mismatch', '422 peer_proposal_invalid', '422 buyer_bundle_invalid', '422 buyer_bundle_unauthenticated']);
const NONCE_DOMAIN = 'dacs-delegated-command-nonce:v1:';
const isHash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

/** The nonce of a command's internal request, derived from the command: another request ID, body, capability or generation gives another. */
export const commandNonce = ({ capabilityDigest, requestId, bodyHash, generation }) => (
  Buffer.from(sha256Hex(NONCE_DOMAIN + canonicalize({ capabilityDigest, requestId, bodyHash, generation })), 'hex').toString('base64url'));

/** Whether the Base answer `answer` with `status` on `route` is a final refusal. */
export const isFinalRefusal = (route, status, answer) => route === DACS_SELLER_HTTP_PATHS.proposals && FINAL_REFUSALS.has(`${status} ${answer?.error}`);

/**
 * Whether `body` is, byte for byte, the final refusal of the command whose signed request the answer `payload` names: the canonical
 * `{ request, result: { answer: { error, message? } } }`, rebuilt from that request. The request hash binds its route, job, parties,
 * Listing, Agreement, expiry and profile; the nonce binds its request ID, body and generation under the capability `capabilityDigest`
 * names. Neither binds the request's context scope hash, so it is the caller's `contextScopeHash`, the one the seller holds for the
 * command. A refused proposal binds no Agreement, so the request names none. May throw for a body of another shape.
 */
export function isFinalRefusalText(payload, body, { capabilityDigest, contextScopeHash }) {
  const { request, result: { answer: { error, message } } } = JSON.parse(body);
  const { requestId, generation, bodyHash, wireBodyHash, expiresAt } = request;
  const { method, path, jobId, buyer, seller, listingPin, agreementHash, nonce, profile } = payload;
  const common = { method, path, jobId, buyer, seller, listingPin, nonce, expiresAt };
  return isFinalRefusal(path, payload.status, { error }) && isHash(contextScopeHash) && nonce === commandNonce({ capabilityDigest, requestId, bodyHash, generation })
    && wireRequestHash({ ...common, version: '1', kind: 'request', agreementHash, bodyHash: wireBodyHash, profile }) === payload.requestHash
    && body === canonicalize({ request: { ...common, route: path, requestId, bodyHash, wireBodyHash, generation, contextScopeHash, agreementHash: null },
      result: { answer: { error, ...(message === undefined ? {} : { message }) } } });
}
