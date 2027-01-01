import test from 'node:test';
import assert from 'node:assert/strict';
import { payCases, payProcess } from './helpers/pay-process.mjs';
import { api, world } from './helpers/two-sided-service.mjs';

const held = ['payment_state_unknown', api.PURCHASE_HELD];

test('a late refresh leaves Pay held and the existing challenge unused across restarts', async t => {
  const cases = payCases(t, [{ obey: true }, { obey: false }]);
  const ids = await payProcess('challenge', cases);
  cases.forEach((input, i) => { input.id = ids[i]; });
  const expected = cases.map(({ obey }) => ({
    writes: Number(!obey), result: held, aborted: true, steps: 0, lane: 0, status: 'awaiting_approval',
    challenges: [{ id: 'challenge-1', consumed_at: null, consumed_by: null }], approvals: 0, coordinates: null,
  }));
  assert.deepEqual(await payProcess('refresh', cases), expected);
  for (const input of cases) input.inspect = true;
  assert.deepEqual(await payProcess('refresh', cases), expected.map(row => ({ ...row, result: undefined, aborted: undefined })));
});

test('Pay replaces an unanswered challenge and accepts one approval across restarts', async t => {
  const cases = payCases(t, [{ immediate: true }, { immediate: false }]);
  const run = (stage, inputs) => payProcess('retry', inputs.map(input => ({ ...input, stage })));
  const [same, saved] = await run('timeout', cases);
  for (const answer of [same, saved]) {
    assert.deepEqual(answer.result, held);
    assert.equal(answer.aborted, true);
    assert.equal(answer.status, 'awaiting_approval');
    assert.equal(answer.rows.length, 1);
    assert.equal(answer.rows[0].used, null);
    assert.deepEqual(answer.approvals, []);
    assert.equal(answer.lane, 0);
    assert.equal(answer.coordinates, null);
  }
  assert.deepEqual(same.rows, [{ ...same.issued, used: null }]);
  const input = { ...cases[1], id: saved.id };
  const old = saved.rows[0];
  const [retry] = await run('retry', [input]);
  assert.notEqual(retry.issued.id, old.id);
  assert.deepEqual(retry.rows, [{ ...retry.issued, used: null }]);
  const approve = async challenge => (await run('approve', [{ ...input, challenge }]))[0];
  const refused = await approve(old);
  assert.deepEqual(refused, { ...retry, issued: undefined, result: 'unknown_challenge' });
  const approved = await approve(retry.issued);
  assert.deepEqual(approved, { ...refused, status: 'approved', result: 'approved', lane: 1,
    rows: [{ ...retry.issued, used: saved.id }], approvals: [retry.issued.id] });
  assert.deepEqual(await approve(retry.issued), { ...approved, result: 'invalid_state', lane: 0 });
});

test('ordinary Pay keeps both unused challenges when the buyer asks again', async t => {
  const { retryPay } = await import('./helpers/pay-retry.mjs');
  const w = world(t, ':memory:', { single: true, released: true });
  w.seed('awaiting_approval');
  const first = await retryPay(w, { stage: 'retry' });
  const second = await retryPay(w, { stage: 'retry' });
  assert.notEqual(first.issued.id, second.issued.id);
  assert.deepEqual(second.rows, [first.issued, second.issued].map(challenge => ({ ...challenge, used: null })));
  assert.deepEqual(second.approvals, []);
});
