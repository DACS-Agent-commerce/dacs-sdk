// How long a payment command waits for its payment's own answer, on the payment dispatch alone: the route is a stand-in that reserves
// its request and ends when the test says so, and the time is the test's own.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setImmediate as turn } from 'node:timers/promises';
import { createPaymentDispatch, PAYMENT_ANSWER_WAIT_MS, PAYMENT_IN_PROGRESS, SELLER_BACKGROUND_PAYMENTS_MAX } from '../src/dacs/seller-payment-dispatch.mjs';

const REQUEST_LIFE_MS = 30_000, OWN_ANSWER = { status: 'settled' };
const write = (answer, status, value) => { answer.writeHead(status); answer.end(JSON.stringify(value)); };

// `pay(jobId, lifeMs)` dispatches one payment whose request still has `lifeMs` to live, and resolves once its work has started with `{ answer(), finish() }`: the answer
// its command got so far, or null, and the end of the payment's work.
import { deliverySaved, pendingDelivery } from '../src/dacs/payment-phase.mjs';
import { publicSignedCreatesFor } from '../src/dacs/public-signed-creates.mjs';
import { isFinalPaymentAnswer, isPendingPaymentAnswer } from '../src/dacs/seller-agent.mjs';

function dispatchWorld(t, saved = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const ends = new Map();
  const dispatch = createPaymentDispatch({ now: Date.now, trackWork: (start) => start(), uncertain: {}, stopped: () => false,
    agent: { durableSessionOf: () => saved.session, retainsPaymentWork: () => assert.fail('TEST no command meets another one\'s payment'), retainsPaymentClaim: () => assert.fail('TEST no command meets another one\'s payment') },
    runRoute: async (answer, { request, body, onOpened, onReserved }) => {
      onOpened(request);
      onReserved(request);
      saved.notify = () => resolveDelivery();
      let resolveDelivery;
      void new Promise((resolve) => { resolveDelivery = resolve; }).then(deliverySaved);
      await new Promise((resolve) => { ends.set(body.jobId, resolve); });
      write(answer, 200, OWN_ANSWER);
    },
    send: async (answer, status, value) => write(answer, status, value) });
  const pay = async (jobId, lifeMs = REQUEST_LIFE_MS) => {
    let got = null;
    void dispatch({ body: { jobId, txHash: '1'.repeat(64), payerPayingKey: `did:demos:agent:${'2'.repeat(64)}` }, request: { jobId, expiresAt: Date.now() + lifeMs }, onOpened: () => {} })
      .then((answer) => { got = [answer.status, JSON.parse(answer.text)]; });
    await turn();
    return { answer: () => got, finish: async () => { ends.get(jobId)(); await turn(); } };
  };
  const pass = async (ms) => { t.mock.timers.tick(ms); await turn(); };
  return { pay, pass };
}

test('a payment command waits ten seconds for its payment, and never longer than half of what its request has left', async (t) => {
  const w = dispatchWorld(t);
  assert.equal(PAYMENT_ANSWER_WAIT_MS, 10_000);
  for (const [jobId, lifeMs, waitMs] of [['TEST-long', REQUEST_LIFE_MS, PAYMENT_ANSWER_WAIT_MS], ['TEST-short', 8_000, 4_000]]) {
    const payment = await w.pay(jobId, lifeMs);
    await w.pass(waitMs - 1);
    assert.equal(payment.answer(), null, `${jobId} is still waiting`);
    await w.pass(1);
    assert.deepEqual(payment.answer(), [200, PAYMENT_IN_PROGRESS], jobId);
    await payment.finish();
  }
  const quick = await w.pay('TEST-quick');
  await quick.finish();
  assert.deepEqual(quick.answer(), [200, OWN_ANSWER], 'a payment that ends in time is answered at once');
});

test('one payment more than a host lets go on in the background keeps its command waiting for its own answer', async (t) => {
  const w = dispatchWorld(t), background = [];
  for (let at = 0; at < SELLER_BACKGROUND_PAYMENTS_MAX; at++) background.push(await w.pay(`TEST-${at}`));
  await w.pass(PAYMENT_ANSWER_WAIT_MS);
  for (const payment of background) assert.deepEqual(payment.answer(), [200, PAYMENT_IN_PROGRESS]);
  const next = await w.pay('TEST-next');
  await w.pass(PAYMENT_ANSWER_WAIT_MS);
  assert.equal(next.answer(), null, 'its command waits');
  await next.finish();
  assert.deepEqual(next.answer(), [200, OWN_ANSWER]);
  // One that ended leaves its place to another.
  await background[0].finish();
  const later = await w.pay('TEST-later');
  await w.pass(PAYMENT_ANSWER_WAIT_MS);
  assert.deepEqual(later.answer(), [200, PAYMENT_IN_PROGRESS]);
  for (const payment of [...background.slice(1), later]) await payment.finish();
});

test('a finished payment whose sources cannot be read again is answered in progress while stderr takes no line, and the line has only the code', async (t) => {
  const lines = [], ends = [];
  t.mock.method(fs, 'write', (fd, line, done) => { assert.equal(fd, 2); lines.push(line); ends.push(done); });
  const dispatch = createPaymentDispatch({ now: Date.now, trackWork: (start) => start(), uncertain: {}, stopped: () => false, agent: { retainsPaymentWork: () => false },
    runRoute: async (answer, { request, onOpened, onReserved }) => {
      onOpened(request);
      onReserved(request);
      write(answer, 503, { error: 'seller_source_unavailable', message: 'private-test-marker' });
    },
    send: async (answer, status, value) => write(answer, status, value) });
  const answer = await dispatch({ request: { jobId: 'TEST-unread', expiresAt: Date.now() + REQUEST_LIFE_MS }, body: { jobId: 'TEST-unread', txHash: '1'.repeat(64), payerPayingKey: `did:demos:agent:${'2'.repeat(64)}` }, onOpened: () => {} });
  assert.deepEqual([answer.status, JSON.parse(answer.text)], [200, PAYMENT_IN_PROGRESS]);
  assert.deepEqual(lines, ["seller-payment: a payment's sources could not be read again: seller_source_unavailable\n"]);
  for (const done of ends) done();
});

for (const deliveryEvidenceRequired of [false, true]) {
  test(`a saved delivery wakes the waiting payment command with publication ${deliveryEvidenceRequired}`, async (t) => {
    const saved = {}, w = dispatchWorld(t, saved), jobId = '01J8N4YV7YVYQ4DB7M8T000001';
    const payment = await w.pay(jobId);
    const logicalAddress = 'dacs4:deliverable:' + jobId, metadata = { logicalAddress, artifactKind: 'Deliverable' };
    const work = { deliveryFirst: true, deliveryEvidenceRequired, txHash: '1'.repeat(64), payerPayingKey: 'did:demos:agent:' + '2'.repeat(64),
      address: 'evidence', intake: { evidenceHash: 'hash', settlementId: 'settlement' } };
    saved.session = { nativeEvidenceWork: work, deliveryReady: { fulfilmentId: 'one', logicalAddress, contentHash: 'goods',
      anchorReceipt: { state: 'final' }, evidenceHash: 'delivery', deliveryBinding: {}, substrate: 'native', evidence: { private: true } } };
    saved.notify();
    await turn();
    assert.ok(payment.answer(), 'delivery wakes the pending command');
    const [status, answer] = payment.answer();
    assert.equal(status, 200);
    assert.deepEqual(Object.keys(answer).sort(), ['deliveredEvidencePending', 'evidenceAddress', 'evidenceHash', 'reason', 'status']);
    assert.equal(answer.reason, 'payment_evidence_pending');
    assert.equal(isFinalPaymentAnswer(answer), false);
    assert.equal(isPendingPaymentAnswer(answer), true);
    assert.equal(answer.deliveredEvidencePending.delivery.evidence, undefined);
    const signed = { content: { data: [null, { metadata }] } };
    const point = publicSignedCreatesFor({ retainedSignedCreate: () => signed });
    assert.deepEqual((await point(jobId, answer, '/dacs/v1/payments')).publicSignedCreates, { [logicalAddress]: signed });
    assert.equal(await publicSignedCreatesFor({ retainedSignedCreate: () => null })(jobId, answer, '/dacs/v1/payments'), answer);
    work.nativeReceipt = {};
    assert.equal(pendingDelivery(saved.session), null);
    await payment.finish();
  });
}

test('a saved delivery that lost its receipt is held as in progress and is never answered as ready', async () => {
  const { paymentProgress, savedPaymentOutcome } = await import('../src/dacs/seller-payment-dispatch.mjs');
  const body = { txHash: '1'.repeat(64), payerPayingKey: 'did:demos:agent:' + '2'.repeat(64) };
  const work = { deliveryFirst: true, ...body, address: 'evidence', intake: { evidenceHash: 'hash', settlementId: 'settlement' } };
  const whole = { fulfilmentId: 'one', logicalAddress: 'deliverable', contentHash: 'goods', anchorReceipt: { state: 'final' }, evidenceHash: 'delivery',
    deliveryBinding: {}, substrate: 'native' };
  const read = { ...work, nativeReceipt: { state: 'final' }, publicSignedProjectionJson: '{}' };
  const agentOf = (nativeEvidenceWork, deliveryReady) => ({ claim: 'seller', durableSessionOf: () => ({ nativeEvidenceWork, deliveryReady }) });
  assert.deepEqual(paymentProgress(agentOf(work, whole), 'job', body).deliveredEvidencePending.delivery.anchorReceipt, whole.anchorReceipt);
  assert.deepEqual(JSON.parse(savedPaymentOutcome(agentOf(read, whole), 'job').text).delivery.anchorReceipt, whole.anchorReceipt);
  for (const anchorReceipt of [undefined, null]) {
    assert.deepEqual(paymentProgress(agentOf(work, { ...whole, anchorReceipt }), 'job', body), PAYMENT_IN_PROGRESS);
    assert.equal(savedPaymentOutcome(agentOf(read, { ...whole, anchorReceipt }), 'job'), null);
  }
});

test('an early answer is the same with or without its signed CREATE, never with another one or another delivery', async () => {
  const { sameEarlyAnswer } = await import('../src/dacs/seller-payment-dispatch.mjs');
  const answer = { status: 'held', reason: 'payment_evidence_pending', deliveredEvidencePending: { settlementId: 'one' } };
  const withCreate = (create) => ({ ...answer, publicSignedCreates: { delivery: JSON.stringify(create) } });
  const saved = withCreate({ hash: 'a', content: { nonce: 1 } });
  for (const same of [saved, answer, withCreate({ content: { nonce: 1 }, hash: 'a' })]) {
    assert.equal(sameEarlyAnswer(saved, same), true);
    assert.equal(sameEarlyAnswer(same, saved), true);
  }
  for (const other of [withCreate({ hash: 'b', content: { nonce: 1 } }), { ...saved, deliveredEvidencePending: { settlementId: 'two' } },
    { ...answer, reason: 'payment_in_progress' }]) assert.equal(sameEarlyAnswer(saved, other), false);
});
