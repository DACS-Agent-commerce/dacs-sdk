import test from 'node:test';
import assert from 'node:assert/strict';
import { contextWireWorld, JOB2 } from './helpers/context-wire-world.mjs';

test('ordinary context keeps the one-claim check and takes a fresh purchase without a directed evaluation', async t => {
  const w = await contextWireWorld(t);
  const first = await w.startContext({ bundleChange: bundle => bundle.claims.push({ ref: w.other.claim }) });
  const reply = await w.post(first);
  assert.deepEqual([reply.status, reply.body.error], [409, 'buyer_bundle_unauthenticated']);
  assert.equal(w.challengeOf(first.nonce).failure.code, 'buyer_bundle_unauthenticated');
  assert.equal(w.counts.holds.length, 0);
  const restarted = await w.restartHost();
  assert.equal((await restarted.post(first)).body.error, 'context_challenge_failed');
  const second = await restarted.startContext({ jobId: JOB2 });
  restarted.behaviour.savedEvaluation = () => assert.fail('an ordinary job has no directed evaluation');
  assert.equal((await restarted.post(second)).status, 200);
  assert.equal(restarted.challengeOf(second.nonce).state, 'accepted');
});
