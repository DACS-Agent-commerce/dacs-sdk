import assert from 'node:assert/strict';
import test from 'node:test';
import { sent, world } from './helpers/rfq-payment-world.mjs';
import { PAGE, lane, cancel, CANCELLED, handed, pageWallet } from './helpers/rfq-page-wallet.mjs';

const { paymentLane } = await import('../src/wallet/payment-key-end.mjs');
const { cancelledPaymentsKey } = await import('../src/wallet/devnet-native-transport.mjs');
const { canRepeatPayment } = await import('../src/wallet/rfq-payment-reuse.mjs');

test('Two jobs race for one cancelled payment. A signed copy holds even if the old key and cancellation reappear', async t => {
  const first = await world(t), { w, request } = await handed(first);
  await lane(first, w);
  assert.equal((await cancel(first, w)).cancelled, true);
  assert.deepEqual(await w.step('recover'), CANCELLED);
  const { key } = paymentLane(w.source, request.payload.content);
  const cancelKey = cancelledPaymentsKey(w.source.pins, request.payload.content.from);
  const old = await w.source.journal.get(key), list = await w.source.journal.get(cancelKey);
  const a = await w.agreeAgain('01M5YKPJG0248H248H248H248M'), b = await w.agreeAgain('01M5YKPJG0248H248H248H248N');
  const orders = [await a.open(PAGE), await b.open(PAGE)];
  const proofs = [await orders[0].approved(), await orders[1].approved()];
  const results = await Promise.all(orders.map((order, i) => order.step('pay', proofs[i])));
  const winners = results.map(r => r.value?.stage === 'handed');
  assert.equal(winners.filter(Boolean).length, 1, JSON.stringify(results.map(r => r.code)));
  const i = winners.indexOf(true), winner = orders[i], loser = orders[1 - i], f = [a, b][i];
  assert.equal(loser.coords(), null);
  const fresh = results[i].value.request;
  const answer = await pageWallet(f, winner, fresh);
  assert.equal(answer.success, true, JSON.stringify(answer.error));
  const { journal } = winner.source;
  assert.equal((await journal.get(key)).operationId, f.operationId);
  assert.equal((await loser.step('pay', proofs[1 - i])).ok, false);
  assert.deepEqual(sent(f), [1, 1, 1]);

  // Even the earlier intact pair cannot justify a repeat after a signature, intent and broadcast.
  await journal.put(key, old);
  await journal.put(cancelKey, list);
  assert.equal(await canRepeatPayment(winner.source, winner, winner.read(), fresh.payload), false);
  assert.deepEqual(sent(f), [1, 1, 1]);
});
