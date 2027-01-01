import assert from 'node:assert/strict';
import test from 'node:test';
import { contextWireWorld, JOB2 } from './helpers/context-wire-world.mjs';
import { causeOf } from './helpers/refusal-body.mjs';

test('ordinary first contact keeps the one-claim rule through replay, restart and the next order', async t => {
  const first = await contextWireWorld(t);
  const request = await first.startContext({ bundleChange: bundle => bundle.claims.push({ ref: first.other.claim }) });
  const reply = await first.post(request);
  assert.deepEqual([reply.status, reply.body.error], [409, 'buyer_bundle_unauthenticated']);
  assert.equal(first.challengeOf(request.nonce).failure.code, 'buyer_bundle_unauthenticated');
  assert.equal(first.counts.validations, 0);
  assert.equal(first.counts.vetWrites, 0);
  assert.equal(first.openHolds().length, 0);
  const replay = async world => {
    const again = await world.post(request);
    assert.deepEqual([again.status, again.body.error, causeOf(again.body)],
      [409, 'context_challenge_failed', 'buyer_bundle_unauthenticated']);
  };
  await replay(first);
  const next = await first.restartHost();
  await replay(next);
  next.behaviour.savedEvaluation = () => { throw new Error('an ordinary order has no directed evaluation'); };
  const clean = await next.startContext({ jobId: JOB2 });
  assert.equal((await next.post(clean)).status, 200);
  assert.equal(next.challengeOf(clean.nonce).state, 'accepted');
});
