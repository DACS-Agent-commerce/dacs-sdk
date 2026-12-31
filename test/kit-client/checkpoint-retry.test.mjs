import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setImmediate, setTimeout as wait } from 'node:timers/promises';
import { blockSource, checksAt } from '../../packages/dacs-seller/test/helpers/checked-block-source.mjs';

register('../fixtures/wire-typescript-loader.mjs', import.meta.url);
const { buildSignedChain } = await import('../substrate/fixtures/evidence-state/builder.ts');
const { genesisHash, blocks, validatorRows, signing } = buildSignedChain({
  genesisHash: 'd'.repeat(64), blockCount: 4, widePoolFrom: null,
});
const first = blocks[0].number;
const { world } = await checksAt({ genesisHash, height: first, hash: blocks[0].hash });
const { catchUp } = await import('@kynesyslabs/dacs/evidence');
const { startBlockCatchUp } = await import('../../packages/dacs-client/src/host/purchase-checks.mjs');

function node() {
  const calls = [], failures = [];
  const source = blockSource(validatorRows, ({ from }) => blocks.slice(from - first, from - first + 2));
  const nodeSource = { async fetch(question, options) {
    calls.push(question);
    if (!failures.length) return source.fetch(question, options);
    return { complete: false, decision: { verdict: 'unknown', reason: 'evidence-unavailable' },
      replies: [{ httpStatus: failures.shift() }] };
  } };
  return { calls, failures, nodeSource };
}

test('buyer background reading waits on 503, keeps the start on other failures and resumes after restart', async t => {
  const { calls, failures, nodeSource } = node();
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE checked_blocks(genesis_hash TEXT PRIMARY KEY, height INTEGER, hash TEXT, checked_at INTEGER)');
  const height = () => db.prepare('SELECT height FROM checked_blocks WHERE genesis_hash=?').get(genesisHash)?.height;
  const logs = [];
  let reader;
  t.after(() => { reader?.stop(); db.close(); });
  async function run(status) {
    reader?.stop();
    calls.length = 0;
    if (status) failures.push(status);
    reader = startBlockCatchUp({ db, chain: { genesisHash }, nodeSource, signing, log: reason => logs.push(reason) });
    await setImmediate();
    if (status === 503) assert.equal(calls.length, 1);
    for (let n = 0; n < 300 && !reader.state().reachedTip && !reader.state().stopped; n++) await wait(20);
    return reader.state();
  }
  assert.equal((await run(500)).stopped?.reason, 'evidence-unavailable');
  assert.equal(calls.length, 1);
  assert.equal(height(), undefined);
  for (const from of [first, first + 1]) {
    assert.equal((await run(503)).reachedTip, true);
    assert.deepEqual(calls.map(q => q.ask === 'blocks' ? q.from : q.ask), [from, from, 'validators']);
    assert.equal(height(), from + 1);
  }
  assert.deepEqual(logs, [
    { verdict: 'unknown', reason: 'evidence-unavailable' },
    { verdict: 'unknown', reason: 'node-starting' },
    { verdict: 'unknown', reason: 'node-starting' },
  ]);
  assert.equal((await run()).height, first + 3);
});

test('seller background reading reports a stopped walk, retries 503 and resumes at its saved block', async t => {
  const { calls, failures, nodeSource } = node();
  const dir = mkdtempSync(join(tmpdir(), 'checkpoint-retry-'));
  let host;
  t.after(async () => { await host?.close(); rmSync(dir, { recursive: true, force: true }); });
  async function run(status) {
    await host?.close();
    calls.length = 0;
    if (status) failures.push(status);
    host = world(dir, { provider: { nodeSource }, parts: { catchUp } });
    await host.wire.recover();
    await setImmediate();
    if (status === 503) assert.equal(calls.length, 1);
    await host.work.drain();
    return host.db.prepare('SELECT height FROM checked_blocks WHERE genesis_hash=?').get(genesisHash)?.height;
  }
  assert.equal(await run(500), undefined);
  assert.equal(calls.length, 1);
  assert.ok(host.log.some(message => message.includes('evidence-unavailable')));
  for (const from of [first, first + 1]) {
    assert.equal(await run(503), from + 1);
    assert.deepEqual(calls.map(q => q.ask === 'blocks' ? q.from : q.ask), [from, from, 'validators']);
  }
  assert.equal(await run(), first + 3);
});
