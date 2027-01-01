import assert from 'node:assert/strict';
import test from 'node:test';
import { finishTwoSidedBootstrap, MAX_START_WAIT_MS, untilStartFree } from '../src/dacs/seller-start-wait.mjs';

test('a two-sided answer received in time expires if preparing the identity reaches eight minutes', async () => {
  const generatedAt = 1000, deadline = generatedAt + MAX_START_WAIT_MS;
  const operation = { state: { protocol: { sessionBegin: { challengeScope: { generatedAt } } } } };
  let time = deadline - 1, inStep = false, saves = 0;
  const now = () => time;
  const expire = () => {
    assert.equal(inStep, false, 'record expiry outside the identity transaction');
    return 'expired';
  };
  const challenge = await untilStartFree(async () => ({}), now, generatedAt, expire);
  assert.notEqual(challenge, 'expired');
  const gate = {
    async identityStep(order, save) {
      assert.equal(order, operation);
      inStep = true;
      const result = save(answer => {
        assert.equal(answer, challenge);
        time = deadline;
        return { patch: { challenge }, message: 'identity' };
      });
      inStep = false;
      return result;
    },
  };
  const result = await finishTwoSidedBootstrap(gate, operation, challenge, now, expire, () => { saves++; });
  assert.equal(saves, 0);
  assert.equal(result, 'expired');
});
