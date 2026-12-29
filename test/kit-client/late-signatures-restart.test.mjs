import test from 'node:test';
import assert from 'node:assert/strict';
import { NOW, beginCompletedPurchase, completedWorld, openCompletedBuyerWorld, payCompletedPurchase,
  savedOperation, submitCompletedAgreement } from './client-purchase.mjs';
import { sharedPurchaseNode } from './shared-purchase-node.mjs';

// The shared purchase node puts all applied transactions in block 1. Close
// and reopen the buyer's database, journal and service over the same files.
for (const grow of [0, 1, 2]) {
  test(`restart after payment with ${['unchanged signatures', 'one more signature', 'two more signatures'][grow]}`, async (t) => {
    const node = sharedPurchaseNode(), fetch = node.fetch, reads = [];
    let restarted = false;
    node.fetch = async (url, init) => {
      const answer = await fetch(url, init);
      const call = JSON.parse(init?.body ?? 'null')?.params?.[0];
      if (call?.message !== 'getBlockByNumber' || call.data.blockNumber !== 1) return answer;
      const body = await answer.json(), block = body.response;
      const signatures = { a: 'one', b: 'two' };
      if (grow && restarted) signatures.c = 'three';
      if (grow === 2 && restarted) signatures.d = 'four';
      Object.assign(block.validation_data, { round: 2, signatures });
      reads.push({ restarted, number: block.number, hash: block.hash, signatures });
      return new Response(JSON.stringify(body), { status: answer.status, headers: answer.headers });
    };
    const { world, fixture, paths } = await completedWorld(t, { node });
    const purchase = await beginCompletedPurchase(world);
    await submitCompletedAgreement(world, purchase);
    const { sent } = await payCompletedPurchase(world, purchase);
    const { operationId, token } = purchase;
    const receipt = buyer => savedOperation(buyer, operationId).state.protocol.agreement.anchorReceipt;
    const saved = JSON.stringify(receipt(world));
    assert.ok(saved && reads.length);
    await world.close();
    restarted = true;
    const buyer = await openCompletedBuyerWorld({ ...paths, fixture, now: () => NOW, node });
    t.after(() => buyer.close());
    const outcomes = [];
    for (let attempt = 0; attempt < 4; attempt++) {
      const request = { operationId, token };
      try {
        if (!attempt) await buyer.service.reportWalletResult({ ...request, txHash: sent.data.hash });
        else await buyer.service.protocolRecheck(request);
      } catch (error) {
        if (!grow || !error.code) throw error;
        outcomes.push(error.code);
      }
      const op = savedOperation(buyer, operationId);
      outcomes.push([op.status, op.state.protocol.stage]);
      if (op.state.protocol.stage === 'delivery-ready') break;
    }
    const later = reads.filter(r => r.restarted);
    t.diagnostic('OBS ' + JSON.stringify({ grow, afterRestart: later.length, outcomes }));
    assert.ok(later.length > 0);
    assert.ok(later.every(r => r.number === reads[0].number && r.hash === reads[0].hash));
    const added = [{}, { c: 'three' }, { c: 'three', d: 'four' }][grow];
    for (const read of later) assert.deepEqual(read.signatures, { ...reads[0].signatures, ...added });
    assert.equal(JSON.stringify(receipt(buyer)), saved);
    assert.equal(buyer.approver.seen.length, 0);
    assert.equal(node.broadcasts.filter(tx => tx.content.type === 'native').length, 1);
    assert.equal(node.broadcasts.filter(tx => tx.content.data?.[1]?.metadata?.artifactKind === 'Agreement').length, 1);
    assert.deepEqual(outcomes.at(-1), ['settled_verified', 'delivery-ready']);
  });
}
