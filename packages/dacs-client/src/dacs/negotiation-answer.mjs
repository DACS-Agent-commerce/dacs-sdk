import { withBuyerLock } from './negotiation-store.mjs';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs/canonical';
import { deriveRfqPriceBand, durableRfqLifecycleBindingHash } from './negotiation-core.mjs';
import { answerSeller, BUYER_RULE_CODES as rules, checkBuyerAnswer, REJECT_REASONS } from './negotiation-buyer-rules.mjs';
import { questionEnd, questionOf, stillAsked } from './negotiation-question.mjs';
import { lastPrice, turnsLeft, unconfirmed, view } from './negotiation-view.mjs';

const ok = value => ({ ok: true, value });
const refuse = code => ({ ok: false, code });
const copy = value => JSON.parse(canonicalize(value));
const contradictions = ['negotiation.number_conflict', 'negotiation.order_conflict'];
const sending = new WeakMap();
const matches = (entry, session) => entry != null && entry.sequence === session.lastSequence && entry.hash === (session.lastMessageHash ?? null);
const current = (revision, { talk, lifecycle }) =>
  Number.isSafeInteger(revision?.talk) && Object.keys(revision).length === 2 &&
  revision.talk === talk.revision && revision.lifecycle === (lifecycle?.revision ?? null);

// The store is scoped to one account. Check the returned records before projecting a job.
function bound(jobId, { talk, lifecycle }) {
  if (!jobId || talk?.role !== 'buyer' || talk.jobId !== jobId || talk.limits?.jobId !== jobId) return false;
  if (!lifecycle) return true;
  try {
    const { session, authority, channelId } = lifecycle;
    const { listing, pin, disposition } = authority.verifiedListing;
    return lifecycle.role === 'buyer' && lifecycle.jobId === jobId && session.jobId === jobId &&
      session.channelId === channelId && session.buyer.primaryClaim === authority.buyer.identityBundle.presentedBy &&
      session.seller.primaryClaim === authority.seller.identityBundle.presentedBy && session.seller.primaryClaim === talk.limits.seller &&
      disposition === 'verified' && talk.limits.item === listing.offering.title &&
      canonicalize(pin) === canonicalize(session.listingPin) && canonicalize(pin) === canonicalize(talk.limits.listing) &&
      canonicalize(session.pricing) === canonicalize(listing.pricing) &&
      durableRfqLifecycleBindingHash('buyer', session, authority) === lifecycle.bindingHash;
  } catch { return false; }
}

function available(facts) {
  const { talk, lifecycle, now, end } = facts;
  const session = lifecycle?.session;
  if (session?.status !== 'open') return false;
  const buyerClaim = session.buyer?.primaryClaim;
  const turnReady = typeof buyerClaim === 'string' && session.expectedSender === buyerClaim &&
    (session.turnCount > 0 || session.initiator === 'buyer');
  return talk.role === 'buyer' && turnReady &&
    talk.paused === false && !talk.buyerStopped && !talk.heldAbort && !talk.abortDraft && !talk.ended &&
    !talk.stop && !talk.heldPeerAbort && !talk.terminalCause && !contradictions.includes(talk.reviewResult) &&
    talk.closedAt == null && !talk.purchase && !lifecycle.failure && !lifecycle.agreement &&
    !unconfirmed(facts) && facts.unclearMessage === false && facts.stopped === false &&
    Number.isSafeInteger(now) && now >= 0 && Number.isSafeInteger(end) && now <= end;
}

// The job lock supplies authenticated records and freshly read local checks.
function inputs(facts) {
  const { lifecycle, talk, now, limitsUnchanged, bothChecksPassed, sellerOnOwnList, stopped, unclearMessage } = facts;
  const { session } = lifecycle;
  const { standingProposal: proposal, lastSequence, lastMessageHash, listingPin, jobId } = session;
  const seller = session.seller.primaryClaim;
  const { minimum, maximum } = deriveRfqPriceBand(session.pricing);
  const sellerPrice = lastPrice({ ...lifecycle, transcript: lifecycle.transcript.slice(-1) }, 'seller');
  const ourLastPrice = lastPrice(lifecycle, 'buyer');
  const first = session.turnCount === 0;
  const savedInitiator = talk.consent?.oneAgreement === true && Object.hasOwn(talk.consent, 'initiator') &&
    (talk.consent.initiator === 'buyer' || talk.consent.initiator === 'seller') ? talk.consent.initiator : null;
  const missingPrior = session.initiator === 'buyer' ? !ourLastPrice
    : session.turnCount === 1 ? Boolean(ourLastPrice) : !ourLastPrice;
  if (talk.limits.item !== lifecycle.authority.verifiedListing.listing.offering.title ||
      turnsLeft(session) === null || lifecycle.transcript.length !== session.turnCount ||
      minimum.currency !== 'DEM' || maximum.currency !== 'DEM' ||
      (session.initiator !== 'buyer' && session.initiator !== 'seller') ||
      !savedInitiator || session.initiator !== savedInitiator ||
      (first ? session.initiator !== 'buyer' || proposal || lastSequence !== 0 || sellerPrice || ourLastPrice :
        !sellerPrice || missingPrior || proposal?.proposer !== seller || proposal.sequence !== lastSequence ||
        canonicalize(proposal.price) !== canonicalize(sellerPrice) || !lastMessageHash ||
        lifecycle.transcript.at(-1)?.sequence !== lastSequence || lifecycle.transcript.at(-1).messageHash !== lastMessageHash)) return null;
  return {
    sellerPrice, ourLastPrice, sellerMessage: first ? null : { sequence: lastSequence, price: sellerPrice },
    limits: talk.limits, range: { lower: minimum.amount, upper: maximum.amount }, turnsLeft: turnsLeft(session) + 1,
    state: { now, limitsUnchanged, bothChecksPassed, sellerOnOwnList, stopped, unclearMessage, listing: listingPin, seller, jobId },
  };
}

// The open question for a person, or null. It only reads. The caller holds the job lock.
export function openQuestion(facts) {
  try {
    const { talk, lifecycle, now } = facts;
    if (!lifecycle || lifecycle.draft || !bound(talk.jobId, facts) || !available(facts) || now > questionEnd(facts) ||
        (matches(talk.review, lifecycle.session) && talk.reviewResult !== 'changed')) return null;
    const input = inputs(facts);
    return input && answerSeller(input).action === 'ask' ? questionOf(facts, input.sellerPrice) : null;
  } catch { return null; }
}

function check(input, { answer, source }) {
  if (!['ask', 'rules'].includes(input.limits.answerMode)) return refuse('limits');
  const result = checkBuyerAnswer({ ...input, answer, source });
  if (result.ok) {
    if (answer.action === 'decline' && !input.sellerMessage) return refuse('turn');
    if (answer.action === 'offer' && answer.amount !== input.limits.firstOffer) return refuse('turn');
    return ok(null);
  }
  switch (result.code) {
    case rules.mode: case rules.checksFailed: case rules.sellerNotListed: return refuse('denied');
    case rules.limits: return refuse('limits');
    case rules.limitsChanged: return refuse('changed');
    case rules.expired: return refuse('expired');
    case rules.stopped: return refuse('stopped');
    case rules.unclearMessage: return refuse('unconfirmed');
    default: return refuse('turn');
  }
}

function recheck(facts) {
  const { review } = facts.talk;
  if (!bound(facts.talk.jobId, facts)) return refuse('proof');
  if (facts.talk.reviewResult === 'turn') return refuse('turn');
  if (!review || !available(facts) || !matches(review, facts.lifecycle.session)) return refuse('changed');
  if (review.source === 'person' && (!matches(review.approval, facts.lifecycle.session) ||
      canonicalize(review.answer) !== canonicalize(review.approval.answer))) return refuse('turn');
  const input = inputs(facts);
  return input ? check(input, review) : refuse('proof');
}

export function checkReview(facts) {
  try { return recheck(facts); } catch { return refuse('proof'); }
}

function candidate(value) {
  const { action, amount, reason } = value;
  const count = Object.keys(value).length;
  if (action === 'accept' && count === 1) return value;
  if (action === 'counter' && count === 2 && typeof amount === 'string' && amount !== '0' &&
      /^(0|[1-9][0-9]{0,17})(\.[0-9]{0,8}[1-9])?$/.test(amount)) return value;
  if (action === 'decline' && count === 1) return { action, reason: 'unspecified' };
  if (action === 'decline' && count === 2 && REJECT_REASONS.includes(reason)) return value;
  return null;
}

export function wellFormed(value) {
  try { return candidate(copy(value)) !== null; } catch { return false; }
}

async function save(host, talk, changes) {
  const next = { ...talk, ...changes, revision: talk.revision + 1 };
  let saved;
  try { saved = await host.store.talk.compareAndSwap('buyer', talk.jobId, talk.revision, next); }
  catch { return refuse('store'); }
  if (saved?.status === 'written') return ok(null);
  return refuse(saved?.status === 'stale' ? 'changed' : 'store');
}

// Capture the caller's turn reference before either entry waits for storage.
export function suggestionTarget({ sequence, target }) {
  return { sequence, target: { sequence: target?.sequence, hash: target?.hash } };
}

export function matchesSellerTurn({ sequence, target }, lifecycle) {
  const { sequence: nested, hash } = target ?? {};
  if (sequence === undefined && nested === undefined && hash === undefined) return true;
  const session = lifecycle?.session, proposal = session?.standingProposal;
  return !!proposal && proposal.proposer === session.seller.primaryClaim &&
    proposal.sequence === session.lastSequence && !!session.lastMessageHash &&
    (sequence === undefined || sequence === session.lastSequence) &&
    (nested === undefined || nested === session.lastSequence) &&
    (hash === undefined || hash === session.lastMessageHash);
}

export async function suggest(host, jobId, revision, value, reference = {}) {
  let suggestion;
  try {
    revision = copy(revision);
    suggestion = candidate(copy(value));
  } catch { return refuse('turn'); }
  if (!suggestion) return refuse('turn');
  if (typeof host?.withJobLock !== 'function' || typeof host.store?.talk?.compareAndSwap !== 'function') return refuse('runtime');
  return withBuyerLock(host, jobId, async facts => {
    const verified = bound(jobId, facts);
    if (!matchesSellerTurn(reference, verified ? facts.lifecycle : null)) return refuse('stale');
    const noted = ok({ ...view(verified ? facts : { code: 'store' }), sentence: 'Your suggestion was noted.' });
    const { talk, lifecycle } = facts;
    if (!verified || !current(revision, facts) || !available(facts) || lifecycle.draft ||
        talk.limits.answerMode !== 'rules') return noted;
    const session = lifecycle.session;
    if (session.standingProposal?.proposer !== session.seller.primaryClaim ||
        session.standingProposal.sequence !== session.lastSequence || !session.lastMessageHash ||
        matches(talk.suggestion, session) || matches(talk.review, session)) return noted;
    const entry = { sequence: session.lastSequence, hash: session.lastMessageHash, candidate: suggestion };
    const saved = await save(host, talk, { suggestion: entry });
    return saved.ok || saved.code === 'changed' ? noted : saved;
  });
}

function decide(facts, decisionId, approval, retry) {
  const { talk, lifecycle: { session } } = facts;
  const input = inputs(facts);
  if (!input) return refuse('proof');
  let suggestion = input.sellerPrice && matches(talk.suggestion, session) ? talk.suggestion.candidate : undefined;
  if (retry && talk.review.source === 'suggestion') {
    const { answer } = talk.review;
    suggestion = answer.action === 'accept' ? { action: 'accept' } : answer;
  }
  const result = answerSeller(suggestion === undefined ? input : { ...input, suggestion });
  const sequence = session.lastSequence;
  const hash = session.lastMessageHash ?? null;
  if (result.action === 'ask') {
    if (!approval) return ok(null);
    if (!matches(approval, session) || Object.keys(approval).length !== 3) return refuse('turn');
  } else if (approval) return refuse('turn');
  const { suggestionRefused, ...automatic } = result;
  const source = approval ? 'person' : suggestion !== undefined && suggestionRefused === undefined ? 'suggestion' : 'rules';
  const review = { sequence, hash, decisionId, source, answer: approval ? approval.answer : automatic, approval };
  const checked = check(input, review);
  return checked.ok ? ok(review) : checked;
}

function send(client, jobId, { action, amount, reason }) {
  if (action === 'accept') return client.sendAccept(jobId);
  if (action === 'decline') return client.sendReject(jobId, reason);
  const proposal = { rfqProposalVersion: '1', price: { amount, currency: 'DEM' } };
  return action === 'offer' ? client.sendOffer(jobId, proposal) : client.sendCounter(jobId, proposal);
}

function resultOf(sent) {
  if (sent?.status === 'ready' || sent?.status === 'duplicate') return 'ready';
  if (sent?.status === 'conflict') return 'changed';
  if (sent?.status === 'rejected') return contradictions.includes(sent.code) ? sent.code : 'turn';
  return 'unconfirmed';
}

const replay = (review, result) => result === 'ready' ? ok(review) : refuse(result);

function unreserved({ talk, lifecycle }) {
  const { channelId, draft, numberGiven, outbox, session } = lifecycle;
  if (draft !== undefined || !Number.isSafeInteger(numberGiven) || numberGiven < 0 || numberGiven > talk.review.sequence ||
      !Number.isSafeInteger(talk.revision) || talk.revision < 0 || !Number.isSafeInteger(lifecycle.revision) || lifecycle.revision < 0 ||
      (talk.channelId !== undefined && talk.channelId !== channelId)) return false;
  // Even a rejected packet owns its number. Only earlier turns may be in the outbox.
  try {
    return outbox.every(({ packet }) => {
      if (packet.kind !== 'turn' || packet.channelId !== channelId || packet.sender !== session.buyer.primaryClaim) return false;
      const bytes = atob(packet.message.replaceAll('-', '+').replaceAll('_', '/'));
      const message = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bytes, c => c.charCodeAt(0))));
      return message.channelId === channelId && message.sender === packet.sender &&
        Number.isSafeInteger(message.sequence) && message.sequence > 0 && message.sequence <= numberGiven;
    });
  } catch { return false; }
}

async function dispatch(host, jobId, review) {
  let result;
  try { result = resultOf(await send(host.client, jobId, review.answer)); }
  catch { result = 'unconfirmed'; }
  // Reload after the external wait. A later turn owns its own result.
  return withBuyerLock(host, jobId, async ({ talk }) => {
    if (talk?.jobId !== jobId || talk.review?.decisionId !== review.decisionId) return refuse('changed');
    if (talk.reviewResult) return replay(talk.review, talk.reviewResult);
    const saved = await save(host, talk, { reviewResult: result });
    return saved.ok ? replay(review, result) : saved;
  });
}

// Concurrent callers share the worker's send without holding the job lock over it.
function sendOnce(host, jobId, review) {
  const { talk } = host.store;
  if (!sending.has(talk)) sending.set(talk, new Map());
  const pending = sending.get(talk);
  const id = review.decisionId;
  if (!pending.has(id)) pending.set(id, dispatch(host, jobId, review).finally(() => pending.delete(id)));
  return pending.get(id);
}

// Only the local confirmation path supplies a request. The worker never waits for a suggestion.
export async function answer(host, jobId, request = null) {
  if (typeof host?.withJobLock !== 'function' || typeof host.store?.talk?.compareAndSwap !== 'function' || typeof host.mayBuyerSign !== 'function' ||
      !['sendOffer', 'sendCounter', 'sendAccept', 'sendReject'].every(name => typeof host.client?.[name] === 'function')) {
    return refuse('runtime');
  }
  let local;
  try { local = copy(request); } catch { return refuse('turn'); }
  if (local !== null && (!local?.revision || !local.confirmed || Object.keys(local).length !== 2)) return refuse('turn');
  let pending;
  const decision = await withBuyerLock(host, jobId, async facts => {
    const { talk, lifecycle } = facts;
    if (!talk) return refuse('missing');
    if (!bound(jobId, facts)) return refuse('proof');
    const revision = local?.revision ?? { talk: talk.revision, lifecycle: lifecycle?.revision ?? null };
    const approval = local?.confirmed ?? null;
    const decisionId = sha256Hex(canonicalize({ jobId, revision, approval }));
    const { review, reviewResult } = talk;
    // The same answer to the open question is a repeat, also when the talk was saved in between.
    const same = review?.decisionId === decisionId || Boolean(approval && review?.approval && reviewResult !== 'changed' &&
      lifecycle && matches(approval, lifecycle.session) && canonicalize(approval) === canonicalize(review.approval));
    if (same && reviewResult) return replay(review, reviewResult);
    if (local && !same && !current(local.revision, facts) && !stillAsked(local, facts)) return refuse('changed');
    const onTurn = lifecycle && matches(review, lifecycle.session);
    if (reviewResult === 'changed' && lifecycle && !onTurn) {
      if (!Number.isSafeInteger(review?.sequence) || lifecycle.session.lastSequence <= review.sequence) return refuse('changed');
    }
    const open = available(facts);
    const retry = reviewResult === 'changed' && onTurn && open && (local || review.source !== 'person') && unreserved(facts);
    if (!local && reviewResult && onTurn && !retry) return replay(review, reviewResult);
    if (!open || lifecycle.draft) return ok(null);
    if (local && facts.now > questionEnd(facts)) return refuse('expired');
    if (!retry && (same || onTurn)) {
      if (local && !same) return refuse('turn');
      // The lifecycle owns a reserved number even when the packet was rejected.
      if (lifecycle.numberGiven > review.sequence) return refuse('unconfirmed');
      const checked = checkReview(facts);
      if (checked.ok) pending = review;
      return checked;
    }
    let result;
    try { result = decide(facts, decisionId, approval, retry); } catch { return refuse('proof'); }
    if (!result.ok || !result.value) return result;
    const saved = await save(host, talk, { review: result.value, reviewResult: null, suggestion: null });
    if (!saved.ok) return saved;
    pending = result.value;
    return result;
  });
  return pending ? sendOnce(host, jobId, pending) : decision;
}
