import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { changedApproval } from './helpers/changed-approval.mjs';
import { loadAdmissionDouble } from './helpers/purchase-admission-hook.mjs';

const { setPurchaseAdmission } = await loadAdmissionDouble();
const directory = t => {
  const path = mkdtempSync(join(tmpdir(), 'changed-approval-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
};

function unknown(w, answer) {
  assert.deepEqual(answer.verification, { outcome: 'not_matched_yet' });
  assert.deepEqual(answer.operation, w.read());
  w.held();
}

async function unchanged(w, check) {
  const before = w.read(), events = w.history();
  unknown(w, await check());
  assert.deepEqual(w.read(), before);
  assert.deepEqual(w.history(), events);
}

function oneNote(w) {
  const { attempts } = w.read().state.protocol;
  assert.equal(attempts?.length, 1);
  assert.deepEqual([attempts[0].step, attempts[0].outcome], ['native-evidence', 'held']);
  assert.deepEqual(w.event(w.id, 'protocol_native-evidence').map(e => e.data.code), ['approval_scope_changed']);
}

test('a changed approval stays untouched until the request names the stored suspension', async t => {
  const w = await changedApproval(t, directory(t));
  const pending = w.check();
  w.suspend();
  await unchanged(w, () => pending);
  await unchanged(w, w.check);
  await unchanged(w, () => w.check('earlier'));
});

test('a stopped host leaves the changed approval and payment untouched', async t => {
  const w = await changedApproval(t, directory(t));
  w.state.stopped = true;
  await unchanged(w, w.check);
});

test('a change in admission before continuation leaves the purchase untouched', async t => {
  const w = await changedApproval(t, directory(t));
  t.after(() => setPurchaseAdmission('testnet-tp1'));
  await unchanged(w, () => {
    const pending = w.check();
    setPurchaseAdmission('held');
    return pending;
  });
});

test('two concurrent checks return the same stored row and record one changed approval', async t => {
  const w = await changedApproval(t, directory(t));
  const before = w.read().state.protocol;
  const answers = await Promise.all([w.check(), w.check()]);
  for (const answer of answers) unknown(w, answer);
  oneNote(w);
  assert.equal(w.event(w.id, 'protocol_check_not_saved').length, 1);
  const after = w.read().state.protocol;
  assert.deepEqual(after, { ...before, attempts: after.attempts, revision: before.revision + 1,
    progressGeneration: before.progressGeneration + 1 });
});

test('the changed approval note survives a killed process and the suspended retry keeps it once', async t => {
  const path = directory(t);
  const worker = fileURLToPath(new URL('./helpers/changed-approval.mjs', import.meta.url));
  const child = spawnSync(process.execPath, [worker, path], { encoding: 'utf8' });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  const w = await changedApproval(t, path);
  oneNote(w);
  assert.equal(w.read().state.protocol.sellerSuspension.cause, 'writes_stopped');
  await unchanged(w, w.check);
  oneNote(w);
});

test('a storage error while noting a changed approval reaches the caller', async t => {
  const w = await changedApproval(t, directory(t));
  const before = w.read(), events = w.history();
  w.db.exec(`CREATE TRIGGER refuse_note BEFORE INSERT ON operation_events
    WHEN NEW.type = 'protocol_native-evidence' BEGIN SELECT RAISE(ABORT, 'note refused'); END`);
  await assert.rejects(w.check(), /note refused/);
  assert.deepEqual(w.read(), before);
  assert.deepEqual(w.history(), events);
  w.held();
});
