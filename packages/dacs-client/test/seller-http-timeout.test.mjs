import test from 'node:test';
import assert from 'node:assert/strict';
import { createSellerAgentClient, SellerClientConfigError, SellerUnavailableError, sellerFailureAttempt } from '../src/dacs/seller-http.mjs';

const SELLER_URL = 'http://127.0.0.1:9';
const MESSAGE = 'timeoutMs must be an integer from 1 to 2147483647';
const INVALID = [0, -1, 1.5, 2_147_483_648, 2 ** 32 + 1, Number.NaN];

function world() {
  const calls = { fetch: 0, sign: 0 };
  const fetchImpl = async () => {
    calls.fetch += 1;
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const authentication = {
    request: async () => { calls.sign += 1; return { header: 'test', payload: {} }; },
    verifyResponse() {},
  };
  return { calls, fetchImpl, authentication };
}

const invoke = (client, method) => method === 'commit' ? client.commit('job') : client.submitPayment({ jobId: 'job' });
const label = (timeoutMs) => Number.isNaN(timeoutMs) ? 'NaN' : String(timeoutMs);

for (const timeoutMs of INVALID) for (const method of ['submitPayment', 'commit']) {
  test(`${method} rejects timeoutMs ${label(timeoutMs)} before signing or fetch`, async () => {
    const { calls, fetchImpl, authentication } = world();
    const client = createSellerAgentClient({ url: SELLER_URL, timeoutMs, fetchImpl, authentication });
    await assert.rejects(invoke(client, method), (error) => {
      assert.ok(error instanceof SellerClientConfigError);
      assert.equal(error instanceof SellerUnavailableError, false);
      assert.equal(error.name, 'SellerClientConfigError');
      assert.equal(error.code, 'seller_client_configuration_invalid');
      assert.equal(error.message, MESSAGE);
      assert.equal(error.failureDispatched, false);
      assert.equal(error.dispatched, false);
      assert.deepEqual(sellerFailureAttempt(error), { causeCode: undefined, dispatched: false });
      return true;
    });
    assert.equal(client.failureDispatched, false);
    assert.equal(client.failureCause, undefined);
    assert.equal(calls.fetch, 0);
    assert.equal(calls.sign, 0);
  });
}

for (const timeoutMs of [1, 2_147_483_647]) for (const method of ['submitPayment', 'commit']) {
  test(`${method} sends a timeoutMs of ${timeoutMs}`, async () => {
    const { calls, fetchImpl, authentication } = world();
    const client = createSellerAgentClient({ url: SELLER_URL, timeoutMs, fetchImpl, authentication });
    assert.deepEqual(await invoke(client, method), {});
    assert.equal(calls.fetch, 1);
    assert.equal(calls.sign, 1);
    assert.equal(client.failureDispatched, undefined);
  });
}
