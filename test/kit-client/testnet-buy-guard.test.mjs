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

test('signing timeout leaves the exact call for the wallet to prove after restart', async t => {
  const p = await driverPayment(t);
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

for (const [problem, change] of [
  ['missing call details', ({ stage }) => ({ stage })],
  ['a different transaction hash', row => ({ ...row, hash: 'd'.repeat(64) })],
  ['a different request hash', row => ({ ...row, requestHash: 'e'.repeat(64) })],
]) {
  test('the wallet stays held after a signing timeout with ' + problem, async t => {
    const p = await driverPayment(t);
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
