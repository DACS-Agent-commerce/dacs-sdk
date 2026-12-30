import test from 'node:test';
import assert from 'node:assert/strict';
import { PAYMENT_START_MIN_LEFT_MS, paymentPossibleUntil } from '../src/dacs/protocol-purchases.mjs';
import { at } from './helpers/two-sided-service.mjs';
import { payCases, payProcess } from './helpers/pay-process.mjs';

test('approval needs current unpaid proof and time left in its transaction across restarts', async t => {
  const end = at + 1800000;
  const endIso = new Date(end).toISOString();
  const accepted = paymentPossibleUntil({ terms: { approvalExpiresAt: endIso }, expiresAt: endIso, state: { protocol: { agreement: { artifact: { terms: { deadline: end } } } } } });
  const tooShort = accepted + 1;
  assert.equal(accepted, end - PAYMENT_START_MIN_LEFT_MS);
  const inputs = [];
  for (const time of [end, accepted, tooShort, end + 1]) {
    for (const proof of [true, false]) inputs.push({ time, proof });
  }
  for (const time of [NaN, Infinity, -Infinity, String(accepted), null]) inputs.push({ time, proof: true });
  inputs.push({ time: accepted, proof: true, change: new Date(accepted).toISOString() });
  inputs.push({ time: accepted, proof: true, change: 'unreadable' });
  inputs.push({ time: accepted, proof: true, cancel: true });
  const cases = payCases(t, inputs);
  const ids = await payProcess('challenge', cases);
  cases.forEach((input, i) => { input.id = ids[i]; });

  const first = await payProcess('approve', cases);
  const restarted = await payProcess('approve', cases);
  for (const [i, { time, proof, change, cancel }] of inputs.entries()) {
    for (const [retry, answers] of [[false, first], [true, restarted]]) {
      const known = proof && Number.isFinite(time) && change !== 'unreadable';
      const short = known && time === tooShort && !change && !cancel;
      const approved = known && time <= accepted && !change && !cancel;
      const status = cancel ? 'cancelled' : approved ? 'approved' : short ? 'awaiting_approval' : known ? 'expired' : 'awaiting_approval';
      const result = approved && !retry ? 'approved' : short ? 'payment_time_too_short' : known ? 'invalid_state' : 'payment_state_unknown';
      const calls = Number(approved && !retry);
      assert.deepEqual(answers[i], { result, consumed: short ? 1 : calls, lane: calls, status, used: approved,
        times: approved ? [time] : [], coordinates: null }, `time ${time}, proof ${proof}, end ${change ?? end}, retry ${retry}`);
    }
  }
});
