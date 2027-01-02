import assert from 'node:assert/strict';
import test from 'node:test';
import { sha256Hex } from '@kynesyslabs/dacs';
import { driverPayment, FIRST, END } from './testnet-buy-guard-fixture.mjs';

const stopped = { requests: 1, guards: 1, signatures: 1, sends: 0, payments: 0 };

function assertRegistered(p) {
  const { payloadHash, expectedNonce } = p.w.coordinates.get(p.operationId);
  assert.deepEqual(p.requests, [{ guard: payloadHash, prepared: {
    stage: 'prepared', operationId: p.operationId, requestHash: payloadHash, nonce: expectedNonce,
    createHash: p.current().state.protocol.agreement.anchorReceipt.transactionRef.value,
  } }]);
}

test('stop before the key leaves a registered, uncalled request that can be cancelled', async t => {
  const p = await driverPayment(t, 'before-key');
  assertRegistered(p);
  assert.equal((await p.keyRow())[1].call.stage, 'request-taken');
  assert.deepEqual(p.counts(), { ...stopped, signatures: 0 });
  await p.restart();
  assert.equal(await p.cancel(FIRST), true);
  assert.equal(p.current().status, 'cancelled');
  assert.deepEqual(p.counts(), { ...stopped, signatures: 0 });
});

test('resume lets the client cancel a closed unused payment request without asking the wallet again', async t => {
  const p = await driverPayment(t, 'closed-unused');
  assertRegistered(p);
  const [, row] = await p.keyRow();
  assert.equal(row.stage, 'key-closed');
  assert.equal(row.requestHash, p.requests[0].guard);
  assert.equal(row.causeCode, 'upstream_unavailable');
  assert.equal(p.record.stop.reason, 'unknown-outcome');
  await p.restart();
  const resumed = await p.run();
  assert.deepEqual(resumed.stop, { reason: 'refused', code: 'purchase_cancelled' });
  assert.equal(p.current().status, 'cancelled');
  assert.deepEqual(p.counts(), { ...stopped, signatures: 0 });
});

test('signing timeout leaves the exact call for the wallet to prove after restart', async t => {
  const p = await driverPayment(t, 'after-key', undefined, { rc35: true });
  assertRegistered(p);
  assert.equal(p.record.steps.find(s => s.step === 'payment-handoff').code, 'eb_sign_timeout');
  assert.deepEqual(p.counts(), stopped);
  assert.deepEqual(await p.history(), []);
  const [, called] = await p.keyRow();
  assert.equal(called.stage, 'key-called');
  assert.equal(called.requestHash, p.requests[0].guard);
  assert.equal(called.hash, p.signatures[0]);
  assert.equal(sha256Hex(called.contentJson), called.hash);
  assert.equal(called.referenceBlock, JSON.parse(called.contentJson).reference_block);
  await p.restart();
  assert.deepEqual((await p.keyRow())[1], called);
  for (const height of [FIRST - 1, FIRST, END - 1]) {
    assert.equal(await p.cancel(height), false);
    assert.notEqual(p.current().status, 'cancelled');
  }
  assert.equal(await p.cancel(END), true);
  assert.equal(p.current().status, 'cancelled');
  const [, ended] = await p.keyRow();
  assert.deepEqual(ended, { ...called, closing: ended.closing });
  assert.deepEqual(ended.closing.proof, { numberUsedBy: null, sameLogicalAddress: false });
  assert.deepEqual(p.counts(), stopped);
});

test('resume after a called key reaches the client cancellation and ends only with its proof', async t => {
  const p = await driverPayment(t, 'after-key', undefined, { rc35: true });
  const [, called] = await p.keyRow();
  assert.equal(called.stage, 'key-called');
  await p.restart();
  for (const height of [FIRST, END - 1]) {
    const { stop } = await p.runAt(height);
    assert.deepEqual([stop.reason, stop.code], ['unknown-outcome', 'payment_recovery_uncertain']);
    assert.notEqual(p.current().status, 'cancelled');
    // Only the client's own cancellation saves this closing block.
    assert.equal((await p.keyRow())[1].closing?.block.number, FIRST);
    await p.restart();
  }
  const ended = await p.runAt(END);
  assert.deepEqual(ended.stop, { reason: 'refused', code: 'purchase_cancelled' });
  assert.equal(p.current().status, 'cancelled');
  assert.deepEqual((await p.keyRow())[1].closing.proof, { numberUsedBy: null, sameLogicalAddress: false });
  assert.deepEqual(p.counts(), stopped);
});

for (const [problem, change] of [
  ['missing call details', ({ stage }) => ({ stage })],
  ['a different transaction hash', row => ({ ...row, hash: 'd'.repeat(64) })],
  ['a different request hash', row => ({ ...row, requestHash: 'e'.repeat(64) })],
]) {
  test('the wallet stays held after a signing timeout with ' + problem, async t => {
    const p = await driverPayment(t, 'after-key', undefined, { rc35: true });
    assertRegistered(p);
    const [key, called] = await p.keyRow();
    assert.equal(called.hash, p.signatures[0]);
    await p.w.durable.put(key, change(called));
    await p.restart();
    for (const height of [FIRST, END, END + 100]) assert.equal(await p.cancel(height), false);
    assert.notEqual(p.current().status, 'cancelled');
    assert.deepEqual(p.counts(), stopped);
  });
}
