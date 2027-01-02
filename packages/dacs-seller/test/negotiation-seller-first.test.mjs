import './helpers/kit-guard-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalize, compositeVerificationAddress, contentHash, DACS_STANDARD_PIN, identityBundleHash, sha256Hex,
} from '@kynesyslabs/dacs';
import { PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';
import {
  buildNegotiationMessage, createFixedPriceAgreementSigningPlan, deriveRfqAgreement,
  durableRfqLifecycleBindingHash,
} from '@kynesyslabs/dacs/negotiate';
import { SELLER_SENTENCES } from '../src/dacs/negotiation-rules.mjs';
import * as rules from '../src/dacs/negotiation-rules.mjs';
import { createSellerAuthority } from '../src/dacs/negotiation/authority.mjs';
import { clockTime, schedule, withinWindow } from '../src/dacs/negotiation/clock.mjs';
import { mayCosign, maySignAnswer, review, sendAnswer } from '../src/dacs/negotiation/decisions.mjs';
import { acceptedOpening, checkSellerOpening } from '../src/dacs/negotiation/policy.mjs';
import { validateSavedPair } from '../src/dacs/negotiation/recovery-checks.mjs';
import { createTalkReservations } from '../src/dacs/negotiation/reservations.mjs';
import { signingTarget } from '../src/dacs/negotiation/signing-target.mjs';
import { talkView } from '../src/dacs/negotiation/view.mjs';
import { SELLER_PROFILE } from '../src/dacs/session-admission.mjs';
import { rangeDeadline } from '../../dacs-client/src/dacs/negotiation-agreement-time.mjs';
import { addressForClaim } from '../src/dacs/demos-claims.mjs';
import { DEM_RAIL } from '../src/dacs/listing.mjs';
import { initial, jobId, lifecycleRecord } from './helpers/negotiation-store.mjs';

const { buyer, seller } = initial().binding;
const range = { lower: '7', upper: '11' };
const price = amount => ({ amount, currency: 'DEM' });
const T = 300_000;
const A = initial().lastClock;

function memoryStore(record) {
  let current = structuredClone(record);
  return {
    get: () => structuredClone(current),
    set: next => { current = structuredClone(next); },
    load: async () => ({ status: 'ok', record: structuredClone(current) }),
    compareAndSwap: async (_role, _id, expected, next) => {
      if (expected !== current.revision) return { status: 'stale' };
      current = structuredClone(next);
      return { status: 'written', record: structuredClone(current) };
    },
  };
}

function makeTurn(channelId, sequence, sender, type, body, refs, sentAt = A) {
  const { message, messageHash } = buildNegotiationMessage({
    canonicalChannelMessageVersion: '1', channelId, sequence, sender, sentAt,
    type, body: { rfqBodyVersion: '1', ...body }, ...(refs ? { refs } : {}),
  });
  const signed = { ...message, signature: { signatureVersion: '1', signer: sender, algorithm: 'ed25519', value: 'A'.repeat(86) } };
  return { sequence, messageHash, message: Buffer.from(canonicalize(signed)).toString('base64url'), unsigned: message };
}

async function sellerFirstWorld(_t, settings) {
  const life = structuredClone(await lifecycleRecord());
  const { listing, pin: listingPin } = life.authority.verifiedListing;
  listing.offering.deliverable = { kind: 'storage-program', accessModel: 'public' };
  listing.seller.publicEndpoint = 'https://shop.example';
  listing.acceptedRails = [DEM_RAIL];
  listing.pipeline = [
    { kind: 'negotiate-rfq', parameters: { maxTurns: 4, timeoutSec: 300, rfqInitiator: 'seller' } },
    { kind: 'commit-payee-bound-agreement' },
    { kind: 'pay-dem', parameters: { rail: DEM_RAIL.railId } },
    { kind: 'deliver-storage-program' },
  ];
  listingPin.contentHash = contentHash(listing);
  life.authority.selectedRail = DEM_RAIL;
  life.authority.payoutBindings = [{ railId: DEM_RAIL.railId, phaseIndex: 2, payeeAddress: addressForClaim(seller) }];
  life.session.listingPin = structuredClone(listingPin);
  life.session.initiator = 'seller';
  life.session.expectedSender = seller;
  life.session.turnCount = 0;
  life.session.lastSequence = 0;
  delete life.session.lastMessageHash;
  delete life.session.standingProposal;
  life.session.status = 'open';
  life.session.startedAt = A;
  life.session.awaitingSince = A;
  life.session.timeoutMs = T;
  delete life.session.agreed;
  life.transcript = [];
  life.numberGiven = 0;
  life.outbox = [];
  life.revision = 1;
  delete life.draft;
  delete life.agreement;
  delete life.agreementProposal;
  life.bindingHash = durableRfqLifecycleBindingHash('seller', life.session, life.authority);
  const B = A + 90 * 60_000;
  const row = {
    ...initial(),
    settings: structuredClone(settings),
    settingsRevision: 's-init',
    lastClock: A,
    B,
    binding: { ...initial().binding, listingPin: structuredClone(listingPin), session: { id: 'both', expiresAt: B + 30 * 60_000 } },
    signatureSlots: {},
  };
  delete row.reviewTarget;
  delete row.answerReview;
  delete row.closedAt;
  const talkStore = memoryStore(row);
  const lifeStore = memoryStore(life);
  const state = { settings: structuredClone(settings), sent: [], aborts: [], alive: true, allowed: true, clock: A, reserved: false, proposals: new Map() };
  const host = {
    store: { talk: talkStore, lifecycle: lifeStore },
    rules,
    readSettings: async () => structuredClone(state.settings),
    live: async () => state.alive,
    talkAllowed: async () => state.allowed,
    nowMs: () => state.clock,
    deadlineOf: rec => rec.session.awaitingSince + rec.session.timeoutMs,
    proposalBytes: async id => state.proposals.get(id) ?? null,
    directAgreement: async (_host, _jobId, op, input) => {
      const rec = lifeStore.get();
      if (op === 'decode') return JSON.parse(Buffer.from(input).toString('utf8'));
      if (op === 'plan') return createFixedPriceAgreementSigningPlan(deriveRfqAgreement({ ...rec.authority, session: rec.session, generatedAt: input.generatedAt }));
      return null;
    },
    reserveAgreement: async (_jobId, intent) => {
      state.reserved = true;
      const cur = talkStore.get();
      const rec = lifeStore.get();
      const next = {
        ...cur, revision: cur.revision + 1, agreementApproval: intent.approval,
        signatureSlots: { ...cur.signatureSlots, agreement: {
          target: intent.approval, approval: intent.approval, signer: seller,
          domain: intent.plan.separator, bytes: intent.plan.signedBytes,
        } },
      };
      talkStore.set(next);
      return rec.revision === intent.lifecycleRevision;
    },
    lifecycle: {
      sendOffer: async (_id, proposal) => { state.sent.push({ kind: 'offer', proposal }); return { status: 'ready' }; },
      sendCounter: async (_id, proposal) => { state.sent.push({ kind: 'counter', proposal }); return { status: 'ready' }; },
      sendAccept: async () => { state.sent.push({ kind: 'accept' }); return { status: 'ready' }; },
      sendReject: async (_id, reason) => { state.sent.push({ kind: 'reject', reason }); return { status: 'ready' }; },
      sendAbort: async (_id, reason) => { state.aborts.push(reason); return { status: 'ready' }; },
      receive: async packet => { state.sent.push({ kind: 'receive', packetId: packet.packetId }); return { status: 'ready' }; },
    },
  };
  return { host, talkStore, lifeStore, state };
}

test('Exact aim: every seller opening row and manual validation sentence', () => {
  assert.deepEqual(checkSellerOpening(null, { answerMode: 'rules' }), { ok: false, code: 'changed' });
  assert.deepEqual(checkSellerOpening({ lower: '11', upper: '7' }, { answerMode: 'rules' }), { ok: false, code: 'changed' });
  assert.deepEqual(checkSellerOpening(range, { answerMode: 'auto' }), { ok: false, code: 'changed' });
  assert.deepEqual(checkSellerOpening(range, { answerMode: 'rules', extra: true }), { ok: false, code: 'changed' });
  assert.deepEqual(checkSellerOpening(range, { answerMode: 'rules', lowestPrice: null }), { ok: false, code: 'changed' });
  assert.deepEqual(checkSellerOpening(range, { answerMode: 'rules', lowestPrice: null }, '9'), { ok: false, code: 'changed' });
  assert.deepEqual(checkSellerOpening(range, { answerMode: 'rules', lowestPrice: '12' }, '9'), { ok: false, code: 'changed' });
  assert.deepEqual(checkSellerOpening(range, { answerMode: 'rules', lowestPrice: 'bad' }, '9'), { ok: false, code: 'changed' });

  const base = { answerMode: 'rules', lowestPrice: '8.5', aimPrice: '9' };
  assert.deepEqual(checkSellerOpening(range, { answerMode: 'ask', lowestPrice: '8.5', aimPrice: '9' }), { ok: false, code: 'ask' });
  assert.deepEqual(checkSellerOpening(range, { answerMode: 'rules', aimPrice: '9' }), { ok: false, code: 'ask' });
  assert.deepEqual(checkSellerOpening(range, { answerMode: 'rules', lowestPrice: '8.5' }), { ok: false, code: 'ask' });
  assert.deepEqual(checkSellerOpening(range, { answerMode: 'rules', lowestPrice: '8.5', aimPrice: null }), { ok: false, code: 'ask' });
  assert.deepEqual(checkSellerOpening(range, { answerMode: 'rules', lowestPrice: '8.5', aimPrice: '8.499999999' }), { ok: false, code: 'ask' });
  assert.deepEqual(checkSellerOpening(range, { answerMode: 'rules', lowestPrice: '8.5', aimPrice: '11.000000001' }), { ok: false, code: 'ask' });
  assert.deepEqual(checkSellerOpening(range, { answerMode: 'rules', lowestPrice: '8.5', aimPrice: '8.5' }), { ok: true, value: '8.5' });
  assert.deepEqual(checkSellerOpening(range, { answerMode: 'rules', lowestPrice: '8.5', aimPrice: '11' }), { ok: true, value: '11' });
  assert.deepEqual(checkSellerOpening(range, base), { ok: true, value: '9' });

  assert.deepEqual(checkSellerOpening(range, base, 'bad'), { ok: false, code: 'rule_answer' });
  assert.deepEqual(checkSellerOpening(range, base, '0'), { ok: false, code: 'rule_answer' });
  assert.deepEqual(checkSellerOpening(range, base, null), { ok: false, code: 'rule_answer' });
  assert.deepEqual(checkSellerOpening(range, base, '6'), { ok: false, code: 'rule_outside_range' });
  assert.deepEqual(checkSellerOpening(range, base, '12'), { ok: false, code: 'rule_outside_range' });
  assert.deepEqual(checkSellerOpening(range, base, '8.499999999'), { ok: false, code: 'rule_below_lowest' });
  assert.deepEqual(checkSellerOpening(range, base, '8.5'), { ok: true, value: '8.5' });
  assert.deepEqual(checkSellerOpening(range, base, '11'), { ok: true, value: '11' });
  assert.deepEqual(checkSellerOpening(range, base, '10'), { ok: true, value: '10' });
  assert.deepEqual(checkSellerOpening(range, { answerMode: 'rules' }, '7'), { ok: true, value: '7' });

  assert.equal(SELLER_SENTENCES.rule_answer, "This answer isn't valid, so it wasn't sent.");
  assert.equal(SELLER_SENTENCES.rule_outside_range, "This price is outside the range in your Listing, so it wasn't sent.");
  assert.equal(SELLER_SENTENCES.rule_below_lowest, "This answer is below your lowest price, so it wasn't sent. To go lower, change your lowest price first.");
});

test('Exact aim: manual opening without floor requires Agreement approval and blocks changed settings at signing', async t => {
  const sf = await sellerFirstWorld(t, { answerMode: 'rules' });
  const asked = await review(sf.host, jobId);
  assert.equal(asked.code, 'ask');
  assert.equal(asked.question, 'What price do you want to offer?');
  const shown = talkView(sf.talkStore.get(), sf.lifeStore.get(), null, sf.state.clock);
  assert.equal(shown.state, 'review');
  assert.equal(shown.detail, 'What price do you want to offer?');
  assert.equal(shown.decisionId, asked.decisionId);

  const noted = await review(sf.host, jobId, { decisionId: asked.decisionId, kind: 'suggest', candidate: { action: 'accept' } }, { state: 'review' });
  assert.equal(noted.sentence, 'Your suggestion was noted.');

  const invalid = await review(sf.host, jobId, { decisionId: asked.decisionId, kind: 'answer', answer: { action: 'offer', amount: '12' } });
  assert.deepEqual(invalid, { ok: false, code: 'rule_outside_range' });
  const currentAsk = sf.talkStore.get().reviewTarget;
  assert.equal(currentAsk.requiresPerson, true);

  const confirmed = await review(sf.host, jobId, { decisionId: currentAsk.decisionId, kind: 'answer', answer: { action: 'offer', amount: '7' } });
  assert.deepEqual(confirmed, { ok: true });
  const offerTarget = sf.talkStore.get().reviewTarget;
  const sent = await sendAnswer(sf.host, jobId, offerTarget.decisionId);
  assert.deepEqual(sent, { status: 'ready' });
  assert.deepEqual(sf.state.sent, [{ kind: 'offer', proposal: { rfqProposalVersion: '1', price: price('7') } }]);

  // Simulate lifecycle advancing to draft, then raise floor above 7 before signing.
  const draftLife = sf.lifeStore.get();
  const offer = makeTurn(draftLife.channelId, 1, seller, 'offer', { price: price('7') });
  draftLife.revision += 1;
  draftLife.numberGiven = 1;
  draftLife.draft = offer.unsigned;
  sf.lifeStore.set(draftLife);
  assert.equal(await maySignAnswer(sf.host, jobId, offerTarget.decisionId, offer.unsigned), true);
  sf.state.settings = { answerMode: 'rules', lowestPrice: '8.5', aimPrice: '9' };
  assert.equal(await maySignAnswer(sf.host, jobId, offerTarget.decisionId, offer.unsigned), false);
  sf.state.settings = { answerMode: 'rules' };
  const stoppedRow = sf.talkStore.get();
  stoppedRow.stopped = true;
  sf.talkStore.set(stoppedRow);
  assert.equal(await maySignAnswer(sf.host, jobId, offerTarget.decisionId, offer.unsigned), false);
  stoppedRow.stopped = false;
  sf.talkStore.set(stoppedRow);

  // Buyer accepts seller's opening 7 directly and proposes; no automatic countersignature without floor.
  const accept = makeTurn(draftLife.channelId, 2, buyer, 'accept', { acceptedSequence: 1 }, { repliesTo: 1 });
  const agreed = { ...price('7'), sequence: 2, messageHash: accept.messageHash };
  const acceptedLife = sf.lifeStore.get();
  delete acceptedLife.draft;
  acceptedLife.transcript = [{ sequence: 1, messageHash: offer.messageHash, message: offer.message },
    { sequence: 2, messageHash: accept.messageHash, message: accept.message }];
  acceptedLife.session.turnCount = 1;
  acceptedLife.session.lastSequence = 2;
  acceptedLife.session.lastMessageHash = accept.messageHash;
  acceptedLife.session.expectedSender = buyer;
  acceptedLife.session.standingProposal = { rfqProposalVersion: '1', price: price('7'), sequence: 1, proposer: seller };
  acceptedLife.session.status = 'accepted';
  acceptedLife.session.agreed = agreed;
  const plan = createFixedPriceAgreementSigningPlan(deriveRfqAgreement({ ...acceptedLife.authority, session: acceptedLife.session, generatedAt: A }));
  const packet = { packetVersion: '1', packetId: 'prop-1', jobId, channelId: acceptedLife.channelId,
    sender: buyer, recipient: seller, kind: 'agreement-proposal', plan,
    buyerContribution: { contributionVersion: '1', planHash: plan.planHash, role: 'buyer', party: buyer } };
  acceptedLife.agreementProposal = { packet, arrivedAt: A };
  sf.lifeStore.set(acceptedLife);
  sf.state.proposals.set('prop-1', Buffer.from(JSON.stringify(packet)));
  assert.ok(acceptedOpening(acceptedLife, sf.state.settings, agreed, sf.talkStore.get().answerReview));
  assert.equal(await mayCosign(sf.host, jobId, agreed), false);
  assert.equal(sf.state.reserved, false);
  const approvalAsk = await review(sf.host, jobId);
  assert.equal(approvalAsk.source, 'person');
  assert.deepEqual(await review(sf.host, jobId, { decisionId: approvalAsk.decisionId, kind: 'approveAgreement', agreementHash: plan.agreementHash }), { ok: true });
  assert.equal(await mayCosign(sf.host, jobId, agreed), true);
  assert.equal(sf.state.reserved, true);
});

test('Exact aim: rules opening allows automatic countersignature only while settings still authorize aim', async t => {
  const sf = await sellerFirstWorld(t, { answerMode: 'rules', lowestPrice: '8.5', aimPrice: '9' });
  const target = await review(sf.host, jobId);
  assert.equal(target.source, 'rules');
  assert.deepEqual(target.answer, { action: 'offer', amount: '9' });
  const offer = makeTurn(sf.lifeStore.get().channelId, 1, seller, 'offer', { price: price('9') });
  const accept = makeTurn(sf.lifeStore.get().channelId, 2, buyer, 'accept', { acceptedSequence: 1 }, { repliesTo: 1 });
  const agreed = { ...price('9'), sequence: 2, messageHash: accept.messageHash };
  const life = sf.lifeStore.get();
  life.transcript = [{ sequence: 1, messageHash: offer.messageHash, message: offer.message },
    { sequence: 2, messageHash: accept.messageHash, message: accept.message }];
  life.session.turnCount = 1;
  life.session.lastSequence = 2;
  life.session.lastMessageHash = accept.messageHash;
  life.session.expectedSender = buyer;
  life.session.standingProposal = { rfqProposalVersion: '1', price: price('9'), sequence: 1, proposer: seller };
  life.session.status = 'accepted';
  life.session.agreed = agreed;
  const plan = createFixedPriceAgreementSigningPlan(deriveRfqAgreement({ ...life.authority, session: life.session, generatedAt: A }));
  const packet = { packetVersion: '1', packetId: 'prop-2', jobId, channelId: life.channelId,
    sender: buyer, recipient: seller, kind: 'agreement-proposal', plan,
    buyerContribution: { contributionVersion: '1', planHash: plan.planHash, role: 'buyer', party: buyer } };
  life.agreementProposal = { packet, arrivedAt: A };
  sf.lifeStore.set(life);
  sf.state.proposals.set('prop-2', Buffer.from(JSON.stringify(packet)));
  assert.equal(await mayCosign(sf.host, jobId, agreed), true);
  assert.equal(sf.state.reserved, true);
});

test('signingTarget admits seller offer only at turn zero with no refs and blocks counter at zero', async t => {
  const sf = await sellerFirstWorld(t, { answerMode: 'rules', lowestPrice: '8.5', aimPrice: '9' });
  const row = sf.talkStore.get();
  const life = sf.lifeStore.get();
  life.numberGiven = 1;
  life.draft = makeTurn(life.channelId, 1, seller, 'offer', { price: price('9') }).unsigned;
  const approval = { action: 'offer', sequence: 1, price: price('9') };
  assert.ok(signingTarget(row, life, 'turn', approval, null, A));
  assert.equal(signingTarget(row, { ...life, session: { ...life.session, initiator: 'buyer' } }, 'turn', approval, null, A), null);
  assert.equal(signingTarget(row, { ...life, session: { ...life.session, turnCount: 1 } }, 'turn', approval, null, A), null);
  assert.equal(signingTarget(row, { ...life, session: { ...life.session, status: 'accepted' } }, 'turn', approval, null, A), null);
  const withRefs = { ...life.draft, refs: { repliesTo: 1 } };
  assert.throws(() => signingTarget(row, { ...life, draft: withRefs }, 'turn', approval, null, A), /negotiation\.message_shape/);
  const counterAtZero = makeTurn(life.channelId, 2, seller, 'counter', { price: price('9') }, { repliesTo: 1 }).unsigned;
  assert.equal(signingTarget(row, { ...life, numberGiven: 2, draft: counterAtZero }, 'turn', { ...approval, sequence: 2, action: 'counter' }, null, A), null);
});

test('Opening review rejects malformed manual actions with rule_answer', async t => {
  for (const settings of [{ answerMode: 'ask', lowestPrice: '8.5' }, { answerMode: 'rules', lowestPrice: '8.5', aimPrice: '9' }]) {
    const sf = await sellerFirstWorld(t, settings);
    if (settings.answerMode === 'rules') {
      sf.state.settings = { answerMode: 'rules' };
      sf.talkStore.set({ ...sf.talkStore.get(), settings: structuredClone(sf.state.settings) });
    }
    const asked = await review(sf.host, jobId);
    assert.equal(asked.code, 'ask');
    for (const extra of [
      { answer: { action: 'offer' } },
      { answer: { action: 'accept' } },
      { answer: { action: 'counter', amount: '9' } },
      { answer: { action: 'offer', amount: '9', extra: 1 } },
      {},
    ]) {
      const current = sf.talkStore.get().reviewTarget;
      assert.deepEqual(await review(sf.host, jobId, { decisionId: current.decisionId, kind: 'answer', ...extra }),
        { ok: false, code: 'rule_answer' });
    }
    assert.deepEqual(sf.state.sent, []);
  }
});

test('Declining seller opening review sends abort/withdrawn once including after crash', async t => {
  const sf = await sellerFirstWorld(t, { answerMode: 'ask', lowestPrice: '8.5' });
  const asked = await review(sf.host, jobId);
  assert.equal(asked.code, 'ask');
  const origAbort = sf.host.lifecycle.sendAbort;
  sf.host.lifecycle.sendAbort = async () => { throw new Error('crash before abort'); };
  await review(sf.host, jobId, { decisionId: asked.decisionId, kind: 'decline' });
  assert.equal(sf.talkStore.get().terminalCause, 'stopped');
  assert.equal(sf.talkStore.get().stopped, true);
  sf.host.lifecycle.sendAbort = origAbort;
  await review(sf.host, jobId);
  assert.deepEqual(sf.state.aborts, ['withdrawn']);
  assert.equal(sf.state.sent.length, 0);
});

test('maySignAnswer and sendAnswer enforce sender, open state, empty transcript, zero sequence and cutoff F', async t => {
  const sf = await sellerFirstWorld(t, { answerMode: 'rules', lowestPrice: '8.5', aimPrice: '9' });
  const target = await review(sf.host, jobId);
  assert.equal(target.answer.action, 'offer');
  const F = sf.talkStore.get().B - T - 30_000;

  // sendAnswer refuses past F and with non-open session / non-empty transcript / non-zero sequence.
  sf.state.clock = F + 1;
  assert.deepEqual(await sendAnswer(sf.host, jobId, target.decisionId), { ok: false, code: 'missing' });
  sf.state.clock = A;
  const origLife = sf.lifeStore.get();
  for (const mutate of [
    l => { l.session.status = 'accepted'; },
    l => { l.transcript = [makeTurn(l.channelId, 1, seller, 'offer', { price: price('9') })]; },
    l => { l.session.lastSequence = 1; },
  ]) {
    const freshTarget = await review(sf.host, jobId);
    const bad = structuredClone(origLife);
    mutate(bad);
    sf.lifeStore.set(bad);
    assert.deepEqual(await sendAnswer(sf.host, jobId, freshTarget.decisionId), { ok: false, code: 'changed' });
    sf.lifeStore.set(origLife);
  }

  // maySignAnswer rejects mutated expectedSender, non-open status, non-empty transcript, non-zero lastSequence and past F.
  const okTarget = await review(sf.host, jobId);
  const offer = makeTurn(origLife.channelId, 1, seller, 'offer', { price: price('9') });
  const draftLife = sf.lifeStore.get();
  draftLife.revision += 1;
  draftLife.numberGiven = 1;
  draftLife.draft = offer.unsigned;
  sf.lifeStore.set(draftLife);
  assert.equal(await maySignAnswer(sf.host, jobId, okTarget.decisionId, offer.unsigned), true);
  sf.state.clock = F + 1;
  assert.equal(await maySignAnswer(sf.host, jobId, okTarget.decisionId, offer.unsigned), false);
  sf.state.clock = A;
  for (const mutate of [
    l => { l.session.expectedSender = buyer; },
    l => { l.session.status = 'accepted'; },
    l => { l.transcript = [offer]; },
    l => { l.session.lastSequence = 1; },
  ]) {
    const bad = structuredClone(draftLife);
    mutate(bad);
    sf.lifeStore.set(bad);
    assert.equal(await maySignAnswer(sf.host, jobId, okTarget.decisionId, offer.unsigned), false);
  }
});

test('Opening view question validates target input and acceptedOpening validates refs and expectedSender', async t => {
  const sf = await sellerFirstWorld(t, { answerMode: 'ask', lowestPrice: '8.5' });
  await review(sf.host, jobId);
  const row = sf.talkStore.get();
  const life = sf.lifeStore.get();
  assert.equal(talkView(row, life, null, sf.state.clock).state, 'review');
  const badRangeRow = structuredClone(row);
  badRangeRow.reviewTarget.input.range.lower = '8';
  assert.equal(talkView(badRangeRow, life, null, sf.state.clock).state, 'ready');
  const badSettingsRow = structuredClone(row);
  badSettingsRow.reviewTarget.input.settings.lowestPrice = '9';
  assert.equal(talkView(badSettingsRow, life, null, sf.state.clock).state, 'ready');

  const sf2 = await sellerFirstWorld(t, { answerMode: 'rules', lowestPrice: '8.5', aimPrice: '9' });
  const target = await review(sf2.host, jobId);
  const offer = makeTurn(sf2.lifeStore.get().channelId, 1, seller, 'offer', { price: price('9') });
  const accept = makeTurn(sf2.lifeStore.get().channelId, 2, buyer, 'accept', { acceptedSequence: 1 }, { repliesTo: 1 });
  const agreed = { ...price('9'), sequence: 2, messageHash: accept.messageHash };
  const acceptedLife = sf2.lifeStore.get();
  acceptedLife.transcript = [{ sequence: 1, messageHash: offer.messageHash, message: offer.message },
    { sequence: 2, messageHash: accept.messageHash, message: accept.message }];
  acceptedLife.session.turnCount = 1;
  acceptedLife.session.lastSequence = 2;
  acceptedLife.session.lastMessageHash = accept.messageHash;
  acceptedLife.session.expectedSender = buyer;
  acceptedLife.session.standingProposal = { rfqProposalVersion: '1', price: price('9'), sequence: 1, proposer: seller };
  acceptedLife.session.status = 'accepted';
  acceptedLife.session.agreed = agreed;
  assert.ok(acceptedOpening(acceptedLife, sf2.state.settings, agreed, sf2.talkStore.get().answerReview));
  const wrongExpected = structuredClone(acceptedLife);
  wrongExpected.session.expectedSender = seller;
  assert.equal(acceptedOpening(wrongExpected, sf2.state.settings, agreed, sf2.talkStore.get().answerReview), null);
  const rawAccept = {
    canonicalChannelMessageVersion: '1', channelId: acceptedLife.channelId, sequence: 2, sender: buyer, sentAt: A,
    type: 'accept', body: { rfqBodyVersion: '1', acceptedSequence: 1 },
  };
  const acceptNoRefHash = sha256Hex(canonicalize(rawAccept));
  const acceptNoRefMsg = Buffer.from(canonicalize({
    ...rawAccept, signature: { signatureVersion: '1', signer: buyer, algorithm: 'ed25519', value: 'A'.repeat(86) },
  })).toString('base64url');
  const badAcceptLife = structuredClone(acceptedLife);
  badAcceptLife.transcript[1] = { sequence: 2, messageHash: acceptNoRefHash, message: acceptNoRefMsg };
  badAcceptLife.session.lastMessageHash = acceptNoRefHash;
  badAcceptLife.session.agreed = { ...price('9'), sequence: 2, messageHash: acceptNoRefHash };
  assert.equal(acceptedOpening(badAcceptLife, sf2.state.settings, badAcceptLife.session.agreed, sf2.talkStore.get().answerReview), null);

  // agreement() directOpen rejects tampered saved.input.settings under same settingsRevision.
  const tamperedRow = sf2.talkStore.get();
  tamperedRow.answerReview.input.settings.aimPrice = '10';
  sf2.talkStore.set(tamperedRow);
  const plan = createFixedPriceAgreementSigningPlan(deriveRfqAgreement({ ...acceptedLife.authority, session: acceptedLife.session, generatedAt: A }));
  const packet = { packetVersion: '1', packetId: 'prop-tamper', jobId, channelId: acceptedLife.channelId,
    sender: buyer, recipient: seller, kind: 'agreement-proposal', plan,
    buyerContribution: { contributionVersion: '1', planHash: plan.planHash, role: 'buyer', party: buyer } };
  acceptedLife.agreementProposal = { packet, arrivedAt: A };
  sf2.lifeStore.set(acceptedLife);
  sf2.state.proposals.set('prop-tamper', Buffer.from(JSON.stringify(packet)));
  assert.equal(await mayCosign(sf2.host, jobId, agreed), false);
  assert.equal(target.answer.amount, '9');
});

test('Empty clocks and F end rule: F alone never ends seller accept wait and propose with generatedAt F is accepted at F + 1', async () => {
  const T60 = 60_000;
  const B = A + 120_000;
  const F = B - T60 - 30_000;
  const row = { ...initial(), B, closedAt: undefined, entry: { expiresAt: Math.min(A + T60, B) } };
  const record = {
    role: 'seller', jobId, session: { status: 'open', initiator: 'seller', timeoutMs: T60, startedAt: A, awaitingSince: A },
    outbox: [], transcript: [],
  };
  const view = { timeoutMs: T60, issuedAt: A, record, waiting: [], firstArrival: () => null, firstSubmitted: () => null,
    proofFor: () => null, firstRead: () => null, envelope: () => null, mayConfirmReply: () => false };
  const initialPlan = schedule(row, view, r => r.session.startedAt + r.session.timeoutMs);
  assert.equal(initialPlan.until, A + T60);
  assert.equal(initialPlan.cause, 'timeout');
  assert.equal(initialPlan.F, F);

  const acceptedPlan = schedule(row, { ...view, record: { ...record, session: { ...record.session, status: 'accepted', awaitingSince: F - 1000 } } },
    r => r.session.awaitingSince + r.session.timeoutMs);
  assert.equal(acceptedPlan.until, F - 1000 + T60);
  assert.equal(acceptedPlan.cause, 'timeout');
  assert.ok(acceptedPlan.until > F);
  assert.equal(withinWindow({ now: F + 1, until: acceptedPlan.until, F: acceptedPlan.F }, 'propose', F), true);
  assert.equal(withinWindow({ now: F + 1, until: acceptedPlan.until, F: acceptedPlan.F }, 'propose', F + 1), false);
  assert.equal(withinWindow({ now: F + 1, until: acceptedPlan.until, F: acceptedPlan.F }, 'accept', F + 1), false);

  const tiedPlan = schedule({ ...row, B: F - 1000 + T60 }, { ...view, record: { ...record, session: { ...record.session, status: 'accepted', awaitingSince: F - 1000 } } },
    r => r.session.awaitingSince + r.session.timeoutMs);
  assert.equal(tiedPlan.cause, 'timeout');
  const earlierBPlan = schedule({ ...row, B: F - 1000 + T60 - 1 }, { ...view, record: { ...record, session: { ...record.session, status: 'accepted', awaitingSince: F - 1000 } } },
    r => r.session.awaitingSince + r.session.timeoutMs);
  assert.equal(earlierBPlan.cause, 'late');
});

test('Strict end (seller three ends) and wallet limit stand-in (signWithinMs and session end)', () => {
  const generatedAt = A;
  const deadline = generatedAt + 7_200_000;
  const ends = value => ({ sessionEnd: value, delegationEnd: value, commandKeyEnd: value });
  assert.equal(rangeDeadline('seller', ends(deadline - 1), generatedAt, 7200), deadline);
  assert.equal(rangeDeadline('seller', ends(deadline), generatedAt, 7200), null);
  assert.equal(rangeDeadline('seller', ends(deadline + 1), generatedAt, 7200), null);
  assert.equal(rangeDeadline('seller', { sessionEnd: deadline - 1, delegationEnd: deadline - 1, commandKeyEnd: deadline }, generatedAt, 7200), null);

  // Stand-in for Node wallet signWithinMs bounded by sessionEnd.
  function walletGate({ issuedAt, signWithinMs, sessionEnd }) {
    const limit = Math.min(issuedAt + signWithinMs, sessionEnd);
    let signed = null;
    const events = [];
    return {
      events,
      sign: now => (now < limit ? (signed = { signedAt: now }, events.push('sign'), true) : (events.push('refuse-sign'), false)),
      confirm: now => (signed && now < limit ? (events.push('confirm'), true) : (events.push('refuse-confirm'), false)),
      broadcast: now => (signed && now < limit ? (events.push('broadcast'), true) : (events.push('reconcile'), false)),
    };
  }
  for (const [signWithinMs, sessionEnd] of [[30_000, A + 60_000], [60_000, A + 30_000]]) {
    const limit = A + Math.min(signWithinMs, sessionEnd - A);
    const before = walletGate({ issuedAt: A, signWithinMs, sessionEnd });
    assert.equal(before.sign(limit - 1), true);
    assert.equal(before.confirm(limit - 1), true);
    assert.equal(before.broadcast(limit - 1), true);
    const atLimit = walletGate({ issuedAt: A, signWithinMs, sessionEnd });
    assert.equal(atLimit.sign(limit), false);
    assert.equal(atLimit.sign(limit + 1), false);
    const signedBefore = walletGate({ issuedAt: A, signWithinMs, sessionEnd });
    assert.equal(signedBefore.sign(limit - 1), true);
    assert.equal(signedBefore.confirm(limit), false);
    assert.equal(signedBefore.broadcast(limit), false);
    assert.equal(signedBefore.broadcast(limit + 1), false);
    assert.deepEqual(signedBefore.events, ['sign', 'refuse-confirm', 'reconcile', 'reconcile']);
  }
  assert.equal(clockTime(1000, 900, 900, 50), 1000);
});

function useReservationClock(t) {
  t.mock.getter(performance, 'timeOrigin', () => A);
  t.mock.method(performance, 'now', () => 0);
}

async function memoryAuthorityWorld() {
  const hash = value => sha256Hex(canonicalize(value));
  const ok = value => ({ ok: true, value });
  const sig = Buffer.alloc(64, 3);
  const start = initial().lastClock;
  const account = addressForClaim(seller).slice(2);
  const pin = { base: DACS_STANDARD_PIN, revision: PHASE1_PROFILE_REVISION, modules: PHASE1_MODULE_VERSIONS };
  const versions = { ...pin, id: 'dacs-testnet-tp1', chainIdentity: hash('chain'), pinVersion: 'one' };
  const local = { profile: versions, policyDigest: hash('policy') };
  const saved = { bytes: Buffer.from('signed request'), hash: sha256Hex('signed request'), policyDigest: local.policyDigest };
  const sessionScope = { job: jobId, parties: { buyer, seller } };
  const makePass = (subject, evaluator, bundleHash) => {
    const requirement = hash('check');
    const record = { recordVersion: '1', jobId, evaluatedParty: subject, bundleHash, requirementHash: requirement,
      freshness: [], supplementary: [], dealSpecific: [], overallDecision: 'pass', generatedAt: start,
      signature: { algorithm: 'ed25519', signer: evaluator, value: sig.toString('base64url') } };
    const receipt = { anchor: { kind: 'storage-program', locator: compositeVerificationAddress(jobId, subject) },
      contentHash: contentHash(record), signer: evaluator };
    return { for: { session: sessionScope, subject, evaluator, requirement }, state: 'recorded', record, checked: 'nothing', receipt };
  };

  const life = structuredClone(await lifecycleRecord());
  const { authority } = life;
  const { listing, pin: listingPin } = authority.verifiedListing;
  listing.offering.deliverable = { kind: 'storage-program', accessModel: 'public' };
  listing.seller.publicEndpoint = 'https://shop.example';
  listing.acceptedRails = [DEM_RAIL];
  listing.pipeline.splice(1, 2, { kind: 'commit-payee-bound-agreement' },
    { kind: 'pay-dem', parameters: { rail: DEM_RAIL.railId } }, { kind: 'deliver-storage-program' });
  listingPin.contentHash = contentHash(listing);
  const buyerBundleHash = identityBundleHash(authority.buyer.identityBundle);
  const sellerBundleHash = identityBundleHash(authority.seller.identityBundle);
  const mutual = { sellerAboutBuyer: makePass(buyer, seller, buyerBundleHash), buyerAboutSeller: makePass(seller, buyer, sellerBundleHash) };
  const payee = addressForClaim(seller);
  authority.selectedRail = DEM_RAIL;
  authority.payoutBindings = [{ railId: DEM_RAIL.railId, phaseIndex: 2, payeeAddress: payee }];
  authority.buyer.vetRecordRef = mutual.sellerAboutBuyer.receipt;
  authority.seller.vetRecordRef = mutual.buyerAboutSeller.receipt;
  Object.assign(life.session, { listingPin, buyer: { primaryClaim: buyer, bundleHash: buyerBundleHash, vetRecordRef: authority.buyer.vetRecordRef },
    seller: { primaryClaim: seller, bundleHash: sellerBundleHash, vetRecordRef: authority.seller.vetRecordRef } });
  const binding = { jobId, role: 'seller', buyer, seller, account, operationId: 'local', item: listing.offering.title,
    buyerBundleHash, sellerBundleHash, listingPin, listingBytes: canonicalize(listing), contextScopeHash: hash('context'),
    wallet: addressForClaim(buyer), session: { id: 'both', expiresAt: start + 7_200_000 }, checkDeadline: start + 7_100_000,
    versions, policyDigest: local.policyDigest, requestHash: saved.hash, chain: versions.chainIdentity,
    rail: DEM_RAIL, payee, payFeeCeilingOs: '100' };
  const admission = { jobId, party: buyer, role: 'buyer', pin, admittedAt: start };
  const facts = { jobSaved: true, saved, admission, payment: { started: null, proof: null } };
  const participants = [{ role: 'seller', claim: seller, ...SELLER_PROFILE }, { role: 'buyer', claim: buyer, ...SELLER_PROFILE }];
  const live = { binding, facts, local, peer: { bytes: saved.bytes }, settled: true, authenticated: true,
    bundlesVerified: true, listingVerified: true, requestVerified: true,
    sessionAdmission: { jobId, buyer, buyerBundleHash, listingPin, disposition: 'admitted', participants },
    liveChain: binding.chain, decision: { job: 'goes-on', mutual, pair: mutual, refusal: null }, revoked: false,
    settingsRevision: 'one', settings: initial().settings, sellerListed: true, otherExecution: false, commitment: false,
    kill: false, shutdown: false, stop: false, purchaseStop: false };

  const records = new Map();
  const talk = {
    load: async (_role, id) => records.has(id) ? { status: 'ok', record: structuredClone(records.get(id)) } : { status: 'missing' },
    create: async next => {
      if (records.has(next.jobId)) return { status: 'conflict' };
      records.set(next.jobId, structuredClone(next));
      return { status: 'created', record: structuredClone(next) };
    },
    compareAndSwap: async (_role, id, expected, next) => {
      const cur = records.get(id);
      if (!cur || cur.revision !== expected) return { status: 'conflict' };
      records.set(id, structuredClone(next));
      w.row = structuredClone(next);
      return { status: 'written', record: structuredClone(next) };
    },
    withJob: async (_id, fn) => fn(),
    withCapacity: async fn => fn(),
    inventory: async () => ok([...records.values()].map(r => structuredClone(r))),
  };
  const used = new WeakSet();
  const profileGate = {
    verify: ({ jobId: id, role, peer, admission: adm }) => !peer || adm?.party !== buyer
      ? { ok: false, error: { code: 'denied' } } : ok({ scope: 'admit', jobId: id, role, profile: versions }),
    enable: value => { assert.equal(used.has(value), false); used.add(value); return ok(value); },
  };
  const w = { live, life, at: start, active: null, row: null, approved: undefined, talk };
  w.revision = () => ({ talk: w.row.revision, lifecycle: w.active?.revision ?? null });
  w.save = async patch => {
    const next = { ...w.row, ...patch, revision: w.row.revision + 1 };
    assert.equal((await talk.compareAndSwap('seller', jobId, w.row.revision, next)).status, 'written');
  };
  const now = () => w.at;
  const places = createTalkReservations(() => null, { now, talk, settings: live.settings, settingsRevision: 'one',
    maxOpenTalks: 2, maxOpenPerBuyer: 1, readBinding: () => ok(live.binding), inspect: () => null, cleanup() {} });
  assert.equal(await places.reserveTalk({ buyer, seller, jobId, listingPin, contextScopeHash: binding.contextScopeHash, continuation: false }), true);
  w.row = structuredClone(records.get(jobId));
  w.gate = createSellerAuthority({
    account, talk, now, pinVersion: versions.pinVersion, profileGate, read: () => w.row,
    lifecycle: { load: async () => w.active ? { status: 'ok', record: structuredClone(w.active) } : { status: 'missing' } },
    readPayment: () => live.facts.payment, readSavedRequest: () => live.facts,
    ownList: { read: () => [{ party: buyer, pin, addedAt: start }] },
    current: () => ok({ ...live, revision: w.revision() }),
    authorize: () => ok({ through: w.row.B, approval: w.approved }),
    effectBoundary: { async signPass(_op, inner) { w.onSignPass?.(); return { bytes: inner() }; } },
    effectSigner: { sign: () => sig },
  });
  assert.deepEqual(await w.gate.admit(jobId), ok(true));
  return w;
}

test('Opening decline uses real createSellerAuthority and validateSavedPair across save and signature crashes', async t => {
  useReservationClock(t);
  const w = await memoryAuthorityWorld();
  const life = structuredClone(w.life);
  life.session.initiator = 'seller';
  life.session.expectedSender = seller;
  life.session.turnCount = 0;
  life.session.lastSequence = 0;
  delete life.session.lastMessageHash;
  delete life.session.standingProposal;
  life.session.status = 'open';
  life.session.startedAt = w.at;
  life.session.awaitingSince = w.at;
  life.transcript = [];
  life.numberGiven = 0;
  life.outbox = [];
  life.revision = 1;
  delete life.draft;
  delete life.agreement;
  delete life.agreementProposal;
  life.bindingHash = durableRfqLifecycleBindingHash('seller', life.session, life.authority);
  w.active = life;
  const settings = { answerMode: 'ask', lowestPrice: '8.5' };
  await w.save({ settings });
  w.live.settings = structuredClone(settings);

  const aborts = [];
  const abortCalls = [];
  const draftSaves = [];
  let crashMode = 'after-save';
  let liveOverride;
  let terminalOverride;
  const makeHost = () => ({
    store: {
      talk: w.talk,
      lifecycle: { load: async () => ({ status: 'ok', record: structuredClone(w.active) }) },
    },
    rules,
    readSettings: async () => structuredClone(w.live.settings),
    live: async (id, talk, rec) => {
      if (liveOverride) return liveOverride(id, talk, rec);
      return id === jobId && talk.revision === w.row.revision && rec.revision === w.active.revision &&
        w.live.kill === false && w.live.shutdown === false &&
        w.live.binding?.versions?.pinVersion === talk.binding?.versions?.pinVersion &&
        talk.paused === false && w.at <= talk.B && w.at >= talk.lastClock;
    },
    talkAllowed: id => w.gate.talkAllowed(id),
    terminalAllowed: (id, kind) => terminalOverride ? terminalOverride(id, kind) : w.gate.terminalAllowed(id, kind),
    nowMs: () => w.at,
    deadlineOf: rec => rec.session.awaitingSince + rec.session.timeoutMs,
    proposalBytes: async () => null,
    directAgreement: async () => null,
    reserveAgreement: async () => false,
    lifecycle: {
      sendOffer: async () => { throw new Error('unexpected offer'); },
      sendCounter: async () => { throw new Error('unexpected counter'); },
      sendAccept: async () => { throw new Error('unexpected accept'); },
      sendReject: async () => { throw new Error('unexpected reject'); },
      receive: async () => ({ status: 'ready' }),
      sendAbort: async (_id, reason) => {
        abortCalls.push(reason);
        if (crashMode === 'after-save') throw new Error('crash after save');
        let draft = w.active.draft;
        const proposed = {
          canonicalChannelMessageVersion: '1', sender: seller, type: 'abort', sentAt: w.at,
          sequence: Math.max(w.active.session.lastSequence, w.active.numberGiven) + 100,
          channelId: w.active.channelId, body: { rfqBodyVersion: '1', reason },
        };
        const matchesSaved = draft && canonicalize({
          ...proposed, sequence: draft.sequence, sentAt: draft.sentAt,
        }) === canonicalize(draft);
        if (!matchesSaved) {
          draft = proposed;
          w.active.numberGiven = draft.sequence;
          w.active.draft = draft;
          w.active.revision += 1;
          draftSaves.push(draft.sequence);
        }
        if (crashMode === 'after-draft') throw new Error('crash after draft');
        const approval = { action: 'abort', sequence: draft.sequence, reason };
        w.approved = approval;
        w.onSignPass = crashMode === 'after-unsigned-slot'
          ? () => { throw new Error('crash after unsigned slot'); }
          : undefined;
        const bytes = Buffer.from('dacs-canonical-channel-message:v1:' + sha256Hex(canonicalize(draft)));
        const signed = await w.gate.maySellerSign(jobId, w.revision(), 'turn', bytes, approval);
        w.onSignPass = undefined;
        assert.equal(signed.ok, true);
        if (crashMode === 'after-sign') throw new Error('crash after sign');
        const signature = { signatureVersion: '1', signer: seller, algorithm: 'ed25519', value: Buffer.from(signed.value).toString('base64url') };
        const message = Buffer.from(canonicalize({ ...draft, signature })).toString('base64url');
        aborts.push({ reason, sequence: draft.sequence });
        delete w.active.draft;
        w.active.outbox.push({ state: 'acknowledged', packet: { kind: 'turn', message } });
        w.active.revision += 1;
        return { status: 'ready' };
      },
    },
  });

  const asked = await review(makeHost(), jobId);
  assert.equal(asked.code, 'ask');
  assert.equal(w.gate.talkAllowed(jobId), true);
  assert.equal(w.gate.terminalAllowed(jobId, 'turn'), false);

  // Crash after saving terminalCause: 'stopped', stopped: true (before draft).
  await review(makeHost(), jobId, { decisionId: asked.decisionId, kind: 'decline' });
  assert.equal(w.row.terminalCause, 'stopped');
  assert.equal(w.row.stopped, true);
  assert.deepEqual(validateSavedPair(w.row, w.active), { ok: true, value: true });
  assert.equal(w.gate.talkAllowed(jobId), false);
  assert.equal(w.gate.terminalAllowed(jobId, 'turn'), false);
  assert.equal(abortCalls.length, 1);
  assert.deepEqual(aborts, []);

  // Live kill/shutdown/clock/unreadable live state block sendAbort after save (before draft).
  const checkLiveGates = async (label, expectedCalls) => {
    const savedAt = w.at;
    const savedB = w.row.B;
    const savedLast = w.row.lastClock;
    w.live.kill = true;
    await review(makeHost(), jobId);
    w.live.kill = false;
    w.live.shutdown = true;
    await review(makeHost(), jobId);
    w.live.shutdown = false;
    w.at = w.row.B + 1;
    await review(makeHost(), jobId);
    w.at = savedAt;
    await w.save({ B: undefined });
    await review(makeHost(), jobId);
    await w.save({ B: savedB, lastClock: undefined });
    await review(makeHost(), jobId);
    await w.save({ lastClock: savedLast });
    liveOverride = () => { throw new Error('live unreadable'); };
    await review(makeHost(), jobId);
    liveOverride = () => 'yes';
    await review(makeHost(), jobId);
    liveOverride = undefined;
    assert.equal(abortCalls.length, expectedCalls, label);
    assert.deepEqual(aborts, [], label);
  };
  await checkLiveGates('after-save', 1);

  // Retry after save crash: persists abort/withdrawn draft (seq 100), then crashes before slot.
  crashMode = 'after-draft';
  await review(makeHost(), jobId);
  assert.equal(w.active.draft?.type, 'abort');
  assert.equal(w.active.draft?.body?.reason, 'withdrawn');
  assert.equal(w.active.numberGiven, 100);
  assert.deepEqual(draftSaves, [100]);
  assert.equal(Object.keys(w.row.signatureSlots).some(k => k.startsWith('turn:')), false);
  assert.equal(w.gate.terminalAllowed(jobId, 'turn'), false);
  assert.equal(abortCalls.length, 2);
  await checkLiveGates('after-draft', 2);

  // Non-withdrawn abort drafts and malformed withdrawn drafts are never resumed.
  const savedDraft = structuredClone(w.active.draft);
  for (const badDraft of [
    { ...savedDraft, body: { rfqBodyVersion: '1', reason: 'channel-failure' } },
    { ...savedDraft, body: { rfqBodyVersion: '1', reason: 'invalid-message' } },
    { ...savedDraft, refs: { repliesTo: 1 } },
    { ...savedDraft, sender: buyer },
  ]) {
    w.active.draft = badDraft;
    await review(makeHost(), jobId);
  }
  w.active.draft = savedDraft;
  assert.equal(abortCalls.length, 2);

  // Retry after draft crash: resumes same draft/seq 100, saves unsigned slot, crashes before signature.
  crashMode = 'after-unsigned-slot';
  await review(makeHost(), jobId);
  assert.equal(abortCalls.length, 3);
  assert.deepEqual(draftSaves, [100]);
  assert.equal(w.active.numberGiven, 100);
  assert.equal(w.row.signatureSlots['turn:100']?.signature, undefined);
  assert.equal(w.gate.terminalAllowed(jobId, 'turn'), false);
  await checkLiveGates('after-unsigned-slot', 3);

  // Mismatched unsigned slot is never resumed; missing draft with unsigned slot is never resumed.
  const unsignedSlots = structuredClone(w.row.signatureSlots);
  const mismatchedSlots = structuredClone(unsignedSlots);
  mismatchedSlots['turn:100'].target = { ...mismatchedSlots['turn:100'].target, sentAt: w.at + 1 };
  await w.save({ signatureSlots: mismatchedSlots });
  await review(makeHost(), jobId);
  await w.save({ signatureSlots: unsignedSlots });
  w.active.draft = undefined;
  await review(makeHost(), jobId);
  w.active.draft = savedDraft;
  assert.equal(abortCalls.length, 3);

  // Retry after unsigned-slot crash: resumes same draft/seq/slot, signs, crashes before send.
  crashMode = 'after-sign';
  await review(makeHost(), jobId);
  assert.equal(abortCalls.length, 4);
  assert.deepEqual(draftSaves, [100]);
  assert.equal(w.active.numberGiven, 100);
  assert.equal(w.gate.talkAllowed(jobId), false);
  assert.equal(w.gate.terminalAllowed(jobId, 'turn'), true);
  assert.deepEqual(aborts, []);

  // Retry after signature crash: requires live kill/shutdown/B and terminalAllowed(jobId, 'turn') === true.
  crashMode = 'ok';
  await checkLiveGates('after-sign', 4);
  terminalOverride = () => { throw new Error('terminal unreadable'); };
  await review(makeHost(), jobId);
  terminalOverride = () => 'yes';
  await review(makeHost(), jobId);
  terminalOverride = undefined;
  assert.equal(abortCalls.length, 4);
  assert.deepEqual(aborts, []);

  const savedSlots = structuredClone(w.row.signatureSlots);
  const badSlots = structuredClone(savedSlots);
  badSlots['turn:100'].signature = 'B'.repeat(86);
  await w.save({ signatureSlots: badSlots });
  await review(makeHost(), jobId);
  assert.equal(abortCalls.length, 4);
  assert.deepEqual(aborts, []);
  await w.save({ signatureSlots: savedSlots });

  // A rejected abort in outbox is never retried with a second number.
  const rejectedAbort = Buffer.from(JSON.stringify({
    ...savedDraft, signature: { signer: seller, value: 'sample' },
  })).toString('base64url');
  w.active.outbox = [{ state: 'rejected', packet: { kind: 'turn', message: rejectedAbort } }];
  await review(makeHost(), jobId);
  assert.equal(abortCalls.length, 4);
  assert.deepEqual(aborts, []);
  w.active.outbox = [];

  await review(makeHost(), jobId);
  assert.equal(abortCalls.length, 5);
  assert.deepEqual(draftSaves, [100]);
  assert.deepEqual(aborts, [{ reason: 'withdrawn', sequence: 100 }]);
  assert.deepEqual(validateSavedPair(w.row, w.active), { ok: true, value: true });

  // Exact same decline replays its saved result without sending again.
  assert.deepEqual(await review(makeHost(), jobId, { decisionId: asked.decisionId, kind: 'decline' }), { ok: true });
  assert.equal(abortCalls.length, 5);
  assert.deepEqual(aborts, [{ reason: 'withdrawn', sequence: 100 }]);

  // Once closedAt is set, terminalAllowed(jobId, 'turn') refuses.
  const closedLife = structuredClone(w.active);
  closedLife.agreement = { finalized: {} };
  await w.save({ closedAt: w.at });
  assert.equal(w.gate.terminalAllowed(jobId, 'turn'), false);
  assert.deepEqual(validateSavedPair(w.row, closedLife), { ok: true, value: true });
  await review(makeHost(), jobId);
  assert.deepEqual(aborts, [{ reason: 'withdrawn', sequence: 100 }]);
});

test('An existing turn abort slot blocks live checks and mayCosign even without terminalCause', async t => {
  const sf = await sellerFirstWorld(t, { answerMode: 'ask', lowestPrice: '8.5' });
  const row = sf.talkStore.get();
  sf.talkStore.set({
    ...row,
    signatureSlots: { 'turn:101': { target: { type: 'abort', sequence: 101, body: { reason: 'withdrawn' } } } },
  });
  assert.deepEqual(await review(sf.host, jobId), { ok: false, code: 'missing' });
  assert.equal(await mayCosign(sf.host, jobId, {}), false);
  assert.deepEqual(sf.state.aborts, []);
});

test('Real createSellerAuthority enforces turnFor rules for offer, counter, accept, reject, abort and cutoff F', async t => {
  useReservationClock(t);
  const mkDraft = (channelId, sequence, type, body, sentAt, refs) => ({
    canonicalChannelMessageVersion: '1', sender: seller, type, sentAt,
    sequence, channelId, body: { rfqBodyVersion: '1', ...body }, ...(refs ? { refs } : {}),
  });
  const signTurn = async (w, draft, approval, at = w.at) => {
    w.at = at;
    w.active.numberGiven = draft.sequence;
    w.active.draft = draft;
    const bytes = Buffer.from('dacs-canonical-channel-message:v1:' + sha256Hex(canonicalize(draft)));
    return w.gate.maySellerSign(jobId, w.revision(), 'turn', bytes, approval);
  };
  const baseWorld = async (init = 'seller', turnCount = 0) => {
    const w = await memoryAuthorityWorld();
    const life = structuredClone(w.life);
    Object.assign(life.session, {
      initiator: init, turnCount, status: 'open', expectedSender: seller,
      startedAt: w.at, awaitingSince: w.at, lastSequence: turnCount,
    });
    delete life.draft;
    delete life.agreement;
    life.transcript = [];
    life.outbox = [];
    w.active = life;
    w.approved = undefined;
    return w;
  };

  // Offer allowed only as seller opening at turn 0, open, seller's turn, no refs, and at or before F.
  const offerApproval = { action: 'offer', sequence: 1, price: price('10') };
  for (const [sentOff, nowOff, expected] of [[0, 0, true], [1, 1, false], [0, 1, false], [0, -1, false]]) {
    const wOffer = await baseWorld('seller', 0);
    const F = wOffer.row.B - wOffer.active.session.timeoutMs - 30_000;
    wOffer.approved = offerApproval;
    assert.equal((await signTurn(wOffer, mkDraft(wOffer.active.channelId, 1, 'offer', { price: price('10') }, F + sentOff), offerApproval, F + nowOff)).ok, expected);
  }

  const badOffers = [
    l => { l.session.initiator = 'buyer'; },
    l => { l.session.turnCount = 1; },
    l => { l.session.status = 'accepted'; },
    l => { l.session.expectedSender = buyer; },
  ];
  for (const mutate of badOffers) {
    const wb = await baseWorld('seller', 0);
    mutate(wb.active);
    wb.approved = offerApproval;
    assert.equal((await signTurn(wb, mkDraft(wb.active.channelId, 1, 'offer', { price: price('10') }, wb.at), offerApproval)).ok, false);
  }
  const wRef = await baseWorld('seller', 0);
  wRef.approved = offerApproval;
  const withRefs = mkDraft(wRef.active.channelId, 1, 'offer', { price: price('10') }, wRef.at, { repliesTo: 1 });
  wRef.active.numberGiven = 1;
  wRef.active.draft = withRefs;
  assert.equal((await wRef.gate.maySellerSign(jobId, wRef.revision(), 'turn',
    Buffer.from('dacs-canonical-channel-message:v1:' + sha256Hex(canonicalize(withRefs))), offerApproval)).ok, false);

  // Counter refused at turn 0, allowed at turn 1 through F, refused at F + 1 or sentAt > now.
  const wCounter0 = await baseWorld('seller', 0);
  const counterApproval = { action: 'counter', sequence: 2, price: price('10') };
  wCounter0.approved = counterApproval;
  assert.equal((await signTurn(wCounter0, mkDraft(wCounter0.active.channelId, 2, 'counter', { price: price('10') }, wCounter0.at, { repliesTo: 1 }), counterApproval)).ok, false);
  for (const [sentOff, nowOff, expected] of [[0, 0, true], [1, 1, false], [0, 1, false], [0, -1, false]]) {
    const wCounter1 = await baseWorld('buyer', 1);
    const Fc = wCounter1.row.B - wCounter1.active.session.timeoutMs - 30_000;
    wCounter1.approved = counterApproval;
    assert.equal((await signTurn(wCounter1, mkDraft(wCounter1.active.channelId, 2, 'counter', { price: price('10') }, Fc + sentOff, { repliesTo: 1 }), counterApproval, Fc + nowOff)).ok, expected);
  }

  // Accept enforces F; reject and abort remain allowed after F up to B.
  let acceptedPrice;
  for (const [sentOff, nowOff, expected] of [[0, 0, true], [1, 1, false], [0, 1, false], [0, -1, false]]) {
    const wAccept = await baseWorld('buyer', 1);
    const Fa = wAccept.row.B - wAccept.active.session.timeoutMs - 30_000;
    acceptedPrice = price(wAccept.active.session.pricing.bandCenter.amount);
    wAccept.active.session.standingProposal = { sequence: 1, proposer: buyer, price: acceptedPrice };
    const acceptApproval = { action: 'accept', sequence: 2, price: acceptedPrice };
    wAccept.approved = acceptApproval;
    assert.equal((await signTurn(wAccept, mkDraft(wAccept.active.channelId, 2, 'accept', { acceptedSequence: 1 }, Fa + sentOff, { repliesTo: 1 }), acceptApproval, Fa + nowOff)).ok, expected);
  }

  const wReject = await baseWorld('buyer', 1);
  const Fl = wReject.row.B - wReject.active.session.timeoutMs - 30_000;
  const rejectApproval = { action: 'reject', sequence: 2, reason: 'price' };
  wReject.approved = rejectApproval;
  assert.equal((await signTurn(wReject, mkDraft(wReject.active.channelId, 2, 'reject', { reason: 'price' }, Fl + 1, { repliesTo: 1 }), rejectApproval, Fl + 1)).ok, true);
  const wAbortB = await baseWorld('buyer', 1);
  const abortApproval = { action: 'abort', sequence: 102, reason: 'withdrawn' };
  wAbortB.approved = abortApproval;
  assert.equal((await signTurn(wAbortB, mkDraft(wAbortB.active.channelId, 102, 'abort', { reason: 'withdrawn' }, wAbortB.row.B), abortApproval, wAbortB.row.B)).ok, true);
  const wAbortLate = await baseWorld('buyer', 1);
  wAbortLate.approved = abortApproval;
  assert.equal((await signTurn(wAbortLate, mkDraft(wAbortLate.active.channelId, 102, 'abort', { reason: 'withdrawn' }, wAbortLate.row.B + 1), abortApproval, wAbortLate.row.B + 1)).ok, false);

  // Every type refuses once an Agreement signature is reserved.
  for (const [type, seq, body, approval, refs, init, tc] of [
    ['offer', 1, { price: price('10') }, { action: 'offer', sequence: 1, price: price('10') }, undefined, 'seller', 0],
    ['counter', 2, { price: price('10') }, { action: 'counter', sequence: 2, price: price('10') }, { repliesTo: 1 }, 'buyer', 1],
    ['accept', 2, { acceptedSequence: 1 }, { action: 'accept', sequence: 2, price: acceptedPrice }, { repliesTo: 1 }, 'buyer', 1],
    ['reject', 2, { reason: 'price' }, { action: 'reject', sequence: 2, reason: 'price' }, { repliesTo: 1 }, 'buyer', 1],
    ['abort', 102, { reason: 'withdrawn' }, { action: 'abort', sequence: 102, reason: 'withdrawn' }, undefined, 'buyer', 1],
  ]) {
    const wr = await baseWorld(init, tc);
    if (type === 'accept') wr.active.session.standingProposal = { sequence: 1, proposer: buyer, price: acceptedPrice };
    await wr.save({ signatureSlots: { agreement: { target: { generatedAt: wr.at, agreementHash: sha256Hex('ag') } } } });
    wr.approved = approval;
    assert.equal((await signTurn(wr, mkDraft(wr.active.channelId, seq, type, body, wr.at, refs), approval)).ok, false, type);
  }
});

test('the worker reads the approved seller opening unchanged until its settings or range change', async t => {
  for (const change of ['settings', 'range']) {
    const sf = await sellerFirstWorld(t, { answerMode: 'ask' });
    const ask = await review(sf.host, jobId);
    const action = { decisionId: ask.decisionId, kind: 'answer', answer: { action: 'offer', amount: '9' } };
    assert.deepEqual(await review(sf.host, jobId, action), { ok: true });
    const saved = sf.talkStore.get().reviewTarget;
    assert.deepEqual(await review(sf.host, jobId), saved);
    assert.deepEqual(sf.talkStore.get().reviewTarget, saved);
    if (change === 'settings') sf.state.settings.lowestPrice = '8';
    else {
      const life = sf.lifeStore.get();
      life.session.pricing.minPct = 1;
      sf.lifeStore.set(life);
    }
    const next = await review(sf.host, jobId);
    assert.equal(next.code, 'ask');
    assert.equal(next.answer, null);
    assert.notEqual(next.decisionId, saved.decisionId);
    assert.deepEqual(sf.state.sent, []);
  }
});

test('a change to the price range between question and offer requires a new question', async t => {
  const sf = await sellerFirstWorld(t, { answerMode: 'ask' });
  const ask = await review(sf.host, jobId);
  const life = sf.lifeStore.get();
  life.session.pricing.minPct = 1;
  sf.lifeStore.set(life);
  const action = { decisionId: ask.decisionId, kind: 'answer', answer: { action: 'offer', amount: '9' } };
  assert.deepEqual(await review(sf.host, jobId, action), { ok: false, code: 'changed' });
  const next = await review(sf.host, jobId);
  assert.equal(next.code, 'ask');
  assert.notEqual(next.decisionId, ask.decisionId);
  assert.notDeepEqual(next.input.range, ask.input.range);
  assert.deepEqual(sf.state.sent, []);
});
