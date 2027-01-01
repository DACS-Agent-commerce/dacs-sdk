// A two-sided purchase through the buy driver against the simulated nodes: whole, stopped after each step and gone on with, stopped
// between the payment's signature and its sending, and with a payment the node refuses.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';

const WRITES = ['CompositeVerificationRecord', 'CompositeVerificationRecord', 'Agreement', 'FinalityCommitmentRecord', 'native'];
const DONE = [...WRITES, 'Deliverable', 'SettlementEvidence'];
const count = (list, kind) => list.filter((entry) => entry === kind).length;

async function run(t, input) {
  const child = fork(new URL('./testnet-buy-two-sided-child.mjs', import.meta.url), [JSON.stringify(input)], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  t.after(() => { child.kill('SIGKILL'); });
  let answer;
  child.on('message', (message) => { answer = message; });
  await once(child, 'close');
  assert.ok(answer?.result, answer?.failed ?? 'the child gave no answer');
  return answer.result;
}

function assertDelivered(last) {
  assert.equal(last.success, true, JSON.stringify(last));
  assert.equal(last.partyCheck, 'two-sided');
  assert.equal(last.status, 'settled_verified');
  assert.deepEqual(last.sent, ['Listing', ...DONE]);
  assert.deepEqual(last.signed, DONE);
}

test('a whole two-sided purchase: a seller that is not listed is refused first, then each write is signed and sent once', async (t) => {
  const { runs: [unlisted, last], readback, signed, sent } = await run(t, {});
  assert.deepEqual(unlisted.steps, [{ step: 'prepare', outcome: 'refused', code: 'ADMISSION-NOT-LISTED' }]);
  assertDelivered(last);
  assert.deepEqual(readback.find(({ read }) => read === 'verify-deal'), { read: 'verify-deal', result: 'verified', code: 'payment_only' });
  assert.deepEqual([signed, sent], [last.signed, last.sent], 'reading back signs and sends nothing');
});

// Each stop is followed by a new buyer over the same files, as a new start of the command.
const BEFORE_PAYMENT = ['prepare', 'agreement-begin-request', 'agreement-begin-accept', 'agreement-identity', 'agreement-delegation',
  'agreement-identity-accept', 'agreement-context-accept', 'agreement-plan', 'agreement-submit'];
async function stopped(t, stops, payments) {
  const { runs: [, ...runs] } = await run(t, { stops });
  const last = runs.pop();
  assert.deepEqual(runs.map(({ stopAfter }) => stopAfter), stops);
  for (const entry of runs) {
    // Once the payment may have left, the driver reports a stop as an unknown outcome, as in every other purchase.
    assert.equal(entry.stop.reason, payments ? 'unknown-outcome' : 'operator-interrupt', JSON.stringify(entry));
    assert.ok(entry.steps.some(({ step, outcome }) => step === entry.stopAfter && outcome === 'ok'), JSON.stringify(entry));
    assert.equal(count(entry.sent, 'native'), payments, entry.stopAfter);
  }
  assertDelivered(last);
}
test('stopped after each step before the payment, a two-sided purchase goes on each time, then pays and delivers once', (t) => stopped(t, BEFORE_PAYMENT, 0));
test('stopped between the payment\'s signature and its sending, going on signs no second payment', async (t) => {
  const { runs: [, first, last], faults } = await run(t, { stops: ['payment-handoff'], fault: 'stop-before-send' });
  assert.equal(faults, 1);
  for (const entry of [first, last]) {
    assert.equal(entry.success, false, JSON.stringify(entry));
    assert.equal(count(entry.signed, 'native'), 1, JSON.stringify(entry));
    assert.equal(count(entry.sent, 'native') + count(entry.sent, 'Deliverable'), 0, JSON.stringify(entry));
  }
});
test('a payment the node refuses is signed once, is not sent again and delivers nothing', async (t) => {
  const { runs: [, first, last], faults } = await run(t, { stops: ['payment-report'], fault: 'refused' });
  assert.equal(faults, 1);
  for (const entry of [first, last]) {
    assert.equal(entry.success, false, JSON.stringify(entry));
    assert.equal(count(entry.signed, 'native'), 1, JSON.stringify(entry));
    assert.equal(count(entry.sent, 'native') + count(entry.sent, 'Deliverable'), 0, JSON.stringify(entry));
  }
});
test('stopped after the payment and after its report, a two-sided purchase goes on and never pays again', (t) => stopped(t, ['payment-handoff', 'payment-report'], 1));
