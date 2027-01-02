// The buyer's commands to a delegated seller (protocol-purchases.mjs, the delegated command adapter): the command body sent
// under the seller's scoped capability, what the buyer expects of the seller's derived request, and the handoff entry the
// purchase row keeps per request ID. An entry is saved 'pending' with the exact body before the body is sent, and becomes
// 'answered' when the seller's authenticated answer, or its authenticated refusal, is saved on it.
import { canonicalize, identityBundleHash, sha256Hex } from '@kynesyslabs/dacs';
import { capture, peerCode, peerRefusalText } from '@kynesyslabs/dacs/ingress/v1';
import { DACS_SELLER_HTTP_LIMITS, DACS_SELLER_HTTP_PATHS, WireError } from '@kynesyslabs/dacs/wire';
import { OperationError } from '../client-errors.mjs';
import { isRecord } from './chain.mjs';
import { EXPLICIT_RESUME_REQUIRED, sellerFailureCause } from './seller-http.mjs';
import { classifySellerAnswer } from './seller-response-class.mjs';
import { admitNewSessionRequest, sessionRequestKey } from './seller-session-records.mjs';

/** The most UTF-16 code units of stored strings one purchase row keeps in its handoff entries: 64 MiB. */
const HANDOFF_STRINGS_MAX = 64 * 1024 * 1024;
/** What an entry without an answer counts for it: the longest seller response, which the saved answer text never exceeds. */
const ANSWER_RESERVE = DACS_SELLER_HTTP_LIMITS.maxResponseBodyBytes;
/** What a resume entry's own members (its scope, links, mark and readback) count for it at most. */
const RESUME_MEMBERS_RESERVE = 4096;

const entryLength = (entry) => entry.bodyB64.length + (entry.answer === undefined ? ANSWER_RESERVE : canonicalize(entry.answer).length);
const handoffLimit = () => new OperationError('seller_request_limit', 'the purchase has used up the space kept for seller command records; nothing was sent');

/**
 * The command for `route` with `payload` under request ID `requestId`, from the purchase protocol state `p`: the saved
 * capability token, the begin scope with `route` and `agreementHash` (its expiry unchanged), the saved wallet delegation, and
 * `bodyHash`, the SHA-256 of the canonical command without `bodyHash`. `agreementHash` defaults to the saved Agreement binding's
 * hash, or null before the seller bound one.
 */
export function delegatedCommandBody(p, requestId, route, payload, agreementHash = p.agreementBinding?.agreementHash ?? null) {
  const { payload: delegationPayload, signature } = p.sessionDelegation, scope = { ...p.sessionBegin.scope, route, agreementHash };
  const unhashed = { capability: p.sessionCommandCapability.token, requestId, scope, delegation: { payload: delegationPayload, signature }, body: { route, jobId: scope.jobId, payload } };
  return { ...unhashed, bodyHash: sha256Hex(canonicalize(unhashed)) };
}

/** The routes on which the seller signs the planned Agreement's hash before it bound one: the proposal and the state read. */
const PLANNED_HASH_ROUTES = new Set([DACS_SELLER_HTTP_PATHS.proposals, DACS_SELLER_HTTP_PATHS.state]);

/**
 * What the buyer expects of the seller's answer to command `body` on protocol state `p`: the saved wallet delegation and the
 * fifteen members of the derived request, the seller-derived ones null. On the context and entry routes it also names the Agreement hash the
 * seller signs there: the hash of the begin challenge scope with the buyer's identity bundle hash added. A proposal or state read
 * sent before the seller bound an Agreement names the planned Agreement's hash `h` as `[null, h]`: the answer may have bound `h` or
 * nothing, and the seller signs `h`.
 */
export function commandExpectation(p, body) {
  const { scope, body: { route } } = body;
  const contextAgreementHash = [DACS_SELLER_HTTP_PATHS.context, DACS_SELLER_HTTP_PATHS.entry].includes(route) ? sha256Hex(canonicalize({ ...p.challengeScope, buyerBundleHash: identityBundleHash(p.buyerBundle) })) : undefined;
  const agreementHash = PLANNED_HASH_ROUTES.has(route) && scope.agreementHash === null && p.planned ? [null, p.planned.plan.agreementHash] : scope.agreementHash;
  return { delegation: body.delegation, ...(contextAgreementHash ? { contextAgreementHash } : {}),
    request: { requestId: body.requestId, method: 'POST', path: route, route, bodyHash: body.bodyHash, wireBodyHash: null, jobId: scope.jobId, buyer: scope.buyer, seller: scope.seller,
      listingPin: scope.listingPin, contextScopeHash: scope.contextScopeHash, agreementHash, nonce: null, expiresAt: null, generation: p.sessionCommandCapability.generation } };
}

/**
 * The 'pending' handoff entry of command `body`, admitted on protocol state `p`: the stored strings of every entry, each
 * unanswered one counting the answer reserve, stay within 64 MiB with this one added. `capabilityRef` names the token by its
 * hash. Throws seller_request_limit when the total would pass the bound.
 */
export function pendingHandoffEntry(p, body) {
  const bodyB64 = Buffer.from(canonicalize(body)).toString('base64url');
  const total = Object.values(p.delegatedCommandHandoffs ?? {}).reduce((sum, entry) => sum + entryLength(entry), entryLength({ bodyB64 }));
  if (total > HANDOFF_STRINGS_MAX) throw handoffLimit();
  const { scope: { jobId, buyer, seller }, body: { route } } = body;
  return { jobId, buyer, seller, route, bodyHash: body.bodyHash, wireBodyHash: null, bodyB64, capabilityRef: sha256Hex(body.capability), stage: 'pending' };
}

/**
 * Checks, before a buyer's explicit resume saves or sends anything on protocol state `p`, that both its commands fit: the state
 * read `stateBody` (null when its entry is already saved) and the payment resume `resumeBody`, each a new session request record
 * and a new handoff entry, the resume entry counting its own members at their most. Throws seller_request_limit when either the
 * request records' bounds or the 64 MiB handoff bound would be passed.
 */
export function assertResumeRoom(p, stateBody, resumeBody) {
  const added = [stateBody, resumeBody].filter(Boolean).map((body) => Buffer.from(canonicalize(body)).toString('base64url'));
  admitNewSessionRequest(p, ...added);
  const saved = Object.values(p.delegatedCommandHandoffs ?? {}).reduce((sum, entry) => sum + entryLength(entry), RESUME_MEMBERS_RESERVE);
  if (added.reduce((sum, bodyB64) => sum + entryLength({ bodyB64 }), saved) > HANDOFF_STRINGS_MAX) throw handoffLimit();
}

/** The command saved on handoff entry `entry`, as sent. */
export const savedCommandBody = (entry) => JSON.parse(Buffer.from(entry.bodyB64, 'base64url').toString('utf8'));

/** The handoff entries `[requestId, entry]` on `route` of protocol state `p`'s job, buyer and seller, the latest saved first. */
export function routeEntries(p, route) {
  const { jobId, buyer, seller } = p.sessionBegin.scope;
  return Object.entries(p.delegatedCommandHandoffs ?? {}).filter(([, entry]) => entry.route === route && entry.jobId === jobId && entry.buyer === buyer && entry.seller === seller)
    .sort(([, a], [, b]) => b.revision - a.revision);
}

/**
 * The request ID an effect command on `route` with `payload` takes on protocol state `p` before any ID is allocated: the latest
 * entry on the route whose saved payload is canonically equal, in any stage, or null when a new ID is needed. A resume the
 * seller refused before broadcast is never taken: it stays only as the record of that refusal. Throws stored_request_mismatch,
 * with nothing sent, while an entry with another payload is still pending on the route.
 */
export function selectedEffectEntry(p, route, payload) {
  const entries = routeEntries(p, route), text = canonicalize(payload);
  const same = entries.find(([, entry]) => !entry.refusedUnsent && canonicalize(savedCommandBody(entry).body.payload) === text);
  if (same) return same[0];
  if (entries.some(([, entry]) => entry.stage === 'pending')) throw new OperationError('stored_request_mismatch', 'the seller request differs from the stored body for this route');
  return null;
}

// The seller's refusal of a request whose short life ended before it had a result.
const requestExpired = (refusal) => refusal?.status === 408 && refusal.error === 'peer_expired';
// The seller's refusal when it already took this request under its nonce; its result is asked for under a new ID.
const requestReplayed = (refusal) => refusal?.status === 409 && refusal.error === 'peer_request_replayed';
// Closing the context does not decide a payment the buyer already made.
const paymentContextClosed = (route, refusal) => route === DACS_SELLER_HTTP_PATHS.payments && refusal.status === 409
  && (refusal.error === 'context_session_terminal' || refusal.error === 'context_job_closed');
// The seller's refusal when its read of the buyer's anchored Agreement finds nothing yet. That request wrote no commitment.
const agreementNotAnchored = (route, refusal) => route === DACS_SELLER_HTTP_PATHS.commitments && refusal?.status === 422 && refusal.error === 'agreement_not_anchored';

/** The routes whose command is asked again after an answer without a result: the commitment and the payment. */
const REASKED_ROUTES = new Set([DACS_SELLER_HTTP_PATHS.commitments, DACS_SELLER_HTTP_PATHS.payments]);
/** The shortest time from one send of a command the seller answered without a result, signed or not, to the next ask. */
export const REASK_GAP_MS = 5_000;
// Every ask `[requestId, entry]` of the command first saved under `firstId`, the latest saved first, and the request record of one.
const asksOf = (p, firstId) => Object.entries(p.delegatedCommandHandoffs).filter(([requestId, entry]) => requestId === firstId || entry.reaskOf === firstId)
  .sort(([, a], [, b]) => b.revision - a.revision);
const requestRecord = (p, requestId) => p.sellerRequests?.[sessionRequestKey(requestId)];

/**
 * Whether the seller's signed `refusal` of a command on `route` says only that the request got no result: any status of 500 or
 * higher, whatever its code, the 408 `peer_expired` or 409 `peer_request_replayed` of a commitment or a payment (the seller
 * already took that request), a payment's 409 `context_session_terminal` or `context_job_closed`, any payment 429, and the 422
 * `agreement_not_anchored` of a commitment.
 * The command is then asked again under a new request ID. Any other refusal is final, and a withheld payment (cause
 * `explicit_resume_required`) waits for the buyer's own act.
 */
export const refusedWithoutResult = (route, refusal) => REASKED_ROUTES.has(route) && refusal !== undefined && refusal.cause !== EXPLICIT_RESUME_REQUIRED
  && (refusal.status >= 500 || requestExpired(refusal) || requestReplayed(refusal) || paymentContextClosed(route, refusal)
    || agreementNotAnchored(route, refusal) || (route === DACS_SELLER_HTTP_PATHS.payments && refusal.status === 429));

/**
 * The answered handoff entry that holds back another ask of the command first saved under `firstId` on protocol state `p` at `time`,
 * or null when it may be asked now. An ask is held back while the latest answer awaits evidence or gave no result and the latest send of
 * any of them is less than `REASK_GAP_MS` old. With a save callback, use the check time as the start of the gap for
 * sends in this group dated ahead of the clock. Requests without a saved time contribute no wait.
 */
export function reaskHeldBack(p, firstId, time, remember) {
  const asks = asksOf(p, firstId), [, answered] = asks.find(([, entry]) => entry.stage === 'answered') ?? [];
  const delivery = answered?.answer?.result.answer?.delivery;
  const waiting = answered?.route === DACS_SELLER_HTTP_PATHS.payments && delivery?.status === 'delivery-ready'
    && delivery.evidencePublication === 'held-readback-only';
  if (!answered || !(waiting || refusedWithoutResult(answered.route, answered.refusal))) return null;
  const keys = asks.map(([id]) => sessionRequestKey(id));
  const latest = Math.max(...keys.map((key) => p.sellerRequests?.[key]?.sentAt ?? -Infinity));
  if (latest > time) {
    const sellerRequests = { ...p.sellerRequests };
    for (const key of keys) {
      const record = sellerRequests[key];
      if (record?.sentAt > time) sellerRequests[key] = { ...record, sentAt: time };
    }
    remember?.(sellerRequests);
  }
  return time - latest < REASK_GAP_MS ? answered : null;
}

/**
 * How many milliseconds the next ask of the command first saved under `firstId` still waits at `time` because the answer to the latest
 * send of any of its asks was the seller's unsigned undecided one, or null when it was not: a lost answer is not waited for. A send
 * later than `time` leaves nothing to wait for.
 */
export function undecidedWait(p, firstId, time) {
  const sends = asksOf(p, firstId).map(([requestId]) => requestRecord(p, requestId)).filter((record) => record?.sentAt !== undefined);
  const [last] = sends.sort((a, b) => b.sentAt - a.sentAt);
  if (!last?.undecided) return null;
  return time < last.sentAt ? 0 : Math.max(0, last.sentAt + REASK_GAP_MS - time);
}
/** Whether the command saved under `requestId` was already sent again and that answer was undecided as well, so a new request ID asks next. */
export function undecidedAgain(p, requestId) {
  const record = requestRecord(p, requestId);
  if (record?.undecided !== true) return false;
  if (p.delegatedCommandHandoffs[requestId].route === DACS_SELLER_HTTP_PATHS.proposals) return record.previousUndecided === true;
  return record.attempts - record.clearAttempts > 2;
}
/** The refusal of an ask made before the wait after an undecided answer is over: that answer's own code and status, with nothing sent. */
export const stillUndecided = () => Object.assign(
  new OperationError('seller_command_answer_invalid', 'the seller has not decided this command yet; a later check asks again and nothing was sent now', { unsignedStatus: 503 }),
  { localWait: true });

/**
 * Whether the command saved under `requestId` on protocol state `p` may have reached the seller. Saving a command counts one attempt
 * on its request record and each send one more; a send that ended before its first byte is cleared again.
 */
export function mayHaveReachedSeller(p, requestId) {
  const record = requestRecord(p, requestId);
  return record === undefined || record.attempts - record.clearAttempts > 1;
}

/**
 * Whether `error`, from sending a saved command once more, says that the command's own signed request is over: the seller repeated a
 * stored answer whose signature has run out, or refused the request as expired (408, unsigned). The status of an unsigned refusal
 * proves nothing; it only lets the caller look the command up, and that answer is verified like any other.
 */
export const requestOutlived = (error) => error instanceof WireError || error?.details?.unsignedStatus === 408;
// An answer that does not authenticate: unsigned, or signed for a request or an answer whose life has ended.
const unusableAnswer = (error) => error instanceof WireError || error?.code === 'seller_command_answer_invalid';
/**
 * Answers a commitment, bundle request or countersignature from its command saved under `requestId`. When the seller refused that command only
 * because its request had expired, now or earlier, or a command that may already have reached the seller is answered with nothing the
 * buyer can authenticate (the seller repeats a stored answer with its old signature), the same job and content are asked once more
 * under a new request ID; the seller answers it from the one operation it keeps for that job and route. `run(requestId)` sends or
 * answers a saved command, `refusalOf(requestId)` reads the refusal saved on it, `sentBefore(requestId)` is whether it may have
 * reached the seller, and `admitAgain(requestId)` saves the same command anew and returns its ID.
 */
export async function runOrAskAgain({ requestId, run, refusalOf, sentBefore, admitAgain }) {
  const expired = () => requestExpired(refusalOf(requestId)), resent = sentBefore(requestId);
  try { return await run(requestId); } catch (error) { if (!expired() && !(resent && unusableAnswer(error))) throw error; }
  return run(admitAgain(requestId));
}

// What a refusal says about the payment. Once it was handed out, nothing in the purchase's own rows proves that it was not sent.
export const HANDED_OUT = 'this payment was already handed out and may have been sent: do not pay again';
const HANDED_OUT_STATUSES = ['payment_handoff', 'broadcast_reported', 'payment_uncertain', 'payment_mismatch', 'settled_verified'];
/** What a refusal may say about the payment of `operation`: that it may have been sent once it was handed out, else `before`. */
export const paymentSoFar = (operation, before = 'nothing was signed or sent') => (HANDED_OUT_STATUSES.includes(operation?.status) ? HANDED_OUT : before);

const PAID_HELD = 'paid. This program verified the payment on the chain. Its block came at or after the end of this approval. A person at the seller must release the delivery. Send no second payment. Keep the transaction hash and ask the seller.';
const PAID_OPEN = 'paid, delivery not confirmed yet; do not pay again', HELD_HERE = `${PAID_OPEN} (held: `;
/** The text of a paid purchase that this program holds and does not ask the seller about, with `why` in plain words. */
export const paidHeldText = (why) => `${HELD_HERE}${why})`;
// Why the approval check holds a paid purchase, by the code of its refusal.
const APPROVAL_HOLDS = {
  approval_missing: 'no approval of it is saved here',
  approval_withdrawn: 'its approval was withdrawn',
  approval_terminal: 'its approval is closed',
  approval_unreadable: 'its approval could not be read; ask again later',
  approval_scope_changed: 'this program does not have the values of its approval, or they were not saved: buyer, amount, wallet journal, network, seller connection, fee limits',
  approval_revision_changed: 'its saved approval is not the one the wallet signed',
  approval_deadline_changed: 'the end of its approval is not the saved one',
  session_key_expired: 'its approval or seller session has ended',
};
/** What a refusal `code` of the approval check says of the paid purchase it holds. */
export const approvalHoldText = (code) => paidHeldText(APPROVAL_HOLDS[code]);
/** What is said of a paid purchase whose saved begin request record is missing. */
export const BEGIN_REQUEST_MISSING = paidHeldText('the saved begin request for this approval is missing');
/** What is said of a paid purchase whose payment has to be read again from the chain before it goes on, and does not read back. */
export const PAYMENT_NOT_READ_BACK = paidHeldText('the payment does not read back as the approved one with the result of its block recorded; ask again later');
/** What is said of a paid purchase whose saved commitment of the seller does not read back before the payment is reported. */
export const COMMITMENT_NOT_READ_BACK = paidHeldText('the commitment of the seller does not read back from the chain as it was saved; ask again later');
const HOLD_TEXTS = new Set([...Object.keys(APPROVAL_HOLDS).map(approvalHoldText), BEGIN_REQUEST_MISSING, PAYMENT_NOT_READ_BACK, COMMITMENT_NOT_READ_BACK]);
/**
 * What the last check of a paid purchase, the last of its saved `attempts`, says when it held it, or undefined when it did not. The
 * reason of a failed read may carry the words of the node, so it is only pointed to.
 */
export function lastHoldText({ attempts }) {
  const reason = attempts?.at(-1)?.reason;
  if (typeof reason !== 'string' || !reason.startsWith(HELD_HERE)) return undefined;
  return HOLD_TEXTS.has(reason) ? reason : paidHeldText('the last check failed for the reason in lastAttempt; ask again later');
}
/**
 * The text of a paid purchase, protocol state `p`, whose delivery is not confirmed: that it is open, with `why`, or, when the block the
 * buyer read lies at or after the end its wallet signed, that it has arrived and waits for a person at the seller. A `why` that is
 * the text of a held purchase is the whole answer.
 */
export function paidText(p, why = 'the seller has not confirmed the delivery; ask again later') {
  if (why.startsWith(HELD_HERE)) return why;
  return Number.isSafeInteger(p.transfer?.includedAt) && p.transfer.includedAt >= p.sessionDelegation?.payload?.expiresAt ? PAID_HELD : `${PAID_OPEN} (${why})`;
}

const answerInvalid = () => { throw new OperationError('seller_command_answer_invalid', 'the seller command answer does not match the saved command'); };
// Read each signed CREATE from its exact JSON text in the key order it was signed in.
function signedCreateOf(text, twoSided) {
  let create;
  try {
    if (typeof text === 'string') {
      if (twoSided) {
        const taken = capture(Buffer.from(text, 'utf8'));
        if (taken.ok) create = taken.value.value;
      } else create = JSON.parse(text);
    }
  } catch { /* refused below */ }
  return isRecord(create) ? create : answerInvalid();
}
// `answer` with its signed CREATEs read from their text: each `publicSignedCreates` value and a `signedProjection` that is not null.
// Throws seller_command_answer_invalid when one of them is not the JSON text of an object.
function withSignedCreates(answer, twoSided) {
  if (!isRecord(answer)) return answer;
  const creates = answer.publicSignedCreates;
  if (creates !== undefined && !isRecord(creates)) answerInvalid();
  return { ...answer,
    ...(creates === undefined ? {} : { publicSignedCreates: Object.fromEntries(Object.entries(creates).map(([address, text]) => [address, signedCreateOf(text, twoSided)])) }),
    ...(answer.signedProjection === undefined || answer.signedProjection === null ? {} : { signedProjection: signedCreateOf(answer.signedProjection, twoSided) }) };
}

/**
 * `entry` answered: the verified derived `request` and the seller's authenticated `bodyBytes`, kept as `{request, result: {answer}}`.
 * A refusal (any `status` outside 2xx) is kept as well, with `refusal: {status, error, message}`, and must answer exactly a nonempty
 * public code and message. The one other refusal kept is the seller's withheld payment: a 503 on the payment route answering
 * `seller_stopped`, a nonempty message and the cause `explicit_resume_required`, kept with `refusal.cause`. The seller sends
 * each signed CREATE of an answer as its signed JSON text, which is kept as sent. The seller answer table class is kept as `answerClass`.
 * Throws seller_command_answer_invalid when the bytes are not a JSON object with a result answer, a refusal's answer is not one
 * of those closed shapes, or a signed CREATE is not the JSON text of an object.
 */
export function answeredHandoffEntry(entry, request, bodyBytes, status, operation) {
  let outer = null;
  try { outer = JSON.parse(Buffer.from(bodyBytes).toString('utf8')); } catch { /* refused below */ }
  const answer = isRecord(outer?.result) && Object.hasOwn(outer.result, 'answer') ? outer.result.answer : undefined, refused = status < 200 || status > 299;
  const members = isRecord(answer) ? Object.keys(answer).sort().join() : '', named = [answer?.error, answer?.message].every((text) => typeof text === 'string' && text.length > 0);
  const withheld = members === 'cause,error,message' && named && entry.route === DACS_SELLER_HTTP_PATHS.payments && status === 503 && answer.error === 'seller_stopped'
    && answer.cause === EXPLICIT_RESUME_REQUIRED;
  if (answer === undefined || (refused && !(members === 'error,message' && named) && !withheld)) answerInvalid();
  withSignedCreates(answer, operation?.terms?.protocol?.partyCheck === 'two-sided');
  const { answerClass } = classifySellerAnswer({ status, signed: true, body: answer }, { path: entry.route, dispatched: true, continuation: false, newPurchase: false });
  // Only a two-sided order replaces the verified fields with a fixed refusal.
  const twoSided = operation?.terms?.protocol?.partyCheck === 'two-sided';
  const code = refused && twoSided ? peerCode(answer.error) : answer?.error;
  const kept = { ...request, listingPin: { ...request.listingPin } };
  return { ...entry, request: kept, wireBodyHash: kept.wireBodyHash, answer: { request: outer.request, result: { answer } },
    ...(refused ? { refusal: { status, error: code, message: twoSided ? peerRefusalText(code) : answer.message,
      ...(withheld ? { cause: answer.cause } : {}) } } : {}), answerClass, stage: 'answered' };
}

export function refusalErrorFor(operation, refusal, txHash) {
  if (operation?.terms?.protocol?.partyCheck === 'two-sided') return savedRefusalError(refusal, txHash);
  return new OperationError(refusal.error, refusal.message, { status: refusal.status });
}

/** Build the displayed error from a saved seller refusal and the buyer's own payment hash, when present. */
export function savedRefusalError({ status, error }, txHash) {
  const code = peerCode(error);
  return new OperationError(code, peerRefusalText(code), { ...(Number.isInteger(status) ? { status } : {}), ...(txHash ? { txHash } : {}) });
}

/**
 * The answer saved on answered handoff entry `entry`, with each signed CREATE read from its text; a saved seller refusal is thrown
 * as OperationError with its saved code and message (fixed for two-sided orders) and `{status}`. A two-sided command naming a payment also supplies `txHash`
 * from the buyer's saved command. A signed CREATE outside the JSON object profile throws seller_command_answer_invalid.
 */
export function savedAnswer(entry, operation) {
  if (entry.refusal) {
    const hash = operation?.terms?.protocol?.partyCheck === 'two-sided' ? savedCommandBody(entry).body.payload.txHash : undefined;
    throw refusalErrorFor(operation, entry.refusal, hash);
  }
  return withSignedCreates(entry.answer.result.answer, operation?.terms?.protocol?.partyCheck === 'two-sided');
}

/**
 * The failure record of one command adapter, as the seller client keeps it for the Agreement exchange: `cause`, the bounded cause
 * of the last failed send, and `dispatched`, false only when the last call failed before its first byte and the adapter sent nothing
 * before, else undefined. `unsent(admit)` runs a step that sends nothing; `send(command)` awaits the session client's call. Both
 * return what they ran and throw its error unchanged. A client error that does not say it sent nothing counts as sent.
 */
export function commandFailures() {
  let lastCause, lastDispatched, hasDispatched = false;
  const failed = (error, dispatched) => { lastCause = sellerFailureCause(error?.causeCode); lastDispatched = dispatched; throw error; };
  return {
    get cause() { return lastCause; },
    get dispatched() { return lastDispatched === false && !hasDispatched ? false : undefined; },
    unsent(admit) { try { return admit(); } catch (error) { return failed(error, false); } },
    async send(command) {
      lastCause = undefined;
      lastDispatched = undefined;
      let sent;
      try { sent = await command(); } catch (error) { return failed(error, error?.dispatched !== false); }
      if (!sent.replayed) hasDispatched = true;
      return sent;
    },
  };
}
