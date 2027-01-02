import { registerHooks } from 'node:module';
import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalize, contentHash } from '@kynesyslabs/dacs/canonical';
import { buildNegotiationMessage, durableRfqLifecycleBindingHash, negotiationChannelId } from '@kynesyslabs/dacs/negotiate';
import { classifyPurchase as realClassifyPurchase } from '@kynesyslabs/dacs/wire';
import { rangeDeadline } from '../src/dacs/negotiation-agreement-time.mjs';
import { cutoff, nextStep } from '../src/dacs/negotiation-order.mjs';
import { view } from '../src/dacs/negotiation-view.mjs';
import { account, jobId, savedJob } from './helpers/negotiation-gate.mjs';
import { buyer, fixture, limits, now, seller, signature } from './helpers/negotiation-limits.mjs';

const rulesUrl = import.meta.resolve('../src/dacs/negotiation-buyer-rules.mjs');
const wireUrl = import.meta.resolve('@kynesyslabs/dacs/wire');
const observerUrl = 'data:text/javascript,' + encodeURIComponent(`
  import * as rules from '${rulesUrl}';
  export * from '${rulesUrl}';
  export const calls = [];
  export const answerSeller = input => { calls.push({ name: 'answerSeller', input: structuredClone(input) }); return rules.answerSeller(input); };
  export const checkBuyerAnswer = input => { calls.push({ name: 'checkBuyerAnswer', input: structuredClone(input) }); return rules.checkBuyerAnswer(input); };
`);
const stubWireUrl = 'data:text/javascript,' + encodeURIComponent(`
  import * as wire from '${wireUrl}';
  export * from '${wireUrl}';
  export const classifyPurchase = verified => {
    const params = verified?.listing?.pipeline?.[0]?.parameters;
    if (params?.rfqInitiator === 'seller') {
      return { kind: 'rfq', range: { lower: '7', upper: '11' }, initiator: 'seller', maxTurns: params.maxTurns, timeoutSec: params.timeoutSec };
    }
    return wire.classifyPurchase(verified);
  };
`);
const { calls } = await import(observerUrl);
const hooks = registerHooks({
  resolve(name, context, next) {
    if (name === './negotiation-buyer-rules.mjs' && context.parentURL.endsWith('/negotiation-answer.mjs')) {
      return { shortCircuit: true, url: observerUrl };
    }
    if (name === '@kynesyslabs/dacs/wire' && context.parentURL.endsWith('/negotiation-authority.mjs')) {
      return { shortCircuit: true, url: stubWireUrl };
    }
    return next(name, context);
  },
});
const { answer, suggest } = await import('../src/dacs/negotiation-answer.mjs');
const { admission, signingTarget } = await import('../src/dacs/negotiation-authority.mjs');
const { machine } = await import('./helpers/negotiation-peer.mjs');
hooks.deregister();

const price = amount => ({ amount, currency: 'DEM' });
const end = now + 60_000;

function sellerFirstFacts(mode = 'rules', maxTurns = 4) {
  const f = fixture();
  const life = f.talk;
  life.authority.verifiedListing.listing.pipeline[0].parameters = { maxTurns, timeoutSec: 300, rfqInitiator: 'seller' };
  life.authority.verifiedListing.pin.contentHash = contentHash(life.authority.verifiedListing.listing);
  life.session.listingPin = structuredClone(life.authority.verifiedListing.pin);
  life.session.initiator = 'seller';
  life.session.expectedSender = seller;
  life.session.maxTurns = maxTurns;
  life.session.turnCount = 0;
  life.session.lastSequence = 0;
  delete life.session.lastMessageHash;
  delete life.session.standingProposal;
  life.bindingHash = durableRfqLifecycleBindingHash('buyer', life.session, life.authority);
  const talk = {
    jobId, operationId: 'purchase', role: 'buyer', revision: 1,
    consent: { oneAgreement: true, initiator: 'seller' },
    limits: { ...limits, answerMode: mode, listing: structuredClone(life.authority.verifiedListing.pin) },
    paused: false, stop: null, closedAt: null, purchase: null,
  };
  return {
    talk, lifecycle: life, now, end, limitsUnchanged: true, bothChecksPassed: true,
    sellerOnOwnList: true, stopped: false, unclearMessage: false,
  };
}

function addTurn(facts, sender, type, amount, sequence = facts.lifecycle.session.lastSequence + 1) {
  const { lifecycle } = facts;
  const { session, channelId } = lifecycle;
  const { message, messageHash } = buildNegotiationMessage({
    canonicalChannelMessageVersion: '1', channelId, sender, sequence, sentAt: now,
    type, body: { rfqBodyVersion: '1', price: price(amount) },
    ...(session.lastSequence ? { refs: { repliesTo: session.lastSequence } } : {}),
  });
  const signed = { ...message, signature: { signatureVersion: '1', signer: sender, algorithm: 'ed25519', value: signature } };
  lifecycle.transcript.push({ sequence, messageHash, message: Buffer.from(canonicalize(signed)).toString('base64url') });
  if (sender === buyer) lifecycle.numberGiven = sequence;
  lifecycle.revision += 1;
  Object.assign(session, {
    turnCount: session.turnCount + 1, lastSequence: sequence, lastMessageHash: messageHash,
    expectedSender: sender === buyer ? seller : buyer,
    standingProposal: { rfqProposalVersion: '1', price: price(amount), sequence, proposer: sender },
  });
  return { message, messageHash };
}

function makeHost(facts) {
  const sent = [];
  const host = {
    withJobLock: async (_id, fn) => fn(structuredClone(facts)),
    mayBuyerSign: async () => ({ ok: true }),
    store: { talk: {
      compareAndSwap: async (_role, _id, expected, next) => {
        if (expected !== facts.talk.revision) return { status: 'stale' };
        facts.talk = structuredClone(next);
        return { status: 'written', record: structuredClone(next) };
      },
    } },
    client: {
      sendOffer: async (_id, p) => { sent.push({ kind: 'offer', p }); return { status: 'ready' }; },
      sendCounter: async (_id, p) => { sent.push({ kind: 'counter', p }); return { status: 'ready' }; },
      sendAccept: async () => { sent.push({ kind: 'accept' }); return { status: 'ready' }; },
      sendReject: async (_id, r) => { sent.push({ kind: 'reject', r }); return { status: 'ready' }; },
    },
    sent,
  };
  return host;
}

test('Real classifier refuses seller-first while test stand-in enables host tests', async () => {
  const sf = await savedJob();
  const { listing, pin } = sf.facts.talk.binding.authority.verifiedListing;
  listing.pipeline[0].parameters.rfqInitiator = 'seller';
  pin.contentHash = contentHash(listing);
  const real = realClassifyPurchase({ disposition: 'verified', listing, pin });
  assert.notEqual(real.kind, 'rfq');
});

test('Wait means wait: buyer saves unused firstOffer, refuses offers before seller opens, and replies without prior buyer price', async () => {
  calls.length = 0;
  const facts = sellerFirstFacts('rules');
  const host = makeHost(facts);
  assert.equal(view(facts).state, 'waiting');
  assert.deepEqual(await answer(host, jobId), { ok: true, value: null });
  assert.equal(calls.length, 0);
  assert.deepEqual(host.sent, []);

  // Even if expectedSender is tampered to buyer at turn zero, buyer never calls answerSeller.
  const tampered = structuredClone(facts);
  tampered.lifecycle.session.expectedSender = buyer;
  const changed = makeHost(tampered);
  assert.deepEqual(await answer(changed, jobId), { ok: false, code: 'proof' });
  assert.deepEqual(changed.sent, []);
  assert.equal(calls.length, 0);

  // Suggestions while waiting return the fixed sentence without calling rules.
  const noted = await suggest(host, jobId, { talk: facts.talk.revision, lifecycle: facts.lifecycle.revision }, { action: 'accept' });
  assert.equal(noted.value.sentence, 'Your suggestion was noted.');
  assert.equal(facts.talk.suggestion, undefined);
  assert.equal(calls.length, 0);

  // Seller opens at 9.5 -> buyer accepts without any prior buyer offer.
  const acceptCase = sellerFirstFacts('rules');
  addTurn(acceptCase, seller, 'offer', '9.5');
  const acceptHost = makeHost(acceptCase);
  const accepted = await answer(acceptHost, jobId);
  assert.equal(accepted.ok, true);
  assert.equal(accepted.value.answer.action, 'accept');
  assert.equal(accepted.value.answer.amount, '9.5');
  assert.deepEqual(acceptHost.sent, [{ kind: 'accept' }]);

  // Seller opens at 9.500000001 -> buyer counters at topPrice 9.5 without any prior buyer offer.
  const counterCase = sellerFirstFacts('rules');
  addTurn(counterCase, seller, 'offer', '9.500000001');
  const counterHost = makeHost(counterCase);
  const countered = await answer(counterHost, jobId);
  assert.equal(countered.ok, true);
  assert.deepEqual(countered.value.answer, { action: 'counter', amount: '9.5' });
  assert.deepEqual(counterHost.sent, [{ kind: 'counter', p: { rfqProposalVersion: '1', price: price('9.5') } }]);

  // At maxTurns (turnsLeft === 0), buyer declines instead of countering.
  const declineCase = sellerFirstFacts('rules', 3);
  addTurn(declineCase, seller, 'offer', '10');
  addTurn(declineCase, buyer, 'counter', '9');
  addTurn(declineCase, seller, 'counter', '10');
  const declineHost = makeHost(declineCase);
  const declined = await answer(declineHost, jobId);
  assert.equal(declined.ok, true);
  assert.deepEqual(declined.value.answer, { action: 'decline', reason: 'price' });
  assert.deepEqual(declineHost.sent, [{ kind: 'reject', r: 'price' }]);
});

test('Admission and signingTarget bind saved initiator and reject missing or mismatched role', async () => {
  const sf = await savedJob();
  const { talk, lifecycle } = sf.facts;
  const { listing, pin } = talk.binding.authority.verifiedListing;
  listing.pipeline[0].parameters.rfqInitiator = 'seller';
  pin.contentHash = contentHash(listing);
  talk.limits.listing = structuredClone(pin);
  talk.consent = { oneAgreement: true, initiator: 'seller' };
  lifecycle.session.listingPin = structuredClone(pin);
  lifecycle.session.initiator = 'seller';
  lifecycle.session.expectedSender = seller;
  lifecycle.bindingHash = durableRfqLifecycleBindingHash('buyer', lifecycle.session, lifecycle.authority);
  sf.live.binding = structuredClone(talk.binding);
  sf.live.limits = structuredClone(talk.limits);
  sf.live.consent = structuredClone(talk.consent);
  assert.equal(admission(talk, sf.live, account, jobId, now), null);

  for (const bad of [{ oneAgreement: true }, { oneAgreement: true, initiator: 'buyer' },
    { oneAgreement: true, initiator: null }, { oneAgreement: true, initiator: 'other' }]) {
    const mutated = structuredClone(talk);
    mutated.consent = bad;
    const live = structuredClone(sf.live);
    live.consent = bad;
    assert.equal(admission(mutated, live, account, jobId, now), 'changed');
  }

  const noFirst = structuredClone(talk);
  delete noFirst.limits.firstOffer;
  const noFirstLive = structuredClone(sf.live);
  noFirstLive.limits = structuredClone(noFirst.limits);
  assert.equal(admission(noFirst, noFirstLive, account, jobId, now), 'limits');

  // signingTarget refuses mutated initiator.
  const wrongRole = structuredClone(sf.facts);
  wrongRole.lifecycle.session.initiator = 'buyer';
  assert.equal(signingTarget(wrongRole, 'receipt', { sequence: 1, messageHash: 'a'.repeat(64) }, now), null);

  // Missing consent or missing consent.initiator is refused even when rfqInitiator is buyer.
  for (const consent of [null, undefined, { oneAgreement: false, initiator: 'buyer' }, { oneAgreement: true }, { oneAgreement: true, initiator: null }]) {
    const buyerFacts = await savedJob();
    buyerFacts.facts.talk.consent = consent;
    buyerFacts.live.consent = consent;
    const expected = consent?.oneAgreement === true ? 'changed' : 'denied';
    assert.equal(admission(buyerFacts.facts.talk, buyerFacts.live, account, jobId, now), expected);
    assert.equal(signingTarget(buyerFacts.facts, 'receipt', { sequence: 1, messageHash: 'a'.repeat(64) }, now), null);
    const ansFacts = sellerFirstFacts('rules', 4);
    ansFacts.lifecycle.session.initiator = 'buyer';
    ansFacts.lifecycle.session.expectedSender = buyer;
    ansFacts.talk.consent = consent;
    const host = makeHost(ansFacts);
    assert.deepEqual(await answer(host, jobId), { ok: false, code: 'proof' });
  }
});

test('Local confirmation while waiting for seller opening sends nothing', async () => {
  const facts = sellerFirstFacts('ask', 4);
  const host = makeHost(facts);
  const request = {
    revision: { talk: facts.talk.revision, lifecycle: facts.lifecycle.revision },
    confirmed: { sequence: 0, hash: null, answer: { action: 'offer', amount: '8' } },
  };
  assert.deepEqual(await answer(host, jobId, request), { ok: true, value: null });
  assert.equal(host.sent.length, 0);
});

test('createBuyerDriver wait uses min(openedAt, startedAt) + timeoutMs for seller opening scan', async () => {
  const s = await machine();
  const { talk, lifecycle } = s.facts;
  const { listing, pin } = talk.binding.authority.verifiedListing;
  listing.pipeline[0].parameters.rfqInitiator = 'seller';
  pin.contentHash = contentHash(listing);
  talk.limits.listing = structuredClone(pin);
  talk.consent = { oneAgreement: true, initiator: 'seller' };
  s.live.binding = structuredClone(talk.binding);
  s.live.limits = structuredClone(talk.limits);
  s.live.consent = structuredClone(talk.consent);
  talk.openedAt = now;
  lifecycle.authority = structuredClone(talk.binding.authority);
  lifecycle.session.listingPin = structuredClone(pin);
  talk.channelId = negotiationChannelId({
    jobId, listingRef: pin, buyer, seller,
    buyerNonce: lifecycle.buyerNonce, sellerNonce: lifecycle.sellerNonce,
  });
  lifecycle.channelId = talk.channelId;
  lifecycle.session.channelId = talk.channelId;
  lifecycle.session.initiator = 'seller';
  lifecycle.session.expectedSender = seller;
  lifecycle.session.startedAt = now + 40_000;
  lifecycle.session.awaitingSince = now + 40_000;
  lifecycle.session.turnCount = 0;
  lifecycle.session.lastSequence = 0;
  lifecycle.transcript = [];
  lifecycle.outbox = [];
  delete lifecycle.session.lastMessageHash;
  delete lifecycle.session.standingProposal;
  lifecycle.bindingHash = durableRfqLifecycleBindingHash('buyer', lifecycle.session, lifecycle.authority);
  s.time = now;
  await s.worker.run();
  await s.worker.wait();
  const waitEvent = s.events.find(value => Array.isArray(value) && value[0] === 'wait');
  assert.deepEqual(waitEvent, ['wait', jobId, talk.openedAt + talk.timeoutMs]);
});

test('Empty clocks: waiting buyer gets 30 s scan only when seller opens and ends late past F', () => {
  const T60 = 60_000;
  const openedAt = now;
  const sellerTalk = { openedAt, binding: { seller }, timeoutMs: T60, end: openedAt + 200_000, signBy: openedAt + 110_000, lastClock: openedAt, stop: null, submissions: [] };
  const life = {
    transcript: [], wrongMessage: null, agreement: null,
    session: { initiator: 'seller', status: 'open', expectedSender: seller, startedAt: openedAt, awaitingSince: openedAt },
  };
  assert.equal(cutoff(sellerTalk, life, []), openedAt + T60 + 30_000);
  const buyerLife = { ...life, session: { ...life.session, initiator: 'buyer', expectedSender: buyer } };
  assert.equal(cutoff(sellerTalk, buyerLife, []), openedAt + T60);
  const lateTalk = { ...sellerTalk, signBy: openedAt + 5_000, lastClock: openedAt + 5_001 };
  assert.deepEqual(nextStep(lateTalk, life, { queue: [], pending: [], processed: [] }), { action: 'end', cause: 'late' });
});

test('Strict end (buyer four ends) and wallet limit stand-in (30 s lease and session end)', () => {
  const generatedAt = now;
  const deadline = generatedAt + 7_200_000;
  const ends = value => ({ sessionEnd: value, approvalEnd: value, delegationEnd: value, commandKeyEnd: value });
  assert.equal(rangeDeadline('buyer', ends(deadline - 1), generatedAt, 7200), deadline);
  assert.equal(rangeDeadline('buyer', ends(deadline), generatedAt, 7200), null);
  assert.equal(rangeDeadline('buyer', ends(deadline + 1), generatedAt, 7200), null);
  assert.equal(rangeDeadline('buyer', { ...ends(deadline - 1), approvalEnd: deadline }, generatedAt, 7200), null);

  function pageLease({ leaseAt, sessionEnd }) {
    const limit = Math.min(leaseAt + 30_000, sessionEnd);
    let signed = false;
    return {
      sign: at => (at < limit ? (signed = true, true) : false),
      confirm: at => signed && at < limit,
      broadcast: at => signed && at < limit,
    };
  }
  const p = pageLease({ leaseAt: now, sessionEnd: now + 60_000 });
  assert.equal(p.sign(now + 29_999), true);
  assert.equal(p.confirm(now + 29_999), true);
  assert.equal(p.broadcast(now + 29_999), true);
  assert.equal(p.confirm(now + 30_000), false);
  assert.equal(p.broadcast(now + 30_000), false);
  const p2 = pageLease({ leaseAt: now, sessionEnd: now + 15_000 });
  assert.equal(p2.sign(now + 15_000), false);
});

test('answer and suggest return cleanly when lifecycle or session is absent', async () => {
  for (const mutate of [
    f => { f.lifecycle = null; },
    f => { f.lifecycle = undefined; },
    f => { delete f.lifecycle.session; },
    f => { delete f.lifecycle.session.buyer; delete f.lifecycle.session.expectedSender; },
  ]) {
    const facts = sellerFirstFacts('rules');
    mutate(facts);
    const host = makeHost(facts);
    const expected = facts.lifecycle ? { ok: false, code: 'proof' } : { ok: true, value: null };
    assert.deepEqual(await answer(host, jobId), expected);
    assert.equal(host.sent.length, 0);
    const rev = { talk: facts.talk.revision, lifecycle: facts.lifecycle?.revision ?? null };
    const noted = await suggest(host, jobId, rev, { action: 'accept' });
    assert.equal(noted.ok, true);
    assert.equal(noted.value.sentence, 'Your suggestion was noted.');
    assert.equal(facts.talk.suggestion, undefined);
    const local = { revision: rev, confirmed: { sequence: 0, hash: null, answer: { action: 'offer', amount: '8' } } };
    assert.deepEqual(await answer(host, jobId, local), expected);
    assert.deepEqual(host.sent, []);
  }
});
