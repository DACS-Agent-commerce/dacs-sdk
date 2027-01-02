// The testnet buy driver's passive readback: one bounded `verifyDeal` then `status` read of the retained purchase through
// a passive-only purchase service, mapped to the result record's closed readback rows. A stored status alone never
// reports a payment as verified, and a verified row covers the reported payment only.
import { DELIVERY_STAGES, purchaseDelivered } from '../../packages/dacs-client/src/dacs/purchase-protocol.mjs';
import { OFFLINE_AGREEMENT_MODE, canonicalize } from '@kynesyslabs/dacs-client';
import { DACS_SELLER_HTTP_PATHS, TP1_PROFILE_REVISION } from '@kynesyslabs/dacs/wire';
import { REASK_GAP_MS, refusedWithoutResult, routeEntries, stillUndecided } from '../../packages/dacs-client/src/dacs/delegated-commands.mjs';
import { paymentPossibleUntil, sellerSessionEnd, SELLER_DELEGATION_SAFETY_MARGIN_MS } from '../../packages/dacs-client/src/dacs/protocol-purchases.mjs';
import { sessionRequestKey } from '../../packages/dacs-client/src/dacs/seller-session-records.mjs';
import { walletLane } from '../../packages/dacs-client/src/wallet/wallet-lane.mjs';
import { classifyStepError } from './limits.mjs';
import { CONTINUE_SAME_COMMAND_ACTION, UNKNOWN_OUTCOME_ACTION } from './result-record.mjs';
import { HOST_STOP_SUSPENSION_CAUSES, PAID_PURCHASE_STATUSES, hasNonHostSuspension, paymentPending, resumableHostSuspensionId } from './resume.mjs';
import { COMMIT_WAIT_DEADLINE_MS, TOKEN_WINDOW_MS } from './windows.mjs';

export { COMMIT_WAIT_DEADLINE_MS, TOKEN_WINDOW_MS };

/** READBACK_DEADLINE_MS bounds one whole readback: 5 minutes, or less when the run's token window ends sooner. */
export const READBACK_DEADLINE_MS = 300_000;

/** COMMIT_WAIT_INTERVAL_MS spaces commitment rechecks by the delegated reask gap (5 seconds). */
export const COMMIT_WAIT_INTERVAL_MS = 5_000;

/** COMMIT_WAIT_MAX_ATTEMPTS caps how many `protocolRecheck` calls one run makes while waiting for the commitment. */
export const COMMIT_WAIT_MAX_ATTEMPTS = 12;

/** AGREEMENT_COMMIT_PENDING_MESSAGE tells the operator nothing was paid and how to continue while the token window is open. */
export const AGREEMENT_COMMIT_PENDING_MESSAGE = 'The seller has not committed yet; nothing was paid, and the same command continues this purchase. Run the same command again in 5 minutes, before the 14-minute token window ends.';

// How often the active continuation re-observes a reported payment; it never repeats a payment or Agreement call.
const POLL_INTERVAL_MS = 2_000;

/**
 * READBACK_PASSIVE_METHODS names every function member of the client's passive-only purchase service. readbackPurchase
 * refuses a service with any other function member, so a service that can write or pay is never read back through.
 */
export const READBACK_PASSIVE_METHODS = Object.freeze(['status', 'portalOperation', 'portalEvidence', 'verifyDeal', 'planRunning', 'nativePaymentLaneRead', 'verifyDealPassive', 'readApprovalPrompt', 'readSavedDelivery']);

const DEADLINE_CAUSE = 'readback_deadline';
const DEADLINE = Symbol('readback deadline');
const REFUSED_OBSERVATIONS = new Set(['failed', 'invalid']);

const sourceCode = (code) => (typeof code === 'string' ? { code } : {});

// The verify-deal row for the passive service's diagnostic answer: only an included observation, with the source not
// reporting failure and the saved terms matching, verifies; a failed or invalid one or a terms mismatch refuses.
function verificationResult(answer) {
  const verification = answer?.verification;
  if (verification?.outcome !== 'readback_only' || verification.authority !== 'unqualified_host') return { result: 'unknown' };
  const observation = verification.observation;
  if (observation === null || typeof observation !== 'object') return { result: 'unknown' };
  const codes = sourceCode(observation.code);
  if (REFUSED_OBSERVATIONS.has(observation.status)) return { result: 'refused', ...codes };
  if (observation.status !== 'included' || observation.sourceDisposition === 'failed') return { result: 'unknown', ...codes };
  if (verification.termsMatch === true) return { result: 'verified', code: 'payment_only' };
  return { result: verification.termsMatch === false ? 'refused' : 'unknown', ...codes };
}

const storedStatusResult = () => ({ result: 'unknown', code: 'stored_status_only' });

// A read that threw: the service's own not_found is the authenticated refusal of the retained tuple; anything else
// leaves the outcome unknown, with its codes kept.
function errorResult(error) {
  if (error?.name === 'AbortError') return { result: 'incomplete', causeCode: DEADLINE_CAUSE };
  if (error?.code === 'not_found') return { result: 'refused', code: 'not_found' };
  const { code, causeCode } = classifyStepError(error);
  return { result: 'unknown', ...sourceCode(code), ...(causeCode === undefined ? {} : { causeCode }) };
}

function assertPassiveService(service) {
  const extra = Object.keys(service).filter((name) => typeof service[name] === 'function' && !READBACK_PASSIVE_METHODS.includes(name));
  if (extra.length > 0) throw Object.assign(new Error(`readback needs a passive-only service; this one also has ${extra.join(', ')}`), { code: 'readback_service_active' });
}

/**
 * readbackPurchase({ service, accountId, operationId, token, clock, tokenWindowEnd }) reads the retained purchase once
 * through a passive-only `service`: `verifyDeal` with the tuple, then `status`. Resolves the two result-record rows
 * `{ read: 'verify-deal' | 'status', result: 'verified' | 'refused' | 'unknown' | 'incomplete', code?, causeCode? }`.
 * Both reads share one deadline on the monotonic `clock` `{ now, setTimer, clearTimer }`: READBACK_DEADLINE_MS, or the
 * optional `tokenWindowEnd` (a `clock.now()` value) when earlier; a read not started or not answered before it is
 * `incomplete` with cause `readback_deadline`, and none starts at or after the end. Rejects Error
 * `readback_service_active`, before any read, for a service with a function member outside READBACK_PASSIVE_METHODS.
 */
export async function readbackPurchase({ service, accountId, operationId, token, clock, tokenWindowEnd = Infinity }) {
  assertPassiveService(service);
  const startedAt = clock.now(), end = Math.min(startedAt + READBACK_DEADLINE_MS, tokenWindowEnd);
  const controller = new AbortController();
  let expire;
  const expired = new Promise((resolve) => { expire = resolve; });
  // The deadline settles before the abort, so a read that rejects on the abort still counts as not answered in time.
  const timer = end > startedAt ? clock.setTimer(() => { expire(DEADLINE); controller.abort(); }, end - startedAt) : undefined;
  const readOnce = async (read, call, resultOf) => {
    if (controller.signal.aborted || clock.now() >= end) return { read, result: 'incomplete', causeCode: DEADLINE_CAUSE };
    try {
      const answer = await Promise.race([Promise.resolve().then(call), expired]);
      return { read, ...(answer === DEADLINE ? { result: 'incomplete', causeCode: DEADLINE_CAUSE } : resultOf(answer)) };
    } catch (error) {
      return { read, ...errorResult(error) };
    }
  };
  try {
    return [
      await readOnce('verify-deal', () => service.verifyDeal({ accountId, operationId, token, signal: controller.signal }), verificationResult),
      await readOnce('status', () => service.status(accountId, operationId, token), storedStatusResult),
    ];
  } finally {
    if (timer !== undefined) clock.clearTimer(timer);
  }
}

// Wildcard match for one table cell: `*` alone, an exact value, or a list of exact values.
const cellMatches = (value, cell) => cell === '*' ? typeof value === 'string' && value.length > 0
  : (Array.isArray(cell) ? cell.includes(value) : cell === value);

/**
 * PURCHASE_STEPS is the runner's closed routing table for one TP-1 purchase, keyed by the operation's `status`, its
 * protocol `stage` and the last completed local step. `next` names the one next call, or a stop: `poll` re-observes the
 * reported payment, `success` is the verified Deliverable, `agreementCommitPending` waits and rechecks within the token
 * window, `bootstrapFailed` and `agreementRejected` stop refused, and `approval` and `paymentHandoff` drive the payment.
 * A pair no row names stops the run.
 */
export const PURCHASE_STEPS = Object.freeze([
  Object.freeze({ status: 'agreement_pending', stage: 'identity', completed: 'prepare', next: 'agreementBeginRequest' }),
  Object.freeze({ status: 'agreement_pending', stage: 'identity', completed: 'agreementBeginRequest', next: 'agreementBeginAccept' }),
  Object.freeze({ status: 'agreement_pending', stage: 'identity', completed: 'agreementBeginAccept', next: 'agreementIdentity' }),
  Object.freeze({ status: 'agreement_pending', stage: 'identity', completed: 'agreementIdentity', next: 'agreementDelegation' }),
  Object.freeze({ status: 'agreement_pending', stage: 'identity', completed: 'agreementDelegation', next: 'agreementIdentityAccept' }),
  Object.freeze({ status: 'agreement_pending', stage: 'identity', completed: 'agreementIdentityAccept', next: 'agreementContextAccept' }),
  Object.freeze({ status: 'agreement_pending', stage: 'identity', completed: 'agreementContextAccept', next: 'agreementPlan' }),
  Object.freeze({ status: 'agreement_pending', stage: 'agreement-signing', completed: 'agreementPlan', next: 'agreementSubmit' }),
  Object.freeze({ status: 'agreement_pending', stage: ['agreement-signing', 'agreement-anchored'], completed: 'agreementSubmit', next: 'agreementCommitPending' }),
  Object.freeze({ status: 'awaiting_approval', stage: 'seller-committed', completed: 'agreementSubmit', next: 'approval' }),
  Object.freeze({ status: 'payment_handoff', stage: 'seller-committed', completed: 'approve', next: 'paymentHandoff' }),
  Object.freeze({ status: 'broadcast_reported', stage: ['seller-committed', 'payment-observed', 'payment-evidenced',
    'native-payment-evidence-held', 'delivery-ready', 'delivered'], completed: ['reportWalletResult', 'verify-deal-poll'], next: 'poll' }),
  Object.freeze({ status: 'settled_verified', stage: ['seller-committed', 'payment-observed', 'payment-evidenced', 'native-payment-evidence-held', 'delivered-evidence-pending'],
    completed: ['reportWalletResult', 'verify-deal-poll'], next: 'poll' }),
  Object.freeze({ status: 'settled_verified', stage: DELIVERY_STAGES, completed: ['reportWalletResult', 'verify-deal-poll'], next: 'success' }),
  Object.freeze({ status: '*', stage: 'bootstrap-failed', completed: '*', next: 'bootstrapFailed' }),
  Object.freeze({ status: 'agreement_rejected', stage: '*', completed: '*', next: 'agreementRejected' }),
]);

// The record step name for a completed local step, so a stop names a value the result writer admits.
const RECORD_STEP_OF = Object.freeze({
  prepare: 'prepare', agreementBeginRequest: 'agreement-begin-request', agreementBeginAccept: 'agreement-begin-accept',
  agreementIdentity: 'agreement-identity', agreementDelegation: 'agreement-delegation',
  agreementIdentityAccept: 'agreement-identity-accept', agreementContextAccept: 'agreement-context-accept', agreementPlan: 'agreement-plan', agreementSubmit: 'agreement-submit', approve: 'payment-approval',
  reportWalletResult: 'payment-report', 'verify-deal-poll': 'verify-deal-poll',
});

/**
 * resolveNextStep(operation, completedStep) returns the next-call token `PURCHASE_STEPS` names for the operation's
 * status and protocol stage and the last completed local step, or null when no row matches.
 */
export function resolveNextStep(operation, completedStep) {
  const status = operation?.status, stage = operation?.state?.protocol?.stage;
  const next = PURCHASE_STEPS.find((row) => cellMatches(status, row.status) && cellMatches(stage, row.stage)
    && cellMatches(completedStep, row.completed))?.next ?? null;
  return next === 'success' && !purchaseDelivered(operation) ? 'poll' : next;
}

export async function driveTwoSidedVetStep({ operation, operationId, token, vetStep, sign }) {
  if (operation?.terms?.protocol?.partyCheck !== 'two-sided') return operation;
  const asked = await vetStep({ operationId, token });
  if (asked?.message == null) return asked?.operation ?? operation;
  const signature = await sign(asked.message);
  // An absent answer would ask for the message again. Only the service can submit decoded bytes.
  if (typeof signature !== 'string') throw refusalError('bad_signature', 'the wallet did not return a Vet signature');
  const done = await vetStep({ operationId, token, signature });
  return done?.operation ?? operation;
}

function twoSidedContextOpen(operation) {
  const context = operation?.state?.protocol?.contextAcceptance;
  return operation?.terms?.protocol?.partyCheck === 'two-sided' && Boolean(context) && !context.resolved;
}

const refusalError = (code, message, options) => Object.assign(new Error(message, options), { code });

// A purchase can stay agreement_pending so the buyer can cancel it even when this run cannot obtain a commitment.
function commitmentStopCode(operation) {
  const p = operation.state.protocol;
  const last = p.attempts?.at(-1);
  if (p.stage === 'agreement-signing' && last?.step === 'agreement' && last.outcome === 'indeterminate') {
    // The wallet bridge records the CREATE result in the anchor attempt's reason. A refused confirmation
    // leaves a signed intent for readback, but no broadcast for the seller to commit against.
    if (last.reason === 'agreement-anchor: confirm_rejected') return 'agreement_commit_pending';
    if (last.reason === 'agreement-anchor: write-fee-cap'
      || (last.reason?.startsWith('agreement-anchor: ') && last.reason.endsWith(' (write-fee-cap)'))) return 'write-fee-cap';
  }
  if (p.sessionBegin?.scope) {
    const route = DACS_SELLER_HTTP_PATHS.commitments;
    const [latest] = routeEntries(p, route);
    const refusal = latest?.[1].refusal;
    if (refusal && !refusedWithoutResult(route, refusal)) return 'commitment_required';
    // The saved attempt and seller session use epoch time. The run clock is monotonic.
    const at = Date.parse(last?.at);
    if (p.sessionCommandCapability && p.sessionBegin.approvalSnapshot && at >= sellerSessionEnd(p)) return 'session_key_expired';
    if (operation.terms?.approvalExpiresAt && at > paymentPossibleUntil(operation)) return 'payment_time_too_short';
  }
  return null;
}

// The order record's one confirmation request was made and no confirmed record came back. Only the saved purchase can show that nothing was paid.
function openRecordMessage({ status, state: { protocol: p } }) {
  if (p.stage !== 'agreement-signing' || p.walletAnchorClaimed !== true) return undefined;
  const unpaid = status === 'agreement_pending' && !p.nativePaymentLaneIssued && !p.nativePaymentRequestHash;
  return `The order record is still open: its one confirmation request failed or got no answer yet, and it is never made again; running the same command again only looks whether the record arrived after all. ${unpaid
    ? 'Nothing was paid. To order anew' : 'It is not known whether anything was paid, so check the wallet\'s payments first. To order anew after that'}, run buy with a new --state-dir.`;
}

/**
 * createRunRecord(startedAt) returns the mutable run record `runPurchase` and the command fill:
 * `{ startedAt, endedAt, purchaseId, steps, transactions, readback, stop, seller, success, step(step, outcome, code,
 * causeCode), transaction(step, hash) }`. It carries only the result writer's allowlisted fields.
 */
export function createRunRecord(startedAt) {
  const record = {
    startedAt, endedAt: null, purchaseId: null, steps: [], transactions: [], readback: [], stop: null,
    seller: { exitCode: null }, success: false,
    step(step, outcome, code, causeCode) {
      record.steps.push({ step, outcome, ...(code === undefined ? {} : { code }), ...(causeCode === undefined ? {} : { causeCode }) });
    },
    transaction(step, hash) { record.transactions.push({ step, hash }); },
  };
  return record;
}

const CREATE_HASH = /^[0-9a-f]{64}$/;
const PAYMENT_HELD = 'The payment is still unresolved. The wallet remains held. Do not pay again.';
const SLEEP = Symbol('purchase poll wait');

const sleep = (clock, ms, latch) => new Promise((resolve) => {
  if (latch?.stopped()) { resolve(SLEEP); return; }
  let settled = false, timer, unsubscribe;
  const finish = () => {
    if (settled) return;
    settled = true;
    if (timer !== undefined) clock.clearTimer(timer);
    unsubscribe?.();
    resolve(SLEEP);
  };
  timer = clock.setTimer(finish, ms);
  if (settled) return;
  unsubscribe = latch?.subscribe?.(finish);
});

function recordAnchorHashes(record, operation) {
  const pushUnique = (hash) => {
    if (typeof hash !== 'string' || !CREATE_HASH.test(hash)) return;
    if (!record.transactions.some((entry) => entry.step === 'agreement-submit' && entry.hash === hash)) {
      record.transaction('agreement-submit', hash);
    }
  };
  pushUnique(operation?.state?.protocol?.agreement?.anchorReceipt?.transactionRef?.value);
  const tuple = operation?.state?.protocol?.commitment?.anchoredB64;
  if (tuple) {
    const commitment = JSON.parse(Buffer.from(tuple, 'base64').toString('utf8'));
    pushUnique(commitment?.anchorReceipt?.transactionRef?.value);
  }
}

// Determines the safe entry point and preloaded signatures for a retained open purchase without re-signing saved items.
function planResumeEntry(operation) {
  const status = operation?.status;
  const p = operation?.state?.protocol ?? {};
  const stage = p.stage;
  const bad = (code, message, unknown = false) => ({ error: Object.assign(new Error(message), { code, ...(unknown ? { stage: 'resume-unknown' } : {}) }) });
  const handoffRefused = (entry) => p.delegatedCommandHandoffs?.[entry?.requestId]?.refusal;

  if (status === 'agreement_pending' && stage === 'identity') {
    if (!p.sessionBegin?.claim || p.sessionBegin.refusal) {
      if (p.sessionDelegation || p.buyerBundle || p.planned) return bad('invalid_state', 'missing retained session claim');
      const savedProof = p.sessionBegin?.body?.buyerProof?.signature;
      if (typeof savedProof === 'string' && savedProof.length > 0) {
        return { completed: 'agreementBeginRequest', savedBeginProofSignature: savedProof };
      }
      return { completed: 'prepare' };
    }
    if (!p.sessionDelegation?.signature) {
      if (p.identity || p.challenge || p.buyerBundle) return bad('invalid_state', 'missing retained delegation');
      return { completed: 'agreementBeginAccept' };
    }
    if (!p.identity || !p.challenge || p.sessionDelegation.bootstrapRefusal) {
      return { completed: 'agreementIdentity', savedDelegationSignature: p.sessionDelegation.signature };
    }
    if (p.buyerBundle && p.buyerBundle.sessionNonce !== p.challenge.sessionNonce) {
      return bad('challenge_unverified', 'the saved nonce differs from the signed presentation');
    }
    if (p.sessionBegin?.scope && p.sessionBegin?.body?.scope && canonicalize(p.sessionBegin.scope) !== canonicalize(p.sessionBegin.body.scope)) {
      return bad('invalid_state', 'the seller session scope differs from the signed begin request');
    }
    const savedPresentation = p.buyerBundle?.presentation?.signatures?.[0]?.signature;
    const hasPresentation = typeof savedPresentation === 'string' && savedPresentation.length > 0;
    if (!hasPresentation && (p.buyerBundle || p.sessionCommandCapability || p.contextChallenge || p.planned)) {
      return bad('bad_signature', 'missing retained identity presentation');
    }
    if (!p.contextChallenge?.answer || p.sessionDelegation.identityRefusal || handoffRefused(p.contextChallenge)) {
      return { completed: 'agreementDelegation', identityMessage: p.identity?.message ?? null, presentationSignature: hasPresentation ? savedPresentation : null };
    }
    if (!p.contextAcceptance?.resolved || handoffRefused(p.contextAcceptance)) {
      return { completed: 'agreementIdentityAccept', presentationSignature: hasPresentation ? savedPresentation : null };
    }
    return { completed: 'agreementContextAccept', presentationSignature: hasPresentation ? savedPresentation : null };
  }
  if (status === 'agreement_pending' && (stage === 'agreement-signing' || stage === 'agreement-anchored')) {
    if (p.signatures?.agreement) return { completed: 'agreementSubmit', waitBeforeCommitCheck: false };
    if (stage === 'agreement-signing' && p.planned) {
      const savedPresentation = p.buyerBundle?.presentation?.signatures?.[0]?.signature;
      if (typeof savedPresentation !== 'string' || !savedPresentation) return bad('bad_signature', 'missing retained identity presentation');
      return { action: 'replanAgreement', presentationSignature: savedPresentation };
    }
    return bad('unexpected_purchase_state', 'the saved Agreement state cannot be resumed', true);
  }
  if (status === 'awaiting_approval' && stage === 'seller-committed') return { completed: 'agreementSubmit' };
  if (status === 'approved' && stage === 'seller-committed') return { action: 'resumeApproved' };
  if (paymentPending(status)) return { action: 'recoverPayment' };
  if (status === 'settled_verified') return { completed: 'verify-deal-poll', forcePoll: true };
  return bad('unexpected_purchase_state', 'the saved purchase state cannot be resumed', true);
}

// Only the client marks an unsigned operation_uncertain answer. A status of 503 alone says nothing about the command.
function undecidedContext(operation, operationId) {
  const p = operation?.state?.protocol, id = p?.contextAcceptance?.requestId;
  const entry = p?.delegatedCommandHandoffs?.[id], request = p?.sellerRequests?.[sessionRequestKey(id)];
  if (operation?.id !== operationId || operation.status !== 'agreement_pending' || p?.stage !== 'identity'
    || !id || p.contextAcceptance.resolved || p.sellerSuspension
    || entry?.route !== DACS_SELLER_HTTP_PATHS.context || entry.stage !== 'pending' || entry.answer || entry.refusal
    || request?.undecided !== true || request.answer || !request.attemptId || !Number.isSafeInteger(request.sentAt)
    || !entry.bodyB64 || entry.bodyB64 !== request.bodyB64) return null;
  const end = Math.min(sellerSessionEnd(p), Date.parse(operation.terms.approvalExpiresAt), Date.parse(operation.expiresAt),
    p.sessionDelegation.payload.expiresAt - SELLER_DELEGATION_SAFETY_MARGIN_MS);
  const { bodyB64, attemptId, sentAt } = request;
  return Number.isSafeInteger(end) ? { id, bodyB64, attemptId, sentAt, end } : null;
}

const sameCommand = (a, b) => a.id === b.id && a.bodyB64 === b.bodyB64;

async function waitForContext(clock, latch, until) {
  while (!latch.stopped()) {
    const ms = until - Date.now();
    if (ms <= 0) return;
    let timer, unsubscribe;
    try {
      await new Promise((resolve) => {
        timer = clock.setTimer(resolve, ms);
        unsubscribe = latch.subscribe(resolve);
      });
    } finally {
      clock.clearTimer(timer);
      unsubscribe?.();
    }
  }
}

/**
 * runPurchase({ buyer, passiveReadback, latch, record, selection, clock }) drives one retained TP-1 purchase from
 * `prepare` through the closed `PURCHASE_STEPS` table. On the full path the wallet signs the begin, delegation
 * and identity messages once each, and the plan reuses the identity signature. The approval challenge and its
 * exact-content wallet transfer lead to one `reportWalletResult`, a bounded active `verifyDeal` poll if needed and
 * one passive readback. The token comes only from `buyer.soleRetainedPurchase()` after `prepare`. The 14-minute window
 * starts at the monotonic reading before `prepare` and is shared with the poll and the readback. A saved context can
 * shorten it to the time left from the original preparation. Repeated steps outside polling and success stop the run
 * (`step_repeated`). Context acceptance may ask again for the same undecided command within the session and approval
 * limits. Commitment rechecks retry transient unknown outcomes within the attempt and time limits. Resolves the same
 * record. `record.success` is true only for an authenticated Deliverable followed by a verified passive payment
 * observation. Rejects with TypeError for a missing buyer, buyer service, wallet, required selection field or clock.
 */
export function runPurchase(options) {
  return drivePurchase({ ...options, resumed: null });
}

/**
 * resumePurchase({ buyer, passiveReadback, latch, record, selection, clock, retained, tokenWindowEnd }) continues one
 * already-saved open purchase from its persisted stage without re-signing saved signatures, re-asking approval after
 * `approved`, or calling the wallet again once payment reached `payment_handoff`. Shares the original 14-minute token
 * window via `tokenWindowEnd`. With `late`, for a payment handed out before that window ended, `tokenWindowEnd` only bounds
 * the run: the payment is read back through the buyer's account, because the handoff token no longer authenticates.
 * For an unsettled payment the CLI defers the seller and its endpoint until recovery needs delivery.
 */
export function resumePurchase({ buyer, paymentGuard, passiveReadback, latch, record, selection, clock, retained, tokenWindowEnd, late = false, startSeller, onHeld }) {
  if (!retained?.operation || typeof retained.operationId !== 'string' || typeof retained.token !== 'string' || retained.accountId !== buyer?.accountId) {
    throw new TypeError('resumePurchase needs retained { accountId, operationId, token, operation } for the composed buyer');
  }
  if (typeof tokenWindowEnd !== 'number' || Number.isNaN(tokenWindowEnd)) {
    throw new TypeError('resumePurchase needs a numeric tokenWindowEnd');
  }
  if (late && !PAID_PURCHASE_STATUSES.has(retained.operation.status)) throw new TypeError('a late resume needs a payment that was handed out');
  return drivePurchase({ buyer, paymentGuard, passiveReadback, latch, record, selection, clock, onHeld, resumed: { retained, tokenWindowEnd, late, startSeller } });
}

async function drivePurchase({ buyer, paymentGuard, passiveReadback, latch, record, selection, clock, resumed, onHeld, onPrepared }) {
  if (typeof buyer?.service?.prepare !== 'function' || typeof buyer?.wallet?.request !== 'function' || typeof buyer?.soleRetainedPurchase !== 'function') {
    throw new TypeError('runPurchase needs the composed buyer with a service, wallet and soleRetainedPurchase');
  }
  const requireEndpoint = endpoint => {
    if (endpoint === undefined || endpoint === null) throw new TypeError('runPurchase needs selection.publicEndpoint');
  };
  for (const name of ['accountId', 'listingId', 'version', 'seller', 'idempotencyKey', 'walletAddress', 'protocol']) {
    if (selection?.[name] === undefined || selection[name] === null) throw new TypeError(`runPurchase needs selection.${name}`);
  }
  if (!resumed?.startSeller || !paymentPending(resumed.retained.operation.status)) requireEndpoint(selection.publicEndpoint);
  if (selection.accountId !== buyer.accountId || selection.walletAddress !== buyer.walletAddress || selection.protocol !== OFFLINE_AGREEMENT_MODE) {
    throw new TypeError('runPurchase selection must match the composed buyer and offline Agreement mode');
  }
  if (typeof latch?.stopped !== 'function' || typeof latch?.stop !== 'function') throw new TypeError('runPurchase needs the run latch');
  if (typeof clock?.now !== 'function' || typeof clock?.setTimer !== 'function') throw new TypeError('runPurchase needs the monotonic clock');
  if (record === null || typeof record !== 'object' || typeof record.step !== 'function') throw new TypeError('runPurchase needs the run record');

  const startAt = clock.now();
  let tokenWindowEnd = resumed ? resumed.tokenWindowEnd : startAt + TOKEN_WINDOW_MS;
  let operation = null, completed, token = null, operationId = null;
  let delegationMessage = null, identityMessage = null, agreementRequest = null, handoff = null;
  let beginMessage = null, presentationSignature = null;
  let savedBeginProofSignature = null, savedDelegationSignature = null;
  let waitBeforeCommitCheck = true;
  let deliveryVerified = false;
  // True once a payment may have been sent: the wallet was asked to send, or the resumed purchase had handed its payment out.
  let maySent = false;
  let lastCodes = {}, currentStep = 'prepare';
  let pendingResumeSuspensionId = null, commitLiftTried = false, pollLiftTried = false;
  const attempted = new Set();
  const clearLifted = () => { if (!operation?.state?.protocol?.sellerSuspension) pendingResumeSuspensionId = null; };
  const stopSuspended = () => {
    if (latch.stopped()) return false;
    record.step(currentStep === 'prepare' ? 'agreement-submit' : currentStep, 'refused', 'purchase_suspended');
    lastCodes = { code: 'purchase_suspended' };
    latch.stop('refused');
    return false;
  };

  const stopWith = (codes) => { lastCodes = codes; latch.stop(codes.unknown || maySent ? 'unknown-outcome' : 'refused'); };
  const stepOf = (step) => record.step(step, 'ok');
  const refuseStep = (step, error) => {
    // Only a two-sided order has the client's own text here. An ordinary one carries the seller's words, which stay off the screen.
    if (TP1_PROFILE_REVISION !== 'TP-1' && operation?.terms?.protocol?.partyCheck === 'two-sided'
      && error?.code === 'tp1_profile_revision_unknown' && error.name === 'OperationError') onHeld?.(error.message);
    if (error?.code === 'token_window_elapsed' || error?.code === 'active_verification_deadline') {
      const code = error.code === 'token_window_elapsed' && operation?.state?.protocol?.stage === 'delivered-evidence-pending'
        ? 'delivered_evidence_pending' : error.code;
      record.step(step, 'incomplete', code);
      lastCodes = { code, ...(maySent ? { action: UNKNOWN_OUTCOME_ACTION } : {}) };
      latch.stop('unknown-outcome');
      return;
    }
    if (error?.code === 'unresolved_payment') onHeld?.(error.message);
    const { code, causeCode, unknown } = classifyStepError(error);
    record.step(step, unknown ? 'unknown' : 'refused', code, causeCode);
    stopWith({ code, causeCode, unknown });
  };
  const assertActive = () => {
    if (clock.now() >= tokenWindowEnd) {
      latch.stop('unknown-outcome');
      throw refusalError('token_window_elapsed', 'the purchase token window ended');
    }
    if (latch.stopped()) throw refusalError('run_stopped', 'the purchase run stopped');
  };
  const activeCall = async (call) => {
    assertActive();
    const answer = await call();
    assertActive();
    return answer;
  };
  const recordPaymentHash = (hash) => {
    const valid = typeof hash === 'string' && CREATE_HASH.test(hash);
    if (valid && !record.transactions.some(tx => tx.step === 'payment-report')) record.transaction('payment-report', hash);
    return valid;
  };
  const acceptDelivery = () => {
    deliveryVerified = true;
    record.step('verify-deal-poll', 'ok', 'authenticated_deliverable');
  };
  const sign = async (message) => {
    const answer = await activeCall(() => buyer.wallet.request({ method: 'sign', params: [message] }));
    if (answer?.success !== true) throw refusalError(answer?.error?.code ?? 'wallet_sign_refused', 'the wallet refused the signature request');
    return answer.data?.signature ?? answer.data;
  };
  const readback = async (passiveService) => {
    if (resumed?.late) {
      // The passive service's own reads need the token that ended; this one reads for the account and writes nothing.
      const { status } = await buyer.service.verifyDealPassive({ accountId: selection.accountId, operationId, stage: 'payment' });
      record.readback = [{ read: 'verify-deal', ...(status === 'verified' ? { result: 'verified', code: 'payment_only' } : { result: 'unknown' }) }];
    } else record.readback = await readbackPurchase({ service: passiveService, accountId: selection.accountId, operationId, token, clock, tokenWindowEnd });
    const verified = !record.readback.some((row) => row.result === 'incomplete')
      && record.readback.some((row) => row.read === 'verify-deal' && row.result === 'verified');
    record.step('readback', verified ? 'ok' : 'incomplete');
    return verified;
  };
  const stillReported = () => resumed && maySent && operation?.status === 'broadcast_reported';
  const recoverFromHandoff = async () => {
    currentStep = 'payment-report';
    maySent = true;
    const id = pendingResumeSuspensionId, request = { accountId: selection.accountId, operationId };
    const settle = () => buyer.service.settleRetainedPayment(request);
    const samePurchase = row => row?.id === operationId && row.accountId === request.accountId;
    // Both recheck and cancel may discover inclusion and try to reach the seller before it is bound.
    const readBeforeSeller = async call => {
      try { return await activeCall(call); }
      catch (error) {
        if (error?.code !== 'selection_unbound') throw error;
        return activeCall(settle);
      }
    };
    let answer;
    try {
      answer = resumed.late ? await activeCall(settle)
        : await readBeforeSeller(() => buyer.service.protocolRecheck({ operationId, token, ...(id ? { resumeSuspensionId: id } : {}) }));
      // The late settlement read proves inclusion only. A reported transfer may instead have proved non-execution.
      if (resumed.late && answer?.operation?.status === 'broadcast_reported') {
        if (!samePurchase(answer.operation)) throw refusalError('retained_purchase_mismatch', 'the payment read returned a different purchase');
        recordPaymentHash(answer.verification?.txHash);
        answer = await readBeforeSeller(() => buyer.service.verifyDeal(request));
      }
    } catch (error) {
      // An uncertain recheck still needs proof from the buyer that no transfer was issued.
      if (error?.code !== 'payment_recovery_uncertain' || !buyer.cancelUnissuedPayment) throw error;
    }
    operation = answer?.operation ?? operation;
    if (!samePurchase(operation)) throw refusalError('retained_purchase_mismatch', 'the payment read returned a different purchase');
    recordPaymentHash(answer?.verification?.txHash);
    if (operation.status === 'payment_handoff' || operation.status === 'payment_uncertain') {
      const result = await readBeforeSeller(() => buyer.cancelUnissuedPayment?.());
      const matched = samePurchase(result?.operation);
      if (matched && !result.release && result.cancelled === true && result.operation.status === 'cancelled') {
        maySent = false;
        record.step('payment-report', 'refused', 'purchase_cancelled');
        lastCodes = { code: 'purchase_cancelled' };
        latch.stop('refused');
        return { done: true };
      }
      // The client's final check under the wallet lock can find the payment instead of closing it.
      const paid = matched && result.operation.status === 'settled_verified' && result.verification?.outcome === 'verified';
      const reported = matched && result.operation.status === 'broadcast_reported';
      if ((!paid && !reported) || result.cancelled === true || result.release) {
        record.step('payment-report', 'unknown', 'payment_recovery_uncertain');
        stopWith({ code: 'payment_recovery_uncertain', unknown: true });
        return { done: true };
      }
      answer = result;
      operation = result.operation;
      recordPaymentHash(result.verification?.txHash);
    }
    clearLifted();
    if (!resumed.late && id && operation?.status === 'settled_verified' && operation?.state?.protocol?.sellerSuspension) {
      pollLiftTried = true; stopSuspended(); return { done: true };
    }
    const verification = answer?.verification;
    if (verification?.outcome === 'verified' && purchaseDelivered(operation)) {
      stepOf('payment-report');
      acceptDelivery();
      return { done: true };
    }
    if (operation?.status === 'broadcast_reported' || operation?.status === 'settled_verified') {
      stepOf('payment-report');
      completed = 'reportWalletResult';
      return { done: false, forcePoll: true };
    }
    record.step('payment-report', 'unknown', 'unexpected_purchase_state');
    stopWith({ code: 'unexpected_purchase_state', unknown: true });
    return { done: true };
  };

  // Nothing is prepared, signed or sent once the run is stopped; a stop before `prepare` has no token and no readback.
  if (latch.stopped()) {
    record.stop = { reason: latch.reason() ?? 'none' };
    return record;
  }

  const remainingWindowMs = Math.max(0, tokenWindowEnd - startAt);
  if (resumed && clock.now() >= tokenWindowEnd) {
    record.purchaseId = resumed.retained.operationId;
    record.step('readback', 'incomplete', 'token_window_elapsed');
    latch.stop('unknown-outcome');
    record.stop = { reason: 'unknown-outcome', code: 'token_window_elapsed' };
    record.success = false;
    return record;
  }

  let tokenTimer = clock.setTimer(() => latch.stop('unknown-outcome'), remainingWindowMs);
  try {
    let forcePoll = false;
    let resumeAction = null;
    let prepared;
    if (!resumed) {
      try {
        prepared = await buyer.service.prepare({ accountId: selection.accountId, listingId: selection.listingId, version: selection.version,
          seller: selection.seller, idempotencyKey: selection.idempotencyKey, walletAddress: selection.walletAddress, protocol: selection.protocol });
      } catch (error) { refuseStep('prepare', error); return await finish(); }
      operation = prepared?.operation;
      const retained = buyer.soleRetainedPurchase();
      if (operation?.id === undefined || retained?.operationId !== operation.id || retained?.accountId !== selection.accountId) {
        refuseStep('prepare', refusalError('retained_purchase_mismatch', 'the retained purchase is not the one just prepared'));
        return await finish();
      }
      operationId = retained.operationId;
      token = retained.token;
      record.purchaseId = operation.id;
      onPrepared?.();
      stepOf('prepare');
      completed = 'prepare';
    } else {
      operation = resumed.retained.operation;
      operationId = resumed.retained.operationId;
      token = resumed.retained.token;
      record.purchaseId = operationId;
      if (hasNonHostSuspension(operation)) { stopSuspended(); return await finish(); }
      maySent = PAID_PURCHASE_STATUSES.has(operation?.status);
      pendingResumeSuspensionId = resumableHostSuspensionId(operation);
      const entry = planResumeEntry(operation);
      if (entry.error) { refuseStep('prepare', entry.error); return await finish(); }
      completed = entry.completed;
      savedBeginProofSignature = entry.savedBeginProofSignature ?? null;
      savedDelegationSignature = entry.savedDelegationSignature ?? null;
      identityMessage = entry.identityMessage ?? null;
      presentationSignature = entry.presentationSignature ?? null;
      waitBeforeCommitCheck = entry.waitBeforeCommitCheck ?? true;
      resumeAction = entry.action ?? null;
      forcePoll = entry.forcePoll === true;
      if (!resumed.late && pendingResumeSuspensionId !== null && completed !== 'agreementSubmit'
        && (operation?.status === 'agreement_pending' || operation?.status === 'settled_verified')) {
        if (typeof buyer.service.protocolRecheck !== 'function') { stopSuspended(); return await finish(); }
        currentStep = forcePoll ? 'verify-deal-poll' : 'prepare';
        try {
          const answer = await activeCall(() => buyer.service.protocolRecheck({ operationId, token, resumeSuspensionId: pendingResumeSuspensionId }));
          operation = answer?.operation ?? operation;
          clearLifted();
          if (operation?.state?.protocol?.sellerSuspension) { stopSuspended(); return await finish(); }
        } catch (error) { refuseStep(currentStep, error); return await finish(); }
      }
    }

    if (resumeAction === 'replanAgreement') {
      try {
        currentStep = 'agreement-plan';
        const answer = await activeCall(() => buyer.service.agreementPlan({ operationId, token, signature: presentationSignature }));
        operation = answer.operation;
        agreementRequest = answer.request;
        stepOf('agreement-plan');
        completed = 'agreementPlan';
        resumeAction = null;
      } catch (error) { refuseStep(currentStep, error); return await finish(); }
    }

    if (resumeAction === 'resumeApproved') {
      try {
        currentStep = 'payment-approval';
        paymentGuard?.reserve(operationId);
        const answer = await activeCall(() => buyer.service.prepareHandoff({ operationId, token }));
        if (answer?.refused === 'native_payment_already_issued') {
          resumeAction = 'recoverPayment';
        } else if (answer?.payload === undefined || answer.payload === null) {
          throw refusalError(answer?.refused ?? 'payment_handoff_refused', 'the purchase service returned no payment payload');
        } else {
          handoff = answer;
          operation = answer.operation ?? operation;
          completed = 'approve';
          resumeAction = null;
        }
      } catch (error) { refuseStep(currentStep, error); return await finish(); }
    }

    if (resumeAction === 'recoverPayment') {
      try {
        const outcome = await recoverFromHandoff();
        if (outcome.done) return await finish();
        if (resumed.startSeller) requireEndpoint(await activeCall(resumed.startSeller));
        forcePoll = outcome.forcePoll === true;
      } catch (error) { refuseStep(error?.step ?? currentStep, error); return await finish(); }
    }

    if (forcePoll) {
      currentStep = 'verify-deal-poll';
      try {
        const verified = await poll((answer) => {
          operation = answer.operation ?? operation;
          return answer.verification;
        });
        if (verified) return await finish();
        if (latch.stopped()) return await finish();
        completed = 'verify-deal-poll';
      } catch (error) { refuseStep(currentStep, error); return await finish(); }
    }

    // Only an idempotent prepare needs to restore the presentation and bound the window here.
    const protocol = operation.state?.protocol;
    if (!resumed && prepared.created === false && operation.status === 'agreement_pending' && protocol?.stage === 'identity' && protocol.contextAcceptance) {
      currentStep = 'agreement-context-accept';
      presentationSignature = protocol.buyerBundle?.presentation?.signatures?.[0]?.signature;
      completed = 'agreementIdentityAccept';
      const left = Date.parse(operation.terms?.preparedAt) + TOKEN_WINDOW_MS - Date.now();
      if (!presentationSignature || !Number.isSafeInteger(left)) throw refusalError('retained_purchase_mismatch', 'the retained context cannot be continued');
      tokenWindowEnd = Math.min(tokenWindowEnd, clock.now() + left);
      clock.clearTimer(tokenTimer);
      tokenTimer = clock.setTimer(() => latch.stop('unknown-outcome'), Math.max(0, tokenWindowEnd - clock.now()));
    }

    for (;;) {
      if (latch.stopped()) break;
      if (clock.now() >= tokenWindowEnd) {
        record.step(RECORD_STEP_OF[completed] ?? 'prepare', 'incomplete', 'token_window_elapsed');
        latch.stop('unknown-outcome');
        break;
      }
      const next = resolveNextStep(operation, completed);
      if (next !== 'poll' && next !== 'success') {
        // Forward rows (including a pending Agreement commit) win. An earlier target may only refuse.
        const repeated = next === null && PURCHASE_STEPS.some((row) => attempted.has(row.next)
          && cellMatches(operation?.status, row.status) && cellMatches(operation?.state?.protocol?.stage, row.stage));
        if (repeated || attempted.has(next)) {
          record.step(RECORD_STEP_OF[completed] ?? 'prepare', 'refused', 'step_repeated');
          latch.stop('refused');
          break;
        }
        attempted.add(next);
      }
      try {
        if (next === 'agreementBeginRequest') {
          currentStep = 'agreement-begin-request';
          const answer = await activeCall(() => buyer.service.agreementBeginRequest({ operationId, token, address: selection.walletAddress }));
          operation = answer.operation;
          beginMessage = answer.message;
          stepOf('agreement-begin-request'); completed = 'agreementBeginRequest';
        } else if (next === 'agreementBeginAccept') {
          currentStep = 'agreement-begin-accept';
          const buyerProofSignature = savedBeginProofSignature ?? await sign(beginMessage);
          savedBeginProofSignature = null;
          const answer = await activeCall(() => buyer.service.agreementBeginAccept({ operationId, token, buyerProofSignature }));
          operation = answer.operation;
          stepOf('agreement-begin-accept'); completed = 'agreementBeginAccept';
        } else if (next === 'agreementIdentity') {
          currentStep = 'agreement-identity';
          const answer = await activeCall(() => buyer.service.agreementIdentity({ operationId, token, address: selection.walletAddress }));
          operation = answer.operation;
          delegationMessage = answer.delegation?.message;
          stepOf('agreement-identity'); completed = 'agreementIdentity';
        } else if (next === 'agreementDelegation') {
          currentStep = 'agreement-delegation';
          const delegationSignature = savedDelegationSignature ?? await sign(delegationMessage);
          savedDelegationSignature = null;
          const answer = await activeCall(() => buyer.service.agreementDelegation({ operationId, token, delegationSignature }));
          operation = answer.operation;
          identityMessage = answer.message;
          stepOf('agreement-delegation'); completed = 'agreementDelegation';
        } else if (next === 'agreementIdentityAccept') {
          currentStep = 'agreement-identity-accept';
          if (operation.terms.protocol?.partyCheck === 'two-sided' && presentationSignature == null && !identityMessage) throw refusalError('identity_signature_unknown', 'The identity signature is not available. Check the purchase before continuing.');
          presentationSignature = presentationSignature ?? await sign(identityMessage);
          const answer = await activeCall(() => buyer.service.agreementIdentityAccept({ operationId, token, presentationSignature }));
          operation = answer.operation;
          stepOf('agreement-identity-accept'); completed = 'agreementIdentityAccept';
        } else if (next === 'agreementContextAccept') {
          currentStep = 'agreement-context-accept';
          const answer = await acceptContext();
          if (latch.stopped()) break;
          operation = await driveTwoSidedVetStep({ operation: answer.operation, operationId, token, sign,
            vetStep: (input) => activeCall(() => buyer.service.vetStep(input)) });
          // The seller's answer waited for the buyer's signed check. Ask for that same saved command once more.
          if (twoSidedContextOpen(operation)) {
            const again = await acceptContext({ checkSaved: false });
            if (latch.stopped()) break;
            operation = again.operation;
          }
          if (twoSidedContextOpen(operation)) {
            record.step('agreement-context-accept', 'incomplete', 'agreement_context_missing');
            lastCodes = { code: 'agreement_context_missing' };
            latch.stop('unknown-outcome');
            break;
          }
          stepOf('agreement-context-accept'); completed = 'agreementContextAccept';
        } else if (next === 'agreementPlan') {
          currentStep = 'agreement-plan';
          // A run that stopped here may have left the buyer's own check record unread. With both checks saved this asks and signs nothing.
          if (resumed) operation = await driveTwoSidedVetStep({ operation, operationId, token, sign,
            vetStep: (input) => activeCall(() => buyer.service.vetStep(input)) });
          // The client checks that the plan's presentation is the one the identity accept saved.
          const answer = await activeCall(() => buyer.service.agreementPlan({ operationId, token, signature: presentationSignature }));
          operation = answer.operation;
          agreementRequest = answer.request;
          stepOf('agreement-plan'); completed = 'agreementPlan';
        } else if (next === 'agreementSubmit') {
          currentStep = 'agreement-submit';
          const agreementSignature = await sign(agreementRequest.agreementMessage);
          const anchorSignature = agreementRequest.anchorMessage == null ? null : await sign(agreementRequest.anchorMessage);
          const agreementSignatures = { agreementSignature, ...(anchorSignature === null ? {} : { anchorSignature }) };
          assertActive();
          const answer = await buyer.service.agreementSubmit({ operationId, token, ...agreementSignatures });
          operation = answer.operation;
          recordAnchorHashes(record, operation);
          assertActive();
          stepOf('agreement-submit'); completed = 'agreementSubmit';
        } else if (next === 'agreementCommitPending') {
          currentStep = 'agreement-submit';
          const advanced = await awaitAgreementCommit({ waitBeforeFirst: waitBeforeCommitCheck });
          waitBeforeCommitCheck = true;
          if (advanced) continue;
          break;
        } else if (next === 'approval') {
          currentStep = 'payment-approval';
          paymentGuard?.reserve(operationId);
          const challenge = await activeCall(() => buyer.service.issueApprovalChallenge({ operationId, token, address: selection.walletAddress }));
          const signature = await sign(challenge.message);
          handoff = await activeCall(() => buyer.service.approve({ operationId, token, challengeId: challenge.challengeId, signature }));
          if (handoff?.payload === undefined || handoff.payload === null) throw refusalError(handoff?.refused ?? 'payment_handoff_refused', 'the purchase service returned no payment payload');
          operation = handoff.operation;
          stepOf('payment-approval'); completed = 'approve';
        } else if (next === 'paymentHandoff') {
          currentStep = 'payment-handoff';
          // Bind the one-time request before the wallet can call the key, even if signing times out.
          const { network, domain, buyer: payer } = operation.terms;
          const key = walletLane({ network, chainIdentity: domain.chainIdentity, address: payer.wallet });
          const guard = await activeCall(() => buyer.service.nativePaymentLane({ operationId, token, key }));
          if (operation.terms.protocol?.partyCheck === 'two-sided') {
            if (guard?.record?.stage !== 'broadcast-accepted') throw refusalError('outcome_unknown', 'the wallet guard could not be confirmed');
            assertActive();
          }
          maySent = true;
          paymentGuard?.handOut(operationId);
          let sent;
          try {
            sent = await buyer.wallet.request({ method: 'sendTransaction', params: [handoff.payload] },
              { agreedAmountOs: operation?.terms?.price?.amountOs, feeCeilingOs: handoff.paymentFeeCeilingOs });
          } catch (error) { recordPaymentHash(error?.data?.hash); throw error; }
          // A failed answer can name the transaction too; its data makes a rejected broadcast an unknown outcome.
          const txHash = sent?.data?.hash, named = recordPaymentHash(txHash);
          if (sent?.success !== true) throw Object.assign(refusalError(sent?.error?.code ?? 'wallet_send_refused', 'the wallet did not confirm the payment'), { data: sent?.data });
          if (!named) throw refusalError('wallet_result_invalid', 'the wallet reported no transaction hash');
          assertActive();
          stepOf('payment-handoff');
          currentStep = 'payment-report';
          const reported = await activeCall(() => buyer.service.reportWalletResult({ operationId, token, txHash }));
          operation = reported.operation; clearLifted(); stepOf('payment-report'); completed = 'reportWalletResult';
        } else if (next === 'success') {
          acceptDelivery();
          break;
        } else if (next === 'poll') {
          currentStep = 'verify-deal-poll';
          const verified = await poll((answer) => {
            operation = answer.operation ?? operation;
            return answer.verification;
          });
          if (verified) { completed = 'verify-deal-poll'; break; }
          if (latch.stopped()) break;
          // A pair outside the poll rows: route once more without polling.
          continue;
        } else if (next === 'bootstrapFailed') {
          record.step(RECORD_STEP_OF[completed] ?? 'prepare', 'refused', 'bootstrap_failed');
          latch.stop('refused');
          break;
        } else if (next === 'agreementRejected') {
          record.step(RECORD_STEP_OF[completed] ?? 'agreement-submit', 'refused', 'agreement_rejected');
          lastCodes = { code: 'agreement_rejected' };
          latch.stop('refused');
          break;
        } else {
          record.step(RECORD_STEP_OF[completed] ?? 'prepare', 'unknown', 'unexpected_purchase_state');
          latch.stop('unknown-outcome');
          break;
        }
      } catch (error) { refuseStep(currentStep, error); break; }
    }
    return await finish();
  } catch (error) {
    refuseStep(currentStep, error);
    return await finish();
  } finally {
    clock.clearTimer(tokenTimer);
  }

  // The client may have sent the same command several times within one call. Count the gap from its last saved send.
  async function acceptContext({ checkSaved = true } = {}) {
    const read = async () => (await activeCall(() => buyer.service.status(selection.accountId, operationId, token))).operation;
    const waiting = checkSaved && (resumed ? undecidedContext(operation, operationId) : operation.state.protocol.contextAcceptance);
    let pending = waiting ? stillUndecided() : null;
    let previous, until = Infinity;
    while (!latch.stopped()) {
      if (pending) {
        const saved = undecidedContext(operation, operationId);
        if (!saved || (previous && (!sameCommand(previous, saved) || previous.attemptId === saved.attemptId))) throw pending;
        const end = Math.min(until, saved.end, Date.now() + Math.floor(tokenWindowEnd - clock.now()));
        if (Date.now() >= end) throw pending;
        if (end < until) process.stderr.write(`Waiting for the seller's context answer until ${new Date(end).toISOString()}\n`);
        until = end;
        await waitForContext(clock, latch, Math.min(until, saved.sentAt + REASK_GAP_MS));
        if (latch.stopped()) break;
        if (Date.now() >= until) throw pending;
        const current = undecidedContext(await read(), operationId);
        if (!current || !sameCommand(current, saved) || current.attemptId !== saved.attemptId
          || current.sentAt !== saved.sentAt || Date.now() >= Math.min(until, current.end)) throw pending;
        previous = saved;
      }
      try { return await activeCall(() => buyer.service.agreementContextAccept({ operationId, token })); }
      catch (error) {
        if (error?.code !== 'seller_command_answer_invalid' || error.details?.unsignedStatus !== 503 || latch.stopped()) throw error;
        pending = error;
        operation = await read();
      }
    }
  }

  // Bounded wait for the seller's commitment via protocolRecheck (may issue the single Agreement CREATE from saved signatures; requests no new signatures or payment).
  async function awaitAgreementCommit({ waitBeforeFirst }) {
    const stopPending = (code = 'agreement_commit_pending') => {
      if (latch.stopped()) return false;
      if (clock.now() >= tokenWindowEnd) {
        record.step('agreement-submit', 'incomplete', 'token_window_elapsed');
        lastCodes = { code: 'token_window_elapsed' };
        latch.stop('unknown-outcome');
        return false;
      }
      record.step('agreement-submit', 'refused', code);
      record.pendingMessage = openRecordMessage(operation); // for the screen only, never in the result file
      lastCodes = code === 'agreement_commit_pending' ? { code, action: CONTINUE_SAME_COMMAND_ACTION } : { code };
      latch.stop('refused');
      return false;
    };
    const end = Math.min(tokenWindowEnd, clock.now() + COMMIT_WAIT_DEADLINE_MS);
    let attempts = 0;
    let wait = waitBeforeFirst;
    for (;;) {
      if (latch.stopped()) return false;
      if (operation?.state?.protocol?.sellerSuspension) {
        if (pendingResumeSuspensionId === null || hasNonHostSuspension(operation) || commitLiftTried) return stopSuspended();
        wait = false;
      }
      const code = commitmentStopCode(operation);
      if (code) return stopPending(code);
      if (typeof buyer.service.protocolRecheck !== 'function' || attempts >= COMMIT_WAIT_MAX_ATTEMPTS || clock.now() >= end) return stopPending();
      if (wait) {
        const remaining = end - clock.now();
        if (remaining <= 0) return stopPending();
        await sleep(clock, Math.min(COMMIT_WAIT_INTERVAL_MS, remaining), latch);
        if (latch.stopped()) return false;
        if (clock.now() >= end) return stopPending();
      }
      wait = true;
      attempts += 1;
      const resumeSuspensionId = pendingResumeSuspensionId;
      if (resumeSuspensionId) commitLiftTried = true;
      let expire;
      const expired = new Promise((resolve) => { expire = resolve; });
      const timer = clock.setTimer(() => expire(DEADLINE), Math.max(0, end - clock.now()));
      const unsubscribe = latch.subscribe?.(() => expire(DEADLINE));
      let answer;
      try {
        answer = await activeCall(() => Promise.race([
          Promise.resolve().then(() => buyer.service.protocolRecheck({
            operationId, token, ...(resumeSuspensionId ? { resumeSuspensionId } : {}),
          })), expired,
        ]));
      } catch (error) {
        if (error?.code === 'token_window_elapsed' || error?.code === 'run_stopped' || resumeSuspensionId
          || HOST_STOP_SUSPENSION_CAUSES.has(error?.code) || error?.code === 'profile_not_admitted') throw error;
        if (clock.now() >= tokenWindowEnd) throw refusalError('token_window_elapsed', 'the purchase token window ended');
        if (classifyStepError(error).unknown) continue;
        throw error;
      } finally { unsubscribe?.(); clock.clearTimer(timer); }
      if (answer === DEADLINE || clock.now() >= end) return stopPending();
      operation = answer?.operation ?? operation;
      clearLifted();
      recordAnchorHashes(record, operation);
      if (operation?.status !== 'agreement_pending') return true;
    }
  }

  // One bounded active observation pass: poll while the pair stays in a poll row, stop at the window or the latch.
  async function poll(accept) {
    while (!latch.stopped() && clock.now() < tokenWindowEnd) {
      if (operation?.status === 'settled_verified' && operation?.state?.protocol?.sellerSuspension) {
        if (pollLiftTried || pendingResumeSuspensionId === null || resumableHostSuspensionId(operation) !== pendingResumeSuspensionId
          || typeof (resumed?.late ? buyer.resumePaidHostStop : buyer.service.protocolRecheck) !== 'function') { stopSuspended(); return false; }
        pollLiftTried = true;
        const lifted = await activeCall(() => resumed?.late ? buyer.resumePaidHostStop(pendingResumeSuspensionId)
          : buyer.service.protocolRecheck({ operationId, token, resumeSuspensionId: pendingResumeSuspensionId }));
        operation = lifted?.operation ?? operation; clearLifted();
        if (operation?.state?.protocol?.sellerSuspension) { stopSuspended(); return false; }
        if (lifted?.verification?.outcome === 'verified' && resolveNextStep(operation, 'verify-deal-poll') === 'success') { acceptDelivery(); return true; }
        continue;
      }
      const controller = new AbortController();
      const end = Math.min(tokenWindowEnd, clock.now() + READBACK_DEADLINE_MS);
      let expire;
      const expired = new Promise((resolve) => { expire = resolve; });
      const timer = clock.setTimer(() => { expire(DEADLINE); controller.abort(); }, end - clock.now());
      let answer;
      try {
        answer = await activeCall(() => Promise.race([
          Promise.resolve().then(() => buyer.service.verifyDeal({ accountId: selection.accountId, operationId, ...(!resumed?.late && { token }), signal: controller.signal })), expired,
        ]));
        if (answer === DEADLINE || clock.now() >= end) throw refusalError('active_verification_deadline', 'the active verification deadline ended');
      } finally { clock.clearTimer(timer); }

      const verification = accept(answer) ?? {};
      if (resumed && maySent) recordPaymentHash(verification.txHash);
      clearLifted();
      const next = resolveNextStep(operation, 'verify-deal-poll');
      if (verification.outcome === 'verified' && next === 'success') { acceptDelivery(); return true; }
      if (next === 'success') {
        record.step('verify-deal-poll', 'unknown', 'delivery_unverified');
        latch.stop('unknown-outcome');
        return false;
      }
      if (next !== 'poll') { completed = 'verify-deal-poll'; return false; }
      if (operation?.status === 'settled_verified' && operation?.state?.protocol?.sellerSuspension) continue;
      if (clock.now() + POLL_INTERVAL_MS >= tokenWindowEnd) {
        if (stillReported()) {
          await sleep(clock, tokenWindowEnd - clock.now(), latch);
          if (latch.stopped() && latch.reason() !== 'unknown-outcome') return false;
          lastCodes = { code: 'token_window_elapsed', action: UNKNOWN_OUTCOME_ACTION };
        }
        record.step('verify-deal-poll', 'incomplete', operation?.state?.protocol?.stage === 'delivered-evidence-pending' ? 'delivered_evidence_pending' : 'token_window_elapsed');
        latch.stop('unknown-outcome');
        return false;
      }
      await sleep(clock, POLL_INTERVAL_MS, latch);
    }
    return false;
  }

  async function finish() {
    const heldBeforeReadback = (maySent && paymentPending(operation?.status)) || lastCodes.code === 'native_payment_lane_held';
    if (heldBeforeReadback) onHeld?.(PAYMENT_HELD);
    let success = false;
    if (token !== null) {
      try {
        const paymentVerified = await readback(passiveReadback?.service);
        if (maySent && !paymentVerified && !latch.stopped()) {
          stopWith({ code: 'payment_read_unverified', action: UNKNOWN_OUTCOME_ACTION, unknown: true });
        }
        if (clock.now() >= tokenWindowEnd || record.readback.some((row) => row.result === 'incomplete')) latch.stop('unknown-outcome');
        success = paymentVerified && deliveryVerified && !latch.stopped();
      }
      catch (error) { refuseStep('readback', error); }
    }
    if (maySent && !success && !heldBeforeReadback) onHeld?.(PAYMENT_HELD);
    // An interrupt or the run deadline after the send leaves the payment just as unknown.
    const reason = maySent && ['operator-interrupt', 'deadline'].includes(latch.reason()) ? 'unknown-outcome' : latch.reason() ?? 'none';
    record.stop = { reason, ...(lastCodes.code === undefined ? {} : { code: lastCodes.code }),
      ...(lastCodes.causeCode === undefined ? {} : { causeCode: lastCodes.causeCode }),
      ...(lastCodes.action === undefined ? {} : { action: lastCodes.action }) };
    record.success = success;
    return record;
  }
}
