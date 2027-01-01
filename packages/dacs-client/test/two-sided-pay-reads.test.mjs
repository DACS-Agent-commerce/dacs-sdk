import test from 'node:test';
import assert from 'node:assert/strict';
import { payCases, payProcess } from './helpers/pay-process.mjs';
import { world } from './helpers/two-sided-service.mjs';

for (const port of ['refreshCredentials', 'twoSidedStep']) {
  test(`Pay holds on an incomplete ${port} read across restarts`, async t => {
    const answers = ['pending', 'throw', 'reject', 'undefined', 'malformed', 'late'];
    answers.push(port === 'refreshCredentials' ? 'elapsed' : 'clock');
    const cases = payCases(t, answers.map(answer => ({ port, answer })));
    const first = await payProcess('read', cases);
    cases.forEach((input, i) => { input.id = first[i].id; });
    for (const [i, { answer, id }] of cases.entries()) {
      const steps = Number(answer === 'elapsed' || answer === 'clock');
      const result = answer === 'elapsed' ? 'invalid_state' : 'payment_state_unknown';
      assert.deepEqual(first[i], { id, result, calls: 1 - steps, lane: 0, status: 'awaiting_approval',
        steps, issued: 0, challenges: 0, approvals: 0, coordinates: null }, answer);
    }
    assert.deepEqual(await payProcess('read', cases), first);
  });
}

test('ordinary Pay issues a challenge without either two-sided read', async t => {
  const w = world(t, ':memory:', { single: true, released: true });
  w.seed('awaiting_approval');
  w.protocol.refreshCredentials = w.protocol.twoSidedStep = assert.fail;
  assert.equal(await w.issue(), 'challenge-1');
  assert.equal(w.get().status, 'awaiting_approval');
});
