import test from 'node:test';
import assert from 'node:assert/strict';
import { NOW, beginCompletedPurchase, completedWorld, payCompletedPurchase, submitCompletedAgreement } from './client-purchase.mjs';
import { sharedPurchaseNode } from './shared-purchase-node.mjs';

test('a buyer gets one paid delivery after the seller loses the original broadcast and its first retry', async t => {
  let now = NOW;
  const clock = { now: () => now }, node = sharedPurchaseNode({ clock });
  const { world } = await completedWorld(t, { node, clock, changes: { now: clock.now } });
  const purchase = await beginCompletedPurchase(world);
  await submitCompletedAgreement(world, purchase);
  const { sent } = await payCompletedPurchase(world, purchase);
  const request = { operationId: purchase.operationId, token: purchase.token };

  // The node acknowledges two submissions to the mempool without applying either.
  // Leave the buyer's payment and the seller's evidence on the normal node path.
  const deliveries = () => node.broadcasts.filter(tx => tx.content.data?.[1]?.metadata?.artifactKind === 'Deliverable');
  node.reply = row => {
    const call = row.body?.params?.[0];
    if (call?.extra !== 'broadcastTx') return;
    const tx = call.data.response.data.transaction;
    if (tx.content.data?.[1]?.metadata?.artifactKind !== 'Deliverable' || deliveries().length > 2) return;
    node.holdInclusion(tx.hash);
    return Response.json({ result: 200, response: null, require_reply: false,
      extra: { confirmationBlock: 2, lastBlockNumber: 1, published: true, hash: tx.hash, disposition: 'mempool' } });
  };
  const { operation } = await world.service.reportWalletResult({ ...request, txHash: sent.data.hash });
  assert.equal(operation.status, 'settled_verified');
  assert.notEqual(operation.state.protocol.stage, 'delivery-ready');
  assert.equal(deliveries().length, 1);
  const [original] = deliveries(), { logicalAddress, artifactKind } = original.content.data[1].metadata;
  const recover = () => node.sellerPort.artifactAnchor.readRetained({ logicalAddress, artifactKind }, {
    resend: true, authorizeResend: () => node.snapshot().payments.includes(sent.data.hash),
  });
  for (const [retry, minutes] of [10, 20].entries()) {
    now += minutes * 60_000 - 1;
    assert.equal((await recover()).status, 'indeterminate');
    assert.equal(deliveries().length, retry + 1, 'no early delivery resend');
    now++;
    if (retry === 1) node.releaseInclusion(original.hash);
    const read = await recover();
    assert.equal(read.status, retry === 0 ? 'indeterminate' : 'present', read.reason);
    assert.deepEqual(deliveries(), Array(retry + 2).fill(original));
  }
  const answer = await world.service.protocolRecheck(request);
  assert.equal(answer.operation.state.protocol.stage, 'delivery-ready');
  assert.deepEqual(node.snapshot().payments, [sent.data.hash]);
  assert.equal(node.broadcasts.filter(tx => tx.content.type === 'native').length, 1);
  assert.deepEqual(node.snapshot().creates.filter(row => row.artifactKind === 'Deliverable').map(row => row.hash), [original.hash]);
});
