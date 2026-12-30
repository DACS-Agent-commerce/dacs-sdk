import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { confirmationWait, evidenceConfirmation } from '../src/dacs/confirmation-wait.mjs';

const hash = 'a'.repeat(64), refusal = { code: 'confirm_rejected' };
const gap = 600_000;

function journals(t) {
  const dir = mkdtempSync(join(tmpdir(), 'confirmation-'));
  const path = join(dir, 'journal.sqlite');
  const db = new DatabaseSync(path), other = new DatabaseSync(path);
  db.exec('CREATE TABLE journal_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  t.after(() => { db.close(); other.close(); rmSync(dir, { recursive: true, force: true }); });
  let at = 123;
  // `begin(n)` runs before the n-th transaction of this ask and `saved(n)` directly after its commit, both counted from 1.
  function ask(handle = db, { begin = () => {}, saved = () => {}, waitReason } = {}) {
    let count = 0;
    const locked = async change => {
      const number = ++count;
      await begin(number);
      handle.exec('BEGIN IMMEDIATE');
      let answer;
      try {
        answer = await change();
        handle.exec('COMMIT');
      } catch (error) { handle.exec('ROLLBACK'); throw error; }
      await saved(number);
      return answer;
    };
    return evidenceConfirmation({ db: handle, locked, now: () => at }, { txHash: hash, waitReason });
  }
  return { db, other, ask, open: () => new DatabaseSync(path), read: () => confirmationWait(db, hash), move(ms) { at += ms; } };
}

// The next process of a stopped first request: it waits one whole interval, then asks once.
async function waitsOneInterval(j, saved) {
  const from = saved.lastAt;
  assert.deepEqual(saved, { count: 0, lastAt: from, code: null, waiting: true });
  await assert.rejects(j.ask(j.other).reserve(), { code: 'outcome_unknown', message: /next confirmation$/ });
  j.move(gap - 1);
  await assert.rejects(j.ask(j.other).reserve(), { code: 'outcome_unknown' });
  assert.deepEqual(j.read(), saved);
  j.move(1);
  let calls = 0;
  const due = j.ask(j.other);
  await due.reserve();
  await due.run(async () => { calls++; });
  assert.deepEqual([calls, j.read()], [1, { count: 0, lastAt: from + gap, code: null }]);
}

test('the first confirmation and its saved answer share one writer reservation', async t => {
  const j = journals(t);
  for (const afterSuccess of [false, true]) {
    if (afterSuccess) {
      j.move(gap);
      const due = j.ask();
      await due.reserve();
      await due.run(async () => {});
      assert.equal(j.read().code, null);
      j.move(gap);
    }
    const first = j.ask(), second = j.ask(j.other);
    await second.reserve();
    // Let the other writer's reservation expire while it waits for approval.
    if (afterSuccess) j.move(gap);
    await first.reserve();
    let calls = 0;
    await assert.rejects(first.run(async () => {
      calls++;
      j.move(2 * gap);
      assert.throws(() => j.other.exec('BEGIN IMMEDIATE'), { errcode: 5 });
      throw refusal;
    }), refusal);
    await assert.rejects(second.run(async () => { calls++; }), refusal);
    assert.deepEqual([calls, j.read().count], [1, 0]);
  }
});

test('a stop during the first request leaves its saved time, and the next process waits one interval', async t => {
  const j = journals(t), handle = j.open(), first = j.ask(handle);
  await first.reserve();
  // The process ends inside its request. Its open transaction ends with its connection.
  await new Promise(resolve => {
    first.run(() => { handle.close(); resolve(); return new Promise(() => {}); });
  });
  await waitsOneInterval(j, j.read());
});

test('a stop directly after the first time is saved asks nothing, and the next process waits one interval', async t => {
  const j = journals(t), handle = j.open(), stop = new Error('TEST-the process stopped');
  // The first transaction is the reservation. The second one saves the time.
  const first = j.ask(handle, { saved(number) { if (number === 2) { handle.close(); throw stop; } } });
  await first.reserve();
  await assert.rejects(first.run(async () => assert.fail('nothing is asked')), stop);
  await waitsOneInterval(j, j.read());
});

test('a process that reaches its first request after another one saved its time asks nothing', async t => {
  const j = journals(t), second = j.ask(j.other);
  let calls = 0;
  await second.reserve();
  const first = j.ask(j.db, { async saved(number) {
    if (number === 2) await assert.rejects(second.run(async () => { calls++; }), { code: 'outcome_unknown' });
  } });
  await first.reserve();
  await first.run(async () => { calls++; });
  assert.deepEqual([calls, j.read()], [1, { count: 0, lastAt: 123, code: null }]);
  await assert.rejects(j.ask(j.other).reserve(), { code: 'outcome_unknown' });
});

test('a wait after a refusal and a wait after an unknown outcome both give the reason of the hold and keep their codes', async t => {
  const j = journals(t), waitReason = 'TEST-the reason of the hold';
  for (const mark of [{ count: 0, lastAt: 123, code: 'confirm_rejected' }, { count: 0, lastAt: 123, code: null, waiting: true }]) {
    j.db.prepare('INSERT OR REPLACE INTO journal_meta VALUES (?,?)').run(`confirmation-wait:${hash}`, JSON.stringify(mark));
    await assert.rejects(j.ask(j.db, { waitReason }).reserve(), { code: mark.code ?? 'outcome_unknown', message: waitReason });
    assert.deepEqual(j.read(), mark);
  }
});

test('a successful confirmation starts a new interval and a due attempt retains its reservation on error', async t => {
  for (const earlier of [null, { count: 3, lastAt: 7, code: null }]) {
    for (const [error, asked] of [[undefined, true], [{ code: 'outcome_unknown' }, true], [{ code: 'wallet_not_authorized' }, false]]) {
      const j = journals(t);
      if (earlier) {
        j.db.prepare('INSERT INTO journal_meta VALUES (?,?)').run(`confirmation-wait:${hash}`, JSON.stringify(earlier));
        j.move(8 * gap);
      }
      const lastAt = earlier ? 123 + 8 * gap : 123;
      const success = { count: 0, lastAt, code: null };
      const reserved = earlier ? { ...earlier, lastAt } : { ...success, waiting: true };
      const attempt = j.ask();
      await attempt.reserve();
      const request = attempt.run(async () => {
        assert.deepEqual(j.read(), reserved);
        if (error) throw error;
      }, true, () => asked);
      await (error ? assert.rejects(request, error) : request);
      const onError = earlier ? { ...reserved, ...(asked ? { waiting: true } : {}) } : null;
      assert.deepEqual(j.read(), error ? onError : success);
      if (!error || earlier) await assert.rejects(j.ask(j.other).reserve(), { code: 'outcome_unknown' });
    }
  }
});

test('a refusal whose own commit fails still leaves the time of the first request', async t => {
  const j = journals(t), first = j.ask();
  await first.reserve();
  await assert.rejects(first.run(async () => {
    j.other.exec('BEGIN');
    j.other.prepare('SELECT COUNT(*) FROM journal_meta').get();
    throw refusal;
  }), { code: 'wallet_journal_busy' });
  j.other.exec('ROLLBACK');
  await waitsOneInterval(j, j.read());
});

test('a journal taken after the first time was saved gives it back when nothing was asked', async t => {
  for (const taken of [[3], [3, 4]]) {
    const j = journals(t), busy = { code: 'wallet_journal_busy' };
    const first = j.ask(j.db, { begin(number) { if (taken.includes(number)) throw busy; } });
    await first.reserve();
    await assert.rejects(first.run(async () => assert.fail('nothing is asked'), true, () => false), busy);
    if (taken.length === 1) assert.equal(j.read(), null);
    else await waitsOneInterval(j, j.read());
  }
});

test('busy confirmation reads and reservations wait for the journal', async t => {
  const j = journals(t), attempt = j.ask(), busy = { code: 'wallet_journal_busy' };
  await attempt.reserve();
  j.other.exec('BEGIN EXCLUSIVE');
  try {
    assert.throws(j.read, busy);
    assert.throws(attempt.check, busy);
    await assert.rejects(j.ask().reserve(), busy);
    await assert.rejects(attempt.run(async () => assert.fail('still busy')), busy);
  } finally { j.other.exec('ROLLBACK'); }
  assert.equal(j.read(), null);
  await j.ask().reserve();
});

test('a later unknown outcome keeps the interval and the earlier refusal until an answer', async t => {
  const j = journals(t);
  await j.ask().finish(refusal);
  j.move(gap);
  const retry = j.ask();
  await retry.reserve();
  await assert.rejects(retry.run(async () => { throw { code: 'outcome_unknown' }; }), { code: 'outcome_unknown' });
  assert.deepEqual(j.read(), { count: 0, lastAt: 123 + gap, code: refusal.code });
  const next = j.ask(j.other);
  j.move(gap - 1);
  await assert.rejects(next.reserve(), { code: refusal.code, message: /next confirmation after the node refused it$/ });
  j.move(1);
  await next.reserve();
  await next.run(async () => {});
  assert.equal(j.read().code, null);
  j.move(gap - 1);
  await assert.rejects(j.ask().reserve(), { code: 'outcome_unknown' });
  j.move(1);
  await j.ask().reserve();
});

test('an unreadable or unfamiliar wait starts one full interval for the kept hash', async t => {
  const j = journals(t), key = `confirmation-wait:${hash}`;
  j.db.exec('CREATE TABLE evidence_creates (tx_hash TEXT, signed_transaction TEXT)');
  j.db.prepare('INSERT INTO evidence_creates VALUES (?,?)').run(hash, 'TEST kept bytes');
  for (const value of ['{', 'null', '{"code":"other"}', '{"count":0,"lastAt":0,"code":null,"version":2}']) {
    j.db.prepare('INSERT OR REPLACE INTO journal_meta VALUES (?,?)').run(key, value);
    assert.throws(j.read, { code: 'wallet_journal_conflict', message: new RegExp(key) });
    assert.equal(j.db.prepare('SELECT value FROM journal_meta WHERE key = ?').get(key).value, value);
    await assert.rejects(j.ask().reserve(), { code: 'wallet_journal_conflict' });
    assert.equal(j.read().code, null);
    j.move(gap - 1);
    await assert.rejects(j.ask(j.other).reserve(), { code: 'outcome_unknown' });
    j.move(1);
    const retry = j.ask(j.other);
    await retry.reserve();
    await retry.run(async () => {});
    assert.equal(j.db.prepare('SELECT signed_transaction FROM evidence_creates WHERE tx_hash = ?').get(hash).signed_transaction, 'TEST kept bytes');
  }
});

test('a guarded unknown answer waits only for a marked confirmation refusal', async t => {
  const j = journals(t);
  const guarded = cause => ({ code: 'outcome_unknown', cause: { code: 'outcome_unknown', cause } });
  await j.ask().finish(guarded({ code: 'node_reply_invalid' }));
  assert.equal(j.read(), null);
  await j.ask().finish(guarded({ code: 'node_reply_invalid', confirmationRefused: true }));
  assert.equal(j.read().code, 'outcome_unknown');
  await assert.rejects(j.ask().reserve(), { code: 'outcome_unknown' });
});

test('the first refusal after a successful confirmation has its own notice', async t => {
  const j = journals(t), notices = [], write = process.stderr.write;
  t.mock.method(process.stderr, 'write', function capture(text, ...rest) {
    if (String(text).includes(hash)) notices.push(text);
    return Reflect.apply(write, this, [text, ...rest]);
  });
  for (const error of [refusal, refusal, undefined, refusal]) {
    const attempt = j.ask();
    await attempt.reserve();
    await attempt.finish(error);
    j.move(2 * gap);
  }
  assert.equal(notices.length, 2);
  assert.equal(j.read().count, 0);
});
