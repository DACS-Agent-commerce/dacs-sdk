import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { confirmationWait, evidenceConfirmation } from '../src/dacs/confirmation-wait.mjs';

const hash = 'a'.repeat(64), other = 'b'.repeat(64);
const refusal = { code: 'confirm_rejected' };
const gap = 600_000;

function journal(t) {
  const dir = mkdtempSync(join(tmpdir(), 'confirmation-'));
  const path = join(dir, 'journal.sqlite');
  let db = new DatabaseSync(path), at = 1_800_000_000_000;
  db.exec('CREATE TABLE journal_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const locked = async (change) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const answer = change();
      db.exec('COMMIT');
      return answer;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  };
  return {
    move(ms) { at += ms; },
    restart() { db.close(); db = new DatabaseSync(path); },
    read: () => confirmationWait(db, hash),
    ask: (txHash = hash) => evidenceConfirmation({ db, locked, now: () => at }, { txHash }),
  };
}

test('the same payment record waits ten minutes, doubles to one day and remains eligible', async (t) => {
  const j = journal(t);
  const notices = [], write = process.stderr.write;
  t.mock.method(process.stderr, 'write', function capture(text, ...rest) {
    if (String(text).includes(hash)) notices.push(text);
    return Reflect.apply(write, this, [text, ...rest]);
  });
  const approved = j.ask();
  await approved.reserve();
  await j.ask().finish(refusal);
  assert.throws(() => approved.check(), refusal);
  await j.ask(other).reserve();
  for (let count = 0; count <= 12; count++) {
    const saved = j.read();
    assert.equal(saved.count, count);
    j.move(Math.min(gap * 2 ** count, 86_400_000) - 1);
    j.restart();
    await assert.rejects(j.ask().reserve(), refusal);
    assert.deepEqual(j.read(), saved);
    j.move(1);
    const attempt = j.ask();
    await attempt.reserve();
    await assert.rejects(j.ask().reserve(), refusal);
    attempt.check();
    await attempt.finish(count === 12 ? undefined : refusal);
  }
  assert.equal(j.read().code, null);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /refused confirmation/);
});

test('only confirmation refusals start a pause and an unknown outcome stays unknown', async (t) => {
  const j = journal(t);
  for (const code of ['approval_required', 'wallet_broadcast_timeout', 'outcome_unknown', 'signer_lane_busy']) {
    await j.ask().finish({ code });
    assert.equal(j.read(), null);
  }
  await j.ask().finish({ code: 'outcome_unknown', cause: { confirmationRefused: true } });
  await assert.rejects(j.ask().reserve(), { code: 'outcome_unknown' });
  assert.equal(j.read().count, 0);
});

test('the saved pause survives a clock correction and a restart without another delay', async (t) => {
  const j = journal(t);
  await j.ask().finish(refusal);
  j.move(gap);
  const retry = j.ask();
  await retry.reserve();
  await retry.finish(refusal);
  const before = j.read();
  j.restart();
  j.move(-100 * gap);
  await assert.rejects(j.ask().reserve(), refusal);
  const corrected = { ...before, lastAt: before.lastAt - 100 * gap };
  assert.deepEqual(j.read(), corrected);
  j.move(2 * gap - 1);
  j.restart();
  await assert.rejects(j.ask().reserve(), refusal);
  assert.deepEqual(j.read(), corrected);
  j.move(1);
  const due = j.ask();
  await due.reserve();
  due.check();
  j.restart();
  await assert.rejects(j.ask().reserve(), refusal);
});
