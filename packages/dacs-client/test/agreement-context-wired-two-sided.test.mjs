// The installed Agreement context resolver over the delegated seller command channel.
import test from 'node:test';
import assert from 'node:assert/strict';

import * as wire from '@kynesyslabs/dacs/wire';
import { AUTHORITY } from './helpers/kit-bootstrap-world.mjs';

const { setPurchaseAdmission } = await import('./helpers/wire-client-fixture.mjs');

const { compositionWorld } = await import('./helpers/public-composition-world.mjs');
const { passiveNativeWorld } = await import('./helpers/passive-native-world.mjs');

const heldFor = (reason) => (error) => { assert.equal(error.code, 'agreement_context_held', error.message); assert.ok(error.message.includes(reason), error.message); return true; };

// Price and buyer fees of this open purchase at the fixture's quoted fee of one OS.

test('a direct Agreement plan reuses its saved presentation after restart', async t => {
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  const bundles = [];
  const operatorContext = { authority: AUTHORITY, resolve({ buyerIdentityBundle }) {
    bundles.push(buyerIdentityBundle);
    return { disposition: 'absent', reason: 'TEST no context' };
  } };
  const { chainIdentity, pinVersion } = wire.TP1_APPROVED_IDENTITY_RECORD;
  const native = passiveNativeWorld({ pinVersion, pins: { chainIdentity } });
  const w = await compositionWorld(t, { operatorContext, shippedAdapters: true, native });
  w.chain.pinnedIdentity = chainIdentity;
  w.chain.networkIdentity = async () => ({ identity: chainIdentity, mode: 'public-chain-read' });
  const args = await w.preparedWithIdentity();
  await assert.rejects(w.service.agreementPlan(args), heldFor('TEST no context'));
  const { service } = w.rebuild();
  await assert.rejects(service.agreementPlan({ ...args, signature: null }), { code: 'bad_signature' });
  await assert.rejects(service.agreementPlan({ ...args, signature: undefined }), heldFor('TEST no context'));
  assert.ok(bundles[0]);
  assert.deepEqual(bundles, [bundles[0], bundles[0]]);
});
