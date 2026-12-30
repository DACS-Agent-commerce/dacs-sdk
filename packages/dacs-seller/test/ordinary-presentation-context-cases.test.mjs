// The first context request of a one-sided purchase over HTTP, with the evaluation the seller itself saved with the challenge.
import test from 'node:test';
import assert from 'node:assert/strict';
import { savedEvaluationFor } from '../src/dacs/seller-context-route.mjs';
import { JOB, JOB2, contextWireWorld } from './helpers/context-wire-world.mjs';

/** The world with the reader the host uses, in place of the helper's made-up evaluation. */
function withSavedEvaluation(w) {
  w.behaviour.savedEvaluation = savedEvaluationFor({ store: w.store });
  return w;
}
const stateOf = (w, { nonce }) => w.challengeOf(nonce).state;

test('a one-sided purchase gets its context, the same answer again, also after a restart, and the next purchase goes the same way', async (t) => {
  let w = withSavedEvaluation(await contextWireWorld(t));
  const request = await w.startContext();
  const first = await w.post(request);
  assert.equal(first.status, 200, first.text);
  assert.equal(stateOf(w, request), 'accepted');
  const again = await w.post(request);
  assert.deepEqual([again.status, again.text], [200, first.text]);
  assert.equal(w.counts.vetWrites, 2, 'the repeat does no work again');
  await w.settleJob();
  w = withSavedEvaluation(await w.restartHost());
  const later = await w.post(request);
  assert.deepEqual([later.status, later.text], [200, first.text]);
  assert.equal(w.counts.vetWrites, 0);
  const next = await w.startContext({ jobId: JOB2 });
  assert.equal((await w.post(next)).status, 200);
  assert.equal(stateOf(w, next), 'accepted');
});

test('a foreign presenter gets no context for a one-sided purchase and does no work', async (t) => {
  const w = withSavedEvaluation(await contextWireWorld(t));
  const foreign = await w.startContext({ presenter: w.other });
  const answer = await w.post(foreign);
  assert.equal(answer.status, 409, answer.text);
  assert.deepEqual([w.counts.validations, w.counts.vetWrites, w.rowOf()], [0, 0, null]);
});
