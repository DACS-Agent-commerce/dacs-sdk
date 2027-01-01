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
function stopAfter(path, ...args) {
  const result = spawnSync(process.execPath, [child, path, ...args], { encoding: 'utf8' });
  assert.equal(result.signal, 'SIGKILL', result.stderr);
  assert.equal(result.stdout, '');
}

function saved(t, decision) {
  const dir = mkdtempSync(join(tmpdir(), 'vet-evidence-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'purchase.sqlite');
  stopAfter(path, 'decision', decision);
  const db = new DatabaseSync(path);
  const row = JSON.parse(db.prepare('SELECT value FROM directed_vet_rows').get().value);
  assert.equal(row.body.overallDecision, decision);
  assert.equal(db.prepare('SELECT vet_operation_id FROM operations').get().vet_operation_id, row.operationId);
  assert.equal(db.prepare('SELECT count(*) n FROM credential_reads').get().n, 1);
  return { path, db };
}

function checkEffects(db, count) {
  assert.equal(db.prepare("SELECT count(*) n FROM operation_events WHERE type = 'closed_unpaid'").get().n, count);
  const row = JSON.parse(db.prepare('SELECT value FROM directed_vet_rows').get().value);
  assert.equal(row.signature, null);
  assert.equal(row.writing, false);
  assert.equal(row.receipt, null);
}

for (const [decision, evidence, change, reason = 'withdrawn by us, reason: our record of the check is missing or was changed'] of [
  ['fail', 'absent', 'DELETE FROM credential_reads'],
  ['fail', 'another bundle', "UPDATE credential_reads SET bundle_hash = 'other', answer = json_set(answer, '$.bundleHash', 'other')"],
  ['fail', 'unreadable', "UPDATE credential_reads SET answer = '{'"],
  ['indeterminate', 'another requirement', "UPDATE credential_reads SET requirement_hash = 'other'"],
  ['error', 'another job', "UPDATE credential_reads SET answer = json_set(answer, '$.jobId', 'other')"],
  ['fail', 'another answer', "UPDATE credential_reads SET answer = json_set(answer, '$.bundleHash', 'other')"],
  ['indeterminate', 'another time', 'UPDATE credential_reads SET read_at = read_at + 1'],
  ['pass', 'null', "UPDATE credential_reads SET answer = 'null'"],
  ['fail', 'matching', null, 'closed by us, reason: the check failed'],
  ['indeterminate', 'matching', null, 'closed by us, reason: something we require could not be checked'],
  ['error', 'matching', null, 'closed by us, reason: something we require could not be checked'],
]) {
  test(`restart checks ${decision} evidence (${evidence}) and keeps the closing reason`, async t => {
    const { path, db } = saved(t, decision);
    if (change) db.exec(change);
    stopAfter(path, 'review');
    checkEffects(db, 1);
    assert.equal(JSON.parse(db.prepare('SELECT state FROM operations').get().state).protocol.endReason, reason);
    db.close();
    const next = await world(path);
    t.after(() => next.db.close());
    assert.equal(next.get().status, 'cancelled');
    assert.equal(next.get().state.protocol.endReason, reason);
    checkEffects(next.db, 1);
    assert.equal(next.state.reads, 0);
    assert.equal(next.state.writes, 0);
  });
}

for (const status of ['agreement_pending', 'payment_handoff', 'settled_verified']) {
  test(`review needs proof of no payment with missing evidence in ${status}`, async t => {
    const { path, db } = saved(t, 'fail');
    db.exec('DELETE FROM credential_reads');
    db.prepare('UPDATE operations SET status = ?').run(status);
    db.close();
    const next = await world(path, null, { clear: status === 'agreement_pending' ? undefined : true });
    t.after(() => next.db.close());
    if (status === 'agreement_pending') await assert.rejects(next.context(), { code: 'payment_state_unknown' });
    assert.equal(next.get().status, status);
    assert.equal(next.get().state.protocol.endReason, undefined);
    checkEffects(next.db, 0);
    assert.equal(next.state.reads, 0);
    assert.equal(next.state.writes, 0);
  });
}
