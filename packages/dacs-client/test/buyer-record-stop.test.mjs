import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { walletFactsSync } from '../src/dacs/unpaid-closing.mjs';
import { transferClaimsKey } from '../src/wallet/devnet-native-transport.mjs';
import { buyerWallet } from './helpers/buyer-record-stop.mjs';
import { listedBuild, reply } from './helpers/agreement-bridge-world.mjs';
import { EXECUTION_WINDOW_BLOCKS, SAFETY_MARGIN_BLOCKS } from '../src/wallet/storage-write-fate.mjs';

async function restart(t, at) {
  const dir = mkdtempSync(join(tmpdir(), 'record-cut-')), file = join(dir, 'public.json');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const child = spawnSync(process.execPath, [fileURLToPath(new URL('./helpers/buyer-record-stop.mjs', import.meta.url)), 'stop-record', at, file],
    { env: { ...process.env, NODE_TEST_CONTEXT: undefined, TMPDIR: dir }, encoding: 'utf8' });
  assert.equal(child.status, 77, child.stdout + child.stderr);
  const { path, tx } = JSON.parse(readFileSync(file));
  return { ...await buyerWallet(t, path), tx, record: tx.content.data[1].data };
}

function unpaid(w) {
  const wallet = w.tx.content.from;
  const claimsKey = transferClaimsKey(w.session.transport.pins, wallet);
  const facts = walletFactsSync(w.journal, { wallet, claimsKey, now: w.tx.content.timestamp });
  assert.deepEqual(facts, { signed: 'none', claim: 'none' });
}

async function nextPurchase(w) {
  unpaid(w);
  assert.deepEqual([w.counts.approvals, w.counts.inSign, w.node.confirms.length, w.node.broadcasts.length], [0, 0, 0, 0]);
  const next = await w.buy('01M5YKPJG0248H248H248H248H');
  assert.equal(next.status, 'native-read-visible', next.code);
  assert.deepEqual([w.counts.approvals, w.counts.inSign, w.node.broadcasts.length], [1, 1, 1]);
  assert.notEqual(w.node.broadcasts[0].hash, w.tx.hash);
}

for (const at of ['before-key', 'key', 'signed', 'sending', 'accepted']) test('read only after stop at ' + at + ', prove absence and use the next purchase', async t => {
  let w = await restart(t, at);
  const { node, record, tx } = w;
  unpaid(w);
  const last = tx.content.reference_block + EXECUTION_WINDOW_BLOCKS;
  const normal = node.intercept;
  let lie, missing, misses = 0, contradictions = 0;
  node.intercept = async row => {
    const call = row.body?.params[0];
    if (call?.message === 'getBlockByNumber' && call.data.blockNumber === last - 1 && missing) {
      misses++;
      return reply({ result: 404, response: null });
    }
    if (call?.message === 'getBlockByNumber' && call.data.blockNumber === last - 1 && lie) {
      const body = await (await normal(row)).json();
      contradictions++;
      body.response.content.ordered_transactions = [tx.hash];
      return reply(body);
    }
    return normal(row);
  };
  const lookup = async () => {
    const start = node.calls.length;
    const result = await w.read(record);
    const reads = node.calls.slice(start).map(c => c.body?.params[0]).filter(c => ['getTransactionStatus', 'getTxByHash'].includes(c?.message));
    assert.ok(reads.length);
    assert.ok(reads.every(c => c.data.hash === tx.hash));
    return result;
  };
  node.head = last - 1;
  for (let i = 0; i < 2; i++) assert.ok(!(await lookup()).ended);
  node.head = last;
  node.version = 'unknown-build';
  assert.ok(!(await lookup()).ended);
  Object.assign(node, listedBuild);
  assert.ok(!(await lookup()).ended);
  unpaid(w);
  node.head += SAFETY_MARGIN_BLOCKS + EXECUTION_WINDOW_BLOCKS;
  missing = true;
  assert.ok(!(await lookup()).ended);
  assert.ok(misses > 0);
  missing = false;
  lie = true;
  assert.ok(!(await lookup()).ended);
  assert.ok(contradictions > 0);
  assert.deepEqual([w.counts.approvals, w.counts.inSign, node.confirms.length, node.broadcasts.length], [0, 0, 0, 0]);
  await w.close();
  w = { ...await buyerWallet(t, w.path), tx };
  w.node.head = node.head;
  assert.equal((await w.read(record)).ended.hash, tx.hash);
  assert.equal((await w.read(record)).ended.hash, tx.hash);
  await nextPurchase(w);
});

test('after the broadcast, the original transaction resolves both journals and still passes receipt readback', async t => {
  const w = await restart(t, 'accepted');
  const { tx, record, node } = w;
  unpaid(w);
  node.applied.set(tx.hash, tx);
  node.nonce = tx.content.nonce;
  for (let i = 0; i < 2; i++) {
    const found = await (await w.read(record)).receiptOf(record);
    assert.equal(found.receipt.transactionRef.value, tx.hash);
  }
  const again = await (await w.read(record, false)).receiptOf(record);
  assert.equal(again.receipt.transactionRef.value, tx.hash);
  await nextPurchase(w);
});

const nextJob = '01M5YKPJG0248H248H248H248H';
const rows = w => w.journal.entriesSync().map(([, row]) => row);
const plan = w => rows(w).find(row => row?.artifactKind === 'CompositeVerificationRecord');
const calls = w => [w.counts.approvals, w.counts.inSign, w.node.confirms.length, w.node.broadcasts.length];

for (const code of ['write-fee-cap', 'writes_stopped', 'paid_approval_expired', 'paid_approval_height']) {
  test('a live buyer refusal releases only the unsigned request, then another purchase succeeds: ' + code, async t => {
    let w = await buyerWallet(t);
    let elapsed = 0;
    w.clock.monotonicNow = () => elapsed;
    w.controls.beforeRequest = () => {
      if (code === 'writes_stopped') w.controls.stopped = true;
      if (code === 'paid_approval_expired') elapsed += 1_000_000;
      if (code === 'paid_approval_height') w.node.afterHeadRead = () => { w.node.head += 20; };
    };
    const result = await w.buy(undefined, code === 'write-fee-cap' ? '1' : undefined);
    assert.equal(result.code, code);
    assert.deepEqual(calls(w), [1, 0, 0, 0]);
    assert.equal(plan(w).stage, 'denied-unsigned');
    const closed = rows(w).find(row => row?.stage === 'key-closed');
    const { artifact } = plan(w);
    const check = async () => {
      const { ended } = await w.read(artifact);
      assert.deepEqual(ended, { record: artifact, requestHash: closed.requestHash });
      await w.buy();
    };
    w.controls.stopped = false;
    delete w.controls.beforeRequest;
    delete w.node.afterHeadRead;
    await check();
    assert.deepEqual(calls(w), [1, 0, 0, 0]);
    await w.close();
    w = await buyerWallet(t, w.path);
    await check();
    assert.deepEqual(calls(w), [0, 0, 0, 0]);
    assert.equal((await w.buy(nextJob)).status, 'native-read-visible');
    assert.deepEqual(calls(w), [1, 1, 1, 1]);
  });
}

test('restart before processing a refusal cannot use the closed row alone', async t => {
  const w = await restart(t, 'refused');
  assert.ok(rows(w).some(row => row?.stage === 'key-closed'));
  w.node.head += EXECUTION_WINDOW_BLOCKS * 3;
  for (let i = 0; i < 2; i++) {
    assert.ok(!(await w.read(w.record)).ended);
    await w.buy();
    await assert.rejects(w.buy(nextJob), { code: 'wallet-fenced' });
  }
  assert.equal(plan(w).stage, 'handoff-issued');
  assert.deepEqual(calls(w), [0, 0, 0, 0]);
});

test('a refusal code without a wallet request cannot release a buyer check', async t => {
  const w = await buyerWallet(t);
  w.controls.skip = true;
  assert.equal((await w.buy()).code, 'writes_stopped');
  assert.equal(plan(w).stage, 'handoff-issued');
  assert.ok(!(await w.read(plan(w).artifact)).ended);
  await assert.rejects(w.buy(nextJob), { code: 'wallet-fenced' });
  assert.deepEqual(calls(w), [1, 0, 0, 0]);
});

test('the live proof needs its own closed request, which must stay readable', async t => {
  const w = await buyerWallet(t);
  let key, closed;
  // The wallet closes its own row before it answers. Another request with the same bytes takes the place of that row here.
  w.controls.afterRequest = async () => {
    [key, closed] = w.journal.entriesSync().find(([, row]) => row?.stage === 'key-closed');
    await w.journal.put(key, { stage: 'request-taken', requestHash: closed.requestHash, nonce: plan(w).nonce, requestId: 'different' });
  };
  assert.equal((await w.buy(undefined, '1')).code, 'write-fee-cap');
  const { artifact } = plan(w);
  assert.ok(!(await w.read(artifact)).ended);
  await assert.rejects(w.buy(nextJob), { code: 'wallet-fenced' });
  await w.journal.put(key, closed);
  assert.equal((await w.read(artifact)).ended.requestHash, closed.requestHash);
  await w.journal.put(key, { ...closed, requestHash: '0'.repeat(64) });
  assert.ok(!(await w.read(artifact)).ended);
  await assert.rejects(w.buy(nextJob), { code: 'wallet-fenced' });
  await w.journal.put(key, closed);
  delete w.controls.afterRequest;
  assert.equal((await w.buy(nextJob)).status, 'native-read-visible');
  assert.deepEqual(calls(w), [2, 1, 1, 1]);
});

test('writes stopped after the key cannot close unsigned even in the live process', async t => {
  const w = await buyerWallet(t);
  w.counts.afterKey = () => { w.controls.stopped = true; };
  const result = await w.buy();
  assert.equal(result.code, 'upstream_unavailable'); // the confirmation transport stopped after signing
  const { artifact } = plan(w);
  assert.equal(plan(w).stage, 'handoff-issued');
  delete w.counts.afterKey;
  w.controls.stopped = false;
  const { hash, referenceBlock } = rows(w).find(row => row?.stage === 'key-called');
  await w.buy();
  assert.ok(!(await w.read(artifact)).ended);
  await assert.rejects(w.buy(nextJob), { code: 'wallet-fenced' });
  assert.equal(w.counts.inSign, 1);
  w.node.head = referenceBlock + EXECUTION_WINDOW_BLOCKS;
  assert.ok(!(await w.read(artifact)).ended);
  w.node.head = referenceBlock + EXECUTION_WINDOW_BLOCKS * 2 + SAFETY_MARGIN_BLOCKS;
  assert.equal((await w.read(artifact)).ended.hash, hash);
  assert.equal((await w.buy(nextJob)).status, 'native-read-visible');
  assert.equal(w.counts.inSign, 2);
});
