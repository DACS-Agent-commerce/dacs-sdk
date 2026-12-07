// The buyer's commands to a delegated seller (protocol-purchases.mjs, the delegated command adapter): the command body sent
// under the seller's scoped capability, what the buyer expects of the seller's derived request, and the handoff entry the
// purchase row keeps per request ID. An entry is saved 'pending' with the exact body before the body is sent, and becomes
// 'answered' when the seller's authenticated answer is saved on it.
import { canonicalize, identityBundleHash, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_LIMITS, DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { OperationError } from '../client-errors.mjs';
import { isRecord } from './chain.mjs';

/** The most UTF-16 code units of stored strings one purchase row keeps in its handoff entries: 64 MiB. */
const HANDOFF_STRINGS_MAX = 64 * 1024 * 1024;
/** What an entry without an answer counts for it: the longest seller response, which the saved answer text never exceeds. */
const ANSWER_RESERVE = DACS_SELLER_HTTP_LIMITS.maxResponseBodyBytes;

const entryLength = (entry) => entry.bodyB64.length + (entry.answer === undefined ? ANSWER_RESERVE : canonicalize(entry.answer).length);

/**
 * The command for `route` with `payload` under request ID `requestId`, from the purchase protocol state `p`: the saved
 * capability token, the begin scope with `route` (its expiry and its null Agreement hash unchanged), the saved wallet delegation,
 * and `bodyHash`, the SHA-256 of the canonical command without `bodyHash`.
 */
export function delegatedCommandBody(p, requestId, route, payload) {
  const { payload: delegationPayload, signature } = p.sessionDelegation, scope = { ...p.sessionBegin.scope, route };
  const unhashed = { capability: p.sessionCommandCapability.token, requestId, scope, delegation: { payload: delegationPayload, signature }, body: { route, jobId: scope.jobId, payload } };
  return { ...unhashed, bodyHash: sha256Hex(canonicalize(unhashed)) };
}

/**
 * What the buyer expects of the seller's answer to command `body` on protocol state `p`: the saved wallet delegation and the
 * fifteen members of the derived request, the seller-derived ones null. On the context route it also names the Agreement hash the
 * seller signs there: the hash of the begin challenge scope with the buyer's identity bundle hash added.
 */
export function commandExpectation(p, body) {
  const { scope, body: { route } } = body;
  const contextAgreementHash = route === DACS_SELLER_HTTP_PATHS.context ? sha256Hex(canonicalize({ ...p.challengeScope, buyerBundleHash: identityBundleHash(p.buyerBundle) })) : undefined;
  return { delegation: body.delegation, ...(contextAgreementHash ? { contextAgreementHash } : {}),
    request: { requestId: body.requestId, method: 'POST', path: route, route, bodyHash: body.bodyHash, wireBodyHash: null, jobId: scope.jobId, buyer: scope.buyer, seller: scope.seller,
      listingPin: scope.listingPin, contextScopeHash: scope.contextScopeHash, agreementHash: scope.agreementHash, nonce: null, expiresAt: null, generation: p.sessionCommandCapability.generation } };
}

/**
 * The 'pending' handoff entry of command `body`, admitted on protocol state `p`: the stored strings of every entry, each
 * unanswered one counting the answer reserve, stay within 64 MiB with this one added. `capabilityRef` names the token by its
 * hash. Throws seller_request_limit when the total would pass the bound.
 */
export function pendingHandoffEntry(p, body) {
  const bodyB64 = Buffer.from(canonicalize(body)).toString('base64url');
  const total = Object.values(p.delegatedCommandHandoffs ?? {}).reduce((sum, entry) => sum + entryLength(entry), entryLength({ bodyB64 }));
  if (total > HANDOFF_STRINGS_MAX) throw new OperationError('seller_request_limit', 'the purchase has used up the space kept for seller command records; nothing was sent');
  const { scope: { jobId, buyer, seller }, body: { route } } = body;
  return { jobId, buyer, seller, route, bodyHash: body.bodyHash, wireBodyHash: null, bodyB64, capabilityRef: sha256Hex(body.capability), stage: 'pending' };
}

/**
 * `entry` answered: the verified derived `request` and the seller's authenticated success `bodyBytes`, kept as `{request,
 * result: {answer}}`. Throws seller_command_answer_invalid when the bytes are not a JSON object with a result answer.
 */
export function answeredHandoffEntry(entry, request, bodyBytes) {
  let outer = null;
  try { outer = JSON.parse(Buffer.from(bodyBytes).toString('utf8')); } catch { /* refused below */ }
  if (!isRecord(outer?.result) || !Object.hasOwn(outer.result, 'answer')) throw new OperationError('seller_command_answer_invalid', 'the seller command answer does not match the saved command');
  const kept = { ...request, listingPin: { ...request.listingPin } };
  return { ...entry, request: kept, wireBodyHash: kept.wireBodyHash, answer: { request: outer.request, result: { answer: outer.result.answer } }, stage: 'answered' };
}
