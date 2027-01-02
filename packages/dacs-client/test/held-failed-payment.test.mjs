import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/wire-client-fixture.mjs';
import { RC35_COMMIT, RC35_VERSION } from '../../../test/helpers/rc35-node-answer.mjs';
import { networkInfoWithoutHashRule } from './helpers/network-info.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';
import { buildNativeTransferPayload } from '../src/dacs/wallet-transactions.mjs';
import { readPaymentForCancel } from '../src/dacs/payment-failure-read.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('./helpers/retained-native-lane-world-two-sided.mjs');
const { checkpoint } = await import('./helpers/payment-proof-world.mjs');

async function failed(t, twoSided) {
  const w = await retainedLaneWorld(t, standIns);
  const p = await w.seedCommitted('TEST-held-failure', { status: 'approved', twoSided, createNonce: 1 });
  const { operationId: id } = p, { buyer, seller, price, network } = w.operation(p).terms;
  const from = buyer.wallet, target = seller.payee, { amountOs } = price;
  const payload = buildNativeTransferPayload({ from, to: target, amountOs, nonce: 2, timestamp: w.clock, encoding: 'os-string' });
  const { payloadHash } = w.coordinates.save({ operationId: id, kind: 'dem-transfer', network, from, target, amountOs, nonceFence: 1, expectedNonce: 2, payload });
  w.ops.transition(id, 'approved', 'payment_handoff', { data: { nonceFence: 1, expectedNonce: 2, payloadHash, ...(twoSided && { proofStart: checkpoint(0) }) } });
  const signed = w.signedTransfer(p), txHash = signed.hash;
  await w.sendRecorded(p, { hash: txHash });
  w.node.set(p, { ...signed, mode: 'failed' });
  w.coordinates.reportHash(id, txHash);
  w.coordinates.recordObservation(id, { txHash, txStatus: 'failed', txNonce: 2, slotConsumed: false }, false);
  w.ops.transition(id, 'payment_handoff', 'payment_uncertain', { data: { txHash } });
  const read = () => readPaymentForCancel(w.operation(p), w.coordinates.get(id), {
    protocol: w.protocol, coordinates: w.coordinates, namedElsewhere: { get: () => null }, assertBoundDomain() {},
    verifySettlement: async operation => ({ operation, verification: { outcome: 'failure_proof_required' } }),
  });
  const used = () => w.history(p).filter(e => e.type === 'cancel_deferred').map(e => e.data.usedNonce);
  return { w, p, read, used, txHash };
}

test('failed payment readback saves only higher source numbers and never ends a held handoff on that evidence', async t => {
  const { w, p, read, used, txHash } = await failed(t, true);
  w.networkInfo = networkInfoWithoutHashRule(); // this node cannot prove that the failed hash is never applied again
  for (const [nonce, expected] of [[1, []], [3, [3]], [3, [3]], [2, [3]], [4, [3, 4]]]) {
    w.sourceNonce = nonce;
    assert.equal((await read()).held, true);
    assert.deepEqual(used(), expected);
    assert.equal(w.operation(p).status, 'payment_uncertain');
  }

  // An independently closed journal entry for the same failed payment can supply the missing proof.
  const key = 'devnet/native-transfer/' + txHash, record = await w.durable.get(key);
  const { number, hash } = w.native.block;
  await w.durable.put(key, { ...record, stage: 'failed', closing: { build: `${RC35_VERSION}@${RC35_COMMIT}`, forks: { l2psSettlement: 0, referenceBlockRoom10: true }, block: { number, hash } },
    failure: { blockNumber: number, blockHash: hash, nonceFence: 1, usedByFailure: true } });
  assert.ok((await read()).ended);
});

test('ordinary failed payment readback does not read or record the account number', async t => {
  const { w, read, used } = await failed(t, false);
  w.sourceNonce = 3;
  w.native.calls.length = 0;
  await read();
  assert.equal(w.native.calls.includes('getAddressNonce'), false);
  assert.deepEqual(used(), []);
});
