import test from 'node:test';
import assert from 'node:assert/strict';
import { cancelResponseBody, fetchBoundedJson, observeWithDeadline, OutboundError, RESPONSE_BYTE_LIMIT } from '../src/util/http.mjs';
import { createSellerHttpsClient } from '../src/dacs/seller-http.mjs';
import { startHttpsSeller, NO_TRANSMIT_GUARDS } from './helpers/seller-https-rig.mjs';
import { passiveNativeWorld, HASH } from './helpers/passive-native-world.mjs';

const JSON_HEADERS = { 'content-type': 'application/json' };
const never = () => new Promise(() => {});
const SETTLE_LIMIT_MS = 2000;
// Fails the test, instead of hanging it, when work does not settle on its own.
const settles = async work => {
  let timer;
  try {
    return await Promise.race([work, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('did not settle')), SETTLE_LIMIT_MS); })]);
  } finally { clearTimeout(timer); }
};
// A response whose body never yields and never finishes cancelling.
const stuckResponse = ({ status = 200, ok = true, headers = JSON_HEADERS } = {}) => ({
  status, ok, headers: new Headers(headers),
  body: { getReader: () => ({ read: never, cancel: never }), cancel: never },
});
const bounded = (fetchImpl, options = {}) => fetchBoundedJson('https://rpc.invalid/', { timeoutMs: 10000, maxBytes: 1024, fetchImpl, ...options });
const trackedStream = () => {
  const state = { cancelled: false };
  return { state, body: new ReadableStream({ pull() {}, cancel() { state.cancelled = true; } }) };
};

test('bounded fetch settles on caller abort when fetchImpl ignores abort', async () => {
  const controller = new AbortController();
  const request = bounded(never, { signal: controller.signal }), reason = new Error('caller stopped');
  controller.abort(reason);
  await assert.rejects(settles(request), error => error === reason);
});
test('bounded fetch settles on its deadline when fetchImpl ignores abort', async () => {
  await assert.rejects(settles(bounded(never, { timeoutMs: 1 })), { kind: 'timeout', message: 'request timed out' });
});
test('bounded fetch cancels the body of a response that arrives after abort', async () => {
  const controller = new AbortController(), { state, body } = trackedStream();
  let deliver;
  const request = bounded(() => new Promise(resolve => { deliver = resolve; }), { signal: controller.signal });
  controller.abort();
  await assert.rejects(settles(request), error => error === controller.signal.reason);
  deliver(new Response(body, { headers: JSON_HEADERS }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.cancelled, true);
});
test('bounded fetch leaves no unhandled rejection when fetchImpl fails after abort', async () => {
  const controller = new AbortController(), unhandled = [];
  const record = reason => unhandled.push(reason);
  process.on('unhandledRejection', record);
  try {
    let fail;
    const request = bounded(() => new Promise((_, reject) => { fail = reject; }), { signal: controller.signal });
    controller.abort();
    await assert.rejects(settles(request), error => error === controller.signal.reason);
    fail(new Error('late failure'));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(unhandled, []);
  } finally { process.off('unhandledRejection', record); }
});
test('bounded fetch settles on abort when the response body never yields and cancel never finishes', async () => {
  const controller = new AbortController();
  const request = bounded(async () => stuckResponse(), { signal: controller.signal });
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await assert.rejects(settles(request), error => error === controller.signal.reason);
});
test('bounded fetch reports not-found without waiting for the body to cancel', async () => {
  await assert.rejects(settles(bounded(async () => stuckResponse({ status: 404, ok: false }))), { kind: 'not-found' });
});
for (const [exit, response, expected] of [
  ['a redirect', { status: 302, ok: false }, { kind: 'invalid', message: 'unexpected redirect', status: 302 }],
  ['a failed status', { status: 500, ok: false }, { kind: 'unavailable', status: 500 }],
  ['another content type', { headers: { 'content-type': 'text/html' } }, { kind: 'invalid', message: 'upstream did not return JSON' }],
  ['a declared oversize', { headers: { ...JSON_HEADERS, 'content-length': '2048' } }, { kind: 'invalid', code: RESPONSE_BYTE_LIMIT }],
]) {
  test(`bounded fetch reports ${exit} without waiting for the body to cancel`, async () => {
    await assert.rejects(settles(bounded(async () => stuckResponse(response))), expected);
  });
}
for (const [label, body] of [['throws', { cancel() { throw new Error('TEST cancel'); } }], ['returns nothing', { cancel() {} }],
  ['is missing', {}], ['rejects', { cancel: async () => { throw new Error('TEST cancel'); } }]]) {
  test(`a response body whose cancel ${label} is dropped without an error, also after an abort`, async () => {
    const unhandled = [], record = reason => unhandled.push(reason);
    process.on('unhandledRejection', record);
    try {
      assert.equal(cancelResponseBody({ body }), undefined);
      const controller = new AbortController();
      let deliver;
      const request = bounded(() => new Promise(resolve => { deliver = resolve; }), { signal: controller.signal });
      controller.abort();
      await assert.rejects(settles(request), error => error === controller.signal.reason);
      deliver({ status: 200, ok: true, headers: new Headers(JSON_HEADERS), body });
      await new Promise(resolve => setImmediate(resolve));
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(unhandled, []);
    } finally { process.off('unhandledRejection', record); }
  });
}
test('a request or observation without a usable deadline is refused before it starts', async () => {
  for (const timeoutMs of [undefined, null, 0, -1, NaN, Infinity, 2 ** 31, '1000']) {
    await assert.rejects(bounded(() => assert.fail('a request was sent'), { timeoutMs }), error => error instanceof OutboundError && error.kind === 'invalid', String(timeoutMs));
    await assert.rejects(observeWithDeadline(() => assert.fail('a read was started'), { timeoutMs }), TypeError, String(timeoutMs));
  }
  await assert.rejects(observeWithDeadline(() => assert.fail('a read was started')), TypeError);
  await assert.rejects(bounded(() => assert.fail('a request was sent'), { timeoutMs: 1.5 }), { kind: 'invalid' });
  // A caller may pass what is left of a longer deadline, which is not a whole number.
  assert.equal(await observeWithDeadline(async () => 'TEST', { timeoutMs: 1000.5 }), 'TEST');
});
test('bounded fetch reports an oversized body without waiting for the body to cancel', async () => {
  const body = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(2048)); }, cancel: never });
  await assert.rejects(settles(bounded(async () => new Response(body, { headers: JSON_HEADERS }))), { kind: 'invalid' });
});

// The seller's signed-answer step is never reached: the server stalls before a complete answer exists.
const stallAuthentication = { request: async () => ({ header: 'TEST-header', payload: {}, transmitGuards: NO_TRANSMIT_GUARDS }), verifyResponse: async () => assert.fail('a stalled answer is never verified') };
test('seller client settles on its deadline when the server stalls headers or body', async (t) => {
  let stall = 'headers';
  const seller = await startHttpsSeller(t, (_req, res) => { if (stall === 'body') { res.writeHead(200, { ...JSON_HEADERS, 'content-length': 100 }); res.flushHeaders(); } });
  for (stall of ['headers', 'body']) {
    const client = createSellerHttpsClient({ publicEndpoint: seller.origin, authentication: stallAuthentication, connector: seller.connector, timeoutMs: 300 });
    await assert.rejects(settles(client.propose({})), { name: 'SellerUnavailableError', causeCode: 'timeout' }, stall);
    assert.equal(client.failureCause, 'timeout', stall);
  }
});
// The answer passes the byte limit and then never ends, so only the client can finish the exchange.
for (const [exit, answer] of [
  ['declared', res => { res.writeHead(200, { ...JSON_HEADERS, 'content-length': 64 * 1024 * 1024 }); res.flushHeaders(); }],
  ['streamed', res => { res.writeHead(200, JSON_HEADERS); res.write('x'.repeat(1024 * 1024)); }],
]) {
  test(`seller client refuses a ${exit} oversize answer without waiting for its end`, async t => {
    const seller = await startHttpsSeller(t, (_req, res) => answer(res));
    const client = createSellerHttpsClient({ publicEndpoint: seller.origin, authentication: stallAuthentication, connector: seller.connector, timeoutMs: 30_000 });
    await assert.rejects(settles(client.propose({})), { name: 'SellerUnavailableError', causeCode: 'oversized' });
    assert.equal(client.failureCause, 'oversized');
  });
}

for (const method of ['observePassiveTransfer', 'observeTransfer']) {
  test(`source close resolves and the fence is released after ${method} is aborted while fetch hangs`, async () => {
    let reachedTransaction;
    const reached = new Promise(resolve => { reachedTransaction = resolve; });
    const w = passiveNativeWorld({ onFetch: message => {
      if (message !== 'getTxByHash') return undefined;
      reachedTransaction();
      return never();
    } });
    await w.seed();
    const controller = new AbortController();
    const read = w.source.chainReader()[method](HASH, { signal: controller.signal });
    await settles(reached);
    controller.abort(new Error('caller stopped'));
    await assert.rejects(settles(read), { message: 'caller stopped' });
    await settles(w.source.close());
    assert.equal(w.held(), false);
  });
}
