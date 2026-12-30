import test from 'node:test';
import assert from 'node:assert/strict';
import { createOperatorBuyerAccess } from '../../packages/dacs-seller/src/devnet-demo/buyer-access.mjs';
import { railSteward } from '../../packages/dacs-seller/test/helpers/rail-authority-fixture.mjs';
import { testWallet } from '../../packages/dacs-seller/test/helpers/protocol-fixture.mjs';
import { NOW, beginCompletedPurchase, completedWorld, payCompletedPurchase, submitCompletedAgreement } from './client-purchase.mjs';
import { sharedPurchaseNode } from './shared-purchase-node.mjs';

test('a paid buyer outside closed access recovers the retained Deliverable after seller restart', async t => {
  let now = NOW;
  const clock = { now: () => now }, node = sharedPurchaseNode({ clock });
  // Apply the Deliverable once, but withhold its readback until the seller has reopened its journals.
  const { fetch } = node;
  let held;
  node.fetch = async (url, init) => {
    const answer = await fetch(url, init);
    const call = typeof init?.body === 'string' && JSON.parse(init.body).params?.[0];
    if (!held && call?.extra === 'broadcastTx') {
      held = node.snapshot().creates.find(row => row.artifactKind === 'Deliverable');
      if (held) node.holdInclusion(held.hash);
    }
    return answer;
  };
  // One steward signs the rail definition for both seller hosts, as the operator's configuration does across a restart.
  const railAuthority = railSteward().railAuthority();
  const { world, started } = await completedWorld(t, { clock, node, changes: { now: clock.now, railAuthority } });
  const purchase = await beginCompletedPurchase(world);
  await submitCompletedAgreement(world, purchase);
  const { sent } = await payCompletedPurchase(world, purchase);
  const { operationId, token, jobId } = purchase, request = { operationId, token };
  const { operation } = await world.service.reportWalletResult({ ...request, txHash: sent.data.hash });
  assert.equal(operation.status, 'settled_verified');
  assert.notEqual(operation.state.protocol.stage, 'delivery-ready');
  assert.ok(held, 'the seller broadcast the delivery before closing access');
  const before = node.snapshot();
  assert.deepEqual(before.payments, [sent.data.hash]);
  assert.deepEqual(before.creates.map(row => row.artifactKind), ['Agreement', 'FinalityCommitmentRecord', 'SettlementEvidence', 'Deliverable']);

  await started.host.close();
  const buyerAccess = createOperatorBuyerAccess({
    openBuyerAccess: false, custodyBuyer: testWallet(23).claim,
    buyerForJob: id => node.buyerJobs.get(id), paymentObserved: id => id === jobId,
  });
  assert.equal(buyerAccess.allowsWallet(world.wallet.getPublicAccount().address), false);
  await node.startSellerHost(t, { dataDirectory: started.dataDirectory, journalMode: 'open', now: clock.now, railAuthority, buyerAccess });
  node.releaseInclusion(held.hash);
  now += 5 * 60_000; // Let the first attempt's lease end.
  const retained = await node.sellerPort.artifactAnchor.readRetained({ logicalAddress: held.logicalAddress, artifactKind: held.artifactKind });
  assert.equal(retained.status, 'present', retained.reason);
  assert.equal(retained.receipt.transactionRef.value, held.hash);
  const result = await world.service.protocolRecheck(request);
  assert.equal(result.operation.state.protocol.stage, 'delivery-ready');
  assert.deepEqual(node.snapshot(), before);
  assert.equal(node.confirms.length, before.hashes.length);
  assert.deepEqual(node.broadcasts.map(tx => tx.hash), before.hashes);
});
