import './directed-vet-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { world } from './directed-vet-world.mjs';
const { createOwnRecord } = await import('@kynesyslabs/dacs');

const worker = fileURLToPath(new URL('./directed-vet-writer.mjs', import.meta.url));
const answer = new Uint8Array(64).fill(1);
const writes = path => readFileSync(path + '.ledger', 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
const record = db => JSON.parse(db.prepare('SELECT value FROM directed_vet_rows').get().value);
function saved(path) {
  const db = new DatabaseSync(path);
  try {
    const row = record(db);
    const op = db.prepare('SELECT vet_operation_id, status, state FROM operations').get();
    assert.equal(op.vet_operation_id, row.operationId);
    assert.equal(op.status, 'agreement_pending');
    return { row, review: JSON.parse(op.state).protocol.vet };
  } finally { db.close(); }
}

function killed(t, stage) {
  const dir = mkdtempSync(join(tmpdir(), 'vet-write-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'store');
  writeFileSync(path + '.ledger', '');
  const child = spawnSync(process.execPath, [worker, path, stage], { encoding: 'utf8' });
  assert.equal(child.signal, 'SIGKILL', stage + ' ' + child.stderr);
  return path;
}

test('one hundred concurrent pairs each send one record', async () => {
  for (let i = 0; i < 100; i++) {
    const w = await world(':memory:');
    try {
      await assert.rejects(w.context(), { code: 'vet_signature_required' });
      const op = w.get();
      const results = await Promise.all([w.joined.signature(op, answer), w.joined.signature(op, answer)]);
      assert.equal(w.state.writes, 1);
      assert.deepEqual(results.map(r => r.message), [null, null]);
      assert.equal(record(w.db).writing, true);
      assert.equal(record(w.db).receipt, null);
    } finally { w.db.close(); }
  }
});

test('the record owner only looks up a claimed write', async () => {
  const w = await world(':memory:');
  try {
    await assert.rejects(w.context(), { code: 'vet_signature_required' });
    await w.joined.signature(w.get(), answer);
    let row = record(w.db);
    let lookups = 0;
    const own = createOwnRecord('buyerAboutSeller', {
      rows: { read: () => row, update: (_, change) => (row = change(row) ?? row) }, mark: { read: () => row.operationId },
      signatures: { resolvePublicKey: () => 'test', verify: () => true },
      write: () => assert.fail('write on claimed record'),
      recover: async () => { lookups++; return null; },
    });
    assert.deepEqual(await own.finish(row.evaluator, row.body.jobId), row);
    assert.equal(lookups, 1);
  } finally { w.db.close(); }
});

async function racingWriter(path) {
  const child = fork(worker, [path, 'race']);
  const done = once(child, 'exit');
  const ready = await Promise.race([once(child, 'message'), done]);
  assert.equal(ready[0], 'ready');
  return async () => {
    child.send('continue');
    assert.deepEqual(await done, [0, null]);
  };
}

test('two processes holding the same signed row take one write claim', async t => {
  const path = killed(t, 'signature');
  const first = await racingWriter(path);
  const second = await racingWriter(path);
  try { await first(); }
  finally { await second(); }
  assert.equal(writes(path).length, 1);
  assert.equal(saved(path).row.receipt, null);
});

for (const stage of ['decision', 'signature', 'claim', 'sent', 'receipt', 'review']) {
  test('a restart preserves the record after ' + stage, t => {
    const path = killed(t, stage);
    const before = saved(path);
    assert.equal(Boolean(before.row.signature), stage !== 'decision');
    assert.equal(before.row.writing, !['decision', 'signature'].includes(stage));
    assert.equal(writes(path).length, Number(['sent', 'receipt', 'review'].includes(stage)));
    assert.equal(Boolean(before.row.receipt), ['receipt', 'review'].includes(stage));
    assert.equal(Boolean(before.review), stage === 'review');
    const child = spawnSync(process.execPath, [worker, path, 'restart'], { encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout, before.row.writing && !before.row.receipt ? '1' : '0');
    const after = saved(path);
    assert.deepEqual(after.row.body, before.row.body);
    assert.equal(after.row.operationId, before.row.operationId);
    if (before.row.signature) assert.deepEqual(after.row.signature, before.row.signature);
    assert.equal(after.row.writing, true);
    assert.equal(writes(path).length, stage === 'claim' ? 0 : 1);
    assert.deepEqual(after.row.receipt, writes(path)[0] ?? null);
    assert.ok(after.review);
    if (before.review) assert.deepEqual(after.review, before.review);
  });
}
