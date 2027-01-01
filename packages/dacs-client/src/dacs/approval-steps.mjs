import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { OperationError } from '../client-errors.mjs';
import { requestPayment, sign } from '../drive-completed-public-purchase.mjs';
import { purchaseStore } from '../seams/purchase-store-not-wired.mjs';
import { deepFreeze } from '../util/deep-freeze.mjs';
import { isPurchaseOperationId } from '../util/ids.mjs';
import { checkContinueText } from './continue-request.mjs';
import { buildReviewPrompt } from './purchase-display-facts.mjs';
import { normalizeDemosAddress } from './read-only-address.mjs';
import { encodeNativeAmount } from './wallet-transactions.mjs';

const STEP_KEYS = ['account', 'operationId', 'jobId', 'revision', 'step', 'hash', 'expiresAt'];
const text = value => typeof value === 'string' && value.length > 0 && value.isWellFormed();
const accountIdValid = value => text(value) && value.length <= 256 && value.trim() === value;
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const plain = value => value !== null && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const notFound = () => { throw new OperationError('not_found', 'purchase not found for this account'); };
const changed = (message = 'Review changed. Check status.') => { throw new OperationError('review_changed', message); };
const mismatch = (message = 'Review changed. Check status.') => { throw new OperationError('binding_mismatch', message); };

export function assertBoundLinkedWallet(accounts, operation, accountId, forWrite = false) {
  const buyer = operation?.terms?.buyer;
  if (accountIdValid(accountId) && buyer?.accountId === accountId && text(buyer.wallet)) {
    const list = accounts?.listWallets?.(accountId);
    if (Array.isArray(list) ? list.some(w => w?.address === buyer.wallet) : accounts?.walletOwner?.(buyer.wallet) === accountId) return;
  }
  if (forWrite) throw new OperationError('wrong_wallet', 'connect the wallet bound to this purchase and linked to its account');
  notFound();
}

export function assertOfferedReview(display, expected, nowMs) {
  if (!plain(display) || display.format !== 'purchase-display/v1' || !text(display.jobId)) changed();
  for (const key of ['operationId', 'account', 'jobId']) {
    if (expected[key] !== undefined && expected[key] !== display[key]) mismatch();
  }
  const version = display.versionMatch?.state;
  if (version !== 'matched' && !(['Start', 'Continue'].includes(expected.step) && version === 'expected')) changed('Verification unavailable');
  if (display.payment?.state !== 'not started') changed();
  const review = display.review;
  if (expected.step === 'Start' && expected.allowConsumed === true && review === null) return display;
  if (!plain(review) || review.step !== expected.step || !Array.isArray(display.actions) || !display.actions.includes('review ' + expected.step)) {
    if (expected.step === 'Start' && expected.allowConsumed !== true) changed('Verification unavailable');
    changed();
  }
  if (expected.revision != null && display.revision !== expected.revision) mismatch();
  if (expected.hash != null && review.hash !== expected.hash) mismatch();
  if (expected.expiresAt != null && review.expiresAt !== expected.expiresAt) mismatch();
  if (!Number.isSafeInteger(nowMs) || !(Date.parse(review.expiresAt) > nowMs)) {
    throw new OperationError('challenge_expired', 'Approval expired');
  }
  return display;
}

function sameAddress(a, b) {
  try { return text(a) && text(b) && normalizeDemosAddress(a) === normalizeDemosAddress(b); }
  catch { return false; }
}

export function checkFiveFieldTransfer(payload, terms, { network = terms?.network, encoding = 'os-string' } = {}) {
  const content = payload?.content, data = content?.data, send = data?.[1];
  const refuse = () => mismatch('payment transfer differs from approved terms');
  if (!plain(terms) || terms.rail !== 'demos-native:DEM' || !text(network) || network !== terms.network
    || !plain(content) || content.type !== 'native' || !Array.isArray(data) || data.length !== 2 || data[0] !== 'native'
    || !plain(send) || send.nativeOperation !== 'send' || !Array.isArray(send.args) || send.args.length !== 2) refuse();
  let amount;
  try { amount = encodeNativeAmount(terms.price?.amountOs, encoding); } catch { refuse(); }
  if (!sameAddress(content.from, terms.buyer?.wallet) || !sameAddress(content.to, terms.seller?.payee)
    || !sameAddress(send.args[0], terms.seller?.payee) || content.amount !== amount || send.args[1] !== amount) refuse();
}

function parseStepInput(raw) {
  if (!plain(raw) || Reflect.ownKeys(raw).length !== STEP_KEYS.length
    || !STEP_KEYS.every(key => Object.hasOwn(Object.getOwnPropertyDescriptor(raw, key) ?? {}, 'value'))) {
    throw new OperationError('invalid_request', 'approved step input has unexpected or missing fields');
  }
  const { account, operationId, jobId, revision, step, hash: digest, expiresAt } = raw;
  if (!accountIdValid(account) || !isPurchaseOperationId(operationId) || !text(jobId) || !Number.isSafeInteger(revision) || revision < 0
    || !['Start', 'Pay', 'Continue'].includes(step) || !hash(digest) || !text(expiresAt) || expiresAt.length !== 24
    || !Number.isFinite(Date.parse(expiresAt)) || new Date(expiresAt).toISOString() !== expiresAt) {
    throw new OperationError('invalid_request', 'approved step binding is invalid');
  }
  return { account, operationId, jobId, revision, step, hash: digest, expiresAt };
}

async function runStart(session) {
  const { service, auth, current, address } = session;
  let p = current.state.protocol;
  if (!p.sessionBegin?.claim || p.sessionBegin.refusal) {
    if (p.sessionDelegation || p.buyerBundle || p.planned) throw new OperationError('invalid_state', 'missing retained session claim');
    const begin = await service.agreementBeginRequest({ ...auth, address });
    const buyerProofSignature = begin.operation.state.protocol.sessionBegin?.body?.buyerProof?.signature ?? await sign(session, begin.message);
    p = (await service.agreementBeginAccept({ ...auth, buyerProofSignature })).operation.state.protocol;
  }
  let identityMessage;
  if (!p.sessionDelegation?.signature || !p.identity || !p.challenge || p.sessionDelegation.bootstrapRefusal) {
    let delegationSignature = p.sessionDelegation?.signature;
    if (!delegationSignature) {
      if (p.identity || p.challenge || p.buyerBundle) throw new OperationError('invalid_state', 'missing retained delegation');
      const { delegation } = await service.agreementIdentity({ ...auth, address });
      delegationSignature = await sign(session, delegation.message);
    }
    const given = await service.agreementDelegation({ ...auth, delegationSignature });
    p = given.operation.state.protocol;
    identityMessage = given.message;
  }
  const saved = p.buyerBundle?.presentation?.signatures?.[0]?.signature;
  if (!text(saved) && !text(identityMessage)) {
    throw new OperationError('identity_signature_unknown', 'the wallet was already asked for this identity signature and no answer was saved; cancel this purchase and start a new one');
  }
  if (!text(p.challenge?.sessionNonce) || (p.buyerBundle && p.buyerBundle.sessionNonce !== p.challenge.sessionNonce)) {
    throw new OperationError('challenge_unverified', 'the saved nonce differs from the signed presentation');
  }
  if (!p.sessionBegin?.scope || canonicalize(p.sessionBegin.scope) !== canonicalize(p.sessionBegin.body?.scope)) {
    throw new OperationError('invalid_state', 'the seller session scope differs from the signed begin request');
  }
  const signature = saved ?? await sign(session, identityMessage);
  const refused = record => p.delegatedCommandHandoffs?.[record?.requestId]?.refusal;
  if (!p.contextChallenge?.answer || p.sessionDelegation.identityRefusal || refused(p.contextChallenge)) {
    p = (await service.agreementIdentityAccept({ ...auth, presentationSignature: signature })).operation.state.protocol;
  }
  if (!p.contextAcceptance?.resolved || refused(p.contextAcceptance)) {
    p = (await service.agreementContextAccept(auth)).operation.state.protocol;
  }
  if (current.terms.protocol?.partyCheck === 'two-sided') {
    if (typeof service.vetStep !== 'function') throw new OperationError('two_sided_check_off', 'the two-sided check is unavailable');
    const vet = await service.vetStep(auth);
    if (vet.message !== null) {
      // sign adds 0x to the wallet hex. Vet decodes the original wallet answer.
      const prefixed = await sign(session, vet.message);
      await service.vetStep({ ...auth, signature: prefixed.slice(2) });
    }
    // The seller's context waits for the signed check record, so the first answer above can be unresolved.
    if (!p.contextAcceptance?.resolved) p = (await service.agreementContextAccept(auth)).operation.state.protocol;
  }
  if (!p.contextAcceptance?.resolved) throw new OperationError('agreement_context_missing', 'the seller context is unresolved');
  const planned = await service.agreementPlan({ ...auth, signature });
  const agreementSignature = planned.operation.state.protocol.signatures?.agreement ? undefined : await sign(session, planned.request.agreementMessage);
  const { operation } = await service.agreementSubmit({ ...auth, agreementSignature });
  if (operation.status !== 'awaiting_approval') throw new OperationError('agreement_create_unverified', 'the Agreement is still ' + operation.status);
}

async function runPay(session, approvalBinding, encoding) {
  const { service, auth, address, current, payment } = session;
  const challenge = await service.issueApprovalChallenge({ ...auth, address });
  if (challenge?.address !== address || !plain(challenge.binding)
    || Object.entries(approvalBinding(current)).some(([key, value]) => challenge.binding[key] !== value)) {
    mismatch('approval challenge differs from purchase');
  }
  const signature = await sign(session, challenge.message);
  const handoff = await service.approve({ ...auth, challengeId: challenge.challengeId, signature });
  if (!handoff?.payload) {
    if (!handoff?.refused && handoff?.operation?.status === 'agreement_pending') return;
    throw new OperationError(handoff?.refused ?? 'invalid_state', handoff?.refusal ?? 'payment was not handed out');
  }
  checkFiveFieldTransfer(handoff.payload, current.terms, { network: handoff.operation?.terms?.network ?? null, encoding });
  const answer = await requestPayment(session, handoff, payment);
  const txHash = answer?.success === true && answer.data?.hash;
  if (hash(txHash)) await service.reportWalletResult({ ...auth, txHash });
  else {
    const error = answer?.error;
    await service.reportWalletResult({ ...auth, walletError: error?.message || 'the wallet returned no payment hash', walletErrorCode: error?.code });
  }
}

// The exact text decides, before the wallet is asked. No label and no answer of the service can stand for it.
async function runContinue(session, { origin, connection, now }) {
  const { service, auth, address, current } = session;
  if (typeof service.issueContinueChallenge !== 'function') throw new OperationError('invalid_state', 'this service cannot ask to go on after a restart');
  const challenge = await service.issueContinueChallenge({ ...auth, address });
  if (checkContinueText(challenge?.message, { operation: current, origin, now: now() }).connection !== connection) changed();
  const signature = await sign(session, challenge.message);
  await service.continuePurchase({ ...auth, challengeId: challenge.challengeId, signature });
}

export function createApprovalSteps({
  db, ops, accounts, store, now, diagnostic, actionsAdmitted, assertPurchaseOpen, requireInclusionMargin,
  ownedPurchase, authorizedPortalPurchase, projectExpiry, display: displayTools,
  purchaseNext, approvalBinding, publicService, encoding, origin, continuationFor = () => null,
}) {
  const { transaction } = purchaseStore(store);
  const displayFor = (operation, tools) => tools.projectPurchaseDisplay(tools.buildDisplayInput(operation),
    (_row, mode, guidance) => purchaseNext(operation, mode, guidance));

  function readEntitledOperation(account, operationId, token, forWrite = false) {
    if (!accountIdValid(account) || !isPurchaseOperationId(operationId) || (token === undefined ? diagnostic() : !text(token))) notFound();
    let row;
    try {
      row = ownedPurchase(account, operationId, token);
      if (token !== undefined) {
        const linked = authorizedPortalPurchase(operationId, token);
        if (linked.id !== row.id || linked.accountId !== row.accountId) notFound();
      }
    } catch (error) {
      if (error instanceof OperationError) notFound();
      throw error;
    }
    assertBoundLinkedWallet(accounts, row, account, forWrite);
    try { return projectExpiry(row); } catch (error) {
      // An order whose saved party check cannot be read has no review, no delivery and no step to send.
      if (error?.code !== 'unresolved_payment') throw error;
      if (forWrite) changed();
      return null;
    }
  }

  function readApprovalPrompt(account, operationId) {
    if (!accountIdValid(account) || !isPurchaseOperationId(operationId) || diagnostic()) notFound();
    const tools = displayTools();
    if (!tools) return null;
    const result = tools.displaySnapshot(db, () => {
      const operation = readEntitledOperation(account, operationId);
      if (operation === null || operation.state?.protocol?.notSaved) return null;
      try {
        const display = displayFor(operation, tools);
        const { review, actions, buyer, profile, network, revision, payment } = display;
        if (!review || actions.length !== 1) return null;
        assertOfferedReview(display, { account, operationId, step: review.step }, now());
        const prompt = buildReviewPrompt(operation, { step: review.step, revision, buyer, profile, network,
          feeCapOs: payment.feeCapOs, maximumDebitOs: payment.maximumDebitOs, expiresAt: review.expiresAt, approvalBinding,
          ...(review.step === 'Continue' && { feeCapOs: null, maximumDebitOs: null, connection: continuationFor(operation)?.connection }) });
        if (!prompt || prompt.hash !== review.hash || prompt.expiresAt !== review.expiresAt) return null;
        return deepFreeze(prompt);
      } catch { return null; }
    });
    return plain(result) && Object.hasOwn(result, 'text') && Object.hasOwn(result, 'counterpartyRows') ? result : null;
  }

  function readSavedDelivery(account, operationId, token) {
    if (!actionsAdmitted() || !accountIdValid(account) || !isPurchaseOperationId(operationId)) notFound();
    const tools = displayTools();
    if (!tools) return null;
    const result = tools.displaySnapshot(db, () => {
      const operation = readEntitledOperation(account, operationId, token);
      if (operation === null || operation.state?.protocol?.notSaved) return null;
      try {
        const display = displayFor(operation, tools);
        if (!['paid', 'possible'].includes(display.payment?.state) || display.delivery !== 'verified' || !hash(display.payloadHash)) return null;
        const report = operation.state?.protocol?.delivery?.report;
        if (!plain(report) || contentHash(report) !== display.payloadHash) return null;
        return deepFreeze({ payloadHash: display.payloadHash, report: structuredClone(report) });
      } catch { return null; }
    });
    return plain(result) && Object.hasOwn(result, 'payloadHash') && Object.hasOwn(result, 'report') ? result : null;
  }

  async function sendApprovedStep(raw, { wallet, authorizePaidSend } = {}) {
    assertPurchaseOpen();
    const input = parseStepInput(raw);
    if (typeof wallet?.request !== 'function') throw new OperationError('invalid_request', 'approved step needs the buyer wallet');
    if (input.step === 'Pay' && typeof authorizePaidSend !== 'function') throw new OperationError('paid_send_not_authorized', 'this call sent no payment');
    const service = publicService();
    if (!service) throw new TypeError('public_service_missing');
    const { account, operationId, jobId, revision, step, hash, expiresAt } = input;
    const stepKey = sha256Hex(canonicalize(['dacs-approval-step/v1', jobId, revision, step, hash, expiresAt]));
    const claimed = transaction(db, () => {
      const current = readEntitledOperation(account, operationId, undefined, true);
      if (current.state?.protocol?.notSaved) throw new OperationError('invalid_state', 'purchase state is stale');
      if (current.terms?.protocol?.partyCheck !== 'two-sided') changed();
      if (ops.history(operationId).some(e => e.type === 'approval_step_claimed' && e.data?.stepKey === stepKey)) {
        throw new OperationError('challenge_replayed', 'this approval step was already used');
      }
      const tools = displayTools();
      if (!tools) changed();
      const display = displayFor(current, tools);
      assertOfferedReview(display, input, now());
      if (step === 'Pay') requireInclusionMargin(current);
      ops.appendEvent(operationId, 'approval_step_claimed', { stepKey, step, revision, hash, expiresAt });
      return { current, address: current.terms.buyer.wallet, auth: { operationId, token: ops.handoffTokenFor(operationId) }, payment: display.payment,
        ...(step === 'Continue' && { connection: continuationFor(current)?.connection }) };
    });
    const session = { service, input: { wallet, authorizePaidSend }, ...claimed };
    if (step === 'Start') await runStart(session);
    else if (step === 'Continue') await runContinue(session, { origin, connection: claimed.connection, now });
    else await runPay(session, approvalBinding, encoding);
  }
  return Object.freeze({ readApprovalPrompt, readSavedDelivery, sendApprovedStep });
}
