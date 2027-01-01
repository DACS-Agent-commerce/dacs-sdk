// Exercise the same late reports with an ordinary restart or a second buyer checking a saved two-sided order.
import assert from 'node:assert/strict';
import { ask, outcomeOf, PAYMENTS, protocolOf, recheck, recheckForReceipt, savedReport, viewOf } from './paid-access-world.mjs';
import { assertReceiptHeld } from './paid-receipt-steps.mjs';

const PAID_AND_OPEN = /^paid, delivery not confirmed yet; do not pay again \(/;
// The seller's answer to the next report, after the lookup before it, reaches the buyer as `change(answer)`.
export const changeReport = (b, change) => b.changeNext(PAYMENTS, (lookup) => { b.changeNext(PAYMENTS, change); return lookup; });
const lastAttempt = (b, p) => protocolOf(b, p).attempts.at(-1);
export function assertPaidAndOpen(b, p, label) {
  const { next, layers } = viewOf(b, p);
  assert.match(next, PAID_AND_OPEN, label);
  assert.equal(layers.service, 'not-confirmed', label);
}

export async function checkProgressRequests(t, w, atRestart) {
  const { b, p } = w, before = b.relayed(PAYMENTS).length;
  const answers = () => b.relayed(PAYMENTS).slice(before).map(({ host }) => host.status);
  // A full progress pause is 30 s. It passes on that shared clock, and not in the time this test waits below.
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
    if (!new Error().stack.includes('at pollPayment (')) return timer(callback, ms, ...args);
    b.advanceBoth(ms);
    return setImmediate(callback);
  });
  w.minute(31);
  const held = w.hold(), first = ask(b, savedReport(b));
  let asking = null;
  try {
    await held.reached;
    // Each progress check looks up the payment and reports it again while the seller is working.
    for (const count of [10, 20]) {
      asking = outcomeOf(() => p.call('protocolRecheck'));
      for (const end = Date.now() + 45_000; answers().length < count && !answers().includes(429) && Date.now() < end;) await new Promise((resolve) => { setTimeout(resolve, 25); });
      assert.ok(answers().length >= count, `${count} answers: ${answers()}`);
      if (count === 10) { await atRestart(b, p); await asking; }
    }
  } finally { held.release(); }
  await first;
  await asking;
  await recheckForReceipt(b, p);
  assertReceiptHeld(b, p);
  b.restart();
  await recheckForReceipt(b, p);
  assertReceiptHeld(b, p, 'after a restart with verified delivery');
  assert.deepEqual(answers().filter((status) => status === 429), []);
}

export async function checkUnansweredReports(w, atRestart) {
  const { b, p } = w, { script } = b.native.node;
  assertPaidAndOpen(b, p, 'the report was lost');
  const unanswered = {
    'nothing arrives': () => b.gate(PAYMENTS, 'lose-request'),
    'the answer is lost': () => changeReport(b, (answer) => { b.gate(PAYMENTS, null); throw new Error(`TEST the answer ${answer.status} is lost`); }),
    'the seller refuses': () => { script.transferRead = () => null; },
    'the delivery comes without its signed CREATE': () => { script.transferRead = null; changeReport(b, ({ status }) => ({ status, headers: { 'content-type': 'application/json' }, body: Buffer.from('{}') })); },
  };
  for (const at of [31, 90]) {
    w.minute(at);
    for (const [label, arrange] of Object.entries(unanswered)) {
      arrange();
      await recheck(b, p);
      script.transferRead = null;
      assertPaidAndOpen(b, p, `${label}, at minute ${at}`);
      assert.match(lastAttempt(b, p).reason, PAID_AND_OPEN, `${label}, at minute ${at}`);
    }
    await atRestart(b, p);
    assertPaidAndOpen(b, p, 'after a buyer restart');
  }
  const { transfer } = protocolOf(b, p), { includedAt, ...undated } = transfer;
  assert.ok(Number.isSafeInteger(includedAt));
  b.seedProtocol(p.id, { transfer: undated });
  assertPaidAndOpen(b, p, 'a transfer saved without the time of its block');
}
