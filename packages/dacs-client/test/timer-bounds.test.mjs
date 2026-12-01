// Timer delays above 2^31-1 overflow a signed 32-bit integer and fire after 1 ms.
// These tests cover that clamp, abort cancellation of an in-flight wait, and a
// stopped delivery watch that must not run a sweep it already cancelled.
import test from 'node:test';
import assert from 'node:assert/strict';
import { clampTimerMs, fetchBoundedJson, MAX_TIMER_MS, observeWithDeadline } from '../src/util/http.mjs';
import { createSellerAgentClient } from '../src/dacs/seller-http.mjs';
import { createDemosChainReader } from '../src/dacs/chain.mjs';
import { createDemosNetworkBinder, NetworkBindingError } from '../src/dacs/network-binding.mjs';
import { createDeliveryDeadlineWatch } from '../src/dacs/delivery-deadline-watch.mjs';
import { createSqlitePurchaseStore } from '../src/seams/purchase-store-not-wired.mjs';

const OVERFLOW = 2 ** 31;
const HASH = 'a'.repeat(64);
const expected = {
  network: 'testnet',
  chainIdentity: HASH,
  pinVersion: 'TEST-1',
  endpoint: 'https://rpc.invalid/',
  transportAuthority: 'TEST-owner',
};

test('clampTimerMs keeps delays Node can actually wait', () => {
  assert.equal(MAX_TIMER_MS, 2_147_483_647);
  assert.equal(clampTimerMs(1), 1);
  assert.equal(clampTimerMs(1.9), 1);
  assert.equal(clampTimerMs(MAX_TIMER_MS), MAX_TIMER_MS);
  assert.equal(clampTimerMs(OVERFLOW), MAX_TIMER_MS);
  assert.equal(clampTimerMs(Number.MAX_SAFE_INTEGER), MAX_TIMER_MS);
  assert.equal(clampTimerMs(0), 1);
  assert.equal(clampTimerMs(-50), 1);
  for (const delay of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, undefined]) {
    assert.throws(() => clampTimerMs(delay), TypeError);
  }
});

test('observeWithDeadline does not turn a delay above 2^31-1 into 1 ms and still cancels on abort', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const caller = new AbortController();
  let signal;
  const read = observeWithDeadline((options) => {
    signal = options.signal;
    return new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason)));
  }, { timeoutMs: OVERFLOW, signal: caller.signal });
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(5);
  assert.equal(signal.aborted, false);
  caller.abort(new Error('TEST-stop'));
  await assert.rejects(read, { message: 'TEST-stop' });
  assert.equal(signal.aborted, true);
  assert.equal(signal.reason.message, 'TEST-stop');
});

test('fetchBoundedJson does not time out a delay above 2^31-1 at 1 ms', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const caller = new AbortController();
  let signal;
  const read = fetchBoundedJson('https://rpc.invalid/', {
    timeoutMs: OVERFLOW, maxBytes: 1024, signal: caller.signal,
    fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
      signal = init.signal;
      init.signal.addEventListener('abort', () => reject(init.signal.reason));
    }),
  });
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(5);
  assert.equal(signal.aborted, false);
  caller.abort(new Error('TEST-stop'));
  await assert.rejects(read, { message: 'TEST-stop' });
});

test('seller client keeps a delay above 2^31-1 and cancels the fetch on abort', async () => {
  const caller = new AbortController();
  let fetches = 0;
  const client = createSellerAgentClient({
    url: 'http://127.0.0.1:9/', timeoutMs: OVERFLOW, signal: caller.signal,
    fetchImpl: (_url, init) => {
      fetches += 1;
      return new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
    },
  });
  let settled = false;
  const pending = client.propose({}).then(() => { settled = 'ok'; }, (error) => { settled = error; });
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(fetches, 1);
  assert.equal(settled, false);
  caller.abort(new Error('TEST-stop'));
  await pending;
  assert.equal(settled.message, 'TEST-stop');
});

test('observeTransfer rejects with the caller reason when the fetch ignores abort', async () => {
  const reader = createDemosChainReader({
    rpcUrl: 'https://rpc.invalid', network: 'testnet', timeoutMs: 30,
    fetchImpl: () => new Promise(() => {}),
  });
  const caller = new AbortController();
  const pending = reader.observeTransfer(HASH, { signal: caller.signal });
  caller.abort(new Error('TEST-stop'));
  await assert.rejects(pending, { message: 'TEST-stop' });
});

test('identity observation aborts its reader on the deadline and on the caller signal', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let signal;
  const hanging = {
    getContext(stop) {
      signal = stop;
      return new Promise((_resolve, reject) => stop.addEventListener('abort', () => reject(stop.reason)));
    },
    getBlockByNumber() { throw new Error('unused'); },
  };
  const deadline = createDemosNetworkBinder({ expected, reader: hanging, now: () => 1_700_000_000_000, timeoutMs: 40 });
  const expired = deadline.bind();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(40);
  await assert.rejects(expired, (error) => error instanceof NetworkBindingError && error.code === 'unavailable');
  assert.equal(signal.aborted, true);

  const caller = new AbortController();
  let backwards = 0;
  t.mock.method(performance, 'now', () => {
    backwards += 1;
    return backwards === 1 ? 5_000_000_000 : 0;
  });
  let late;
  const stalled = {
    getContext(stop) { late = stop; return new Promise(() => {}); },
    getBlockByNumber() { throw new Error('unused'); },
  };
  const binder = createDemosNetworkBinder({
    expected, reader: stalled, now: () => 1_700_000_000_000, timeoutMs: 60_000, signal: caller.signal,
  });
  const pending = binder.bind();
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(5);
  assert.equal(late.aborted, false);
  caller.abort(new Error('TEST-stop'));
  await assert.rejects(pending, { message: 'TEST-stop' });
  assert.equal(late.aborted, true);
});

test('a stopped delivery watch does not run a cancelled sweep or record an observation', async (t) => {
  const calls = [];
  let saved, handle;
  const timer = {
    every(run, ms) { saved = run; handle = { ms, cancelled: false }; return handle; },
    cancel(active) { active.cancelled = true; },
    after(run, ms) { return { run, ms }; },
    cancelAfter() {},
  };
  const db = { prepare: () => ({ all: () => { calls.push('read'); return []; } }) };
  const watch = createDeliveryDeadlineWatch({
    db, ops: {}, coordinates: {}, enabled: true, store: createSqlitePurchaseStore(), timer,
  });
  watch.setDeliveryCheck(async () => { calls.push('check'); });
  await watch.start();
  assert.equal(handle.ms, 5 * 60 * 1000);
  assert.deepEqual(calls, ['read']);
  await watch.stop();
  assert.equal(handle.cancelled, true);
  await saved();
  assert.deepEqual(calls, ['read']);
  const operation = { id: 'TEST-operation', state: {} };
  assert.equal(watch.observe(operation, { notPresent: true, delivery: { status: 'absent' }, checkedAt: 1 }), operation);

  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  let reads = 0;
  const live = createDeliveryDeadlineWatch({
    db: { prepare: () => ({ all: () => { reads += 1; return []; } }) },
    ops: {}, coordinates: {}, enabled: true, store: createSqlitePurchaseStore(),
  });
  live.setDeliveryCheck(async () => { reads += 10; });
  await live.start();
  const afterStart = reads;
  await live.stop();
  t.mock.timers.tick(5 * 60 * 1000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads, afterStart);
});
