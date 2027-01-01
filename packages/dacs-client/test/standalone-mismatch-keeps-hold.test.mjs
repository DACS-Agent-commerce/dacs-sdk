import test from 'node:test';
import assert from 'node:assert/strict';
import { bindFixture } from './fixtures/tp1-authority-reader.mjs';
import { nativeWorld } from './helpers/native-effect-world.mjs';
import { nativePayloadDigest } from '../src/wallet/payload-helpers.mjs';
import { setPaymentTime } from '../src/wallet/payment-time.mjs';

const makeTransfer = async tx => ({
  nonce: tx.content.nonce,
  to: tx.content.to,
  amountOs: String(tx.content.amount),
  payloadDigest: await nativePayloadDigest(tx.content),
});

test('transfer_mismatch leaves standalone clock running so expired A cannot be signed by an unnamed lease', async t => {
  const w = nativeWorld(t, { bound: await bindFixture(), agreement: true });
  w.open({});
  const { address } = w;
  const wallet = body => w.transport().walletBinding({ address, ...body }, w.authHeaders());
  const read = hash => wallet({ phase: 'readback', hash });
  const { binding } = await wallet({ phase: 'bind' });
  const lease = fields => wallet({ phase: 'signature', binding, ...fields });

  const txA = w.signedTransfer(w.node.nonce + 1);
  const transferA = await makeTransfer(txA);
  let left = 1234;
  setPaymentTime(w.journal(), address, transferA.payloadDigest, () => left);

  // Repeat mismatch twice; clock must stay armed.
  const count = w.node.confirms;
  for (let i = 0; i < 2; i++) {
    const named = await lease({ transfer: transferA });
    assert.equal(named.signWithinMs, left);
    const wrong = w.signedTransfer(txA.content.nonce, String(BigInt(txA.content.amount) + 1n + BigInt(i)));
    await assert.rejects(w.confirm(wrong), { code: 'transfer_mismatch' });
    await w.release(named.leaseId);
  }
  assert.equal(w.node.confirms, count);

  // Expire A: bind still reports timedPayment, unnamed lease and named retry are both refused.
  left = 0;
  assert.equal((await wallet({ phase: 'bind' })).timedPayment, true);
  await assert.rejects(lease(), { code: 'pay_time_over' });
  await assert.rejects(lease({ transfer: transferA }), { code: 'pay_time_over' });
  assert.equal(w.node.confirms, count);
  assert.equal(w.node.broadcasts.length, 0);

  // Transport restart on the same journal keeps the standalone clock armed.
  await w.transport().close();
  w.open({});
  const { binding: afterRestart, timedPayment } = await wallet({ phase: 'bind' });
  assert.equal(timedPayment, true);
  await assert.rejects(wallet({ phase: 'signature', binding: afterRestart }), { code: 'pay_time_over' });
  await assert.rejects(wallet({ phase: 'signature', binding: afterRestart, transfer: transferA }), { code: 'pay_time_over' });

  // Inclusion of A is not needed if A never ran: proven end here is a fresh window or cancellation.
  // Verify readback-freeing works when a fresh A is actually included.
  left = 1234;
  const namedA = await wallet({ phase: 'signature', binding: afterRestart, transfer: transferA });
  const confA = await w.confirm(txA);
  await w.prepareBroadcast(namedA.leaseId, txA.hash);
  await w.broadcast(confA);
  await w.release(namedA.leaseId);
  await assert.rejects(wallet({ phase: 'signature', binding: afterRestart }), { code: 'pay_time_over' });
  assert.equal((await read(txA.hash)).disposition, 'included');

  // After A's inclusion, the wallet is free again for the next purchase.
  const nextLease = await wallet({ phase: 'signature', binding: afterRestart });
  assert.equal(Object.hasOwn(nextLease, 'signWithinMs'), false);
  assert.equal(Object.hasOwn(nextLease, 'timedPayment'), false);
  await w.release(nextLease.leaseId);
  assert.equal(Object.hasOwn(await wallet({ phase: 'bind' }), 'timedPayment'), false);
  left = 0;
  await assert.rejects(wallet({ phase: 'signature', binding: afterRestart, transfer: transferA }), { code: 'pay_time_over' });
  const next = await w.send(w.node.nonce + 1);
  assert.equal((await read(next.tx.hash)).disposition, 'included');
});

test('transfer_mismatch leaves standalone clock running so a second payment B cannot be signed via an unnamed lease while A is open', async t => {
  const w = nativeWorld(t, { bound: await bindFixture(), agreement: true });
  w.open({});
  const { address } = w;
  const wallet = body => w.transport().walletBinding({ address, ...body }, w.authHeaders());
  const read = hash => wallet({ phase: 'readback', hash });
  const { binding } = await wallet({ phase: 'bind' });
  const lease = fields => wallet({ phase: 'signature', binding, ...fields });

  const txA = w.signedTransfer(w.node.nonce + 1);
  const transferA = await makeTransfer(txA);
  let left = 1234;
  setPaymentTime(w.journal(), address, transferA.payloadDigest, () => left);

  // l0 confirms A and is released before broadcast (A is still open).
  const l0 = await lease({ transfer: transferA });
  await w.confirm(txA);
  await w.release(l0.leaseId);

  // l1 declares A and presents a wrong native transfer -> transfer_mismatch.
  const l1 = await lease({ transfer: transferA });
  const wrong = w.signedTransfer(txA.content.nonce, String(BigInt(txA.content.amount) + 1n));
  await assert.rejects(w.confirm(wrong), { code: 'transfer_mismatch' });
  await w.release(l1.leaseId);

  // Second payment B via an unnamed lease must still be refused while A is open.
  assert.equal((await wallet({ phase: 'bind' })).timedPayment, true);
  await assert.rejects(lease(), { code: 'pay_time_over' });
  const beforeBroadcasts = w.node.broadcasts.length;

  // Complete A (inclusion via readback) -> wallet is free again.
  const lA = await lease({ transfer: transferA });
  const confA = await w.confirm(txA);
  await w.prepareBroadcast(lA.leaseId, txA.hash);
  await w.broadcast(confA);
  await w.release(lA.leaseId);
  await assert.rejects(lease(), { code: 'pay_time_over' });
  assert.equal((await read(txA.hash)).disposition, 'included');

  // Now B succeeds.
  const b = await w.send(w.node.nonce + 1);
  assert.equal((await read(b.tx.hash)).disposition, 'included');
  assert.equal(w.node.broadcasts.length, beforeBroadcasts + 2);
});

test('ordinary purchase without a standalone clock is unchanged', async t => {
  const w = nativeWorld(t, { bound: await bindFixture(), agreement: true });
  w.open({});
  const { address } = w;
  const wallet = body => w.transport().walletBinding({ address, ...body }, w.authHeaders());
  const read = hash => wallet({ phase: 'readback', hash });

  const bindAnswer = await wallet({ phase: 'bind' });
  assert.equal(Object.hasOwn(bindAnswer, 'timedPayment'), false);
  const ordinary = await wallet({ phase: 'signature', binding: bindAnswer.binding });
  assert.equal(Object.hasOwn(ordinary, 'timedPayment'), false);
  assert.equal(Object.hasOwn(ordinary, 'signWithinMs'), false);
  const tx = w.signedTransfer(w.node.nonce + 1);
  const conf = await w.confirm(tx);
  await w.prepareBroadcast(ordinary.leaseId, tx.hash);
  await w.broadcast(conf);
  await w.release(ordinary.leaseId);
  assert.equal((await read(tx.hash)).disposition, 'included');
});

test('transfer_mismatch leaves standalone clock running until saved cancellation frees the wallet', async t => {
  const w = nativeWorld(t, { bound: await bindFixture(), agreement: true });
  w.open({});
  const { address } = w;
  const wallet = body => w.transport().walletBinding({ address, ...body }, w.authHeaders());
  const read = hash => wallet({ phase: 'readback', hash });
  const { binding } = await wallet({ phase: 'bind' });
  const lease = fields => wallet({ phase: 'signature', binding, ...fields });

  const txA = w.signedTransfer(w.node.nonce + 1);
  const transferA = await makeTransfer(txA);
  setPaymentTime(w.journal(), address, transferA.payloadDigest, () => 1234);

  const l1 = await lease({ transfer: transferA });
  const wrong = w.signedTransfer(txA.content.nonce, String(BigInt(txA.content.amount) + 1n));
  await assert.rejects(w.confirm(wrong), { code: 'transfer_mismatch' });
  await w.release(l1.leaseId);
  await assert.rejects(lease(), { code: 'pay_time_over' });

  // A saved cancellation ends the payment; refusing A clears its standalone clock.
  const cancelled = await w.transport().cancelNativeTransfer({
    address,
    operationId: 'TEST-cancel-A',
    payload: { content: txA.content },
    unissued: async () => true,
  });
  assert.equal(cancelled.cancelled, true);
  await assert.rejects(lease({ transfer: transferA }), { code: 'payment_cancelled' });
  assert.equal(Object.hasOwn(await wallet({ phase: 'bind' }), 'timedPayment'), false);

  const txNext = w.signedTransfer(w.node.nonce + 1, '2500000002');
  const nextLease = await lease();
  assert.equal(Object.hasOwn(nextLease, 'signWithinMs'), false);
  assert.equal(Object.hasOwn(nextLease, 'timedPayment'), false);
  const nextConf = await w.confirm(txNext);
  await w.prepareBroadcast(nextLease.leaseId, txNext.hash);
  await w.broadcast(nextConf);
  await w.release(nextLease.leaseId);
  assert.equal((await read(txNext.hash)).disposition, 'included');
});
