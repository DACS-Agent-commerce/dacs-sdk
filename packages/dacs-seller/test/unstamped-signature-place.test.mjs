import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import { buyer, JOB } from './helpers/protocol-fixture.mjs';
import { loadRecoveryStart, RECOVERY_PROFILE } from './helpers/seller-recovery-profile.mjs';

// A two-way order carries the Phase 1 revision. The start refuses an open TP-1 order with a module tuple.
await loadRecoveryStart();
const { durableFixture } = await import('./helpers/durable-state-fixture.mjs');

const next = JOB.slice(0, -1) + 'B';
const session = { twoSidedProfile: true, jobId: JOB, buyerBundle: { presentedBy: buyer.claim } };
const attempt = { ...session, signatureCommitmentAttempt: true,
  agreementSignedProjection: { hash: 'a'.repeat(64), content: { reference_block: 100 } } };
const proof = { kind: 'room-10', hash: 'a'.repeat(64), blockNumber: 116, blockHash: 'b'.repeat(64), checkedThroughBlock: 116 };
const legacyClosed = { kind: 'number-used', hash: 'b'.repeat(64), blockNumber: 104 };
const ordinary = { vetMode: 'tp1-g3-orchestrator' };
const counterparty = { vetMode: 'counterparty' };
const invalid = { code: 'seller_state_binding_invalid' };
const unresolved = { code: 'seller_signature_buyer_unresolved' };

async function places(t, twoSided) {
  const f = await durableFixture(t, { profileJob: JOB, profile: RECOVERY_PROFILE, twoSided });
  let store = f.store;
  t.after(() => store.close());
  return {
    async restart() { store.close(); store = await f.reopen(); },
    save: (row, release) => store.withJob(row.jobId, () => store.saveSession(row, undefined, release)),
    reserve: job => store.withJob(job, () => store.reserveSignatureCommitment(buyer.claim, job)),
    release: job => store.withJob(job, () => store.releaseSignatureCommitment(buyer.claim, job)),
    pending: () => store.pendingSignatureCommitment(buyer.claim),
    saved: () => store.loadSession(JOB),
  };
}

test('only a two-sided job takes a signature place when the context lacks a Vet stamp', async t => {
  for (const directed of [false, true]) {
    const f = await durableFixture(t, { twoSided: directed });
    try {
      const row = { ...attempt };
      if (!directed) delete row.twoSidedProfile;
      await f.store.withJob(JOB, () => f.store.saveSession(row));
      assert.equal(f.store.pendingSignatureCommitment(buyer.claim), directed ? JOB : null);
    } finally { f.store.close(); }
  }
});

test('an unstamped signature attempt excludes the next job across retry and restart', async t => {
  const p = await places(t, true);
  await p.save(attempt);
  assert.equal(p.pending(), JOB);
  await p.save(attempt);
  await p.restart();
  assert.deepEqual(p.saved(), attempt);
  await assert.rejects(p.reserve(next), unresolved);
  await assert.rejects(p.save({ ...attempt, jobId: next }), unresolved);
  assert.equal(p.pending(), JOB);
  await p.save({ ...attempt, signatureCommitmentClosed: proof });
  assert.equal(p.pending(), null);
});

test('an unstamped closure releases a pre-existing place once and leaves the next purchase alone', async t => {
  const p = await places(t, false);
  await p.reserve(JOB);
  await p.restart();
  assert.equal(p.pending(), JOB);
  const closed = { ...session, signatureCommitmentAttempt: true, signatureCommitmentClosed: proof };
  await p.save(closed);
  assert.equal(p.pending(), null);
  await p.restart();
  assert.deepEqual(p.saved(), closed);
  await p.reserve(next);
  await p.save(closed);
  assert.equal(p.pending(), next);
  await p.release(next);
  assert.equal(p.pending(), null);
});

test('an unstamped row can acquire only a counterparty stamp when taking the place', async t => {
  const p = await places(t, false);
  await p.save(session);
  await p.restart();
  await assert.rejects(p.save({ ...session, demDeliveryContext: ordinary, signatureCommitmentClosed: proof }, true), invalid);
  for (const demDeliveryContext of [ordinary, { vetMode: 'unknown' }, null, [], 'invalid']) {
    await assert.rejects(p.save({ ...attempt, demDeliveryContext }), invalid);
    assert.deepEqual(p.saved(), session);
    assert.equal(p.pending(), null);
  }
  const stamped = { ...attempt, demDeliveryContext: counterparty };
  await p.save(stamped);
  assert.equal(p.pending(), JOB);
  await p.restart();
  await assert.rejects(p.save(attempt), invalid);
  await assert.rejects(p.save({ ...attempt, demDeliveryContext: {} }), invalid);
  await assert.rejects(p.save({ ...attempt, demDeliveryContext: ordinary }), invalid);
  await assert.rejects(p.reserve(next), unresolved);
  await p.save({ ...session, demDeliveryContext: counterparty, signatureCommitmentClosed: proof }, true);
  assert.equal(p.pending(), null);
});

test('an unreadable session cannot be replaced with an ordinary attempt', async t => {
  const { store, path } = await durableFixture(t, { twoSided: false });
  t.after(() => store.close());
  await store.withJob(JOB, () => store.saveSession(attempt));
  const db = new Database(path);
  try {
    const { value } = db.prepare('SELECT value FROM seller_jobs WHERE job = ?').get(JOB);
    const write = db.prepare('UPDATE seller_jobs SET value = ? WHERE job = ?');
    write.run('{}', JOB);
    await assert.rejects(store.withJob(JOB, () => store.saveSession({ ...attempt, demDeliveryContext: ordinary })),
      { code: 'seller_state_corrupt' });
    assert.equal(store.pendingSignatureCommitment(buyer.claim), JOB);
    write.run(value, JOB);
  } finally { db.close(); }
  await store.withJob(JOB, () => store.saveSession({ ...attempt, signatureCommitmentClosed: proof }));
  assert.equal(store.pendingSignatureCommitment(buyer.claim), null);
});

test('an ordinary stamp leaves reservation and release explicit even beside an unstamped job', async t => {
  const p = await places(t, true);
  const row = { ...attempt, demDeliveryContext: ordinary };
  await p.save(row);
  assert.equal(p.pending(), null);
  await p.reserve(JOB);
  const closed = { ...row, signatureCommitmentClosed: proof };
  await p.save(closed);
  await p.restart();
  assert.equal(p.pending(), JOB);
  await assert.rejects(p.reserve(next), unresolved);
  await p.release(JOB);
  await p.save({ ...attempt, jobId: next });
  await p.save(closed);
  assert.equal(p.pending(), next);
  await p.save({ ...session, jobId: next, signatureCommitmentClosed: proof }, true);
  assert.equal(p.pending(), null);
});

test('a place already closed with number-used stays closed across restarts', async t => {
  const p = await places(t, true);
  await p.save(attempt);
  assert.equal(p.pending(), JOB);
  const closed = { ...attempt, signatureCommitmentClosed: legacyClosed };
  await p.save(closed);
  assert.equal(p.pending(), null);
  await p.restart();
  assert.deepEqual(p.saved(), closed);
  assert.equal(p.pending(), null);
});
