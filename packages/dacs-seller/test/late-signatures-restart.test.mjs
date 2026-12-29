import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { nativePaymentWorld } from './helpers/native-payment-wire-fixture.mjs';

// Each of the three CREATEs is in its own block. The seller keeps its
// completed payment answer and all the journals across a host restart.
for (const [index, target] of ['payment evidence', 'Deliverable', 'delivery evidence'].entries()) {
  test(`replay after the seller restarts and the ${target} block gains a signature`, async (t) => {
    const w = await nativePaymentWorld(t, { onEvent(event) {
      if (event === 'write') {
        const block = w.node.retain().blocks.at(-1);
        Object.assign(block.validation_data, { round: 2, signatures: { a: 'one', b: 'two' } });
      }
    } });
    const p = await w.purchase(), hash = p.pay();
    const first = await p.send(hash, { delegated: true });
    assert.deepEqual([first.status, first.body.status, first.body.delivery?.status], [200, 'payment-evidenced', 'delivered']);
    const effects = () => ({
      sources: w.snapshot(p).sources, signatures: w.counts.walletSignatures, receipts: w.grantedReceipts(),
      outcome: w.wireState(p), evidence: w.counts.evidenceSignatures,
    });
    const saved = structuredClone(effects());
    const [create] = saved.sources[index];
    const { blockNumber } = w.node.inclusion(create);
    // The payment evidence receipt is in the seller's order record. The other two are in the artifact journal.
    const orderReceipt = () => {
      const db = new Database(join(w.dataDirectory, 'seller', 'seller-state.sqlite'), { readonly: true });
      try { return JSON.parse(db.prepare('SELECT value FROM seller_jobs WHERE job = ?').pluck().get(p.jobId)).payload.body.session.nativeEvidenceWork.nativeReceipt; }
      finally { db.close(); }
    };
    const receiptBytes = () => JSON.stringify(index === 0 ? orderReceipt() : w.retain().journals[0].find(([, row]) => row.hash === create)?.[1].receipt);
    const savedReceipt = receiptBytes(), savedAnswer = p.storedPaymentAnswer();
    assert.ok(savedReceipt && savedAnswer);
    if (index === 0) assert.equal(JSON.parse(savedReceipt).transactionRef.value, create);
    const before = structuredClone(w.node.retain().blocks[blockNumber]);
    assert.deepEqual(before.validation_data.signatures, { a: 'one', b: 'two' });
    await w.restart();
    const block = w.node.retain().blocks[blockNumber];
    assert.deepEqual(block, before);
    block.validation_data.signatures.c = 'three';
    const replies = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      const answer = await p.send(hash, { delegated: true });
      replies.push([answer.status, answer.body.error ?? answer.body.status, answer.body.delivery?.status]);
      assert.deepEqual(replies.at(-1), [200, 'payment-evidenced', 'delivered']);
      assert.equal(receiptBytes(), savedReceipt);
      assert.equal(p.storedPaymentAnswer(), savedAnswer);
      assert.deepEqual(effects(), saved);
      assert.deepEqual([w.evidenceCreates(p), w.deliverableWrites(p), w.deliveryEvidenceWrites(p)], [1, 1, 1]);
    }
    t.diagnostic('OBS ' + JSON.stringify({ target, blockNumber, replies }));
    assert.deepEqual(replies[1], replies[0]);
    assert.deepEqual(w.node.retain().blocks[blockNumber], { ...before, validation_data: {
      ...before.validation_data, signatures: { ...before.validation_data.signatures, c: 'three' },
    } });
  });
}
