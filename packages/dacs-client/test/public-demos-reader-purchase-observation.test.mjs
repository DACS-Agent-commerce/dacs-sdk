// The public reader has no retained native source, so it never settles a native purchase.
import test from 'node:test';
import { unprovedNativeSends } from '../../../test/helpers/unproved-native-sends.mjs';
import assert from 'node:assert/strict';
import { createPayDemSellerObserver } from '@kynesyslabs/dacs/seller/pay-dem-observer';
import { observedTransaction, observeTransaction } from '../src/dacs/transfer-record.mjs';
import { fakeNode, RPC_URL, TESTNET_IDENTITY } from './helpers/public-demos-reader-node.mjs';
import { HASH, WALLET, paymentAnswers, paymentBody, purchaseWorld } from './helpers/public-demos-reader-purchase.mjs';

const NO_SOURCE = { status: 'unavailable', reason: 'native source evidence unavailable from public reader' };

test('observePurchaseTransfer turns an included transfer into unavailable with no sourceDisposition', async () => {
  const reader = fakeNode({ answer: paymentAnswers() }).reader();
  const result = await reader.observePurchaseTransfer(HASH);
  assert.deepEqual(result, NO_SOURCE);
  assert.equal(Object.hasOwn(result, 'sourceDisposition'), false);
});

test('observeTransfer returns the same included transfer unchanged', async () => {
  const reader = fakeNode({ answer: paymentAnswers() }).reader();
  const result = await reader.observeTransfer(HASH);
  assert.equal(result.status, 'included');
  assert.equal(result.txHash, HASH);
  assert.equal(Object.hasOwn(result, 'sourceDisposition'), false);
});

test('the observer receives a null transaction reply unchanged and retains no body', async () => {
  const node = fakeNode({ answer: paymentAnswers() });
  let received;
  const observer = (read) => createPayDemSellerObserver({
    rpc: RPC_URL,
    fetchImpl: async (url, init) => {
      const response = await read(url, init);
      if (JSON.parse(init.body).params[0].message === 'getTxByHash') received = await response.clone().json();
      return response;
    },
  });
  const result = await observeTransaction(HASH, undefined, observer, node.fetchImpl, async () => null);
  assert.equal(received, null);
  assert.equal(result.status, 'unavailable');
  assert.equal(observedTransaction(result), null);
});

const inconsistent = paymentBody({ destination: WALLET });
// Each node answer and the observation status it gives.
for (const [status, answers, detail = ''] of [
  ['failed', paymentAnswers({ state: 'failed', body: { ...paymentBody(), status: 'failed' } })],
  ['unavailable', paymentAnswers({ state: 'failed' }), ' for a confirmed body under a failed status'],
  ['pending', paymentAnswers({ state: 'pending' })],
  ['not-found', paymentAnswers({ state: 'unknown' })],
  ['invalid', paymentAnswers({ body: inconsistent })],
  ['unavailable', paymentAnswers({ state: 'TEST-unsupported' })],
  ['unavailable', paymentAnswers({ body: { ...paymentBody(), hash: '2'.repeat(64) } }), ' for another transaction'],
]) {
  test(`observePurchaseTransfer passes a ${status} observation${detail} through unchanged`, async () => {
    const node = fakeNode({ answer: answers }), reader = node.reader();
    const hash = status === 'invalid' ? inconsistent.hash : HASH;
    const expected = await reader.observeTransfer(hash);
    assert.equal(expected.status, status);
    assert.deepEqual(await reader.observePurchaseTransfer(hash), expected);
  });
}

test('a native purchase read through the public reader stays unresolved and records no payment', async (t) => {
  const node = fakeNode({ answer: paymentAnswers() });
  const world = purchaseWorld(t, { chain: node.reader(), chainIdentity: TESTNET_IDENTITY, native: true,
    protocol: { nativePaymentSuperseded: async () => true, nativeIntentsSupersededBy: async () => [] } });
  const { verification } = await world.verify();
  assert.equal(verification.outcome, 'chain_unavailable');
  assert.deepEqual(verification.observation, NO_SOURCE);
  const state = world.state();
  assert.equal(state.operation.status, 'broadcast_reported');
  assert.equal(state.coordinate.verifiedAt, null);
  assert.equal(state.coordinate.reportedTxHash, HASH, 'the hash stays for a later readback');
  assert.equal(state.consumed, 0, 'no wallet nonce is recorded as consumed');
  assert.equal(node.requests.includes('getTxByHash'), true, 'the transfer itself was observed');
});

test('purchase verification waits for execution in the observed block and records the signed nonce once', async t => {
  const body = paymentBody();
  const node = fakeNode({ answer: paymentAnswers({ body }) });
  let extraReads = 0;
  const chain = { ...node.reader(), getTransaction: async () => {
    extraReads++;
    return { ...body, status: 'confirmed' };
  } };
  const world = purchaseWorld(t, { chain, chainIdentity: TESTNET_IDENTITY });
  body.status = 'included';
  await world.verify();
  assert.equal(world.state().consumed, 0);
  assert.equal(world.state().coordinate.verifiedAt, null);
  assert.equal(world.state().coordinate.reportedTxHash, HASH);
  body.status = 'confirmed';
  const { verification } = await world.verify();
  assert.equal(verification.outcome, 'verified');
  assert.equal(verification.observation.execution, 'executed');
  assert.equal(verification.observation.nonce, Number(body.content.nonce));
  assert.equal(verification.slotBlockNumber, body.blockNumber);
  assert.equal(world.state().consumed, 1);
  assert.equal((await world.verify()).verification.outcome, 'verified');
  assert.equal(world.state().consumed, 1);
  assert.equal(extraReads, 0);
  assert.equal(node.requests.filter(name => name === 'getTxByHash').length, 2);
});

test('purchase verification reads failure and ownership from the signed transfer in its block', async t => {
  for (const state of ['included', 'failed']) {
    const body = { ...paymentBody(), status: 'failed' };
    const node = fakeNode({ answer: paymentAnswers({ state, body }) });
    let extraReads = 0;
    const chain = { ...node.reader(), getTransaction: async () => {
      extraReads++;
      return { ...body, status: 'confirmed', content: { ...body.content, nonce: 8 } };
    } };
    const world = purchaseWorld(t, { chain, chainIdentity: TESTNET_IDENTITY });
    const { verification } = await world.verify();
    assert.equal(verification.outcome, 'execution_failed');
    assert.equal(verification.txNonce, Number(body.content.nonce));
    assert.equal(world.state().coordinate.observation.txStatus, 'failed');
    assert.equal(world.state().coordinate.reportedTxHash, HASH);
    assert.equal(world.state().operation.status, 'payment_uncertain');
    assert.equal(world.state().consumed, 0);
    assert.equal(extraReads, 0);
  }
});

for (const [label, change] of unprovedNativeSends) {
  test(`the public reader retains no executed body for a confirmed send with ${label}`, async t => {
    const body = paymentBody({ change });
    const chain = fakeNode({ answer: paymentAnswers({ body }) }).reader();
    const seen = await chain.observeTransfer(body.hash);
    assert.equal(seen.status, 'included');
    assert.equal(seen.txHash, body.hash);
    for (const key of ['execution', 'nonce', 'totalDebitOs']) assert.equal(Object.hasOwn(seen, key), false);
    assert.equal(observedTransaction(seen), null);
    const world = purchaseWorld(t, { chain, chainIdentity: TESTNET_IDENTITY, reportedTxHash: body.hash });
    assert.equal((await world.verify()).verification.outcome, 'transaction_unconfirmed');
    assert.equal(world.state().coordinate.verifiedAt, null);
    assert.equal(world.state().consumed, 0);
  });

  test(`the original signed reply after a reply with ${label} settles once without another payment`, async t => {
    const body = paymentBody(), original = structuredClone(body.content);
    const node = fakeNode({ answer: paymentAnswers({ body }) });
    const world = purchaseWorld(t, { chain: node.reader(), chainIdentity: TESTNET_IDENTITY });
    change(body.content);
    assert.equal((await world.verify()).verification.outcome, 'chain_unavailable');
    const { operation, coordinate, consumed } = world.state();
    assert.equal(operation.status, 'broadcast_reported');
    assert.equal(coordinate.reportedTxHash, HASH);
    assert.equal(coordinate.verifiedAt, null);
    assert.equal(consumed, 0);
    body.content = original;
    assert.equal((await world.verify()).operation.status, 'settled_verified');
    assert.equal((await world.verify()).verification.outcome, 'verified');
    assert.equal(world.state().consumed, 1);
    assert.equal(node.requests.filter(name => name === 'getTxByHash').length, 2);
  });
}

test('a saved verification without a debit total remains verified without a new transfer read', async t => {
  const body = paymentBody({ change: content => { delete content.gcr_edits; } });
  const node = fakeNode({ answer: paymentAnswers({ body }) });
  const verifiedObservation = { txHash: body.hash, observation: { status: 'included', execution: 'executed', nonce: 7 } };
  const world = purchaseWorld(t, { chain: node.reader(), chainIdentity: TESTNET_IDENTITY,
    status: 'settled_verified', reportedTxHash: body.hash, verifiedObservation });
  const saved = world.state().coordinate.verifiedAt;
  assert.ok(saved);
  const { operation, verification } = await world.verify();
  assert.equal(verification.outcome, 'verified');
  assert.equal(operation.status, 'settled_verified');
  assert.equal(verification.verifiedAt, saved);
  assert.deepEqual(node.requests, []);
});
