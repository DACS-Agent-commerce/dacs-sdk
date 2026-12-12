// A delegated command's saved answer carries the seller answer class, so a readback step can tell an outcome the seller did
// not establish (a 5xx or a held answer) from a result or a definite refusal, and send the same command bytes again.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DACS_SELLER_HTTP_PATHS as PATHS } from '@kynesyslabs/dacs/wire';
import { answeredHandoffEntry, retryableCommandAnswer, savedAnswer } from '../src/dacs/delegated-commands.mjs';
import { SELLER_ANSWER_CLASS } from '../src/dacs/seller-response-class.mjs';

const request = Object.freeze({ requestId: 'TEST-request', method: 'POST', path: PATHS.commitments, route: PATHS.commitments,
  bodyHash: 'a'.repeat(64), wireBodyHash: 'b'.repeat(64), listingPin: Object.freeze({ listingId: 'TEST-listing' }) });
const pending = (route = PATHS.commitments) => ({ route, jobId: 'TEST-job', buyer: 'TEST-buyer', seller: 'TEST-seller',
  bodyHash: 'a'.repeat(64), wireBodyHash: null, bodyB64: 'AA', stage: 'pending' });
const bodyOf = (answer) => Buffer.from(JSON.stringify({ request, result: { answer } }));

test('a saved answer carries the seller answer class, and only an outcome the seller did not establish is retryable', () => {
  const cases = [
    ['a 200 result', 200, { status: 'ok' }, SELLER_ANSWER_CLASS.RESULT, false],
    ['a 503 seller_effect_pending answer', 503, { error: 'seller_effect_pending', message: 'TEST the effect is pending' }, SELLER_ANSWER_CLASS.UNKNOWN, true],
    ['a 500 seller_effect_unresolved answer', 500, { error: 'seller_effect_unresolved', message: 'TEST the effect is unresolved' }, SELLER_ANSWER_CLASS.HELD, true],
    ['a 429 answer', 429, { error: 'TEST_rate_limited', message: 'TEST the seller is busy' }, SELLER_ANSWER_CLASS.UNKNOWN, true],
    ['a definite 409 refusal', 409, { error: 'peer_job_mismatch', message: 'TEST another job' }, SELLER_ANSWER_CLASS.DEFINITE, false],
  ];
  for (const [name, status, answer, answerClass, retryable] of cases) {
    const kept = answeredHandoffEntry(pending(), request, bodyOf(answer), status);
    assert.equal(kept.stage, 'answered', name);
    assert.equal(kept.answerClass, answerClass, name);
    assert.equal(retryableCommandAnswer(kept), retryable, name);
  }
});

test('an unanswered handoff entry is not retryable, and a later established answer clears the refusal kept before it', () => {
  assert.equal(retryableCommandAnswer(pending()), false);
  const refused = answeredHandoffEntry(pending(), request, bodyOf({ error: 'TEST_refused', message: 'TEST the seller refused' }), 409);
  assert.deepEqual(refused.refusal, { status: 409, error: 'TEST_refused', message: 'TEST the seller refused' });
  const answered = answeredHandoffEntry(refused, request, bodyOf({ status: 'ok' }), 200);
  assert.equal('refusal' in answered, false);
  assert.equal(savedAnswer(answered).status, 'ok');
});
