// A wallet send of the payment evidence that answers only after the wallet journal's limit, while its transaction does land: before the
// limit, after it, or after a later command has continued the payment. The evidence is signed once and only its kept bytes are ever sent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { renameSync } from 'node:fs';
import { nativeTransfer } from './helpers/completed-source-cells.mjs';
import { assertReceipt, attempts, expiryWorld, ONE_OF_EACH } from './helpers/payment-expiry-world.mjs';

const WALLET_LIMIT_MS = 1_000, LIMIT = Object.freeze({ timeout: 120_000 });
// A paid host whose next wallet send is held at `point` past the journal's limit; `sends` holds the bytes of every send the node receives.
async function lateSendWorld(t, point, nativeOptions = {}) {
  const w = await expiryWorld(t, { nativeOptions: { walletTimeoutMs: WALLET_LIMIT_MS, ...nativeOptions } }), { node } = w.native, { receive } = node, sends = [];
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
async function openSend(t, nativeOptions) {
  const w = await lateSendWorld(t, 'walletSend', nativeOptions), first = await w.pay('first');
  assert.equal(first.status, 200, first.text);
  const { answer } = first.json.result;
  assert.deepEqual([answer.status, answer.anchorError?.code], ['held', 'wallet_broadcast_timeout'], first.text);
  assert.deepEqual([w.effects(), w.sends.length, attempts(w)], [{ ...ONE_OF_EACH, evidence: 0, deliverable: 0, deliveryEvidence: 0 }, 0, [{ status: null }]]);
  return w;
}

async function retryDuringSend(w) {
  const restore = nativeTransfer(w.native, w.s.txHash, () => null);
  try {
    const retry = await w.pay('retry'), { answer } = retry.json.result;
    assert.deepEqual([answer.status, answer.anchorError?.code, answer.anchorRefusal?.code],
      ['held', 'payment_readback_required', 'wallet_broadcast_timeout'], retry.text);
  } finally { restore(); }
}

test('an open evidence send keeps both reasons while the evidence is absent', LIMIT, async (t) => {
  const w = await openSend(t);
  await retryDuringSend(w);
  const work = w.agent().durableSessionOf(w.s.jobId).nativeEvidenceWork;
  assert.deepEqual([work.nativeReceipt, work.anchorError?.code, work.anchorRetryError?.code],
    [undefined, 'wallet_broadcast_timeout', 'payment_readback_required']);
  assert.deepEqual([w.effects().evidenceSigned, w.effects().evidenceSent, w.sends.length], [1, 1, 0]);
  await w.release();
});

test('a late evidence receipt clears both reasons before a later permit check', LIMIT, async (t) => {
  let ready = true;
  const w = await openSend(t, { reportText: () => {
    if (!ready) throw new Error('TEST report unavailable');
    return 'TEST report';
  } });
  await retryDuringSend(w);
  ready = false;
  await w.release();
  const read = await w.pay('read');
  assert.equal(read.json.result.answer.delivery.status, 'held', read.text);
  const work = w.agent().durableSessionOf(w.s.jobId).nativeEvidenceWork;
  assert.ok(work.nativeReceipt);
  assert.deepEqual(['anchorError' in work, 'anchorRetryError' in work], [false, false]);
  const file = w.native.receiptsFile;
  renameSync(file, file + '.saved');
  try {
    const later = await w.pay('later'), { answer } = later.json.result;
    assert.equal(answer.status, 'held', later.text);
    assert.match(answer.reason, /^seller_native_evidence_permit_unavailable/);
    assert.deepEqual(['anchorError' in answer, 'anchorRefusal' in answer], [false, false]);
  } finally { renameSync(file + '.saved', file); }
  assert.deepEqual([w.effects().evidenceSigned, w.effects().evidenceSent, w.sends.length], [1, 1, 1]);
});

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
