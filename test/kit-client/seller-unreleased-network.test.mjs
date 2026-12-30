import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import './test-loader.mjs';

register('./whole-purchase-mode.mjs', import.meta.url);
const { installFactoryStandIns, sessionBuilds } = await import('../../packages/dacs-seller/test/helpers/cli-start-factory-stand-ins.mjs');
installFactoryStandIns();
const { createPaidWorld } = await import('./paid-world.mjs');
const { paidNetwork } = await import('./whole-purchase-network.mjs');

test('the whole purchase network cannot start a counterparty seller without a release', async t => {
  const network = await paidNetwork(t);
  Object.assign(network.config, { clockUncertaintyMs: 17, maxFutureSkewMs: 21 });
  await assert.rejects(createPaidWorld(t, { seams: {}, network }), { code: 'two_sided_release_missing', part: 'network' });
  assert.equal(sessionBuilds.length, 0);
});
