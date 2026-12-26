// A paid purchase whose seller's clock was behind when the payment was reported still ends with one of every effect and the buyer's
// receipt: the buyer against the real delegated seller host, over native payments on the scripted node.
import assert from 'node:assert/strict';
import test from 'node:test';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';

await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { delegatedBuyerWorld } = await import('./helpers/delegated-buyer-world.mjs');
const { approvedPaidPurchase, assertReceiptHeld, effectsOf, entriesOn, protocolOf } = await import('./helpers/paid-receipt-steps.mjs');
const { payments: PAYMENTS } = DACS_SELLER_HTTP_PATHS;
const PAYMENT_ANSWER_WAIT_MS = 10_000, CLOCK_BACK_MS = 600_000;
/** Nothing but the buyer's transfer. */
const ONLY_PAID = Object.freeze({ transfers: 1, evidenceSigned: 0, evidenceSent: 0, evidence: 0, deliverable: 0, deliveryEvidence: 0 });

for (const restarted of [false, true]) {
  test(`a payment reported while the seller's clock was ten minutes behind is delivered once when the clock is right again${restarted ? ', also after a seller restart in between' : ''}`, async (t) => {
    const b = await delegatedBuyerWorld(t, { paid: true, ownClocks: true }), p = await approvedPaidPurchase(b);
    const txHash = b.buyerPays(p);
    b.setSellerBehind(CLOCK_BACK_MS);
    await p.call('reportWalletResult', { txHash });
    const refused = b.relayed(PAYMENTS).map(({ answer }) => [answer.status, JSON.parse(answer.body).error]);
    t.diagnostic(`answers while the clock was behind: ${JSON.stringify(refused)}`);
    assert.ok(refused.length > 0 && refused.every(([status]) => status !== 200), 'no payment command was accepted');
    assert.deepEqual(effectsOf(b, p), ONLY_PAID, 'nothing was signed or sent');
    assert.notEqual(protocolOf(b, p).stage, 'delivered');
    if (restarted) await b.host.restart();
    b.setSellerBehind(0);
    b.advanceBoth(PAYMENT_ANSWER_WAIT_MS);
    await p.call('protocolRecheck');
    assertReceiptHeld(b, p);
    assert.ok(entriesOn(b, p).length >= 1);
    assert.equal(b.approvalSignatures(), 1, 'the buyer approved one payment');
  });
}

test('a short check after the buyer clock moves back keeps one pause across calls', async () => {
  const { pollPayment } = await import('../src/dacs/payment-progress.mjs');
  const progress = { status: 'held', reason: 'payment_in_progress' }, payload = { txHash: 'ab'.repeat(32) };
  const scope = { jobId: 'job', buyer: 'buyer', seller: 'seller' }, requestId = 'report';
  const bodyB64 = Buffer.from(JSON.stringify({ body: { payload } })).toString('base64url');
  const entry = { ...scope, route: PAYMENTS, bodyB64, stage: 'answered', answer: { result: { answer: progress } } };
  const saved = { sessionBegin: { scope }, delegatedCommandHandoffs: { [requestId]: entry } };
  let time = 10_000, asks = 0, paymentProgress = { requestId, received: time + CLOCK_BACK_MS, pause: 5_000, lookup: true };
  const check = () => pollPayment({ protocol: () => ({ ...saved, paymentProgress }), route: PAYMENTS, payload, now: () => time,
    budget: 1_000, minimum: 1_000, remember: (mark) => { paymentProgress = mark; }, ask: () => { asks++; return { status: 'done' }; } });
  assert.deepEqual(await check(), progress);
  time += 4_999;
  assert.deepEqual(await check(), progress);
  assert.equal(asks, 0);
  time++;
  assert.equal((await check()).status, 'done');
  assert.equal(asks, 1);
});

test('a late payment wait whose clock moved back restarts from now for its full length', async () => {
  const { assertLatePaymentDue, rebaseLatePayment } = await import('../src/dacs/late-payment.mjs');
  const { sessionRequestKey } = await import('../src/dacs/seller-session-records.mjs');
  const payload = { txHash: 'cd'.repeat(32) }, scope = { jobId: 'job', buyer: 'buyer', seller: 'seller' };
  const bodyB64 = Buffer.from(JSON.stringify({ body: { payload } })).toString('base64url');
  const key = sessionRequestKey('report');
  const base = {
    sessionBegin: { scope },
    delegatedCommandHandoffs: { report: { ...scope, route: PAYMENTS, bodyB64, stage: 'pending', revision: 1 } },
  };
  const time = 10_000;
  for (const state of [
    { ...base, paymentProgress: { requestId: 'report', received: time + CLOCK_BACK_MS, pause: 5_000, lookup: true } },
    { ...base, sellerRequests: { [key]: { sentAt: time + CLOCK_BACK_MS, undecided: true } } },
  ]) {
    const patch = rebaseLatePayment(state, payload, time);
    assert.ok(patch);
    const next = { ...state, ...patch };
    assert.equal(rebaseLatePayment(next, payload, time), null);
    assert.throws(() => assertLatePaymentDue(next, payload, time), { code: 'seller_command_answer_invalid' });
    assert.throws(() => assertLatePaymentDue(next, payload, time + 4_999), { code: 'seller_command_answer_invalid' });
    assert.doesNotThrow(() => assertLatePaymentDue(next, payload, time + 5_000));
  }
});

test('an unsigned 429 on a lookup saves a full re-ask pause', async () => {
  const { pollPayment } = await import('../src/dacs/payment-progress.mjs');
  const progress = { status: 'held', reason: 'payment_in_progress' }, payload = { txHash: 'ef'.repeat(32) };
  const scope = { jobId: 'job', buyer: 'buyer', seller: 'seller' }, requestId = 'report';
  const bodyB64 = Buffer.from(JSON.stringify({ body: { payload } })).toString('base64url');
  const entry = { ...scope, route: PAYMENTS, bodyB64, stage: 'answered', answer: { result: { answer: progress } } };
  const saved = { sessionBegin: { scope }, delegatedCommandHandoffs: { [requestId]: entry } };
  let remembered = null;
  await assert.rejects(pollPayment({
    protocol: () => saved, route: PAYMENTS, payload, now: () => 20_000, budget: 10_000, minimum: 1_000,
    remember: (mark) => { remembered = mark; },
    ask: async () => {
      throw Object.assign(new Error('rate limited'), { code: 'seller_command_answer_invalid', details: { unsignedStatus: 429 } });
    },
  }), { code: 'seller_command_answer_invalid' });
  assert.deepEqual(remembered, { requestId, received: 20_000, pause: 5_000, lookup: true });
});

test('a signed 429 replay refusal on a late lookup pauses and stops before asking an earlier request', async () => {
  const { reportLate } = await import('../src/dacs/late-payment.mjs');
  const { canonicalize } = await import('@kynesyslabs/dacs');
  const payload = { jobId: 'job', txHash: 'ab'.repeat(32) };
  const scope = { jobId: 'job', buyer: 'buyer', seller: 'seller', expiresAt: 999_999 };
  const mk = (requestId) => Buffer.from(canonicalize({ requestId, scope, delegation: { payload: {}, signature: 's' }, body: { route: PAYMENTS, jobId: 'job', payload } })).toString('base64url');
  const p = {
    sessionBegin: { scope },
    sessionCommandCapability: { generation: 1 },
    sessionDelegation: { payload: {}, signature: 's' },
    delegatedCommandHandoffs: {
      r1: { ...scope, route: PAYMENTS, bodyB64: mk('r1'), stage: 'pending', revision: 1 },
      r2: { ...scope, route: PAYMENTS, bodyB64: mk('r2'), stage: 'pending', revision: 2 },
    },
    sellerRequests: {},
  };
  let asks = 0, remembered = null;
  const pipe = {
    holder: { get: () => ({ state: { protocol: p } }) },
    failures: { send: (fn) => fn() },
    client: {
      command: async () => {
        asks++;
        const resp = { request: { listingPin: {} }, result: { answer: { error: 'peer_request_replayed', message: 'replayed' } } };
        return { request: { listingPin: {}, wireBodyHash: '0'.repeat(64) }, bodyBytes: Buffer.from(canonicalize(resp)), status: 429 };
      },
    },
  };
  await assert.rejects(reportLate(pipe, payload, 10_000, 'r2', {
    now: () => 20_000, minimum: 1_000, admit: () => 'r2', remember: (mark) => { remembered = mark; },
    rebase: () => {}, paymentOpen: () => true,
  }), { code: 'peer_request_replayed', details: { status: 429 } });
  assert.equal(asks, 1);
  assert.deepEqual(remembered, { requestId: 'r2', received: 20_000, pause: 5_000, lookup: true, lateAfterLookup: true });
});
