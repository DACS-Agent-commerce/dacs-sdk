// A paid order whose payment record the seller signed and the chain never executed, at the seller `dacs-seller start` runs with its
// default configuration: the order is still finished, and the seller's other orders are not held up by it.
import assert from 'node:assert/strict';
import test from 'node:test';
import { installFactoryStandIns } from './helpers/cli-start-factory-stand-ins.mjs';

// Registered before the composition module is first imported.
installFactoryStandIns();

const { jsonResponse, ok } = await import('./helpers/seller-node-wallet-world.mjs');
const { TOO_OLD, addressOf, assertDelivered, brief, callOf, refusedConfirmation, startedSeller, transactionIn } = await import('./helpers/started-seller-orders.mjs');
const { nodeBroadcastAnswer, nodeTransactionAnswer } = await import('../../../test/helpers/node-transaction-answer.mjs');

const ROW_TIMEOUT_MS = 240_000;
// After the last block that can execute the first payment record, and confirmed before the second payment request.
const FAILED_BLOCK = 33;
const ONCE = { paymentRecords: 1, deliverables: 1 };

// The node refuses every confirmation of the first payment record of `order`: its reference block is too old by then. Any other
// CREATE, a newly signed record of the same order included, is confirmed.
function refuseFirstRecord(r, order) {
  const { paymentRecord } = r.addresses(order);
  let first = null;
  r.answerFirst((row) => {
    const transaction = transactionIn(row, 'confirmTx');
    if (addressOf(transaction) !== paymentRecord) return undefined;
    first ??= transaction.hash;
    return transaction.hash === first ? refusedConfirmation(transaction) : undefined;
  });
}
// The node takes the first payment record of `order` and never puts it in a block. It is too old when it is confirmed again.
function dropFirstRecord(r, order) {
  const { paymentRecord } = r.addresses(order);
  let dropped = null;
  r.answerFirst((row) => {
    const sent = transactionIn(row, 'broadcastTx'), confirmed = transactionIn(row, 'confirmTx');
    if (dropped !== null && confirmed?.hash === dropped) return refusedConfirmation(confirmed);
    if (addressOf(sent) !== paymentRecord || dropped !== null) return undefined;
    dropped = sent.hash;
    return jsonResponse(nodeBroadcastAnswer(sent.hash));
  });
}
// The node takes the first payment record of `order` and records it in a block as failed; it applied nothing, and its number is unused.
function failFirstRecord(r, order) {
  const { paymentRecord } = r.addresses(order);
  let failed = null;
  r.answerFirst((row) => {
    const call = callOf(row), sent = transactionIn(row, 'broadcastTx');
    if (failed === null && addressOf(sent) === paymentRecord) { failed = structuredClone(sent); return jsonResponse(nodeBroadcastAnswer(sent.hash)); }
    if (failed === null) return undefined;
    if (call?.message === 'getTransactionStatus' && call.data?.hash === failed.hash) return jsonResponse(ok({ state: 'failed', blockNumber: FAILED_BLOCK }));
    if (call?.message === 'getTxByHash' && call.data?.hash === failed.hash) return jsonResponse(ok(nodeTransactionAnswer(failed, { blockNumber: FAILED_BLOCK, status: 'failed', attrs: { ...TOO_OLD } })));
    if (transactionIn(row, 'confirmTx')?.hash === failed.hash) return refusedConfirmation(failed);
    return undefined;
  });
}

const WAYS = [
  { title: 'was refused at its confirmation', fault: refuseFirstRecord, sends: 0 },
  { title: 'was accepted, never put in a block and is too old to send again', fault: dropFirstRecord, sends: 1 },
  { title: 'was recorded in a block as failed', fault: failFirstRecord, sends: 1 },
];
for (const { title, fault, sends } of WAYS) {
  test(`a paid order whose payment record ${title} is delivered at a later request`, { timeout: ROW_TIMEOUT_MS }, async (t) => {
    const r = await startedSeller(t), order = await r.committed();
    fault(r, order);
    const { paymentRecord } = r.addresses(order), first = await r.pay(order);
    assert.notEqual(first.body?.status, 'payment-evidenced', `the payment is not recorded yet: ${brief(first)}`);
    assert.equal(r.broadcasts(paymentRecord).length, sends, 'how often the record was sent');
    await r.pay(order);
    await r.restart();
    assertDelivered(await r.pay(order), 'after a restart');
    assert.deepEqual(r.executed(order), ONCE, 'what the chain executed for the order');
  });
}

test('an order whose payment record was refused at its confirmation does not keep the seller from delivering another paid order', { timeout: ROW_TIMEOUT_MS }, async (t) => {
  const r = await startedSeller(t), stuck = await r.committed(), other = await r.committed();
  refuseFirstRecord(r, stuck);
  await r.pay(stuck);
  await r.restart();
  const closing = await r.pay(other);
  assert.notEqual(closing.body?.status, 'payment-evidenced', `closing the stuck record alone frees nothing: ${brief(closing)}`);
  assertDelivered(await r.pay(other), 'the other order once the margin after closing has passed');
  assert.deepEqual(r.executed(other), ONCE, 'what the chain executed for the other order');
});
