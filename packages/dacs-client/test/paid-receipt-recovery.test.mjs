// A paid purchase ends with the buyer holding its receipt, whatever became of the short requests that reported the payment: the buyer
// against the real delegated seller host, over native payments on the scripted node. Each effect is counted where it happens.
import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalize, fixedPriceAgreementLogicalAddress } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';

await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { delegatedBuyerWorld, SESSION_LIFETIME_MS } = await import('./helpers/delegated-buyer-world.mjs');
const { resignedAnswer } = await import('./helpers/resigned-answer.mjs');
const { approvedPaidPurchase, assertReceiptHeld, effectsOf, entriesOn, observationHold, paymentHeaders, protocolOf, sentOn } = await import('./helpers/paid-receipt-steps.mjs');
const { savedCommandBody } = await import('../src/dacs/delegated-commands.mjs');
const { payments: PAYMENTS } = DACS_SELLER_HTTP_PATHS;
// Just past the life of a signed request.
const PAST_REQUEST_MS = 30_001;
// How long the seller keeps a payment command waiting before it answers that the payment is in progress.
const PAYMENT_ANSWER_WAIT_MS = 10_000;
// How long before the session's end the last payment is reported.
const LAST_MOMENT_MS = 25_000;
// The buyer's command access ends ten minutes after the purchase begins. This session ends with it, and this Listing's Agreement deadline is
// one second later, within the lease of a payment reported in the last moment.
const SHORT_SESSION_MS = 600_000, SHORT_DEADLINE_SEC = 601;
const IN_PROGRESS = Object.freeze({ status: 'held', reason: 'payment_in_progress' });
/** The buyer's budget for one call on the payments route. */
const PAYMENT_BUDGET_MS = 240_000;

const report = (b, p) => p.call('reportWalletResult', { txHash: b.buyerPays(p) });
const refusedWith = (b, status, error) => resignedAnswer(b, () => ({ error, message: `TEST ${error}` }), status);
const idsOf = (sends) => sends.map(({ requestId }) => requestId);
const textOf = (entry) => canonicalize(savedCommandBody(entry).body.payload);
// The buyer stops after saving the answer, before saving the next pause.
const stopAfterAnswer = (b) => b.failWrites(({ event }) => event === 'protocol_payment_progress');
const progressTimer = () => new Error().stack.includes('at pollPayment (');
/** Before any effect of the seller's payment work. */
const ONLY_PAID = Object.freeze({ transfers: 1, evidenceSigned: 0, evidenceSent: 0, evidence: 0, deliverable: 0, deliveryEvidence: 0 });
/** An approved purchase whose seller holds the payment from its observation on; `held.release()` lets it finish. */
async function heldPayment(t, { paidHost = {}, ...options } = {}) {
  const observation = observationHold();
  let held = null;
  // Registered before the world, so a failed test lets the seller finish before the world closes it.
  t.after(() => held?.release());
  const b = await delegatedBuyerWorld(t, { ...options, paid: true, paidHost: { ...paidHost, capabilities: observation.capabilities } }), p = await approvedPaidPurchase(b);
  held = observation.hold();
  // The seller answers a payment that runs longer than its wait, on the clock both sides share here.
  const outlast = () => held.reached.then(() => b.advanceBoth(PAYMENT_ANSWER_WAIT_MS));
  return { b, p, held, outlast };
}
/** Runs `act()` once, at the first transaction read any reader of the node makes while `when()` holds. */
function atRead(b, when, act) {
  const { script } = b.native.node, prior = script.onRead;
  script.onRead = (read) => { prior?.(read); if (when()) { script.onRead = prior; act(); } };
}
/** Waits until `done()` holds. */
async function until(done, what, timeoutMs = 30_000) {
  for (const end = Date.now() + timeoutMs; !done();) {
    if (Date.now() > end) throw new Error(`TEST ${what} did not happen`);
    await new Promise((resolve) => { setTimeout(resolve, 25); });
  }
}
/** Asserts that every later payment command carries the first one's payload under its own ID and names the first. */
function assertReasks(entries, label = '') {
  const [[firstId, first], ...later] = entries;
  assert.equal(new Set(entries.map(([requestId]) => requestId)).size, entries.length);
  for (const [, entry] of later) assert.deepEqual([entry.reaskOf, textOf(entry)], [firstId, textOf(first)], `${label} a later request asks for the same payment and names the first`);
}

function assertLookups(b, entries) {
  assert.equal(entries.length, 1);
  const [[requestId, entry]] = entries, bodies = sentOn(b, PAYMENTS);
  assert.ok(bodies.length >= 2);
  assert.deepEqual(idsOf(b.commandSends(PAYMENTS)), Array(bodies.length).fill(requestId));
  assert.deepEqual(bodies, Array(bodies.length).fill(Buffer.from(entry.bodyB64, 'base64url').toString('utf8')));
  assert.deepEqual(paymentHeaders(b).map((headers) => headers['x-dacs-replay-only']), [undefined, ...Array(bodies.length - 1).fill('1')]);
}

test('a payment whose request expires while the seller works ends with the receipt at the next recheck', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true }), p = await approvedPaidPurchase(b);
  // The evidence is in a block, the Deliverable is not yet, and the request that reported the payment runs out.
  let expired = 0;
  atRead(b, () => effectsOf(b, p).evidence === 1 && effectsOf(b, p).deliverable === 0, () => { expired++; b.advanceBoth(PAST_REQUEST_MS); });
  await report(b, p);
  assert.equal(expired, 1, 'the first request expired in the middle of the work');
  await p.call('protocolRecheck');
  assertReceiptHeld(b, p);
  assertReasks(entriesOn(b, p));
});

test('a payment that is still running is asked again in the same call until the receipt is there', async (t) => {
  const { b, p, held, outlast } = await heldPayment(t), call = report(b, p);
  await outlast();
  await until(() => b.relayed(PAYMENTS).length === 1, 'the first answer');
  assert.deepEqual(effectsOf(b, p), ONLY_PAID, 'the seller is still working');
  held.release();
  await call;
  assertReceiptHeld(b, p);
  const entries = entriesOn(b, p);
  assertLookups(b, entries);
  for (const { host } of b.relayed(PAYMENTS).slice(0, -1)) assert.deepEqual(JSON.parse(host.body.toString('utf8')).result.answer, IN_PROGRESS);
  assert.equal(entries.at(-1)[1].answer.result.answer.delivery.status, 'delivered');
  const [first, second] = b.deadlines(PAYMENTS);
  assert.ok(first === PAYMENT_BUDGET_MS && second < PAYMENT_BUDGET_MS, 'both asks share one route budget');
});

test('a payment lookup after the seller restarts and its lease ends leads to one linked report', async (t) => {
  const started = Promise.withResolvers(), stopped = Promise.withResolvers();
  t.after(() => stopped.resolve());
  const b = await delegatedBuyerWorld(t, { paid: true }), p = await approvedPaidPurchase(b);
  b.host.interceptNextBaseCall('submitDelegatedPayment', async () => {
    started.resolve();
    await stopped.promise;
    return { status: 'indeterminate', reason: 'demos-observation-invalid-result' };
  });
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
    if (!progressTimer()) return timer(callback, ms, ...args);
    if (ms === 2_000) throw new Error('TEST disconnect after the first lookup');
    b.advanceBoth(ms);
    return setImmediate(callback);
  });
  const call = report(b, p).catch(() => {});
  await started.promise;
  b.advanceBoth(PAYMENT_ANSWER_WAIT_MS);
  await call;
  assertLookups(b, entriesOn(b, p));
  assert.equal(protocolOf(b, p).paymentProgress.lookup, true);
  const signatures = b.signatures();
  stopped.resolve();
  await b.host.restart();
  b.restart();
  b.advanceBoth(301_000);
  assert.equal(b.host.agent().retainsPaymentWork(p.jobId), false);
  await p.call('protocolRecheck');
  const { host } = b.relayed(PAYMENTS).at(-1);
  assert.deepEqual([host.status, JSON.parse(host.body).error, host.headers['x-dacs-seller-peer']], [503, 'operation_uncertain', undefined]);
  assertLookups(b, entriesOn(b, p));
  assert.deepEqual(effectsOf(b, p), ONLY_PAID);
  assert.equal(protocolOf(b, p).stage, 'payment-observed');
  const { received, pause } = protocolOf(b, p).paymentProgress;
  assert.equal(received, b.now());
  assert.ok(pause >= 5_000 && pause <= 8_000);
  b.restart();
  b.advanceBoth(pause);
  await p.call('protocolRecheck');
  assertReceiptHeld(b, p);
  assert.equal(entriesOn(b, p).length, 2);
  assertReasks(entriesOn(b, p));
  assert.deepEqual(paymentHeaders(b).map((headers) => headers['x-dacs-replay-only']), [undefined, '1', '1', undefined]);
  assert.equal(b.signatures(), signatures);
});

for (const [name, second, headers] of [
  ['unsigned 503', () => ({ status: 503, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ error: 'operation_uncertain', message: 'TEST' })) }), [undefined, '1', '1']],
  ['signed 429', (b) => refusedWith(b, 429, 'peer_buyer_nonce_limit'), [undefined, '1', undefined]],
]) {
  test(`after a payment lookup answered ${name} the next ask waits five seconds, also across a restart`, async (t) => {
    const b = await delegatedBuyerWorld(t, { paid: true }), p = await approvedPaidPurchase(b), pauses = [], timer = globalThis.setTimeout;
    t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
      if (!progressTimer()) return timer(callback, ms, ...args);
      pauses.push(ms);
      b.advanceBoth(ms);
      return setImmediate(callback);
    });
    const running = resignedAnswer(b, () => IN_PROGRESS), answer = name === 'signed 429' ? second(b) : second;
    b.changeNext(PAYMENTS, (first) => { b.changeNext(PAYMENTS, answer); return running(first); });
    await report(b, p);
    assert.deepEqual([pauses, b.commandSends(PAYMENTS).length], [[1_000], 2]);
    const { received, pause } = protocolOf(b, p).paymentProgress, signatures = b.signatures();
    assert.deepEqual([received, pause], [b.now(), 5_000]);
    assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage], ['settled_verified', 'payment-observed']);
    b.restart();
    b.advanceBoth(1_000);
    await p.call('protocolRecheck');
    assert.deepEqual(pauses, [1_000, 4_000], 'the restarted buyer waits for what is left of the pause');
    assertReceiptHeld(b, p);
    assert.deepEqual(paymentHeaders(b).map((sent) => sent['x-dacs-replay-only']), headers);
    assert.equal(b.signatures(), signatures);
  });
}

test('a delivery lookup overtaken by a saved payment pause returns a stale check and a later lookup verifies delivery', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true }), p = await approvedPaidPurchase(b);
  b.changeNext(PAYMENTS, resignedAnswer(b, () => IN_PROGRESS));
  stopAfterAnswer(b);
  await report(b, p).catch(() => {});
  b.failWrites(null);
  const [[requestId, initial]] = entriesOn(b, p), signatures = b.signatures();
  assert.deepEqual(initial.answer.result.answer, IN_PROGRESS);
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
    if (!progressTimer()) return timer(callback, ms, ...args);
    if (ms === 2_000) throw new Error('TEST stop after saving the lookup pause');
    b.advanceBoth(ms);
    return setImmediate(callback);
  });
  const held = b.holdNext(PAYMENTS), delivery = p.call('protocolRecheck');
  await held.reached;
  try {
    b.changeNext(PAYMENTS, resignedAnswer(b, () => IN_PROGRESS));
    await b.secondService().service.protocolRecheck({ operationId: p.id, token: p.token });
  } finally { held.release(); }
  const { operation } = await delivery;
  const { paymentProgress, revision, stage } = protocolOf(b, p);
  assert.deepEqual([paymentProgress.requestId, paymentProgress.lookup, paymentProgress.pause], [requestId, true, 2_000]);
  assert.deepEqual(operation.state.protocol.notSaved, { savedRevision: revision, savedStage: stage });
  const missed = b.events(p.id).filter(({ type }) => type === 'protocol_check_not_saved');
  assert.equal(missed.at(-1).data.code, 'protocol_check_stale');
  assert.deepEqual(entriesOn(b, p), [[requestId, initial]]);
  b.advanceBoth(paymentProgress.pause);
  await p.call('protocolRecheck');
  assertReceiptHeld(b, p);
  assertLookups(b, entriesOn(b, p));
  assert.equal(b.signatures(), signatures);
});

test('a buyer restarted while its payment is still running gets the receipt', async (t) => {
  const { b, p, held, outlast } = await heldPayment(t);
  const pauses = [], timer = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
    if (!progressTimer()) return timer(callback, ms, ...args);
    pauses.push(ms);
    if (pauses.length === 3) {
      b.advanceBoth(1_500);
      throw new Error('TEST restart during the pause');
    }
    if (pauses.length > 3) return timer(callback, ms, ...args);
    b.advanceBoth(ms);
    return setImmediate(callback);
  });
  await Promise.all([outlast(), report(b, p).catch(() => {})]);
  assert.deepEqual(pauses, [1_000, 2_000, 4_000]);
  assert.deepEqual(entriesOn(b, p).map(([, entry]) => entry.answer?.result.answer), [IN_PROGRESS], 'the buyer stopped while it waited');
  b.restart();
  const recheck = p.call('protocolRecheck');
  await until(() => b.relayed(PAYMENTS).length === 4, 'the restarted buyer\'s first answer');
  assert.equal(pauses[3], 2_500);
  assert.deepEqual(effectsOf(b, p), ONLY_PAID, 'the seller is still working');
  held.release();
  await recheck;
  assertReceiptHeld(b, p);
  assert.equal(pauses[4], 8_000);
  assertLookups(b, entriesOn(b, p));
});

test('a buyer restarted after its payment request or the answer was lost gets the receipt', async (t) => {
  for (const gate of ['lose-answer', 'lose-request']) {
      await t.test(gate, async (t) => {
        const b = await delegatedBuyerWorld(t, { paid: true }), p = await approvedPaidPurchase(b);
        b.gate(PAYMENTS, gate);
        await report(b, p);
        const [[lostId, lost], ...later] = entriesOn(b, p);
        assert.deepEqual([lost.stage, later], ['pending', []], 'the first request has no known outcome');
        // The lost request has run out before the buyer is back.
        b.advanceBoth(PAST_REQUEST_MS);
        b.restart();
        await p.call('protocolRecheck');
        assertReceiptHeld(b, p);
        assertReasks(entriesOn(b, p));
        assert.equal(entriesOn(b, p)[0][0], lostId);
      });
  }
});

test('after its session ended a restarted buyer reads its receipt back from a restarted seller', async (t) => {
  for (const [what, prepare] of [['the answer was lost', (b) => b.gate(PAYMENTS, 'lose-answer')],
    ['the seller had refused the request as out of time', (b) => b.changeNext(PAYMENTS, refusedWith(b, 408, 'peer_expired'))]]) {
    await t.test(what, async (t) => {
      const b = await delegatedBuyerWorld(t, { paid: true }), p = await approvedPaidPurchase(b);
      prepare(b);
      await report(b, p);
      const saved = canonicalize(entriesOn(b, p)), sent = b.commandSends(PAYMENTS).length, runs = b.host.counts.baseCalls.submitDelegatedPayment;
      assert.deepEqual([sent, protocolOf(b, p).stage === 'delivered'], [1, false]);
      b.advanceBoth(SESSION_LIFETIME_MS + 1);
      assert.ok(protocolOf(b, p).sessionCommandCapability.expiresAt < b.now(), 'the session has ended');
      await b.host.restart();
      b.restart();
      await p.call('protocolRecheck');
      assertReceiptHeld(b, p);
      const later = paymentHeaders(b).slice(sent);
      assert.ok(later.length > 0 && later.every((headers) => headers['x-dacs-replay-only'] === '1'), 'after the session the buyer only looks up');
      assert.deepEqual([canonicalize(entriesOn(b, p)), b.host.counts.baseCalls.submitDelegatedPayment], [saved, runs], 'no request was added or changed, and no payment ran');
      // The finished purchase asks nothing more.
      const all = b.commandSends().length;
      await p.call('protocolRecheck');
      assert.equal(b.commandSends().length, all);
    });
  }
});

test('after its session ended a buyer whose latest request was lost looks the one before it up, and no command for another transaction', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true }), p = await approvedPaidPurchase(b);
  b.gate(PAYMENTS, 'lose-answer');
  await report(b, p);
  b.gate(PAYMENTS, 'lose-request');
  await p.call('protocolRecheck');
  const [[firstId, first], [secondId, second], ...none] = entriesOn(b, p);
  assert.deepEqual([first.stage, second.stage, second.reaskOf, none], ['pending', 'pending', firstId, []]);
  const { delegatedCommandHandoffs } = protocolOf(b, p), body = savedCommandBody(first);
  const other = { ...body, requestId: 'TEST-other', body: { ...body.body, payload: { ...body.body.payload, txHash: '1'.repeat(64) } } };
  b.seedProtocol(p.id, { delegatedCommandHandoffs: { ...delegatedCommandHandoffs, 'TEST-other': { ...first, revision: second.revision + 1, bodyB64: Buffer.from(canonicalize(other)).toString('base64url') } } });
  b.advanceBoth(SESSION_LIFETIME_MS + 1);
  b.restart();
  const sent = b.commandSends(PAYMENTS).length;
  await p.call('protocolRecheck');
  assertReceiptHeld(b, p);
  assert.deepEqual(idsOf(b.commandSends(PAYMENTS).slice(sent)), [secondId, firstId]);
});

test('a session that ends while the payment runs does not keep the buyer from its receipt', async (t) => {
  const { b, p, held, outlast } = await heldPayment(t), txHash = b.buyerPays(p);
  b.advanceBoth(protocolOf(b, p).sessionCommandCapability.expiresAt - b.now() - LAST_MOMENT_MS);
  b.changeNext(PAYMENTS, (answer) => { stopAfterAnswer(b); return answer; });
  await Promise.all([outlast(), p.call('reportWalletResult', { txHash }).catch(() => {})]);
  b.failWrites(null);
  assert.deepEqual(entriesOn(b, p).map(([, entry]) => entry.answer?.result.answer), [IN_PROGRESS], 'the payment was accepted in the session\'s last moment');
  b.advanceBoth(LAST_MOMENT_MS + 1);
  b.restart();
  const signatures = b.host.counts.delegatedSignatures;
  const recheck = p.call('protocolRecheck');
  await until(() => b.relayed(PAYMENTS).length === 2, 'the first lookup');
  assert.deepEqual(effectsOf(b, p), ONLY_PAID, 'the seller is still working');
  held.release();
  await recheck;
  assertReceiptHeld(b, p);
  assert.equal(entriesOn(b, p).length, 1, 'no new request was made after the session');
  assert.equal(b.host.counts.delegatedSignatures, signatures, 'only replay lookups after the session');
});

test('a payment made before the Agreement deadline is delivered once after it, and the receipt carries the later delivery time', async (t) => {
  const { b, p, held, outlast } = await heldPayment(t, { sessionLifetimeMs: SHORT_SESSION_MS, paidHost: { nativeOptions: { deadlineSecAfterCommit: SHORT_DEADLINE_SEC } } }), { deadline } = b.native.agreementOf(p.jobId).terms;
  b.advanceBoth(protocolOf(b, p).sessionCommandCapability.expiresAt - b.now() - LAST_MOMENT_MS);
  const txHash = b.buyerPays(p);
  b.changeNext(PAYMENTS, (answer) => { stopAfterAnswer(b); return answer; });
  await Promise.all([outlast(), p.call('reportWalletResult', { txHash }).catch(() => {})]);
  b.failWrites(null);
  assert.deepEqual(entriesOn(b, p).map(([, entry]) => entry.answer?.result.answer), [IN_PROGRESS], 'the seller accepted the payment');
  assert.ok(b.now() < deadline, 'the payment was made and accepted before the deadline');
  assert.ok(deadline - b.now() < 60_000, 'the deadline passes while the seller still works on this payment');
  b.advanceBoth(deadline - b.now() + 1);
  b.restart();
  const recheck = p.call('protocolRecheck');
  await until(() => b.relayed(PAYMENTS).length === 2, 'the first lookup');
  assert.deepEqual(effectsOf(b, p), ONLY_PAID, 'the seller is still working when the deadline passes');
  held.release();
  await recheck;
  assertReceiptHeld(b, p);
  assert.ok(protocolOf(b, p).delivery.deliveredAt > deadline, 'the receipt says that the delivery came after the deadline');
  assert.deepEqual([entriesOn(b, p).length, b.approvalSignatures()], [1, 1], 'no new request and no new approval');
});


// Let the caller's monotonic clock spend the budget only on the pauses and the seller's waits. Each command still goes through
// the delegated buyer, its store, the loopback connector, the seller and both signature checks.
test('a full payment budget spaces progress checks with one transfer', (t) => countedProgress(t, PAYMENT_BUDGET_MS, 33));
test('five minutes of immediate payment progress answers use one saved command', (t) => countedProgress(t, 300_000, 40));

async function countedProgress(t, budget, asksExpected) {
  const options = budget === PAYMENT_BUDGET_MS ? {} : { configure: (settings) => ({ ...settings, sellerRequestTimeoutMs: budget }) };
  const { b, p, held, outlast } = await heldPayment(t, options);
  const expected = [1_000, 2_000, 4_000, ...Array(asksExpected - 4).fill(8_000)];
  const txHash = b.buyerPays(p), before = b.host.counts.delegatedSignatures, wallet = b.signatures();
  const records = b.records(p.id).length, events = b.events(p.id).length;
  const timer = globalThis.setTimeout, pauses = [];
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
    // The connector has timers of its own. Advance only the progress pause.
    if (progressTimer()) {
      pauses.push(ms);
      elapsed += ms;
      // Count five minutes on the buyer's monotonic clock independently of the seller's lease.
      if (budget === PAYMENT_BUDGET_MS) b.advanceBoth(ms);
      return setImmediate(callback);
    }
    return timer(callback, ms, ...args);
  });
  const call = p.call('reportWalletResult', { txHash });
  await outlast();
  await call;
  const entries = entriesOn(b, p), asks = b.commandSends(PAYMENTS);
  assert.equal(asks.length, asksExpected);
  assert.deepEqual(pauses, expected);
  const deadlines = [budget];
  for (const ms of expected) deadlines.push(deadlines.at(-1) - ms);
  assert.deepEqual(b.deadlines(PAYMENTS), deadlines);
  assertLookups(b, entries);
  for (const { host } of b.relayed(PAYMENTS)) assert.deepEqual(JSON.parse(host.body.toString('utf8')).result.answer, IN_PROGRESS);
  for (const [, entry] of entries) assert.deepEqual(entry.answer.result.answer, IN_PROGRESS);
  assert.equal(b.host.counts.delegatedSignatures - before, 1);
  assert.equal(b.signatures(), wallet, 'no wallet challenge or Agreement signed again');
  assert.equal(b.approvalSignatures(), 1);
  assert.equal(b.host.createsAt(fixedPriceAgreementLogicalAddress(p.jobId)), 1);
  assert.deepEqual(effectsOf(b, p), ONLY_PAID);
  assert.equal(b.records(p.id).length - records, 1);
  assert.equal(b.host.counts.baseCalls.submitDelegatedPayment, 1);
  const state = b.stored(p.id).state;
  assert.ok(b.events(p.id).length - events <= 6 * asks.length);
  assert.equal(state.protocol.sellerDispatchHistory?.[PAYMENTS], undefined);
  const saved = b.records(p.id).reduce((sum, [, row]) => sum + row.bodyB64.length + row.answer.bodyB64.length
    + Object.values(row.answer.headers).reduce((length, value) => length + value.length, 0), 0);
  const handoffs = Object.values(state.protocol.delegatedCommandHandoffs).reduce((sum, row) => sum + row.bodyB64.length + canonicalize(row.answer).length, 0);
  // Project storage at the same stress factor of 240 one-second asks per 23 recorded commands.
  const busiest = PAYMENT_BUDGET_MS / 1_000 / 23;
  assert.ok(saved * busiest < 16 * 1024 * 1024 && handoffs * busiest < 64 * 1024 * 1024 && Buffer.byteLength(JSON.stringify(state)) * busiest < 128 * 1024 * 1024);
  t.diagnostic(JSON.stringify({ records: b.records(p.id).length, saved, handoffs, stateBytes: Buffer.byteLength(JSON.stringify(state)),
    history: b.events(p.id).length, addedEvents: b.events(p.id).length - events, journal: b.host.counts.journalRows,
    commands: b.commandSends().length, maxRequest: Math.max(...entries.map(([, entry]) => Buffer.from(entry.bodyB64, 'base64url').length)),
    maxAnswer: Math.max(...entries.map(([, entry]) => Buffer.byteLength(canonicalize(entry.answer)))) }));
  held.release();
}

for (const status of [500, 502, 504]) {
  test(`an unsigned ${status} lookup after the payment lease leads to one spaced report`, async (t) => {
    const b = await delegatedBuyerWorld(t, { paid: true }), p = await approvedPaidPurchase(b);
    b.changeNext(PAYMENTS, resignedAnswer(b, () => IN_PROGRESS));
    stopAfterAnswer(b);
    await report(b, p).catch(() => {});
    b.failWrites(null);
    const [[requestId, first]] = entriesOn(b, p);
    assert.deepEqual(first.answer.result.answer, IN_PROGRESS);
    b.advanceBoth(301_000);
    const signatures = b.signatures();
    b.changeNext(PAYMENTS, () => ({ status, headers: { 'content-type': 'application/json' }, body: Buffer.from('{}') }));
    await p.call('protocolRecheck');
    const { received, pause } = protocolOf(b, p).paymentProgress;
    assert.deepEqual(protocolOf(b, p).paymentProgress, { requestId, received: b.now(), pause: 5_000, lookup: true });
    assertLookups(b, entriesOn(b, p));
    b.restart();
    b.advanceBoth(received + pause - b.now());
    await p.call('protocolRecheck');
    assertReceiptHeld(b, p);
    assert.deepEqual(paymentHeaders(b).map((h) => h['x-dacs-replay-only']), [undefined, '1', undefined]);
    assertReasks(entriesOn(b, p));
    assert.equal(b.signatures(), signatures);
  });
}

test('a proxy 503 preserves the progress pause before lease expiry and spaces a linked report after expiry', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true }), p = await approvedPaidPurchase(b), pauses = [], timer = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
    if (!progressTimer()) return timer(callback, ms, ...args);
    pauses.push(ms);
    b.advanceBoth(ms);
    return setImmediate(callback);
  });
  const running = resignedAnswer(b, () => IN_PROGRESS);
  const proxy = () => ({ status: 503, headers: {}, body: Buffer.from('service unavailable') });
  b.changeNext(PAYMENTS, (first) => { b.changeNext(PAYMENTS, proxy); return running(first); });
  await report(b, p);
  const [[requestId]] = entriesOn(b, p), signatures = b.signatures();
  const progress = () => protocolOf(b, p).paymentProgress;
  assert.deepEqual(progress(), { requestId, received: b.now(), pause: 1_000, lookup: false });
  b.restart();
  b.advanceBoth(750);
  b.changeNext(PAYMENTS, () => ({ ...proxy(), body: Buffer.from('{"error":"operation_uncertain","extra":true}') }));
  await p.call('protocolRecheck');
  assert.deepEqual(pauses, [1_000, 250]);
  assert.deepEqual(progress(), { requestId, received: b.now(), pause: 1_000, lookup: false });
  b.advanceBoth(301_000);
  b.changeNext(PAYMENTS, proxy);
  await p.call('protocolRecheck');
  assert.deepEqual(progress(), { requestId, received: b.now(), pause: 5_000, lookup: true });
  assert.deepEqual(paymentHeaders(b).map(headers => headers['x-dacs-replay-only']), [undefined, '1', '1', '1']);
  assert.equal(b.signatures(), signatures);
  assert.equal(b.stored(p.id).status, 'settled_verified');
});
