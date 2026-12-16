import assert from 'node:assert/strict';
import test from 'node:test';
import { DACS_SELLER_HTTP_PATHS as PATHS } from '@kynesyslabs/dacs/wire';
import { answeredHandoffEntry, savedAnswer } from '../src/dacs/delegated-commands.mjs';

const refusal = (error) => ({ error, message: 'TEST seller response' });
const cases = [
  [200, {}, 'result'],
  [503, refusal('seller_effect_pending'), 'unknown'],
  [503, refusal('context_attempt_pending'), 'unknown'],
  [503, refusal('seller_not_ready'), 'unknown'],
  [500, refusal('seller_effect_unresolved'), 'held'],
  [408, refusal('peer_delegation_expired'), 'readback-only'],
  [409, refusal('peer_operation_mismatch'), 'definite'],
  [503, refusal('seller_stopped'), 'suspended'],
];

function checkSavedClass(route, status, answer, expectedClass) {
  const pending = { route, stage: 'pending', requestId: 'TEST-command' };
  const request = { requestId: pending.requestId, wireBodyHash: 'TEST-body-hash', listingPin: {} };
  const bodyBytes = Buffer.from(JSON.stringify({ request, result: { answer } }));
  const entry = answeredHandoffEntry(pending, request, bodyBytes, status);
  assert.equal(pending.stage, 'pending');
  assert.equal(pending.answerClass, undefined);
  const reopened = JSON.parse(JSON.stringify(entry));
  assert.deepEqual([entry.stage, entry.answerClass, reopened.answerClass], ['answered', expectedClass, expectedClass]);
  const before = JSON.stringify(reopened);
  for (let repeat = 0; repeat < 2; repeat += 1) {
    if (status >= 200 && status <= 299) assert.deepEqual(savedAnswer(reopened), answer);
    else assert.throws(() => savedAnswer(reopened), (error) => error.code === answer.error && error.details.status === status);
  }
  assert.equal(JSON.stringify(reopened), before);
  if (answer.cause) assert.equal(reopened.refusal.cause, answer.cause);
}

for (const [name, route] of Object.entries(PATHS)) {
  for (const [status, answer, answerClass] of cases) {
    test(`${name} retains ${answerClass} for ${status} ${answer.error ?? 'success'} through saved replay`, () => {
      checkSavedClass(route, status, answer, answerClass);
    });
  }
}

for (const [name, status, answer, answerClass] of [
  ['context', 429, refusal('rate_limited'), 'failed-bootstrap'],
  ['contextChallenge', 429, refusal('rate_limited'), 'definite'],
  ['proposals', 200, { status: 'held' }, 'progress'],
  ['payments', 200, { status: 'payment-evidenced', delivery: { status: 'waiting' } }, 'progress'],
  ['payments', 503, { ...refusal('seller_stopped'), cause: 'explicit_resume_required' }, 'suspended'],
  ['bundleRequest', 422, refusal('not_delivered'), 'held'],
  ['bundleCountersignature', 503, refusal('bundle_finalization_unavailable'), 'held'],
]) {
  test(`${name} retains its route-specific ${answerClass} for ${status} through saved replay`, () => {
    checkSavedClass(PATHS[name], status, answer, answerClass);
  });
}
