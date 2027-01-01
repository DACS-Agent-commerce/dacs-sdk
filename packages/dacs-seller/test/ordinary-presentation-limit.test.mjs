import test from 'node:test';
import assert from 'node:assert/strict';
import { contextWireWorld, JOB2 } from './helpers/context-wire-world.mjs';

test('ordinary context keeps the phase zero request limit on the twenty-first refused answer', async t => {
  const w = await contextWireWorld(t);
  const nonce = await w.issue();
  const bad = await w.startContext({ nonce: '0'.repeat(64) });
  for (let i = 0; i < 20; i++) {
    const reply = await w.post(bad);
    assert.deepEqual([reply.status, reply.body.error], [409, 'context_challenge_mismatch']);
  }
  const next = await w.restartHost();
  const repeated = await next.post(bad);
  assert.deepEqual([repeated.status, repeated.body.error], [409, 'context_challenge_mismatch']);
  assert.equal(next.challengeOf(nonce).state, 'issued');
  assert.equal((await next.post(await next.startContext({ nonce }))).status, 200);
  assert.equal((await next.post(await next.startContext({ jobId: JOB2 }))).status, 200);
});
