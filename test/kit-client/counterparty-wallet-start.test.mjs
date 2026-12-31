import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';

// Use the whole purchase's build substitution and simulated release before loading any seller code.
register('./whole-purchase-mode.mjs', import.meta.url);
register('./seller-release-fixture.mjs', import.meta.url, { data: { omit: 'complete' } });
const { sessionCapabilityInputs, startCliFixtureNode } = await import('../../packages/dacs-seller/test/helpers/cli-fixture-node.mjs');
const { KIT_TP1_VET_MODE } = await import('../../packages/dacs-seller/src/host.mjs');
const { buildSessionCapabilities } = await import('../../packages/dacs-seller/src/cli/testnet-capabilities.mjs');
const { demDeliveryContextVetMode } = await import('../../packages/dacs-seller/src/dacs/dem-delivery-context-consumer.mjs');

test('counterparty startup builds the delivery context over the finalized wallet anchor', async t => {
  assert.equal(KIT_TP1_VET_MODE, 'counterparty');
  const { inputs, world } = await sessionCapabilityInputs(t, startCliFixtureNode(t));
  const anchor = world.port.artifactAnchor;
  const capabilities = await buildSessionCapabilities(inputs);
  assert.equal(inputs.walletSession.artifactAnchor, anchor);
  assert.equal(anchor.vetMode, KIT_TP1_VET_MODE);
  assert.equal(demDeliveryContextVetMode(capabilities.demDeliveryContext), anchor.vetMode);
  assert.equal(typeof inputs.session.evidenceFetch, 'function');
  assert.equal(world.executeStages(), 0);
});
