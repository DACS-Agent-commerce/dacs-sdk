import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { mock, test } from 'node:test';
import { installPaidWorldSeams } from './paid-world-seams.mjs';

const domainOf = message => message.match(/^dacs-[a-z0-9-]+(?:[:/][a-z0-9-]+)*?[:/]v1:(?:request:|response:)?/)?.[0];

test('the signature observer recognizes colon and slash separated labels', () => {
  for (const label of ['dacs-chatgpt-plugin:offline-seller-state:v1:', 'dacs-chatgpt-plugin/fixture-sr2-write/v1:']) {
    assert.equal(domainOf(label + '{}'), label);
  }
});

test('stays the same: a paid purchase signs its evidence, audit source and transport messages', { timeout: 120_000 }, async (t) => {
  const kinds = new Set();
  const sellerDomains = new Set();
  const sign = crypto.sign;
  let world;
  t.mock.method(crypto, 'sign', function (algorithm, bytes, ...args) {
    if (world?.node.broadcasts.some(({ content }) => content.type === 'native')) {
      const message = Buffer.from(bytes).toString('utf8');
      const domain = domainOf(message);
      // The local journal has a separate integrity signer.
      if (domain && domain !== 'dacs-chatgpt-plugin:offline-seller-state:v1:') kinds.add(domain);
      const sellerDomain = message.match(/^dacs-(?:[a-z0-9-]+\/v1\n|[a-z0-9-]+:[a-z0-9-]+:v1:)/)?.[0];
      if (sellerDomain) sellerDomains.add(sellerDomain);
    }
    return sign(algorithm, bytes, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const sweeps = new Map();
  const realSetInterval = globalThis.setInterval, realClearInterval = globalThis.clearInterval;
  t.mock.method(globalThis, 'setInterval', (fn, ms, ...args) => {
    const timer = realSetInterval(fn, ms, ...args);
    if (ms === 60_000) sweeps.set(timer, fn);
    return timer;
  });
  t.mock.method(globalThis, 'clearInterval', (timer) => {
    sweeps.delete(timer);
    return realClearInterval(timer);
  });
  const seams = await installPaidWorldSeams({ mock });
  const { createPaidWorld, stampBlocks, assertPaidResult } = await import('./paid-world.mjs');
  world = await createPaidWorld(t, { seams });
  stampBlocks(world);
  const setTimer = world.clock.setTimer.bind(world.clock);
  const clearTimer = world.clock.clearTimer.bind(world.clock);
  const realTimers = new Set();
  let lastSweepAt = 0;
  world.clock.clearTimer = (id) => {
    if (realTimers.delete(id)) { clearTimeout(id); return; }
    return clearTimer(id);
  };
  world.clock.setTimer = (fn, ms) => {
    if (ms === 2000 && world.node.broadcasts.some(({ content }) => content.type === 'native')) {
      world.wall.offsetMs = Math.max(world.wall.offsetMs, world.clock.now());
      if (world.clock.now() - lastSweepAt >= 60_000) {
        lastSweepAt = world.clock.now();
        for (const sweep of sweeps.values()) sweep();
        const id = setTimeout(() => { realTimers.delete(id); world.clock.advance(ms); fn(); }, 1_000);
        realTimers.add(id);
        return id;
      }
    }
    return setTimer(fn, ms);
  };
  const { record } = await world.run();
  assertPaidResult(world, record);
  assert.equal(world.nativeSignatures.length, 1);
  assert.equal(world.node.broadcasts.filter(({ content }) => content.type === 'native').length, 1);
  const writes = [...world.node.applied.values()].filter(({ content }) => content.type === 'storageProgram')
    .map(({ content }) => content.data[1].metadata?.artifactKind);
  assert.ok(writes.includes('SettlementEvidence'));
  assert.ok(writes.includes('Deliverable'));
  assert.deepEqual([...sellerDomains].sort(), [
    'dacs-chatgpt-plugin:offline-seller-state:v1:', 'dacs-enrollment-answer/v1\n',
  ]);
  // Final bundles, entitlements, payload attestations and ratings have no signing step in this purchase.
  assert.deepEqual([...kinds].sort(), [
    'dacs-evidence:v1:', 'dacs-seller-http:v1:request:', 'dacs-seller-http:v1:response:', 'dacs-x-seller-fulfilment-audit-source:v1:',
  ]);
});
