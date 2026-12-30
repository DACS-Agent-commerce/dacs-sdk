// Reading a purchase back in the read-only scope of its private network profile, the way `private-buy.mjs readback` opens it.
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { test } from 'node:test';
import { withRigRecovery } from '@kynesyslabs/dacs/rig';
import { installFactoryStandIns } from '../../packages/dacs-seller/test/helpers/cli-start-factory-stand-ins.mjs';

installFactoryStandIns();
register('./testnet-buy-https-loader.mjs', import.meta.url, { data: { url: new URL('../../packages/dacs-client/src/dacs/seller-https-connector.mjs', import.meta.url).href } });
const { createPaidWorld } = await import('./paid-world.mjs');
const { ownPaidNetwork } = await import('./own-network-world.mjs');
const { openBuyerReadback } = await import('../../scripts/testnet-buy/buyer.mjs');
const { openPurchasePolicy } = await import('../../scripts/testnet-buy/limits.mjs');
const { readbackPurchase } = await import('../../scripts/testnet-buy/steps.mjs');

test('a purchase on a private network reads back in the read-only scope of its profile, and nothing is asked, signed or sent', async (t) => {
  const own = await ownPaidNetwork(t);
  const world = await own.run(() => createPaidWorld(t, { seams: {}, network: own.network }));
  const { record } = await own.run(() => world.run());
  assert.equal(record.success, true, JSON.stringify(record.steps));
  const written = () => [world.prompts.length, world.signedTransactions.length, world.node.broadcasts.length], before = written();
  const { stateDir, purchasePolicy } = world.options;
  const rows = await withRigRecovery(own.file, async () => {
    const policy = await openPurchasePolicy({ stateDir, mode: 'readback', policy: purchasePolicy });
    const opened = await openBuyerReadback({ ...world.options, validatedPolicy: policy, clock: world.clock });
    try { return await readbackPurchase({ ...opened, clock: world.clock }); } finally { await opened.close(); }
  }, { write() {} });
  assert.deepEqual(rows.find(({ read }) => read === 'verify-deal'), { read: 'verify-deal', result: 'verified', code: 'payment_only' });
  assert.deepEqual(written(), before);
});
