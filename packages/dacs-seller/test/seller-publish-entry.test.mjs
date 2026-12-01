// What the through-publish rows stand on: the seller session host world starts the production host over the registered
// wallet-session port with explicit receipt fee ceilings, and makes no CREATE, signature, broadcast or payment read doing so.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ENDPOINT, T0, replayNode } from './helpers/seller-node-wallet-world.mjs';
import { shippedEvidenceReader } from './helpers/shipped-build-evidence.mjs';
import { createPublishTrace } from './helpers/seller-publish-trace.mjs';
import { createSellerSessionHostWorld } from './helpers/seller-session-host-world.mjs';

const { isSellerWalletSession } = await import('../src/devnet-demo/seller-wallet-session.mjs');

// The node events that would show an effect: a transaction signature, an execute stage or a payment read.
const isEffectEvent = (event) => event === 'sign' || event === 'node:confirmTx' || event === 'node:broadcastTx' || event.startsWith('pay:');

test('the seller session host world starts with explicit receipt fee ceilings and the host refuses a world that omits them', async (t) => {
  const readDeploymentEvidence = shippedEvidenceReader({ endpoint: ENDPOINT, clock: { now: () => T0 } });
  const world = await createSellerSessionHostWorld(t, { readDeploymentEvidence });
  assert.deepEqual(Object.keys(world).sort(), ['authorityCalibration', 'holdAuthority', 'job', 'node', 'payShared', 'port', 'secondJob', 'settlementRow', 'signer', 'trace']);
  assert.equal(isSellerWalletSession(world.port), true, 'the host was given the registered production port');
  const events = world.trace.events();
  assert.ok(events.length > 0 && events.every((event) => event.startsWith('node:')), `the host start only read the watched replay node: ${events}`);
  assert.deepEqual(events.filter(isEffectEvent), [], 'no signature, execute stage or payment read');
  assert.deepEqual({ confirms: world.node.confirms.length, broadcasts: world.node.broadcasts.length }, { confirms: 0, broadcasts: 0 });

  const node = replayNode(), trace = createPublishTrace();
  await t.test('a host world given no receipt fee ceilings is refused by the host and cleaned up', async (refused) => {
    await assert.rejects(createSellerSessionHostWorld(refused, { node, readDeploymentEvidence, trace, receiptFeeCeilings: null }),
      { name: 'TypeError', message: 'the seller host requires receiptFeeCeilings' });
  });
  assert.equal(node.calls.length, 0, 'the host refused before any node read');
  await node.fetch(ENDPOINT, { method: 'POST', body: JSON.stringify({ method: 'nodeCall', params: [{ message: 'getAddressNonce', data: {} }] }) });
  assert.deepEqual(trace.events(), [], 'the world\'s cleanup ran to its end and released the node');
});
