// How a bundle request or countersignature whose request ran out is asked again. No purchase in this build reaches a bundle command, so
// the decision is tested on its own.
import assert from 'node:assert/strict';
import test from 'node:test';
import { DACS_SELLER_HTTP_PATHS, WireError } from '@kynesyslabs/dacs/wire';
import { runOrAskAgain } from '../src/dacs/delegated-commands.mjs';

const { bundleRequest: REQUEST, bundleCountersignature: COUNTERSIGNATURE } = DACS_SELLER_HTTP_PATHS;
const EXPIRED = Object.freeze({ status: 408, error: 'peer_expired' });
const UNCERTAIN = Object.freeze({ status: 503, error: 'operation_uncertain' });

/**
 * The saved commands of one job, by request ID, whose sends are answered in turn by `answers`: a plain object is a refusal, which is
 * saved and thrown. `sentBefore` is whether the first command may have reached the seller in an earlier call.
 */
function commands(answers, { saved = {}, sentBefore = false } = {}) {
  const refusals = { ...saved }, sent = [], admitted = [];
  const run = async (requestId) => {
    if (refusals[requestId]) throw Object.assign(new Error(refusals[requestId].error), { code: refusals[requestId].error });
    sent.push(requestId);
    const answer = answers.shift();
    if (answer instanceof Error) throw answer;
    if (typeof answer === 'string') return answer;
    refusals[requestId] = answer;
    throw Object.assign(new Error(answer.error), { code: answer.error });
  };
  const admitAgain = (requestId) => { admitted.push(requestId); return `${requestId}-again`; };
  return { sent, admitted, ask: () => runOrAskAgain({ requestId: 'first', run, refusalOf: (requestId) => refusals[requestId], sentBefore: () => sentBefore, admitAgain }) };
}

for (const route of [REQUEST, COUNTERSIGNATURE]) {
  test(`${route} refused as expired is asked once more under a new request ID`, async () => {
    const now = commands([EXPIRED, 'the stored result']);
    assert.equal(await now.ask(), 'the stored result');
    assert.deepEqual([now.sent, now.admitted], [['first', 'first-again'], ['first']]);

    const earlier = commands(['the stored result'], { saved: { first: EXPIRED } });
    assert.equal(await earlier.ask(), 'the stored result');
    assert.deepEqual([earlier.sent, earlier.admitted], [['first-again'], ['first']], 'a refusal saved earlier is not sent again');

    const twice = commands([EXPIRED, EXPIRED]);
    await assert.rejects(twice.ask(), { code: 'peer_expired' });
    assert.deepEqual([twice.sent, twice.admitted], [['first', 'first-again'], ['first']], 'one call asks at most twice');
  });

  test(`${route} sent in an earlier call and answered with nothing the buyer can authenticate is asked once more under a new request ID`, async () => {
    for (const unusable of [new WireError('peer_response_mismatch', 503), Object.assign(new Error('TEST unsigned'), { code: 'seller_command_answer_invalid' })]) {
      const resent = commands([unusable, 'the stored result'], { sentBefore: true });
      assert.equal(await resent.ask(), 'the stored result', unusable.code);
      assert.deepEqual([resent.sent, resent.admitted], [['first', 'first-again'], ['first']], unusable.code);

      const first = commands([unusable]);
      await assert.rejects(first.ask(), { code: unusable.code });
      assert.deepEqual([first.sent, first.admitted], [['first'], []], 'a first send with no usable answer stays unanswered for the next call');
    }
    const lostAgain = commands([Object.assign(new Error('TEST the answer was lost'), { code: 'seller_unavailable' })], { sentBefore: true });
    await assert.rejects(lostAgain.ask(), { code: 'seller_unavailable' });
    assert.deepEqual([lostAgain.sent, lostAgain.admitted], [['first'], []]);
  });

  test(`${route} with any other outcome is not asked again`, async () => {
    const answered = commands(['a result']);
    assert.equal(await answered.ask(), 'a result');
    for (const [outcome, code] of [[UNCERTAIN, 'operation_uncertain'], [{ status: 503, error: 'seller_effect_pending' }, 'seller_effect_pending'],
      [Object.assign(new Error('TEST the answer was lost'), { code: 'seller_unavailable' }), 'seller_unavailable']]) {
      const other = commands([outcome]);
      await assert.rejects(other.ask(), { code });
      assert.deepEqual([other.sent, other.admitted], [['first'], []], code);
    }
    assert.deepEqual([answered.sent, answered.admitted], [['first'], []]);
  });
}
