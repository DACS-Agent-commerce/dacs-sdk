import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { world } from './directed-vet-world.mjs';

const answer = new Uint8Array(64).fill(1);
const record = w => JSON.parse(w.db.prepare('SELECT value FROM directed_vet_rows').get().value);
const closeCount = w => w.ops.history(w.get().id).filter(e => e.type === 'closed_unpaid').length;
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

async function ask(w) {
  await assert.rejects(w.context(), { code: 'vet_signature_required' });
  const { message } = await w.joined.signature(w.get());
  assert.match(message, /^dacs-composite:v1:[0-9a-f]{64}$/);
  return message;
}

for (const first of ['close', 'answer']) {
  test('a buyer reply races withdrawal across processes, first commit is ' + first, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'vet-lock-')), path = join(dir, 'purchase.sqlite');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const w = await world(path);
    const message = await ask(w);
    const operation = w.get();
    const child = fork(new URL('./directed-vet-race-worker.mjs', import.meta.url),
      [path, first === 'close' ? 'answer' : 'close'], { execArgv: [] });
    const exit = once(child, 'exit');
    try {
      assert.deepEqual(await Promise.race([once(child, 'message'), exit]), ['ready', undefined]);
      const result = once(child, 'message');
      const exec = w.db.exec.bind(w.db);
      exec('PRAGMA busy_timeout=10000');
      let locked = false;
      w.db.exec = sql => {
        if (!locked && sql === 'COMMIT' && (first === 'close' ? w.get().status === 'cancelled' : record(w).signature)) {
          locked = true;
          child.send('go');
          const end = Date.now() + 10000;
          while (!existsSync(path + '.waiting') && Date.now() < end) pause(5);
          assert.ok(existsSync(path + '.waiting'), 'second connection reached BEGIN');
          pause(300);
          w.state.list = [];
        }
        return exec(sql);
      };
      if (first === 'close') w.state.list = [];
      await assert.rejects(w.joined.signature(operation, answer),
        error => ['purchase_not_open', 'admission_ended'].includes(error.code));
      assert.equal(locked, true);
      assert.deepEqual(await Promise.race([result, exit]), [{ code: 'purchase_not_open', writes: 0 }, undefined]);
      assert.deepEqual(await exit, [0, null]);
      assert.equal(w.state.writes, 0);
    } finally {
      w.db.close();
      child.kill();
      await exit;
    }
    for (let i = 0; i < 2; i++) {
      const current = await world(path);
      try {
        assert.equal(current.get().status, 'cancelled');
        assert.equal(closeCount(current), 1);
        await assert.rejects(current.joined.signature(operation, answer), { code: 'purchase_not_open' });
        assert.equal(Boolean(record(current).signature), first === 'answer');
        assert.equal(record(current).writing, false);
        assert.equal(current.state.writes, 0);
      } finally { current.db.close(); }
    }
    const next = await world(path, undefined, { clear: true }, { buyerStart: { jobId: '2'.repeat(64),
      wireProfile: operation.terms.protocol.wireProfile, network: 'testnet' } });
    try {
      assert.equal(next.get().terms.buyer.wallet, operation.terms.buyer.wallet);
      assert.notEqual(await ask(next), message);
      assert.equal(next.ops.get(operation.accountId, operation.id).status, 'cancelled');
      assert.equal(next.state.writes, 0);
    } finally { next.db.close(); }
  });
}

test('the buyer can answer at eleven seconds and 9:59 but cannot sign at the ten-minute boundary', async () => {
  for (const elapsed of [11000, 599000, 600000, 600001]) {
    let time = 2_000_000_000_000;
    const w = await world(':memory:', undefined, { clear: true, payClock: () => time });
    try {
      const message = await ask(w);
      assert.equal(message.length, 82);
      time += elapsed;
      if (elapsed < 600000) {
        assert.equal((await w.joined.signature(w.get())).message, message);
        await w.joined.signature(w.get(), answer);
        assert.equal(w.state.writes, 1);
        assert.ok(record(w).signature);
      } else {
        await assert.rejects(w.joined.signature(w.get(), answer), { code: 'purchase_deadline_passed' });
        assert.equal(record(w).signature, null);
        assert.equal(w.state.writes, 0);
      }
    } finally { w.db.close(); }
  }
});
