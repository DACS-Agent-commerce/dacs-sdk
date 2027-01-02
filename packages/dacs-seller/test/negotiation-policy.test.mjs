import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs/canonical';
import { buildNegotiationMessage } from '@kynesyslabs/dacs/negotiate';
import * as rules from '../src/dacs/negotiation-rules.mjs';
import { mayCosign, maySignAnswer, review, sendAnswer } from '../src/dacs/negotiation/decisions.mjs';
import { acceptedOffer, checkTurn, offerReview, sentence } from '../src/dacs/negotiation/policy.mjs';

const { rules: example } = JSON.parse(readFileSync(new URL('./fixtures/negotiation/examples.json', import.meta.url)));
const { settings, offer, counter, pricing, range } = example;
const jobId = 'job';
const buyer = { primaryClaim: 'did:demos:agent:' + 'b'.repeat(64) };
const seller = { primaryClaim: 'did:demos:agent:' + 'c'.repeat(64) };
const channelId = 'd'.repeat(64);
const price = amount => ({ amount, currency: 'DEM' });
const accept = { action: 'accept' };
const bid = amount => ({ action: 'counter', amount });
const decline = reason => ({ action: 'decline', reason });
const manual = { ...settings, answerMode: 'ask' };

function append(record, type, amount, acceptedSequence = record.session.lastSequence, sentAt, repliesTo = acceptedSequence) {
  const { session, transcript } = record;
  const sequence = session.lastSequence + 1;
  const sender = session.expectedSender;
  const body = type === 'accept' ? { acceptedSequence } : { price: price(amount) };
  const fields = {
    canonicalChannelMessageVersion: '1', channelId, sequence, sender, sentAt: sentAt ?? sequence, type,
    body: { rfqBodyVersion: '1', ...body },
    ...(type !== 'offer' && repliesTo !== null ? { refs: { repliesTo } } : {}),
  };
  const messageHash = sender === seller.primaryClaim ? buildNegotiationMessage(fields).messageHash : sha256Hex(canonicalize(fields));
  const bytes = Buffer.from(JSON.stringify({ ...fields, signature: { signer: sender, value: 'sample' } }));
  transcript.push({ sequence, messageHash, message: bytes.toString('base64url') });
  record.revision += 1;
  Object.assign(session, { lastSequence: sequence, lastMessageHash: messageHash });
  if (type === 'accept') {
    session.status = 'accepted';
    session.agreed = { ...session.standingProposal.price, sequence, messageHash };
  } else {
    session.standingProposal = { rfqProposalVersion: '1', price: price(amount), sequence, proposer: sender };
    session.expectedSender = sender === buyer.primaryClaim ? seller.primaryClaim : buyer.primaryClaim;
    session.turnCount += 1;
  }
}

function open(amount = offer, left = 1) {
  const record = {
    revision: 1, jobId, channelId, role: 'seller', transcript: [], outbox: [],
    session: {
      jobId, channelId, status: 'open', buyer, seller, pricing, expectedSender: buyer.primaryClaim,
      maxTurns: left === 0 ? 3 : left + 1, turnCount: 0, lastSequence: 0, timeoutMs: 60000,
    },
  };
  if (left === 0) {
    append(record, 'offer', '7');
    append(record, 'counter', counter);
  }
  append(record, left ? 'offer' : 'counter', amount);
  return record;
}

test('Floor uses the latest buyer amount and asks for missing settings even at the upper limit', () => {
  const first = offerReview(rules, open(), settings);
  assert.deepEqual(first.input.range, range);
  assert.deepEqual(first.answer, bid(counter));
  assert.deepEqual(offerReview(rules, open(offer, 0), settings).answer, decline('price'));
  assert.deepEqual(offerReview(rules, open('8.5', 0), settings).answer, accept);
  assert.deepEqual(offerReview(rules, open('9'), settings).answer, accept);
  for (const [policy, code] of [
    [manual, 'ask_mode'], [{ answerMode: 'rules', aimPrice: counter }, 'ask_no_lowest'],
    [{ answerMode: 'rules', lowestPrice: '8.5' }, 'ask_setting_missing'],
    [{ ...settings, lowestPrice: 'bad' }, 'ask_settings_wrong'],
    [{ ...settings, aimPrice: '8' }, 'ask_settings_wrong'], [{ ...settings, aimPrice: '12' }, 'ask_settings_wrong'],
    [{ ...settings, aimPrice: '9.0' }, 'ask_settings_wrong'],
  ]) {
    const review = offerReview(rules, open('11'), policy, accept);
    assert.equal(review.code, code);
    assert.equal(review.answer, undefined);
  }
  const otherTurn = open();
  otherTurn.session.expectedSender = buyer.primaryClaim;
  const stale = open();
  stale.session.standingProposal.sequence += 1;
  const changed = open();
  changed.transcript[0].messageHash = 'different';
  for (const bad of [open('12'), otherTurn, stale, changed]) {
    assert.equal(offerReview({ answerOffer: assert.fail }, bad, settings).code, 'ask_input');
  }
});

test('Last answer gives both rule calls one acceptance chance beyond the displayed count', () => {
  for (const left of [1, 0]) {
    const record = open('8.5', left);
    const calls = [];
    const spy = {
      answerOffer(input) { calls.push(['offer', input.turnsLeft]); return rules.answerOffer(input); },
      checkAnswer(input) { calls.push(['check', input.turnsLeft]); return rules.checkAnswer(input); },
    };
    const saved = offerReview(spy, record, manual);
    assert.equal(saved.turnsLeft, left);
    const result = checkTurn(spy, record, manual, { ...saved, source: 'person', answer: bid('10') });
    assert.deepEqual(result, left ? { ok: true } : { ok: false, code: 'rule_last_turn' });
    assert.deepEqual(calls, [['offer', left + 1], ['offer', left + 1], ['check', left + 1]]);
    assert.equal(checkTurn(spy, record, manual, { ...saved, source: 'person', answer: accept }).ok, true);
  }
});

test('Answers render the local sentences with escaped substitutions and retain rules on refusal', () => {
  const shown = new Set();
  function show(review, code) {
    const result = sentence(rules, review, 'Box\n\x1b[9]\u009b', code);
    const name = code ?? review.code ?? review.answer.action;
    shown.add(name);
    assert.equal(result, rules.SELLER_SENTENCES[name]
      .replace('[8]', review.input?.offer.amount).replace('[9]', review.answer?.amount ?? review.input?.offer.amount)
      .replace('[item]', 'Box\\n\\u001b[9]\\u009b'));
  }
  const record = open();
  const refused = offerReview(rules, record, settings, bid(offer));
  assert.equal(refused.suggestionRefused, 'rule_below_lowest');
  assert.equal(refused.source, 'rules');
  assert.deepEqual(refused.answer, bid(counter));
  show(refused);
  show(offerReview(rules, open('11'), settings));
  show(offerReview(rules, open(offer, 0), settings));
  show(offerReview(rules, open('12'), settings));
  show(refused, 'changed');
  assert.equal(sentence(rules, { code: 'ask_input' }, 'A\u202eB\u2069'),
    rules.SELLER_SENTENCES.ask_input.replace('[item]', 'A\\u202eB\\u2069'));
  for (const policy of [manual, { answerMode: 'rules' }, { answerMode: 'rules', lowestPrice: '7' },
    { ...settings, aimPrice: 'bad' }]) show(offerReview(rules, record, policy));
  for (const [amount, left, policy, answer, code] of [
    ['9', 1, manual, bid('9'), 'rule_not_above_offer'],
    ['9', 0, manual, bid('12'), 'rule_last_turn'],
    ['9', 0, manual, bid('9.0'), 'rule_answer'],
    ['9', 1, manual, bid('6'), 'rule_outside_range'],
    [offer, 1, manual, accept, 'rule_below_lowest'],
    [offer, 1, { ...manual, lowestPrice: 'bad' }, accept, 'rule_no_lowest'],
    ['9', 1, manual, decline('other'), 'rule_answer'],
  ]) {
    const current = open(amount, left);
    const review = offerReview(rules, current, policy);
    assert.deepEqual(checkTurn(rules, current, policy, { ...review, answer, source: 'person' }), { ok: false, code });
    show(review, code);
  }
  assert.deepEqual([...shown].sort(), Object.keys(rules.SELLER_SENTENCES).sort());
});

test('An accepted counter uses its original offer and the exact standing number and amount', () => {
  const record = open();
  const saved = offerReview(rules, record, settings, bid('10'));
  assert.equal(saved.source, 'suggestion');
  append(record, 'counter', '10');
  assert.throws(() => acceptedOffer(rules, record, undefined, saved));
  const other = structuredClone(record);
  append(other, 'accept', undefined, 1);
  assert.equal(acceptedOffer(rules, other, other.session.agreed, saved), null);
  for (const reply of [null, 1]) {
    const different = structuredClone(record);
    append(different, 'accept', undefined, 2, undefined, reply);
    assert.equal(acceptedOffer(rules, different, different.session.agreed, saved), null);
  }
  append(record, 'accept');
  const { agreed } = record.session;
  assert.deepEqual(acceptedOffer(rules, record, agreed, saved).offer, price('10'));
  assert.equal(acceptedOffer(rules, record, agreed, { ...saved, hash: 'changed' }), null);
  assert.equal(acceptedOffer(rules, record, agreed, offerReview(rules, open(), settings)), null);
});

// A new host sees only the two saved records. The injected lifecycle owns its drafts.
const clone = structuredClone;
function fixture(policy = settings, amount = '9', left = 1) {
  return {
    settings: clone(policy), now: 100, allowed: true, effects: [], checks: [], writes: 0,
    talk: { jobId, role: 'seller', revision: 1, settings: clone(policy), settingsRevision: 'initial',
      B: 100000, lastClock: 1, signatureSlots: {}, stopped: false, paused: false, closedAt: null },
    lifecycle: open(amount, left),
  };
}

function restart(state) {
  const effects = state.effects;
  function storage(name) {
    return {
      load(role, id) {
        assert.deepEqual([role, id], ['seller', jobId]);
        return { status: 'ok', record: clone(state[name]) };
      },
      compareAndSwap(role, id, revision, next) {
        assert.deepEqual([role, id, next.revision], ['seller', jobId, revision + 1]);
        if (state[name].revision !== revision) return { status: 'stale' };
        state.writes += 1;
        if (state.cut === 'before' + state.writes) throw new Error('Storage interrupted');
        state[name] = JSON.parse(canonicalize(next));
        effects.push(['save', next.revision]);
        state.onSave?.();
        if (state.cut === 'after' + state.writes) throw new Error('Storage interrupted');
        return { status: 'written', record: clone(state[name]) };
      },
    };
  }
  function dispatch(type, ...args) {
    effects.push([type, ...args]);
    const last = state.lifecycle.session.lastSequence;
    const sequence = last + (type === 'abort' ? 100 : 1);
    const fields = type === 'accept' ? { acceptedSequence: last }
      : type === 'counter' ? { price: args[1].price } : { reason: args[1] };
    state.lifecycle.numberGiven = sequence;
    const draft = {
      canonicalChannelMessageVersion: '1', channelId, sequence, sender: seller.primaryClaim, sentAt: state.now, type,
      body: { rfqBodyVersion: '1', ...fields }, ...(type === 'abort' ? {} : { refs: { repliesTo: last } }),
    };
    if (type === 'abort') {
      const message = Buffer.from(JSON.stringify({
        ...draft, signature: { signer: seller.primaryClaim, value: 'sample' },
      })).toString('base64url');
      delete state.lifecycle.draft;
      state.lifecycle.outbox.push({ state: 'acknowledged', packet: { kind: 'turn', message } });
    } else {
      state.lifecycle.draft = draft;
    }
    state.lifecycle.revision += 1;
    return { status: 'ready', record: clone(state.lifecycle) };
  }
  const store = { talk: storage('talk'), lifecycle: storage('lifecycle') };
  return {
    store, nowMs: () => state.now, deadlineOf: () => 60000,
    rules: {
      ...rules,
      checkAnswer(input) { state.checks.push(clone(input)); return rules.checkAnswer(input); },
    },
    readSettings: () => clone(state.settings),
    talkAllowed: id => id === jobId && state.allowed,
    live: (id, talk, record) => id === jobId && talk.revision === state.talk.revision &&
      record.revision === state.lifecycle.revision &&
      (!state.talk.stopped || (state.talk.terminalCause === 'stopped' && state.talk.stopped === true)),
    lifecycle: {
      sendCounter: (...args) => dispatch('counter', ...args),
      sendReject: (...args) => dispatch('reject', ...args),
      sendAccept: (...args) => dispatch('accept', ...args),
      sendAbort: (...args) => dispatch('abort', ...args),
      receive(packet) { effects.push(['receive', packet.packetId]); return { status: 'ready', record: clone(state.lifecycle) }; },
    },
    proposalBytes: id => id === state.packet?.packetId ? state.bytes : null,
    directAgreement(host, id, operation, input) {
      assert.equal(id, jobId);
      assert.equal(host.store, store);
      state.onVerify?.(operation);
      if (operation === 'decode') return state.bytes === input && !state.invalid ? clone(state.packet) : null;
      assert.equal(operation, 'plan');
      assert.deepEqual(input, { generatedAt: state.packet.plan.draft.generatedAt });
      return clone(state.packet.plan);
    },
    reserveAgreement(id, intent) {
      effects.push(['reserve', intent.source, intent.approval.agreementHash]);
      if (state.reservation !== undefined) return state.reservation;
      if (state.talk.signatureSlots.agreement) return true;
      const next = clone(state.talk);
      next.agreementApproval = intent.approval;
      next.signatureSlots.agreement = { bytes: intent.plan.signedBytes, target: intent.approval,
        domain: intent.plan.separator, signer: seller.primaryClaim, approval: intent.approval };
      next.revision += 1;
      return store.talk.compareAndSwap('seller', id, intent.revision, next).status === 'written';
    },
  };
}

function propose(state, counterAmount, generatedAt = 50, acceptAt, counterAt) {
  const record = state.lifecycle;
  if (counterAmount) append(record, 'counter', counterAmount, record.session.lastSequence, counterAt);
  append(record, 'accept', undefined, record.session.lastSequence, acceptAt);
  const draft = {
    payeeBoundAgreementVersion: '1', jobId, listingRef: { hash: 'pin' }, parties: [buyer, seller],
    derivedFromPattern: 'rfq', derivedFromChannel: { subnet: channelId, lastMessageHash: record.session.lastMessageHash },
    generatedAt, terms: {
      price: record.session.standingProposal.price, deadline: generatedAt + 21600000,
      rail: { railId: 'demos-native:DEM', railVersion: 1 },
      payoutBindings: [{ railId: 'demos-native:DEM', phaseIndex: 2, payeeAddress: 'payee' }],
      deliverable: { deliverableType: 'text', hash: 'item' },
    },
  };
  const signature = { party: buyer.primaryClaim, algorithm: 'ed25519', value: 'sample' };
  const separator = 'dacs-payee-bound-agreement:v1:';
  const plan = { planVersion: '1', agreementHash: 'terms', draft, planHash: 'plan', separator,
    signedBytes: [...Buffer.from(separator + 'terms')],
    requiredSigners: [{ role: 'buyer', party: buyer.primaryClaim }, { role: 'seller', party: seller.primaryClaim }] };
  state.packet = {
    packetVersion: '1', jobId, channelId, sender: buyer.primaryClaim, recipient: seller.primaryClaim,
    kind: 'agreement-proposal', packetId: 'proposal', plan,
    buyerContribution: { contributionVersion: '1', role: 'buyer', party: buyer.primaryClaim,
      planHash: 'plan', signature, contributionHash: 'contribution' },
  };
  state.bytes = Buffer.from(JSON.stringify({ directVersion: '1', channelId, kind: 'propose',
    agreement: { ...draft, signatures: [signature] } }));
  record.agreementProposal = { packet: clone(state.packet), arrivedAt: state.now };
  record.revision += 1;
}

const decide = (state, action) => review(restart(state), jobId, action);
const permit = state => mayCosign(restart(state), jobId, state.lifecycle.session.agreed);
const send = (state, target) => sendAnswer(restart(state), jobId, target.decisionId);
const approve = state => ({
  kind: 'approveAgreement', decisionId: state.talk.reviewTarget.decisionId, agreementHash: 'terms',
});
const answer = (target, choice) => ({ kind: 'answer', decisionId: target.decisionId, answer: choice });

test('Canonical settings retain the revision and the displayed decision across restarts', async () => {
  const state = fixture();
  state.settings.aimPrice = undefined;
  const target = await decide(state);
  assert.equal(target.code, 'ask_setting_missing');
  assert.deepEqual(await decide(state), target);
  delete state.settings.aimPrice;
  assert.deepEqual(await decide(state), target);
  assert.equal(state.writes, 2);
});

test('Canonical decisions replay omitted fields and preserve the selected suggestion', async () => {
  for (const kind of ['answer', 'decline']) {
    const state = fixture(manual);
    const target = await decide(state);
    const action = kind === 'answer' ? answer(target, { ...accept, amount: undefined })
      : { kind, decisionId: target.decisionId, reason: undefined };
    assert.deepEqual(await decide(state, action), { ok: true });
    assert.deepEqual(await decide(state, action), { ok: true });
    assert.deepEqual(await decide(state, JSON.parse(canonicalize(action))), { ok: true });
    assert.equal(state.talk.consumed.length, 1);
  }
  const state = fixture();
  const { decisionId } = await decide(state);
  await decide(state, { kind: 'suggest', decisionId, candidate: { ...accept, amount: undefined } });
  assert.equal((await decide(state)).source, 'suggestion');
  assert.equal((await send(state, state.talk.reviewTarget)).status, 'ready');
});

test('Storage failures hold decisions with the store code and withhold signing permission', async () => {
  for (const name of ['talk', 'lifecycle']) {
    for (const status of ['corrupt', 'unavailable', 'missing']) {
      const state = fixture();
      const host = restart(state);
      host.store[name].load = () => ({ status, reason: 'internal' });
      const expected = { ok: false, code: status === 'missing' ? 'missing' : 'store' };
      assert.deepEqual(await review(host, jobId), expected);
      assert.deepEqual(await sendAnswer(host, jobId, 'choice'), expected);
      assert.equal(await mayCosign(host, jobId, {}), false);
      assert.equal(await maySignAnswer(host, jobId, 'choice', {}), false);
      assert.deepEqual(state.effects, []);
    }
  }
  const host = restart(fixture());
  host.store.talk.compareAndSwap = () => ({ status: 'unavailable' });
  assert.deepEqual(await review(host, jobId), { ok: false, code: 'store' });
  host.store.talk.load = () => { throw new Error('internal'); };
  assert.deepEqual(await review(host, jobId), { ok: false, code: 'store' });
});

test('A settings read failure reports store on initial review and recheck', async () => {
  for (const failAt of [1, 2]) {
    const state = fixture();
    const host = restart(state);
    let reads = 0;
    host.readSettings = () => {
      if (++reads === failAt) throw new Error('Read failed');
      return state.settings;
    };
    assert.deepEqual(await review(host, jobId), { ok: false, code: 'store' });
    assert.deepEqual(state.effects, []);
  }
});

test('A stale write reports changed for settings, answers and withdrawals', async () => {
  const settingsChange = fixture();
  settingsChange.settings.aimPrice = '10';
  const ask = fixture(manual);
  const choice = answer(await decide(ask), accept);
  const { state: proposal, action: declineAction } = await manualProposal();
  for (const [state, action] of [[settingsChange], [ask, choice], [proposal, declineAction]]) {
    const host = restart(state);
    const before = clone(state.effects);
    host.store.talk.compareAndSwap = () => ({ status: 'stale' });
    assert.deepEqual(await review(host, jobId, action), { ok: false, code: 'changed' });
    assert.deepEqual(state.effects, before);
  }
});

test('Floor requires the person again for the exact Agreement after a manual answer', async () => {
  for (const policy of [manual, { answerMode: 'rules', aimPrice: counter }, { answerMode: 'rules', lowestPrice: '8.5' }]) {
    const state = fixture(policy, '11');
    const target = await decide(state);
    assert.equal((await send(state, target)).code, 'changed');
    assert.deepEqual(await decide(state, answer(target, accept)), { ok: true });
    assert.equal(state.checks.at(-1).source, 'person');
    propose(state);
    assert.equal(await permit(state), false);
    assert.equal(state.talk.signatureSlots.agreement, undefined);
    const approval = approve(state);
    assert.equal((await decide(state, { ...approval, agreementHash: 'different' })).code, 'changed');
    assert.deepEqual(await decide(state, approval), { ok: true });
    assert.equal(await permit(state), true);
    assert.deepEqual(state.effects.slice(-3), [['receive', 'proposal'], ['reserve', 'person', 'terms'], ['save', 6]]);
    assert.deepEqual(await decide(state, approval), { ok: true });
    assert.equal(await permit(state), true);
    assert.equal(state.writes, 5);
    assert.equal(state.effects.filter(([name]) => name === 'receive').length, 1);
  }
});

test('Last answer rechecks the count and selected source at dispatch', async () => {
  for (const left of [1, 0]) {
    const state = fixture(settings, '8.5', left);
    const target = await decide(state);
    assert.equal(target.turnsLeft, left);
    assert.equal((await send(state, target)).status, 'ready');
    assert.deepEqual(state.checks.at(-1), { ...target.input, turnsLeft: left + 1, answer: target.answer, source: 'rules' });
    assert.deepEqual(state.effects, [['save', 2], left
      ? ['counter', jobId, { rfqProposalVersion: '1', price: price(counter) }] : ['accept', jobId]]);
  }
});

test('Dispatch allows counters and accepts through the last signature time and later declines', async () => {
  for (const [amount, left, type] of [[offer, 1, 'counter'], ['9', 1, 'accept'], [offer, 0, 'reject']]) {
    const state = fixture(settings, amount, left);
    const target = await decide(state);
    state.now = 10001;
    if (type !== 'reject') {
      assert.deepEqual(await send(state, target), { ok: false, code: 'changed' });
      assert.equal(state.lifecycle.draft, undefined);
      state.now = 10000;
    }
    assert.equal((await send(state, target)).status, 'ready');
    assert.equal(state.lifecycle.draft.type, type);
  }
});

test('The signer checks the clock again for each saved answer draft', async () => {
  for (const [amount, left] of [[offer, 1], ['9', 1], [offer, 0]]) {
    const state = fixture(settings, amount, left);
    const target = await decide(state);
    const sign = () => maySignAnswer(restart(state), jobId, target.decisionId, state.lifecycle.draft);
    state.now = 10000;
    await send(state, target);
    assert.equal(await sign(), true);
    state.now += 1;
    assert.equal(await sign(), left === 0);
  }
});

test('an earlier worker staged a buyer turn at the reserved number before restart', async () => {
  for (const amount of [offer, '9']) {
    const state = fixture(settings, amount);
    const target = await decide(state);
    await send(state, target);
    const { draft } = state.lifecycle;
    const peer = { ...draft, type: 'counter', sender: buyer.primaryClaim, signature: { signer: buyer.primaryClaim, value: 'sample' } };
    state.talk.staged = [{ kind: 'turn', message: Buffer.from(JSON.stringify(peer)).toString('base64url') }];
    state.talk.revision += 1;
    assert.equal(await maySignAnswer(restart(state), jobId, target.decisionId, draft), false, draft.type);
  }
});

test('A saved draft that was not signed at once can still be signed after the talk saved its clock', async () => {
  for (const [amount, left] of [[offer, 1], ['9', 1], [offer, 0]]) {
    const state = fixture(settings, amount, left);
    const target = await decide(state);
    await send(state, target);
    const sign = () => maySignAnswer(restart(state), jobId, target.decisionId, state.lifecycle.draft);
    const { revision } = state.talk;
    state.talk.revision = revision + 3;
    assert.equal(await sign(), true, 'the decision and its draft are the same ones');
    state.talk.revision = revision - 1;
    assert.equal(await sign(), false, 'a talk from before the decision');
    state.talk.revision = revision + 3;
    state.talk.answerReview = { ...state.talk.answerReview, decisionId: 'other' };
    assert.equal(await sign(), false, 'another decision');
    state.talk.answerReview = clone(state.talk.reviewTarget);
    state.lifecycle.revision += 1;
    assert.equal(await sign(), false, 'the lifecycle moved on');
    state.lifecycle.revision -= 1;
    state.settings.lowestPrice = '10';
    assert.equal(await sign(), false, 'changed settings');
  }
});

test('A saved reject needs a valid send time within the answer wait', async () => {
  const state = fixture(settings, offer, 0);
  const target = await decide(state);
  state.now = 60000;
  await send(state, target);
  const { draft } = state.lifecycle;
  const sign = () => maySignAnswer(restart(state), jobId, target.decisionId, draft);
  assert.equal(await sign(), true);
  for (const sentAt of [60001, -1, 0.5, undefined]) {
    draft.sentAt = sentAt;
    assert.equal(await sign(), false);
  }
});

test('The answer wait also bounds saved accepts and counters when the signature cutoff is later', async () => {
  for (const amount of ['9', offer]) {
    const state = fixture(settings, amount);
    state.talk.B = 200000;
    const target = await decide(state);
    await send(state, target);
    const { draft } = state.lifecycle;
    draft.sentAt = 60001;
    assert.equal(await maySignAnswer(restart(state), jobId, target.decisionId, draft), false);
  }
});

test('Review checks the talk end before attempting a write', async () => {
  for (const end of [Number.MAX_SAFE_INTEGER + 1, 100000.5]) {
    const state = fixture();
    state.talk.B = end;
    const result = await decide(state);
    assert.equal(state.writes, 0);
    assert.equal(result.ok, false);
    assert.deepEqual(state.effects, []);
  }
});

test('Review requires a safe integer timeout', async () => {
  const state = fixture();
  state.lifecycle.session.timeoutMs = Number.MAX_SAFE_INTEGER + 1;
  assert.equal((await decide(state)).ok, false);
  assert.deepEqual(state.effects, []);
});

test('Signing requires the saved numbered answer and fresh settings even after dispatch', async () => {
  for (const [amount, left] of [[offer, 1], [offer, 0], ['9', 0]]) {
    const state = fixture(settings, amount, left);
    const target = await decide(state);
    await send(state, target);
    const sign = () => maySignAnswer(restart(state), jobId, target.decisionId, state.lifecycle.draft);
    assert.equal(await sign(), true);
    assert.equal(state.checks.at(-1).turnsLeft, left + 1);
    const draft = clone(state.lifecycle.draft);
    state.lifecycle.draft.body = { rfqBodyVersion: '1', price: price('11') };
    assert.equal(await sign(), false);
    state.lifecycle.draft = draft;
    state.settings.lowestPrice = '10';
    assert.equal(await sign(), false);
    assert.deepEqual(state.lifecycle.draft, draft);
  }
});

test('Answers bind decisions to what was shown, retry exactly and renew a refused target', async () => {
  const state = fixture(manual);
  const target = await decide(state);
  assert.deepEqual(await decide(state), target);
  assert.equal((await decide(state, answer(target, bid('9')))).code, 'rule_not_above_offer');
  assert.equal((await decide(state, answer(target, accept))).code, 'changed');
  const next = await decide(state);
  state.lifecycle.revision += 1;
  assert.equal((await decide(state, answer(next, accept))).code, 'changed');
  const current = await decide(state);
  state.talk.revision += 1;
  assert.deepEqual(await decide(state), current, 'only another entry of the talk was saved: the question is the same one');
  const action = answer(current, bid('10'));
  assert.deepEqual(await decide(state, action), { ok: true });
  assert.equal((await send(state, state.talk.reviewTarget)).status, 'ready');
  assert.deepEqual(await decide(state, action), { ok: true });
  assert.equal((await decide(state, { ...action, answer: accept })).code, 'changed');
  assert.equal(state.effects.filter(([type]) => type === 'counter').length, 1);
});

test('Answers pass only the four decline reasons and default to unspecified', async () => {
  for (const reason of [...rules.REJECT_REASONS, undefined]) {
    const state = fixture(manual);
    const { decisionId } = await decide(state);
    assert.deepEqual(await decide(state, { kind: 'decline', decisionId, reason }), { ok: true });
    await send(state, state.talk.reviewTarget);
    assert.deepEqual(state.effects.at(-1), ['reject', jobId, reason ?? 'unspecified']);
  }
});

test('A decision must have a canonical form before review', async () => {
  const state = fixture(manual);
  const target = await decide(state);
  for (const amount of [1n, NaN, new Date(0)]) {
    const action = answer(target, bid(amount));
    assert.deepEqual(await decide(state, action), { ok: false, code: 'invalid' });
  }
  assert.deepEqual(state.talk.reviewTarget, target);
  assert.equal(state.writes, 1);
});

test('Only a suggestion with a candidate uses the turn', async () => {
  const state = fixture();
  const { decisionId } = await decide(state);
  const action = { kind: 'suggest', decisionId };
  assert.deepEqual(await decide(state, { ...action, candidate: undefined }), { ok: false, code: 'invalid' });
  assert.equal(state.talk.suggestedHash, undefined);
  assert.equal(state.writes, 1);
  await decide(state, { ...action, candidate: bid('10') });
  assert.equal(state.talk.reviewTarget.source, 'suggestion');
});

test('Suggestions keep the previous view and only the first automatic choice is considered', async () => {
  for (const [policy, candidate, source] of [[settings, bid('10'), 'suggestion'], [settings, bid('9'), 'rules'], [manual, accept, undefined]]) {
    const state = fixture(policy);
    const view = { state: 'review', sellerPrice: null, turnsLeft: 1, end: null, sentence: 'Waiting' };
    const suggest = (decisionId, choice) => review(restart(state), jobId, { kind: 'suggest', candidate: choice, decisionId }, view);
    const response = { sentence: 'Your suggestion was noted.', view };
    const { decisionId } = await decide(state);
    assert.deepEqual(await suggest('stale', accept), response);
    assert.deepEqual(await suggest(decisionId, candidate), response);
    const selected = clone(state.talk.reviewTarget);
    assert.equal(selected.source, source);
    assert.deepEqual(await suggest(selected.decisionId, bid('11')), response);
    assert.deepEqual(state.talk.reviewTarget, selected);
    if (source) {
      await send(state, selected);
      assert.equal(state.checks.at(-1).source, source);
      assert.equal(state.effects.at(-1)[0], source === 'rules' ? 'accept' : 'counter');
    } else assert.equal(selected.code, 'ask_mode');
  }
});

test('A settings change cancels an unsent answer and each change gets a fresh revision', async () => {
  const state = fixture();
  const target = await decide(state);
  state.settings.lowestPrice = '10';
  assert.equal((await send(state, target)).code, 'changed');
  const first = state.talk.settingsRevision;
  assert.match(first, /^[a-f0-9-]{36}$/);
  const updated = await decide(state);
  assert.equal((await decide(state, answer(updated, accept))).code, 'rule_below_lowest');
  state.settings = clone(settings);
  const next = await decide(state);
  assert.equal(next.code, 'ask_mode');
  assert.match(next.settingsRevision, /^[a-f0-9-]{36}$/);
  assert.notEqual(first, next.settingsRevision);
  assert.notEqual(target.settingsRevision, next.settingsRevision);
  assert.equal(state.effects.every(([type]) => type === 'save'), true);
  assert.deepEqual(await decide(state, answer(next, accept)), { ok: true });
});

test('After acceptance a higher floor withdraws once before reservation and never after it', async () => {
  for (const reserved of [false, true]) {
    const state = fixture();
    await decide(state);
    propose(state);
    if (reserved) assert.equal(await permit(state), true);
    const slots = clone(state.talk.signatureSlots);
    state.settings.lowestPrice = '10';
    assert.equal(await permit(state), false);
    assert.equal(state.talk.terminalCause, 'stopped');
    assert.equal(state.talk.stopped, true);
    assert.equal(await permit(state), false);
    assert.deepEqual(state.effects.filter(([type]) => type === 'abort'), reserved ? [] : [['abort', jobId, 'withdrawn']]);
    assert.deepEqual(state.talk.signatureSlots, slots);
    assert.equal((await decide(state, { kind: 'approveAgreement', decisionId: 'stale', agreementHash: 'terms' })).ok, false);
  }
});

test('Only a matching proposal and the actual source authorize the reserved bytes', async () => {
  for (const source of ['rules', 'suggestion']) {
    const state = fixture(settings, offer);
    const target = await decide(state);
    if (source === 'suggestion') await decide(state, { kind: 'suggest', candidate: bid('10'), decisionId: target.decisionId });
    const amount = source === 'rules' ? counter : '10';
    propose(state, amount);
    const writes = state.writes;
    assert.equal(await permit(state), true);
    assert.deepEqual(state.checks.at(-1), {
      settings, range, turnsLeft: 1, offer: price(amount), answer: accept, source,
    });
    assert.deepEqual(state.talk.agreementApproval, { agreementHash: 'terms', generatedAt: 50 });
    assert.deepEqual(state.talk.signatureSlots.agreement.bytes, state.packet.plan.signedBytes);
    assert.equal(await permit(state), true);
    assert.equal(state.writes, writes + 1);
    state.talk.signatureSlots.agreement.bytes[0] += 1;
    const attempts = state.effects.length;
    assert.equal(await permit(state), false);
    assert.equal(state.effects.length, attempts);
  }
  const state = fixture();
  await decide(state);
  propose(state);
  state.settings.aimPrice = '10';
  assert.equal(await permit(state), false);
  assert.equal(state.talk.reviewTarget.source, 'person');
  assert.deepEqual(await decide(state, approve(state)), { ok: true });
  assert.equal(await permit(state), true);
  assert.equal(state.checks.at(-1).source, 'person');
});

test('A future Agreement waits for its generation time and keeps its first arrival', async () => {
  const state = fixture();
  await decide(state);
  propose(state, undefined, 10000);
  const saved = clone(state.lifecycle.agreementProposal);
  state.now = 9999;
  assert.equal(await permit(state), false);
  assert.deepEqual(await decide(state), { ok: false, state: 'waiting' });
  assert.deepEqual(state.effects, [['save', 2]]);
  assert.equal(await permit({ ...clone(state), now: 60101 }), false);
  state.now = 10000;
  assert.equal(await permit(state), true);
  assert.deepEqual(state.lifecycle.agreementProposal, saved);
});

test('A future proposal beyond the review deadline waits only while the original wait is live', async () => {
  const state = fixture();
  state.talk.B = 200000;
  await decide(state);
  state.now = 1000;
  propose(state, undefined, 101000);
  assert.deepEqual(await decide(state), { ok: false, state: 'waiting' });
  assert.equal(await permit(state), false);
  const host = restart(state);
  state.onVerify = operation => {
    if (operation === 'plan') {
      let now = 61000;
      host.nowMs = () => now++;
    }
  };
  assert.deepEqual(await review(host, jobId), { ok: false, code: 'missing' });
  state.now = 101000;
  assert.equal(await permit(state), false);
  assert.deepEqual(state.effects, [['save', 2]]);
});

test('A person reviews and approves the exact proposal only once its generation time arrives', async () => {
  const state = fixture(manual);
  await decide(state, answer(await decide(state), accept));
  propose(state, undefined, 500);
  assert.equal(await permit(state), false);
  assert.equal(state.talk.reviewTarget.approval, undefined);
  state.now = 500;
  await decide(state);
  const waiting = clone(state);
  waiting.now = 499;
  assert.deepEqual(await decide(waiting, approve(waiting)), { ok: false, state: 'waiting' });
  assert.deepEqual(waiting.effects, state.effects);
  assert.deepEqual(await decide(state, approve(state)), { ok: true });
  assert.equal(await permit(state), true);
});

test('A seller accept must be signed by the cutoff even when the proposal arrives later', async () => {
  for (const sentAt of [10000, 10001]) {
    const state = fixture();
    await decide(state);
    state.now = 10001;
    propose(state, undefined, 10000, sentAt);
    assert.equal(await permit(state), sentAt === 10000);
    assert.equal(Boolean(state.talk.signatureSlots.agreement), sentAt === 10000);
  }
});

test('The seller counter has its own signature cutoff when the buyer accepts', async () => {
  for (const sentAt of [10000, 10001]) {
    const state = fixture(settings, offer);
    await decide(state);
    state.now = 10001;
    propose(state, counter, 10000, 9999, sentAt);
    assert.equal(await permit(state), sentAt === 10000);
    assert.equal(Boolean(state.talk.signatureSlots.agreement), sentAt === 10000);
  }
});

test('A buyer accept and proposal signed through the cutoff can arrive after it', async () => {
  for (const [sentAt, generatedAt, allowed] of [[10000, 10000, true], [10001, 10000, false], [10000, 10001, false]]) {
    const state = fixture(settings, offer);
    await decide(state);
    state.now = 10001;
    propose(state, counter, generatedAt, sentAt);
    assert.equal(await permit(state), allowed);
    assert.equal(Boolean(state.talk.signatureSlots.agreement), allowed);
  }
});

test('Permission waits on missing evidence and checks both records again after waits', async () => {
  const original = fixture();
  await decide(original);
  propose(original);
  const tests = [
    state => { delete state.lifecycle.agreementProposal; },
    state => { state.invalid = true; },
    state => { state.lifecycle.agreementProposal.packet.plan.draft.terms.price.amount = '10'; },
    state => { state.lifecycle.agreementProposal.packet.buyerContribution.signature.value = 'other'; },
    state => { state.lifecycle.agreementProposal.arrivedAt = -800000; },
    state => { state.lifecycle.session.agreed.amount = '10'; },
    state => { state.allowed = 'yes'; },
    state => { state.talk.stopped = true; },
    state => { state.talk.signatureSlots.abort = {}; },
    state => { state.lifecycle.failure = { failureVersion: '1' }; },
    state => { state.onVerify = () => { state.talk.revision += 1; }; },
    state => { state.onVerify = () => { state.lifecycle.revision += 1; }; },
    state => { state.onVerify = () => { state.settings.lowestPrice = '10'; }; },
    state => { state.onVerify = () => { state.allowed = false; }; },
    state => { state.onVerify = () => { state.now = 60101; }; },
    state => { state.reservation = false; },
    state => { state.reservation = 'yes'; },
    state => { state.reservation = true; },
    state => { state.onSave = () => { state.talk.stopped = true; }; },
  ];
  for (const change of tests) {
    const state = clone(original);
    change(state);
    assert.equal(await permit(state), false, String(change));
  }
  original.now = 60100;
  assert.equal(await permit(original), true);
  for (const member of ['rules', 'directAgreement', 'live', 'talkAllowed', 'reserveAgreement', 'readSettings', 'lifecycle']) {
    const state = fixture();
    const host = restart(state);
    delete host[member];
    assert.notEqual((await review(host, jobId)).ok, true);
    assert.deepEqual(state.effects, []);
  }
});

test('A saved manual decline withdraws the accepted proposal once', async () => {
  const state = fixture(manual);
  await decide(state, answer(await decide(state), accept));
  propose(state);
  assert.equal(await permit(state), false);
  const declineAction = { kind: 'decline', decisionId: state.talk.reviewTarget.decisionId };
  assert.deepEqual(await decide(state, declineAction), { ok: true });
  assert.deepEqual(await decide(state, declineAction), { ok: true });
  assert.deepEqual(state.effects.filter(([name]) => name === 'abort'), [['abort', jobId, 'withdrawn']]);
  assert.equal(await permit(state), false);
});

async function manualProposal() {
  const state = fixture(manual);
  await decide(state, answer(await decide(state), accept));
  propose(state);
  const { decisionId } = await decide(state);
  return { state, action: { kind: 'decline', decisionId } };
}

test('A saved decline completes its pending withdrawal once on exact replay', async () => {
  const { state, action } = await manualProposal();
  state.cut = 'after' + (state.writes + 1);
  assert.deepEqual(await decide(state, action), { ok: false, code: 'store' });
  assert.equal(state.talk.terminalCause, 'stopped');
  assert.equal(state.talk.stopped, true);
  assert.equal((await decide(state, { ...action, reason: 'price' })).code, 'changed');
  assert.equal(state.lifecycle.draft, undefined);
  const stopped = clone(state);
  stopped.talk.closedAt = stopped.now;
  assert.deepEqual(await decide(stopped, action), { ok: true });
  assert.equal(stopped.lifecycle.draft, undefined);
  assert.deepEqual(stopped.effects.filter(([name]) => name === 'abort'), []);
  assert.deepEqual(await decide(state, action), { ok: true });
  assert.deepEqual(await decide(state, action), { ok: true });
  assert.deepEqual(state.effects.filter(([name]) => name === 'abort'), [['abort', jobId, 'withdrawn']]);
});

test('Exact decline replay finishes one withdrawal across a settings change and restart', async () => {
  for (const check of ['review', 'permission']) {
    const { state, action } = await manualProposal();
    const host = restart(state);
    host.lifecycle.sendAbort = () => ({ status: 'indeterminate' });
    assert.equal((await review(host, jobId, action)).ok, false);
    state.settings.aimPrice = '10';
    if (check === 'review') assert.equal((await review(host, jobId)).ok, false);
    else assert.equal(await mayCosign(host, jobId, state.lifecycle.session.agreed), false);
    assert.equal(state.lifecycle.draft, undefined);
    assert.deepEqual(await decide(state, { ...action, reason: 'price' }), { ok: false, code: 'changed' });
    assert.deepEqual(await decide(state, action), { ok: true });
    assert.deepEqual(await decide(state, action), { ok: true });
    assert.deepEqual(state.effects.filter(([type]) => type === 'abort'), [['abort', jobId, 'withdrawn']]);
  }
});

test('An indeterminate withdrawal keeps the local end and withholds permission', async () => {
  const { state, action } = await manualProposal();
  const host = restart(state);
  const attempts = [];
  host.lifecycle.sendAbort = (...args) => {
    attempts.push(args);
    return { status: 'indeterminate' };
  };
  assert.equal((await review(host, jobId, action)).ok, false);
  assert.equal(state.talk.terminalCause, 'stopped');
  assert.equal(state.talk.stopped, true);
  assert.deepEqual(attempts, [[jobId, 'withdrawn']]);
  assert.equal(await mayCosign(host, jobId, state.lifecycle.session.agreed), false);
});

test('An accepted price needs a valid floor or a person when the floor is removed', async () => {
  const state = fixture();
  await decide(state);
  propose(state);
  state.settings.lowestPrice = 'bad';
  assert.equal(await permit(state), false);
  assert.equal(state.talk.reviewTarget, null);
  state.settings.lowestPrice = undefined;
  assert.equal(await permit(state), false);
  assert.equal(state.talk.reviewTarget.source, 'person');
  assert.deepEqual(await decide(state, approve(state)), { ok: true });
  assert.equal(await permit(state), true);
});

test('A changed aim needs fresh approval of the same reserved Agreement', async () => {
  const state = fixture();
  const { decisionId } = await decide(state);
  await decide(state, { kind: 'suggest', decisionId, candidate: accept });
  propose(state);
  assert.equal(await permit(state), true);
  assert.equal(state.checks.at(-1).source, 'suggestion');
  const slot = clone(state.talk.signatureSlots.agreement);
  state.settings.aimPrice = '10';
  assert.equal(await permit(state), false);
  assert.deepEqual(await decide(state, approve(state)), { ok: true });
  assert.equal(await permit(state), true);
  assert.equal(state.checks.at(-1).source, 'person');
  assert.deepEqual(state.talk.signatureSlots.agreement, slot);
});

test('The saved answer draft must match the sender, channel, number, reply and next revision while live', async () => {
  const state = fixture();
  const target = await decide(state);
  await send(state, target);
  for (const change of [
    copy => { copy.lifecycle.draft.refs.repliesTo += 1; }, copy => { copy.lifecycle.numberGiven += 1; },
    copy => { copy.lifecycle.draft.sender = buyer.primaryClaim; }, copy => { copy.lifecycle.draft.channelId = 'other'; },
    copy => { copy.lifecycle.revision += 1; }, copy => { copy.talk.stopped = true; },
    copy => { copy.lifecycle.draft.sentAt = 10001; },
  ]) {
    const copy = clone(state);
    change(copy);
    assert.equal(await maySignAnswer(restart(copy), jobId, target.decisionId, copy.lifecycle.draft), false, String(change));
  }
});

test('An accept reference must identify the standing proposal independently of its body', () => {
  for (const countered of [true, false]) {
    const record = countered ? open() : open('9', 0);
    const saved = offerReview(rules, record, settings);
    if (countered) append(record, 'counter', counter);
    append(record, 'accept');
    const { session } = record;
    assert.ok(acceptedOffer(rules, record, session.agreed, saved));
    const entry = record.transcript.at(-1);
    const { signature, ...message } = JSON.parse(Buffer.from(entry.message, 'base64url').toString('utf8'));
    message.refs = { repliesTo: 1 };
    entry.message = Buffer.from(JSON.stringify({ ...message, signature })).toString('base64url');
    entry.messageHash = sha256Hex(canonicalize(message));
    session.lastMessageHash = entry.messageHash;
    session.agreed.messageHash = entry.messageHash;
    assert.equal(acceptedOffer(rules, record, record.session.agreed, saved), null);
  }
});

test('A seller counter refers to the buyer proposal under review', () => {
  const record = open(offer, 0);
  record.session.maxTurns = 4;
  const saved = offerReview(rules, record, settings);
  append(record, 'counter', counter, 1);
  append(record, 'accept');
  assert.equal(acceptedOffer(rules, record, record.session.agreed, saved), null);
});

test('Offer review requires a negotiable DEM turn from the recorded signer and a bounded transcript', () => {
  function rewrite(record, change) {
    const entry = record.transcript[0];
    const { signature, ...message } = JSON.parse(Buffer.from(entry.message, 'base64url'));
    change(message, signature);
    entry.messageHash = record.session.lastMessageHash = sha256Hex(canonicalize(message));
    entry.message = Buffer.from(JSON.stringify({ ...message, signature })).toString('base64url');
  }
  for (const change of [
    record => { record.session.pricing = { kind: 'fixed', price: price(offer) }; },
    record => { record.transcript.push(record.transcript[0]); },
    record => { record.session.maxTurns = 1; }, record => { record.session.maxTurns = 5; },
    record => {
      record.session.pricing = clone(pricing);
      record.session.pricing.bandCenter.currency = record.session.standingProposal.price.currency = 'other';
      rewrite(record, message => { message.body.price.currency = 'other'; });
    },
    record => rewrite(record, (_, signature) => { signature.signer = seller.primaryClaim; }),
  ]) {
    const record = open();
    change(record);
    assert.equal(offerReview(rules, record, settings).code, 'ask_input', String(change));
  }
});

test('Agreement permission requires the domain, bytes and a delivery deadline after the session', async () => {
  for (const change of [
    plan => { delete plan.separator; }, plan => { plan.signedBytes = []; },
    plan => { plan.draft.terms.deadline = 1900000; }, plan => { plan.draft.terms.deadline = 1899999; },
  ]) {
    const state = fixture();
    await decide(state);
    propose(state);
    change(state.packet.plan);
    state.lifecycle.agreementProposal.packet = clone(state.packet);
    assert.equal(await permit(state), false, String(change));
    assert.deepEqual(state.effects, [['save', 2]]);
  }
});

test('A second start uses saved settings, review, answer, approval and signing intent across every write', async () => {
  for (const when of ['before', 'after']) {
    for (let write = 1; write <= 6; write += 1) {
      const state = fixture();
      state.settings = clone(manual);
      state.cut = when + write;
      let target = await decide(state);
      if (!target.decisionId) target = await decide(state);
      const action = answer(target, accept);
      if (!(await decide(state, action)).ok) assert.deepEqual(await decide(state, action), { ok: true });
      propose(state);
      assert.equal(await permit(state), false);
      if (!state.talk.reviewTarget.approval) assert.equal(await permit(state), false);
      const approval = approve(state);
      if (!(await decide(state, approval)).ok) assert.deepEqual(await decide(state, approval), { ok: true });
      const granted = await permit(state);
      if (write === 6) assert.equal(granted, false);
      assert.equal(await permit(state), true, state.cut);
      assert.deepEqual(state.effects.filter(([step]) => step === 'save').map(([, rev]) => rev), [2, 3, 4, 5, 6, 7]);
      assert.equal(state.talk.consumed.length, 2);
      assert.deepEqual(state.talk.signatureSlots.agreement.bytes, state.packet.plan.signedBytes);
    }
    for (const write of [2, 3]) {
      const state = fixture();
      await decide(state);
      propose(state);
      state.settings.lowestPrice = '10';
      state.cut = when + write;
      assert.equal(await permit(state), false);
      assert.equal(await permit(state), false);
      assert.equal(state.talk.terminalCause, 'stopped');
      assert.equal(state.talk.stopped, true);
      assert.deepEqual(state.effects.filter(([step]) => step === 'abort'), [['abort', jobId, 'withdrawn']]);
    }
  }
});
