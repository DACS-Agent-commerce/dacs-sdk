import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPaymentCreateMarkers } from '../src/dacs/payment-create-markers.mjs';

const input = { jobId: 'job', logicalAddress: 'lane' };
const signed = { txHash: 'a'.repeat(64), signedTransaction: 'kept' };
// No CREATE of this address has ended, as the journal lists them for a send decision.
const noneEnded = () => [];
const busy = () => Object.assign(new Error('waiting for the store'), { code: 'SQLITE_BUSY' });

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'payment-check-'));
  const path = join(dir, 'journal.sqlite'), db = new DatabaseSync(path), other = new DatabaseSync(path);
  t.after(() => { db.close(); other.close(); rmSync(dir, { recursive: true, force: true }); });
  db.exec(`CREATE TABLE journal_meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE creates (logical_address TEXT, tx_hash TEXT, superseded_at INTEGER);
    INSERT INTO creates VALUES ('lane', '${signed.txHash}', NULL)`);
  const markers = (connection) => createPaymentCreateMarkers({ db: connection, table: 'creates', journalId: 'journal' });
  const store = markers(db), peer = markers(other), marker = store.keepPrepared(input, signed.txHash, 'delegated', false);
  const read = () => JSON.parse(other.prepare('SELECT value FROM journal_meta WHERE key = ?').get('payment-create:lane').value);
  const decision = () => peer.sendDecision(input, { live: signed, applied: false }, null, noneEnded);
  const stop = new AbortController(), sent = [];
  function send(permit, onBroadcast, from = marker) {
    const run = store.markedSend({
      activeRig: () => false, network: { assertWrite() {} }, approvalWait: stop.signal,
      keptUnsent: (hash, cause) => Object.assign(new Error(hash, { cause }), { code: 'operator_closing' }),
      assertLiveRow: () => assert.equal(db.prepare('SELECT tx_hash FROM creates WHERE superseded_at IS NULL').get()?.tx_hash, signed.txHash),
      locked: async (change) => {
        db.exec('BEGIN IMMEDIATE');
        try { change(); db.exec('COMMIT'); } catch (error) { db.exec('ROLLBACK'); throw error; }
      },
      readTimeoutMs: 200, withDeadline: (call) => call(new AbortController().signal),
      broadcast: (bytes) => { sent.push(bytes); return onBroadcast?.(); },
    });
    return run(signed, permit, input, undefined, from);
  }
  return { send, sent, read, decision, other, stop, peer };
}

test('a wait at the final check keeps the same CREATE prepared for the next report', async (t) => {
  for (const reason of ['busy', 'closing']) {
    const { send, sent, read, decision, peer, stop } = setup(t);
    await assert.rejects(send(() => {
      if (read().disposition !== 'sending') return;
      if (reason === 'busy') throw busy();
      stop.abort();
    }), { code: reason === 'busy' ? 'SQLITE_BUSY' : 'operator_closing' });
    assert.equal(read().disposition, 'prepared');
    assert.deepEqual(sent, []);
    if (reason === 'closing') continue;
    const scope = await peer.readWithheldCreateScope({ ...input, expectedJournalId: 'journal' });
    const { marker } = peer.sendDecision(input, { live: signed }, scope, noneEnded);
    await send(() => {}, undefined, marker);
    assert.deepEqual(sent, [signed]);
    assert.deepEqual(decision(), { readback: true });
  }
});

test('the final check respects a completed marker and a failed marker save', async (t) => {
  for (const change of ['completed', 'busy', 'retired']) {
    const { send, sent, read, other, peer } = setup(t);
    await assert.rejects(send(() => {
      if (read().disposition !== 'sending') return;
      if (change === 'completed') peer.sendDecision(input, { live: signed, applied: true }, null, noneEnded);
      if (change === 'busy') other.exec('BEGIN IMMEDIATE');
      if (change === 'retired') other.exec('UPDATE creates SET superseded_at = 1');
      throw busy();
    }), { code: 'SQLITE_BUSY' });
    if (change === 'busy') other.exec('ROLLBACK');
    assert.equal(read().disposition, change === 'completed' ? 'applied' : 'sending');
    assert.deepEqual(sent, []);
  }
});

test('another writer reads back the CREATE throughout a pending broadcast and after a late answer', async (t) => {
  const { send, sent, read, decision } = setup(t);
  const started = Promise.withResolvers(), answer = Promise.withResolvers();
  const result = send(() => {}, () => { started.resolve(); return answer.promise; });
  await Promise.race([started.promise, result]);
  assert.deepEqual(decision(), { readback: true });
  answer.reject(busy());
  await assert.rejects(result, { code: 'SQLITE_BUSY' });
  assert.equal(read().disposition, 'sending');
  assert.deepEqual(decision(), { readback: true });
  assert.deepEqual(sent, [signed]);
});
