import { prove, rowsOf } from './helpers/used-number-node.mjs';
// Committed-inclusion and failed-result readback through the native transport,
// including broadcast polling, contradicting answers, supersession, and restart
// from the durable journal. No network, chain or funds.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { nodeInclusionAnswer, nodeInclusionForms, nodeTransactionAnswer, unreadableInclusions } from '../../../test/helpers/node-transaction-answer.mjs';

import { openDurableWalletJournal } from '../src/wallet/durable-journal.mjs';

import { boundedCreateWorld } from './helpers/native-create-boundary.mjs';
import { createWorld } from './helpers/native-create-world.mjs';
import { networkInfo, releaseNetworkInfo } from './helpers/network-info.mjs';

import { assertReleased, block, BLOCK as OTHER_BLOCK, envelope, LATE_BLOCK, released, sentCreate, usedNumber } from './helpers/used-number-node.mjs';

const BLOCK = 7;

const sha = (value) => createHash('sha256').update(value).digest('hex');
const ok = (response, extra = null) => ({ result: 200, response, require_reply: false, extra });

const UNREADABLE_STATUSES = (blockNumber) => [
  ...Object.entries(unreadableInclusions(blockNumber)),
  ['missing checkedThroughBlock', { state: 'included', blockNumber, resultCommittedInBlock: blockNumber + 1 }],
  ['extra member', nodeInclusionAnswer({ blockNumber }, { extra: true })],
  ['block zero with resultCommittedInBlock', nodeInclusionAnswer({ blockNumber: 0 })],
  ['negative blockNumber', { state: 'included', blockNumber: -1 }],
];

const UNVERIFIED_FAILED_STATUSES = (blockNumber) => [
  ['uncommitted result', { state: 'failed', blockNumber, checkedThroughBlock: blockNumber, resultCommittedInBlock: null }],
  ['no result past next block', { state: 'failed', blockNumber, checkedThroughBlock: blockNumber + 1, resultCommittedInBlock: null }],
  ['result past checkedThroughBlock', { state: 'failed', blockNumber, checkedThroughBlock: blockNumber, resultCommittedInBlock: blockNumber + 1 }],
  ['result in same block', { state: 'failed', blockNumber, checkedThroughBlock: blockNumber + 1, resultCommittedInBlock: blockNumber }],
  ['resultCommittedInBlock without blockNumber', { state: 'failed', resultCommittedInBlock: null }],
  ['extra member', { state: 'failed', extra: true }],
  ['a code without a message', { state: 'failed', blockNumber, code: 'TX_FAILED', checkedThroughBlock: blockNumber + 1, resultCommittedInBlock: blockNumber + 1 }],
  ['a code and message before the recorded result', { state: 'failed', blockNumber, code: 'TX_FAILED', message: 'reverted', checkedThroughBlock: blockNumber, resultCommittedInBlock: null }],
  ['a code and message with no result past the next block', { state: 'failed', blockNumber, code: 'TX_FAILED', message: 'reverted', checkedThroughBlock: blockNumber + 1, resultCommittedInBlock: null }],
];

// A native transfer that was sent and whose node now calls its body failed, in the confirmed block `answers` names.
async function failedTransferWorld(t, networkInfoAnswer = releaseNetworkInfo) {
  const dir = mkdtempSync(join(tmpdir(), 'committed-inclusion-native-fail-'));
  const journal = openDurableWalletJournal({ path: join(dir, 'journal.sqlite'), mode: 'create' });
  t.after(() => { journal.close(); rmSync(dir, { recursive: true, force: true }); });
  const answers = {};
  let bodyReads = 0;
  const world = createWorld({
    journal,
    answer: (message, call) => {
      if (message === 'getTxByHash') bodyReads += 1;
      return answers[message]?.(call);
    },
  });
  const content = {
    type: 'native', from: world.wallet.address, from_ed25519_address: world.wallet.address,
    to: `0x${'d'.repeat(64)}`, amount: '5', nonce: 1, timestamp: 1_900_000_000_000,
    data: ['native', { nativeOperation: 'send', args: [`0x${'d'.repeat(64)}`, '5'] }],
    transaction_fee: { network_fee: '0', rpc_fee: '0', additional_fee: '0', rpc_address: null },
  };
  const hash = sha(JSON.stringify(content));
  const tx = { hash, content, signature: { type: 'ed25519', data: world.wallet.signHex(hash) } };
  await world.retain(tx, 'broadcast-accepted');
  const failedBody = nodeTransactionAnswer(tx, { blockNumber: BLOCK, status: 'failed' });
  const confirmedWith = (...hashes) => (call) => (call.data?.blockNumber === BLOCK
    ? ok({ number: BLOCK, status: 'confirmed', hash: 'b'.repeat(64), content: { ordered_transactions: hashes } }, '') : undefined);
  answers.getTxByHash = () => ok(failedBody, '');
  answers.getBlockByNumber = confirmedWith(tx.hash);
  answers.getNetworkInfo = () => ok(networkInfoAnswer());
  const freeNonce = () => world.capability.binding({ phase: 'readback', address: world.wallet.address, hash: tx.hash, failedNonceFence: 0 });
  return { journal, answers, world, tx, hash, confirmedWith, freeNonce, bodyReads: () => bodyReads };
}

test('a payment that the node calls failed in a named block settles by its body and that block, and stays held at the saved fence', async (t) => {
  for (const [label, status] of [
    ['with its block', { state: 'failed', blockNumber: BLOCK }],
    ['with the recorded result', { state: 'failed', blockNumber: BLOCK, checkedThroughBlock: BLOCK + 1, resultCommittedInBlock: BLOCK + 1 }],
  ]) {
    const { journal, answers, world, tx, hash, confirmedWith, freeNonce } = await failedTransferWorld(t, networkInfo), failedBody = answers.getTxByHash;
    const held = { disposition: 'pending', hash, nonce: 1, noResend: true };
    answers.getTransactionStatus = () => ok(status, '');
    for (const [body, answer] of [['confirmed', ok(nodeTransactionAnswer(tx, { blockNumber: BLOCK }), '')], ['absent', ok(null, '')]]) {
      answers.getTxByHash = () => answer;
      assert.deepEqual([await world.readback(tx.hash), await freeNonce()], [held, held], `${label}: body ${body}`);
    }
    answers.getTxByHash = () => ok(nodeTransactionAnswer(tx, { blockNumber: BLOCK + 1, status: 'failed' }), '');
    await assert.rejects(freeNonce(), { code: 'readback_unverified' }, `${label}: body of another block`);
    answers.getTxByHash = failedBody;
    answers.getBlockByNumber = confirmedWith('e'.repeat(64));
    assert.deepEqual(await freeNonce(), held, `${label}: not in the block`);
    assert.deepEqual(await world.readback(tx.hash), held, `${label}: a plain read, not in the block`);
    answers.getAddressNonce = () => ok(1, '');
    assert.deepEqual(await freeNonce(), held, `${label}: not in the block, the number already used`);
    answers.getAddressNonce = () => ok(0, '');
    answers.getBlockByNumber = (call) => { if (call.data?.blockNumber === BLOCK) throw new Error('TEST block read down'); };
    assert.deepEqual(await world.readback(tx.hash), held, `${label}: a plain read, block not readable`);
    assert.equal((await journal.get(world.laneKey)).stage, 'broadcast-accepted', label);

    answers.getBlockByNumber = confirmedWith(tx.hash);
    assert.deepEqual(await world.readback(tx.hash), { ...held, disposition: 'failed', resolved: false }, label);
    assert.deepEqual(await freeNonce(), { ...held, disposition: 'failed', resolved: false }, label);
    assert.equal((await journal.get(world.laneKey)).stage, 'broadcast-accepted', label);
  }
});

test('withheld payment bytes remain unresolved on an unknown answer and pending without a block result', async (t) => {
  const { journal, answers, world, tx, hash } = await failedTransferWorld(t);
  for (const key of [world.laneKey, `devnet/native-transfer/${hash}`]) await journal.put(key, { ...await journal.get(key), stage: 'failed', failure: { withheld: true } });
  const held = { disposition: 'pending', hash, nonce: 1, noResend: true };
  for (const [label, status, expected] of [
    ['unknown', { state: 'unknown' }, { ...held, disposition: 'failed', resolved: false }],
    ['listed without result', nodeInclusionForms(BLOCK).pending, held],
    ['failed without result', { state: 'failed', blockNumber: BLOCK, checkedThroughBlock: BLOCK, resultCommittedInBlock: null }, held],
  ]) {
    answers.getTransactionStatus = () => ok(status, '');
    assert.deepEqual(await world.readback(tx.hash), expected, label);
  }
});

test('another transaction at the number leaves a storage write pending until its own closing window is proven', async (t) => {
  const c = await boundedCreateWorld(t);
  const tx = await sentCreate(c);
  const before = await rowsOf(c, tx);
  const otherForms = nodeInclusionForms(OTHER_BLOCK);

  for (const [label, status] of [['listed without result', otherForms.pending], ...UNREADABLE_STATUSES(OTHER_BLOCK)]) {
    const node = usedNumber(c);
    node.status = status;
    assert.equal((await prove(c, tx, node.hash)).disposition, 'pending', label);
    assert.deepEqual(await rowsOf(c, tx), before, label);
  }

  const node = usedNumber(c, { named: true });
  node.status = otherForms.committed;
  await assertReleased(c, tx, node, 'its own blocks are confirmed');

  // Once released, a failed record for the write requires a committed status too.
  node.head = LATE_BLOCK;
  node.late = block(LATE_BLOCK, [tx.hash]);
  node.ownBody = envelope(200, { hash: tx.hash, status: 'failed', blockNumber: LATE_BLOCK, content: structuredClone(tx.content), signature: tx.signature }, null);
  const lateForms = nodeInclusionForms(LATE_BLOCK);
  for (const [label, status] of [['listed without result', lateForms.pending], ...UNREADABLE_STATUSES(LATE_BLOCK), ...UNVERIFIED_FAILED_STATUSES(LATE_BLOCK)]) {
    node.ownStatus = envelope(200, status, '');
    assert.equal((await c.world.readback(tx.hash)).disposition, 'pending', `released: ${label}`);
  }
  node.ownStatus = envelope(200, lateForms.committed, '');
  assert.deepEqual(await c.world.readback(tx.hash), released(tx));
});
