import test from 'node:test';
import assert from 'node:assert/strict';
import timers from 'node:timers/promises';
import { syncBuiltinESMExports } from 'node:module';
import { createSellerSessionCommandClient } from '../src/dacs/seller-session-command-client.mjs';
import { checkStartHint, untilStartFree } from '../src/dacs/seller-start-wait.mjs';
import { startHttpsSeller } from './helpers/seller-https-rig.mjs';

const waiting = { code: 'seller_start_waiting', httpStatus: 202 };
const endpoint = 'https://seller.example.invalid';

test('only an unsigned bootstrap rate limit asks the caller to wait and leaves its attempt unresolved', async () => {
  const answer = { status: 429, headers: {}, body: new Uint8Array() };
  const clientFor = partyCheck => createSellerSessionCommandClient({ partyCheck, endpoint, seller: 'seller', now: Date.now, assertNotStopped() {},
    connector: { send: async () => answer }, admission: { binding: {}, currentLocal: () => ({}) },
    requestRecords: { start: () => ({ text: '{}', finish: assert.fail }) } });
  const client = clientFor('two-sided');
  const send = (method, peer = client) => peer[method]({ body: { requestId: 'TEST-request' } });
  await assert.rejects(send('bootstrap', clientFor()), { code: 'seller_session_answer_invalid' });
  await assert.rejects(send('bootstrap'), { ...waiting, message: /Nothing was paid.*only signed its request to start/ });
  for (const method of ['begin', 'identity']) await assert.rejects(send(method), { code: 'seller_session_answer_invalid' });
  answer.headers['x-dacs-session-answer'] = 'invalid';
  await assert.rejects(send('bootstrap'), { code: 'seller_session_answer_invalid' });
  answer.headers = {};
  answer.status = 503;
  await assert.rejects(send('bootstrap'), { code: 'seller_session_answer_invalid' });
});

test('each call waits up to five times and stops at the deadline or on an unrelated error', async (t) => {
  let now = 0, asks = 0, step = 10_000;
  const timer = t.mock.method(timers, 'setTimeout', async (ms) => { assert.equal(ms, 10_000); now += step; });
  syncBuiltinESMExports();
  t.after(() => { timer.mock.restore(); syncBuiltinESMExports(); });
  const ask = () => { if (++asks !== 9) throw waiting; return 'ready'; };
  const attempt = () => untilStartFree(ask, () => now, 0, () => 'expired');
  await assert.rejects(attempt(), waiting);
  assert.deepEqual([now, asks], [50_000, 6]);
  assert.equal(await attempt(), 'ready');
  assert.deepEqual([now, asks], [70_000, 9]);
  step = 410_000;
  assert.equal(await attempt(), 'expired');
  assert.equal(asks, 10);
  now = 479_999;
  await assert.rejects(untilStartFree(() => { throw new Error('unknown'); }, () => now, 0, assert.fail), /unknown/);
  assert.equal(await untilStartFree(() => { now++; throw waiting; }, () => now, 0, () => now), 480_000);
});

test('a start can finish in the last millisecond before its deadline', async () => {
  let time = 0;
  const ask = async () => { time = 479_999; return 'ready'; };
  assert.equal(await untilStartFree(ask, () => time, 0, assert.fail), 'ready');
});

test('a successful reply at the deadline ends the start once', async () => {
  let time = 479_999, ends = 0;
  const ask = async () => { time++; return 'ready'; };
  const expire = () => { ends++; return 'expired'; };
  assert.equal(await untilStartFree(ask, () => time, 0, expire), 'expired');
  assert.equal(ends, 1);
});

test('a resumed start already at its deadline sends no request', async () => {
  const ask = async () => assert.fail('sent a request at the deadline');
  assert.equal(await untilStartFree(ask, () => 480_000, 0, () => 'expired'), 'expired');
});

test('only a bounded long wait from a successful status response defers a start', async (t) => {
  const busy = (_req, res) => res.end('{"nextStartFreeInMs":1140000}');
  const ordinary = await startHttpsSeller(t, busy);
  assert.equal(await checkStartHint(ordinary.connector, ordinary.origin), undefined);
  assert.deepEqual(ordinary.seen.requests, []);
  const rig = await startHttpsSeller(t, busy, { startHint: true });
  await assert.rejects(checkStartHint(rig.connector, rig.origin), waiting);
  assert.deepEqual(rig.seen.requests.map(({ method, path }) => [method, path]), [['GET', '/status']]);
  const hints = [undefined, -1, 0, 480_000, 480_000.1, '1140000', 9_999_999];
  for (const reply of [[404, '{}'], [500, '{"nextStartFreeInMs":1140000}'], [200, '{'], null,
    ...hints.map((ms) => [200, JSON.stringify({ nextStartFreeInMs: ms })])]) {
    const send = t.mock.fn(async () => {
      if (!reply) throw new Error('offline');
      return { status: reply[0], body: new TextEncoder().encode(reply[1]) };
    });
    await checkStartHint({ send }, endpoint);
    assert.equal(send.mock.callCount(), 1);
  }
});
