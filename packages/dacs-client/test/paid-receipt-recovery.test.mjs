// A paid purchase ends with the buyer holding its receipt, whatever became of the short requests that reported the payment: the buyer
// against the real delegated seller host, over native payments on the scripted node. Each effect is counted where it happens.
import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalize, fixedPriceAgreementLogicalAddress } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';

await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { delegatedBuyerWorld, SESSION_LIFETIME_MS } = await import('./helpers/delegated-buyer-world.mjs');
const { resignedAnswer } = await import('./helpers/resigned-answer.mjs');
const { approvedPaidPurchase, assertReceiptHeld, effectsOf, entriesOn, observationHold, paymentHeaders, protocolOf } = await import('./helpers/paid-receipt-steps.mjs');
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
/** The buyer's process stops at its next write of a new command, once `gone` holds; `b.restart()` after `b.failWrites(null)` starts it again. */
const stopAtNextCommand = (b) => b.failWrites(({ event }) => event === 'protocol_seller_command_saved');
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
  assert.ok(entries.length >= 2);
  for (const [, entry] of entries.slice(0, -1)) assert.deepEqual(entry.answer.result.answer, IN_PROGRESS);
  assert.equal(entries.at(-1)[1].answer.result.answer.delivery.status, 'delivered');
  assertReasks(entries);
  assert.deepEqual(idsOf(b.commandSends(PAYMENTS)), entries.map(([requestId]) => requestId), 'each request was sent once');
  const [first, second] = b.deadlines(PAYMENTS);
  assert.ok(first === PAYMENT_BUDGET_MS && second < PAYMENT_BUDGET_MS, 'both asks share one route budget');
});

test('a buyer restarted while its payment is still running gets the receipt', async (t) => {
  const { b, p, held, outlast } = await heldPayment(t);
  b.changeNext(PAYMENTS, (answer) => { stopAtNextCommand(b); return answer; });
  await Promise.all([outlast(), report(b, p).catch(() => {})]);
  assert.deepEqual(entriesOn(b, p).map(([, entry]) => entry.answer?.result.answer), [IN_PROGRESS], 'the buyer stopped while it waited');
  b.failWrites(null);
  b.restart();
  const recheck = p.call('protocolRecheck');
  await until(() => b.relayed(PAYMENTS).length === 2, 'the restarted buyer\'s first answer');
  assert.deepEqual(effectsOf(b, p), ONLY_PAID, 'the seller is still working');
  held.release();
  await recheck;
  assertReceiptHeld(b, p);
  assertReasks(entriesOn(b, p));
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
  b.changeNext(PAYMENTS, (answer) => { stopAtNextCommand(b); return answer; });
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
  b.changeNext(PAYMENTS, (answer) => { stopAtNextCommand(b); return answer; });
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
test('a full payment budget asks a second after each answer with one transfer and only fresh session requests', async (t) => {
  const { b, p, held, outlast } = await heldPayment(t);
  // Every ask after the first waits at the seller for the running payment, and the buyer pauses a second before it.
  const LATER_ASK_MS = PAYMENT_ANSWER_WAIT_MS + 1_000, ASKS = 2 + Math.floor((PAYMENT_BUDGET_MS - 2_000) / LATER_ASK_MS);
  const txHash = b.buyerPays(p), before = b.host.counts.delegatedSignatures, wallet = b.signatures();
  const records = b.records(p.id).length, events = b.events(p.id).length;
  const timer = globalThis.setTimeout, pauses = [];
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
    // Advance only the promise resolution in paymentCommand. The connector also uses a 1 s timer at the end.
    if (ms === 1_000 && new Error().stack.includes('at paymentCommand (')) {
      pauses.push(ms);
      elapsed += ms;
      b.advanceBoth(ms);
      return setImmediate(callback);
    }
    if (new Error().stack.includes('at runningPayment (')) {
      elapsed += PAYMENT_ANSWER_WAIT_MS;
      b.advanceBoth(PAYMENT_ANSWER_WAIT_MS);
      return setImmediate(callback);
    }
    return timer(callback, ms, ...args);
  });
  const call = p.call('reportWalletResult', { txHash });
  await outlast();
  await call;
  const entries = entriesOn(b, p), asks = b.commandSends(PAYMENTS);
  assert.equal(asks.length, ASKS);
  assert.deepEqual(pauses, Array(ASKS - 1).fill(1_000));
  assert.deepEqual(b.deadlines(PAYMENTS), Array.from({ length: ASKS }, (_, i) => (i === 0 ? PAYMENT_BUDGET_MS : PAYMENT_BUDGET_MS - 1_000 - LATER_ASK_MS * (i - 1))));
  assert.deepEqual(idsOf(asks), entries.map(([id]) => id));
  assertReasks(entries);
  for (const [, entry] of entries) assert.deepEqual(entry.answer.result.answer, IN_PROGRESS);
  assert.equal(b.host.counts.delegatedSignatures - before, ASKS);
  assert.equal(b.signatures(), wallet, 'no wallet challenge or Agreement signed again');
  assert.equal(b.approvalSignatures(), 1);
  assert.equal(b.host.createsAt(fixedPriceAgreementLogicalAddress(p.jobId)), 1);
  assert.deepEqual(effectsOf(b, p), ONLY_PAID);
  assert.equal(b.records(p.id).length - records, ASKS);
  assert.equal(b.host.counts.baseCalls.submitDelegatedPayment, 1);
  const state = b.stored(p.id).state;
  assert.ok(b.events(p.id).length - events <= 6 * asks.length);
  assert.equal(state.protocol.sellerDispatchHistory?.[PAYMENTS], undefined);
  const saved = b.records(p.id).reduce((sum, [, row]) => sum + row.bodyB64.length + row.answer.bodyB64.length
    + Object.values(row.answer.headers).reduce((length, value) => length + value.length, 0), 0);
  const handoffs = Object.values(state.protocol.delegatedCommandHandoffs).reduce((sum, row) => sum + row.bodyB64.length + canonicalize(row.answer).length, 0);
  // A seller that has no place left for a waiting command answers at once: the limits hold for one ask a second, too.
  const busiest = PAYMENT_BUDGET_MS / 1_000 / ASKS;
  assert.ok(saved * busiest < 16 * 1024 * 1024 && handoffs * busiest < 64 * 1024 * 1024 && Buffer.byteLength(JSON.stringify(state)) * busiest < 128 * 1024 * 1024);
  t.diagnostic(JSON.stringify({ records: records + asks.length, saved, handoffs, stateBytes: Buffer.byteLength(JSON.stringify(state)),
    history: b.events(p.id).length, addedEvents: b.events(p.id).length - events, journal: b.host.counts.journalRows,
    commands: b.commandSends().length, maxRequest: Math.max(...entries.map(([, entry]) => Buffer.from(entry.bodyB64, 'base64url').length)),
    maxAnswer: Math.max(...entries.map(([, entry]) => Buffer.byteLength(canonicalize(entry.answer)))) }));
  held.release();
});
