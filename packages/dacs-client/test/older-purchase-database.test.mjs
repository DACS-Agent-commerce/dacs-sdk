// A buyer puts back an older copy of the purchase database while the wallet's own store stays as it is.
import { step, world } from './helpers/older-files-world.mjs'; // first: it installs the purchase-admission hook
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createEphemeralWallet } from './fixtures/wallet.mjs';

const HELD = /^Do not pay again: .*older copy.*no payment was handed out, signed or sent now/;
const keyRows = async (w) => (await w.open.journal.entries()).filter(([key]) => key.startsWith('devnet/payment-key/'));

// Goes on with an order as the buyer command does: the approval when it is still asked for, the handoff, the wallet's guard and the send.
// Names the refusal that stopped it, or 'sent'.
async function goOn(w, order) {
  const handed = await step(() => (w.stored(order).status === 'awaiting_approval' ? w.approve(order) : w.open.service.prepareHandoff(order)));
  if (handed.code) return { stop: handed.code, message: handed.message };
  if (!handed.value.payload) return { stop: handed.value.refused ?? 'no payload' };
  const lane = await step(() => w.open.service.nativePaymentLane({ ...order, key: w.open.lane }));
  if (lane.code) return { stop: lane.code, message: lane.message };
  const sent = await w.send(handed.value.payload);
  return { stop: sent.success ? 'sent' : sent.error.code };
}

// An order that is approved, paid and settled. Resolves the copies of its database from before the approval and from before the payment.
async function paidOrder(t) {
  const w = await world(t), seller = createEphemeralWallet(), order = await w.order({ seller }), unapproved = await w.copy();
  w.nonceDown = true; // the approval is saved, its handoff is not
  assert.equal((await step(() => w.approve(order))).message, 'TEST the node is down');
  w.nonceDown = false;
  const approved = await w.copy();
  assert.deepEqual(await goOn(w, order), { stop: 'sent' });
  assert.equal((await w.open.service.reportWalletResult({ ...order, txHash: w.signatures[0] })).operation.status, 'settled_verified');
  return { w, seller, order, copies: { unapproved, approved }, payments: () => [w.signatures.length, w.sends().length] };
}

for (const [copy, status] of [['unapproved', 'awaiting_approval'], ['approved', 'approved']]) {
  test(`only the purchase database is put back from a copy taken at ${status}: the paid order is held, also after another restart, and the network saw one payment`, async (t) => {
    const { w, order, copies, payments } = await paidOrder(t);
    await w.putBack(copies[copy]);
    assert.equal(w.stored(order).status, status);
    for (const round of ['first', 'after a restart']) {
      const { stop, message } = await goOn(w, order);
      assert.deepEqual({ round, stop, payments: payments() }, { round, stop: 'unresolved_payment', payments: [1, 1] });
      assert.match(message, HELD);
      assert.equal(w.stored(order).status, 'approved');
      assert.equal(w.open.coordinates.get(order.operationId), null);
      await w.putBack(null);
    }
  });
}

for (const [name, change] of [['without its order', (row) => Object.fromEntries(Object.entries(row).filter(([name]) => name !== 'operationId'))], ['of an unknown form', () => ({ stage: 'TEST' })], ['emptied', () => null],
  ['with another request', (row) => ({ ...row, requestHash: 'b'.repeat(64) })], ['with another number', (row) => ({ ...row, nonce: row.nonce + 1 })]]) {
  test(`the purchase database is older and the wallet's row is ${name}: the order is held and the network saw one payment`, async (t) => {
    const { w, order, copies, payments } = await paidOrder(t), [[key, row]] = await keyRows(w);
    await w.open.journal.put(key, change(row));
    await w.putBack(copies.approved);
    assert.deepEqual([(await goOn(w, order)).stop, payments()], ['unresolved_payment', [1, 1]]);
  });
}

test('the purchase database is older and the bytes of the wallet\'s row are damaged: nothing is handed out and the network saw one payment', async (t) => {
  const { w, order, copies, payments } = await paidOrder(t);
  await w.putBack(copies.approved, { change: () => {
    const db = new DatabaseSync(w.journalPath);
    try { assert.ok(db.prepare("UPDATE records SET value = '{' WHERE key LIKE 'devnet/payment-key/%'").run().changes > 0); } finally { db.close(); }
  } }).catch(() => {}); // the wallet may already refuse to open
  if (w.open) assert.notEqual((await goOn(w, order)).stop, 'sent');
  assert.deepEqual(payments(), [1, 1]);
});

test('control: an approved order that was never handed out is paid once after a restart, beside the rows of earlier orders', async (t) => {
  const { w, seller, order, payments } = await paidOrder(t);
  // A payment sent without the guard leaves a row that names no order.
  await w.open.journal.put('devnet/payment-key/TEST-unguarded', { stage: 'key-called' });
  const next = await w.order({ seller }), review = await w.approve(next).catch((error) => error);
  assert.equal(review.code, 'open_paid_order'); // the buyer is shown the earlier order and confirms it
  await w.open.service.acknowledgePaidOrders({ ...next, operationIds: [order.operationId] }, review.details.openPaidOrders);
  w.nonceDown = true;
  await step(() => w.approve(next));
  w.nonceDown = false;
  await w.putBack(null);
  assert.equal(w.stored(next).status, 'approved');
  assert.deepEqual([await goOn(w, next), payments()], [{ stop: 'sent' }, [2, 2]]);
});
