import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { blockSource, checksAt } from './helpers/checked-block-source.mjs';

register('../../../test/fixtures/wire-typescript-loader.mjs', import.meta.url);
const { buildSignedChain, resignBlock, FIXTURE_TX_A: txHash, FIXTURE_TX_B: other } =
  await import('../../../test/substrate/fixtures/evidence-state/builder.ts');
const { blocks: [anchorParent, anchor, payment, next], validators, validatorRows, signing, genesisHash } = buildSignedChain({
  genesisHash: 'd'.repeat(64), blockCount: 4, transactionsFor: i => i === 2 ? [txHash] : [other],
});
const point = header => ({ height: header.number, hash: header.hash });
const release = { genesisHash, ...point(anchorParent) };
const { block, jobId, savedBlock, time, world } = await checksAt(release);
const { catchUp, provePayment, startFor } = await import('@kynesyslabs/dacs/evidence');
const { advanceStart } = await import('../../../dist/substrate/evidence/start.js');

const old = savedBlock(3600);
const unsigned = { ...old, digest: undefined };
const foreign = advanceStart({ chain: { genesisHash: txHash }, checkpoint: block(0) }, [{ number: old.height, hash: old.hash }]);
const held = { code: 'PROFILE-JOB-HELD', status: 503 };

function open(t, parts, provider) {
  const path = mkdtempSync(join(tmpdir(), 'checked-blocks-'));
  const w = world(path, { parts, provider });
  t.after(async () => { await w.close(); rmSync(path, { recursive: true, force: true }); });
  w.addBuyer();
  const row = () => w.db.prepare('SELECT * FROM checked_blocks WHERE genesis_hash = ?').get(genesisHash);
  function seed(value, height = old.height, hash = old.hash) {
    w.db.prepare('INSERT INTO checked_blocks VALUES (?, ?, ?, ?, ?)').run(genesisHash, height, hash, time - 1, value);
    return row();
  }
  return { ...w, path, seed, row, start: () => w.wire.agent.commitmentStart(jobId) };
}

for (const [name, value, height, hash] of [
  ['bad JSON', '{'],
  ['SQL null', null],
  ['an array', '[]'],
  ['a bare checkpoint', JSON.stringify({ genesisHash, ...block(old.height) })],
  ['a missing digest', JSON.stringify(unsigned)],
  ['a different digest', JSON.stringify({ ...old, digest: savedBlock(720).digest })],
  ['an inconsistent window', JSON.stringify({ ...old, refreshBlocks: [] })],
  ['a different genesis', JSON.stringify(foreign)],
  ['a different indexed height', JSON.stringify(old), old.height + 1],
  ['a different indexed hash', JSON.stringify(old), old.height, txHash],
]) {
  test('a checked walk restores the payment start for ' + name, async t => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const starts = [], results = [];
    const proof = t.mock.fn(provePayment);
    let verified = false;
    const nodeSource = blockSource(validatorRows, ({ from }) => from === anchor.number
      ? [anchor, payment] : [anchorParent, verified ? anchor : { ...anchor, signatures: {} }]);
    const w = open(t, {
      async catchUp(input) { starts.push(input.start); results.push(await catchUp(input)); },
      provePayment: proof,
    }, { nodeSource });
    const before = w.seed(value, height, hash);
    const blockNumber = anchor.number + 1;
    const listed = proofStart => w.wire.agent.listed({ jobId, txHash, blockNumber, proofStart });
    const empty = startFor({ genesisHash }, { shardSize: 4, commitLock: true, widePoolFrom: null }, null);
    assert.deepEqual(empty.checkpoint, point(anchorParent));
    await w.wire.recover();
    await w.work.drain();
    assert.deepEqual(starts, [empty]);
    assert.equal(results[0].reachedTip, false);
    assert.deepEqual(w.row(), before);
    assert.throws(w.start, held);
    assert.equal(await listed(null), false);
    assert.equal(proof.mock.callCount(), 0);

    verified = true;
    t.mock.timers.tick(3_600_000);
    await w.work.drain();
    assert.deepEqual(starts, [empty, empty]);
    assert.deepEqual(results[1].checkpoint, point(anchor));
    const checked = advanceStart(empty, [anchorParent, anchor]);
    assert.deepEqual(w.start(), checked);
    assert.deepEqual(w.row(), { genesis_hash: genesisHash, ...point(anchor), checked_at: time, refresh_blocks: JSON.stringify(checked) });
    assert.equal(await listed(w.start()), true);
    const payments = proof.mock.calls.map(({ arguments: [{ start, txHash, blockNumber }] }) => ({ start, txHash, blockNumber }));
    assert.deepEqual(payments, [{ start: { ...empty, checkpoint: point(anchor) }, txHash, blockNumber }]);
    assert.deepEqual(await proof.mock.calls[0].result, { state: 'listed', txHash, block: point(payment) });
  });
}

function withTransactions(ordered_transactions) {
  return resignBlock(payment, { ...JSON.parse(payment.contentBytes), ordered_transactions }, validators, signing);
}

const short = { ...payment, signatures: Object.fromEntries(Object.entries(payment.signatures).slice(0, 2)) };
for (const [name, blocks, expected] of [
  ['the hash is absent', [withTransactions([other])], { state: 'not-listed' }],
  ['the hash occurs twice', [withTransactions([txHash, txHash])], { state: 'not-listed' }],
  ['only the preceding block lists the hash', [payment, next], { state: 'not-listed' }],
  ['only two of four validators sign', [short], { state: 'not-checked', verdict: 'unknown', reason: 'proof-unverified' }],
]) {
  test('a payment stays pending after repair when ' + name, async t => {
    const proof = t.mock.fn(provePayment);
    const nodeSource = blockSource(validatorRows, ({ from }) => from === anchor.number ? [anchor, ...blocks] : [anchorParent, anchor]);
    const w = open(t, { catchUp, provePayment: proof }, { nodeSource });
    w.seed('{');
    await w.wire.recover();
    await w.work.drain();
    const proofStart = w.start();
    assert.equal(proofStart.hash, anchor.hash);
    const blockNumber = blocks.at(-1).number;
    assert.equal(await w.wire.agent.listed({ jobId, txHash, blockNumber, proofStart }), false);
    assert.equal(proof.mock.callCount(), 1);
    assert.deepEqual(await proof.mock.calls[0].result, expected);
  });
}

async function walker(t, path, expected, fixture) {
  const script = fixture ? './helpers/checked-payment-child.mjs' : './helpers/checked-block-walker.mjs';
  const child = fork(new URL(script, import.meta.url), [path]);
  const exit = once(child, 'exit');
  async function kill() {
    child.kill('SIGKILL');
    assert.deepEqual(await exit, [null, 'SIGKILL']);
  }
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) await kill(); });
  async function message() {
    const [result] = await Promise.race([once(child, 'message'), exit.then(([code]) => { throw new Error('walker exited ' + code); })]);
    return result;
  }
  if (fixture) child.send({ release, validators: validatorRows, ...fixture });
  assert.deepEqual(await message(), expected);
  return { kill, async save(height) {
    const saved = message();
    child.send(height);
    assert.deepEqual(await saved, { saved: height });
  } };
}

test('a fresh process proves the waiting payment from the saved repair', async t => {
  const w = open(t);
  w.seed('{');
  const claim = { txHash, blockNumber: payment.number };
  assert.equal(await w.wire.agent.listed({ jobId, ...claim, proofStart: null }), false);
  const proofStart = advanceStart(startFor({ genesisHash }, signing, null), [anchorParent, anchor]);
  const writer = await walker(t, w.path, { proofStart, reads: [anchorParent.number] }, { headers: [anchorParent, anchor] });
  const repaired = w.row();
  await writer.kill();
  assert.deepEqual(w.start(), proofStart);
  const reader = await walker(t, w.path, { proofStart, reads: [anchor.number], listed: true }, { headers: [anchor, payment], claim });
  await reader.kill();
  assert.deepEqual(w.row(), repaired);
});

test('restarts hold through an interrupted walk and resume each checked save', async t => {
  const w = open(t);
  const before = w.seed('{');
  const first = await walker(t, w.path, { checkpoint: null });
  assert.throws(w.start, held);
  assert.deepEqual(w.row(), before);
  await first.kill();
  assert.throws(w.start, held);
  assert.deepEqual(w.row(), before);
  let current = await walker(t, w.path, { checkpoint: null });
  for (const height of [1440, 2160]) {
    await current.save(height);
    assert.deepEqual(w.start(), savedBlock(height));
    await current.kill();
    current = await walker(t, w.path, { checkpoint: block(height), refreshBlocks: [block(height)] });
    assert.deepEqual(w.start(), savedBlock(height));
  }
  await current.kill();
});

test('two processes keep a whole start through lower and equal saves and accept a higher block', async t => {
  const w = open(t, { catchUp: ({ save }) => save(savedBlock(2160)) });
  w.seed(JSON.stringify(unsigned));
  const slow = await walker(t, w.path, { checkpoint: null });
  w.state.now += 1;
  await w.wire.recover();
  await w.work.drain();
  assert.deepEqual(w.start(), savedBlock(2160));
  const newer = w.row();
  for (const height of [1440, 2160]) {
    await slow.save(height);
    assert.deepEqual(w.row(), newer);
  }
  await slow.save(2880);
  await slow.kill();
  assert.deepEqual(w.start(), savedBlock(2880));
});

test('a busy read reports the error and leaves the row for the next refresh', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let walks = 0;
  const w = open(t, { catchUp({ save }) { walks++; return save(savedBlock(1440)); } });
  const before = w.seed('{');
  w.db.pragma('busy_timeout = 0');
  const other = new Database(w.db.name);
  try {
    other.exec('BEGIN EXCLUSIVE');
    assert.throws(w.row, { code: 'SQLITE_BUSY' });
    assert.throws(w.start, held);
    await w.wire.recover();
    await w.work.drain();
    assert.equal(walks, 0);
    assert.ok(w.log.includes('Seller background reading unavailable.'));
  } finally { other.close(); }
  assert.deepEqual(w.row(), before);
  assert.throws(w.start, held);
  t.mock.timers.tick(3_600_000);
  await w.work.drain();
  assert.equal(walks, 1);
  assert.deepEqual(w.start(), savedBlock(1440));
});
