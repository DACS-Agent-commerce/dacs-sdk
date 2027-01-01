import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { nativeWorld, PINS } from './helpers/native-effect-world.mjs';
import { bindFixture } from './fixtures/tp1-authority-reader.mjs';
import { nativeWalletLaneKey, createEffectHistory } from '../src/wallet/effect-history.mjs';
import { nativePayloadDigest } from '../src/wallet/payload-helpers.mjs';

async function setup(t) {
  const bound = await bindFixture(), w = nativeWorld(t, { bound, agreement: true });
  w.open();
  const tx = w.signedTransfer(1);
  const prior = w.signedTransfer(1, '2500000000', hash => hash, { ...tx.content.transaction_fee, rpc_fee: '0' });
  assert.notEqual(prior.hash, tx.hash);
  const bytes = Buffer.from(JSON.stringify(prior));
  const transfer = { nonce: 1, to: tx.content.to, amountOs: String(tx.content.amount), payloadDigest: await nativePayloadDigest(tx.content) };
  const record = { operationId: 'TEST-interrupted', lane: nativeWalletLaneKey(PINS, w.address),
    kind: 'native', paidWrite: true, debitOs: '1', pinVersion: bound.binding.profile.pinVersion };
  await w.boundary.signPass(record, async () => bytes);
  const start = () => createEffectHistory({ journal: w.journal() }).append({ ...record, passId: 'first',
    artifactHash: createHash('sha256').update(bytes).digest('hex'), state: 'dispatch-started' });
  const lease = async () => w.transport().binding({ phase: 'signature', binding: await w.bind(), address: w.address, transfer });
  return { w, tx, start, lease };
}

for (const stage of ['signature', 'confirmTx', 'broadcastTx']) {
  test('ordinary ' + stage + ' keeps the Phase 0 checks after an unmatched start', async t => {
    const { w, tx, start, lease } = await setup(t);
    if (stage === 'signature') {
      await start();
      await w.restart({});
    }
    const { leaseId } = await lease();
    if (stage === 'confirmTx') await start();
    const answer = await w.confirm(tx);
    if (stage === 'broadcastTx') await start();
    await w.prepareBroadcast(leaseId, tx.hash);
    await w.broadcast(answer);
    await w.release(leaseId);
    assert.deepEqual(w.node.broadcasts, [tx.hash]);
    await w.restart({});
    await assert.rejects(lease, { code: 'outcome_unknown' });
    assert.deepEqual(w.node.broadcasts, [tx.hash]);
    const read = await w.transport().binding({ phase: 'readback', address: w.address, hash: tx.hash });
    assert.equal(read.disposition, 'included');
    const next = await w.send(2);
    assert.deepEqual(w.node.broadcasts, [tx.hash, next.tx.hash]);
  });
}

test('ordinary cancellation checks the unissued proof, survives restart and leaves a different purchase free', async t => {
  const { w, tx, start, lease } = await setup(t);
  await start();
  let proofs = 0;
  const cancel = () => w.transport().cancelNativeTransfer({ address: w.address, operationId: 'TEST-cancel',
    payload: { content: tx.content }, unissued: async () => { proofs++; return true; } });
  for (let i = 0; i < 2; i++) {
    await w.restart({});
    assert.equal(await w.transport().nativeTransferClaimed(w.address, { content: tx.content }), null);
    assert.deepEqual(await cancel(), { cancelled: true, claimed: null });
    await assert.rejects(lease, { code: 'payment_cancelled' });
  }
  assert.equal(proofs, 2);
  assert.deepEqual(w.node.broadcasts, []);
  const next = w.signedTransfer(1, '3100000000'), { leaseId } = await w.lease();
  const confirmation = await w.confirm(next);
  await w.prepareBroadcast(leaseId, next.hash);
  await w.broadcast(confirmation);
  assert.deepEqual(w.node.broadcasts, [next.hash]);
});

test('ordinary cancellation and a named lease do not need a lane history reader', async t => {
  const { w, tx, lease } = await setup(t);
  let reads = 0;
  const journal = { ...w.journal(), entries() { reads++; throw new Error('TEST history unavailable'); } };
  w.open({}, { journal });
  const granted = await lease();
  await w.release(granted.leaseId);
  const result = await w.transport().cancelNativeTransfer({ address: w.address, operationId: 'TEST-no-reader',
    payload: { content: tx.content }, unissued: async () => true });
  assert.equal(result.cancelled, true);
  assert.equal(reads, 0);
});
