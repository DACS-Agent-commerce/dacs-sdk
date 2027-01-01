import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mock } from 'node:test';
import { installPurchaseAdmissionHook, loadAdmissionDouble } from '../../packages/dacs-client/test/helpers/purchase-admission-hook.mjs';

const mode = process.env.DACS_TEST_ADMISSION;
const epoch = Number(process.env.DACS_TEST_EPOCH);
const endpoint = new URL(process.env.DACS_TEST_RPC);
assert.equal(endpoint.hostname, '127.0.0.1');
assert.equal(endpoint.protocol, 'https:');
assert.ok(Number.isSafeInteger(epoch));
Date.now = () => epoch;

if (mode === 'held') {
  installPurchaseAdmissionHook();
  (await loadAdmissionDouble()).setPurchaseAdmission('held');
}
const { PURCHASE_ADMISSION } = await import('../../packages/dacs-client/src/dacs/purchase-admission-state.mjs');
assert.equal(PURCHASE_ADMISSION, mode === 'held' ? 'held' : 'testnet-tp1');

// The relay enforces its own byte limits. Bound the child independently before returning bytes to the client.
const fetchRelay = globalThis.fetch;
const MAX_BYTES = 4 * 1024 * 1024;
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(input);
  assert.equal(url.origin, endpoint.origin);
  assert.ok((init.method === 'POST' && url.href === endpoint.href)
    || ((init.method ?? 'GET') === 'GET' && /^\/storage-program\/stor-[a-zA-Z0-9]+$/.test(url.pathname)));
  const deadline = AbortSignal.timeout(10_000);
  const signal = init.signal ? AbortSignal.any([deadline, init.signal]) : deadline;
  const response = await fetchRelay(input, { ...init, signal, redirect: 'error' });
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    assert.ok(size <= MAX_BYTES);
    chunks.push(chunk);
  }
  return new Response(Buffer.concat(chunks), { status: response.status, headers: response.headers });
};

const buyerUrl = new URL('../../scripts/testnet-buy/buyer.mjs', import.meta.url);
const real = await import(buyerUrl);
const calls = [];
mock.module(buyerUrl, { namedExports: { ...real,
  composeTestnetBuyer() { assert.fail('readback opened an active buyer'); },
  async openBuyerReadback(options) {
    const opened = await real.openBuyerReadback(options);
    assert.deepEqual(Object.keys(opened.service).sort(), ['status', 'verifyDeal']);
    assert.equal(createHash('sha256').update(opened.token).digest('hex'), process.env.DACS_TEST_HANDOFF_DIGEST);
    const observe = (method, token) => {
      assert.ok(token === opened.token);
      calls.push(method);
    };
    return { ...opened, service: {
      status(account, id, token) { observe('status', token); return opened.service.status(account, id, token); },
      verifyDeal(input) { observe('verifyDeal', input.token); return opened.service.verifyDeal(input); },
    }, async close() {
      if (mode === 'cut') {
        assert.deepEqual(calls, ['status', 'verifyDeal', 'status']);
        process.kill(process.pid, 'SIGKILL');
      }
      await opened.close();
      assert.deepEqual(calls, mode === 'expired' ? [] : ['status', 'verifyDeal', 'status']);
      process.stdout.write('passive readback checked\n');
    } };
  },
} });
