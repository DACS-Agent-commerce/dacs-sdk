import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { mock, test } from 'node:test';
import { installPaidWorldSeams } from './paid-world-seams.mjs';

test('stays the same: a paid purchase signs its evidence, audit source and transport messages', async (t) => {
  const kinds = new Set();
  const sign = crypto.sign;
  let world;
  t.mock.method(crypto, 'sign', function (algorithm, bytes, ...args) {
    if (world?.node.broadcasts.some(({ content }) => content.type === 'native')) {
      const message = Buffer.from(bytes).toString('utf8');
      const domain = message.match(/^dacs-[a-z0-9-]+:v1:(?:request:|response:)?/)?.[0];
      if (domain) kinds.add(domain);
    }
    return sign(algorithm, bytes, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const seams = await installPaidWorldSeams({ mock });
  const { createPaidWorld, assertPaidResult } = await import('./paid-world.mjs');
  world = await createPaidWorld(t, { seams });
  const { record } = await world.run();
  assertPaidResult(world, record);
  assert.equal(world.nativeSignatures.length, 1);
  assert.equal(world.node.broadcasts.filter(({ content }) => content.type === 'native').length, 1);
  const writes = [...world.node.applied.values()].filter(({ content }) => content.type === 'storageProgram')
    .map(({ content }) => content.data[1].metadata?.artifactKind);
  assert.ok(writes.includes('SettlementEvidence'));
  assert.ok(writes.includes('Deliverable'));
  // Final bundles, entitlements, payload attestations and ratings have no signing step in this purchase.
  assert.deepEqual([...kinds].sort(), [
    'dacs-evidence:v1:', 'dacs-seller-http:v1:request:', 'dacs-seller-http:v1:response:', 'dacs-x-seller-fulfilment-audit-source:v1:',
  ]);
});
