// Node e6af8f40's storage-write replies: its mempool broadcast reply, its refusal on a node that is not a staked
// validator, and its not-found lookup that names the block it searched through (endpointExecution.ts and
// transactionHandlers.ts there). The classifiers run directly, then through the real transport, boundary and durable
// journal against a scripted TEST node. No network, chain or funds.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { classifyStorageWriteSubmission, storageWriteAbsent } from '../src/devnet-demo/storage-write-recovery.mjs';
import { openDurableWalletJournal } from '../src/wallet/durable-journal.mjs';
import { boundedCreateWorld } from './helpers/native-create-boundary.mjs';
import { createReferenceBlockNode } from '../../../test/helpers/reference-block-node.mjs';
import { droppedAt, sendCommitment } from './helpers/windowed-commitment.mjs';
import { REFERENCE, sentCreate } from './helpers/used-number-node.mjs';
import { createWorld, JOB_IDS } from './helpers/native-create-world.mjs';
import { nodeStorageAnswer, nodeTransactionAnswer } from '../../../test/helpers/node-transaction-answer.mjs';

// The kept reference block, and the last block that could run the write: no signed network record is selected here, so the longer window counts.
const HASH = 'a'.repeat(64), R = 41, LAST = R + 11;
// The first gap before the same bytes may go out again, and a recovery's answer.
const GAP = 10 * 60_000;
const answered = (tx, reason) => ({ disposition: 'pending', hash: tx.hash, noResend: true, reason });
const mempoolReply = (hash, extra = {}) => ({ result: 200, response: null, require_reply: false,
  extra: { confirmationBlock: R + 1, lastBlockNumber: R, published: true, hash, disposition: 'mempool', ...extra } });
const notValidatorReply = () => ({ result: 400, require_reply: false, extra: { error: 'NOT_A_VALIDATOR' },
  response: { message: 'This node is not a staked validator and does not accept transactions; submit to a validator RPC' } });
const notFound = (extra) => ({ result: 404, response: null, require_reply: false, extra });
const unknownStatus = { result: 200, response: { state: 'unknown' }, require_reply: false, extra: '' };
const withoutKey = (reply, key) => { const extra = { ...reply.extra }; delete extra[key]; return { ...reply, extra }; };

// Mempool replies that must stay unknown, each built for the hash that was sent.
const unboundMempoolReplies = (hash) => [
  ['another hash', mempoolReply('b'.repeat(64))],
  ['another disposition', mempoolReply(hash, { disposition: 'relay' })],
  ['an extra key', mempoolReply(hash, { error: 'TEST' })],
  ...['hash', 'disposition'].map((key) => [`no ${key}`, withoutKey(mempoolReply(hash), key)]),
  ['another hash in the response', { ...mempoolReply(hash), response: { hash: 'b'.repeat(64) } }],
  ['another txHash in the response', { ...mempoolReply(hash), response: { txHash: 'b'.repeat(64) } }],
  ['an error in the response', { ...mempoolReply(hash), response: { hash, error: 'TEST' } }],
  ['a response without success', { ...mempoolReply(hash), response: { hash, success: false } }],
];
// Mempool replies that name the sent hash as taken: neither the other members of `extra` nor a filled response decide.
const takenMempoolReplies = (hash) => [
  ...['confirmationBlock', 'lastBlockNumber', 'published'].map((key) => [`no ${key}`, withoutKey(mempoolReply(hash), key)]),
  ['confirmationBlock null', mempoolReply(hash, { confirmationBlock: null })],
  ['published 1', mempoolReply(hash, { published: 1 })],
  ['the hash in the response', { ...mempoolReply(hash), response: { hash } }],
  ['a message in the response', { ...mempoolReply(hash), response: { message: 'Transaction applied, waiting for confirmation' } }],
];

// Not-found answers that never prove absence through R+11.
const nonProofs = [
  ['one block short', notFound({ reason: 'not_found', checkedThroughBlock: LAST - 1 })],
  ['no block', notFound({ reason: 'not_found' })],
  ['a negative block', notFound({ reason: 'not_found', checkedThroughBlock: -1 })],
  ['a fractional block', notFound({ reason: 'not_found', checkedThroughBlock: LAST + 0.5 })],
  ['an extra key', notFound({ reason: 'not_found', checkedThroughBlock: LAST, error: 'TEST' })],
  ['a failed lookup', { result: 500, response: null, require_reply: false, extra: { reason: 'lookup_failed', error: 'TEST' } }],
];

test('the mempool broadcast reply is accepted only when it names the hash that was sent, and both older replies stay unknown', () => {
  assert.equal(classifyStorageWriteSubmission(mempoolReply(HASH), HASH), 'accepted');
  assert.equal(classifyStorageWriteSubmission(mempoolReply(HASH, { published: false }), HASH), 'accepted');
  for (const [label, reply] of unboundMempoolReplies(HASH)) assert.equal(classifyStorageWriteSubmission(reply, HASH), 'unknown', label);
  for (const [label, reply] of takenMempoolReplies(HASH)) assert.equal(classifyStorageWriteSubmission(reply, HASH), 'accepted', label);
  // The reply envelope stays strict: an object of exactly four members, a known result and no reply asked for.
  for (const reply of [{ ...mempoolReply(HASH), result: 400 }, { ...mempoolReply(HASH), result: 202 }, { ...mempoolReply(HASH), require_reply: true }, { ...mempoolReply(HASH), unexpected: true }, null, 'accepted', [mempoolReply(HASH)]])
    assert.equal(classifyStorageWriteSubmission(reply, HASH), 'unknown', JSON.stringify(reply));
  assert.equal(classifyStorageWriteSubmission({ result: 200, response: { hash: HASH }, require_reply: false, extra: null }, HASH), 'unknown');
  assert.equal(classifyStorageWriteSubmission({ result: 200, response: { message: 'Transaction relayed to validators' }, require_reply: false, extra: { confirmationBlock: 1 } }, HASH), 'unknown');
});

test('the refusal of a node that is not a staked validator is its own definite answer, never an acceptance', () => {
  assert.equal(classifyStorageWriteSubmission(notValidatorReply(), HASH), 'refused-not-validator');
  for (const reply of [{ ...notValidatorReply(), result: 200 }, { ...notValidatorReply(), extra: { error: 'OTHER' } }, { ...notValidatorReply(), response: null }, { ...notValidatorReply(), extra: { error: 'NOT_A_VALIDATOR', hash: HASH } }])
    assert.notEqual(classifyStorageWriteSubmission(reply, HASH), 'refused-not-validator', JSON.stringify(reply));
});

test('a not-found lookup proves absence only once it reaches R+11 of the kept reference block, and the older answer keeps its reading', () => {
  for (const through of [LAST, R + 30]) assert.equal(storageWriteAbsent(unknownStatus, notFound({ reason: 'not_found', checkedThroughBlock: through }), R), true);
  for (const [label, answer] of nonProofs) assert.equal(storageWriteAbsent(unknownStatus, answer, R), false, label);
  for (const reference of [undefined, null, -1, 1.5, Number.MAX_SAFE_INTEGER]) assert.equal(storageWriteAbsent(unknownStatus, notFound({ reason: 'not_found', checkedThroughBlock: Number.MAX_SAFE_INTEGER }), reference), false, String(reference));
  for (const reference of [R, undefined]) assert.equal(storageWriteAbsent(unknownStatus, { result: 400, response: 'error', require_reply: false, extra: null }, reference), true);
});

const rows = async (c, tx) => [await c.journal.get(c.world.laneKey), await c.journal.get(`devnet/native-transfer/${tx.hash}`)];

/** A storage CREATE at nonce 1 confirmed against R whose broadcast the node answers with `broadcastReply(hash)`. */
async function sendAnswered(t, broadcastReply, referenceBlock = R) {
  const c = await boundedCreateWorld(t);
  c.referenceBlock = referenceBlock;
  c.sentBytes = [];
  c.nodeHook = (message, call) => { if (message === 'broadcastTx') c.sentBytes.push(JSON.stringify(call.data.response.data.transaction)); };
  c.answer = (message, call) => (message === 'broadcastTx' ? broadcastReply(call.data.response.data.transaction.hash) : undefined);
  const tx = await sendCommitment(c, R);
  return { c, tx };
}

// Inside the gap a recovery sends nothing; one gap after the send it sends the same bytes again, once.
async function sentAgainAfterGap(c, tx) {
  assert.deepEqual(await c.world.recover(tx), answered(tx, 'resend_not_due'));
  assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 }, 'nothing is sent inside the gap');
  c.elapsedMs = GAP;
  assert.deepEqual(await c.world.recover(tx), answered(tx, 'sent_again'));
  assert.deepEqual(await c.world.recover(tx), answered(tx, 'not_sent_again'));
  c.elapsedMs += 2 * GAP;
  assert.deepEqual(await c.world.recover(tx), answered(tx, 'not_sent_again'));
  assert.deepEqual(c.calls, { confirmTx: 2, broadcastTx: 2 }, 'one resend across both gaps');
  assert.deepEqual(c.sentBytes, [JSON.stringify(tx), JSON.stringify(tx)], 'the same signed bytes');
}

test('a mempool reply naming the sent hash is kept as accepted, and an in-window drop lets recovery resend once', async (t) => {
  const { c, tx } = await sendAnswered(t, (hash) => mempoolReply(hash));
  for (const row of await rows(c, tx)) assert.deepEqual([row.stage, row.storageWriteSubmission, row.storageWriteReferenceBlock], ['broadcast-accepted', 'accepted', R]);
  const dropped = droppedAt(R);
  c.answer = (message, call) => message === 'broadcastTx' ? mempoolReply(call.data.response.data.transaction.hash) : dropped(message);
  await sentAgainAfterGap(c, tx);
});

for (const [index, [label]] of unboundMempoolReplies(HASH).entries()) test(`a mempool reply with ${label} stays unknown, and recovery sends the same bytes again on a drop one gap later`, async (t) => {
  const { c, tx } = await sendAnswered(t, (hash) => unboundMempoolReplies(hash)[index][1]);
  for (const row of await rows(c, tx)) assert.equal(row.storageWriteSubmission, 'unknown');
  c.answer = droppedAt(R);
  await sentAgainAfterGap(c, tx);
});

for (const [index, [label]] of takenMempoolReplies(HASH).entries()) test(`a mempool reply with ${label} is kept as accepted, and recovery sends the same bytes again on a drop one gap later`, async (t) => {
  const { c, tx } = await sendAnswered(t, (hash) => takenMempoolReplies(hash)[index][1]);
  for (const row of await rows(c, tx)) assert.deepEqual([row.stage, row.storageWriteSubmission], ['broadcast-accepted', 'accepted']);
  c.answer = droppedAt(R);
  await sentAgainAfterGap(c, tx);
});

test('a node that is not a staked validator refuses the broadcast: the refusal is recorded, and recovery sends the same bytes again on a drop one gap later', async (t) => {
  const { c, tx } = await sendAnswered(t, () => notValidatorReply());
  for (const row of await rows(c, tx)) assert.deepEqual([row.stage, row.storageWriteSubmission], ['broadcast-answered', 'refused-not-validator']);
  c.answer = droppedAt(R);
  await sentAgainAfterGap(c, tx);
});

for (const [label, answer] of nonProofs) test(`a not-found lookup with ${label} is no absence proof and recovery sends nothing`, async (t) => {
  const { c, tx } = await sendAnswered(t, (hash) => mempoolReply(hash));
  const dropped = droppedAt(R);
  c.answer = message => message === 'getTxByHash' ? answer : dropped(message);
  c.elapsedMs = GAP;
  assert.deepEqual(await c.world.recover(tx), answered(tx, 'write_not_clearly_unknown'));
  assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
});

test('a not-found lookup is no absence proof for a write whose confirmation carried no reference block', async (t) => {
  const { c, tx } = await sendAnswered(t, (hash) => mempoolReply(hash), null);
  c.answer = (message) => (message === 'getTxByHash' ? notFound({ reason: 'not_found', checkedThroughBlock: Number.MAX_SAFE_INTEGER }) : undefined);
  c.elapsedMs = GAP;
  assert.deepEqual(await c.world.recover(tx), answered(tx, 'not_sent_again'));
  assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
  for (const row of await rows(c, tx)) assert.equal(row.storageWriteReferenceBlock, null);
  const replacement = await proveAndReplace(c, tx, LAST);
  assert.deepEqual(c.sentBytes, [JSON.stringify(tx), JSON.stringify(replacement)]);
});

const currentUnknownStatus = (checkedThroughBlock) => ({
  result: 404,
  response: { state: 'unknown', checkedThroughBlock },
  extra: { reason: 'not_found' },
  require_reply: false,
});

const statusNearMisses = [
  ['extra member', { ...currentUnknownStatus(LAST), unexpected: true }],
  ['checkedThroughBlock as text', currentUnknownStatus(String(LAST))],
  ['negative checkedThroughBlock', currentUnknownStatus(-1)],
  ['another reason', { ...currentUnknownStatus(LAST), extra: { reason: 'other' } }],
  ['result 200 with checkedThroughBlock', { result: 200, response: { state: 'unknown', checkedThroughBlock: LAST }, extra: '', require_reply: false }],
  ['result 404 with null', { result: 404, response: null, extra: { reason: 'not_found' }, require_reply: false }],
];

test('storageWriteAbsent accepts a current 404 unknown status only when checkedThroughBlock reaches R+11 and rejects near misses', () => {
  const txAbsent = notFound({ reason: 'not_found', checkedThroughBlock: LAST });
  const olderTxAbsent = { result: 400, response: 'error', require_reply: false, extra: null };
  for (const status of [unknownStatus, { ...unknownStatus, extra: null }, currentUnknownStatus(LAST), currentUnknownStatus(R + 20)]) {
    assert.equal(storageWriteAbsent(status, txAbsent, R), true);
    assert.equal(storageWriteAbsent(status, olderTxAbsent, R), true);
  }
  for (const height of [LAST - 1, R, 0]) {
    assert.equal(storageWriteAbsent(currentUnknownStatus(height), txAbsent, R), false, `status height ${height}`);
    assert.equal(storageWriteAbsent(currentUnknownStatus(height), olderTxAbsent, R), false, `older tx with status height ${height}`);
  }
  for (const reference of [undefined, null, -1, 1.5, Number.MAX_SAFE_INTEGER]) {
    assert.equal(storageWriteAbsent(currentUnknownStatus(Number.MAX_SAFE_INTEGER), txAbsent, reference), false, String(reference));
  }
  for (const [label, status] of statusNearMisses) {
    assert.equal(storageWriteAbsent(status, txAbsent, R), false, label);
    assert.equal(storageWriteAbsent(status, olderTxAbsent, R), false, label);
  }
});

// A sent CREATE closes at the head observed after its window. Only its own full
// proof allows another signature for the same job, address and account number.
async function proveAndReplace(c, tx, last, closingHead = last, reportDrop = false) {
  const before = { ...c.calls };
  const { address, signHex } = c.world.wallet;
  const chain = createReferenceBlockNode({ reviewed: true, head: last - 1, notFoundMode: '404', address, signHex });
  if (reportDrop) chain.reply = (message, data) => message === 'getTransactionStatus' && data.hash === tx.hash
    ? { result: 200, response: { state: 'dropped' }, require_reply: false, extra: '' } : undefined;
  c.answer = (message, call) => {
    if (['confirmTx', 'broadcastTx'].includes(message) || (message === 'getBlockByNumber' && call.data.blockNumber === 0)) return undefined;
    return chain.handle({ method: 'nodeCall', params: [call] });
  };
  assert.equal((await c.world.readback(tx.hash)).disposition, 'pending');
  for (const row of await rows(c, tx)) assert.equal(row.closing, undefined);
  chain.later(closingHead - last + 1);
  assert.equal((await c.world.readback(tx.hash)).disposition, 'pending');
  for (const row of await rows(c, tx)) assert.equal(row.closing.block.number, closingHead);
  c.restart();
  chain.later(15);
  assert.equal((await c.world.readback(tx.hash)).disposition, 'pending');
  await assert.rejects(c.world.lease(), { code: 'outcome_unknown' });
  chain.later(1);
  assert.deepEqual(await c.world.readback(tx.hash), {
    disposition: 'failed', hash: tx.hash, nonce: 1, noResend: true, resolved: true, neverExecuted: true,
  });
  assert.deepEqual(c.calls, before, 'proof and restart did not dispatch');
  c.referenceBlock = chain.head;
  c.world.syncAuthClock();
  const replacement = await sendCommitment(c, chain.head);
  assert.notEqual(replacement.hash, tx.hash);
  assert.equal(replacement.content.to, tx.content.to);
  assert.equal(replacement.content.nonce, tx.content.nonce);
  assert.deepEqual(chain.makeBlock([replacement]).executed, [replacement.hash]);
  chain.later();
  c.storageProgram = nodeStorageAnswer(replacement, { createdByTx: replacement.hash, interactionTxs: [replacement.hash] });
  const included = await c.world.readback(replacement.hash);
  assert.equal(included.disposition, 'included');
  assert.equal(included.receipt.hash, replacement.hash);
  assert.deepEqual(c.calls, { confirmTx: before.confirmTx + 1, broadcastTx: before.broadcastTx + 1 });
  return replacement;
}

test('a persistent drop of the seller commitment still needs its whole window before one replacement', async t => {
  const { c, tx } = await sendAnswered(t, hash => mempoolReply(hash));
  const replacement = await proveAndReplace(c, tx, LAST, LAST, true);
  assert.deepEqual(c.sentBytes, [JSON.stringify(tx), JSON.stringify(replacement)]);
});

test('a forgotten resend holds through the higher confirmation window and its replacement lands once', async t => {
  const { c, tx } = await sendAnswered(t, hash => mempoolReply(hash));
  c.referenceBlock = R + 4;
  c.answer = droppedAt(c.referenceBlock);
  await sentAgainAfterGap(c, tx);
  const replacement = await proveAndReplace(c, tx, LAST + 4);
  assert.deepEqual(c.sentBytes, [JSON.stringify(tx), JSON.stringify(tx), JSON.stringify(replacement)]);
});

test('the older unknown status and a miss through R+11 still require proof from the closing head', async t => {
  const { c, tx } = await sendAnswered(t, hash => mempoolReply(hash));
  c.elapsedMs = GAP;
  c.answer = message => message === 'getTxByHash' ? notFound({ reason: 'not_found', checkedThroughBlock: LAST }) : undefined;
  assert.deepEqual(await c.world.recover(tx), answered(tx, 'write_not_clearly_unknown'));
  assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
  const replacement = await proveAndReplace(c, tx, LAST, LAST + 2);
  assert.deepEqual(c.sentBytes, [JSON.stringify(tx), JSON.stringify(replacement)]);
});

test('recovery searches through the signed reference plus 11 when the confirmation is lower', async (t) => {
  const c = await boundedCreateWorld(t), sent = [];
  c.referenceBlock = R;
  c.nodeHook = (message, call) => { if (message === 'broadcastTx') sent.push(JSON.stringify(call.data.response.data.transaction)); };
  const tx = await sentCreate(c);
  assert.ok(tx.content.reference_block === REFERENCE && REFERENCE > R);
  c.elapsedMs = GAP;
  let through = REFERENCE + 10;
  c.answer = (message) => (message === 'getTransactionStatus' ? currentUnknownStatus(through)
    : message === 'getTxByHash' ? notFound({ reason: 'not_found', checkedThroughBlock: through }) : undefined);
  assert.deepEqual(await c.world.recover(tx), answered(tx, 'write_not_clearly_unknown'));
  assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
  through++;
  assert.deepEqual(await c.world.recover(tx), answered(tx, 'write_not_clearly_unknown'));
  assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
  const replacement = await proveAndReplace(c, tx, through);
  assert.deepEqual(sent, [JSON.stringify(tx), JSON.stringify(replacement)]);
});

test('a current 404 at R+11, a shorter search and near misses all hold the write until its own proof allows one replacement', async (t) => {
  const { c, tx } = await sendAnswered(t, (hash) => mempoolReply(hash));
  c.elapsedMs = GAP;
  c.answer = (message) => (message === 'getTransactionStatus' ? currentUnknownStatus(LAST - 1)
    : message === 'getTxByHash' ? notFound({ reason: 'not_found', checkedThroughBlock: LAST }) : undefined);
  assert.deepEqual(await c.world.recover(tx), answered(tx, 'write_not_clearly_unknown'));
  assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 }, 'below R+11 sends nothing');

  for (const [label, badStatus] of statusNearMisses) {
    c.answer = (message) => (message === 'getTransactionStatus' ? badStatus
      : message === 'getTxByHash' ? notFound({ reason: 'not_found', checkedThroughBlock: LAST }) : undefined);
    assert.deepEqual(await c.world.recover(tx), answered(tx, 'write_not_clearly_unknown'), label);
    assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 }, label);
  }

  c.answer = (message, call) => (message === 'getTransactionStatus' ? currentUnknownStatus(LAST)
    : message === 'getTxByHash' ? notFound({ reason: 'not_found', checkedThroughBlock: LAST })
    : message === 'broadcastTx' ? mempoolReply(call.data.response.data.transaction.hash) : undefined);
  assert.deepEqual(await c.world.recover(tx), answered(tx, 'write_not_clearly_unknown'));
  assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
  const replacement = await proveAndReplace(c, tx, LAST);
  assert.deepEqual(c.sentBytes, [JSON.stringify(tx), JSON.stringify(replacement)]);
});

test('a storage write that appears after two current 404 misses is read back pending twice and then included once without resending', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'storage-write-current-misses-'));
  const journal = openDurableWalletJournal({ path: join(dir, 'journal.sqlite'), mode: 'create' });
  t.after(() => { journal.close(); rmSync(dir, { recursive: true, force: true }); });
  let tx = null, misses = 0, broadcasts = 0;
  const world = createWorld({
    journal,
    referenceBlock: () => R,
    storageProgram: () => {
      const op = tx.content.data[1];
      return {
        success: true, owner: tx.content.from, storageAddress: tx.content.to, programName: op.programName,
        data: op.data, metadata: op.metadata, createdByTx: tx.hash, interactionTxs: [tx.hash],
      };
    },
    answer: (message, call) => {
      if (message === 'broadcastTx') {
        broadcasts += 1;
        return mempoolReply(call.data.response.data.transaction.hash);
      }
      if (message === 'getTransactionStatus') {
        if (misses < 2) {
          misses += 1;
          return currentUnknownStatus(R + 1);
        }
        return { result: 200, response: { state: 'included', blockNumber: R + 2 }, require_reply: false, extra: null };
      }
      if (message === 'getTxByHash') {
        if (misses < 2) return notFound({ reason: 'not_found', checkedThroughBlock: R + 1 });
        return { result: 200, response: nodeTransactionAnswer(tx, { blockNumber: R + 2 }), require_reply: false, extra: null };
      }
      if (message === 'getBlockByNumber' && call.data?.blockNumber === R + 2) {
        return { result: 200, response: { number: R + 2, status: 'confirmed', hash: 'b'.repeat(64), content: { ordered_transactions: [tx.hash] } }, require_reply: false, extra: null };
      }
      return undefined;
    },
  });
  tx = await world.makeCreate(JOB_IDS[0], 1);
  const lease = await world.lease();
  const confirmation = await world.confirm(tx);
  await world.broadcast(lease, confirmation, tx.hash);
  assert.equal((await world.readback(tx.hash)).disposition, 'pending');
  assert.equal((await world.readback(tx.hash)).disposition, 'pending');
  assert.equal(broadcasts, 1);
  const included = await world.readback(tx.hash);
  assert.equal(included.disposition, 'included');
  assert.equal(included.receipt.hash, tx.hash);
  assert.equal(broadcasts, 1);
});

test('a storage write whose block has no recorded result yet stays pending until resultCommittedInBlock reaches the next block', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'storage-write-uncommitted-result-'));
  const journal = openDurableWalletJournal({ path: join(dir, 'journal.sqlite'), mode: 'create' });
  t.after(() => { journal.close(); rmSync(dir, { recursive: true, force: true }); });
  let tx = null, committed = false, broadcasts = 0;
  const world = createWorld({
    journal,
    referenceBlock: () => R,
    storageProgram: () => {
      const op = tx.content.data[1];
      return {
        success: true, owner: tx.content.from, storageAddress: tx.content.to, programName: op.programName,
        data: op.data, metadata: op.metadata, createdByTx: tx.hash, interactionTxs: [tx.hash],
      };
    },
    answer: (message, call) => {
      if (message === 'broadcastTx') {
        broadcasts += 1;
        return mempoolReply(call.data.response.data.transaction.hash);
      }
      if (message === 'getTransactionStatus') {
        return {
          result: 200,
          response: committed
            ? { state: 'included', blockNumber: R + 2, checkedThroughBlock: R + 3, resultCommittedInBlock: R + 3 }
            : { state: 'included', blockNumber: R + 2, checkedThroughBlock: R + 2, resultCommittedInBlock: null },
          require_reply: false,
          extra: null,
        };
      }
      if (message === 'getTxByHash') {
        return { result: 200, response: nodeTransactionAnswer(tx, { blockNumber: R + 2 }), require_reply: false, extra: null };
      }
      if (message === 'getBlockByNumber' && call.data?.blockNumber === R + 2) {
        return { result: 200, response: { number: R + 2, status: 'confirmed', hash: 'b'.repeat(64), content: { ordered_transactions: [tx.hash] } }, require_reply: false, extra: null };
      }
      return undefined;
    },
  });
  tx = await world.makeCreate(JOB_IDS[0], 1);
  const lease = await world.lease();
  const confirmation = await world.confirm(tx);
  await world.broadcast(lease, confirmation, tx.hash);
  assert.equal((await world.readback(tx.hash)).disposition, 'pending');
  assert.equal(broadcasts, 1);
  committed = true;
  const included = await world.readback(tx.hash);
  assert.equal(included.disposition, 'included');
  assert.equal(included.receipt.hash, tx.hash);
  assert.equal(broadcasts, 1);
});

test('an unclear reply to a resend does not overwrite the saved submission or stage', async (t) => {
  const unclearReplies = [
    ['an unbound mempool reply', hash => unboundMempoolReplies(hash)[0][1]],
    ['a non-validator refusal', () => notValidatorReply()],
    ['an unrecognized 200 body', () => ({ result: 200, response: { message: 'TEST-unclear' }, require_reply: false, extra: null })],
  ];
  for (const [label, reply] of unclearReplies) {
    const { c, tx } = await sendAnswered(t, (hash) => mempoolReply(hash));
    const [beforeLane, beforeIntent] = await rows(c, tx);
    assert.deepEqual([beforeLane.stage, beforeLane.storageWriteSubmission, beforeLane.storageWriteSubmissionProfile],
      ['broadcast-accepted', 'accepted', beforeIntent.storageWriteSubmissionProfile]);
    const dropped = droppedAt(R);
    c.answer = message => message === 'broadcastTx' ? reply(tx.hash) : dropped(message);
    c.elapsedMs = GAP;
    assert.deepEqual(await c.world.recover(tx), answered(tx, 'sent_again'), label);
    c.elapsedMs += 2 * GAP;
    assert.deepEqual(await c.world.recover(tx), answered(tx, 'not_sent_again'), label);
    assert.deepEqual(c.sentBytes, [JSON.stringify(tx), JSON.stringify(tx)], label);
    for (const row of await rows(c, tx)) {
      assert.deepEqual([row.stage, row.storageWriteSubmission, row.storageWriteSubmissionProfile],
        ['broadcast-accepted', 'accepted', beforeIntent.storageWriteSubmissionProfile], `${label}: saved submission stays accepted`);
    }
  }
});
