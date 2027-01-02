// A signed payment that never left the wallet is ended by two proofs together: the rows and the whole dispatch history show no
// send, and the chain shows that the payment never ran and no longer can. Until then it stays as it is, and from the moment it is closed
// its bytes are never confirmed or sent again.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { outcome, unsentWriteWorld } from './helpers/unsent-write-world.mjs';
import { createWorld, JOB_IDS } from './helpers/native-create-world.mjs';
import { evidenceAdapter, evidenceChain, evidenceOf, pins } from './helpers/evidence-write-chain.mjs';
import { openDurableWalletJournal } from '../src/wallet/durable-journal.mjs';
import { createEffectHistory } from '../src/wallet/effect-history.mjs';
import { keepsUnsentNumber } from '../src/wallet/native-dispatch-history.mjs';

const RELEASED = tx => ({ disposition: 'failed', hash: tx.hash, nonce: tx.content.nonce, noResend: true, resolved: true, neverExecuted: true });
const CODE = expected => error => error.code === expected;

// A payment the wallet signed and the node confirmed, whose lease ended before the broadcast: no row names it.
async function confirmedOnly(t, options) {
  const w = await unsentWriteWorld(t, options);
  const lease = await w.lease(), tx = await w.payment(1);
  await w.confirm(tx);
  await w.release(lease.leaseId);
  assert.deepEqual(await w.rows(), []);
  return { w, tx };
}

test('a signed payment refused before its send is released once the chain shows it can never run, also after a restart, and nothing is sent', async t => {
  const { w, tx } = await confirmedOnly(t);
  // Its reference block is 100: the last block that can run it is 111.
  w.chain.later(10);
  assert.equal(await outcome(w.read(tx)), 'not_issued');
  assert.deepEqual(await w.rows(), []);
  w.chain.later(1);
  assert.equal((await outcome(w.read(tx))).disposition, 'pending');
  await w.restart();
  // The closing block is 111; 11 blocks of the window and 5 more follow it.
  w.chain.later(15);
  assert.equal((await outcome(w.read(tx))).disposition, 'pending');
  w.chain.later(1);
  assert.deepEqual(await outcome(w.read(tx)), RELEASED(tx));
  await w.restart();
  assert.deepEqual(await outcome(w.read(tx)), RELEASED(tx));
  assert.deepEqual(w.chain.broadcasts, []);
});

test('the bytes of a closed payment are never confirmed or sent again, and another payment takes its number', async t => {
  const { w, tx } = await confirmedOnly(t);
  w.chain.later(11);
  await w.read(tx);
  const confirms = w.chain.confirms.length, lease = await w.lease();
  await assert.rejects(w.confirm(tx), CODE('outcome_unknown'));
  await w.release(lease.leaseId);
  assert.equal(w.chain.confirms.length, confirms);
  w.chain.later(16);
  assert.deepEqual(await outcome(w.read(tx)), RELEASED(tx));
  const next = await w.lease(), other = await w.payment(1);
  const confirmation = await w.confirm(other);
  await w.prepareBroadcast(next.leaseId, other.hash);
  assert.equal((await w.broadcast(confirmation)).result, 200);
  assert.deepEqual(w.chain.broadcasts.map(({ hash }) => hash), [other.hash]);
});

// Another transaction stands at its number from block 101 on. That releases nothing; its own blocks do.
async function releasedByItsOwnBlocks({ w, tx }) {
  assert.equal(await outcome(w.read(tx)), 'not_issued');
  assert.deepEqual(await w.rows(), []);
  for (const blocks of [10, 15]) {
    w.chain.later(blocks);
    assert.equal((await outcome(w.read(tx))).disposition, 'pending');
  }
  w.chain.later(1);
  assert.deepEqual(await outcome(w.read(tx)), RELEASED(tx));
  assert.deepEqual(w.chain.broadcasts, []);
}

test('a payment whose number another transaction used stays as it is until its own blocks show that it can never run', async t => {
  const world = await confirmedOnly(t);
  world.w.chain.spend();
  await releasedByItsOwnBlocks(world);
});

for (const [name, change] of [
  ['the history may hold a send', async ({ w, tx }) => {
    const [signed] = await w.records(tx);
    await w.history.append({ ...signed, passId: 'TEST-pass', state: 'dispatch-started' });
  }],
  ['the payment signed no reference block', null],
  ['the node names no reference-block rule', async ({ w }) => { const { reply } = w.chain; w.chain.reply = (message, data) => (message === 'getNetworkInfo'
    ? { result: 200, response: { forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } }, chainId: 1 }, require_reply: false, extra: null } : reply(message, data)); }],
]) {
  test(`a signed payment stays as it is while ${name}`, async t => {
    let world;
    if (change === null) {
      const w = await unsentWriteWorld(t), lease = await w.lease(), tx = w.signedTransfer(1);
      await w.confirm(tx);
      await w.release(lease.leaseId);
      world = { w, tx };
    } else {
      world = await confirmedOnly(t);
      await change(world);
    }
    const { w, tx } = world;
    for (const blocks of [11, 16, 40]) {
      w.chain.later(blocks);
      assert.equal(await outcome(w.read(tx)), 'not_issued');
    }
    assert.deepEqual(await w.rows(), []);
  });
}

test('a pending direct read with no intent cannot leave an unsent mark', async t => {
  const { w, tx } = await confirmedOnly(t);
  w.chain.later(11);
  const { reply } = w.chain;
  w.chain.reply = (message, data) => message === 'getTransactionStatus' && data.hash === tx.hash
    ? { result: 200, response: { state: 'pending' }, require_reply: false, extra: null }
    : reply(message, data);
  assert.equal((await w.read(tx)).disposition, 'pending');
  assert.deepEqual(await w.rows(), []);
  const [{ lane }] = await w.records(tx);
  assert.equal(await keepsUnsentNumber({ journal: w.journal(), lane }), tx.hash);
  assert.deepEqual(w.chain.broadcasts, []);
});

test('a payment the chain ran is read back as included, also when its closing had begun', async t => {
  const { w, tx } = await confirmedOnly(t);
  w.chain.later(11);
  await w.read(tx);
  w.chain.includeOnNewBranch(tx);
  assert.equal((await outcome(w.read(tx))).disposition, 'included');
});

test('a closing block that is no longer on the chain proves nothing', async t => {
  const { w, tx } = await confirmedOnly(t);
  w.chain.later(11);
  await w.read(tx);
  w.chain.reorg(105);
  w.chain.later(60);
  assert.equal((await outcome(w.read(tx))).disposition, 'pending');
});

test('a storage CREATE that uses an unsent payment number releases nothing, and the payment ends by its own blocks', async t => {
  const { w, tx } = await confirmedOnly(t);
  const to = `stor-${'7'.repeat(40)}`;
  w.chain.spend({ type: 'storageProgram', to, amount: '0',
    data: ['storageProgram', { operation: 'CREATE_STORAGE_PROGRAM', storageAddress: to, programName: 'TEST-create', metadata: { logicalAddress: 'TEST-listing' } }] });
  await w.restart();
  await releasedByItsOwnBlocks({ w, tx });
});

test('a saved unused-number proof answers without attributing a caller-supplied hash', async t => {
  const { w, tx } = await confirmedOnly(t);
  w.chain.later(11);
  assert.equal((await w.read(tx)).disposition, 'pending');
  w.chain.later(16);
  assert.deepEqual(await w.read(tx), RELEASED(tx));
  await w.restart();
  assert.deepEqual(await w.read(tx, { consumedByHash: 'f'.repeat(64) }), RELEASED(tx));
});

test('after exit at the first row write, another order takes the number only on the full chain proof', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-start-')), path = join(dir, 'journal.sqlite');
  let journal, w;
  t.after(async () => { await w?.capability.close(); journal?.close(); rmSync(dir, { recursive: true, force: true }); });
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const child = spawnSync(process.execPath, [fileURLToPath(new URL('./helpers/dispatch-start-child.mjs', import.meta.url)), path],
    { env, encoding: 'utf8', timeout: 30000 });
  assert.equal(child.status, 73, child.stderr);

  const chain = evidenceChain({ reviewed: true });
  journal = openDurableWalletJournal({ path, mode: 'open' });
  w = createWorld({ journal, pins, storageProgram: () => null, answer: (message, call) => message === 'getBlockByNumber' && call.data.blockNumber === 0
    ? undefined : chain.handle({ method: 'nodeCall', params: [call] }) });
  const history = await createEffectHistory({ journal }).readLane({ lane: w.laneKey });
  assert.equal(history.at(-1).state, 'dispatch-started');
  const tx = JSON.parse(Buffer.from(history[0].bytes, 'base64').toString('utf8'));
  assert.equal(tx.content.data[1].metadata.artifactBinding.jobId, JOB_IDS[0]);
  const key = `devnet/native-transfer/${tx.hash}`;
  assert.equal(await journal.get(key), undefined);
  assert.equal(await journal.get(w.laneKey), undefined);

  const wallet = evidenceAdapter({ chain, journal, signer: w.wallet, transport: w.capability });
  const next = { ...evidenceOf('b'), writer: w.wallet.claim };
  const sign = () => wallet.adapter.signCreate(next);
  const busy = error => error.code === 'signer_lane_busy' && error.details.hash === tx.hash;
  await assert.rejects(sign(), busy);
  chain.later(11);
  await assert.rejects(sign(), busy);
  assert.equal((await journal.get(key)).closing.block.number, 111);
  chain.later(15);
  await assert.rejects(sign(), busy);
  assert.equal(wallet.signatures, 0);
  chain.later(1);
  const evidence = await sign();
  assert.equal(evidence.nonce, 1);
  assert.equal((await journal.get(key)).failure.nonceFence, 0);
  assert.equal(wallet.signatures, 1);
  assert.equal((await wallet.adapter.broadcast(evidence)).status, 'accepted');
  assert.deepEqual(chain.programs(next.logicalAddress), [evidence.txHash]);
});

for (const alreadyIncluded of [false, true]) {
  test(`evidence waits for the payment's own inclusion when the block arrives ${alreadyIncluded ? 'before' : 'after'} the closing mark`, async t => {
    const { w, tx } = await confirmedOnly(t);
    const [{ lane }] = await w.records(tx);
    const held = () => keepsUnsentNumber({ journal: w.journal(), lane });
    if (alreadyIncluded) w.chain.makeBlock([tx]);
    w.chain.later(11);
    const first = await w.read(tx);
    assert.equal(first.disposition, alreadyIncluded ? 'included' : 'pending');
    if (alreadyIncluded) {
      assert.equal(first.receipt.hash, tx.hash);
      const [[, saved]] = await w.rows();
      assert.equal(saved.stage, 'observed');
      assert.equal(saved.failure, undefined);
      assert.deepEqual(saved.receipt, first.receipt);
    }
    assert.equal(await held(), alreadyIncluded ? false : tx.hash);
    await w.restart();
    assert.equal(await held(), alreadyIncluded ? false : tx.hash);
    if (!alreadyIncluded) w.chain.includeOnNewBranch(tx);
    const read = await w.read(tx);
    assert.deepEqual([read.disposition, read.receipt.hash], ['included', tx.hash]);
    assert.equal(await held(), false);
    await w.restart();
    assert.equal(await held(), false);
    assert.deepEqual([w.chain.confirms.length, w.chain.broadcasts], [1, []]);
  });
}
