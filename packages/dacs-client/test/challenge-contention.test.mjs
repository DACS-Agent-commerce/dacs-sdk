import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pendingChallenge, verifiedChallengePeer } from './helpers/saved-challenge.mjs';

test('a rival writer cannot interrupt the buyer between the answer commit and its proof', async t => {
  const { purchase, accept, sent } = await pendingChallenge(t);
  const { db } = purchase, exec = db.exec.bind(db);
  const rival = new DatabaseSync(db.prepare('PRAGMA database_list').get().file);
  const visible = rival.prepare('SELECT state FROM operations WHERE id=?');
  // Take the writer lock for one transaction if the handoff is already durable without its proof.
  db.exec('PRAGMA busy_timeout=0');
  let interrupted = false;
  db.exec = sql => {
    if (sql === 'BEGIN IMMEDIATE' && !interrupted) {
      const p = JSON.parse(visible.get(purchase.op.id).state).protocol;
      if (!p.peer && p.delegatedCommandHandoffs?.[p.contextChallenge?.requestId]?.answer) {
        interrupted = true;
        rival.exec('BEGIN IMMEDIATE');
        try { return exec(sql); } finally { rival.exec('ROLLBACK'); }
      }
    }
    return exec(sql);
  };
  try { await accept(); } finally { rival.close(); }
  purchase.reopen();
  await accept();
  const row = purchase.get();
  assert.deepEqual(sent, [row.state.protocol.contextChallenge.requestId]);
  assert.ok(verifiedChallengePeer(row), 'the saved seller proof must survive the competing writer');
  assert.equal(interrupted, false);
});
