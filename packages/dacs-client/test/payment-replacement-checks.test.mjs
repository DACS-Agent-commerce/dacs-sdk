import assert from 'node:assert/strict';
import test from 'node:test';
import { unsentWriteWorld } from './helpers/unsent-write-world.mjs';

async function closedPayment(t) {
  const w = await unsentWriteWorld(t);
  const lease = await w.lease(), tx = await w.payment(1);
  const confirmation = await w.confirm(tx);
  await w.prepareBroadcast(lease.leaseId, tx.hash);
  await w.broadcast(confirmation);
  w.chain.later(11);
  assert.equal((await w.read(tx)).disposition, 'pending');
  const [[lane, open]] = await w.rows();
  w.chain.later(16);
  assert.equal((await w.read(tx)).neverExecuted, true);
  const [[, closed], [intent]] = await w.rows();
  const { number } = closed.closing.block;
  w.chain.reorg(number - 1);
  w.chain.later(17);
  const replacement = { number, hash: w.chain.blockHash(number) };
  assert.notEqual(replacement.hash, closed.closing.block.hash);
  const read = async () => w.read(tx, { closingPair: {
    intent: await w.journal().get(intent), laneRow: await w.journal().get(lane), replacement,
  } });
  return { w, tx, lane, intent, open, closed, replacement, read };
}

test('a withheld pair can replace its interrupted closing block only on a full new proof', async t => {
  const w = await unsentWriteWorld(t);
  let start;
  await w.restart({ journal: w.faultyJournal((key, row) => {
    if (key.startsWith('devnet/native-transfer/') && row.stage === 'broadcast-started') {
      start = row;
      return true;
    }
    return false;
  }) });
  const lease = await w.lease(), tx = await w.payment(1);
  const confirmation = await w.confirm(tx);
  await w.prepareBroadcast(lease.leaseId, tx.hash);
  await assert.rejects(w.broadcast(confirmation), /TEST-journal-cut/);
  await w.restart();
  const records = await w.records(tx);
  assert.equal(records.at(-1).state, 'dispatch-withheld');
  const lane = records[0].lane, intent = 'devnet/native-transfer/' + tx.hash;
  const row = { ...start, stage: 'failed', failure: { withheld: true } };
  await w.plant(intent, row);
  await w.plant(lane, row);
  w.chain.later(11);
  await w.read(tx);
  const saved = await w.journal().get(intent), { number } = saved.closing.block;
  w.chain.reorg(number - 1);
  w.chain.later(1);
  const replacement = { number, hash: w.chain.blockHash(number) };
  const read = () => w.read(tx, { closingPair: { intent: saved, laneRow: saved, replacement } });
  assert.equal((await read()).disposition, 'pending');
  assert.deepEqual(await w.journal().get(lane), saved);
  w.chain.later(16);
  await read();
  const closed = await w.journal().get(intent);
  assert.deepEqual(closed.closing.block, replacement);
  assert.deepEqual(closed.failure, { blockNumber: number, nonceFence: 0 });
  assert.deepEqual(await w.journal().get(lane), closed);
  assert.deepEqual(w.chain.broadcasts, []);
});

test('a closing broadcast can prove a replacement before the final failed save', async t => {
  const { w, lane, intent, open, replacement, read } = await closedPayment(t);
  await w.plant(lane, open);
  await w.plant(intent, open);
  assert.equal((await read()).disposition, 'pending');
  if ((await w.journal().get(intent)).stage === open.stage) await read();
  const saved = await w.journal().get(intent);
  assert.equal(saved.stage, 'failed');
  assert.deepEqual(saved.closing.block, replacement);
  assert.equal(saved.closing.stage, open.stage);
  assert.deepEqual(await w.journal().get(lane), saved);
  assert.equal(w.chain.broadcasts.length, 1);
});

test('a replaced closing block cannot copy an old failed intent onto a still open lane', async t => {
  const { w, lane, intent, open, closed, read } = await closedPayment(t);
  await w.plant(lane, open);
  assert.equal((await read()).disposition, 'pending');
  assert.deepEqual(await w.journal().get(lane), open);
  assert.deepEqual(await w.journal().get(intent), closed);
  assert.equal(w.chain.broadcasts.length, 1);
});

test('a replaced legacy close without a dispatch stage checks payment status after history', async t => {
  const { w, tx, lane, intent, closed, read } = await closedPayment(t);
  delete closed.closing.stage;
  await w.plant(lane, closed);
  await w.plant(intent, closed);
  const { reply } = w.chain;
  let history = false, checked = false;
  w.chain.reply = (message, data) => {
    if (message === 'getTransactionHistory') history = true;
    if (history && message === 'getTransactionStatus' && data.hash === tx.hash) {
      checked = true;
      return { result: 200, response: { state: 'pending' }, require_reply: false, extra: null };
    }
    return reply(message, data);
  };
  // The first pass may only discard the previous window.
  await read();
  if (!history) await read();
  assert.ok(history);
  assert.ok(checked);
  assert.deepEqual(await w.journal().get(intent), closed);
  assert.deepEqual(await w.journal().get(lane), closed);
  assert.equal(w.chain.broadcasts.length, 1);
});
