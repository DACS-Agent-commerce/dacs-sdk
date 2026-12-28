// Offline node at a known head inside the signed window. The account nonce stays at zero.
import assert from 'node:assert/strict';
import { nodeStorageAnswer, nodeTransactionAnswer } from '../../../../test/helpers/node-transaction-answer.mjs';
import { releaseNetworkInfo } from './network-info.mjs';

const reply = (response, extra = null, result = 200) => ({ result, response, extra, require_reply: false });

export function droppedAt(head = 1, info = releaseNetworkInfo) {
  return message => {
    if (message === 'getNetworkInfo') return reply(info());
    if (message === 'getLastBlockNumber') return reply(head);
    if (message === 'getTransactionStatus') return reply({ state: 'dropped' });
    if (message === 'getTxByHash') return reply(null, { reason: 'not_found', checkedThroughBlock: head }, 404);
  };
}

// Confirm and broadcast once. The caller scripts the node's answers during recovery.
export async function sendCommitment(c, jobId, referenceBlock = 1) {
  c.referenceBlock = referenceBlock;
  const tx = await c.world.makeCreateAt(jobId, 1, referenceBlock);
  const lease = await c.world.lease();
  await c.world.broadcast(lease, await c.world.confirm(tx), tx.hash);
  return tx;
}

// A counted or interrupted resend can still finish by inclusion of the original signed transaction.
export async function assertIncluded(c, tx, blockNumber) {
  c.answer = (message, call) => {
    if (message === 'getNetworkInfo') return reply(releaseNetworkInfo());
    if (message === 'getLastBlockNumber') return reply(blockNumber);
    if (message === 'getAddressNonce') return reply(tx.content.nonce);
    if (message === 'getTransactionStatus') return reply({ state: 'included', blockNumber });
    if (message === 'getTxByHash') return reply(nodeTransactionAnswer(tx, { blockNumber }));
    if (message === 'getBlockByNumber' && call.data.blockNumber === blockNumber) {
      return reply({ number: blockNumber, status: 'confirmed', hash: 'b'.repeat(64), content: { ordered_transactions: [tx.hash] } });
    }
  };
  c.storageProgram = { ...nodeStorageAnswer(tx), createdByTx: tx.hash, interactionTxs: [tx.hash] };
  const read = await c.world.readback(tx.hash);
  assert.deepEqual([read.disposition, read.receipt?.hash], ['included', tx.hash]);
  for (const key of [`devnet/native-transfer/${tx.hash}`, c.world.laneKey]) {
    const row = await c.journal.get(key);
    assert.deepEqual([row.stage, row.signedTransaction], ['observed', tx]);
  }
}

// The seller's signed and confirmed heights are still current.
export const referenceBlock = 1;
export function droppedCreateRead(message) {
  return droppedAt(referenceBlock)(message);
}
