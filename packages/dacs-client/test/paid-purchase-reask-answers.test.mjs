// Which signed answers to a payment command leave a paid order open, and how often its buyer asks again. The front replaces an answer of
// the real paid host and signs it with the seller's own key, so every changed answer authenticates.
import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalize } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_LIMITS, DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS } from '@kynesyslabs/dacs/wire';

await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { delegatedBuyerWorld, SESSION_LIFETIME_MS } = await import('./helpers/delegated-buyer-world.mjs');
const { approvedPaidPurchase, assertReceiptHeld, effectsOf, entriesOn, ONE_OF_EACH, paymentHeaders, plannedPaidPurchase, protocolOf, sentOn } = await import('./helpers/paid-receipt-steps.mjs');
const { resignedAnswer } = await import('./helpers/resigned-answer.mjs');
const { REASK_GAP_MS, reaskHeldBack, refusedWithoutResult, savedCommandBody } = await import('../src/dacs/delegated-commands.mjs');
const { sessionRequestKey } = await import('../src/dacs/seller-session-records.mjs');

const { bundleRequest: BUNDLE, commitments: COMMITMENTS, payments: PAYMENTS } = DACS_SELLER_HTTP_PATHS;
/** The most seller session requests one purchase keeps. */
const MOST_REQUESTS = 1024;
/** Every status and code the seller signs on the payment route that gives the request no result. */
const NO_RESULT = [[503, 'operation_uncertain'], [503, 'seller_source_unavailable'], [503, 'seller_effect_pending'], [503, 'seller_stopped'], [503, 'seller_not_ready'],
  [503, 'peer_reconciliation_conflict'], [503, 'peer_store_capacity'], [503, 'peer_job_capacity'], [503, 'peer_context_capacity'], [503, 'peer_clock_invalid'],
  [503, 'settlement_profile_unavailable'], [500, 'outgoing_body_rejected'], [500, 'tp1_purchase_profile_mismatch'], [500, 'tp1_authority_timeout'], [500, 'wire_input_invalid'],
  [500, 'eb_history_unavailable'], [408, 'peer_expired']];

const refusing = (b, status, error, more = {}) => resignedAnswer(b, () => ({ error, message: `TEST ${error}`, ...more }), status);
const sends = (b) => b.commandSends(PAYMENTS).length;
const lastReason = (b, p) => protocolOf(b, p).attempts.at(-1).reason;
/** Asserts that the row still says paid and open, in words that never call the payment failed. */
function assertPaidAndOpen(b, p, label) {
  assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage, protocolOf(b, p).delivery ?? null], ['settled_verified', 'payment-observed', null], label);
  assert.match(lastReason(b, p), /^paid, delivery not confirmed yet; do not pay again/, label);
}
/** An approved purchase whose payment is reported while the seller's answer to its first claim is changed by `change`. */
async function answeredFirstClaim(b, change) {
  const p = await approvedPaidPurchase(b);
  b.changeNext(PAYMENTS, change);
  await p.call('reportWalletResult', { txHash: b.buyerPays(p) });
  assert.equal(sends(b), 1, 'the first claim was sent');
  return p;
}

test('a signed 5xx or an expired request of a commitment or payment gives no result, and every other refusal is final', () => {
  const asked = (route, status, error, cause) => refusedWithoutResult(route, { status, error, message: 'TEST', ...(cause ? { cause } : {}) });
  for (const [status, error] of NO_RESULT) assert.deepEqual([asked(PAYMENTS, status, error), asked(COMMITMENTS, status, error), asked(BUNDLE, status, error)], [true, true, false], error);
  assert.equal(asked(PAYMENTS, 503, 'a code this client does not know'), true);
  for (const [status, error] of [[408, 'peer_delegation_expired'], [409, 'payment_already_recorded'], [403, 'buyer_access_closed'], [429, 'rate_limited'], [404, 'peer_unknown_job']]) {
    assert.equal(asked(PAYMENTS, status, error), status === 429, error);
  }
  assert.deepEqual([PAYMENTS, COMMITMENTS, BUNDLE].map((route) => asked(route, 429, 'peer_buyer_nonce_limit')), [true, false, false]);
  assert.deepEqual([PAYMENTS, COMMITMENTS].map((route) => asked(route, 422, 'agreement_not_anchored')), [false, true]);
  assert.equal(asked(PAYMENTS, 503, 'seller_stopped', 'explicit_resume_required'), false, 'a withheld payment waits for the buyer');
  assert.equal(refusedWithoutResult(PAYMENTS, undefined), false, 'an answer that refuses nothing');
});

test('the gap counts from the latest send of any ask while the latest answer gave no result; a missing time holds nothing back and a future time holds back', () => {
  const NOW = 1_000_000, refused = { route: PAYMENTS, stage: 'answered', refusal: { status: 503, error: 'operation_uncertain', message: 'TEST' } }, lost = { route: PAYMENTS, stage: 'pending', reaskOf: 'first' };
  const heldBack = (entries, sentAt) => reaskHeldBack({ delegatedCommandHandoffs: { ...entries, other: refused },
    sellerRequests: Object.fromEntries(Object.entries({ ...sentAt, other: NOW }).map(([requestId, at]) => [sessionRequestKey(requestId), { sentAt: at }])) }, 'first', NOW);
  assert.equal(heldBack({ first: refused }, { first: NOW - REASK_GAP_MS + 1 }), refused);
  assert.equal(heldBack({ first: refused }, { first: NOW - REASK_GAP_MS }), null, 'the gap has passed');
  assert.equal(heldBack({ first: refused, second: lost }, { first: 0, second: NOW - 1 }), refused, 'a lost ask counts as a send');
  assert.equal(heldBack({ first: { ...lost, reaskOf: undefined }, second: lost }, { first: 0, second: NOW - 1 }), null, 'no answer without a result');
  const [earlier, running, later] = [{ ...refused, revision: 1 }, { route: PAYMENTS, stage: 'answered', reaskOf: 'first', revision: 2 }, { ...refused, reaskOf: 'first', revision: 3 }];
  assert.equal(heldBack({ first: earlier, second: running }, { first: 0, second: NOW - 1 }), null, 'the latest answer is no refusal');
  assert.equal(heldBack({ first: earlier, second: running, third: later }, { first: 0, second: 0, third: NOW - 1 }), later, 'the latest answer gave no result again');
  assert.equal(heldBack({ first: refused }, { first: NOW + 1 }), refused, 'the clock was set back');
  assert.equal(heldBack({ first: refused }, { first: undefined }), null, 'no time was saved');
});

const recordsOn = (b, p, route) => b.records(p.id).filter(([, record]) => savedCommandBody(record).body?.route === route);

test('the commitment waits for the saved Agreement binding and runs once across restart', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true }), { p, signature } = await plannedPaidPurchase(b);
  b.failWrites(({ event }) => event === 'protocol_agreement_public_projection_retained');
  await p.call('agreementSubmit', signature);
  b.failWrites(null);
  b.restart();
  const binding = protocolOf(b, p).agreementBinding, signatures = b.signatures();
  b.editBindingAfterAnchor(p.id, { agreementBinding: { ...binding, agreementHash: 'a'.repeat(64) } });
  await p.call('protocolRecheck');
  assert.equal(b.bindingEditFired, 1);
  assert.deepEqual([recordsOn(b, p, COMMITMENTS), entriesOn(b, p, COMMITMENTS), b.commandSends(COMMITMENTS)], [[], [], []]);
  assert.equal(b.stored(p.id).status, 'agreement_pending');
  b.restart();
  b.seedProtocol(p.id, { agreementBinding: binding });
  await p.call('protocolRecheck');
  assert.equal(protocolOf(b, p).stage, 'seller-committed');
  assert.deepEqual([recordsOn(b, p, COMMITMENTS).length, b.commandSends(COMMITMENTS).length, b.host.counts.baseCalls.commit], [1, 1, 1]);
  assert.deepEqual([b.signatures(), b.host.counts.buyerTransfers, sends(b)], [signatures, 0, 0]);
});

test('the payment report waits for the saved Agreement binding and keeps one receipt across restart', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true }), p = await approvedPaidPurchase(b);
  const binding = protocolOf(b, p).agreementBinding, txHash = b.buyerPays(p), signatures = b.signatures();
  b.seedProtocol(p.id, { agreementBinding: { ...binding, agreementHash: 'a'.repeat(64) } });
  await p.call('reportWalletResult', { txHash });
  assertPaidAndOpen(b, p, 'waiting for the binding');
  assert.deepEqual([recordsOn(b, p, PAYMENTS), entriesOn(b, p), sends(b)], [[], [], 0]);
  b.restart();
  b.seedProtocol(p.id, { agreementBinding: binding });
  await p.call('protocolRecheck');
  await p.call('protocolRecheck');
  assertReceiptHeld(b, p);
  assert.deepEqual([recordsOn(b, p, PAYMENTS).length, sends(b), b.host.counts.baseCalls.submitDelegatedPayment, b.signatures()], [1, 1, 1, signatures]);
});

test('a paid order stays open through every signed answer without a result, is asked again once per gap, and is delivered once', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true }), p = await answeredFirstClaim(b, refusing(b, ...NO_RESULT[0])), signatures = b.signatures();
  const elsewhere = b.secondService().service, request = { operationId: p.id, token: p.token };
  for (const [index, [status, error]] of NO_RESULT.entries()) {
    const label = `${status} ${error}`, [requestId, { refusal }] = entriesOn(b, p).at(-1);
    assert.deepEqual([sends(b), refusal.status, refusal.error], [index + 1, status, error], label);
    assertPaidAndOpen(b, p, label);
    // The seller's writes during the first claim moved the clock past its gap; every later answer comes at the time of its send.
    const due = protocolOf(b, p).sellerRequests[sessionRequestKey(requestId)].sentAt + REASK_GAP_MS;
    if (index > 0) {
      await p.call('protocolRecheck');
      b.advanceBoth(due - 1 - b.now());
      if (index === 1) {
        b.restart();
        await elsewhere.protocolRecheck(request);
      }
      await p.call('protocolRecheck');
      assert.equal(sends(b), index + 1, `${label}: nothing is sent inside the gap`);
      assertPaidAndOpen(b, p, label);
    }
    const next = NO_RESULT[index + 1];
    if (next) b.changeNext(PAYMENTS, refusing(b, ...next));
    b.advanceBoth(Math.max(0, due - b.now()));
    await p.call('protocolRecheck');
  }
  assertReceiptHeld(b, p);
  const [[firstId, first], ...later] = entriesOn(b, p), payload = canonicalize(savedCommandBody(first).body.payload);
  assert.equal(later.length, NO_RESULT.length, 'one new command per answer without a result');
  for (const [, entry] of later) assert.deepEqual([entry.reaskOf, canonicalize(savedCommandBody(entry).body.payload)], [firstId, payload], 'it names the first command and carries its payload');
  assert.equal(new Set(b.commandSends(PAYMENTS).map(({ requestId }) => requestId)).size, NO_RESULT.length + 1, 'every ask had its own command ID');
  assert.equal(b.signatures(), signatures, 'no wallet signature was asked for');
});

test('a backward clock step starts one gap at the first check across a restart and all linked asks', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true }), p = await answeredFirstClaim(b, refusing(b, ...NO_RESULT[0]));
  b.advanceBoth(REASK_GAP_MS);
  b.changeNext(PAYMENTS, refusing(b, 429, 'peer_buyer_nonce_limit'));
  await p.call('protocolRecheck');
  const { sellerRequests } = protocolOf(b, p), signatures = b.signatures(), count = b.records(p.id).length;
  const keys = entriesOn(b, p).map(([id]) => sessionRequestKey(id));
  assert.equal(keys.length, 2);
  for (const [index, key] of keys.entries()) sellerRequests[key].sentAt = b.now() + SESSION_LIFETIME_MS + index;
  b.seedProtocol(p.id, { sellerRequests });
  const due = b.now() + REASK_GAP_MS;
  await p.call('protocolRecheck');
  assert.deepEqual([sends(b), b.records(p.id).length], [2, count]);
  b.restart();
  b.advanceBoth(due - 1 - b.now());
  await p.call('protocolRecheck');
  assert.deepEqual([sends(b), b.records(p.id).length], [2, count]);
  assertPaidAndOpen(b, p, 'inside the gap');
  b.advanceBoth(1);
  await p.call('protocolRecheck');
  assert.deepEqual([sends(b), b.signatures(), effectsOf(b, p)], [3, signatures, ONE_OF_EACH]);
  assertReceiptHeld(b, p);
});

test('a backward clock step does not overwrite request records saved at a newer revision with the same progress generation', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true }), p = await answeredFirstClaim(b, refusing(b, ...NO_RESULT[0]));
  const [[firstId]] = entriesOn(b, p), { sellerRequests, progressGeneration } = protocolOf(b, p);
  const key = sessionRequestKey(firstId), newerKey = sessionRequestKey('TEST-concurrent-request');
  sellerRequests[key].sentAt = b.now() + SESSION_LIFETIME_MS;
  b.seedProtocol(p.id, { sellerRequests, paymentProgress: { requestId: firstId, received: b.now() - 4_000, pause: REASK_GAP_MS, lookup: false } });
  const seeded = protocolOf(b, p).revision, timer = globalThis.setTimeout;
  const newer = { ...sellerRequests, [newerKey]: { sentAt: b.now(), attempts: 1, lastClass: 'unknown', clearAttempts: 0 } };
  let stepped = false;
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
    if (!new Error().stack.includes('at pollPayment (')) return timer(callback, ms, ...args);
    if (!stepped) {
      stepped = true;
      b.seedProtocol(p.id, { sellerRequests: newer, revision: seeded + 1, progressGeneration });
    }
    return setImmediate(callback);
  });
  const { operation } = await p.call('protocolRecheck');
  const saved = protocolOf(b, p), missed = b.events(p.id).filter(({ type }) => type === 'protocol_check_not_saved');
  assert.equal(stepped, true);
  assert.deepEqual(operation.state.protocol.notSaved, { savedRevision: seeded + 1, savedStage: saved.stage });
  assert.equal(missed.length, 1);
  assert.deepEqual([missed[0].data.event, missed[0].data.revision, missed[0].data.savedRevision, missed[0].data.savedStage], ['protocol_step', seeded, seeded + 1, saved.stage]);
  assert.deepEqual(saved.sellerRequests, newer);
  assert.equal(saved.sellerRequests[key].sentAt, sellerRequests[key].sentAt);
  assert.equal(sends(b), 1);
});

test('a signed payment 429 keeps the order paid and open until the next report after the gap', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true }), p = await answeredFirstClaim(b, refusing(b, ...NO_RESULT[0]));
  b.advanceBoth(REASK_GAP_MS);
  b.changeNext(PAYMENTS, refusing(b, 429, 'peer_buyer_nonce_limit'));
  await p.call('protocolRecheck');
  const [id, limited] = entriesOn(b, p).at(-1), signatures = b.signatures();
  assert.deepEqual([sends(b), limited.refusal.status, limited.refusal.error], [2, 429, 'peer_buyer_nonce_limit']);
  assertPaidAndOpen(b, p, 'rate limited');
  const due = protocolOf(b, p).sellerRequests[sessionRequestKey(id)].sentAt + REASK_GAP_MS;
  b.restart();
  b.advanceBoth(due - 1 - b.now());
  await p.call('protocolRecheck');
  assert.equal(sends(b), 2);
  assertPaidAndOpen(b, p, 'inside the gap');
  b.advanceBoth(1);
  await p.call('protocolRecheck');
  assertReceiptHeld(b, p);
  const [next, report] = entriesOn(b, p).at(-1);
  assert.equal(sends(b), 3);
  assert.notEqual(next, id);
  assert.deepEqual([report.reaskOf, savedCommandBody(report).body.payload], [limited.reaskOf, savedCommandBody(limited).body.payload]);
  assert.equal(b.signatures(), signatures);
});

/** The seller's signed 429 in place of an answer of the host, whose own key signs no undecided one. */
const limited = (b) => refusing(b, 429, 'peer_job_capacity');
/** A payment whose first report did no work at the seller and was answered with a signed 429. */
async function rateLimitedClaim(b) {
  const p = await approvedPaidPurchase(b);
  b.host.interceptNextBaseCall('submitDelegatedPayment', async () => ({ status: 'indeterminate', reason: 'demos-observation-invalid-result' }));
  b.changeNext(PAYMENTS, limited(b));
  await p.call('reportWalletResult', { txHash: b.buyerPays(p) });
  return p;
}

async function afterLookupGap(b, p, count) {
  assert.equal(sends(b), count);
  b.restart();
  b.advanceBoth(REASK_GAP_MS - 1);
  const body = savedCommandBody(entriesOn(b, p).at(-1)[1]);
  assert.throws(() => b.requestRecords(p.id).start(DACS_SELLER_SESSION_PATHS.commands, body, true), { code: 'seller_command_answer_invalid' });
  await p.call('protocolRecheck');
  assert.equal(sends(b), count);
  b.advanceBoth(1);
  await p.call('protocolRecheck');
}

test('a late report uses the same bytes after the seller replays a signed payment 429', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true }), p = await rateLimitedClaim(b);
  const [original] = sentOn(b, PAYMENTS), signatures = b.signatures(), saved = entriesOn(b, p);
  assert.equal(saved[0][1].refusal.status, 429);
  assertPaidAndOpen(b, p, 'rate limited');
  b.advanceBoth(SESSION_LIFETIME_MS + 1);
  b.changeNext(PAYMENTS, limited(b));
  await p.call('protocolRecheck');
  await afterLookupGap(b, p, 2);
  assertReceiptHeld(b, p);
  assert.deepEqual(b.relayed(PAYMENTS).map(({ answer }) => answer.status), [429, 429, 200]);
  assert.deepEqual(sentOn(b, PAYMENTS), [original, original, original]);
  assert.deepEqual(paymentHeaders(b).map((headers) => headers['x-dacs-replay-only']), [undefined, '1', undefined]);
  assert.deepEqual(entriesOn(b, p), saved);
  assert.equal(b.signatures(), signatures);
});

test('a late payment with a signed pending answer keeps one gap for all linked requests across restart', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true }), p = await answeredFirstClaim(b, refusing(b, ...NO_RESULT[0]));
  b.advanceBoth(REASK_GAP_MS);
  b.changeNext(PAYMENTS, refusing(b, 503, 'seller_effect_pending'));
  await p.call('protocolRecheck');
  const keys = entriesOn(b, p).map(([id]) => sessionRequestKey(id)), signatures = b.signatures();
  assert.equal(keys.length, 2);
  b.advanceBoth(SESSION_LIFETIME_MS + 1);
  const time = b.now(), { sellerRequests } = protocolOf(b, p);
  for (const key of keys) sellerRequests[key].sentAt = time + SESSION_LIFETIME_MS;
  b.seedProtocol(p.id, { sellerRequests });
  await p.call('protocolRecheck');
  assert.deepEqual(keys.map((key) => protocolOf(b, p).sellerRequests[key].sentAt), [time, time]);
  b.restart();
  b.advanceBoth(REASK_GAP_MS - 1);
  await p.call('protocolRecheck');
  assert.equal(sends(b), 2);
  assertPaidAndOpen(b, p, 'waiting for the next lookup');
  b.advanceBoth(1);
  await p.call('protocolRecheck');
  assertReceiptHeld(b, p);
  assert.deepEqual([sends(b), b.signatures()], [3, signatures]);
  assert.equal(paymentHeaders(b).at(-1)['x-dacs-replay-only'], '1');
});

test('a backward clock step before a late report starts one gap at the first check across a restart', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true }), p = await rateLimitedClaim(b);
  const [[firstId]] = entriesOn(b, p), { sellerRequests } = protocolOf(b, p), signatures = b.signatures();
  const key = sessionRequestKey(firstId);
  sellerRequests[key].sentAt = b.now() + 2 * SESSION_LIFETIME_MS;
  b.seedProtocol(p.id, { sellerRequests });
  b.advanceBoth(SESSION_LIFETIME_MS + 1);
  const checkedAt = b.now(), due = checkedAt + REASK_GAP_MS;
  await p.call('protocolRecheck');
  assert.equal(sends(b), 1);
  assert.equal(protocolOf(b, p).sellerRequests[key].sentAt, checkedAt);
  b.restart();
  b.advanceBoth(due - 1 - b.now());
  await p.call('protocolRecheck');
  assert.equal(sends(b), 1);
  assertPaidAndOpen(b, p, 'inside the gap before the late report');
  b.advanceBoth(1);
  await p.call('protocolRecheck');
  assertReceiptHeld(b, p);
  assert.equal(b.signatures(), signatures);
});

for (const second of ['lost', '409 peer_request_replayed']) {
  test(`a late payment report follows a stored 429 when the next request is ${second}`, async (t) => {
    const b = await delegatedBuyerWorld(t, { paid: true }), p = await rateLimitedClaim(b);
    const [[firstId, first]] = entriesOn(b, p), signatures = b.signatures();
    assert.equal(first.refusal.status, 429);
    assertPaidAndOpen(b, p, 'first report');
    b.advanceBoth(REASK_GAP_MS);
    const replay = refusing(b, 409, 'peer_request_replayed');
    if (second === 'lost') b.gate(PAYMENTS, 'lose-request');
    else b.changeNext(PAYMENTS, replay);
    await p.call('protocolRecheck');
    const [nextId, next] = entriesOn(b, p).at(-1);
    assert.notEqual(nextId, firstId);
    assert.equal(next.reaskOf, firstId);
    assert.deepEqual(savedCommandBody(next).body.payload, savedCommandBody(first).body.payload);
    if (second === 'lost') assert.equal(next.stage, 'pending');
    else assert.deepEqual([next.refusal.status, next.refusal.error], [409, 'peer_request_replayed']);
    assertPaidAndOpen(b, p, second);
    const [one, two] = sentOn(b, PAYMENTS);
    b.advanceBoth(SESSION_LIFETIME_MS + 1);
    await b.host.restart();
    b.restart();
    // The lookup of the second request, and then the one of the first.
    b.changeNext(PAYMENTS, (answer) => { b.changeNext(PAYMENTS, limited(b)); return second === 'lost' ? answer : replay(answer); });
    await p.call('protocolRecheck');
    await afterLookupGap(b, p, 4);
    assertReceiptHeld(b, p);
    assert.deepEqual(sentOn(b, PAYMENTS), [one, two, two, one, two]);
    assert.deepEqual(paymentHeaders(b).map((headers) => headers['x-dacs-replay-only']), [undefined, undefined, '1', '1', undefined]);
    assert.equal(b.relayed(PAYMENTS).at(-2).answer.status, 429);
    assert.equal(entriesOn(b, p).length, 2);
    assert.equal(b.signatures(), signatures);
  });
}

test('a paid order that got no result and then the answer that its payment runs is asked again after the short pause, in the same call', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true }), p = await answeredFirstClaim(b, refusing(b, ...NO_RESULT[0]));
  b.changeNext(PAYMENTS, resignedAnswer(b, () => ({ status: 'held', reason: 'payment_in_progress' })));
  b.advanceBoth(REASK_GAP_MS);
  await p.call('protocolRecheck');
  assert.equal(sends(b), 3, 'the refused claim, the ask that met the running payment and the next one');
  assertReceiptHeld(b, p);
  assert.deepEqual(effectsOf(b, p), ONE_OF_EACH);
});

for (const outcome of ['delivered', 'suspended', 'delivered after restart before the snapshot']) {
  test(`a verified payment lookup keeps the original send time and records the outcome: ${outcome}`, async (t) => {
    const b = await delegatedBuyerWorld(t, { paid: true }), p = await approvedPaidPurchase(b);
    const crash = outcome.startsWith('delivered after'), suspended = outcome === 'suspended';
    const progress = { status: 'held', reason: 'payment_in_progress' };
    b.changeNext(PAYMENTS, resignedAnswer(b, () => progress));
    b.failWrites(({ event, data }) => event === 'protocol_payment_progress'
      || (crash && event === 'seller_request_recorded' && data.lastClass === 'result' && sends(b) === 1));
    await p.call('reportWalletResult', { txHash: b.buyerPays(p) }).catch(() => {});
    b.failWrites(null);
    const [[id, entry]] = entriesOn(b, p), record = () => protocolOf(b, p).sellerRequests[sessionRequestKey(id)];
    const { sentAt, attempts } = record(), signatures = b.signatures();
    assert.deepEqual(entry.answer.result.answer, progress);
    assert.equal(record().lastClass, crash ? 'unknown' : 'result');
    if (!crash) assert.deepEqual(JSON.parse(Buffer.from(record().answer.bodyB64, 'base64url')), entry.answer);
    b.restart();
    b.advanceBoth(REASK_GAP_MS);
    if (suspended) b.changeNext(PAYMENTS, refusing(b, 503, 'seller_stopped', { cause: 'explicit_resume_required' }));
    await p.call('protocolRecheck');
    const [[savedId, saved]] = entriesOn(b, p);
    assert.deepEqual([savedId, record().sentAt, record().attempts, b.signatures()], [id, sentAt, attempts, signatures]);
    assert.deepEqual(paymentHeaders(b).map((headers) => headers['x-dacs-replay-only']), [undefined, '1']);
    if (suspended) {
      assert.equal(saved.refusal.cause, 'explicit_resume_required');
      assert.deepEqual([record().lastClass, record().answer], ['suspended', undefined]);
      assert.equal(protocolOf(b, p).sellerSuspension.cause, 'explicit_resume_required');
      await p.call('protocolRecheck');
      assert.equal(sends(b), 2);
    } else {
      assertReceiptHeld(b, p);
      assert.equal(record().lastClass, 'result');
      assert.deepEqual(JSON.parse(Buffer.from(record().answer.bodyB64, 'base64url')), saved.answer);
    }
  });
}

test('a definite refusal, a signed rejection and a withheld payment are not asked again', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true });
  const FINAL = [['409 payment_already_recorded', refusing(b, 409, 'payment_already_recorded')], ['408 peer_delegation_expired', refusing(b, 408, 'peer_delegation_expired')],
    ['200 rejected', resignedAnswer(b, () => ({ status: 'rejected', reason: 'TEST rejected' }))],
    ['503 with the cause explicit_resume_required', refusing(b, 503, 'seller_stopped', { cause: 'explicit_resume_required' })]];
  const p = await answeredFirstClaim(b, FINAL[0][1]);
  for (const [index, [label, change]] of FINAL.entries()) {
    if (index > 0) {
      // The same paid order with no payment command yet, so that this answer is the first one it gets.
      const protocol = protocolOf(b, p), paid = entriesOn(b, p).map(([requestId]) => requestId);
      const without = (map, keys) => Object.fromEntries(Object.entries(map).filter(([key]) => !keys.includes(key)));
      b.seedProtocol(p.id, { delegatedCommandHandoffs: without(protocol.delegatedCommandHandoffs, paid), sellerRequests: without(protocol.sellerRequests, paid.map(sessionRequestKey)) });
      b.changeNext(PAYMENTS, change);
      await p.call('protocolRecheck');
    }
    const [[, entry]] = entriesOn(b, p), saved = canonicalize(entry);
    assert.deepEqual([sends(b), entry.stage], [index + 1, 'answered'], `${label}: the answer is saved`);
    for (const restart of [false, true]) {
      if (restart) b.restart();
      b.advanceBoth(REASK_GAP_MS);
      await p.call('protocolRecheck');
    }
    assert.deepEqual([sends(b), entriesOn(b, p).map(([, kept]) => canonicalize(kept))], [index + 1, [saved]], `${label}: it stays the only answer`);
  }
  assert.equal(protocolOf(b, p).sellerSuspension.cause, 'explicit_resume_required', 'the withheld payment waits for the buyer\'s own act');
  assert.deepEqual(effectsOf(b, p), ONE_OF_EACH);
});

test('a paid order whose saved commands are full sends nothing, stays open and still takes the answer to a command in flight', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true }), p = await answeredFirstClaim(b, refusing(b, 503, 'operation_uncertain'));
  const [[, sample]] = b.records(p.id), { sellerRequests } = protocolOf(b, p);
  const added = Array.from({ length: MOST_REQUESTS - b.records(p.id).length }, (_, index) => sessionRequestKey(`TEST-filler-${index}`));
  b.seedProtocol(p.id, { sellerRequests: { ...sellerRequests, ...Object.fromEntries(added.map((key) => [key, sample])) } });
  for (const restart of [false, true]) {
    if (restart) b.restart();
    b.advanceBoth(REASK_GAP_MS);
    await p.call('protocolRecheck');
    assert.deepEqual([sends(b), b.records(p.id).length, entriesOn(b, p).length], [1, MOST_REQUESTS, 1], 'nothing is saved or sent');
    assertPaidAndOpen(b, p, 'the total is full');
  }
  // One command fits again; the total is full while it is in flight, and its answer is taken.
  const kept = { ...protocolOf(b, p).sellerRequests };
  delete kept[added.at(-1)];
  b.seedProtocol(p.id, { sellerRequests: kept });
  const held = b.holdNext(PAYMENTS), asking = p.call('protocolRecheck');
  await held.reached;
  assert.equal(b.records(p.id).length, MOST_REQUESTS);
  held.release();
  await asking;
  assertReceiptHeld(b, p);
  await p.call('protocolRecheck');
  assert.deepEqual([sends(b), protocolOf(b, p).stage], [2, 'delivered'], 'the receipt is read back with nothing sent');
});

test('a paid order saved with such an answer before the times of its sends were kept is asked again at the next check', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true }), p = await answeredFirstClaim(b, refusing(b, 503, 'operation_uncertain'));
  const [[firstId, first]] = entriesOn(b, p), { sellerRequests } = protocolOf(b, p), stored = { ...sellerRequests[sessionRequestKey(firstId)] };
  delete stored.sentAt;
  b.seedProtocol(p.id, { sellerRequests: { ...sellerRequests, [sessionRequestKey(firstId)]: stored } });
  b.restart();
  await p.call('protocolRecheck');
  const [, [, second]] = entriesOn(b, p);
  assert.deepEqual([sends(b), second.reaskOf, canonicalize(savedCommandBody(second).body.payload)], [2, firstId, canonicalize(savedCommandBody(first).body.payload)]);
  assertReceiptHeld(b, p);
});

test('a progress lookup after a declined delivery leads to one linked report in the same session', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true, sendControl: true }), p = await approvedPaidPurchase(b);
  let release;
  const waiting = new Promise((resolve) => { release = resolve; });
  b.approval.script.push(async (_request, grant) => {
    b.advanceBoth(10_000);
    await waiting;
    grant.outcome = 'released';
    throw Object.assign(new Error('TEST the operator declined the delivery'), { code: 'approval_required' });
  });
  b.changeNext(PAYMENTS, (answer) => { release(); return answer; });
  try { await p.call('reportWalletResult', { txHash: b.buyerPays(p) }); } finally { release(); }
  const [[id, first], [next, linked]] = entriesOn(b, p);
  assert.equal(first.answer.result.answer.reason, 'payment_in_progress');
  assert.deepEqual(paymentHeaders(b).map((h) => h['x-dacs-replay-only']), [undefined, '1', undefined]);
  assert.notEqual(next, id);
  assert.equal(linked.reaskOf, id);
  assert.deepEqual(savedCommandBody(linked).body, savedCommandBody(first).body);
  const { protocolView } = await import('../src/dacs/protocol-purchases.mjs');
  const view = protocolView(b.stored(p.id), { now: b.now });
  assert.deepEqual([linked.stage, linked.answer, view.sellerSuspension, view.resumeSuspensionId], ['pending', undefined, undefined, next]);
  assert.equal(b.relayed(PAYMENTS).at(-1).host.status, 503);
  assert.deepEqual([effectsOf(b, p).transfers, effectsOf(b, p).deliverable, b.approval.decisions], [1, 0, 1]);
  b.approval.script.push('refuse');
  await p.call('protocolRecheck', { resumeSuspensionId: next });
  assert.equal(protocolOf(b, p).sellerSuspension.cause, 'explicit_resume_required');
  assert.deepEqual([entriesOn(b, p).at(-1)[1].resumeOf, effectsOf(b, p).deliverable], [next, 0]);
});

test('a slow declined resume followed by an undecided report offers the report for the next resume, also after restart', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true, sendControl: true }), p = await approvedPaidPurchase(b);
  const slowDecline = () => {
    let release;
    const waiting = new Promise((resolve) => { release = resolve; });
    b.approval.script.push(async (_request, grant) => {
      b.advanceBoth(10_000);
      await waiting;
      grant.outcome = 'released';
      throw Object.assign(new Error('TEST the operator declined the delivery'), { code: 'approval_required' });
    });
    b.changeNext(PAYMENTS, (answer) => { release(); return answer; });
    return () => release();
  };
  let release = slowDecline();
  try { await p.call('reportWalletResult', { txHash: b.buyerPays(p) }); } finally { release(); }
  const [[firstId], [linkedId]] = entriesOn(b, p);
  release = slowDecline();
  try { await p.call('protocolRecheck', { resumeSuspensionId: linkedId }); } finally { release(); }
  // The act goes on from the resume's progress answer to one plain report, and a check inside the gap sends nothing more.
  await p.call('protocolRecheck');
  const [, , [resumeId, resumed], [plainId, plain], ...more] = entriesOn(b, p);
  assert.deepEqual([resumed.resumeOf, resumed.answer.result.answer.reason, plain.reaskOf, more.length], [linkedId, 'payment_in_progress', resumeId, 0]);
  assert.notEqual(plainId, resumeId);
  assert.deepEqual([plain.resumeOf, plain.stage, plain.answer], [undefined, 'pending', undefined]);
  b.restart();
  const { protocolView } = await import('../src/dacs/protocol-purchases.mjs');
  const view = protocolView(b.stored(p.id), { now: b.now });
  assert.deepEqual([view.sellerSuspension, view.resumeSuspensionId], [undefined, plainId]);
  assert.deepEqual([effectsOf(b, p).transfers, effectsOf(b, p).deliverable, b.approval.decisions], [1, 0, 2]);
  const scope = await b.withheldScope(p.jobId);
  assert.deepEqual(scope, resumed.explicitResumeScope);
  const report = b.sellerCommandRows().find(row => row.requestId === plainId);
  assert.deepEqual([report.state, report.pointer, report.resumedBy], ['pending', null, null]);
  // The earlier resume answered in progress. Its signed request still owns
  // the retained CREATE until it expires, even after the buyer restarts.
  b.advanceBoth(DACS_SELLER_HTTP_LIMITS.maxSignedLifetimeMs);
  assert.ok(b.now() < protocolOf(b, p).sessionCommandCapability.expiresAt);
  await p.call('protocolRecheck', { resumeSuspensionId: plainId });
  const [, retry] = entriesOn(b, p).at(-1);
  assert.equal(retry.resumeOf, plainId);
  assert.deepEqual(retry.explicitResumeScope, scope);
  assert.equal(b.approval.decisions, 3);
  assert.notEqual(firstId, plainId);
  // The seller of this world sends its Deliverable through the send wallet, which keeps the signed CREATE, and publishes no delivery evidence.
  b.host.lookupWith(async ({ artifactKind }) => (artifactKind === 'Deliverable' ? b.keptDeliverable(p.jobId) : null));
  await p.call('protocolRecheck');
  const { stage, delivery, nativeEvidence } = protocolOf(b, p);
  assert.deepEqual([b.stored(p.id).status, stage, delivery?.status, nativeEvidence?.nativeReadback], ['settled_verified', 'delivery-ready', 'delivery-ready', 'present']);
  assert.deepEqual([effectsOf(b, p).transfers, effectsOf(b, p).deliverable], [1, 1]);
  assert.deepEqual(b.native.node.applied.filter(tx => tx.artifactKind === 'Deliverable').map(tx => tx.hash), [scope.hash]);
});

test('a late report of an indeterminate payment records one send and waits after an unsigned undecided answer', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true });
  const p = await answeredFirstClaim(b, resignedAnswer(b, () => ({ status: 'indeterminate', reason: 'demos-amount-unreadable' })));
  const [[id]] = entriesOn(b, p), [original] = sentOn(b, PAYMENTS), signatures = b.signatures();
  const record = () => protocolOf(b, p).sellerRequests[sessionRequestKey(id)];
  const { attempts, sentAt } = record();
  assert.ok(record().answer);
  b.advanceBoth(SESSION_LIFETIME_MS + 1);
  const unsure = () => ({ status: 503, headers: {}, body: Buffer.from('{"error":"operation_uncertain"}') });
  let lookup;
  b.changeNext(PAYMENTS, () => {
    lookup = record();
    b.changeNext(PAYMENTS, unsure);
    return unsure();
  });
  await p.call('protocolRecheck');
  assert.deepEqual([lookup.attempts, lookup.sentAt], [attempts, sentAt]);
  await afterLookupGap(b, p, 2);
  assert.deepEqual([record().attempts, record().undecided, record().answer], [attempts + 1, true, undefined]);
  assert.ok(record().sentAt > sentAt);
  assert.deepEqual(paymentHeaders(b).map(headers => headers['x-dacs-replay-only']), [undefined, '1', undefined]);
  b.restart();
  b.advanceBoth(REASK_GAP_MS - 1);
  await p.call('protocolRecheck');
  assert.deepEqual(sentOn(b, PAYMENTS), [original, original, original]);
  b.advanceBoth(1);
  await p.call('protocolRecheck');
  assertReceiptHeld(b, p);
  assert.ok(sentOn(b, PAYMENTS).every(text => text === original));
  assert.equal(b.signatures(), signatures);
});

test('a signed 429 on the late report saves a full pause for that payment', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true }), p = await rateLimitedClaim(b);
  const [[id]] = entriesOn(b, p), [original] = sentOn(b, PAYMENTS), signatures = b.signatures();
  b.advanceBoth(SESSION_LIFETIME_MS + 1);
  b.changeNext(PAYMENTS, async (lookup) => {
    const answer = await limited(b)(lookup);
    b.changeNext(PAYMENTS, () => answer);
    return answer;
  });
  await p.call('protocolRecheck');
  await afterLookupGap(b, p, 2);
  const saved = protocolOf(b, p);
  assert.deepEqual(sentOn(b, PAYMENTS), [original, original, original]);
  assert.deepEqual(saved.paymentProgress, { requestId: id, received: b.now(), pause: REASK_GAP_MS, lookup: false });
  assert.equal(saved.sellerRequests[sessionRequestKey(id)].undecided, true);
  b.restart();
  b.advanceBoth(REASK_GAP_MS);
  b.changeNext(PAYMENTS, limited(b));
  await p.call('protocolRecheck');
  await afterLookupGap(b, p, 4);
  assertReceiptHeld(b, p);
  assert.ok(sentOn(b, PAYMENTS).every(text => text === original));
  assert.equal(b.signatures(), signatures);
});

test('an undecided send on an earlier payment id spaces a late report on the selected id', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true }), p = await answeredFirstClaim(b, resignedAnswer(b, () => ({ status: 'indeterminate', reason: 'demos-amount-unreadable' })));
  b.advanceBoth(REASK_GAP_MS);
  b.gate(PAYMENTS, 'lose-request');
  await p.call('protocolRecheck');
  const [[first], [, next]] = entriesOn(b, p);
  assert.equal(next.reaskOf, first);
  b.advanceBoth(SESSION_LIFETIME_MS + 1);
  const { sellerRequests } = protocolOf(b, p), key = sessionRequestKey(first);
  b.seedProtocol(p.id, { sellerRequests: { ...sellerRequests, [key]: { ...sellerRequests[key], sentAt: b.now(), undecided: true } } });
  b.restart();
  b.advanceBoth(REASK_GAP_MS - 1);
  await p.call('protocolRecheck');
  assert.equal(sends(b), 2);
  b.advanceBoth(1);
  await p.call('protocolRecheck');
  assert.equal(paymentHeaders(b)[2]['x-dacs-replay-only'], '1');
});

test('a late report spends only the time left after lookup and waits when the budget is spent', async t => {
  const { reportLate } = await import('../src/dacs/late-payment.mjs');
  const scope = { jobId: 'job', buyer: 'buyer', seller: 'seller' }, payload = { txHash: 'ab'.repeat(32) };
  const bodyB64 = Buffer.from(JSON.stringify({ scope, body: { route: PAYMENTS, payload } })).toString('base64url');
  const protocol = { sessionBegin: { scope }, sessionCommandCapability: { generation: 1 },
    delegatedCommandHandoffs: { report: { ...scope, bodyB64, stage: 'pending', route: PAYMENTS } } };
  let clock = 0;
  t.mock.method(performance, 'now', () => clock);
  for (const spent of [1_000, 2_500]) {
    const calls = [];
    const pipe = { holder: { get: () => ({ state: { protocol } }) }, failures: { send: fn => fn() }, client: {
      async command({ timeoutMs }) {
        calls.push(timeoutMs);
        clock += spent;
        throw Object.assign(new Error(), { code: 'seller_command_answer_invalid', details: { unsignedStatus: 408 } });
      },
    } };
    await assert.rejects(reportLate(pipe, payload, 3_000, 'report', { now: () => 10_000, minimum: 1_000 }), { code: 'seller_command_answer_invalid' });
    assert.deepEqual(calls, spent === 1_000 ? [3_000, 2_000] : [3_000]);
  }
});

for (const recorded of [false, true]) test(`a payment lookup requesting explicit resume with a send record present = ${recorded}`, async t => {
  const b = await delegatedBuyerWorld(t, { paid: true }), p = await approvedPaidPurchase(b);
  b.gate(PAYMENTS, 'lose-answer');
  await p.call('reportWalletResult', { txHash: b.buyerPays(p) });
  const [[id, entry]] = entriesOn(b, p);
  assert.equal(entry.stage, 'pending');
  if (!recorded) {
    const sellerRequests = { ...protocolOf(b, p).sellerRequests };
    delete sellerRequests[sessionRequestKey(id)];
    b.seedProtocol(p.id, { sellerRequests });
  }
  b.advanceBoth(REASK_GAP_MS);
  b.changeNext(PAYMENTS, () => ({ status: 503, headers: {},
    body: Buffer.from('{"error":"seller_stopped","message":"explicit_resume_required: TEST"}') }));
  await p.call('protocolRecheck');
  assert.deepEqual([sends(b), entriesOn(b, p).length], recorded ? [3, 2] : [2, 1]);
  if (!recorded) assertPaidAndOpen(b, p, 'lookup only');
});

test('a saved ready delivery reads back while the next payment report is unanswered', async t => {
  const b = await delegatedBuyerWorld(t, { paid: true }), p = await approvedPaidPurchase(b);
  let available = false;
  b.changeNext(PAYMENTS, resignedAnswer(b, answer => {
    b.native.node.script.programRead = record => {
      const address = record?.metadata.logicalAddress;
      if (address === 'dacs4:evidence:' + p.jobId || (!available && address === 'dacs4:deliverable:' + p.jobId))
        throw new Error('TEST awaiting readback');
      return record;
    };
    return { ...answer, delivery: { ...answer.delivery, status: 'delivery-ready', evidencePublication: 'held-readback-only' } };
  }));
  await p.call('reportWalletResult', { txHash: b.buyerPays(p) });
  assert.equal(protocolOf(b, p).stage, 'payment-evidenced');
  available = true;
  b.advanceBoth(REASK_GAP_MS);
  b.gate(PAYMENTS, 'lose-request');
  await p.call('protocolRecheck');
  const { stage, delivery } = protocolOf(b, p);
  assert.deepEqual([sends(b), stage, delivery?.evidenceHold?.status], [2, 'delivery-ready', 'pending']);
  assert.equal(entriesOn(b, p).at(-1)[1].stage, 'pending');
});

async function readyBeforeReadback(t) {
  const b = await delegatedBuyerWorld(t, { paid: true }), p = await approvedPaidPurchase(b);
  b.changeNext(PAYMENTS, resignedAnswer(b, answer => {
    b.native.node.script.programRead = record => {
      if (record?.metadata.logicalAddress === 'dacs4:deliverable:' + p.jobId) throw new Error('TEST awaiting readback');
      return record;
    };
    return { ...answer, delivery: { ...answer.delivery, status: 'delivery-ready', evidencePublication: 'held-readback-only' } };
  }));
  await p.call('reportWalletResult', { txHash: b.buyerPays(p) });
  assert.equal(protocolOf(b, p).stage, 'payment-evidenced');
  b.native.node.script.programRead = record => record;
  return { b, p };
}

test('a linked payment report stops before transmission when the host stops', async t => {
  const { b, p } = await readyBeforeReadback(t);
  b.advanceBoth(REASK_GAP_MS);
  b.control.beforeTransmit = route => { if (route === PAYMENTS) b.setStopped(true); };
  await p.call('protocolRecheck');
  assert.equal(sends(b), 1);
  assert.match(lastReason(b, p), /writes_stopped/);
  assert.ok(!protocolOf(b, p).delivery);
});

test('a payment check with a ready answer propagates a stale request record save', async t => {
  const { b, p } = await readyBeforeReadback(t);
  const [[id]] = entriesOn(b, p), { sellerRequests, revision, progressGeneration } = protocolOf(b, p);
  sellerRequests[sessionRequestKey(id)].sentAt = b.now() + SESSION_LIFETIME_MS;
  b.seedProtocol(p.id, { sellerRequests, paymentProgress: { requestId: id, received: b.now() - 4_000, pause: REASK_GAP_MS, lookup: false } });
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
    if (!new Error().stack.includes('at pollPayment (')) return timer(callback, ms, ...args);
    b.seedProtocol(p.id, { revision: revision + 1, progressGeneration });
    return setImmediate(callback);
  });
  const { operation } = await p.call('protocolRecheck');
  assert.equal(operation.state.protocol.notSaved?.savedRevision, revision + 1);
  assert.deepEqual(protocolOf(b, p).sellerRequests, sellerRequests);
  assert.equal(sends(b), 1);
});

for (const [status, code, cause] of [[409, 'payment_already_recorded'], [503, 'seller_stopped', 'explicit_resume_required']]) {
  test(`a linked payment report records the signed ${code} decision before delivery readback`, async t => {
    const { b, p } = await readyBeforeReadback(t);
    b.advanceBoth(REASK_GAP_MS);
    b.changeNext(PAYMENTS, refusing(b, status, code, cause ? { cause } : {}));
    await p.call('protocolRecheck');
    const { refusal } = entriesOn(b, p).at(-1)[1];
    assert.deepEqual([sends(b), refusal?.error, refusal?.cause], [2, code, cause]);
    assert.ok(!protocolOf(b, p).delivery);
    assert.match(lastReason(b, p), cause ? /seller agent response is unavailable/ : /409 payment_already_recorded/);
  });
}

test('a verified delivery reads evidence from the newer kept answer while the seller is unreachable', async t => {
  const b = await delegatedBuyerWorld(t, { paid: true }), p = await approvedPaidPurchase(b);
  const address = 'dacs4:evidence:' + p.jobId;
  let evidence;
  b.changeNext(PAYMENTS, resignedAnswer(b, answer => {
    const { [address]: create, ...publicSignedCreates } = answer.publicSignedCreates;
    evidence = JSON.parse(create);
    return { ...answer, publicSignedCreates, delivery: { ...answer.delivery, status: 'delivery-ready', evidencePublication: 'held-readback-only' } };
  }));
  await p.call('reportWalletResult', { txHash: b.buyerPays(p) });
  const first = protocolOf(b, p);
  assert.equal(first.delivery?.evidenceHold?.status, 'pending');
  // A later report can supply the evidence CREATE without changing the original handoff.
  const newer = { ...first.sellerAnswer, publicSignedCreates: { ...first.sellerAnswer.publicSignedCreates, [address]: evidence } };
  b.seedProtocol(p.id, { sellerAnswer: newer });
  b.advanceBoth(REASK_GAP_MS);
  b.gate(PAYMENTS, 'lose-request');
  await p.call('protocolRecheck');
  const saved = protocolOf(b, p);
  assert.equal(sends(b), 2);
  assert.equal(saved.delivery.evidencePublication, 'native-read-back');
  assert.deepEqual(saved.sellerAnswer, newer);
});

// A second view of the same fixture chain shows a seller-signed record with a different payment amount.
// Both views have the buyer's one transfer. Only the seller's evidence reader sees the second view.
async function conflictingEvidence(b, p, txHash) {
  const { ARTIFACT_SEPARATORS, paymentEvidenceAddress, signComponentArtifact } = await import('@kynesyslabs/dacs');
  const { scriptedDemosNode } = await import('../../dacs-seller/test/helpers/native-payment-node.mjs');
  const { node, sellerKey, buyerKey, clock } = b.native;
  const other = scriptedDemosNode(clock, { buyer: buyerKey });
  other.restore(structuredClone(node.retain()));
  const { railId, phaseIndex } = b.native.agreementOf(p.jobId).terms.payoutBindings[0];
  const logicalAddress = paymentEvidenceAddress(p.jobId, railId, phaseIndex);
  const { includedAt, blockNumber } = node.inclusion(txHash);
  const artifact = await signComponentArtifact({
    evidenceVersion: '1', jobId: p.jobId, phase: 'pay-dem', outcome: 'success', observedAt: includedAt,
    paymentTxRefs: [{ kind: 'demos', txHash, blockNumber }], paymentAmount: { amount: '3', currency: 'DEM' },
    settlementFinality: { model: 'bft-final', finalityObservedAt: includedAt },
  }, ARTIFACT_SEPARATORS.SettlementEvidence, { algorithm: 'ed25519', signer: sellerKey.claim, sign: sellerKey.signBytes });
  const signed = other.create(sellerKey, { logicalAddress, artifact, artifactKind: 'SettlementEvidence' });
  other.apply(signed);
  return { node: other, signed };
}

for (const persistent of [false, true]) {
  test(`a paid buyer keeps asking after ${persistent ? 'repeated conflicting evidence reads' : 'one conflicting evidence read and receives one delivery'}`, async t => {
    const { createNativePaymentEvidenceConsumer } = await import('../../dacs-seller/src/dacs/native-payment-evidence-consumer.mjs');
    const { DEMOS_SR2_FIXTURE_CHAIN_IDENTITY } = await import('../../dacs-seller/src/dacs/demos-sr2-adapter.mjs');
    let conflict, b;
    const capabilities = built => ({ ...built, nativePaymentEvidence: createNativePaymentEvidenceConsumer({
      rpcUrl: built.nativePaymentEvidence.rpcOrigin, anchorEvidence: built.nativePaymentEvidence.anchorEvidence,
      now: () => b.native.clock(), fetchImpl: (...args) => (conflict?.node ?? b.native.node).fetchImpl(...args),
      readSignedProjection: async () => conflict?.signed,
    }) });
    // The conflicting record comes from the loopback node, which the seller's evidence reader takes only on the fixture's own chain. Phase 0's paid world runs there.
    b = await delegatedBuyerWorld(t, { paid: true, chainIdentity: DEMOS_SR2_FIXTURE_CHAIN_IDENTITY, paidHost: { capabilities } });
    const p = await approvedPaidPurchase(b), txHash = b.buyerPays(p);
    conflict = await conflictingEvidence(b, p, txHash);
    const signatures = b.signatures();
    await p.call('reportWalletResult', { txHash });
    const checkOpen = count => {
      const answer = entriesOn(b, p).at(-1)[1].answer.result.answer;
      assert.deepEqual([sends(b), b.stored(p.id).status, protocolOf(b, p).delivery], [count, 'settled_verified', null]);
      assert.deepEqual(effectsOf(b, p), { transfers: 1, evidenceSigned: 0, evidenceSent: 0, evidence: 0, deliverable: 0, deliveryEvidence: 0 });
      assert.deepEqual([answer.reason, answer.readback, answer.status], ['native-payment-evidence-scope-mismatch', 'rejected', 'held']);
    };
    checkOpen(1);
    if (!persistent) conflict = null;
    for (let count = 2; count <= 3; count++) {
      b.advanceBoth(REASK_GAP_MS);
      await p.call('protocolRecheck');
      if (persistent) checkOpen(count);
      else assertReceiptHeld(b, p);
      assert.equal(b.signatures(), signatures);
    }
  });
}
