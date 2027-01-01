import test from 'node:test';
import assert from 'node:assert/strict';
// The challenge and both approval processes open orders on the same private wire.
const privateBuild = new URL('../../../test/wire/privateProfile.mjs', import.meta.url).href;
await import(privateBuild);
const { PAYMENT_START_MIN_LEFT_MS, paymentPossibleUntil } = await import('../src/dacs/protocol-purchases.mjs');
const { at } = await import('./helpers/two-sided-service.mjs');
const { payCases, payProcess } = await import('./helpers/pay-process.mjs');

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
  // A short window at entry leaves the challenge untouched. Crossing the same
  // boundary during verification must roll back the consumed challenge.
  inputs.push({ time: tooShort, proof: true, duringVerification: true });
  for (const time of [NaN, Infinity, -Infinity, String(accepted), null]) {
    inputs.push({ time, proof: true }, { time, proof: true, afterProof: true });
  }
  inputs.push({ time: accepted, proof: true, change: new Date(accepted).toISOString() });
  inputs.push({ time: accepted, proof: true, change: 'unreadable' });
  inputs.push({ time: accepted, proof: true, cancel: true });
  const cases = payCases(t, inputs);
  const ids = await payProcess('challenge', cases, privateBuild);
  cases.forEach((input, i) => { input.id = ids[i]; });

  const first = await payProcess('approve', cases, privateBuild);
  const restarted = await payProcess('approve', cases, privateBuild);
  for (const [i, { time, proof, change, cancel, duringVerification, afterProof }] of inputs.entries()) {
    for (const [retry, answers] of [[false, first], [true, restarted]]) {
      const known = proof && Number.isFinite(time) && change !== 'unreadable';
      const short = known && time === tooShort && !change && !cancel;
      const approved = known && time <= accepted && !change && !cancel;
      const status = cancel ? 'cancelled' : approved ? 'approved' : short ? 'awaiting_approval' : known ? 'expired' : 'awaiting_approval';
      const badLinkClock = !Number.isFinite(time) && !afterProof;
      const result = badLinkClock ? 'not_found' : approved && !retry ? 'approved' : short ? 'payment_time_too_short' : known ? 'invalid_state' : 'payment_state_unknown';
      const calls = Number(approved && !retry);
      // The saved refusal keeps the later time on restart, before verification.
      const consumed = duringVerification && !retry ? 1 : calls;
      assert.deepEqual(answers[i], { result, consumed, lane: calls, status, used: approved,
        times: approved ? [time] : [], coordinates: null }, `time ${time}, proof ${proof}, end ${change ?? end}, after proof ${Boolean(afterProof)}, during verification ${Boolean(duringVerification)}, retry ${retry}`);
    }
  }
});
