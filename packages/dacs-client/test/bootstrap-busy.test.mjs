import test from 'node:test';
import assert from 'node:assert/strict';
import { createSellerSessionCommandClient } from '../src/dacs/seller-session-command-client.mjs';
import { untilStartFree } from '../src/dacs/seller-start-wait.mjs';
import { world, waitingPurchase } from './helpers/wire-client-fixture.mjs';

test('a busy bootstrap waits for Check status, even at the deadline, without finishing or reporting payment', async () => {
  let time = 0, sends = 0;
  const answer = { status: 429, headers: { 'retry-after': '37' }, body: Buffer.from('{}') };
  const client = createSellerSessionCommandClient({ endpoint: 'https://seller.example.invalid', seller: 'seller', now: () => time,
    waitOnBusy: true, assertNotStopped() {}, admission: { binding: {}, currentLocal: () => ({}) },
    connector: { send: async request => {
      assert.equal(request.path, '/dacs/v1/sessions/bootstrap');
      if (++sends === 2) time = 480_000;
      return answer;
    } },
    requestRecords: { start: () => ({ text: '{}', finish: assert.fail }) } });
  const ask = () => client.bootstrap({ body: { requestId: 'TEST-bootstrap' } });
  const check = () => untilStartFree(ask, () => time, 0, assert.fail);
  const waiting = { code: 'seller_start_waiting', httpStatus: 202 };
  await assert.rejects(check(), { ...waiting, message: /37 seconds.*Check status/ });
  assert.equal(sends, 1);
  answer.headers = {};
  answer.body = Buffer.from('{"nextStartFreeInMs":1250}');
  await assert.rejects(check(), { ...waiting, message: /2 seconds.*Check status/ });
  assert.equal(sends, 2);
  answer.headers = { 'retry-after': 'untrusted text' };
  answer.body = Buffer.from('not JSON');
  await assert.rejects(ask(), error => {
    assert.equal(error.code, waiting.code);
    assert.doesNotMatch(error.message, /untrusted|seconds|not JSON/);
    return true;
  });
});

test('an ordinary delegated order still needs an authenticated bootstrap answer', async t => {
  const w = await world(t), sent = [];
  t.mock.method(Date, 'now', () => w.state.time);
  const p = await waitingPurchase(t, w, async (_url, init) => {
    sent.push(init.body);
    return new Response('{}', { status: 429 });
  });
  const { delegation } = await p.service.identityRequest(p.get(), w.buyer.address);
  const signature = w.buyer.sign(Buffer.from(delegation.message)).toString('base64url');
  await assert.rejects(p.service.agreementDelegation(p.get(), signature), { code: 'seller_session_answer_invalid' });
  assert.equal(sent.length, 1);
  assert.equal(p.get().status, 'agreement_pending');
});

test('a later explicit check can finish the same request with a signed answer', async t => {
  const { signSessionAnswer } = await import('../../dacs-seller/src/dacs/seller-session-answer.mjs');
  const w = await world(t), now = () => w.state.time, sent = [];
  const body = { requestId: 'TEST-manual', scope: { buyer: w.buyer.claim, jobId: w.job.jobId } };
  let finished = 0;
  const client = createSellerSessionCommandClient({ endpoint: w.publicEndpoint, seller: w.seller.claim, now,
    waitOnBusy: true, assertNotStopped() {}, admission: w.admission,
    requestRecords: { start: () => ({ text: JSON.stringify(body), check() {}, finish() { finished++; } }) },
    connector: { async send(request) {
      request.beforeTransmit();
      sent.push(request.body);
      if (sent.length === 1) return { status: 429, headers: {}, body: Buffer.from('{}') };
      const bodyBytes = Buffer.from('{}');
      const proof = await signSessionAnswer({ wire: { signer: w.seller, readSigner: () => w.seller }, publicEndpoint: w.publicEndpoint,
        path: request.path, requestId: body.requestId, requestBytes: request.body, status: 200, bodyBytes, ...body.scope, now });
      return { status: 200, headers: { 'x-dacs-session-answer': proof }, body: bodyBytes };
    } } });
  const check = () => untilStartFree(() => client.bootstrap({ body }), now, now(), assert.fail);
  await assert.rejects(check(), { code: 'seller_start_waiting' });
  assert.deepEqual([sent.length, finished], [1, 0]);
  const answer = await check();
  assert.equal(answer.status, 200);
  answer.finish();
  assert.deepEqual([sent.length, finished], [2, 1]);
  assert.deepEqual(sent[0], sent[1]);
});
