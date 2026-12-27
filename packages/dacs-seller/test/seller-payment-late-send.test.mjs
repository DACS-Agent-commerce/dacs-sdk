// A wallet send of the payment evidence that answers only after the wallet journal's limit, while its transaction does land: before the
// limit, after it, or after a later command has continued the payment. The evidence is signed once and only its kept bytes are ever sent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { assertReceipt, attempts, expiryWorld, ONE_OF_EACH } from './helpers/payment-expiry-world.mjs';

const WALLET_LIMIT_MS = 1_000, LIMIT = Object.freeze({ timeout: 120_000 });
// A paid host whose next wallet send is held at `point` past the journal's limit; `sends` holds the bytes of every send the node receives.
async function lateSendWorld(t, point) {
  const w = await expiryWorld(t, { nativeOptions: { walletTimeoutMs: WALLET_LIMIT_MS } }), { node } = w.native, { receive } = node, sends = [];
  node.receive = (bytes) => { sends.push(bytes); return receive(bytes); };
  const held = w.native.hold(point);
  t.after(() => held.release());
  // The held send goes on, and whatever it still does has happened when this resolves.
  const release = async () => { held.release(); for (let turn = 0; turn < 50; turn++) await new Promise(setImmediate); };
  return { ...w, held, release, sends };
}
// The payment is finished: one signature, one evidence, one delivery, and a later command gets the same receipt with no new attempt.
async function assertPaidOnce(w, sent, ran) {
  await assertReceipt(w, await w.pay('last'));
  assert.deepEqual(w.effects(), { ...ONE_OF_EACH, evidenceSent: sent });
  assert.deepEqual([w.sends.length, new Set(w.sends).size], [sent, 1], 'every send carried the bytes that were signed once');
  assert.deepEqual(attempts(w), ran);
  w.agent().assertSettlementCredit(w.s.jobId);
}
// The first command's send is still open at the journal's limit and the node has nothing: the attempt ends without an outcome.
async function openSend(t) {
  const w = await lateSendWorld(t, 'walletSend'), first = await w.pay('first');
  assert.equal(first.status, 200, first.text);
  const { answer } = first.json.result;
  assert.deepEqual([answer.status, answer.anchorError?.code], ['held', 'wallet_broadcast_timeout'], first.text);
  assert.deepEqual([w.effects(), w.sends.length, attempts(w)], [{ ...ONE_OF_EACH, evidence: 0, deliverable: 0, deliveryEvidence: 0 }, 0, [{ status: null }]]);
  return w;
}

test('a send that answers after its limit, with its transaction in a block, is read back and not sent again', LIMIT, async (t) => {
  const w = await lateSendWorld(t, 'walletBroadcast');
  await assertReceipt(w, await w.pay('first'));
  await w.release();
  await assertPaidOnce(w, 1, [{ status: 200 }]);
});

test('a send that lands after its limit is read back by the next command and not sent again', LIMIT, async (t) => {
  const w = await openSend(t);
  await w.release();
  await assertPaidOnce(w, 1, [{ status: null }, { status: 200 }]);
});

test('a command that comes while an earlier send is still open sends the same signed bytes, and the earlier send changes nothing', LIMIT, async (t) => {
  const w = await openSend(t);
  await assertReceipt(w, await w.pay('second'));
  await w.release();
  await assertPaidOnce(w, 2, [{ status: null }, { status: 200 }]);
});
