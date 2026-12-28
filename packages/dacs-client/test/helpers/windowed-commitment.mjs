// Offline seller commitment on a known room-10 node. Keep the signed height distinct
// from the height the node returns when it confirms the transaction.
import { signedCreateContent, signedTransaction } from '../../../../test/helpers/node-transaction-answer.mjs';
import { JOB_IDS } from './native-create-world.mjs';
import { releaseNetworkInfo } from './network-info.mjs';

export async function commitment(world, referenceBlock = 1, nonce = 1) {
  const made = await world.makeCreate(JOB_IDS[0], nonce);
  const content = signedCreateContent(made.content, { referenceBlock });
  return { ...made, ...signedTransaction(content, world.wallet.signHex) };
}

export async function sendCommitment(c, referenceBlock = 1, nonce = 1) {
  const tx = await commitment(c.world, referenceBlock, nonce);
  const lease = await c.world.lease();
  await c.world.broadcast(lease, await c.world.confirm(tx), tx.hash);
  await c.world.release(lease);
  return tx;
}

// A dropped status alone is insufficient. The index must have searched exactly
// through the current head, both before confirmation and before dispatch.
export function droppedAt(head = 1) {
  const reply = (response, extra = null, result = 200) => ({ result, response, require_reply: false, extra });
  return message => {
    if (message === 'getNetworkInfo') return reply(releaseNetworkInfo());
    if (message === 'getLastBlockNumber') return reply(head);
    if (message === 'getTransactionStatus') return reply({ state: 'dropped' });
    if (message === 'getTxByHash') return reply(null, { reason: 'not_found', checkedThroughBlock: head }, 404);
  };
}

// Seed both retained copies as they stand after a confirmation with a height.
export async function retainCommitment(world, journal, tx, stage = 'broadcast-accepted', options = { signed: true }) {
  await world.retain(tx, stage, options);
  for (const key of [world.laneKey, `devnet/native-transfer/${tx.hash}`]) {
    const row = await journal.get(key);
    await journal.put(key, { ...row, storageWriteReferenceBlock: tx.content.reference_block });
  }
}

export async function sendThenDrop(c, height = 1, nonce = 1) {
  c.referenceBlock = height;
  const tx = await sendCommitment(c, height, nonce);
  c.answer = droppedAt(height);
  return tx;
}
