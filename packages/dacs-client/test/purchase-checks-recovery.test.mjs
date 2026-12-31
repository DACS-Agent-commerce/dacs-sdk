import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';

// Supply a synthetic release and a deterministic history verifier. Keep the SDK checkpoint
// selection, digest, catch-up loop and the host's actual read, lease and save logic.
const hash = n => n.toString(16).padStart(64, '0');
const genesisHash = hash(9), chain = { genesisHash };
const release = { genesisHash, height: 725, hash: hash(725), refreshBlocks: [{ height: 720, hash: hash(720) }] };
const signing = { shardSize: 1, widePoolFrom: 720, commitLock: true };
const header = number => ({ number, transactions: [], hash: hash(number), contentBytes: JSON.stringify({ validator_set_hash: hash(number) }) });
registerHooks({ resolve(name, ctx, next) {
  if (ctx.parentURL?.endsWith('/evidence/start.js') || ctx.parentURL?.endsWith('/evidence/payment.js')) {
    const source = name === './releaseBlocks.js' ? 'export const RELEASE_BLOCKS = ' + JSON.stringify([release])
      : name === './state.js' ? 'export const checkedBlocks = batch => batch.blocks' : null;
    if (source) return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
  }
  return next(name, ctx);
} });
const { startFor, advanceStart } = await import('../../../dist/substrate/evidence/start.js');
const { composePurchaseChecks, startBlockCatchUp } = await import('../src/host/purchase-checks.mjs');
const { createSqlitePurchaseStore } = await import('../src/seams/purchase-store-not-wired.mjs');
const { OWN_LIST_TABLE } = await import('../src/host/own-list-store.mjs');
const saved = height => advanceStart(startFor(chain, signing, null), [header(725), header(height)]);
const good = saved(900);

function fixture(t, pairs) {
  const db = new DatabaseSync(':memory:');
  db.exec(OWN_LIST_TABLE + '; CREATE TABLE checked_blocks(genesis_hash TEXT PRIMARY KEY, height INTEGER, hash TEXT, checked_at INTEGER);' +
    'CREATE TABLE checked_block_refresh(genesis_hash TEXT PRIMARY KEY, height INTEGER, hash TEXT, pairs TEXT)');
  db.prepare('INSERT INTO checked_blocks VALUES (?, 900, ?, 0)').run(genesisHash, good.hash);
  function put(value) {
    db.prepare('INSERT OR REPLACE INTO checked_block_refresh VALUES (?, 900, ?, ?)').run(genesisHash, good.hash, value);
  }
  if (pairs !== null) put(pairs);
  t.after(() => db.close());
  const asks = [];
  let during;
  const nodeSource = { async fetch(q) {
    asks.push(q);
    during?.();
    const response = q.ask === 'validators' ? { validators: [] } : { headers: q.count === 1
      ? [header(q.from)] : [header(q.from), header(q.from + 1), header(q.from + 2)] };
    return { complete: true, reachedTip: true, replies: [{ bytes: Buffer.from(JSON.stringify({ result: 200, response })) }] };
  } };
  const { purchaseChecks } = composePurchaseChecks({ db, chain, signing, nodeSource, store: createSqlitePurchaseStore(),
    finalResultFrom: 'not-active', accountId: 'local:buyer', claimsKey: () => 'claims', now: Date.now, credentialAges() {} });
  async function run(options = {}) {
    during = options.during;
    const reader = startBlockCatchUp({ db, chain, signing, nodeSource, ...options });
    try { await setImmediate(); return reader.state(); }
    finally { reader.stop(); }
  }
  return { db, put, asks, run, purchaseChecks };
}

for (const [label, pairs] of [
  ['malformed JSON', '{'], ['non-text bytes', Buffer.from([255])], ['missing row', null], ['old array', '[]'],
  ['wrong index', JSON.stringify(saved(899))], ['digest', JSON.stringify({ ...good, digest: hash(0) })],
  ['refresh', JSON.stringify({ ...good, refreshBlocks: [{ height: 719, hash: hash(720) }] })],
  ['partial', JSON.stringify({ height: 900, hash: good.hash, genesisHash })],
]) test('only the release starts recovery after damaged ' + label, async t => {
  const { asks, run, purchaseChecks } = fixture(t, pairs);
  assert.equal(purchaseChecks.proofStart(), null);
  const state = await run();
  assert.equal(asks[0]?.from, release.height);
  assert.deepEqual(asks.slice(1), [{ ask: 'validators', height: 726 }, { ask: 'validators', height: 727 },
    { ask: 'validators', height: 728 }, { ask: 'blocks', from: 720, count: 1 }]);
  assert.deepEqual(state, { height: 727, reachedTip: true, stopped: null });
  assert.deepEqual(purchaseChecks.proofStart(), saved(727));
  asks.length = 0;
  assert.equal((await run()).height, 729);
  assert.equal(asks[0].from, 727);
  assert.deepEqual(purchaseChecks.proofStart(), saved(729));
});

test('a concurrent repair of the same block cannot be rolled back', async t => {
  const { put, asks, run, purchaseChecks } = fixture(t, '{');
  const state = await run({ during: () => put(JSON.stringify(good)) });
  assert.equal(asks[0]?.from, 725);
  assert.equal(state.stopped?.reason, 'evidence-unavailable');
  assert.deepEqual(purchaseChecks.proofStart(), good);
  assert.equal((await run()).height, 902);
});

test('without a release or intact progress a damaged index cannot start a walk', async t => {
  const { db, asks, run } = fixture(t, '[]');
  db.prepare('UPDATE checked_blocks SET genesis_hash = ?').run(hash(2));
  const state = await run({ chain: { genesisHash: hash(2) } });
  assert.equal(asks.length, 0);
  assert.equal(state.stopped.reason, 'proof-unverified');
});

test('the hourly reader reports a starting node, ends its wait before the next hour and stops at once', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { db } = fixture(t, JSON.stringify(good));
  let asks = 0;
  const log = [], nodeSource = { async fetch() { asks++; return { complete: false, decision: { reason: 'evidence-unavailable' }, replies: [{ httpStatus: 503 }] }; } };
  const start = () => startBlockCatchUp({ db, chain, signing, nodeSource, log: reason => log.push(reason.reason) });
  const pass = async minutes => { for (let i = 0; i < minutes; i++) { await setImmediate(); t.mock.timers.tick(60_000); } await setImmediate(); };
  const reader = start();
  try {
    await pass(5);
    assert.deepEqual(log, ['node-starting']);
    await pass(55);
    assert.deepEqual(log, ['node-starting', 'evidence-unavailable']);
    assert.equal(reader.state().stopped.reason, 'evidence-unavailable');
    const ended = asks;
    await pass(10);
    assert.equal(asks, ended);
  } finally { reader.stop(); }
  const again = start();
  await pass(2);
  again.stop();
  const stopped = asks;
  await pass(5);
  assert.equal(asks, stopped);
});

test('a legacy one-node handoff without progress reads the release and its refresh block on the first walk', async t => {
  const { purchaseChecks, asks } = fixture(t, null);
  const result = await purchaseChecks.provePayment({ txHash: hash(123), blockNumber: 727, proofStart: 'one-node' });
  assert.deepEqual(asks.filter(q => q.ask === 'blocks').map(q => [q.from, q.count]), [[725, 3], [720, 1]]);
  assert.equal(result.state, 'not-listed');
});

test('payment lookup refuses a damaged hint, then resumes from checked progress with the correct validator heights', async t => {
  const { purchaseChecks, asks } = fixture(t, JSON.stringify(good));
  const proofStart = purchaseChecks.proofStart();
  assert.deepEqual(proofStart, good);
  const txHash = hash(123), progress = [];
  const query = { txHash, blockNumber: 904, proofStart, onReached: block => progress.push(block) };
  const broken = { ...good, digest: hash(77) };
  assert.equal((await purchaseChecks.provePayment({ ...query, proofStart: broken })).reason, 'proof-unverified');
  assert.equal(asks.length, 0);
  assert.equal((await purchaseChecks.provePayment({ ...query, reached: broken })).state, 'not-listed');
  assert.deepEqual(progress, [saved(902)]);
  assert.deepEqual(asks.filter(q => q.ask === 'validators').map(q => q.height), [901, 902, 903, 903, 904, 905]);
  assert.deepEqual(asks.filter(q => q.ask === 'blocks').map(q => q.from), [900, 720, 902, 720]);
  asks.length = 0;
  assert.equal((await purchaseChecks.provePayment({ ...query, reached: progress[0] })).state, 'not-listed');
  assert.equal(asks[0].from, 902);
  assert.deepEqual(purchaseChecks.proofStart(), good);
});
