// How long a payment command waits for its payment's own answer, on the payment dispatch alone: the route is a stand-in that reserves
// its request and ends when the test says so, and the time is the test's own.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setImmediate as turn } from 'node:timers/promises';
import { createPaymentDispatch, PAYMENT_ANSWER_WAIT_MS, PAYMENT_IN_PROGRESS, SELLER_BACKGROUND_PAYMENTS_MAX } from '../src/dacs/seller-payment-dispatch.mjs';

const REQUEST_LIFE_MS = 30_000, OWN_ANSWER = { status: 'settled' };
const write = (answer, status, value) => { answer.writeHead(status); answer.end(JSON.stringify(value)); };

// `pay(jobId, lifeMs)` dispatches one payment whose request still has `lifeMs` to live, and returns `{ answer(), finish() }`: the answer
// its command got so far, or null, and the end of the payment's work.
function dispatchWorld(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const ends = new Map();
  const dispatch = createPaymentDispatch({ now: Date.now, trackWork: (start) => start(), uncertain: {},
    agent: { retainsPaymentWork: () => assert.fail('TEST no command meets another one\'s payment'), retainsPaymentClaim: () => assert.fail('TEST no command meets another one\'s payment') },
    runRoute: async (answer, { body, lifeMs, onOpened, onReserved }) => {
      const request = { jobId: body.jobId, expiresAt: Date.now() + lifeMs };
      onOpened(request);
      onReserved(request);
      await new Promise((resolve) => { ends.set(body.jobId, resolve); });
      write(answer, 200, OWN_ANSWER);
    },
    send: async (answer, status, value) => write(answer, status, value) });
  const pay = (jobId, lifeMs = REQUEST_LIFE_MS) => {
    let got = null;
    void dispatch({ body: { jobId, txHash: '1'.repeat(64), payerPayingKey: `did:demos:agent:${'2'.repeat(64)}` }, lifeMs, onOpened: () => {} })
      .then((answer) => { got = [answer.status, JSON.parse(answer.text)]; });
    return { answer: () => got, finish: async () => { ends.get(jobId)(); await turn(); } };
  };
  const pass = async (ms) => { t.mock.timers.tick(ms); await turn(); };
  return { pay, pass };
}

test('a payment command waits ten seconds for its payment, and never longer than half of what its request has left', async (t) => {
  const w = dispatchWorld(t);
  assert.equal(PAYMENT_ANSWER_WAIT_MS, 10_000);
  for (const [jobId, lifeMs, waitMs] of [['TEST-long', REQUEST_LIFE_MS, PAYMENT_ANSWER_WAIT_MS], ['TEST-short', 8_000, 4_000]]) {
    const payment = w.pay(jobId, lifeMs);
    await w.pass(waitMs - 1);
    assert.equal(payment.answer(), null, `${jobId} is still waiting`);
    await w.pass(1);
    assert.deepEqual(payment.answer(), [200, PAYMENT_IN_PROGRESS], jobId);
    await payment.finish();
  }
  const quick = w.pay('TEST-quick');
  await quick.finish();
  assert.deepEqual(quick.answer(), [200, OWN_ANSWER], 'a payment that ends in time is answered at once');
});

test('one payment more than a host lets go on in the background keeps its command waiting for its own answer', async (t) => {
  const w = dispatchWorld(t), background = [];
  for (let at = 0; at < SELLER_BACKGROUND_PAYMENTS_MAX; at++) background.push(w.pay(`TEST-${at}`));
  await w.pass(PAYMENT_ANSWER_WAIT_MS);
  for (const payment of background) assert.deepEqual(payment.answer(), [200, PAYMENT_IN_PROGRESS]);
  const next = w.pay('TEST-next');
  await w.pass(PAYMENT_ANSWER_WAIT_MS);
  assert.equal(next.answer(), null, 'its command waits');
  await next.finish();
  assert.deepEqual(next.answer(), [200, OWN_ANSWER]);
  // One that ended leaves its place to another.
  await background[0].finish();
  const later = w.pay('TEST-later');
  await w.pass(PAYMENT_ANSWER_WAIT_MS);
  assert.deepEqual(later.answer(), [200, PAYMENT_IN_PROGRESS]);
  for (const payment of [...background.slice(1), later]) await payment.finish();
});

test('a finished payment whose sources cannot be read again is answered in progress while stderr takes no line, and the line has only the code', async (t) => {
  const lines = [], ends = [];
  t.mock.method(fs, 'write', (fd, line, done) => { assert.equal(fd, 2); lines.push(line); ends.push(done); });
  const dispatch = createPaymentDispatch({ now: Date.now, trackWork: (start) => start(), uncertain: {}, agent: { retainsPaymentWork: () => false },
    runRoute: async (answer, { body, onOpened, onReserved }) => {
      const request = { jobId: body.jobId, expiresAt: Date.now() + REQUEST_LIFE_MS };
      onOpened(request);
      onReserved(request);
      write(answer, 503, { error: 'seller_source_unavailable', message: 'private-test-marker' });
    },
    send: async (answer, status, value) => write(answer, status, value) });
  const answer = await dispatch({ body: { jobId: 'TEST-unread', txHash: '1'.repeat(64), payerPayingKey: `did:demos:agent:${'2'.repeat(64)}` }, onOpened: () => {} });
  assert.deepEqual([answer.status, JSON.parse(answer.text)], [200, PAYMENT_IN_PROGRESS]);
  assert.deepEqual(lines, ["seller-payment: a payment's sources could not be read again: seller_source_unavailable\n"]);
  for (const done of ends) done();
});
