import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import DatabaseSync from 'better-sqlite3';
import { createSellerDurableState } from '../src/dacs/seller-durable-state.mjs';
import { durableFixture } from './helpers/durable-state-fixture.mjs';
import { JOB, buyer, seller } from './helpers/protocol-fixture.mjs';
const otherJob = JOB.slice(0, -1) + 'B';
const connect = path => { const db = new DatabaseSync(path); db.exec('PRAGMA busy_timeout=0'); return db; };

test('a report notice reaches the operator during a store outage and a retry keeps it across restart', async t => {
  const f = await durableFixture(t);
  const session = { jobId: JOB, TEST: 'held' };
  await f.store.withJob(JOB, () => f.store.saveSession(session));
  const first = 'report:producer-failed:', second = 'report:report-invalid:';
  const { prepare } = DatabaseSync.prototype;
  const outage = t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    if (sql.startsWith('INSERT INTO seller_meta')) throw new Error('TEST receipt store unavailable');
    return prepare.call(this, sql);
  });
  assert.equal(f.store.firstDiagnostic(JOB, first), true);
  assert.equal(f.store.firstDiagnostic(JOB, first), false);
  assert.equal(f.store.firstDiagnostic(JOB, second), true);
  assert.equal(f.store.firstDiagnostic(JOB, first), false);
  outage.mock.restore();

  for (const reason of [first, second]) assert.equal(f.store.firstDiagnostic(JOB, reason), false);
  assert.deepEqual(f.store.loadSession(JOB), session);
  f.store.close();
  const reopened = await f.reopen();
  for (const reason of [first, second]) assert.equal(reopened.firstDiagnostic(JOB, reason), false);
  assert.deepEqual(reopened.loadSession(JOB), session);
  reopened.close();
});

test('unsaved notices keep their place until the log can record them', async t => {
  const f = await durableFixture(t, { maxJobs: 1 });
  t.after(() => f.store.close());
  const first = 'no payment work is retained', second = 'report:producer-failed:';
  const { prepare } = DatabaseSync.prototype;
  const outage = t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    if (sql.startsWith('INSERT INTO seller_meta')) throw new Error('TEST receipt store unavailable');
    return prepare.call(this, sql);
  });
  assert.equal(f.store.firstDiagnostic(JOB, first), true);
  assert.equal(f.store.firstDiagnostic(otherJob, first), false);
  assert.equal(f.store.firstDiagnostic(JOB, first), false);
  assert.equal(f.store.firstDiagnostic(JOB, second), true);
  outage.mock.restore();
  assert.equal(f.store.firstDiagnostic(otherJob, first), true);
  assert.equal(f.store.firstDiagnostic(otherJob, first), false);
  for (const reason of [first, second]) assert.equal(f.store.firstDiagnostic(JOB, reason), false);
  assert.equal(f.store.firstDiagnostic(JOB, '\ud800'), false);
});

test('authenticated context and sessions survive close/reopen with independent copies', async t => {
  const f = await durableFixture(t); await f.store.withJob(JOB, () => { f.store.saveSession({ jobId: JOB, TEST: 'saved' }); }); f.store.close();
  const reopened = await f.reopen(); assert.equal(reopened.loadSession(JOB).TEST, 'saved');
  const copy = reopened.loadSession(JOB); copy.TEST = 'changed'; assert.equal(reopened.loadSession(JOB).TEST, 'saved'); reopened.close();
});
for (const damage of ['dropped jobs', 'truncated file', 'missing context', 'extra trigger']) test(`reopening refuses ${damage} without repairing it`, async t => {
  const f = await durableFixture(t, { twoSided: false }); await f.store.withJob(JOB, () => f.store.saveSession({ jobId: JOB })); f.store.close();
  if (damage === 'truncated file') {
    await writeFile(f.path, '');
    await assert.rejects(createSellerDurableState({ ...f.config, twoSided: true }), { code: 'seller_state_corrupt' });
  }
  else { const db = connect(f.path); db.exec(damage === 'dropped jobs' ? 'DROP TABLE seller_jobs' : damage === 'missing context' ? "DELETE FROM seller_meta WHERE key='context'" : "CREATE TRIGGER TEST_discard BEFORE INSERT ON seller_jobs BEGIN SELECT RAISE(IGNORE); END"); db.close(); }
  await assert.rejects(f.reopen(), error => error.code === 'seller_state_corrupt');
});
test('blocked COMMIT leaves the acquisition revision retryable', async t => {
  const f = await durableFixture(t), reader = connect(f.path);
  await f.store.withJob(JOB, () => {
    reader.exec('BEGIN; SELECT * FROM seller_jobs');
    assert.throws(() => f.store.saveSession({ jobId: JOB, TEST: 'rolled-back' }), /locked/);
    reader.exec('ROLLBACK'); assert.equal(f.store.loadSession(JOB), null);
    f.store.saveSession({ jobId: JOB, TEST: 'committed' });
  });
  reader.close(); assert.equal(f.store.loadSession(JOB).TEST, 'committed'); f.store.close();
});
test('failed lock release is retried before reacquisition and close', async t => {
  const f = await durableFixture(t), blocker = connect(f.path);
  await assert.rejects(f.store.withJob(JOB, () => blocker.exec('BEGIN IMMEDIATE')), /locked/);
  blocker.exec('ROLLBACK');
  await f.store.withJob(JOB, () => f.store.saveSession({ jobId: JOB }));
  assert.equal(f.store.inspectLocks().length, 0);
  await assert.rejects(f.store.withJob(JOB, () => blocker.exec('BEGIN IMMEDIATE')), /locked/);
  blocker.exec('ROLLBACK'); f.store.close(); blocker.close();
  const reopened = await f.reopen(); assert.equal(reopened.inspectLocks().length, 0); reopened.close();
});
for (const actionFails of [false, true]) test(`a task started by a job whose lock release failed is fenced (action ${actionFails ? 'throws' : 'returns'})`, async t => {
  const f = await durableFixture(t), blocker = connect(f.path); let open; const gate = new Promise(resolve => { open = resolve; });
  let save, assertHeld;
  await assert.rejects(f.store.withJob(JOB, () => {
    save = gate.then(() => f.store.saveSession({ jobId: JOB, TEST: 'after the job ended' }));
    assertHeld = gate.then(() => f.store.assertHeld(JOB));
    blocker.exec('BEGIN IMMEDIATE'); if (actionFails) throw new Error('TEST action failed');
  }), actionFails ? /TEST action failed/ : /locked/);
  blocker.exec('ROLLBACK'); open();
  await assert.rejects(save, e => e.code === 'seller_state_fenced'); await assert.rejects(assertHeld, e => e.code === 'seller_state_fenced');
  assert.equal(f.store.loadSession(JOB), null);
  await f.store.withJob(JOB, () => f.store.saveSession({ jobId: JOB, TEST: 'next acquisition' }));
  assert.equal(f.store.loadSession(JOB).TEST, 'next acquisition'); assert.equal(f.store.inspectLocks().length, 0);
  blocker.close(); f.store.close();
});
test('cleanup contention preserves the original action error', async t => {
  const f = await durableFixture(t), blocker = connect(f.path), cause = new Error('TEST action failed');
  await assert.rejects(f.store.withJob(JOB, () => { blocker.exec('BEGIN IMMEDIATE'); throw cause; }), error => error === cause);
  blocker.exec('ROLLBACK'); f.store.close(); blocker.close();
});
test('cleanup contention preserves falsy action failures', async t => {
  const f = await durableFixture(t), blocker = connect(f.path);
  try {
    for (const cause of [undefined, null, false, 0, '']) {
      try {
        await assert.rejects(f.store.withJob(JOB, () => { blocker.exec('BEGIN IMMEDIATE'); throw cause; }), error => Object.is(error, cause));
      } finally { blocker.exec('ROLLBACK'); }
    }
  } finally { blocker.close(); f.store.close(); }
});
test('capacity, canonical IDs and active acquisition ownership fail closed', async t => {
  const f = await durableFixture(t, { maxJobs: 1 });
  await assert.rejects(f.store.withJob('bad:job', () => {}), e => e.code === 'seller_state_job_invalid');
  assert.throws(() => f.store.saveSession({ jobId: JOB }), e => e.code === 'seller_state_fenced');
  await f.store.withJob(JOB, async () => {
    await assert.rejects(f.store.withJob(JOB, () => {}), e => e.code === 'seller_state_busy');
    f.store.saveSession({ jobId: JOB });
  });
  await assert.rejects(f.store.withJob(otherJob, () => {}), e => e.code === 'seller_state_capacity'); f.store.close();
});
test('a lost exact owner row fences subsequent saves', async t => {
  const f = await durableFixture(t), db = connect(f.path);
  await f.store.withJob(JOB, () => { db.prepare('DELETE FROM seller_locks WHERE job=?').run(JOB); assert.throws(() => f.store.saveSession({ jobId: JOB }), e => e.code === 'seller_state_fenced'); });
  db.close(); f.store.close();
});
test('wrong signer, listing context and tampered session signatures refuse', async t => {
  const f = await durableFixture(t); await f.store.withJob(JOB, () => f.store.saveSession({ jobId: JOB })); f.store.close();
  await assert.rejects(createSellerDurableState({ ...f.config, integritySigner: { claim: buyer.claim, sign: buyer.signBytes } }), e => e.code === 'seller_state_corrupt');
  await assert.rejects(createSellerDurableState({ ...f.config, listingPin: { contentHash: 'b'.repeat(64) } }), e => e.code === 'seller_state_corrupt');
  const db = connect(f.path), row = db.prepare('SELECT value FROM seller_jobs WHERE job=?').get(JOB), value = JSON.parse(row.value); value.payload.body.session.TEST = 'tampered';
  db.prepare('UPDATE seller_jobs SET value=? WHERE job=?').run(JSON.stringify(value), JOB); db.close();
  const reopened = await f.reopen(); assert.throws(() => reopened.loadSession(JOB), e => e.code === 'seller_state_corrupt'); reopened.close();
});
test('a session whose job id reads differently when copied is refused and nothing is kept', async t => {
  const f = await durableFixture(t);
  await f.store.withJob(JOB, () => {
    let reads = 0;
    const session = { get jobId() { return reads++ === 0 ? JOB : otherJob; } };
    assert.throws(() => f.store.saveSession(session), e => e.code === 'seller_state_job_invalid');
    assert.equal(f.store.loadSession(JOB), null);
    assert.deepEqual(f.store.sessions(), []);
    f.store.saveSession({ jobId: JOB, TEST: 'saved after the refusal' });
  });
  assert.equal(f.store.loadSession(JOB).TEST, 'saved after the refusal'); f.store.close();
});
test('retaining the same context again succeeds when it holds a value JSON stores differently', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'TEST-durable-context-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const store = await createSellerDurableState({ dir, integritySigner: { claim: seller.claim, sign: seller.signBytes }, listingPin: { contentHash: 'a'.repeat(64) } });
  const context = { admittedAt: new Date(0) };
  store.retainContext(context); store.retainContext(context);
  assert.deepEqual(store.context(), { admittedAt: '1970-01-01T00:00:00.000Z' });
  assert.throws(() => store.retainContext({ admittedAt: new Date(1) }), e => e.code === 'seller_state_context_conflict'); store.close();
});
test('a context that is not an object is refused, and leaves the first real context to be kept', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'TEST-durable-context-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const store = await createSellerDurableState({ dir, integritySigner: { claim: seller.claim, sign: seller.signBytes }, listingPin: { contentHash: 'a'.repeat(64) } });
  for (const value of [null, undefined, 'TEST', 7, true, ['TEST'], () => {}, { TEST: 1n }, { toJSON: () => null }]) {
    assert.throws(() => store.retainContext(value), e => e.code === 'seller_state_context_invalid');
    assert.equal(store.context(), null);
  }
  store.retainContext({ TEST: 'kept' });
  assert.throws(() => store.retainContext(null), e => e.code === 'seller_state_context_invalid');
  assert.deepEqual(store.context(), { TEST: 'kept' }); store.close();
});
