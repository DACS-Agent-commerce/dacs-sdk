import { DACS_SELLER_HTTP_PATHS as routes, DACS_SELLER_SESSION_PATHS as session } from '@kynesyslabs/dacs/wire';
import { deepFreeze } from '../util/deep-freeze.mjs';
import { NO_PAYMENT_REQUEST, releasedUnmarked } from './unpaid-closing.mjs';

const HEX64 = /^[0-9a-f]{64}$/;
// Visible text of one line: no control character, no line break, nothing that turns the writing direction.
const SCREEN_TEXT = /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]{1,600}$/u;
const ISO_UTC_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const PROBLEM_CODE = /^[A-Za-z][A-Za-z0-9._-]{0,41}$/;
const SAFE_REASON = /^(?!.*[^ ]{43})[ -~]{1,400}$/;

const CAUSES = new Set(['invalid', 'conflict', 'missing', 'unavailable', 'unsupported', 'expired', 'denied']);
const EFFECTS = new Set(['none', 'possible', 'known']);
const NEXT_STEPS = new Set(['stop', 'read-only', 'wait', 'fresh-consent', 'new-unpaid-job', 'operator']);
const PURCHASE_STATUSES = new Set(['agreement_pending', 'agreement_rejected', 'awaiting_approval', 'approved', 'payment_handoff', 'broadcast_reported', 'payment_uncertain', 'settled_verified', 'payment_failed', 'payment_mismatch', 'expired', 'terms_changed', 'superseded', 'cancelled']);
const PAYMENT_HANDOFF_STATUSES = new Set(['payment_handoff', 'broadcast_reported', 'payment_uncertain', 'settled_verified', 'payment_failed', 'payment_mismatch']);
const UNPAID_ENDED_STATUSES = new Set(['expired', 'terms_changed', 'cancelled', 'superseded', 'agreement_rejected']);
const PROTOCOL_STAGES = new Set([
  'seller-committed', 'payment-observed', 'native-payment-evidence-held',
  'suspended', 'identity', 'agreement-signing', 'agreement-anchored', 'committed', 'awaiting-claim', 'payment-evidenced', 'delivery-ready', 'delivered', 'awaiting-countersignature', 'completed', 'bootstrap-failed', 'agreement-rejected', 'claim-rejected', 'evidence-rejected', 'delivery-rejected', 'bundle-rejected',
]);
export function knownPurchaseState(status, stage) {
  if (!PURCHASE_STATUSES.has(status)) return false;
  const pending = ['identity', 'agreement-signing', 'agreement-anchored', 'suspended'].includes(stage);
  const committed = stage === 'seller-committed' || stage === 'committed';
  const rejected = stage === 'bootstrap-failed' || stage === 'agreement-rejected';
  if (status === 'agreement_pending') return pending;
  if (status === 'agreement_rejected') return rejected;
  if (UNPAID_ENDED_STATUSES.has(status) && status !== 'superseded') return pending || committed;
  // Settlement is saved before the protocol advances from seller-committed.
  if (status === 'settled_verified') return !pending && !rejected && (PROTOCOL_STAGES.has(stage) || stage === 'delivered-evidence-pending');
  return committed;
}
export const knownPurchaseWords = (status, stage) => PURCHASE_STATUSES.has(status) && (PROTOCOL_STAGES.has(stage) || stage === 'delivered-evidence-pending');
const VERSION_STATES = new Set(['expected', 'matched', 'ended', 'unknown']);
const VERSION_WORDS = deepFreeze({
  expected: 'You added this seller for this version. It has not proven yet who it is.',
  matched: 'You added this seller for this version, and it has proven who it is.',
});
// Show only known reasons from the buyer's list.
export const VERSION_SENTENCES = deepFreeze({
  'ADMISSION-NOT-LISTED': 'This seller is not on your own list. Check who it is and read its Listing, and add it only if you want to buy from it.',
  'ADMISSION-OTHER-VERSION': 'You added this seller for another version of this program.',
  'ADMISSION-MISSING': "This purchase was started without the check of the other side's version.",
  'ADMISSION-OTHER-SESSION': "The saved check of the other side's version belongs to another purchase.",
  'ADMISSION-OTHER-PARTY': 'Somebody else answered in place of this seller.',
  'ADMISSION-LIST-UNREADABLE': "Your own list couldn't be read.",
  'ADMISSION-LISTED-TWICE': 'This seller is on your own list twice. Remove it and add it once.',
});
const CREDENTIAL_RESULTS = new Set(['pass', 'fail', 'error', 'indeterminate']);
const DATED_REASONS = new Set(['proof-out-of-date', 'older-than-limit']);
const CREDENTIAL_NOTES = new Set(['listed', 'not-listed', 'not-read']);
const CREDENTIAL_KINDS = new Set(['domain', 'social', 'lei']);
const VET_REFUSAL_WHYS = new Set(['late', 'wrong-sender', 'control-failed', 'unsupported-kind', 'expired', 'malformed', 'nonce-replayed', 'duplicate', 'unsupported', 'record-other-job', 'record-wrong-signer', 'record-wrong-subject', 'record-other-requirement', 'record-other-presentation', 'receipt-wrong']);
const CHALLENGE_EXPIRED = "The seller's challenge expired.";
const START_AGAIN = `${CHALLENGE_EXPIRED} Nothing was paid. Start a new purchase when you are ready.`;
const CHECK_FIRST = `${CHALLENGE_EXPIRED} The payment or Agreement status is not known yet. Check this purchase before starting again.`;

// The saved two-sided row must still describe the interval before presentation.
const EXPIRY_KEYS = new Set([
  'stage', 'paymentRequest', 'nativePaymentLaneIssued', 'listing', 'attempts', 'session', 'sellerProfile', 'versionAdmission',
  'recipeSnapshotHash', 'sessionBegin', 'challengeScope', 'contextScopeHash', 'delegationMessage', 'sessionDelegation',
  'contextChallenge', 'challenge', 'identity', 'sellerRequests', 'bootstrapEnd', 'revision', 'progressGeneration', 'sellerSessionFinalAt',
]);
const ATTEMPT_KEYS = new Set(['at', 'step', 'outcome', 'reason', 'causeCode', 'dispatched', 'written']);

function expiryRequest(key, p) {
  const request = p.sellerRequests?.[key], id = p.sessionBegin?.requestId;
  if (!isPlain(request)) return false;
  if (key === routes.contextChallenge) return request.path === key;
  return typeof id === 'string' && id.length > 0 && (
    (key === 'session:' + id && request.path === session.begin)
    || (key === 'session:' + id + '-bootstrap' && request.path === session.bootstrap));
}

function beforePresentation(p) {
  if (!isPlain(p) || Object.keys(p).some(key => !EXPIRY_KEYS.has(key))
    || (Object.hasOwn(p, 'recipeSnapshotHash') && p.recipeSnapshotHash !== null)
    || (Object.hasOwn(p, 'revision') && !isSafeInt(p.revision, 0))
    || (Object.hasOwn(p, 'progressGeneration') && !isSafeInt(p.progressGeneration, 0))
    || (Object.hasOwn(p, 'sellerSessionFinalAt') && !isSafeInt(p.sellerSessionFinalAt, 0))) return false;
  if (Object.hasOwn(p, 'attempts')) {
    if (!Array.isArray(p.attempts) || p.attempts.length > 10) return false;
    for (const a of p.attempts) {
      if (!isPlain(a) || a.step !== 'agreement-context' || a.outcome !== 'rejected'
        || Object.keys(a).some(key => !ATTEMPT_KEYS.has(key))) return false;
    }
  }
  return !Object.hasOwn(p, 'sellerRequests') || (isPlain(p.sellerRequests)
    && Object.keys(p.sellerRequests).every(key => expiryRequest(key, p)));
}

// Only the saved local end follows both the unused challenge check and the unpaid check in the closing transaction.
export function expiredChallengeHelp(operation) {
  const p = operation?.state?.protocol, end = p?.bootstrapEnd;
  if (operation?.status !== 'agreement_rejected' || p?.stage !== 'bootstrap-failed' || end?.kind !== 'failed-bootstrap'
    || end.code !== 'context_challenge_expired' || end.local !== true) return null;
  if (operation.terms?.protocol?.partyCheck === 'two-sided' && !beforePresentation(p)) return CHECK_FIRST;
  if ((p.paymentRequest !== NO_PAYMENT_REQUEST && !releasedUnmarked(operation.terms, p)) || (p.nativePaymentLaneIssued ?? false) !== false || operation.coordinates
    || !Number.isSafeInteger(p.challenge?.expiresAt) || !isHex64(p.challenge?.sessionNonce) || p.identity?.bundle?.sessionNonce !== p.challenge.sessionNonce
    || p.sessionBegin?.approvalSnapshot?.approved !== null || p.notSaved || p.sellerSuspension
    || ['buyerBundle', 'sessionCommandCapability', 'contextAcceptance', 'planned', 'signatures', 'proposalResult', 'walletAnchorClaimed',
      'agreement', 'commitment', 'transfer', 'claim', 'paymentEvidence', 'nativeEvidence'].some(key => Object.hasOwn(p, key))) return CHECK_FIRST;
  return START_AGAIN;
}

export const CLOSED_REASONS = deepFreeze([
  'closed by us, reason: the check failed', 'withdrawn by us, reason: the check was interrupted',
  'withdrawn by us, reason: the seller is no longer on our own list', 'withdrawn by us, reason: the time limit of a required check ran out',
  'closed by us, reason: something we require could not be checked', 'closed by us, reason: the seller could not check something it requires',
  'withdrawn by us, reason: our record of the check is missing or was changed',
  'withdrawn by us, reason: undecided records', 'closed by us, reason: the identity answer was refused',
  "closed by us, reason: the seller's check failed", 'withdrawn by us, reason: the program was updated before the purchase was paid',
  'the time is over', 'the buyer cancelled', 'another buyer was first', CHALLENGE_EXPIRED,
]);
export const V076_CLOSING_REASONS = new Set(CLOSED_REASONS.slice(0, 11));
const PAYMENT_UNCERTAIN_REASON = "We can't tell yet whether a payment was sent, so this purchase stays open while we look it up. Don't pay again.";
export { PAYMENT_HANDOFF_STATUSES, UNPAID_ENDED_STATUSES, PAYMENT_UNCERTAIN_REASON };
export const BUYER_CLOSINGS = Object.freeze(['closed by the buyer before any payment was handed out', 'cancelled by account owner']);

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const isText = (v) => typeof v === 'string' && v.length > 0 && v.isWellFormed();
const isSafeInt = (v, min = 0) => Number.isSafeInteger(v) && v >= min;
const isHex64 = (v) => typeof v === 'string' && HEX64.test(v);
const isIsoUtcMs = (v) => typeof v === 'string' && ISO_UTC_MS.test(v) && Number.isFinite(Date.parse(v)) && new Date(Date.parse(v)).toISOString() === v;
const isScreenText = (v) => isText(v) && SCREEN_TEXT.test(v);

function readSafeProblem(value, mayBePaid) {
  if (value === null) return { ok: true, value: null };
  if (!isPlain(value)) return { ok: false };
  const keys = Object.keys(value);
  if (keys.length < 4 || keys.length > 5) return { ok: false };
  for (const key of keys) if (!['code', 'cause', 'effect', 'next', 'reason'].includes(key)) return { ok: false };
  if (typeof value.code !== 'string' || !PROBLEM_CODE.test(value.code)) return { ok: false };
  if (!CAUSES.has(value.cause) || !EFFECTS.has(value.effect) || !NEXT_STEPS.has(value.next)) return { ok: false };
  if (keys.includes('reason') && (typeof value.reason !== 'string' || !SAFE_REASON.test(value.reason))) return { ok: false };
  const out = { code: value.code, cause: value.cause, effect: value.effect, next: value.next };
  // Once money may have moved, a saved refusal never sends the buyer to a new purchase.
  if (mayBePaid && (out.next === 'stop' || out.next === 'new-unpaid-job')) out.next = 'read-only';
  if (keys.includes('reason')) out.reason = value.reason;
  return { ok: true, value: out };
}

/** The network name a host shows: the signed one, or `testnet`, the command-line plugin's own word for it. Any other pair gives null. */
export const displayNetwork = (signed, own) => (own === undefined ? signed : signed === 'demos-testnet' && own === 'testnet' ? own : null);

const BEFORE_PRESENTATION = new Set([
  'protocol_seller_session_begin_requested', 'protocol_seller_session_begin_signed', 'protocol_seller_session_begun',
  'protocol_seller_session_requested', 'protocol_seller_session_message_saved', 'protocol_seller_session_delegated', 'protocol_seller_context_challenged',
  'seller_admitted', 'protocol_identity_requested', 'protocol_seller_approval_saved', 'protocol_seller_approval_renewed', 'seller_request_recorded',
]);

function expiryHistory(history, p) {
  if (!Array.isArray(history) || history.length < 2 || history[0]?.type !== 'created') return false;
  for (let i = 0; i < history.length; i++) {
    if (!Object.hasOwn(history, i) || history[i]?.seq !== i + 1) return false;
    if (i > 0 && i < history.length - 1 && !BEFORE_PRESENTATION.has(history[i].type)) return false;
    if (history[i].type === 'seller_request_recorded' && !expiryRequest(history[i].data?.path, p)) return false;
  }
  const end = history.at(-1);
  return end.type === 'protocol_agreement-context' && end.data?.stage === 'bootstrap-failed' && end.data.outcome === 'rejected';
}

// The saved closing in the display's own words, or null. An expiry that is only read and not saved is no closing.
export function closedReason(operation, history) {
  const p = operation.state?.protocol;
  const saved = (type, reasons) => history.some((event) => event?.type === type && (!reasons || reasons.includes(event.data?.reason)));
  if (expiredChallengeHelp(operation) === START_AGAIN && expiryHistory(history, p)) return CHALLENGE_EXPIRED;
  if (operation.status === 'cancelled' && V076_CLOSING_REASONS.has(p?.endReason) && saved('closed_unpaid', [p.endReason])) return p.endReason;
  if (operation.status === 'cancelled' && p?.endReason === 'another buyer was first' && saved('another_buyer_first', ['another buyer was first'])) return 'another buyer was first';
  if (operation.status === 'cancelled' && saved('cancelled', BUYER_CLOSINGS)) return 'the buyer cancelled';
  if (operation.status === 'expired' && saved('expired')) return 'the time is over';
  return null;
}

// The signed-in owner's cancel after the handout, with the saved proof that the operator's source sent nothing.
function sourceCancelled(operation, coords, history) {
  if (operation.status !== 'cancelled' || !coords || coords.reportedTxHash != null || !isSafeInt(coords.nonceFence)) return false;
  if (!isHex64(coords.payloadHash) || !isSafeInt(coords.expectedNonce)) return false;
  // A readback that found this payment's own terms contradicts a cancellation.
  if (history.some((event) => event?.type === 'handoff_nonce_consumed' && event.data?.sameTerms === true)) return false;
  return history.some((event) => {
    const proof = event?.type === 'cancelled' ? event.data?.sourceCancelProof : null;
    if (!isPlain(proof) || !['payloadHash', 'nonceFence', 'expectedNonce'].every((key) => proof[key] === coords[key])) return false;
    if (proof.kind === 'operator-source-cancelled') return proof.chainNonce === coords.nonceFence;
    return proof.kind === 'operator-source-refused-consumed' && isSafeInt(proof.chainNonce) && proof.chainNonce > coords.nonceFence
      && isHex64(proof.consumedBy) && event.data.consumedBy === proof.consumedBy;
  });
}

/**
 * Where the money of a purchase stands, from its saved rows. `handoff` is the saved handout fact of an open purchase, `held`
 * whether the proof that nothing was paid failed, `final` the joined final check of the payment. What is missing, unreadable
 * or contradictory is "unknown".
 */
export function moneyFacts({ operation, handoff, coords, receipts, history, held, final, approval, nonceConsumption, paymentBasis }) {
  const p = operation.state?.protocol, paid = receipts?.payment?.txHash ?? null;
  const answer = (money, ownHash = null, closed = null) => ({ money, ownHash, closed });
  if (paymentBasis === 'node-only' && paid !== null) return answer('exposed', paid);
  if (final === true && paid !== null) return answer('proven', paid);
  if (PAYMENT_HANDOFF_STATUSES.has(operation.status)) return answer('exposed', coords?.reportedTxHash ?? null);
  // A final check, a payment receipt or a failed proof beside any other status contradicts "nothing was paid".
  if (!isPlain(receipts) || final !== false || paid !== null || held !== false) return answer('unknown');
  if (operation.status === 'agreement_rejected' && p?.stage === 'bootstrap-failed' && p.bootstrapEnd?.local === true) {
    if (coords !== null || handoff !== 'unknown' || Object.keys(receipts).length || approval !== null || nonceConsumption !== null
      || closedReason(operation, history) !== CHALLENGE_EXPIRED) return answer('unknown');
    return answer('clear', null, CHALLENGE_EXPIRED);
  }
  if (sourceCancelled(operation, coords, history)) return answer('clear', null, 'the buyer cancelled');

  if (coords || handoff === 'present') return answer('unknown');
  if (handoff === 'none' && releasedUnmarked(operation.terms, p)) return answer('clear');
  if ((p?.paymentRequest !== NO_PAYMENT_REQUEST && !releasedUnmarked(operation.terms, p)) || (p.nativePaymentLaneIssued ?? false) !== false) return answer('unknown');
  if (handoff === 'none') return answer('clear');
  if (!UNPAID_ENDED_STATUSES.has(operation.status)) return answer('unknown');
  return answer('clear', null, closedReason(operation, history));
}

const unknownVersion = (why = null) => ({ state: 'unknown', base: null, revision: null, admittedAt: null, why, words: why === null ? 'Not known.' : VERSION_SENTENCES[why] });

// Only the buyer's list and the saved check establish the version match.
export function versionFacts(input) {
  const s = input?.version;
  if (!isPlain(s) || !VERSION_STATES.has(s.state)) return unknownVersion();
  const why = typeof s.why === 'string' && Object.hasOwn(VERSION_SENTENCES, s.why) ? s.why : null;
  if (s.state === 'unknown') return unknownVersion(why);
  if (s.state === 'ended') return why === null ? unknownVersion() : { state: 'ended', base: null, revision: null, admittedAt: null, why, words: VERSION_SENTENCES[why] };
  const admittedAt = isIsoUtcMs(s.admittedAt) ? s.admittedAt : null;
  if (!isScreenText(s.base) || !isScreenText(s.revision) || (s.state === 'matched') !== (admittedAt !== null)) return unknownVersion();
  return { state: s.state, base: s.base, revision: s.revision, admittedAt, why: null, words: VERSION_WORDS[s.state] };
}

const noCredentials = (state) => ({ state, items: [], notGiven: [] });

// One line for each credential of the seller. One line that can't be read makes the whole list unknown: a missing line would look like "not given".
export function credentialFacts(input) {
  const c = input?.credentials;
  if (!isPlain(c) || (c.state !== 'read' && c.state !== 'not yet')) return noCredentials('unknown');
  if (c.state === 'not yet') return noCredentials('not yet');
  const missing = c.notGiven;
  if (!Array.isArray(c.items) || !Array.isArray(missing)) return noCredentials('unknown');
  const notGiven = [...missing];
  if (!notGiven.every((kind) => CREDENTIAL_KINDS.has(kind))) return noCredentials('unknown');
  const items = [];
  for (const it of c.items) {
    if (!isPlain(it) || !isScreenText(it.claim) || !isScreenText(it.words) || (it.detail !== null && !isScreenText(it.detail))) return noCredentials('unknown');
    const time = (v) => (isIsoUtcMs(v) ? v : null), provenAt = time(it.provenAt);
    if (it.standing === 'checked') {
      if (!CREDENTIAL_RESULTS.has(it.result) || !isText(it.reason)) return noCredentials('unknown');
      // A result that counts from a day always shows that day.
      if ((it.result === 'pass' || DATED_REASONS.has(it.reason)) && provenAt === null) return noCredentials('unknown');
      items.push({ claim: it.claim, standing: 'checked', result: it.result, reason: it.reason, note: null, provenAt, validUntil: time(it.validUntil), checkedAt: time(it.checkedAt), words: it.words, detail: it.detail });
    } else if (it.standing === 'claimed' && CREDENTIAL_NOTES.has(it.note)) {
      items.push({ claim: it.claim, standing: 'claimed', result: null, reason: null, note: it.note, provenAt: null, validUntil: null, checkedAt: time(it.checkedAt), words: it.words, detail: it.detail });
    } else return noCredentials('unknown');
  }
  return { state: 'read', items, notGiven };
}

// What the buyer required. Not known is `null`; an empty list means that nothing was required.
export function requiredFacts(input) {
  const lines = input?.required;
  if (!Array.isArray(lines)) return null;
  const copy = [...lines];
  return copy.every(isScreenText) ? copy : null;
}

export function vetFacts(input, side) {
  const job = input?.job, dir = input?.directions?.[side], expected = dir?.expected;
  const wantEval = side === 'buyerAboutSeller' ? job?.buyer : side === 'sellerAboutBuyer' ? job?.seller : null;
  const wantSubj = side === 'buyerAboutSeller' ? job?.seller : side === 'sellerAboutBuyer' ? job?.buyer : null;
  const failUnavailable = (evaluator, subject, requirementHash) => ({ evaluator, subject, requirementHash, signer: null, control: 'unknown', checked: null, state: 'unavailable', result: 'unavailable', receipt: null, why: null });
  const evaluator = isText(expected?.evaluator) ? expected.evaluator : (isText(wantEval) ? wantEval : 'unknown');
  const subject = isText(expected?.subject) ? expected.subject : (isText(wantSubj) ? wantSubj : 'unknown');
  const requirementHash = expected?.requirementHash === null ? null : (isText(expected?.requirementHash) ? expected.requirementHash : null);
  if (!isPlain(dir) || !isPlain(expected) || !isText(wantEval) || !isText(wantSubj) || wantEval === wantSubj) return failUnavailable(isText(wantEval) ? wantEval : 'unknown', isText(wantSubj) ? wantSubj : 'unknown', requirementHash);
  if (expected.evaluator !== wantEval || expected.subject !== wantSubj) return failUnavailable(wantEval, wantSubj, requirementHash);
  const v = dir.verified;
  if (!isPlain(v)) return failUnavailable(evaluator, subject, requirementHash);
  if (!isPlain(v.for) || v.for.evaluator !== evaluator || v.for.subject !== subject || (v.for.requirementHash ?? null) !== requirementHash) return failUnavailable(evaluator, subject, requirementHash);
  const control = dir.control === 'proved' ? 'proved' : 'unknown';
  if (v.state === 'absent') return { evaluator, subject, requirementHash, signer: null, control, checked: null, state: 'absent', result: 'absent', receipt: null, why: null };
  if (v.state === 'failed-unsigned') return { evaluator, subject, requirementHash, signer: null, control, checked: null, state: 'failed-unsigned', result: 'failed', receipt: null, why: null };
  if (v.state === 'undecided') return { evaluator, subject, requirementHash, signer: null, control, checked: null, state: 'undecided', result: 'indeterminate', receipt: null, why: null };
  if (v.state === 'unavailable') return failUnavailable(evaluator, subject, requirementHash);
  if (v.state === 'refused') {
    if (typeof v.why !== 'string' || !VET_REFUSAL_WHYS.has(v.why)) return failUnavailable(evaluator, subject, requirementHash);
    if (v.why === 'unsupported-kind' || v.why === 'unsupported') return { evaluator, subject, requirementHash, signer: null, control, checked: null, state: 'refused', result: 'unsupported', receipt: null, why: 'unsupported' };
    return { evaluator, subject, requirementHash, signer: null, control, checked: null, state: 'refused', result: 'refused', receipt: null, why: v.why };
  }
  if (v.state === 'recorded') {
    const rec = v.record;
    if (!isPlain(rec) || rec.jobId !== job.jobId || rec.evaluatedParty !== subject || (rec.requirementHash ?? null) !== requirementHash) return failUnavailable(evaluator, subject, requirementHash);
    const signer = isText(rec.signer) ? rec.signer : (isText(rec.signature?.signer) ? rec.signature.signer : null);
    if (signer !== evaluator) return failUnavailable(evaluator, subject, requirementHash);
    const checked = v.checked === 'nothing' || v.checked === 'requirement' ? v.checked : null;
    if (checked === null) return failUnavailable(evaluator, subject, requirementHash);
    let receipt = null;
    if (v.receipt !== null && v.receipt !== undefined) {
      if (!isPlain(v.receipt) || !isHex64(v.receipt.contentHash)) return failUnavailable(evaluator, subject, requirementHash);
      receipt = v.receipt.contentHash;
    }
    const decision = rec.overallDecision;
    const result = decision === 'pass' ? (receipt ? 'passed' : 'passed-unproved') : decision === 'fail' ? 'failed' : decision === 'indeterminate' ? 'indeterminate' : decision === 'error' ? 'error' : null;
    if (result === null) return failUnavailable(evaluator, subject, requirementHash);
    return { evaluator, subject, requirementHash, signer, control, checked, state: 'recorded', result, receipt, why: null };
  }
  return failUnavailable(evaluator, subject, requirementHash);
}
