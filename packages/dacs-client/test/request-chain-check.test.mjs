// Passive reads on the same connection can share a request's chain check for a limited time.
import test from 'node:test';
import assert from 'node:assert/strict';
import { hash, local, native, NOW } from './helpers/chain-identity-fixture.mjs';
const { createRequestChainChecks } = await import('../src/wallet/request-chain-check.mjs');

const CHAIN_CHECK = [0, '0', 1, 2];
const STATUS = { method: 'nodeCall', params: [{ message: 'getTransactionStatus', data: { hash: hash('TEST-read') } }] };

test('the reads that name one request share its chain check, and another request makes its own', async t => {
  const { transport, heights } = native(t), request = {};
  const binding = await transport.observeBinding({ chainCheck: request });
  assert.equal((await transport.readRpc('/', STATUS, { chainCheck: request })).result, 200);
  assert.deepEqual(await transport.observeBinding({ chainCheck: request }), binding);
  assert.deepEqual(heights, CHAIN_CHECK, 'one check for three reads');
  await transport.readRpc('/', STATUS, { chainCheck: {} });
  assert.deepEqual(heights, [...CHAIN_CHECK, ...CHAIN_CHECK], 'the next request checks the chain itself');
});

test('only a current request binding answers without the journal lock and connection fence', async t => {
  const { transport, transportOwner, journal, heights } = native(t), chainCheck = {};
  const lock = t.mock.method(journal, 'withWalletLock');
  const fence = t.mock.method(transportOwner, 'acquireConnectionFence');
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  const observe = async () => {
    await transport.observeBinding({ chainCheck });
    return [lock.mock.callCount(), fence.mock.callCount(), heights.length];
  };
  assert.deepEqual(await observe(), [1, 1, CHAIN_CHECK.length]);
  elapsed = 59_999;
  assert.deepEqual(await observe(), [1, 1, CHAIN_CHECK.length]);
  elapsed = 60_000;
  assert.deepEqual(await observe(), [2, 2, 2 * CHAIN_CHECK.length]);
});

test('the transaction reader asks which request each of its reads belongs to', async t => {
  const { transport, heights } = native(t), asked = [];
  let request = {};
  const reader = transport.chainReader({ chainCheck: () => { asked.push(request); return request; } });
  const observe = () => reader.observeTransfer(hash('TEST-transfer')).catch(() => {});
  await observe();
  const first = asked.length;
  assert.ok(first > 0, 'the reader asks at a read');
  assert.deepEqual(heights, CHAIN_CHECK);
  request = {};
  await observe();
  assert.ok(asked.length > first);
  assert.deepEqual(heights, [...CHAIN_CHECK, ...CHAIN_CHECK]);
});

test('a read that names no request checks the chain each time', async t => {
  const { transport, heights } = native(t);
  await transport.observeBinding({ chainCheck: {} });
  heights.length = 0;
  await transport.observeBinding();
  await transport.readRpc('/', STATUS);
  await transport.observeBinding({});
  assert.deepEqual(heights, [...CHAIN_CHECK, ...CHAIN_CHECK, ...CHAIN_CHECK]);
});

test('a request whose first check fails keeps nothing, and its next read checks the chain again', async t => {
  const { transport, replies, heights } = native(t), request = {}, genesis = replies.get('0');
  replies.set('0', new Error('TEST no answer'));
  await assert.rejects(transport.observeBinding({ chainCheck: request }));
  await assert.rejects(transport.readRpc('/', STATUS, { chainCheck: request }));
  replies.set('0', genesis);
  heights.length = 0;
  await transport.readRpc('/', STATUS, { chainCheck: request });
  assert.deepEqual(heights, CHAIN_CHECK);
});

test('an aborted read rejects with its reason although its request has a chain check', async t => {
  const { transport } = native(t), request = {}, reason = new Error('TEST the caller stopped');
  await transport.observeBinding({ chainCheck: request });
  await assert.rejects(transport.observeBinding({ chainCheck: request, signal: AbortSignal.abort(reason) }), error => error === reason);
});

test('a caller that stops during the connection check gets its own reason while the comparison is pending', async t => {
  const { transport, transportOwner, heights } = native(t), request = {};
  const binding = await transport.observeBinding({ chainCheck: request });
  const controller = new AbortController(), reason = new Error('TEST stop during comparison');
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  const context = t.mock.method(transportOwner, 'getContext', () => waiting);
  const pending = transport.observeBinding({ chainCheck: request, signal: controller.signal });
  assert.equal(context.mock.callCount(), 1);
  controller.abort(reason);
  try {
    const outcome = pending.catch(error => error);
    assert.equal(await Promise.race([outcome, new Promise(resolve => setImmediate(resolve))]), reason);
  } finally { release({ ...local }); }
  await assert.rejects(pending, error => error === reason);
  assert.deepEqual(await transport.observeBinding({ chainCheck: request }), binding);
  assert.deepEqual(heights, CHAIN_CHECK);
});

// The kept checks over a scripted connection and clocks; `made` counts the checks.
function scripted() {
  const world = { connection: { ...local }, wall: NOW, elapsed: 0, made: 0, lifetimeMs: 600_000 };
  const checks = createRequestChainChecks({ context: async () => ({ ...world.connection }), now: () => world.wall, monotonicNow: () => world.elapsed });
  const bind = async () => { world.made += 1; return { ...world.connection, observedAt: world.wall, expiresAt: world.wall + world.lifetimeMs }; };
  return Object.assign(world, { checks, read: request => checks.check(request, bind) });
}

test('a request checks the chain again on another connection, after 60 seconds and outside its binding\'s own time', async () => {
  const changes = {
    'another connection': w => { w.connection = { ...w.connection, connectionId: 'TEST-next-connection' }; },
    'another endpoint': w => { w.connection = { ...w.connection, endpoint: 'https://identity-b.invalid/' }; },
    '60 seconds later': w => { w.elapsed = 60_000; },
    'past the binding\'s expiry': w => { w.wall = NOW + w.lifetimeMs; },
    'a clock set back': w => { w.wall = NOW - 1; },
  };
  for (const [name, change] of Object.entries(changes)) {
    const world = scripted(), request = {};
    await world.read(request);
    world.elapsed = 59_999;
    await world.read(request);
    assert.equal(world.made, 1, `${name}: shared before`);
    change(world);
    assert.equal(await world.checks.kept(request), null, name);
    await world.read(request);
    assert.equal(world.made, 2, name);
  }
});

test('a request is an object of its own; any other name is refused before the chain is read', async () => {
  const world = scripted();
  for (const request of [null, 'TEST-request', 1, true]) await assert.rejects(world.read(request), TypeError, String(request));
  assert.equal(world.made, 0);
  await world.read(undefined);
  await world.read(undefined);
  assert.equal(world.made, 2, 'no request, no shared check');
  assert.equal(await world.checks.kept(undefined), null);
});
