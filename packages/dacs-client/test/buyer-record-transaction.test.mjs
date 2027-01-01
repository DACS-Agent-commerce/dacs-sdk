import test from 'node:test';
import assert from 'node:assert/strict';
import { demosSignedTransactionProofHash, sha256Hex } from '@kynesyslabs/dacs';
import { buyerNode } from './helpers/buyer-record-node.mjs';

const first = '01K0000000000000000000000A', next = '01K0000000000000000000000B';

async function ownProof(ports, { jobId, record }) {
  const { receiptOf } = await ports.records.fetch(jobId);
  const { receipt } = receiptOf(record);
  const proof = await ports.proofFor(jobId, record, receipt);
  assert.equal(proof.direction, 'own');
  return { proof, receipt };
}

test('buyer restores its own signed receipt row and preserves the execution evidence', async () => {
  const { state, purchase, restart } = buyerNode();
  const order = purchase(first, true);
  const { proof, receipt } = await ownProof(restart(), order);
  const expected = proof.journal.signedTransactionHash;
  assert.notEqual(demosSignedTransactionProofHash(state.row), expected);
  const { status, row } = await proof.readTransaction(order.hash);
  assert.equal(demosSignedTransactionProofHash(row), expected);
  assert.equal(sha256Hex(JSON.stringify(row.content)), order.hash);
  assert.deepEqual(row, { ...state.row, content: order.signed.content });
  assert.deepEqual(status, state.status);
  assert.equal(await proof.verifyReceipt(receipt), 'valid');
});

test('wrong hash, damaged content, foreign chain, conflicting or missing block and unreadable rows stay held until a clean read', async () => {
  const { state, purchase, restart } = buyerNode();
  const order = purchase(first, true);
  const { proof } = await ownProof(restart(), order);
  const row = state.row;
  for (const bad of [
    { ...row, hash: '0'.repeat(64) },
    { ...row, content: { ...row.content, nonce: '2' } },
    { ...row, content: { ...row.content, chainIdentity: 'a'.repeat(64) } },
    { ...row, content: order.signed.content, attrs: { reference_block: 4 } },
    { ...row, attrs: {} }, null,
  ]) {
    state.row = bad;
    await assert.rejects(proof.readTransaction(order.hash), { code: 'two_sided_transaction_unavailable' });
  }
  const foreign = { ...order.signed.content, network: 'another-network' };
  const hash = sha256Hex(JSON.stringify(foreign));
  state.row = { ...row, hash, content: foreign };
  await assert.rejects(proof.readTransaction(hash), { code: 'two_sided_transaction_unavailable' });
  state.row = row;
  await assert.rejects(proof.readTransaction(order.hash, AbortSignal.abort()), { name: 'AbortError' });
  for (const ports of [restart(), restart()]) {
    const current = await ownProof(ports, order);
    assert.deepEqual((await current.proof.readTransaction(order.hash)).row.content, order.signed.content);
  }
  const later = purchase(next, true);
  await assert.rejects(proof.readTransaction(order.hash), { code: 'two_sided_transaction_unavailable' });
  const { proof: fresh, receipt } = await ownProof(restart(), later);
  assert.equal(await fresh.verifyReceipt(receipt), 'valid');
  assert.deepEqual(state.pages, []);
});
