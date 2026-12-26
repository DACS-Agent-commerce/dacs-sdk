// The testnet buy driver's passive readback: one bounded `verifyDeal` then `status` read of the retained purchase through
// a passive-only purchase service, mapped to the result record's closed readback rows. A stored status alone never
// reports a payment as verified, and a verified row covers the reported payment only.
import { OFFLINE_AGREEMENT_MODE } from '@kynesyslabs/dacs-client';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { REASK_GAP_MS, stillUndecided } from '../../packages/dacs-client/src/dacs/delegated-commands.mjs';
import { sellerSessionEnd, SELLER_DELEGATION_SAFETY_MARGIN_MS } from '../../packages/dacs-client/src/dacs/protocol-purchases.mjs';
import { sessionRequestKey } from '../../packages/dacs-client/src/dacs/seller-session-records.mjs';
import { classifyStepError } from './limits.mjs';

/** READBACK_DEADLINE_MS bounds one whole readback: 5 minutes, or less when the run's token window ends sooner. */
export const READBACK_DEADLINE_MS = 300_000;

/** TOKEN_WINDOW_MS bounds every token-authenticated call: 14 minutes from the monotonic reading before `prepare`. */
export const TOKEN_WINDOW_MS = 840_000;

// How often the active continuation re-observes a reported payment; it never repeats a payment or Agreement call.
const POLL_INTERVAL_MS = 2_000;

/**
 * READBACK_PASSIVE_METHODS names every function member of the client's passive-only purchase service. readbackPurchase
 * refuses a service with any other function member, so a service that can write or pay is never read back through.
 */
export const READBACK_PASSIVE_METHODS = Object.freeze(['status', 'portalOperation', 'portalEvidence', 'verifyDeal', 'planRunning', 'nativePaymentLaneRead', 'verifyDealPassive']);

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
 * reported payment, `success` is the verified Deliverable, `agreementCommitPending` stops refused, `bootstrapFailed`
 * stops refused, and `approval` and `paymentHandoff` drive the payment. A pair no row names stops the run.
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
  Object.freeze({ status: 'settled_verified', stage: ['seller-committed', 'payment-observed', 'payment-evidenced', 'native-payment-evidence-held'],
    completed: ['reportWalletResult', 'verify-deal-poll'], next: 'poll' }),
  Object.freeze({ status: 'settled_verified', stage: ['delivery-ready', 'delivered'], completed: ['reportWalletResult', 'verify-deal-poll'], next: 'success' }),
  Object.freeze({ status: '*', stage: 'bootstrap-failed', completed: '*', next: 'bootstrapFailed' }),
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
  return PURCHASE_STEPS.find((row) => cellMatches(status, row.status) && cellMatches(stage, row.stage)
    && cellMatches(completedStep, row.completed))?.next ?? null;
}

const refusalError = (code, message, options) => Object.assign(new Error(message, options), { code });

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
const SLEEP = Symbol('purchase poll wait');

const sleep = (clock, ms) => new Promise((resolve) => { clock.setTimer(() => resolve(SLEEP), ms); });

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
 * `prepare` through the closed `PURCHASE_STEPS` table: the delegated seller session's begin request and accept, Agreement
 * identity, delegation, the session's identity accept and context accept, plan and submit (the wallet signs the begin,
 * delegation and identity messages once each, and the plan reuses the identity signature); the approval
 * challenge and its exact-content wallet transfer; one `reportWalletResult`; a bounded active `verifyDeal` poll every
 * two seconds; then one passive readback through `passiveReadback.service`. The token comes only from
 * `buyer.soleRetainedPurchase()` after `prepare`; the 14-minute window starts at the monotonic reading before `prepare`
 * and is shared with the poll and the readback. Each step runs once. The context step can ask again for its saved
 * undecided command during the session's remaining approval window. The record carries closed step names and codes.
 * Resolves the same record. Success requires an authenticated Deliverable followed by a verified passive payment
 * observation. Throws TypeError for a missing buyer, service, wallet, selection field or clock.
 */
export async function runPurchase({ buyer, passiveReadback, latch, record, selection, clock }) {
  if (typeof buyer?.service?.prepare !== 'function' || typeof buyer?.wallet?.request !== 'function' || typeof buyer?.soleRetainedPurchase !== 'function') {
    throw new TypeError('runPurchase needs the composed buyer with a service, wallet and soleRetainedPurchase');
  }
  for (const name of ['accountId', 'listingId', 'version', 'seller', 'publicEndpoint', 'idempotencyKey', 'walletAddress', 'protocol']) {
    if (selection?.[name] === undefined || selection[name] === null) throw new TypeError(`runPurchase needs selection.${name}`);
  }
  if (selection.accountId !== buyer.accountId || selection.walletAddress !== buyer.walletAddress || selection.protocol !== OFFLINE_AGREEMENT_MODE) {
    throw new TypeError('runPurchase selection must match the composed buyer and offline Agreement mode');
  }
  if (typeof latch?.stopped !== 'function' || typeof latch?.stop !== 'function') throw new TypeError('runPurchase needs the run latch');
  if (typeof clock?.now !== 'function' || typeof clock?.setTimer !== 'function') throw new TypeError('runPurchase needs the monotonic clock');
  if (record === null || typeof record !== 'object' || typeof record.step !== 'function') throw new TypeError('runPurchase needs the run record');

  let tokenWindowEnd = clock.now() + TOKEN_WINDOW_MS;
  let operation = null, completed, token = null, operationId = null;
  let delegationMessage = null, identityMessage = null, agreementRequest = null, handoff = null;
  let beginMessage = null, presentationSignature = null;
  let deliveryVerified = false;
  let lastCodes = {}, currentStep = 'prepare';
  const attempted = new Set();

  const stopWith = (codes) => { lastCodes = codes; latch.stop(codes.unknown ? 'unknown-outcome' : 'refused'); };
  const stepOf = (step) => record.step(step, 'ok');
  const refuseStep = (step, error) => {
    if (error?.code === 'token_window_elapsed' || error?.code === 'active_verification_deadline') {
      record.step(step, 'incomplete', error.code);
      lastCodes = { code: error.code };
      latch.stop('unknown-outcome');
      return;
    }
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
    record.readback = await readbackPurchase({ service: passiveService, accountId: selection.accountId, operationId, token, clock, tokenWindowEnd });
    const verified = !record.readback.some((row) => row.result === 'incomplete')
      && record.readback.some((row) => row.read === 'verify-deal' && row.result === 'verified');
    record.step('readback', verified ? 'ok' : 'incomplete');
    return verified;
  };

  // Nothing is prepared, signed or sent once the run is stopped; a stop before `prepare` has no token and no readback.
  if (latch.stopped()) {
    record.stop = { reason: latch.reason() ?? 'none' };
    return record;
  }

  let tokenTimer = clock.setTimer(() => latch.stop('unknown-outcome'), TOKEN_WINDOW_MS);
  try {
    let prepared;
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
    stepOf('prepare');
    completed = 'prepare';

    // An idempotent prepare may return the purchase during its context wait. Reuse its presentation and original window.
    const protocol = operation.state?.protocol;
    if (prepared.created === false && operation.status === 'agreement_pending' && protocol?.stage === 'identity' && protocol.contextAcceptance) {
      currentStep = 'agreement-context-accept';
      presentationSignature = protocol.buyerBundle?.presentation?.signatures?.[0]?.signature;
      const left = Date.parse(operation.terms?.preparedAt) + TOKEN_WINDOW_MS - Date.now();
      if (!presentationSignature || !Number.isSafeInteger(left)) throw refusalError('retained_purchase_mismatch', 'the retained context cannot be continued');
      tokenWindowEnd = Math.min(tokenWindowEnd, clock.now() + left);
      clock.clearTimer(tokenTimer);
      tokenTimer = clock.setTimer(() => latch.stop('unknown-outcome'), Math.max(0, tokenWindowEnd - clock.now()));
      completed = 'agreementIdentityAccept';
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
          const buyerProofSignature = await sign(beginMessage);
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
          const delegationSignature = await sign(delegationMessage);
          const answer = await activeCall(() => buyer.service.agreementDelegation({ operationId, token, delegationSignature }));
          operation = answer.operation;
          identityMessage = answer.message;
          stepOf('agreement-delegation'); completed = 'agreementDelegation';
        } else if (next === 'agreementIdentityAccept') {
          currentStep = 'agreement-identity-accept';
          presentationSignature = await sign(identityMessage);
          const answer = await activeCall(() => buyer.service.agreementIdentityAccept({ operationId, token, presentationSignature }));
          operation = answer.operation;
          stepOf('agreement-identity-accept'); completed = 'agreementIdentityAccept';
        } else if (next === 'agreementContextAccept') {
          currentStep = 'agreement-context-accept';
          const answer = await acceptContext();
          if (latch.stopped()) break;
          operation = answer.operation;
          stepOf('agreement-context-accept'); completed = 'agreementContextAccept';
        } else if (next === 'agreementPlan') {
          currentStep = 'agreement-plan';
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
          const createHash = operation?.state?.protocol?.agreement?.anchorReceipt?.transactionRef?.value;
          if (typeof createHash === 'string' && CREATE_HASH.test(createHash)) record.transaction('agreement-submit', createHash);
          const tuple = operation?.state?.protocol?.commitment?.anchoredB64;
          if (tuple) {
            const commitment = JSON.parse(Buffer.from(tuple, 'base64').toString('utf8'));
            const hash = commitment.anchorReceipt.transactionRef.value;
            if (CREATE_HASH.test(hash)) record.transaction('agreement-submit', hash);
          }
          assertActive();
          stepOf('agreement-submit'); completed = 'agreementSubmit';
        } else if (next === 'agreementCommitPending') {
          record.step('agreement-submit', 'refused', 'agreement_commit_pending');
          latch.stop('refused');
          break;
        } else if (next === 'approval') {
          currentStep = 'payment-approval';
          const challenge = await activeCall(() => buyer.service.issueApprovalChallenge({ operationId, token, address: selection.walletAddress }));
          const signature = await sign(challenge.message);
          handoff = await activeCall(() => buyer.service.approve({ operationId, token, challengeId: challenge.challengeId, signature }));
          if (handoff?.payload === undefined || handoff.payload === null) throw refusalError(handoff?.refused ?? 'payment_handoff_refused', 'the purchase service returned no payment payload');
          operation = handoff.operation;
          stepOf('payment-approval'); completed = 'approve';
        } else if (next === 'paymentHandoff') {
          currentStep = 'payment-handoff';
          assertActive();
          const sent = await buyer.wallet.request({ method: 'sendTransaction', params: [handoff.payload] },
            { agreedAmountOs: operation?.terms?.price?.amountOs, feeCeilingOs: handoff.paymentFeeCeilingOs });
          if (sent?.success !== true) throw refusalError(sent?.error?.code ?? 'wallet_send_refused', 'the wallet did not send the payment');
          const txHash = sent.data?.hash;
          if (typeof txHash !== 'string' || !CREATE_HASH.test(txHash)) throw refusalError('wallet_result_invalid', 'the wallet reported no transaction hash');
          record.transaction('payment-report', txHash);
          assertActive();
          stepOf('payment-handoff');
          currentStep = 'payment-report';
          const reported = await activeCall(() => buyer.service.reportWalletResult({ operationId, token, txHash }));
          operation = reported.operation; stepOf('payment-report'); completed = 'reportWalletResult';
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
  async function acceptContext() {
    const read = async () => (await activeCall(() => buyer.service.status(selection.accountId, operationId, token))).operation;
    let pending = operation.state.protocol.contextAcceptance ? stillUndecided() : null;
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

  // One bounded active observation pass: poll while the pair stays in a poll row, stop at the window or the latch.
  async function poll(accept) {
    while (!latch.stopped() && clock.now() < tokenWindowEnd) {
      const controller = new AbortController();
      const end = Math.min(tokenWindowEnd, clock.now() + READBACK_DEADLINE_MS);
      let expire;
      const expired = new Promise((resolve) => { expire = resolve; });
      const timer = clock.setTimer(() => { expire(DEADLINE); controller.abort(); }, end - clock.now());
      let answer;
      try {
        answer = await activeCall(() => Promise.race([
          Promise.resolve().then(() => buyer.service.verifyDeal({ accountId: selection.accountId, operationId, token, signal: controller.signal })), expired,
        ]));
        if (answer === DEADLINE || clock.now() >= end) throw refusalError('active_verification_deadline', 'the active verification deadline ended');
      } finally { clock.clearTimer(timer); }

      const verification = accept(answer) ?? {};
      const next = resolveNextStep(operation, 'verify-deal-poll');
      if (verification.outcome === 'verified' && next === 'success') { acceptDelivery(); return true; }
      if (next === 'success') {
        record.step('verify-deal-poll', 'unknown', 'delivery_unverified');
        latch.stop('unknown-outcome');
        return false;
      }
      if (next !== 'poll') { completed = 'verify-deal-poll'; return false; }
      if (clock.now() + POLL_INTERVAL_MS >= tokenWindowEnd) {
        record.step('verify-deal-poll', 'incomplete', 'token_window_elapsed');
        latch.stop('unknown-outcome');
        return false;
      }
      await sleep(clock, POLL_INTERVAL_MS);
    }
    return false;
  }

  async function finish() {
    let success = false;
    if (token !== null) {
      try {
        const paymentVerified = await readback(passiveReadback?.service);
        if (clock.now() >= tokenWindowEnd || record.readback.some((row) => row.result === 'incomplete')) latch.stop('unknown-outcome');
        success = paymentVerified && deliveryVerified && !latch.stopped();
      }
      catch (error) { refuseStep('readback', error); }
    }
    record.stop = { reason: latch.reason() ?? 'none', ...(lastCodes.code === undefined ? {} : { code: lastCodes.code }),
      ...(lastCodes.causeCode === undefined ? {} : { causeCode: lastCodes.causeCode }) };
    record.success = success;
    return record;
  }
}
