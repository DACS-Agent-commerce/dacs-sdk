import test from 'node:test';
import assert from 'node:assert/strict';
import * as dacs from '@kynesyslabs/dacs';
import { isSlowBuyerWindowOpen } from '../../packages/dacs-client/src/dacs/two-sided-vet.mjs';

test('a supplied job deadline must be a safe integer for the buyer window to open', () => {
  const window = { now: 7, uncertainty: 1, challengeExpiresAt: 10 };
  for (const jobDeadline of ['9', NaN, Infinity, 9.5, null, undefined, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(isSlowBuyerWindowOpen({ ...window, jobDeadline }), false, String(jobDeadline));
  }
  assert.equal(isSlowBuyerWindowOpen(window), true);
  assert.equal(isSlowBuyerWindowOpen({ ...window, jobDeadline: 9 }), true);
  assert.equal(isSlowBuyerWindowOpen({ ...window, jobDeadline: 8 }), false);
});

test('the buyer reads its presentation and record helpers from the SDK root', async () => {
  for (const name of ['challengeDigest', 'expectedEvaluations', 'isInTime', 'isUsedUp', 'hasPassed', 'newChallengeRefusal',
    'presentedRefusal', 'evaluationDigest', 'checkPresentation', 'presentationSignedBytes', 'decideAsk', 'decideAnswer',
    'decideCheck', 'closeOpenChallenges', 'acceptedChallenge', 'nonceIsUsedUp', 'checkedBy', 'decidePair', 'createOwnRecord',
    'vetKey', 'isWritten', 'signedRecord', 'ownSide', 'ageLimits', 'requirementHash', 'requiredStanding']) {
    assert.equal(typeof dacs[name], 'function', name);
  }
  assert.ok(dacs.CHECKED_WORDS && dacs.CONTROL_PROVED);
  assert.equal(isSlowBuyerWindowOpen({ now: 7, uncertainty: 2, challengeExpiresAt: 10 }), true);
  assert.equal(isSlowBuyerWindowOpen({ now: 8, uncertainty: 2, challengeExpiresAt: 10 }), false);
  const evaluation = { session: { job: 'test-job' } };
  assert.deepEqual(await dacs.ownSide(null, { evaluation }), { state: 'absent', for: evaluation });
  const row = { body: { overallDecision: 'fail' }, signature: null };
  assert.deepEqual(await dacs.ownSide(row, { evaluation }), { state: 'failed-unsigned', for: evaluation });
});
