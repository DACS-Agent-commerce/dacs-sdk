import { isDeepStrictEqual } from 'node:util';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { OperationError } from './client-errors.mjs';
import { refusedWithoutResult, routeEntries, savedRefusalError } from './dacs/delegated-commands.mjs';
import { decodeSignature } from './signatures.mjs';
import { walletLane } from './wallet/wallet-lane.mjs';
import { deepFreeze } from './util/deep-freeze.mjs';
import { usesAgreementContext, OFFLINE_AGREEMENT_MODE, paymentPossibleUntil, sellerSessionEnd } from './dacs/protocol-purchases.mjs';
import { normalizeDemosAddress } from './dacs/read-only-address.mjs';
import { sellerEndpointOrigin } from './dacs/seller-http.mjs';
import { POSITIVE_OS_AMOUNT } from './public-admission.mjs';
import { bindRequestFeeCeiling } from './wallet/signed-write-fees.mjs';

const INPUTS = ['sellerOrigin', 'purchaseService', 'protocolPurchases', 'wallet', 'chain', 'accountId', 'handoffTokenFor', 'authorizePaidSend'];
const SERVICE = ['prepare', 'portalOperation', 'portalEvidence', 'agreementBeginRequest', 'agreementBeginAccept',
  'agreementIdentity', 'agreementDelegation', 'agreementIdentityAccept', 'agreementContextAccept', 'agreementPlan',
  'agreementSubmit', 'issueApprovalChallenge', 'approve', 'prepareHandoff', 'nativePaymentLane', 'reportWalletResult',
  'protocolRecheck', 'verifyDeal'];
const LISTING = ['listingId', 'version', 'seller', 'contentHash', 'endpoint', 'provenance'];
const TRANSCRIPT = ['challenge', 'buyerVetRef', 'sellerVetRef', 'agreementCreateTxHash', 'paymentTxHash', 'deliverable', 'jobId'];
const READBACK = ['payment_handoff', 'payment_uncertain', 'broadcast_reported'];
const text = value => typeof value === 'string' && value.length > 0;
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const plain = value => value !== null && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const exact = (value, keys) => plain(value) && Reflect.ownKeys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const functions = (view, names) => names.every(name => typeof view?.[name] === 'function');

function refuse(code, message, cause) {
  throw new OperationError(code, message, undefined, { cause });
}

function invalid(key, cause) {
  throw new TypeError('invalid completed purchase input: ' + key, { cause });
}

function checkInputs(input) {
  if (!plain(input)) invalid('purchase');
  for (const key of INPUTS) if (!Object.hasOwn(input, key)) invalid(key);
  const { sellerOrigin, purchaseService, protocolPurchases, wallet, accountId, chain } = input;
  if (typeof sellerOrigin !== 'string') invalid('sellerOrigin');
  let origin;
  try { origin = sellerEndpointOrigin(sellerOrigin); } catch (error) { invalid('sellerOrigin', error); }
  if (origin !== sellerOrigin) invalid('sellerOrigin');
  if (!functions(purchaseService, SERVICE)) invalid('purchaseService');
  if (!functions(protocolPurchases, ['observeReportedPayment']) ||
      typeof protocolPurchases.agreementContextCapabilityAvailable !== 'boolean') invalid('protocolPurchases');
  if (!functions(wallet, ['request', 'getPublicAccount'])) invalid('wallet');
  if (!text(chain?.network) || !text(chain.pinnedIdentity)) invalid('chain');
  if (!text(accountId)) invalid('accountId');
  for (const key of ['handoffTokenFor', 'authorizePaidSend']) if (typeof input[key] !== 'function') invalid(key);
  if (exact(input, [...INPUTS, 'listingId'])) refuse('listing_unverified', 'a verified Listing is required');
  const keys = [...INPUTS, 'listing'];
  const numbered = Object.hasOwn(input, 'purchaseNumber');
  if (numbered) keys.push('purchaseNumber');
  const purchaseNumber = numbered ? input.purchaseNumber : 1;
  if (!Number.isSafeInteger(purchaseNumber) || purchaseNumber <= 0) invalid('purchaseNumber');
  if (!exact(input, keys)) invalid(Reflect.ownKeys(input).find(key => !keys.includes(key))?.toString() ?? 'listing');
  return purchaseNumber;
}

function checkListing({ listing, sellerOrigin, protocolPurchases }) {
  if (!exact(listing, LISTING) || !text(listing.listingId) || !text(listing.seller) || !hash(listing.contentHash) ||
      !Number.isSafeInteger(listing.version) || listing.version <= 0 || !plain(listing.provenance) ||
      !Reflect.ownKeys(listing.provenance).length || listing.endpoint !== sellerOrigin) {
    refuse('listing_unverified', 'a verified Listing at the seller origin is required');
  }
  if (!protocolPurchases.agreementContextCapabilityAvailable) refuse('agreement_context_missing', 'configure an Agreement context before purchase');
}

function checkTerms({ listing, chain, accountId }, operation, address) {
  const { terms } = operation;
  const retained = 'purchase ' + operation.id + ' is retained';
  if (!['listingId', 'version', 'contentHash'].every(key => terms?.listing?.[key] === listing[key]) ||
      terms?.seller?.claim !== listing.seller) refuse('listing_unverified', retained + ' with different Listing terms');
  if (operation.accountId !== accountId || terms.buyer?.wallet !== address) refuse('invalid_state', retained + ' for a different buyer');
  if (!usesAgreementContext(operation)) refuse('agreement_context_missing', retained + ' without an offline Agreement context');
  if (terms.network !== chain.network || terms.domain?.chainIdentity !== chain.pinnedIdentity) {
    refuse('network_identity_mismatch', retained + ' for a different network');
  }
}

async function start(input) {
  const purchaseNumber = checkInputs(input);
  let address;
  try { address = normalizeDemosAddress((await input.wallet.getPublicAccount())?.address); }
  catch (error) { refuse('wallet_account_unavailable', 'the wallet has no public account', error); }
  checkListing(input);
  const { listing: { listingId, version, seller }, accountId, purchaseService: service } = input;
  const idempotencyKey = sha256Hex(canonicalize(['dacs-completed-public-purchase/v1', accountId, address, listingId, version, seller,
    ...(purchaseNumber === 1 ? [] : [purchaseNumber])]));
  const { operation, openPaidOrders } = await service.prepare({ accountId, listingId, version, seller, idempotencyKey,
    walletAddress: address, protocol: OFFLINE_AGREEMENT_MODE });
  checkTerms(input, operation, address);
  const auth = { operationId: operation.id, token: input.handoffTokenFor(operation.id) };
  const current = await service.portalOperation(operation.id, auth.token);
  checkTerms(input, current, address);
  if (current.id !== operation.id || canonicalize(current.terms) !== canonicalize(operation.terms)) {
    refuse('invalid_state', 'the authenticated purchase differs from the prepared purchase');
  }
  const signing = current.status === 'awaiting_approval'
    || (current.status === 'agreement_pending' && current.state.protocol.stage !== 'agreement-anchored');
  if (signing && openPaidOrders?.length && !isDeepStrictEqual(openPaidOrders, current.state.acknowledgedPaidOrders)) {
    throw new OperationError('open_paid_order', `Review the open orders before signing purchase ${current.id}.`, { operationId: current.id, openPaidOrders });
  }
  return { input, service, address, auth, current };
}

export async function sign({ input }, message) {
  if (!text(message)) refuse('bad_signature', 'the purchase has no message to sign');
  const answer = await input.wallet.request({ method: 'sign', params: [message] });
  const signature = answer?.data?.signature;
  if (answer?.success !== true || typeof signature !== 'string' || !/^[0-9a-f]{128}$/i.test(signature)) {
    refuse('bad_signature', 'the wallet did not sign the purchase message', answer?.error);
  }
  return '0x' + signature;
}

function challengeOf(protocol) {
  if (!plain(protocol.challenge) || !text(protocol.challenge.sessionNonce)) refuse('challenge_unverified', 'missing seller challenge');
  return protocol.challenge.sessionNonce;
}

function vetRefs(protocol, completed = false) {
  const parties = protocol.planned?.draft?.parties;
  const ref = role => Array.isArray(parties) && parties.find(party => party?.role === role)?.vetRecordRef;
  const buyerVetRef = ref('buyer'), sellerVetRef = ref('seller');
  if (completed) {
    if (!validRef(buyerVetRef)) refuse('transcript_invalid', 'invalid buyerVetRef');
    if (!validRef(sellerVetRef)) refuse('transcript_invalid', 'invalid sellerVetRef');
  }
  if (parties?.length !== 2 || !plain(buyerVetRef) || !plain(sellerVetRef) || canonicalize(buyerVetRef) === canonicalize(sellerVetRef)) {
    if (completed) refuse('transcript_invalid', 'expected distinct buyerVetRef and sellerVetRef');
    refuse('vet_ref_unverified', 'the Agreement needs distinct buyer and seller Vet references');
  }
  return structuredClone({ buyerVetRef, sellerVetRef });
}

const receiptHash = protocol => protocol.agreement?.anchorReceipt?.transactionRef?.value;

function receipt(protocol) {
  const value = receiptHash(protocol);
  if (!hash(value)) refuse('agreement_create_unverified', 'missing Agreement CREATE receipt', protocol.stage);
  return value;
}

const twoSided = operation => operation.terms.protocol.partyCheck === 'two-sided';

// A saved signature goes back through the same public step. The service owns the request bytes,
// authenticated refusals and replay of an unfinished exchange.
async function plan(session) {
  const { service, auth, address, current } = session;
  let p = current.state.protocol, identityMessage = null;
  if (!p.sessionBegin?.claim || p.sessionBegin.refusal) {
    if (p.sessionDelegation || p.buyerBundle || p.planned) refuse('invalid_state', 'missing retained session claim');
    const begin = await service.agreementBeginRequest({ ...auth, address });
    const saved = begin.operation.state.protocol.sessionBegin;
    const buyerProofSignature = saved.body?.buyerProof.signature ?? await sign(session, begin.message);
    p = (await service.agreementBeginAccept({ ...auth, buyerProofSignature })).operation.state.protocol;
  }
  let delegationSignature = p.sessionDelegation?.signature;
  if (!delegationSignature) {
    if (p.identity || p.challenge || p.buyerBundle) refuse('invalid_state', 'missing retained delegation');
    const { delegation } = await service.agreementIdentity({ ...auth, address });
    delegationSignature = await sign(session, delegation.message);
  }
  // An ordinary order may ask the wallet again for an unanswered identity signature; a two-sided order may not.
  if (!p.identity || !p.challenge || p.sessionDelegation?.bootstrapRefusal) {
    const given = await service.agreementDelegation({ ...auth, delegationSignature });
    p = given.operation.state.protocol;
    identityMessage = given.message;
  }
  const nonce = challengeOf(p);
  if (p.buyerBundle && p.buyerBundle.sessionNonce !== nonce) {
    refuse('challenge_unverified', 'the saved nonce differs from the signed presentation');
  }
  if (canonicalize(p.sessionBegin.scope) !== canonicalize(p.sessionBegin.body.scope)) {
    refuse('invalid_state', 'the seller session scope differs from the signed begin request');
  }
  const saved = p.buyerBundle?.presentation?.signatures?.[0]?.signature;
  if (!text(saved) && (p.buyerBundle || p.sessionCommandCapability || p.contextChallenge || p.planned)) {
    refuse('bad_signature', 'missing retained identity presentation');
  }
  if (!twoSided(current)) identityMessage = p.identity?.message;
  else if (!text(saved) && !text(identityMessage)) refuse('identity_signature_unknown', 'the wallet was already asked for this identity signature and no answer was saved; cancel this purchase and start a new one');
  const signature = saved ?? await sign(session, identityMessage);
  const refused = record => p.delegatedCommandHandoffs?.[record?.requestId]?.refusal;
  if (!p.contextChallenge?.answer || p.sessionDelegation.identityRefusal || refused(p.contextChallenge)) {
    p = (await service.agreementIdentityAccept({ ...auth, presentationSignature: signature })).operation.state.protocol;
  }
  if (!p.contextAcceptance?.resolved || refused(p.contextAcceptance)) {
    p = (await service.agreementContextAccept(auth)).operation.state.protocol;
  }
  if (twoSided(current)) {
    if (typeof service.vetStep !== 'function') refuse('two_sided_check_off', 'The two-sided check is switched off.');
    let result = await service.vetStep(auth);
    if (result.message !== null) {
      const answer = await sign(session, result.message);
      result = await service.vetStep({ ...auth, signature: decodeSignature(answer) });
    }
    if (result.operation.status !== 'agreement_pending') refuse('purchase_not_open', 'The purchase has ended.');
    p = result.operation.state.protocol;
    if (!p.contextAcceptance?.resolved) p = (await service.agreementContextAccept(auth)).operation.state.protocol;
  }
  if (!p.contextAcceptance?.resolved) refuse('agreement_context_missing', 'the seller context is unresolved');
  return service.agreementPlan({ ...auth, signature });
}

async function submit(session) {
  const { operation, request } = await plan(session);
  const protocol = operation.state.protocol;
  const refs = vetRefs(protocol);
  const agreementSignature = protocol.signatures?.agreement ? undefined : await sign(session, request.agreementMessage);
  const answer = await session.service.agreementSubmit({ ...session.auth, agreementSignature });
  if (answer.operation.status !== 'awaiting_approval') {
    const { status, state } = answer.operation;
    const last = state.protocol.attempts?.at(-1);
    if (status === 'agreement_pending' && state.protocol.stage === 'agreement-signing' && state.protocol.signatures?.agreement && last?.causeCode === 'timeout') {
      refuse('agreement_create_unverified', 'The Agreement signature is saved and the result is still unknown. To check progress, run again for the same purchase.', last);
    }
    refuse('agreement_create_unverified', 'the Agreement is still ' + status, last ?? status);
  }
  receipt(answer.operation.state.protocol);
  return { operation: answer.operation, refs };
}

const lastAttempt = ({ state: { protocol: { attempts = [] } } }) => canonicalize([attempts.length, attempts.at(-1) ?? null]);

const ERROR_CODE = /^[a-z][a-z0-9_]{0,63}$/;
// How long the seller may hold a request it did not finish.
const SELLER_HOLD_MS = 5 * 60 * 1000;

// Tells why the recheck of `before` left the purchase, now `operation`, without the seller's commitment. Only an answer the purchase
// saved as the seller's signed one is told as the seller's, by its status and code; any other is unread or unclear, never a refusal.
function commitmentMissing(before, operation) {
  const { id, state: { protocol } } = operation, purchase = 'purchase ' + id, last = protocol.attempts?.at(-1);
  if (protocol.sellerSuspension) refuse('invalid_state', purchase + ' is suspended, so its seller is asked nothing until it is resumed by name', last);
  if (lastAttempt(before) === lastAttempt(operation)) {
    refuse('commitment_unverified', 'this run asked the seller of ' + purchase + ' nothing; if its approval was withdrawn, it goes no further', last);
  }
  const asked = Date.parse(last?.at), payUntil = paymentPossibleUntil(operation), until = Math.min(payUntil, sellerSessionEnd(protocol));
  if (asked >= sellerSessionEnd(protocol)) {
    refuse('session_key_expired', 'the seller session of ' + purchase + ' has ended, so the current purchase approval does not authorize another seller request', last);
  }
  if (asked > payUntil) {
    refuse('payment_time_too_short', 'too little time is left for a payment of ' + purchase + ' before its approval ends. Nothing was paid', last);
  }
  // Five minutes are named only when the seller can still be asked and a payment started after them.
  const again = when => '; run again ' + (when === 'now' || asked + SELLER_HOLD_MS >= until ? 'now' : when) + '; the seller can be asked and a payment started until ' + new Date(until).toISOString();
  const [latest] = last?.step === 'commitment' ? routeEntries(protocol, DACS_SELLER_HTTP_PATHS.commitments) : [];
  const answer = latest?.[1].refusal;
  if (answer) {
    const error = twoSided(operation) ? savedRefusalError(answer) : null;
    const attempt = error ? { ...last, code: error.code, reason: error.message } : last;
    const status = error ? (error.details.status ?? 'with unknown status') : answer.status;
    const showCode = error ? error.code === answer.error : ERROR_CODE.test(answer.error);
    const told = purchase + ' still has no seller commitment; the seller last answered ' + status + (showCode ? ' ' + answer.error : '');
    if (!refusedWithoutResult(DACS_SELLER_HTTP_PATHS.commitments, answer)) refuse('commitment_required', told + ', which is final', attempt);
    // An expired request is asked under a new ID at once; for a request the seller still holds, five minutes have to pass.
    refuse('commitment_required', told + again(answer.status === 408 ? 'now' : 'after five minutes'), attempt);
  }
  refuse('commitment_unverified', 'the seller commitment of ' + purchase + ' could not be read: the answer is missing or unclear, which is not a refusal by the seller' + again('after five minutes'), last);
}

// The Agreement is on the chain and only the seller's commitment is missing. A recheck asks for it with what is saved: it
// plans, signs and writes nothing for the buyer. The purchase goes on only from the state it saved, not from the recheck's answer.
async function awaitCommitment({ service, auth, current }) {
  const refs = vetRefs(current.state.protocol);
  await service.protocolRecheck(auth);
  const operation = await service.portalOperation(auth.operationId, auth.token);
  if (operation.status === 'agreement_pending') commitmentMissing(current, operation);
  if (operation.status !== 'awaiting_approval') refuse('invalid_state', 'purchase is ' + operation.status);
  receipt(operation.state.protocol);
  return { operation, refs };
}

async function offer({ service, auth, address, input }, operation) {
  const { status, state } = operation;
  if (READBACK.includes(status)) return null;
  if (!['awaiting_approval', 'approved'].includes(status)) refuse('invalid_state', 'purchase is ' + status);
  receipt(state.protocol);
  if (status === 'approved') return service.prepareHandoff(auth);
  const { message, challengeId } = await service.issueApprovalChallenge({ ...auth, address });
  const signature = await sign({ input }, message);
  return service.approve({ ...auth, challengeId, signature });
}

export async function requestPayment({ input, service, auth, current }, { payload, paymentFeeCeilingOs }, reviewed) {
  if (typeof paymentFeeCeilingOs !== 'string' || !POSITIVE_OS_AMOUNT.test(paymentFeeCeilingOs)) {
    refuse('paid_send_not_authorized', 'the payment has no fee limit; this call sent no payment');
  }
  if (reviewed && (typeof reviewed.feeCapOs !== 'string' || !POSITIVE_OS_AMOUNT.test(reviewed.feeCapOs)
    || BigInt(paymentFeeCeilingOs) > BigInt(reviewed.feeCapOs))) {
    refuse('review_changed', 'Review changed. Check status.');
  }
  const request = deepFreeze({ method: 'sendTransaction', params: [payload] });
  bindRequestFeeCeiling(request, paymentFeeCeilingOs);
  let permit;
  try {
    permit = await input.authorizePaidSend(request, { feeCeilingOs: paymentFeeCeilingOs });
    if (!permit || typeof permit !== 'object') throw new TypeError('missing paid send permit');
  } catch (error) { refuse('paid_send_not_authorized', 'this call sent no payment', error); }
  const { network, domain, buyer } = current.terms;
  const key = walletLane({ network, chainIdentity: domain.chainIdentity, address: buyer.wallet });
  await service.nativePaymentLane({ ...auth, key });
  try { return await input.wallet.request(request, { paidApproval: permit }); }
  catch (error) { return { error }; }
}

async function send(session, handoff) {
  const { service, auth } = session;
  const answer = await requestPayment(session, handoff);
  const deadline = performance.now() + PAYMENT_BUDGET_MS;
  const txHash = answer?.success === true && answer.data?.hash;
  if (hash(txHash)) return { deadline, txHash, report: await service.reportWalletResult({ ...auth, txHash }) };
  const cause = answer?.error ?? new Error('the wallet returned no payment hash');
  return { deadline, cause, report: await service.reportWalletResult({ ...auth, walletError: cause.message, walletErrorCode: cause.code }) };
}

// A payment held back because a node gave no clear answer. The purchase stays approved and the next call goes on with it.
const HELD_HANDOFF = ['listing_recheck_unavailable', 'network_identity_unverified'];

const PAYMENT_BUDGET_MS = 240_000;
const pendingEvidence = operation => operation?.state?.protocol?.stage === 'delivered-evidence-pending';

async function recheckDelivery({ service, auth }, operation, deadline = performance.now() + PAYMENT_BUDGET_MS) {
  let previous;
  for (;;) {
    if (pendingEvidence(operation)) {
      const retryAt = operation.state.protocol.deliveredPending?.retryAt;
      if (!Number.isSafeInteger(retryAt) || retryAt === previous) refuse('deliverable_unverified', 'delivery is pending verification');
      previous = retryAt;
      for (let wait = retryAt - Date.now(); wait > 0; wait = retryAt - Date.now()) {
        if (wait >= deadline - performance.now()) refuse('deliverable_unverified', 'delivery is pending verification');
        await new Promise(resolve => { setTimeout(resolve, wait); });
      }
      if (performance.now() >= deadline) refuse('deliverable_unverified', 'delivery is pending verification');
    }
    const result = await service.protocolRecheck(auth);
    if (!pendingEvidence(result.operation)) return result;
    operation = result.operation;
  }
}

async function settle(session, operation) {
  const { input, service, auth } = session;
  const verify = () => service.verifyDeal({ accountId: input.accountId, ...auth });
  const paired = twoSided(operation);
  if (operation.status === 'settled_verified') {
    if (!paired) return { result: await verify() };
    if (pendingEvidence(operation)) await recheckDelivery(session, operation);
    let result = await verify();
    // This check can be the first to take a saved payment to the seller. Wait for the payment record as after a new payment.
    if (pendingEvidence(result.operation)) {
      await recheckDelivery(session, result.operation);
      result = await verify();
    }
    return { result };
  }
  const handoff = await offer(session, operation);
  if (HELD_HANDOFF.includes(handoff?.refused)) refuse(handoff.refused, 'the node gave no clear answer, so no payment was handed out; call again to go on with this purchase');
  if (handoff?.refused === 'payment_time_too_short') refuse(handoff.refused, 'too little time is left for a payment of purchase ' + operation.id + ', so no payment was handed out and nothing was paid; cancel this purchase, then prepare a new one');
  if ((paired && handoff?.refused === 'pay_time_over') || handoff?.refused === 'approval_scope_changed') refuse(handoff.refused, handoff.refusal);
  const sent = handoff?.payload ? await send(session, handoff) : null;
  const result = paired ? await recheckDelivery(session, sent?.report.operation ?? operation, sent?.deadline)
    : await service.protocolRecheck(auth);
  const verification = result.verification ?? sent?.report.verification;
  if (!verification && result.operation.status === 'settled_verified') return { result: await verify(), sent };
  if (verification?.outcome !== 'verified' && READBACK.includes(result.operation.status)) {
    refuse('payment_unresolved', 'payment is pending readback: the payment of purchase ' + operation.id + ' may have been sent, so do not pay again; run again to read it. '
      + 'Cancelling the purchase ends it only when the wallet\'s records prove that nothing was sent', sent?.cause ?? verification);
  }
  return { result: { operation: result.operation, verification }, sent };
}

// The chain observer returns bare lowercase hex. The purchase stores the same address with 0x.
const matchesAddress = (actual, expected) => actual === expected || (hash(actual) && '0x' + actual === expected);

function matches(observation, terms, txHash) {
  return observation?.status === 'included' && observation.txHash === txHash && matchesAddress(observation.payer, terms.buyer.wallet) &&
    matchesAddress(observation.payee, terms.seller.payee) && observation.amountOs === terms.price.amountOs;
}

async function paymentHash({ input, current }, { operation, verification }, sent) {
  const txHash = verification?.txHash;
  if (operation?.id !== current.id || operation.accountId !== current.accountId ||
      canonicalize(operation.terms) !== canonicalize(current.terms) || verification?.outcome !== 'verified' ||
      !hash(txHash) || (sent?.txHash && sent.txHash !== txHash) || !matches(verification.observation, current.terms, txHash)) {
    refuse('payment_unverified', 'payment evidence differs from the purchase', verification);
  }
  let live;
  try { live = await input.protocolPurchases.observeReportedPayment(txHash); }
  catch (error) { refuse('payment_unverified', 'payment readback failed', error); }
  if (!matches(live, current.terms, txHash)) refuse('payment_unverified', 'transfer differs from payment evidence', live);
  return txHash;
}

function validRef(ref) {
  return exact(ref, ['anchor', 'contentHash', 'signer']) && hash(ref.contentHash) && text(ref.signer) &&
    exact(ref.anchor, ['kind', 'locator']) && ref.anchor.kind === 'storage-program' && text(ref.anchor.locator);
}

function completed(operation, paymentTxHash, refs) {
  const { jobId } = operation.terms.protocol;
  const protocol = operation.state.protocol;
  const { delivery, stage } = protocol;
  const latest = protocol.attempts?.at(-1);
  if (latest?.step === 'chain-readback' && latest.outcome === 'indeterminate') {
    refuse('deliverable_unverified', 'delivery readback is inconclusive', latest);
  }
  if (operation.status !== 'settled_verified' || !['delivery-ready', 'delivered'].includes(stage) ||
      !hash(delivery?.payloadHash)) refuse('deliverable_unverified', 'delivery is pending verification', delivery);
  const finalRefs = vetRefs(protocol, true);
  if (refs && canonicalize(refs) !== canonicalize(finalRefs)) refuse('vet_ref_unverified', 'the planned Vet references changed');
  const transcript = { challenge: protocol.challenge?.sessionNonce, ...finalRefs, agreementCreateTxHash: receiptHash(protocol), paymentTxHash,
    deliverable: { payloadHash: delivery.payloadHash, status: stage }, jobId };
  if (!exact(transcript, TRANSCRIPT)) refuse('transcript_invalid', 'unexpected transcript keys');
  if (!plain(protocol.challenge) || !text(transcript.challenge)) refuse('transcript_invalid', 'invalid challenge');
  if (!hash(transcript.agreementCreateTxHash)) refuse('transcript_invalid', 'invalid agreementCreateTxHash');
  if (!text(jobId)) refuse('transcript_invalid', 'invalid jobId');
  if (paymentTxHash === transcript.agreementCreateTxHash) refuse('transcript_invalid', 'paymentTxHash repeats the Agreement CREATE');
  return deepFreeze({ jobId, transcript });
}

/**
 * Drives one buyer and Listing through the public purchase service and returns a frozen jobId and transcript.
 * Throws TypeError for malformed inputs or OperationError for a refused step or unverified result.
 */
export async function driveCompletedPublicPurchase(input) {
  const session = await start(input);
  const { status, state } = session.current;
  const { operation, refs } = status !== 'agreement_pending' ? { operation: session.current }
    : await (state.protocol.stage === 'agreement-anchored' ? awaitCommitment(session) : submit(session));
  const { result, sent } = await settle(session, operation);
  return completed(result.operation, await paymentHash(session, result, sent), refs);
}
