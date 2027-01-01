import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { world } from './directed-vet-world.mjs';

const child = fileURLToPath(new URL('./directed-vet-world.mjs', import.meta.url));
const answer = () => new Uint8Array(64).fill(1);
const question = /^dacs-composite:v1:[0-9a-f]{64}$/;

function setup(t) {
  const directory = mkdtempSync(join(tmpdir(), 'vet-endings-')), path = join(directory, 'purchase.sqlite');
  const opened = [];
  t.after(() => { for (const w of opened) w.db.close(); rmSync(directory, { recursive: true, force: true }); });
  return {
    path,
    async open(controls) { const w = await world(path, undefined, undefined, controls); opened.push(w); return w; },
    stopAfter(...args) {
      const result = spawnSync(process.execPath, [child, path, ...args], { encoding: 'utf8' });
      assert.equal(result.signal, 'SIGKILL', result.stderr);
    },
  };
}
const row = w => JSON.parse(w.db.prepare('SELECT value FROM directed_vet_rows').get().value);
const closings = w => w.db.prepare("SELECT count(*) n FROM operation_events WHERE type = 'closed_unpaid'").get().n;

// The second connection finds the seller off the list and closes the purchase while the first one works on the answer.
for (const [title, closeAt, signed] of [
  ['the closing first: the waiting answer is refused', 1, false],
  ['the answer first: the saved signature stands and nothing is written', 2, true],
]) {
  test('two connections, ' + title, async t => {
    const f = setup(t);
    let checks = 0, answering = false;
    const w = await f.open({ verify: async () => {
      if (answering && ++checks === closeAt) await f.open({ list: [] });
      return true;
    } });
    await assert.rejects(w.context(), { code: 'vet_signature_required' });
    const { message } = await w.joined.signature(w.get());
    assert.match(message, question);
    answering = true;
    await assert.rejects(w.joined.signature(w.get(), answer()), { code: 'purchase_not_open' });
    const kept = row(w);
    assert.deepEqual([kept.signature !== null, kept.writing, kept.receipt], [signed, false, null]);
    assert.deepEqual([w.get().status, closings(w), w.state.writes], ['cancelled', 1, 0]);
    assert.equal(w.get().state.protocol.endReason, 'withdrawn by us, reason: the seller is no longer on our own list');

    const next = await f.open();
    await assert.rejects(next.joined.signature(next.get(), answer()), { code: 'purchase_not_open' });
    assert.deepEqual(row(next), kept);
    assert.deepEqual([next.get().status, closings(next), next.state.writes], ['cancelled', 1, 0]);
  });
}

test('a failed check closes the purchase before the wallet is asked, and its record is signed and written once', async t => {
  const f = setup(t);
  f.stopAfter('decision', 'fail');
  let message;
  for (let i = 0; i < 2; i++) {
    const w = await f.open();
    assert.deepEqual([w.get().status, closings(w), row(w).signature], ['cancelled', 1, null]);
    assert.equal(w.get().state.protocol.endReason, 'closed by us, reason: the check failed');
    const asked = (await w.joined.signature(w.get())).message;
    assert.match(asked, question);
    assert.equal(asked, message ??= asked);
    assert.equal(w.state.writes, 0);
    if (i) {
      assert.equal((await w.joined.signature(w.get(), answer())).message, null);
      assert.equal(w.state.writes, 1);
    }
  }
  const kept = await f.open();
  assert.equal((await kept.joined.signature(kept.get(), answer())).message, null);
  assert.deepEqual([kept.get().status, closings(kept), kept.state.writes], ['cancelled', 1, 0]);
  assert.equal(row(kept).body.overallDecision, 'fail');
});

test('an approval withdrawn between a failed check and its signature asks no wallet', async t => {
  const f = setup(t);
  f.stopAfter('decision', 'fail');
  const w = await f.open();
  const { endReason } = w.get().state.protocol;
  w.state.list = [];
  for (const value of [undefined, answer()]) await assert.rejects(w.joined.signature(w.get(), value), { code: 'admission_ended' });
  assert.deepEqual([w.get().status, closings(w), w.state.writes], ['cancelled', 1, 0]);
  assert.equal(w.get().state.protocol.endReason, endReason);
  assert.equal(row(w).signature, null);
});

test('a purchase that ends closes its open challenge in the same commit', async t => {
  const f = setup(t);
  f.stopAfter('issued');
  const db = new DatabaseSync(f.path);
  t.after(() => db.close());
  const states = () => db.prepare('SELECT state, why FROM identity_challenges').all().map(c => ({ ...c }));
  const status = () => db.prepare('SELECT status FROM operations').get().status;
  assert.deepEqual(states(), [{ state: 'issued', why: null }]);
  db.exec("CREATE TRIGGER stop BEFORE UPDATE ON identity_challenges BEGIN SELECT RAISE(ABORT, 'stop'); END");
  await f.open({ list: [] });
  assert.equal(status(), 'agreement_pending');
  assert.deepEqual(states(), [{ state: 'issued', why: null }]);
  db.exec('DROP TRIGGER stop');
  const w = await f.open({ list: [] });
  assert.deepEqual([status(), closings(w)], ['cancelled', 1]);
  assert.equal(states()[0].why, 'job-stopped');
  assert.notEqual(states()[0].state, 'issued');
});
