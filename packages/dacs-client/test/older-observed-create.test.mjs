// Each fixture holds the SQLite value bytes of the earlier client's intent and lane, in that order.
// Only the in-process TEST node can receive the next CREATE.
import { createWorld, JOB_IDS } from './helpers/native-create-world.mjs'; // installs the admission hook first
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mock, test } from 'node:test';
import { nodeStorageAnswer, nodeTransactionAnswer } from '../../../test/helpers/node-transaction-answer.mjs';
import { nativeWalletLaneKey } from '../src/wallet/devnet-native-transport.mjs';
import { memoryJournal } from './helpers/evidence-write-chain.mjs';
import { inPass } from './helpers/pass-context-fixture.mjs';

const reply = response => ({ result: 200, response, require_reply: false, extra: null });
const blockHash = 'b'.repeat(64);

// One writer per process. The next CREATE appends effect history under the lane lock,
// and its broadcast-started intent and lane become visible together.
function createJournal() {
  const journal = memoryJournal(), held = new Set();
  const { put, withWalletLock } = journal;
  journal.withOwnedOrAcquiredLane = (lane, work) => held.has(lane) ? work() : withWalletLock(lane, async () => {
    held.add(lane);
    try { return await work(); } finally { held.delete(lane); }
  });
  journal.appendUnderLock = async (lane, key, value) => {
    assert.ok(held.has(lane));
    assert.equal(await journal.get(key), undefined);
    await put(key, value);
  };
  journal.put = async (key, value) => {
    if (key.startsWith('devnet/native-transfer/') && value.stage === 'broadcast-started') {
      const lane = nativeWalletLaneKey(value.networkBinding, value.signedTransaction.content.from);
      assert.ok(held.has(lane));
      await put(lane, value);
    }
    await put(key, value);
  };
  return journal;
}

async function reader(writer, snapshot, blockNumber = 7) {
  const raw = readFileSync(new URL('./fixtures/observed-create/' + writer + '.jsonl', import.meta.url), 'utf8').trimEnd().split('\n');
  const [intent, lane] = raw.map(line => JSON.parse(line));
  assert.deepEqual([intent.stage, lane.stage], ['observed', 'observed']);
  const tx = intent.signedTransaction, journal = createJournal();
  let blocks = 0;
  const world = createWorld({
    journal,
    answer(message, call) {
      if (message === 'getTransactionStatus' && call.data.hash === tx.hash) return reply({ state: 'included', blockNumber });
      if (message === 'getTxByHash' && call.data.hash === tx.hash) return reply(nodeTransactionAnswer(tx, { blockNumber }));
      if (message === 'getBlockByNumber' && call.data?.blockNumber === blockNumber) {
        blocks++;
        return reply({ number: blockNumber, status: 'confirmed', hash: blockHash, content: { ordered_transactions: [tx.hash] } });
      }
    },
    storageProgram: () => nodeStorageAnswer(tx, { createdByTx: tx.hash, interactionTxs: [tx.hash] }),
  });
  const keys = ['devnet/native-transfer/' + tx.hash, world.laneKey];
  for (const [key, row] of snapshot ?? [[keys[0], intent], [keys[1], lane]]) await journal.put(key, row);
  const writes = mock.method(journal, 'put');
  const signs = ['signBytes', 'signHex', 'signText'].map(name => mock.method(world.wallet, name));
  const signatures = () => signs.map(fn => fn.mock.callCount());
  const unchanged = async () => {
    assert.deepEqual(await Promise.all(keys.map(async key => JSON.stringify(await journal.get(key)))), raw);
    assert.deepEqual(signatures(), [0, 0, 0]);
    assert.deepEqual(world.sent, { confirms: [], broadcasts: [] });
  };
  assert.notEqual(world.owner.getContext().connectionId, intent.networkBinding.connectionId);
  await unchanged();
  return { world, journal, tx, unchanged, writes, signatures, async read() {
    const before = blocks;
    const answer = await world.readback(tx.hash);
    assert.equal(answer.disposition, 'included');
    assert.equal(answer.noResend, true);
    assert.deepEqual(answer.receipt, intent.receipt);
    assert.equal(blocks, before + 1);
    // Both saves after the comparison must preserve the old connection, even on a fresh transport.
    assert.deepEqual(writes.mock.calls.map(call => call.arguments[0]), keys);
    writes.mock.resetCalls();
    await unchanged();
  } };
}

async function nextCreate({ world, journal, tx, signatures }) {
  const lease = await world.lease();
  const next = await world.makeCreate(JOB_IDS[1], tx.content.nonce + 1);
  assert.notEqual(next.hash, tx.hash);
  assert.equal(next.content.from, tx.content.from);
  assert.equal(next.content.nonce, tx.content.nonce + 1);
  await world.broadcast(lease, await world.confirm(next), next.hash);
  assert.deepEqual(signatures(), [1, 1, 2]); // artifact, transaction and two RPC authentications
  assert.deepEqual(world.sent, { confirms: [next.hash], broadcasts: [next.hash] });
  const lane = await journal.get(world.laneKey);
  assert.equal(lane.hash, next.hash);
  assert.equal(lane.stage, 'broadcast-accepted');
}

if (process.argv[2] === '--restart') {
  const c = await reader(process.argv[3], JSON.parse(readFileSync(0, 'utf8')));
  try {
    await c.read();
    await inPass({ operationClass: 'job-create', operationId: JOB_IDS[1], currentAuthorization: () => true }, () => nextCreate(c));
  } finally { await c.world.capability.close(); }
} else for (const writer of ['alpha.3', '8996ee84']) {
  test(writer + ' observed CREATE stays included twice and after restart, then the next CREATE goes through', async () => {
    const c = await reader(writer);
    try {
      await c.read();
      await c.read();
    } finally { await c.world.capability.close(); }
    const child = spawnSync(process.execPath, [import.meta.filename, '--restart', writer], {
      input: JSON.stringify(await c.journal.entries()), encoding: 'utf8', timeout: 60000,
    });
    assert.equal(child.status, 0, child.error?.message ?? child.stderr);
  });

  test(writer + ' observed CREATE at a different height reaches the saved observation check before either save', async t => {
    const c = await reader(writer, undefined, 8);
    t.after(() => c.world.capability.close());
    await assert.rejects(c.world.readback(c.tx.hash), {
      code: 'readback_unverified', message: 'the observed CREATE differs from the saved observation',
    });
    assert.equal(c.writes.mock.callCount(), 0);
    await c.unchanged();
  });
}
