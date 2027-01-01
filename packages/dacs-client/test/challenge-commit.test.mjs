import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { challenge, pendingChallenge, verifiedChallengePeer } from './helpers/saved-challenge.mjs';

test('stop at the first commit with the challenge answer, then continue without asking again', async t => {
  const { purchase, accept, sent } = await pendingChallenge(t);
  const { db } = purchase, exec = db.exec.bind(db);
  const reader = new DatabaseSync(db.prepare('PRAGMA database_list').get().file, { readOnly: true });
  const visible = reader.prepare('SELECT state FROM operations WHERE id=?');
  db.exec = sql => {
    const result = exec(sql);
    if (sql === 'COMMIT' && sent.length) {
      const p = JSON.parse(visible.get(purchase.op.id).state).protocol;
      if (p.delegatedCommandHandoffs[p.contextChallenge.requestId].answer) throw new Error('stop after commit');
    }
    return result;
  };
  try { await assert.rejects(accept(), /stop after commit/); } finally { reader.close(); }
  purchase.reopen();
  assert.equal(purchase.get().state.protocol.contextChallenge.answer, undefined);
  for (let i = 0; i < 2; i++) {
    await accept();
    const row = purchase.get();
    assert.deepEqual(row.state.protocol.contextChallenge.answer, challenge);
    assert.deepEqual(sent, [row.state.protocol.contextChallenge.requestId]);
    assert.ok(verifiedChallengePeer(row));
  }
  const next = await pendingChallenge(t);
  await next.accept();
  assert.ok(verifiedChallengePeer(next.purchase.get()));
  assert.notEqual(next.sent[0], sent[0]);
});

test('a failed peer write propagates and rolls back the handoff answer', async t => {
  const { purchase, accept, sent } = await pendingChallenge(t);
  // The two-sided operations object is frozen. Fail the write itself until this connection closes.
  purchase.db.exec(`CREATE TEMP TRIGGER fail_peer BEFORE UPDATE OF state ON operations
    WHEN json_extract(NEW.state, '$.protocol.peer') IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'peer write failed'); END`);
  await assert.rejects(accept(), /peer write failed/);
  purchase.reopen();
  const p = purchase.get().state.protocol;
  assert.equal(p.delegatedCommandHandoffs[p.contextChallenge.requestId].answer, undefined);
  assert.equal(p.peer, undefined);
  await accept();
  assert.ok(verifiedChallengePeer(purchase.get()));
  assert.deepEqual([...new Set(sent)], [p.contextChallenge.requestId]);
});
