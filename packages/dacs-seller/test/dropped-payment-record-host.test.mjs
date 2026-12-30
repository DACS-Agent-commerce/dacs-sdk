import assert from 'node:assert/strict';
import test from 'node:test';
import { windowDeployment } from './helpers/asked-line-deployment.mjs';
import { installFactoryStandIns } from './helpers/cli-start-factory-stand-ins.mjs';

installFactoryStandIns();

const { jsonResponse, ok } = await import('./helpers/seller-node-wallet-world.mjs');
const { addressOf, assertDelivered, callOf, startedSeller, transactionIn } = await import('./helpers/started-seller-orders.mjs');
const { nodeBroadcastAnswer } = await import('../../../test/helpers/node-transaction-answer.mjs');

test('the seller delivers once after restart while the node still reports the first payment record dropped', { timeout: 240_000 }, async t => {
  const signed = [];
  const r = await startedSeller(t, { deployment: windowDeployment(t), onSigned: tx => signed.push(tx) });
  const order = await r.committed(), { paymentRecord } = r.addresses(order);
  const sends = () => r.broadcasts(paymentRecord);
  let first, drops = 0;
  r.answerFirst(row => {
    const sent = transactionIn(row, 'broadcastTx'), call = callOf(row);
    if (!first && addressOf(sent) === paymentRecord) {
      first = sent;
      return jsonResponse(nodeBroadcastAnswer(first.hash));
    }
    if (first && call?.message === 'getTransactionStatus' && call.data.hash === first.hash) {
      drops++;
      return jsonResponse(ok({ state: 'dropped' }));
    }
    // The node's ordinary body search reports the missing hash through its current head.
  });

  await r.pay(order);
  assert.ok(first);
  await r.pay(order);
  assert.deepEqual(sends(), [first]);
  assert.deepEqual(r.executed(order), { paymentRecords: 0, deliverables: 0 });
  assert.ok(drops > 0);
  const before = drops;
  await r.restart();
  const delivered = await r.pay(order);
  assertDelivered(delivered, 'after the closing window');
  assert.ok(drops > before);
  const repeated = await r.pay(order, 0);
  assertDelivered(repeated, 'after another claim for the same payment');
  assert.deepEqual(repeated.body.delivery, delivered.body.delivery);
  assert.equal(r.payments, 1);
  assert.deepEqual(r.executed(order), { paymentRecords: 1, deliverables: 1 });
  const hashes = sends().map(tx => tx.hash);
  assert.equal(hashes.length, 2);
  assert.notEqual(hashes[1], first.hash);
  assert.deepEqual(signed.filter(tx => addressOf(tx) === paymentRecord).map(tx => tx.hash), hashes);
});
