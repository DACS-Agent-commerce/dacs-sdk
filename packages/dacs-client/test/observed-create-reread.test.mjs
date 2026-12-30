// A seller can file the rows of an observed CREATE, so another read over a new connection leaves them as they are saved.
// No network, chain or funds.
import { BOUND_PIN_VERSION } from './helpers/transport-boundary.mjs'; // first: it installs the purchase-admission hook
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { sha256Hex } from '@kynesyslabs/dacs';
import { openDurableWalletJournal } from '../src/wallet/durable-journal.mjs';
import { nodeTransactionAnswer } from '../../../test/helpers/node-transaction-answer.mjs';
import { memoryJournal } from './helpers/evidence-write-chain.mjs';
import { createWorld, JOB_IDS } from './helpers/native-create-world.mjs';
import { inPass } from './helpers/pass-context-fixture.mjs';

const BLOCK = 7;
const ok = response => ({ result: 200, response, require_reply: false, extra: null });

async function createReader(journal, blockHash, { fromLane = false } = {}) {
  let tx, next = [], reads = 0, blockNumber = BLOCK;
  const answer = (message, call) => {
    if (message === 'getTransactionStatus') return ok({ state: 'included', blockNumber });
    if (message === 'getTxByHash') return ok(nodeTransactionAnswer(tx, { blockNumber }));
    if (message === 'getBlockByNumber' && call.data?.blockNumber === blockNumber) {
      reads++;
      const block = { number: blockNumber, status: 'confirmed', hash: blockHash, content: { ordered_transactions: [tx.hash] } };
      if (next.length) blockHash = next.shift();
      return typeof block.hash === 'function' ? block.hash(block) : ok(block);
    }
    return undefined;
  };
  const storageProgram = () => {
    const op = tx.content.data[1];
    return { success: true, owner: tx.content.from, storageAddress: tx.content.to, programName: op.programName, data: op.data, metadata: op.metadata, createdByTx: tx.hash, interactionTxs: [tx.hash] };
  };
  const connect = (store = journal) => createWorld({ journal: store, answer, storageProgram });
  const first = connect(), key = () => 'devnet/native-transfer/' + tx.hash;
  tx = fromLane ? (await journal.get(first.laneKey)).signedTransaction : await first.makeCreate(JOB_IDS[0], 1);
  return { connect, first, tx, key, reads: () => reads, setHeight(height) { blockNumber = height; },
    setHash(value, ...rest) { blockHash = value; next = rest; reads = 0; } };
}

async function observedCreate(journal, blockHash) {
  const reader = await createReader(journal, blockHash);
  const { first, tx, key } = reader;
  await first.retain(tx, 'broadcast-accepted');
  const included = await first.readback(tx.hash);
  assert.equal(included.disposition, 'included');
  const saved = [await journal.get(key()), await journal.get(first.laneKey)];
  assert.deepEqual(saved.map(row => row.stage), ['observed', 'observed']);
  await first.capability.close();

  return { ...reader, saved };
}

// Exit with the wallet lock held, after the new intent is durable but before the lane is written.
if (process.argv[2] === '--stop-before-lane') {
  const journal = openDurableWalletJournal({ path: process.argv[3], mode: 'create' });
  const { first, connect, tx, setHash, reads } = await observedCreate(journal, 'a'.repeat(64));
  const second = connect(), put = journal.put;
  journal.put = (name, row) => {
    if (name !== second.laneKey) return put(name, row);
    assert.equal(reads(), 2);
    for (const world of [first, second]) assert.deepEqual(world.sent, { confirms: [], broadcasts: [] });
    process.exit(42);
  };
  setHash('b'.repeat(64));
  await second.readback(tx.hash);
  assert.fail('the changed block hash did not reach the lane write');
}

test('another read of an observed seller CREATE over a new connection changes neither of its saved rows', async () => {
  assert.ok(BOUND_PIN_VERSION);
  const journal = memoryJournal();
  const blockHash = 'b'.repeat(64);
  const { connect, first, tx, key, saved } = await observedCreate(journal, blockHash);
  const second = connect();
  assert.notEqual(second.owner.getContext().connectionId, first.owner.getContext().connectionId);
  const again = await second.readback(tx.hash);
  assert.equal(again.disposition, 'included');
  assert.equal(again.receipt.hash, tx.hash);
  assert.deepEqual([await journal.get(key()), await journal.get(first.laneKey)], saved);
  assert.deepEqual([first.sent, second.sent], [{ confirms: [], broadcasts: [] }, { confirms: [], broadcasts: [] }]);
  await second.capability.close();
});

test('an active CREATE gains the verified block hash and refuses a different one', async t => {
  const journal = memoryJournal(), present = 'b'.repeat(64);
  const { connect, tx, key, saved, setHash } = await observedCreate(journal);
  assert.equal(saved[0].receipt.blockHash, null);
  const second = connect(), rows = async () => [await journal.get(key()), await journal.get(second.laneKey)];
  t.after(() => second.capability.close());
  setHash(present);
  const again = await second.readback(tx.hash);
  assert.equal(again.receipt.blockHash, present);
  const updated = await rows();
  assert.deepEqual(updated.map(row => row.receipt), [again.receipt, again.receipt]);
  setHash(undefined);
  assert.equal((await second.readback(tx.hash)).receipt.blockHash, null);
  setHash('c'.repeat(64), present);
  await assert.rejects(second.readback(tx.hash), { code: 'readback_unverified' });
  assert.deepEqual(await rows(), updated);
  assert.deepEqual(second.sent, { confirms: [], broadcasts: [] });
});

for (const [label, hash] of [['no hash', undefined], ['a different hash', 'b'.repeat(64)]]) {
  test('an observed CREATE at another height with ' + label + ' leaves both rows unchanged', async t => {
    const journal = memoryJournal();
    const { connect, tx, key, saved, setHeight, setHash, reads } = await observedCreate(journal, 'a'.repeat(64));
    const second = connect();
    t.after(() => second.capability.close());
    setHeight(BLOCK + 1);
    setHash(hash);
    await assert.rejects(second.readback(tx.hash), { code: 'readback_unverified' });
    assert.equal(reads(), 1);
    assert.deepEqual([await journal.get(key()), await journal.get(second.laneKey)], saved);
    assert.deepEqual(second.sent, { confirms: [], broadcasts: [] });
  });
}

test('two matching reads at the saved CREATE height replace only the block hash in both receipts', async t => {
  const journal = memoryJournal(), hash = 'b'.repeat(64);
  const { connect, tx, key, saved, setHash, reads } = await observedCreate(journal, 'a'.repeat(64));
  const second = connect();
  t.after(() => second.capability.close());
  setHash(hash);
  const receipt = { ...saved[0].receipt, blockHash: hash };
  assert.deepEqual((await second.readback(tx.hash)).receipt, receipt);
  assert.equal(reads(), 2);
  assert.deepEqual([await journal.get(key()), await journal.get(second.laneKey)].map(row => row.receipt), [receipt, receipt]);
  assert.deepEqual(second.sent, { confirms: [], broadcasts: [] });
});

test('one stray block hash leaves both observed CREATE rows unchanged through the next read', async t => {
  const journal = memoryJournal(), original = 'a'.repeat(64);
  const { connect, first, tx, key, saved, setHash, reads } = await observedCreate(journal, original);
  const second = connect(), before = JSON.stringify(saved);
  t.after(() => second.capability.close());
  const rows = async () => JSON.stringify([await journal.get(key()), await journal.get(second.laneKey)]);
  assert.deepEqual(saved.map(row => row.receipt.blockHash), [original, original]);

  setHash('b'.repeat(64), original);
  await assert.rejects(second.readback(tx.hash), { code: 'readback_unverified' });
  assert.equal(reads(), 2);
  assert.equal(await rows(), before);

  const again = await second.readback(tx.hash);
  assert.equal(reads(), 3);
  assert.equal(again.disposition, 'included');
  assert.deepEqual(again.receipt, saved[0].receipt);
  assert.equal(await rows(), before);
  for (const world of [first, second]) assert.deepEqual(world.sent, { confirms: [], broadcasts: [] });
});

test('unusable block hashes neither fill a missing hash nor replace a valid one', async t => {
  const journal = memoryJournal(), present = 'b'.repeat(64);
  const { connect, tx, key, saved, setHash } = await observedCreate(journal, '');
  assert.deepEqual(saved.map(row => row.receipt.blockHash), [null, null]);
  const second = connect(), rows = async () => [await journal.get(key()), await journal.get(second.laneKey)];
  t.after(() => second.capability.close());
  for (const invalid of ['g'.repeat(64), present.toUpperCase(), present.slice(1), present + '0', [present]]) {
    setHash(invalid);
    assert.equal((await second.readback(tx.hash)).receipt.blockHash, null);
    assert.deepEqual(await rows(), saved);
  }
  setHash(present);
  await second.readback(tx.hash);
  const updated = await rows();
  assert.deepEqual(updated.map(row => row.receipt.blockHash), [present, present]);
  setHash('');
  assert.equal((await second.readback(tx.hash)).receipt.blockHash, null);
  assert.deepEqual(await rows(), updated);
  assert.deepEqual(second.sent, { confirms: [], broadcasts: [] });
});

test('a reopened CREATE repairs the lane after a stop between the two saves and admits the next CREATE', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'dacs-observed-'));
  const path = join(directory, 'node2-transport.sqlite');
  let journal, retry;
  t.after(async () => {
    await retry?.capability.close();
    journal?.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const child = spawnSync(process.execPath, [import.meta.filename, '--stop-before-lane', path], { encoding: 'utf8', timeout: 30000 });
  assert.equal(child.status, 42, child.error?.message ?? child.stderr);

  journal = openDurableWalletJournal({ path, mode: 'open' });
  const fresh = 'b'.repeat(64), reader = await createReader(journal, fresh, { fromLane: true });
  const { tx, key, reads } = reader;
  retry = reader.first;
  const intent = await journal.get(key()), lane = await journal.get(retry.laneKey);
  assert.equal(lane.receipt.blockHash, 'a'.repeat(64));
  assert.deepEqual(intent.receipt, { ...lane.receipt, blockHash: fresh });

  const again = await retry.readback(tx.hash);
  assert.equal(reads(), 1);
  assert.equal(again.disposition, 'included');
  assert.deepEqual(again.receipt, intent.receipt);
  assert.deepEqual([await journal.get(key()), await journal.get(retry.laneKey)], [intent, intent]);

  await inPass({ operationClass: 'job-create', operationId: JOB_IDS[1], currentAuthorization: () => true }, async () => {
    const lease = await retry.lease();
    try {
      const next = await retry.makeCreate(JOB_IDS[1], tx.content.nonce + 1);
      assert.equal(next.content.from, tx.content.from);
      assert.notEqual(next.hash, tx.hash);
    } finally { await retry.release(lease); }
  });
  assert.deepEqual(retry.sent, { confirms: [], broadcasts: [] });
});

test('a valid block hash repairs an empty hash saved by an earlier wallet after reopen', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'dacs-observed-'));
  const path = join(directory, 'node2-transport.sqlite');
  let journal = openDurableWalletJournal({ path, mode: 'create' });
  t.after(() => { journal.close(); rmSync(directory, { recursive: true, force: true }); });
  const { connect, first, tx, key, setHash } = await observedCreate(journal);
  const keys = [key(), first.laneKey];
  for (const name of keys) {
    const row = await journal.get(name);
    row.receipt.blockHash = '';
    await journal.put(name, row);
  }
  journal.close();
  journal = openDurableWalletJournal({ path, mode: 'open' });
  const second = connect(journal), present = 'a'.repeat(64);
  t.after(() => second.capability.close());
  setHash(present);
  const again = await second.readback(tx.hash);
  assert.equal(again.receipt.blockHash, present);
  for (const name of keys) assert.deepEqual((await journal.get(name)).receipt, again.receipt);
  assert.deepEqual(second.sent, { confirms: [], broadcasts: [] });
});

for (const missing of ['first', 'second']) test('filed CREATE keeps its original bytes when the ' + missing + ' block omits its hash', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'dacs-observed-'));
  const journal = openDurableWalletJournal({ path: join(directory, 'node2-transport.sqlite'), mode: 'create' });
  t.after(() => { journal.close(); rmSync(directory, { recursive: true, force: true }); });
  const present = 'b'.repeat(64), initial = missing === 'first' ? undefined : present;
  const { connect, tx, key, saved, setHash } = await observedCreate(journal, initial);
  assert.equal(saved[0].receipt.blockHash, initial ?? null);
  const db = new DatabaseSync(journal.path);
  try {
    const { digest } = db.prepare('SELECT digest FROM records WHERE key = ?').get(key());
    const pair = [[journal.journalId, JSON.stringify([digest])], ['other', JSON.stringify([sha256Hex('artifact')])]];
    const batch = sha256Hex(JSON.stringify(pair.sort()));
    for (const [id, value] of pair) db.prepare('INSERT INTO meta VALUES (?, ?)').run('archive/' + id + '/batch/' + batch, value);
  } finally { db.close(); }
  assert.equal(journal.usage(() => null).rows.find(row => row.key === key()).archived, true);
  const second = connect(), next = missing === 'first' ? present : undefined;
  setHash(next);
  const again = await second.readback(tx.hash);
  assert.equal(again.disposition, 'included');
  assert.equal(again.receipt.blockHash, next ?? null);
  if (initial) {
    setHash('c'.repeat(64), present);
    await assert.rejects(second.readback(tx.hash), { code: 'readback_unverified' });
    setHash('c'.repeat(64));
    const fresh = await second.readback(tx.hash);
    assert.equal(fresh.receipt.blockHash, 'c'.repeat(64));
  }
  assert.equal(JSON.stringify([await journal.get(key()), await journal.get(second.laneKey)]), JSON.stringify(saved));
  assert.deepEqual(second.sent, { confirms: [], broadcasts: [] });
  await second.capability.close();
});

for (const fault of ['disagree', 'wrong height', 'missing transaction', 'failed read', 'changed connection']) {
  test('an observed CREATE needs two matching blocks on one connection: ' + fault, async t => {
    const directory = mkdtempSync(join(tmpdir(), 'dacs-observed-'));
    const path = join(directory, 'node2-transport.sqlite');
    let journal = openDurableWalletJournal({ path, mode: 'create' });
    t.after(() => { journal.close(); rmSync(directory, { recursive: true, force: true }); });
    const first = 'a'.repeat(64), fresh = 'b'.repeat(64);
    const { connect, tx, key, saved, setHash, reads } = await observedCreate(journal, first);
    const second = connect(), rows = async () => [await journal.get(key()), await journal.get(second.laneKey)];
    setHash(fresh, block => {
      if (fault === 'failed read') return { result: 500, response: null };
      if (fault === 'wrong height') block.number = BLOCK + 1;
      if (fault === 'missing transaction') block.content.ordered_transactions = [first];
      if (fault === 'changed connection') {
        const original = second.owner.getContext;
        second.owner.getContext = () => ({ ...original(), connectionId: 'other-connection' });
      }
      return ok({ ...block, hash: fault === 'disagree' ? 'c'.repeat(64) : fresh });
    });
    await assert.rejects(second.readback(tx.hash), { code: 'readback_unverified' });
    assert.equal(reads(), 2);
    assert.deepEqual(await rows(), saved);
    assert.deepEqual(second.sent, { confirms: [], broadcasts: [] });
    await second.capability.close();

    const retry = connect();
    setHash(fresh);
    const answer = await retry.readback(tx.hash);
    assert.equal(reads(), 2);
    assert.equal(answer.receipt.blockHash, fresh);
    assert.deepEqual((await rows()).map(row => row.receipt), [answer.receipt, answer.receipt]);
    assert.deepEqual(retry.sent, { confirms: [], broadcasts: [] });
    await retry.capability.close();
    journal.close();
    journal = openDurableWalletJournal({ path, mode: 'open' });
    assert.deepEqual((await rows()).map(row => row.receipt), [answer.receipt, answer.receipt]);
  });
}
