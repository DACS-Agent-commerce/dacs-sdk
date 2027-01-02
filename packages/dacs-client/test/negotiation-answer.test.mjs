import { registerHooks } from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs/canonical';
import { buildNegotiationMessage } from '@kynesyslabs/dacs/negotiate';
import { buyer, fixture, limits, now, seller, signature } from './helpers/negotiation-limits.mjs';
import { lastPrice, view } from '../src/dacs/negotiation-view.mjs';

const { jobId } = limits;
const price = amount => ({ amount, currency: 'DEM' });
const end = now + 60000;

function opened(mode = 'rules') {
  return {
    talk: {
      jobId, operationId: 'purchase', role: 'buyer', revision: 1,
      consent: { oneAgreement: true, initiator: 'buyer' }, limits: { ...limits, answerMode: mode },
      paused: false, stop: null, closedAt: null, purchase: null,
    },
    lifecycle: fixture().talk, now, end, limitsUnchanged: true, bothChecksPassed: true,
    sellerOnOwnList: true, stopped: false, unclearMessage: false,
  };
}

function propose({ lifecycle }, amount, gap = 1) {
  const { session, channelId } = lifecycle;
  const { expectedSender: sender, lastSequence } = session;
  const sequence = lastSequence + gap;
  const { message, messageHash } = buildNegotiationMessage({
    canonicalChannelMessageVersion: '1', channelId, sender, sequence, sentAt: now,
    type: lastSequence ? 'counter' : 'offer', body: { rfqBodyVersion: '1', price: price(amount) },
    ...(lastSequence ? { refs: { repliesTo: lastSequence } } : {}),
  });
  const signed = { ...message, signature: { signatureVersion: '1', signer: sender, algorithm: 'ed25519', value: signature } };
  lifecycle.transcript.push({ sequence, messageHash, message: Buffer.from(canonicalize(signed)).toString('base64url') });
  if (sender === buyer) lifecycle.numberGiven = sequence;
  lifecycle.revision++;
  Object.assign(session, {
    turnCount: session.turnCount + 1, lastSequence: sequence, lastMessageHash: messageHash,
    expectedSender: sender === buyer ? seller : buyer,
    standingProposal: { rfqProposalVersion: '1', price: price(amount), sequence, proposer: sender },
  });
}

function offered(amount = '10', remaining = 1, mode) {
  const facts = opened(mode);
  facts.lifecycle.session.maxTurns = 2 + remaining;
  propose(facts, '8');
  propose(facts, amount, 5);
  return facts;
}

test('The view keeps the last seller price and requires local closure and a matching purchase', () => {
  assert.deepEqual(view({}), {
    state: 'opening', sellerPrice: null, turnsLeft: null, end: null, sentence: 'Opening the private channel.',
  });
  const facts = offered();
  const { lifecycle, talk } = facts;
  propose(facts, '9.5');
  assert.deepEqual(view(facts), {
    state: 'waiting', sellerPrice: '10', turnsLeft: 0, end, sentence: 'Waiting for the other side.',
  });
  Object.assign(lifecycle.session, { status: 'accepted', agreed: { ...price('9.5'), sequence: 8, messageHash: 'accepted' } });
  assert.equal(view(facts).state, 'accepted');
  const agreementHash = 'deal';
  lifecycle.agreement = { contributions: [{}], finalized: {}, plan: { agreementHash } };
  const pointer = { operationId: talk.operationId, jobId, agreementHash };
  talk.purchase = pointer;
  assert.equal(view(facts).state, 'signed');
  assert.ok(!Object.hasOwn(view(facts), 'agreedPrice'));
  talk.closedAt = now;
  for (const purchase of [null, { ...pointer, jobId: 'other' }, { ...pointer, operationId: 'other' },
    { ...pointer, agreementHash: 'other' }]) {
    talk.purchase = purchase;
    assert.ok(!Object.hasOwn(view(facts), 'agreedPrice'));
  }
  talk.purchase = pointer;
  talk.heldPeerAbort = true;
  assert.deepEqual(view(facts), {
    state: 'complete', sellerPrice: '10', turnsLeft: 0, end, sentence: 'Both signed. Nothing is paid.', agreedPrice: '9.5',
  });
});

test('A local stop preserves the lifecycle ending and a held peer stop stays visible', () => {
  const facts = offered();
  const { talk, lifecycle } = facts;
  talk.stop = { reason: 'withdrawn' };
  assert.equal(view(facts).state, 'stopped');
  lifecycle.failure = { class: 'timeout' };
  assert.equal(view(facts).sentence, 'Time ran out.');
  talk.heldPeerAbort = true;
  assert.equal(view(facts).state, 'stopped');
  delete lifecycle.failure;
  delete talk.heldPeerAbort;
  for (const [status, state] of [['timed-out', 'expired'], ['rejected', 'declined'], ['max-turns', 'max-turns']]) {
    lifecycle.session.status = status;
    assert.equal(view(facts).state, state);
  }
});

function closedDeal() {
  const facts = offered('9');
  const { talk, lifecycle } = facts;
  const agreementHash = 'deal';
  const { lastMessageHash: messageHash } = lifecycle.session;
  Object.assign(lifecycle.session, {
    status: 'accepted', lastSequence: 7, agreed: { ...price('9'), sequence: 7, messageHash },
  });
  lifecycle.agreement = { contributions: [{}], finalized: {}, plan: { agreementHash } };
  talk.closedAt = now;
  talk.purchase = { jobId, operationId: talk.operationId, agreementHash };
  return facts;
}

test('Closure preserves the deal through later talk and requires both purchase identifiers for the price', () => {
  for (const field of ['operationId', 'jobId']) {
    const facts = closedDeal();
    facts.code = 'timeout';
    assert.equal(view(facts).state, 'complete');
    assert.equal(view({ ...facts, code: 'commitment' }).state, 'held');
    assert.equal(view({ ...facts, code: 'payment' }).state, 'held');
    assert.equal(view({ ...facts, code: 'late' }).state, 'expired');
    assert.equal(view(facts).agreedPrice, '9');
    for (const record of [facts.talk.purchase, facts.talk, facts.lifecycle, facts.lifecycle.session]) delete record[field];
    assert.ok(!Object.hasOwn(view(facts), 'agreedPrice'));
  }
});

function rewrite(entry, change) {
  const { signature: signed, ...message } = JSON.parse(Buffer.from(entry.message, 'base64url'));
  change(message);
  entry.messageHash = sha256Hex(canonicalize(message));
  entry.message = Buffer.from(canonicalize({ ...message, signature: signed })).toString('base64url');
}

test('The view holds incomplete turn data and reads only matching DEM proposals', () => {
  for (const change of [
    l => { delete l.session.turnCount; }, l => { delete l.outbox; },
    l => { l.transcript.at(-1).sequence++; }, l => { l.channelId = 'other'; },
    l => { l.transcript.at(-1).messageHash = 'other'; },
    l => { l.transcript.at(-1).message = 'bad'; },
    l => { l.transcript.at(-1).message += ' '; },
  ]) {
    const facts = offered();
    change(facts.lifecycle);
    assert.equal(view(facts).state, 'held');
  }
  const { lifecycle } = offered();
  lifecycle.session.pricing.bandCenter.currency = 'USD';
  rewrite(lifecycle.transcript.at(-1), message => { message.body.price.currency = 'USD'; });
  assert.equal(lastPrice(lifecycle, 'seller'), null);
});

test('Payment, endings, pause and live steps have fixed wording and priority', () => {
  const facts = offered();
  const { talk, lifecycle } = facts;
  lifecycle.outbox.push({ state: 'pending' });
  assert.equal(view(facts).state, 'unconfirmed');
  talk.paused = true;
  assert.equal(view(facts).state, 'paused');
  talk.heldPeerAbort = true;
  lifecycle.failure = { class: 'timeout' };
  assert.equal(view(facts).sentence, 'The talk stopped.');
  for (const payment of ['committed', 'checking', 'paid', 'delivered']) {
    assert.equal(view({ ...facts, payment }).state, payment);
  }
  talk.heldPeerAbort = false;
  assert.equal(view(facts).sentence, 'Time ran out.');
  facts.unpaidClosed = true;
  assert.equal(view(facts).sentence, 'Time ran out. Nothing was bought or paid.');
  talk.terminalCause = 'agreement';
  assert.equal(view(facts).sentence, 'Check the saved job.');
  for (const [code, state] of Object.entries({
    listing: 'unsupported', denied: 'blocked', entry: 'offline', cancelled: 'paused', ask: 'review',
    late: 'expired', 'max-turns': 'max-turns', rejected: 'declined', 'private detail': 'held',
  })) assert.equal(view({ code }).state, state);
  for (const code of ['denied', 'limits', 'budget', 'busy']) {
    const blocked = view({ code });
    assert.equal(blocked.state, 'blocked', code);
    assert.equal(blocked.sentence, 'This action is blocked.', code);
  }
  assert.deepEqual([view({ code: 'turn' }).state, view({ code: 'turn' }).sentence], ['held', 'That answer cannot be used.']);
  assert.match(view({ code: 'unknown', reason: 'clock' }).sentence, /clock went back/);
  assert.equal(view({ code: 'unknown', reason: 'private detail' }).sentence, 'The connection is unavailable.');
});

const rulesUrl = import.meta.resolve('../src/dacs/negotiation-buyer-rules.mjs');
const observer = 'data:text/javascript,' + encodeURIComponent(`
  import * as rules from '${rulesUrl}';
  export * from '${rulesUrl}';
  export const calls = [];
  function observe(name) {
    return input => {
      calls.push({ name, input: structuredClone(input) });
      return rules[name](input);
    };
  }
  export const answerSeller = observe('answerSeller');
  export const checkBuyerAnswer = observe('checkBuyerAnswer');
`);
const { calls } = await import(observer);
const hooks = registerHooks({
  resolve(name, context, next) {
    if (name === './negotiation-buyer-rules.mjs' && context.parentURL.endsWith('/negotiation-answer.mjs')) {
      return { shortCircuit: true, url: observer };
    }
    return next(name, context);
  },
});
const { answer, suggest, checkReview } = await import('../src/dacs/negotiation-answer.mjs');
hooks.deregister();

const revision = ({ talk, lifecycle }) => ({ talk: talk.revision, lifecycle: lifecycle?.revision ?? null });
const target = ({ lifecycle: { session } }) => ({ sequence: session.lastSequence, hash: session.lastMessageHash ?? null });
const confirm = (facts, choice) => ({ revision: revision(facts), confirmed: { ...target(facts), answer: choice } });
const counter = amount => ({ action: 'counter', amount });
const decline = reason => ({ action: 'decline', reason });
const proposal = amount => ({ rfqProposalVersion: '1', price: price(amount) });
const ok = value => ({ ok: true, value });
const refused = code => ({ ok: false, code });

function durable(facts, log, interrupt) {
  return {
    load(role, id) {
      assert.deepEqual([role, id], ['buyer', jobId]);
      return { status: 'ok', record: structuredClone(facts.talk) };
    },
    create() { assert.fail('the job already exists'); },
    compareAndSwap(role, id, expectedRevision, next) {
      assert.deepEqual([role, id], ['buyer', jobId]);
      if (expectedRevision !== facts.talk.revision) return { status: 'stale' };
      assert.equal(next.revision, expectedRevision + 1);
      const kind = next.buyerStopped ? 'stop' : next.reviewResult ? 'result' : next.review ? 'decision' : 'suggestion';
      if (interrupt === 'before ' + kind) throw Error('interrupted');
      facts.talk = structuredClone(next);
      log.push(kind);
      if (interrupt === 'after ' + kind) throw Error('interrupted');
      return { status: 'written', record: structuredClone(next) };
    },
  };
}

function worker(facts, interrupt) {
  const prior = structuredClone(facts.talk?.review);
  const log = [];
  const sends = [];
  const checks = [];
  const store = { talk: durable(facts, log, interrupt) };
  let idle = Promise.resolve();
  const host = {
    store,
    withJobLock(id, work) {
      const job = idle.then(() => work({ ...structuredClone(facts), talk: store.talk.load('buyer', id).record }));
      idle = job.then(() => {});
      return job;
    },
    async mayBuyerSign(id, revisions, kind, bytes, approval) {
      assert.deepEqual([id, revisions, approval], [jobId, revision(facts), facts.talk.review.approval]);
      const verdict = checkReview(facts);
      checks.push({ kind, bytes, verdict });
      return verdict.ok ? ok(signature) : verdict;
    },
    client: {
      sendOffer(id, value) { return send(id, 'offer', value); },
      sendCounter(id, value) { return send(id, 'counter', value); },
      sendAccept(id) { return send(id, 'accept'); },
      sendReject(id, reason) { return send(id, 'reject', reason); },
    },
  };
  async function send(id, kind, payload) {
    const { talk, lifecycle } = facts;
    if (log.length === 0) assert.deepEqual(talk.review, prior);
    else assert.equal(log.at(-1), 'decision');
    assert.deepEqual({ sequence: talk.review.sequence, hash: talk.review.hash }, target(facts));
    const { session: { lastSequence }, channelId } = lifecycle;
    const body = kind === 'accept' ? { acceptedSequence: lastSequence } :
      kind === 'reject' ? { reason: payload } : { price: payload.price };
    const draft = buildNegotiationMessage({
      canonicalChannelMessageVersion: '1', channelId, sender: buyer, sequence: lastSequence + 1,
      type: kind, sentAt: now, body: { rfqBodyVersion: '1', ...body },
      ...(lastSequence ? { refs: { repliesTo: lastSequence } } : {}),
    });
    const checked = await host.mayBuyerSign(id, revision(facts), kind, draft.signedBytes, talk.review.approval);
    assert.deepEqual(checked, ok(signature));
    sends.push({ id, kind, payload, body });
    return { status: 'ready', record: lifecycle };
  }
  return { host, log, sends, checks };
}

function assertCounts(expected) {
  assert.deepEqual(calls.map(({ name, input }) => [name, input.turnsLeft]), [
    ['answerSeller', expected], ['checkBuyerAnswer', expected], ['checkBuyerAnswer', expected],
  ]);
  const [choose, ...checks] = calls.map(call => call.input);
  for (const { answer: choice, source, ...input } of checks) {
    assert.ok(choice);
    assert.equal(source, 'rules');
    assert.deepEqual(input, choose);
  }
  calls.length = 0;
}

test('Last answer gives the rules and final check a turn for acceptance', async () => {
  const first = opened();
  const firstWorker = worker(first);
  await suggest(firstWorker.host, jobId, revision(first), counter('7.5'));
  assert.deepEqual(firstWorker.log, []);
  first.talk.suggestion = { ...target(first), candidate: counter('7.5') };
  calls.length = 0;
  assert.equal((await answer(firstWorker.host, jobId)).value.source, 'rules');
  assert.equal(Object.hasOwn(calls[0].input, 'suggestion'), false);
  assert.equal(calls[0].input.sellerPrice, null);
  assert.equal(calls[0].input.ourLastPrice, null);
  assert.deepEqual(firstWorker.sends, [{ id: jobId, kind: 'offer', payload: proposal('8'), body: { price: price('8') } }]);
  assertCounts(5);

  for (const [amount, left, expected, kind, payload] of [
    ['10', 1, counter('9.5'), 'counter', proposal('9.5')],
    ['9', 0, { action: 'accept', amount: '9', repliesTo: 6 }, 'accept', undefined],
    ['9.500000001', 0, decline('price'), 'reject', 'price'],
  ]) {
    const facts = offered(amount, left);
    const { host, sends } = worker(facts);
    assert.equal(view(facts).turnsLeft, left);
    assert.equal(view(facts).sentence, left ? 'Choose an answer.' : 'Accept or decline.');
    const { value } = await answer(host, jobId);
    assert.equal(value.source, 'rules');
    assert.deepEqual(value.answer, expected);
    assert.deepEqual(calls[0].input.ourLastPrice, price('8'));
    assert.deepEqual(calls[0].input.range, { lower: '7', upper: '11' });
    assert.deepEqual(calls[0].input.sellerMessage, { sequence: 6, price: price(amount) });
    assert.deepEqual(sends, [{ id: jobId, kind, payload, body: kind === 'counter' ? { price: price('9.5') } :
      kind === 'accept' ? { acceptedSequence: 6 } : { reason: 'price' } }]);
    assertCounts(left + 1);
  }
});

test('Asked answers bind the price talk, the displayed target and exact price before the key', async () => {
  const facts = offered('9', 0, 'ask');
  const { host, log, checks, sends } = worker(facts);
  assert.deepEqual(await answer(host, jobId), ok(null));
  const accept = { action: 'accept', amount: '9', repliesTo: 6 };
  const request = confirm(facts, accept);
  for (const [field, step] of [['lifecycle', -1], ['lifecycle', 1], ['talk', 1], ['talk', -9]]) {
    const stale = structuredClone(request);
    stale.revision[field] += step;
    assert.deepEqual(await answer(host, jobId, stale), refused('changed'));
  }
  for (const change of [{ sequence: 5 }, { hash: 'another' }, { answer: counter('8.5') },
    { answer: { ...accept, amount: '8' } }, { answer: { ...accept, repliesTo: 2 } }]) {
    const changed = { ...request, confirmed: { ...request.confirmed, ...change } };
    assert.deepEqual(await answer(host, jobId, changed), refused('turn'));
  }
  // The clock was saved after the question was shown. Another message is then a changed question.
  facts.talk.revision++;
  const other = { ...request, confirmed: { ...request.confirmed, hash: 'another' } };
  assert.deepEqual(await answer(host, jobId, other), refused('changed'));
  facts.now = facts.lifecycle.session.awaitingSince + facts.lifecycle.session.timeoutMs + 1;
  facts.end = facts.now + 1;
  assert.deepEqual(await answer(host, jobId, request), refused('expired'));
  Object.assign(facts, { now, end });
  assert.deepEqual([log, checks, sends], [[], [], []]);
  const decision = await answer(host, jobId, request);
  assert.equal(decision.value.source, 'person');
  assert.deepEqual(facts.talk.review.approval, request.confirmed);
  assert.deepEqual(await answer(host, jobId, request), decision);
  assert.deepEqual(await answer(host, jobId, { ...request, revision: revision(facts) }), decision);
  assert.equal(checks.length, 1);
  assert.equal(sends.length, 1);
  facts.talk.review.answer.amount = '8';
  assert.deepEqual(checkReview(facts), refused('turn'));

  const earlier = offered('9', 1, 'ask');
  const person = worker(earlier);
  const choice = await answer(person.host, jobId, confirm(earlier, counter('8.5')));
  assert.equal(choice.value.source, 'person');
  assert.deepEqual(person.sends[0].payload, proposal('8.5'));
  const first = opened('ask');
  const start = worker(first);
  assert.deepEqual(await answer(start.host, jobId, confirm(first, decline('price'))), refused('turn'));
  assert.deepEqual(await answer(start.host, jobId, confirm(first, { action: 'offer', amount: '9' })), refused('turn'));
  assert.equal(start.checks.length, 0);
  const offeredFirst = await answer(start.host, jobId, confirm(first, { action: 'offer', amount: '8' }));
  assert.equal(offeredFirst.value.source, 'person');
});

test('A confirmed counter requires a proposal turn at the final check', async () => {
  const facts = offered('10', 0, 'ask');
  const { host, sends, checks } = worker(facts);
  const request = confirm(facts, counter('8.5'));
  assert.deepEqual(await answer(host, jobId, request), refused('turn'));
  assert.deepEqual([checks, sends], [[], []]);
  facts.talk.review = { ...request.confirmed, source: 'person', approval: request.confirmed };
  assert.deepEqual(checkReview(facts), refused('turn'));
  assert.equal(calls.at(-1).input.turnsLeft, 1);
});

test('A suggestion needs a canonical positive amount and only rules mode saves it', async () => {
  for (const mode of ['ask', 'rules']) {
    const facts = offered('10', 1, mode);
    const { host, log } = worker(facts);
    const initial = revision(facts);
    for (const amount of ['', 'abc', '0', '01', '8.0', '8.0000000001', '1234567890123456789', 8]) {
      assert.deepEqual(await suggest(host, jobId, initial, counter(amount)), refused('turn'));
    }
    assert.deepEqual(log, []);
    assert.deepEqual(await suggest(host, jobId, initial, counter('8.1')), ok({
      ...view(facts), sentence: 'Your suggestion was noted.',
    }));
    assert.deepEqual(log, mode === 'ask' ? [] : ['suggestion']);
  }
});

test('rules save a suggestion only for the seller turn current inside the job lock', async () => {
  const facts = opened();
  propose(facts, '8');
  const { host, log, sends } = worker(facts);
  const seen = target(facts);
  const call = fields => suggest(host, jobId, revision(facts), counter('8.1'), fields);
  const pending = call({ target: seen });
  propose(facts, '9');
  assert.deepEqual(await pending, refused('stale'));
  const { sequence, hash } = target(facts);
  assert.deepEqual(await call({ sequence, target: { hash: seen.hash } }), refused('stale'));
  assert.deepEqual(await call({ sequence: seen.sequence, target: { hash } }), refused('stale'));
  assert.deepEqual([log, sends], [[], []]);
  assert.equal((await call({ sequence, target: { hash } })).ok, true);
  assert.deepEqual(facts.talk.suggestion, { sequence, hash, candidate: counter('8.1') });
  assert.deepEqual([log, sends], [['suggestion'], []]);
});

test('A suggestion projects only the requested buyer job', async () => {
  for (const change of [
    f => { f.talk = null; }, f => { f.talk.jobId = 'other'; }, f => { f.lifecycle.jobId = 'other'; },
    f => { f.lifecycle.session.jobId = 'other'; }, f => { f.talk.role = 'seller'; },
    f => { f.lifecycle.authority.buyer.identityBundle.presentedBy = seller; },
  ]) {
    for (const facts of [offered(), closedDeal()]) {
      const { host, log } = worker(facts);
      const initial = revision(facts);
      change(facts);
      assert.deepEqual(await suggest(host, jobId, initial, counter('8.1')), ok({
        state: 'held', sentence: 'Your suggestion was noted.', sellerPrice: null, turnsLeft: null, end: null,
      }));
      assert.equal((await answer(host, jobId)).ok, false);
      assert.deepEqual(log, []);
    }
  }
});

test('The review requires matching authority and the current seller proposal', async () => {
  for (const change of [
    l => { l.bindingHash = 'other'; }, l => { l.authority.verifiedListing.pin = { ...limits.listing, version: 4 }; },
    l => { l.session.pricing = { ...l.session.pricing, maxPct: 20 }; },
    l => {
      const entry = l.transcript.at(-1);
      rewrite(entry, message => {
        message.type = 'reject';
        message.body = { rfqBodyVersion: '1', reason: 'price' };
      });
      l.session.lastMessageHash = entry.messageHash;
    },
  ]) {
    const facts = offered('10', 2);
    propose(facts, '8.1');
    propose(facts, '10');
    change(facts.lifecycle);
    const { host, log, sends } = worker(facts);
    assert.deepEqual(await answer(host, jobId), refused('proof'));
    assert.deepEqual([log, sends], [[], []]);
  }
});

test('Same answer returns the entire prior projection and saves only the first eligible suggestion', async () => {
  const noted = ok({ state: 'ready', sellerPrice: '10', turnsLeft: 1, end, sentence: 'Your suggestion was noted.' });
  for (const [choice, source, expected] of [
    [counter('8.5'), 'suggestion', counter('8.5')],
    [counter('9.500000001'), 'rules', counter('9.5')],
    [{ action: 'accept' }, 'rules', counter('9.5')],
    [{ action: 'decline' }, 'suggestion', decline('unspecified')],
    [decline('quantity'), 'suggestion', decline('quantity')],
  ]) {
    const facts = offered();
    const { host, log } = worker(facts);
    const before = view(facts);
    const initial = revision(facts);
    for (const stale of [{ ...initial, talk: 0 }, { ...initial, lifecycle: 0 }]) {
      assert.deepEqual(await suggest(host, jobId, stale, counter('7.1')), noted);
    }
    assert.deepEqual(log, []);
    assert.deepEqual(await suggest(host, jobId, initial, choice), noted);
    assert.deepEqual(await suggest(host, jobId, initial, counter('7.2')), noted);
    assert.deepEqual(await suggest(host, jobId, revision(facts), counter('7.3')), noted);
    calls.length = 0;
    await answer(host, jobId);
    assert.deepEqual(view(facts), before);
    assert.deepEqual(await suggest(host, jobId, revision(facts), counter('7.4')), noted);
    assert.deepEqual(log, ['suggestion', 'decision', 'result']);
    assert.equal(facts.talk.review.source, source);
    assert.deepEqual(facts.talk.review.answer, expected);
    assert.equal(facts.talk.suggestion, null);
    for (const { input } of calls.slice(1)) {
      assert.ok(!Object.hasOwn(input, 'suggestion'));
      assert.deepEqual(input.answer, expected);
      assert.equal(input.source, source);
    }
    assert.equal(calls.length, 3);
  }
  const last = offered('10', 0);
  const final = worker(last);
  await suggest(final.host, jobId, revision(last), counter('8.5'));
  const fallback = await answer(final.host, jobId);
  assert.equal(fallback.value.source, 'rules');
  assert.deepEqual(fallback.value.answer, decline('price'));
  const facts = offered('9', 0);
  const { host } = worker(facts);
  await suggest(host, jobId, revision(facts), { action: 'accept' });
  assert.equal((await answer(host, jobId)).value.source, 'suggestion');
  assert.deepEqual(facts.talk.review.answer, { action: 'accept', amount: '9', repliesTo: 6 });
});

test('The job lock orders competing suggestions and the worker decision', async () => {
  for (const workerFirst of [true, false]) {
    const facts = offered();
    const { host, sends, log } = worker(facts);
    const post = amount => suggest(host, jobId, revision(facts), counter(amount));
    const decide = () => answer(host, jobId);
    const [a, b, c] = await Promise.all(workerFirst ? [decide(), post('8.3'), post('8.1')] :
      [post('8.3'), post('8.1'), decide()]);
    assert.deepEqual(workerFirst ? c : a, b);
    assert.equal(b.value.sentence, 'Your suggestion was noted.');
    assert.equal(facts.talk.review.source, workerFirst ? 'rules' : 'suggestion');
    assert.deepEqual(sends[0].payload, proposal(workerFirst ? '9.5' : '8.3'));
    assert.deepEqual(log, workerFirst ? ['decision', 'result'] : ['suggestion', 'decision', 'result']);
    assert.equal(sends.length, 1);
  }
});

test('A second start uses only durable suggestions and decisions at each write boundary', async () => {
  for (const boundary of ['before suggestion', 'after suggestion', 'before decision', 'after decision']) {
    const facts = offered();
    const first = worker(facts, boundary);
    const noted = await suggest(first.host, jobId, revision(facts), counter('8.4'));
    if (boundary.endsWith('decision')) {
      assert.equal(noted.ok, true);
      assert.deepEqual(await answer(first.host, jobId), refused('store'));
    } else assert.deepEqual(noted, refused('store'));
    assert.deepEqual(first.checks, []);
    assert.deepEqual(first.sends, []);
    const saved = structuredClone(facts);
    const second = worker(saved);
    const decided = boundary === 'after decision';
    const used = boundary !== 'before suggestion';
    const resumed = await answer(second.host, jobId);
    assert.equal(resumed.value.source, used ? 'suggestion' : 'rules');
    assert.deepEqual(saved.talk.review.answer, counter(used ? '8.4' : '9.5'));
    assert.equal(second.sends.length, 1);
    assert.deepEqual(second.sends[0].payload, proposal(used ? '8.4' : '9.5'));
    assert.deepEqual(second.log, decided ? ['result'] : ['decision', 'result']);
    assert.deepEqual(await answer(second.host, jobId), resumed);
    assert.equal(second.sends.length, 1);
    if (decided) assert.deepEqual(saved.talk, { ...facts.talk, revision: facts.talk.revision + 1, reviewResult: 'ready' });
  }
});

test('A saved decision waits for permission and leaves reservations to the lifecycle', async () => {
  const facts = offered('9', 0, 'ask');
  const request = confirm(facts, { action: 'accept', amount: '9', repliesTo: 6 });
  assert.deepEqual(await answer(worker(facts, 'after decision').host, jobId, request), refused('store'));
  for (const change of [
    f => { f.talk.paused = true; }, f => { f.talk.stop = {}; }, f => { f.now = end + 1; },
    f => { f.bothChecksPassed = false; }, f => { f.talk.review.answer.amount = '8'; },
    f => { f.lifecycle.draft = { type: 'accept', sequence: 7 }; },
    f => { f.lifecycle.outbox.push({ state: 'pending' }); },
    f => { f.lifecycle.numberGiven = 7; f.lifecycle.outbox.push({ state: 'rejected' }); },
  ]) {
    const saved = structuredClone(facts);
    change(saved);
    const resumed = worker(saved);
    const result = await answer(resumed.host, jobId, request);
    assert.ok(!result.ok || result.value === null);
    assert.deepEqual([resumed.log, resumed.sends, resumed.checks], [[], [], []]);
  }
  const resumed = worker(facts);
  const decision = await answer(resumed.host, jobId, request);
  assert.deepEqual(decision, ok(facts.talk.review));
  assert.deepEqual(await answer(worker(facts).host, jobId, request), decision);
  assert.deepEqual(resumed.sends.map(send => send.body), [{ acceptedSequence: 6 }]);
  assert.deepEqual(resumed.log, ['result']);
});

test('A rejected contradiction stays local and stops the live talk', async () => {
  for (const code of ['negotiation.number_conflict', 'negotiation.order_conflict']) {
    const facts = offered();
    const { host } = worker(facts);
    host.client.sendCounter = () => ({ status: 'rejected', code });
    assert.deepEqual(await answer(host, jobId), refused(code));
    assert.deepEqual(view(facts), {
      state: 'stopped', sellerPrice: '10', turnsLeft: 1, end, sentence: 'The talk stopped.',
    });
    assert.deepEqual(await answer(worker(facts).host, jobId), refused(code));
    assert.equal(checkReview(facts).ok, false);
  }
});

test('Lifecycle results replay on the same confirmation after a reload', async () => {
  for (const [result, code] of [
    [{ status: 'duplicate' }, null], [{ status: 'conflict' }, 'changed'],
    [{ status: 'rejected', code: 'negotiation.turn_last' }, 'turn'],
    [{ status: 'indeterminate' }, 'unconfirmed'], [undefined, 'unconfirmed'], ['throw', 'unconfirmed'],
  ]) {
    const facts = offered('10', 1, 'ask');
    const request = confirm(facts, counter('8.5'));
    const { host, log } = worker(facts);
    let attempts = 0;
    host.client.sendCounter = async () => {
      attempts++;
      if (result === 'throw') throw Error('send interrupted');
      return result;
    };
    const decision = await answer(host, jobId, request);
    assert.deepEqual(decision, code ? refused(code) : ok(facts.talk.review));
    if (code === 'turn') assert.deepEqual(checkReview(facts), refused('turn'));
    if (code === 'unconfirmed') {
      assert.equal(view(facts).state, 'unconfirmed');
      const later = structuredClone(facts);
      propose(later, '8.5');
      assert.equal(view(later).state, 'waiting');
    }
    assert.deepEqual(log, ['decision', 'result']);
    assert.equal(attempts, 1);
    const resumed = worker(structuredClone(facts));
    assert.deepEqual(await answer(resumed.host, jobId, request), decision);
    assert.deepEqual(await answer(resumed.host, jobId), decision);
    assert.deepEqual([resumed.sends, resumed.log], [[], []]);
  }
});

async function conflict(facts, request) {
  const run = worker(facts);
  const { client } = run.host;
  const send = client.sendCounter;
  client.sendCounter = () => ({ status: 'conflict' });
  assert.deepEqual(await answer(run.host, jobId, request), refused('changed'));
  assert.deepEqual(run.log, ['decision', 'result']);
  client.sendCounter = send;
  facts.lifecycle.revision++;
  return run;
}

function packet({ lifecycle }, index) {
  return { kind: 'turn', channelId: lifecycle.channelId, sender: buyer, message: lifecycle.transcript.at(index).message };
}

test('Rules choose again on a reloaded turn with only earlier packets', async () => {
  const facts = offered();
  facts.lifecycle.outbox.push({ state: 'acknowledged', packet: packet(facts, 0) });
  const { host, log, sends } = await conflict(facts);
  const first = facts.talk.review.decisionId;
  facts.talk.limits.topPrice = '9';
  calls.length = 0;
  assert.deepEqual(await answer(host, jobId), ok(facts.talk.review));
  assertCounts(2);
  assert.notEqual(facts.talk.review.decisionId, first);
  assert.deepEqual(sends.map(send => send.payload), [proposal('9')]);
  assert.deepEqual(log, ['decision', 'result', 'decision', 'result']);
});

test('An asked retry uses only confirmation for the reloaded revisions', async () => {
  const facts = offered('10', 1, 'ask');
  const old = confirm(facts, counter('8.5'));
  const { host, sends, checks } = await conflict(facts, old);
  assert.deepEqual(await answer(host, jobId, old), refused('changed'));
  assert.deepEqual(await answer(host, jobId), refused('changed'));
  assert.deepEqual(await answer(host, jobId, confirm(facts, counter('9.6'))), refused('turn'));
  assert.equal(checks.length, 0);
  const fresh = confirm(facts, counter('9'));
  assert.deepEqual(await answer(host, jobId, fresh), ok(facts.talk.review));
  assert.deepEqual(facts.talk.review.approval, fresh.confirmed);
  assert.deepEqual(await answer(host, jobId, old), refused('changed'));
  assert.deepEqual(sends.map(send => send.payload), [proposal('9')]);
});

test('A draft keeps a conflicted turn with the lifecycle', async () => {
  const facts = offered();
  const { host, sends, checks } = await conflict(facts);
  facts.lifecycle.draft = { type: 'counter', sequence: 7 };
  assert.deepEqual(await answer(host, jobId), refused('changed'));
  assert.deepEqual([sends, checks], [[], []]);
});

test('A given or uncertain number keeps a conflicted turn with the lifecycle', async () => {
  const facts = offered();
  const { host, sends, checks } = await conflict(facts);
  for (const number of [7, undefined, null, -1, 1.5]) {
    facts.lifecycle.numberGiven = number;
    assert.deepEqual(await answer(host, jobId), refused('changed'));
  }
  assert.deepEqual([sends, checks], [[], []]);
});

test('A rejected or unreadable outbox packet holds the conflicted turn', async () => {
  const facts = offered();
  const { host, sends, checks } = await conflict(facts);
  const reserved = structuredClone(facts);
  propose(reserved, '9.5');
  for (const entry of [packet(reserved, -1), {}]) {
    facts.lifecycle.outbox = [{ state: 'rejected', packet: entry }];
    assert.deepEqual(await answer(host, jobId), refused('changed'));
  }
  assert.deepEqual([sends, checks], [[], []]);
});

test('A stop or changed permission takes effect between conflict and retry', async () => {
  const facts = offered();
  await conflict(facts);
  for (const change of [
    f => { f.talk.stop = {}; }, f => { f.now = end + 1; }, f => { f.bothChecksPassed = false; },
    f => { f.talk.channelId = 'other'; }, f => { f.lifecycle.session.expectedSender = seller; },
    f => { f.lifecycle.session.lastMessageHash = 'other'; },
  ]) {
    const saved = structuredClone(facts);
    change(saved);
    const { host, sends, checks, log } = worker(saved);
    await answer(host, jobId);
    assert.deepEqual([sends, checks, log], [[], [], []]);
  }
});

test('Concurrent retries share one decision and one send', async () => {
  const facts = offered();
  const { host, sends, checks, log } = await conflict(facts);
  const results = await Promise.all([answer(host, jobId), answer(host, jobId)]);
  assert.deepEqual(results, [ok(facts.talk.review), ok(facts.talk.review)]);
  assert.deepEqual([sends.length, checks.length], [1, 1]);
  assert.deepEqual(log, ['decision', 'result', 'decision', 'result']);
});

test('A restarted worker rechecks the chosen suggestion after conflict', async () => {
  const facts = offered();
  await suggest(worker(facts).host, jobId, revision(facts), counter('8.4'));
  await conflict(facts);
  const saved = structuredClone(facts);
  const { host, sends } = worker(saved);
  assert.deepEqual(await answer(host, jobId), ok(saved.talk.review));
  assert.equal(saved.talk.review.source, 'suggestion');
  assert.deepEqual(sends.map(send => send.payload), [proposal('8.4')]);
});

test('A late worker result leaves the reloaded decision to its own worker', async () => {
  const facts = offered();
  const { host } = worker(facts);
  const started = Promise.withResolvers();
  const delayed = Promise.withResolvers();
  host.client.sendCounter = () => { started.resolve(); return delayed.promise; };
  const earlier = answer(host, jobId);
  await started.promise;
  facts.talk.reviewResult = 'changed';
  facts.talk.revision++;
  const next = worker(facts);
  const send = next.host.client.sendCounter;
  next.host.client.sendCounter = async (...args) => {
    delayed.resolve({ status: 'rejected' });
    await earlier;
    return send(...args);
  };
  assert.deepEqual(await answer(next.host, jobId), ok(facts.talk.review));
  assert.deepEqual(await earlier, refused('changed'));
  assert.equal(facts.talk.reviewResult, 'ready');
  assert.equal(next.sends.length, 1);
});

test('Concurrent answers share a send and reload under the lock after the wait', async () => {
  const facts = opened();
  const { host, log } = worker(facts);
  let attempts = 0;
  host.client.sendOffer = async () => {
    attempts++;
    await host.withJobLock(jobId, () => { facts.talk.paused = true; facts.talk.revision++; });
    return { status: 'conflict' };
  };
  const decisions = await Promise.all([answer(host, jobId), answer(host, jobId)]);
  assert.equal(attempts, 1);
  assert.deepEqual(decisions, [refused('changed'), refused('changed')]);
  assert.deepEqual(log, ['decision', 'result']);
  assert.equal(facts.talk.paused, true);
});

test('Only a clear open buyer turn with fresh authority reaches the lifecycle', async () => {
  for (const change of [
    f => { f.talk.paused = true; }, f => { f.talk.stop = {}; }, f => { f.talk.heldPeerAbort = true; },
    f => { f.talk.terminalCause = 'failure'; }, f => { f.lifecycle.session.status = 'accepted'; },
    f => { f.lifecycle.session.expectedSender = seller; }, f => { f.lifecycle.draft = {}; },
    f => { f.lifecycle.outbox.push({ state: 'indeterminate' }); }, f => { f.stopped = true; },
    f => { f.unclearMessage = true; }, f => { f.limitsUnchanged = false; }, f => { f.sellerOnOwnList = false; },
    f => { f.bothChecksPassed = false; }, f => { f.now = end + 1; }, f => { f.talk.limits.until = now - 1; },
    f => { f.lifecycle.session.standingProposal.price.amount = '8'; },
    f => { f.lifecycle.transcript.at(-1).messageHash = 'other'; },
  ]) {
    const facts = offered();
    change(facts);
    const { host, log, checks, sends } = worker(facts);
    const result = await answer(host, jobId);
    assert.ok(!result.ok || result.value === null);
    assert.deepEqual([log, checks, sends], [facts.stopped ? ['stop'] : [], [], []]);
    if (facts.stopped) assert.equal(facts.talk.buyerStopped, true);
  }
  const facts = offered();
  const { host, log } = worker(facts);
  for (const field of ['withJobLock', 'store', 'client', 'mayBuyerSign']) {
    assert.deepEqual(await answer({ ...host, [field]: null }, jobId), refused('runtime'));
  }
  for (const malformed of [null, { action: 'offer' }, { action: 'counter' }, { action: 'accept', amount: '9' },
    { action: 'decline', reason: 'private' }, { action: 'stop' }]) {
    assert.deepEqual(await suggest(host, jobId, revision(facts), malformed), refused('turn'));
  }
  assert.deepEqual(log, []);
});
