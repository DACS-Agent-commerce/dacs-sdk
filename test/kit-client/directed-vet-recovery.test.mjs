import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { world } from './directed-vet-world.mjs';

async function setup(t) {
  const w = await world(':memory:');
  t.after(() => w.db.close());
  return w;
}

test('removing an expected seller ends the unpaid job before asking a question', async t => {
  const w = await setup(t);
  w.state.list = [];
  let asks = 0;
  await assert.rejects(w.joined.context(w.get(), () => { asks++; }), { code: 'purchase_not_open' });
  assert.equal(asks, 0);
  assert.equal(w.get().state.protocol.endReason, 'withdrawn by us, reason: the seller is no longer on our own list');
});

test('a definite refusal needs the payment proof and keeps its reason', async t => {
  const w = await setup(t);
  w.state.refusal = Object.assign(new Error(), { code: 'late', answerClass: 'definite' });
  await assert.rejects(w.context(), { code: 'late' });
  assert.equal(w.get().state.protocol.endReason, 'closed by us, reason: the identity answer was refused');
  const held = await setup(t);
  held.state.refusal = { get answerClass() { held.journal.clear = false; return 'definite'; } };
  await assert.rejects(held.context(), { code: 'payment_state_unknown' });
  assert.equal(held.get().status, 'agreement_pending');
});

test('a saved pass of the buyer supplies the earlier check to the new purchase', async t => {
  const w = await setup(t);
  const old = { checkedBy: 'did:demos:agent:' + 'a'.repeat(64), claim: 'domain:example.org', method: 'demos-gcr-domain',
    readFor: 'b'.repeat(64), validUntil: w.now() + 100, fetchedAt: w.now() - 500 };
  w.db.prepare('INSERT INTO credential_passes VALUES (?, ?, ?, ?, ?)').run(old.checkedBy, old.claim, old.method, old.validUntil, JSON.stringify(old));
  await assert.rejects(w.context(), { code: 'vet_signature_required' });
  assert.equal(w.state.reads, 0);
  const read = JSON.parse(w.db.prepare('SELECT answer FROM credential_reads').get().answer);
  assert.equal(read.credentials[0].fetchedAt, old.fetchedAt);
  assert.equal(read.credentials[0].readFor, old.readFor);
  assert.equal(w.get().state.protocol.versionAdmission.admittedAt, w.now());
  assert.equal((await w.joined.signature(w.get())).message.length, 82);
});

test('a failed or unclear credential cannot be kept as a pass', async t => {
  for (const result of ['fail', 'indeterminate']) {
    const w = await setup(t);
    Object.assign(w.state, { result, invalidKeep: true });
    await assert.rejects(w.context(), { code: 'credential_state_unknown' });
    for (const table of ['credential_reads', 'credential_passes', 'directed_vet_rows']) {
      assert.equal(w.db.prepare('SELECT count(*) n FROM ' + table).get().n, 0);
    }
    assert.equal(w.db.prepare('SELECT vet_operation_id FROM operations').get().vet_operation_id, null);
  }
});

test('a write begun before cancellation is only looked up at restart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'vet-recovery-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'purchase.sqlite');
  const child = spawnSync(process.execPath, [fileURLToPath(new URL('./directed-vet-world.mjs', import.meta.url)), path, 'write'], { encoding: 'utf8' });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  const db = new DatabaseSync(path);
  db.exec("UPDATE operations SET status = 'cancelled'");
  db.close();
  const next = await world(path);
  t.after(() => next.db.close());
  assert.equal(next.state.lookups, 1);
  assert.equal(next.state.writes, 0);
  assert.equal(next.get().status, 'cancelled');
  await assert.rejects(next.joined.signature(next.get()), { code: 'purchase_not_open' });
});
