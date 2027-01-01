import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { world } from './directed-vet-world.mjs';

function stop(t, ...phase) {
  const dir = mkdtempSync(join(tmpdir(), 'vet-end-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'purchase.sqlite');
  const worker = fileURLToPath(new URL('./directed-vet-world.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [worker, path, ...phase], { encoding: 'utf8' });
  assert.equal(result.signal, 'SIGKILL', result.stderr);
  return path;
}

test('cancellation, expiry and Agreement refusal stop the issued challenge in the same commit', async t => {
  for (const end of ['cancelled', 'expired', 'agreement_rejected']) {
    const path = stop(t, 'issued');
    const w = await world(path);
    const { id } = w.get();
    const challenge = db => ({ ...db.prepare('SELECT state, why FROM identity_challenges WHERE operation_id=?').get(id) });
    const close = () => w.ops.transition(id, 'agreement_pending', end, { event: end });
    try {
      assert.throws(() => w.store.transaction(w.db, () => {
        close();
        assert.deepEqual(challenge(w.db), { state: 'failed', why: 'job-stopped' });
        throw new Error('stop before commit');
      }), /stop before commit/);
      assert.equal(w.get().status, 'agreement_pending');
      assert.deepEqual(challenge(w.db), { state: 'issued', why: null });
      close();
    } finally { w.db.close(); }
    const next = await world(path);
    try {
      assert.equal(next.get().status, end);
      assert.deepEqual(challenge(next.db), { state: 'failed', why: 'job-stopped' });
      assert.equal(next.state.writes, 0);
    } finally { next.db.close(); }
  }
});

test('restart closes a failed check before the prompt and list removal holds the signature until a fresh request', async t => {
  const path = stop(t, 'decision', 'fail');
  const saved = w => JSON.parse(w.db.prepare('SELECT value FROM directed_vet_rows').get().value);
  const closed = w => {
    assert.equal(w.get().status, 'cancelled');
    assert.equal(w.get().state.protocol.session, 'vet-failed');
    assert.equal(w.ops.history(w.get().id).filter(e => e.type === 'closed_unpaid').length, 1);
  };
  const w = await world(path);
  try {
    closed(w);
    const previous = w.state.list;
    w.state.list = [];
    await assert.rejects(w.joined.signature(w.get()), { code: 'admission_ended' });
    assert.equal(saved(w).signature, null);
    assert.equal(w.state.writes, 0);
    w.state.list = previous;
    const { message } = await w.joined.signature(w.get());
    assert.match(message, /^dacs-composite:v1:[0-9a-f]{64}$/);
    assert.equal(saved(w).signature, null);
    assert.equal(w.state.writes, 0);
    await w.joined.signature(w.get(), new Uint8Array(64).fill(1));
    assert.equal(w.state.writes, 1);
    assert.equal(saved(w).body.overallDecision, 'fail');
    assert.ok(saved(w).signature);
  } finally { w.db.close(); }
  const restart = await world(path);
  try {
    closed(restart);
    assert.equal((await restart.joined.signature(restart.get())).message, null);
    assert.equal(restart.state.writes, 0);
  } finally { restart.db.close(); }
});
