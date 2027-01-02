import { test } from 'node:test';
import assert from 'node:assert/strict';
import { relayFixture } from './helpers/lease-relay.mjs';
import { createEffectFence } from '../src/wallet/effect-fence.mjs';

const held = reason => ({ ended:false, reason });
const claimsEntry = rows => [...rows].find(([, row]) => row.transferClaims);

for (const failures of [1, 2]) {
  test(`an unused payment lease finishes after ${failures} failed releases without repeating claims cleanup`, async t => {
    let left = failures, attempts = 0, armed = false;
    const { wallet, rows, journal, node } = await relayFixture(t, { releaseFence: release => {
      if (armed) {
        attempts++;
        if (left-- > 0) throw new Error('TEST release unavailable');
      }
      return release();
    } });
    const own = wallet(), { tx, transfer } = await own.payment(), { leaseId } = await own.lease(transfer);
    armed = true;
    assert.deepEqual(await own.give(leaseId), held('unreadable'));
    const [key, row] = claimsEntry(rows);
    assert.deepEqual(row.claims, []);
    // A later writer's row belongs to that writer, even while cleanup is pending.
    rows.set(key, { ...row, claims:[{ foreign:'later row' }] });
    const cleaned = structuredClone(rows);
    journal.get = journal.entries = journal.put = async () => { throw new Error('TEST no repeat journal access'); };
    for (let n = 1; n < failures; n++) assert.deepEqual(await own.give(leaseId), held('unreadable'));
    assert.deepEqual(await own.give(leaseId), { ended:true });
    assert.equal(attempts, failures + 1);
    assert.deepEqual(await own.give(leaseId), { ended:true });
    assert.deepEqual(rows, cleaned);
    await assert.rejects(own.confirm(tx), { code:'network_binding_required' });
    assert.deepEqual([node.confirms.length, node.broadcasts.length], [0, 0]);
  });
}

for (const change of ['foreign', 'changed']) {
  test(`${change} claims are retained before any release`, async t => {
    let armed = false, releases = 0;
    const { wallet, rows } = await relayFixture(t, { releaseFence: release => {
      if (armed) releases++;
      return release();
    } });
    const own = wallet(), { transfer } = await own.payment(), { leaseId } = await own.lease(transfer);
    const [, row] = claimsEntry(rows);
    if (change === 'foreign') row.claims[0].leaseId = 'other-lease';
    else row.claims[0].payloadDigest = '0'.repeat(64);
    const before = structuredClone(rows);
    armed = true;
    assert.deepEqual(await own.give(leaseId), held('unreadable'));
    assert.deepEqual(rows, before);
    assert.equal(releases, 0);
  });
}

test('a stop request between durable cleanup and fence release cannot restore work or repeat cleanup', async t => {
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  let armed = false;
  const { wallet, rows, relay, node } = await relayFixture(t, { releaseFence: async release => {
    if (armed) { entered.resolve(); await resume.promise; }
    return release();
  } });
  const own = wallet(), { tx, transfer } = await own.payment(), { leaseId } = await own.lease(transfer);
  armed = true;
  const returning = own.give(leaseId);
  try {
    await entered.promise;
    assert.deepEqual(claimsEntry(rows)[1].claims, []);
    await relay.walletBinding({ phase:'release', address:own.address, leaseId });
    await assert.rejects(own.confirm(tx), { code:'network_binding_required' });
  } finally { resume.resolve(); }
  assert.deepEqual(await returning, { ended:true });
  assert.deepEqual([node.confirms.length, node.broadcasts.length], [0, 0]);
});

test('two simultaneous give-backs share no cleanup or release work', async t => {
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  let armed = false, attempts = 0;
  const { wallet, rows } = await relayFixture(t, { releaseFence: async release => {
    if (armed) { attempts++; entered.resolve(); await resume.promise; }
    return release();
  } });
  const own = wallet(), { transfer } = await own.payment(), { leaseId } = await own.lease(transfer);
  armed = true;
  const first = own.give(leaseId);
  try {
    await entered.promise;
    assert.deepEqual(await own.give(leaseId), held('unreadable'));
  } finally { resume.resolve(); }
  assert.deepEqual(await first, { ended:true });
  assert.deepEqual(await own.give(leaseId), { ended:true });
  assert.equal(attempts, 1);
  assert.deepEqual(claimsEntry(rows)[1].claims, []);
});

test('cleanup retry coalesces concurrent releases and never revives the acquired capability', async () => {
  let attempts = 0, capability, replay;
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const fence = createEffectFence({ currentLocal:() => 'local', acquire:async () => ({ release:async () => {
    attempts++;
    if (attempts <= 2) throw new Error('TEST release unavailable');
    entered.resolve(); await resume.promise;
  } }) });
  await assert.rejects(fence.withFence('owner', async cap => {
    capability = cap;
    // This callback retains the acquiring async scope, so refusal proves revocation.
    const { AsyncResource } = await import('node:async_hooks');
    const frame = new AsyncResource('retained-test-scope');
    replay = () => frame.runInAsyncScope(() => fence.withFence('owner', () => assert.fail('revoked work ran'), { capability }));
  }));
  await assert.rejects(replay(), { code:'tp1_fence_not_owned' });
  await assert.rejects(fence.retryRelease({ ...capability }), { code:'tp1_fence_not_owned' });
  await assert.rejects(fence.retryRelease(capability));
  const first = fence.retryRelease(capability), second = fence.retryRelease(capability);
  assert.equal(first, second);
  try {
    await entered.promise;
    await assert.rejects(replay(), { code:'tp1_fence_not_owned' });
  } finally { resume.resolve(); }
  await Promise.all([first, second]);
  await fence.retryRelease(capability);
  await assert.rejects(replay(), { code:'tp1_fence_not_owned' });
  assert.equal(attempts, 3);
});
