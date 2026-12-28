// A buyer that has paid can always report the payment and read its delivery: at any minute after the seller's access or the approval
// ended, after a report that was lost, and after either side restarted. Every case runs against the real seller host.
import '../../dacs-seller/test/helpers/kit-guard-fixture.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { ARTIFACT_SEPARATORS, finalityCommitmentAddress, fixedPriceAgreementLogicalAddress } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, verifyWireResponse } from '@kynesyslabs/dacs/wire';

const { answerOf, APPROVAL_MINUTES, COMMANDS, ask, askToEnd, assertHeldText, assertLateDelivery, committedPurchase, effectsOf, IN_PROGRESS, MINUTE, ONE_OF_EACH, outcomeOf, paidAndRecorded, paidReportLost, PAYMENTS, placeOf, protocolOf,
  recheck, REFUSED, savedReport, viewOf } = await import('./helpers/paid-access-world.mjs');
const { delegatedBuyerWorld } = await import('./helpers/delegated-buyer-world.mjs');
const { assertReceiptHeld, entriesOn, paymentHeaders, plannedPaidPurchase } = await import('./helpers/paid-receipt-steps.mjs');
const { described } = await import('./helpers/paid-order-steps.mjs');
const { withOwnKeyObject } = await import('../../dacs-seller/test/helpers/agent-signing.mjs');
const { REASK_GAP_MS } = await import('../src/dacs/delegated-commands.mjs');
const { OFFLINE_AGREEMENT_MODE, PAYMENT_START_MIN_LEFT_MS } = await import('../src/dacs/protocol-purchases.mjs');
const { SELLER_REQUEST_POLICY } = await import('../src/dacs/seller-http.mjs');
const { requestHashOf } = await import('../src/client-errors.mjs');

const { context: CONTEXT, contextChallenge: CONTEXT_CHALLENGE } = DACS_SELLER_HTTP_PATHS;

// The seller session of these purchases ends with its challenge, before their approval does.
const SESSION_MINUTES = 10;
const RESTARTS = { 'with no restart': async () => {}, 'after a buyer restart': async (b) => b.restart(), 'after a seller restart': async (b) => b.host.restart() };
// Runs `act` while the seller waits at `held` and lets it go on afterwards; `running`, the work that brings it there, must not end first.
async function whileHeld(held, running, act) {
  try {
    await Promise.race([held.reached, Promise.resolve(running).then((answer) => assert.fail(`it ended before the hold: ${answer?.text ?? answer}`))]);
    await act();
  } finally { held.release(); }
}

// ---- the late report ----

for (const [at, restart, ownReader] of [[11, 'with no restart', false], [11, 'after a buyer restart', false], [11, 'after a seller restart', false],
  [31, 'with no restart', true], [31, 'after a buyer restart', false], [31, 'after a seller restart', true],
  [90, 'with no restart', false], [90, 'after a buyer restart', true], [90, 'after a seller restart', true]]) {
  test(`a first report at minute ${at} is delivered once, ${restart}${ownReader ? ', by a host whose own reader names the order ended' : ''}`, async (t) => {
    const w = await paidReportLost(t, { approved: 8, paid: 9, ownReader }), { b, p } = w;
    await RESTARTS[restart](b);
    if (ownReader) w.ended.add(p.jobId);
    w.minute(at);
    if (at > APPROVAL_MINUTES) await w.cleanUp();
    if (ownReader) {
      assert.equal(b.native.closure(p), 'finalised');
      assert.deepEqual(placeOf(b, p.jobId), { units: 'live', retired: 0, details: true }, 'the clean-up ended the order and kept its purchase details');
    }
    const signed = b.host.counts.delegatedSignatures;
    await recheck(b, p);
    assertReceiptHeld(b, p);
    if (ownReader) assert.equal(placeOf(b, p.jobId).units, 'released');
    assert.equal(b.host.counts.delegatedSignatures > signed, at < SESSION_MINUTES, 'the session key signs an answer before its session ends, and nothing after it');
    const effects = effectsOf(b, p);
    await recheck(b, p);
    assertReceiptHeld(b, p, 'asked again');
    assert.deepEqual(effectsOf(b, p), effects);
  });
}

for (const at of [11, 15, 20]) {
  test(`one recheck at minute ${at} looks up the payment, and reports once at the next recheck after the gap`, async (t) => {
    const w = await paidReportLost(t, { approved: 8, paid: 9 }), { b, p } = w;
    const before = paymentHeaders(b).length, report = savedReport(b);
    const lookups = () => paymentHeaders(b).slice(before).map((headers) => headers['x-dacs-replay-only']);
    w.minute(at);
    await p.call('protocolRecheck');
    assert.deepEqual([lookups(), protocolOf(b, p).paymentProgress?.lateAfterLookup], [['1'], true]);
    b.advanceBoth(REASK_GAP_MS - 1);
    await p.call('protocolRecheck');
    assert.deepEqual(lookups(), ['1']);
    b.advanceBoth(1);
    await p.call('protocolRecheck');
    assert.deepEqual(lookups(), ['1', undefined]);
    assert.equal(savedReport(b), report);
    // The seller's work can outlast the wait of that one report, which is real time; the buyer then only looks it up.
    if (protocolOf(b, p).attempts.at(-1).reason === IN_PROGRESS.reason) await recheck(b, p);
    assertReceiptHeld(b, p);
    await p.call('protocolRecheck');
    assert.equal(lookups().filter((mark) => mark !== '1').length, 1);
  });
}

for (const at of [31, 90]) {
  test(`a seller killed after it recorded the payment and before the delivery delivers once on a late report at minute ${at}`, async (t) => {
    const w = await paidAndRecorded(t), { b, p } = w;
    await b.host.restart();
    w.minute(at);
    w.nodeAnswers();
    assert.equal(effectsOf(b, p).deliverable, 0, 'nothing resumes by itself');
    await recheck(b, p);
    assertReceiptHeld(b, p);
  });
}

test('a seller killed after the claim and before its work is saved keeps the claim for this order, and the next late report delivers', async (t) => {
  const w = await paidReportLost(t, { approved: 8, paid: 9 }), { b, p } = w;
  w.minute(31);
  // The claim and its settlement binding are saved, then the evidence cannot be signed.
  const { counts, sellerKey } = b.native, { walletSignatures } = counts, { sign } = sellerKey;
  sellerKey.sign = (bytes) => { if (Buffer.from(bytes).toString('utf8').startsWith(ARTIFACT_SEPARATORS.SettlementEvidence)) throw new Error('TEST the process stops here'); return sign(bytes); };
  const stopped = await ask(b, savedReport(b));
  sellerKey.sign = sign;
  assert.deepEqual([stopped.status, counts.walletSignatures, b.host.agent().durableSessionOf(p.jobId).settlementBound, b.host.agent().retainsPaymentWork(p.jobId)], [408, walletSignatures, true, false],
    'claimed for this order, with no work saved');
  await b.host.restart();
  await recheck(b, p);
  assertReceiptHeld(b, p);
});

test('a job delivered late gives its units back once, also when its seller stopped right after the delivery', async (t) => {
  const w = await paidAndRecorded(t), { b, p } = w;
  w.minute(31);
  w.nodeAnswers();
  // The seller's own recovery delivers and answers nobody: the state of a seller that stopped right after the delivery.
  await b.host.agent().resume({ jobId: p.jobId });
  assert.deepEqual([effectsOf(b, p).deliverable, placeOf(b, p.jobId).units], [1, 'live']);
  await b.host.restart();
  const effects = effectsOf(b, p);
  await recheck(b, p);
  assertReceiptHeld(b, p);
  assert.deepEqual([effectsOf(b, p), placeOf(b, p.jobId).units], [effects, 'released']);
  await recheck(b, p);
  assertLateDelivery(await askToEnd(b, savedReport(b)), 'asked once more');
  assert.equal(placeOf(b, p.jobId).units, 'released');
});

test('two late reports at once end in one delivery, and the second is told that the payment is in progress without a chain read', async (t) => {
  const w = await paidReportLost(t, { approved: 8, paid: 9, hold: true }), { b, p } = w, text = savedReport(b);
  w.minute(31);
  const held = w.hold(), first = ask(b, text);
  await whileHeld(held, first, async () => {
    const { counts } = b.native.node, reads = counts.transactionReads, second = await ask(b, text);
    assert.deepEqual([second.status, answerOf(second), typeof second.proof, counts.transactionReads], [200, IN_PROGRESS, 'string', reads]);
  });
  assert.equal((await first).status, 200);
  assertLateDelivery(await askToEnd(b, text));
  assert.deepEqual(effectsOf(b, p), ONE_OF_EACH);
  assertLateDelivery(await askToEnd(b, text), 'asked again');
  assert.deepEqual(effectsOf(b, p), ONE_OF_EACH);
});

test('a late report while the in-time payment still runs is told that it is in progress, and one delivery follows, also across a seller restart', async (t) => {
  const w = await committedPurchase(t), { b, p } = w;
  w.minute(9);
  await b.handOff(p);
  // The in-time payment waits after its evidence is signed and before it is sent.
  const sending = b.native.hold('walletBroadcast'), txHash = b.buyerPays(p), reported = p.call('reportWalletResult', { txHash });
  await whileHeld(sending, reported, async () => {
    w.minute(31);
    const late = await ask(b, savedReport(b));
    assert.deepEqual([late.status, answerOf(late)], [200, IN_PROGRESS], late.text);
  });
  await outcomeOf(() => reported);
  await b.host.restart();
  await recheck(b, p);
  assertReceiptHeld(b, p);
});

// ---- what a late report does not do ----

test('a payment included after the end is held for a person, and every way to pay the order again is refused, also after a restart of either side', async (t) => {
  const w = await committedPurchase(t), { b, p } = w, request = { operationId: p.id, token: p.token }, address = b.address;
  w.minute(20);
  const { challengeId, message } = await b.service.issueApprovalChallenge({ ...request, address }), signature = b.native.buyerKey.signWallet(message);
  await b.handOff(p);
  w.minute(31);
  await p.call('reportWalletResult', { txHash: b.buyerPays(p) });
  const asked = { listingId: 'TEST-listing', version: 1, seller: b.stored(p.id).terms.seller.claim };
  b.writeStore('UPDATE operations SET request_hash = ? WHERE id = ?', requestHashOf({ ...asked, wallet: address, protocol: OFFLINE_AGREEMENT_MODE }), p.id);
  const payAgain = {
    'a new approval question': [() => b.service.issueApprovalChallenge({ ...request, address }), 'invalid_state'],
    'an approval question asked before': [() => b.service.approve({ ...request, challengeId, signature }), 'invalid_state'],
    'a handoff': [() => b.service.prepareHandoff(request), 'invalid_state'],
    'the wallet\'s payment lane': [() => b.service.nativePaymentLane({ ...request, key: 'TEST-lane' }), 'native_payment_lane_held'],
    'a cancel': [() => b.service.cancel({ accountId: b.stored(p.id).accountId, operationId: p.id }), 'invalid_state'],
  };
  for (const [when, restart] of Object.entries(RESTARTS)) {
    await restart(b);
    for (const [way, [act, code]] of Object.entries(payAgain)) assert.equal(await outcomeOf(act), code, `${way}, ${when}`);
    const same = await b.service.prepare({ ...asked, accountId: b.stored(p.id).accountId, idempotencyKey: b.stored(p.id).idempotencyKey, walletAddress: address, protocol: OFFLINE_AGREEMENT_MODE });
    assert.deepEqual([same.created, same.operation.id], [false, p.id], `the same key, ${when}`);
    await recheck(b, p);
    assertHeldText(b, p, when);
    assert.deepEqual([b.stored(p.id).status, effectsOf(b, p)], ['settled_verified', { transfers: 1, evidenceSigned: 0, evidenceSent: 0, evidence: 0, deliverable: 0, deliveryEvidence: 0 }], when);
  }
});

test('a payment the seller withheld keeps its resume text until the session ends and then reads as paid and not confirmed, and a recheck sends nothing', async (t) => {
  const w = await committedPurchase(t, { world: { sendControl: { capabilities: withOwnKeyObject } } }), { b, p } = w;
  w.minute(3);
  await b.handOff(p);
  b.approval.script.push('refuse');
  await outcomeOf(() => p.call('reportWalletResult', { txHash: b.buyerPays(p) }));
  const { sellerSuspension } = protocolOf(b, p), kept = await b.withheldScope(p.jobId), sent = b.commandSends().length;
  assert.deepEqual([sellerSuspension.cause, typeof kept?.hash], ['explicit_resume_required', 'string']);
  for (const [at, text] of [[4, /resumeSuspensionId/], [9, /resumeSuspensionId/], [11, /^paid, delivery not confirmed yet; do not pay again \(/], [31, /^paid, delivery not confirmed yet; do not pay again \(/]]) {
    w.minute(at);
    await p.call('protocolRecheck');
    assert.match(viewOf(b, p).next, text, `minute ${at}`);
  }
  assert.equal(await outcomeOf(() => p.call('protocolRecheck', { resumeSuspensionId: sellerSuspension.id })), 'explicit_resume_unavailable');
  assert.deepEqual([b.commandSends().length, await b.withheldScope(p.jobId), effectsOf(b, p).deliverable], [sent, kept, 0]);
});

test('a lookup reads the saved suspension and a verified late report sends the withheld Deliverable once', async (t) => {
  const w = await committedPurchase(t, { world: { sendControl: { capabilities: withOwnKeyObject } } }), { b, p } = w;
  w.minute(3);
  await b.handOff(p);
  b.approval.script.push('refuse');
  b.gate(PAYMENTS, 'lose-answer');
  await outcomeOf(() => p.call('reportWalletResult', { txHash: b.buyerPays(p) }));
  const kept = await b.withheldScope(p.jobId);
  assert.deepEqual([typeof kept?.hash, protocolOf(b, p).sellerSuspension], ['string', undefined]);
  const before = paymentHeaders(b).length;
  w.minute(31);
  await recheck(b, p);
  // The lookup returns the seller's stored signed 503, so the buyer reports nothing again.
  assert.deepEqual([b.relayed(PAYMENTS).at(-1).host.status, paymentHeaders(b).slice(before).map((headers) => headers['x-dacs-replay-only'])], [503, ['1']]);
  assert.match(viewOf(b, p).next, /^paid, delivery not confirmed yet; do not pay again \(/);
  const report = savedReport(b), { script } = b.native.node;
  script.transferRead = () => null;
  try { assert.deepEqual(await ask(b, report), REFUSED); } finally { script.transferRead = null; }
  assert.deepEqual([await b.withheldScope(p.jobId), effectsOf(b, p).deliverable], [kept, 0]);
  const sent = await askToEnd(b, report);
  assert.deepEqual([sent.status, sent.peer, typeof sent.proof, answerOf(sent).delivery.status], [200, null, 'string', 'held']);
  assert.deepEqual([await b.withheldScope(p.jobId), effectsOf(b, p).deliverable], [null, 1]);
  for (let turn = 0; turn < 2; turn++) assert.equal(answerOf(await askToEnd(b, report)).delivery.status, 'delivery-ready');
  assert.deepEqual(b.approval.prepared, [{ txHash: kept.hash }, { txHash: kept.hash }]);
  assert.deepEqual(effectsOf(b, p), { ...ONE_OF_EACH, deliveryEvidence: 0 });
});

// ---- the order's place at the seller ----

test('an order delivered in time and closed by the clean-up is still read back at minute 90, by a lookup alone', async (t) => {
  const w = await committedPurchase(t, { ownReader: true }), { b, p } = w;
  w.minute(3);
  await b.handOff(p);
  b.gate(PAYMENTS, 'lose-answer');
  await outcomeOf(() => p.call('reportWalletResult', { txHash: b.buyerPays(p) }));
  assert.deepEqual([effectsOf(b, p), protocolOf(b, p).delivery ?? null], [ONE_OF_EACH, null], 'delivered, and unknown to the buyer');
  w.ended.add(p.jobId);
  w.minute(90);
  await w.cleanUp();
  assert.deepEqual(placeOf(b, p.jobId), { units: 'released', retired: 1, details: true });
  const before = paymentHeaders(b).length;
  await recheck(b, p);
  assertReceiptHeld(b, p);
  assert.deepEqual(paymentHeaders(b).slice(before).map((headers) => headers['x-dacs-replay-only']), ['1']);
});

for (const ownReader of [false, true]) {
  test(`at a limit of one job a late report is still delivered, and the next buyer is refused while the order keeps its place${ownReader ? ', even when the host names it ended' : ''}`, async (t) => {
    const w = await paidReportLost(t, { approved: 8, paid: 9, ownReader, maxJobs: 1 }), { b, p } = w;
    if (ownReader) w.ended.add(p.jobId);
    w.minute(ownReader ? 90 : 31);
    await w.cleanUp();
    // The buyer's context step is over once the seller has refused it the place.
    b.changeNext(CONTEXT, (answer) => { b.advanceBoth(SELLER_REQUEST_POLICY[CONTEXT].timeoutMs); return answer; });
    const askedFrom = b.host.asked.length;
    assert.equal(await outcomeOf(w.purchaseAgain), 'seller_command_answer_invalid');
    assert.deepEqual(b.host.asked.slice(askedFrom).map(({ request, status, answer }) => [request.route, status, answer.error]), [[CONTEXT_CHALLENGE, 200, undefined], [CONTEXT, 503, 'peer_job_capacity']], 'the challenge takes no place and the seller has no place for the context');
    assert.equal(described(b.relayed(CONTEXT).at(-1)), 'unsigned 503 operation_uncertain', 'the place can become free, so the seller does not sign that refusal');
    await recheck(b, p);
    assertReceiptHeld(b, p);
  });
}

// ---- the start of a payment ----

test('a payment starts with seven minutes left before the end, and with one millisecond less it does not', async (t) => {
  const w = await committedPurchase(t), { b, p: earlier } = w, later = await w.purchaseAgain();
  // The least of the purchase's four ends.
  const endOf = (p) => Math.min(...[b.stored(p.id).terms.approvalExpiresAt, b.stored(p.id).expiresAt].map(Date.parse), protocolOf(b, p).sessionBegin.scope.expiresAt, protocolOf(b, p).sessionDelegation.payload.expiresAt);
  const leave = (p, ms) => b.advanceBoth(endOf(p) - ms - b.now());
  assert.equal(PAYMENT_START_MIN_LEFT_MS, 7 * MINUTE);
  leave(earlier, 7 * MINUTE - 1);
  assert.equal(await outcomeOf(() => b.handOff(earlier)), 'payment_time_too_short');
  assert.deepEqual([b.stored(earlier.id).status, b.coordinates(earlier.id) ?? null], ['awaiting_approval', null]);
  leave(later, 7 * MINUTE);
  await b.handOff(later);
  assert.deepEqual([b.stored(later.id).status, b.commandSends(PAYMENTS).length], ['payment_handoff', 0]);
});

for (const [name, restart] of Object.entries(RESTARTS)) {
  test(`a paid order closed at minute 9 delivers once at minute 10, ${name}`, async (t) => {
    // Start the ten-minute challenge a second into the purchase so the report uses the live capability.
    const w = await paidReportLost(t, { approved: 7, paid: 8, ownReader: true, beginAfterMs: 1000 });
    const { b, p } = w;
    w.minute(9);
    w.ended.add(p.jobId);
    await w.cleanUp();
    assert.equal(b.native.closure(p), 'finalised');
    assert.deepEqual(placeOf(b, p.jobId), { units: 'live', retired: 0, details: true });
    await restart(b);
    w.minute(10);
    assert.ok(b.now() < protocolOf(b, p).sessionCommandCapability.expiresAt);
    const signed = b.host.counts.delegatedSignatures;
    await recheck(b, p);
    assertReceiptHeld(b, p);
    assert.equal(placeOf(b, p.jobId).units, 'released');
    assert.ok(b.host.counts.delegatedSignatures > signed);
    await recheck(b, p);
    assertReceiptHeld(b, p);
  });
}

async function healthOf(b) {
  const { fetchAsHost } = await import('../../dacs-seller/test/helpers/listener-host.mjs');
  const get = fetchAsHost({ authority: new URL(b.native.listing.seller.publicEndpoint).host });
  return () => get(b.native.host().url + '/health');
}

for (const at of [9, 31]) {
  test(`a buyer reports at minute ${at} and reads one delivery alongside the full general allowance`, async (t) => {
    const { b, p, minute } = await paidReportLost(t, { approved: 8, paid: 9 });
    if (at === 31) {
      await b.host.restart();
      minute(at);
    } else b.advanceBoth(REASK_GAP_MS);
    const health = await healthOf(b);
    let status;
    for (let n = 0; n <= 120 && status !== 429; n++) {
      ({ status } = await health());
      assert.ok(status === 200 || status === 429);
    }
    assert.equal(status, 429);
    await recheck(b, p);
    assertReceiptHeld(b, p);
    if (at === 31) assertLateDelivery(await askToEnd(b, savedReport(b)));
    assert.equal((await health()).status, 429);
  });
}

test('a recorded payment reaches delivery alongside eight public requests after restart and approval expiry', async (t) => {
  const { b, p, minute, nodeAnswers } = await paidAndRecorded(t);
  const seams = globalThis[Symbol.for('TEST-host-seams')], optionsOf = seams.testHandlerOptions;
  const full = Promise.withResolvers(), resume = Promise.withResolvers();
  let active = 0;
  t.mock.method(seams, 'testHandlerOptions', (...args) => {
    const options = optionsOf(...args), routes = options.publicRoutes;
    return { ...options, publicRoutes: { ...routes, answer: async (path) => {
      if (path === '/health' && active < 8) {
        if (++active === 8) full.resolve();
        await resume.promise;
      }
      return routes.answer(path);
    } } };
  });
  await b.host.restart();
  minute(31);
  nodeAnswers();
  const health = await healthOf(b);
  const requests = Array.from({ length: 8 }, health);
  try {
    await Promise.race([full.promise, ...requests.map(async (request) => assert.fail('early response ' + (await request).status))]);
    assert.equal((await health()).status, 429);
    await recheck(b, p);
    assertReceiptHeld(b, p);
    assertLateDelivery(await askToEnd(b, savedReport(b)));
  } finally {
    resume.resolve();
    await Promise.all(requests);
  }
});

for (const restart of [false, true]) for (const signed of [false, true]) {
  test(`an in-time payment first reported after approval reaches delivery alongside eight general requests (signed neighbours=${signed}, restart=${restart})`, async (t) => {
    const full = Promise.withResolvers(), resume = Promise.withResolvers(), others = new Map();
    let active = 0, holding = false, installed = false;
    const wait = () => {
      if (++active === 8 + 6 * others.size) full.resolve();
      return resume.promise;
    };
    const capabilities = (built) => {
      if (installed) return built;
      installed = true;
      const seams = globalThis[Symbol.for('TEST-host-seams')], optionsOf = seams.testHandlerOptions;
      t.mock.method(seams, 'testHandlerOptions', (...args) => {
        const options = optionsOf(...args), routes = options.publicRoutes, commands = options.delegatedCommands;
        return { ...options, publicRoutes: { ...routes, answer: async (path) => {
          if (holding && path === '/health') await wait();
          return routes.answer(path);
        } }, delegatedCommands: { ...commands, command: async (input) => {
          if (holding && others.has(input.body.scope.jobId)) {
            assert.equal(options.sessionRoutes.jobOf(input.rawBody, COMMANDS).stage, 'signed');
            await wait();
            throw new Error('TEST held command complete');
          }
          return commands.command(input);
        } } };
      });
      return built;
    };
    const { b, p, minute, purchaseAgain } = await paidReportLost(t, { approved: 8, paid: 9, world: { paidHost: { capabilities } } });
    minute(31);
    if (signed) {
      for (let i = 0; i < 3; i++) {
        const other = await purchaseAgain({ earlier: p });
        const { body } = b.sent(COMMANDS).findLast((request) => JSON.parse(request.body.toString()).scope.jobId === other.jobId);
        others.set(other.jobId, body.toString());
      }
      assert.equal(others.size, 3);
    }
    if (restart) await b.host.restart();
    const health = await healthOf(b);
    holding = true;
    const requests = Array.from({ length: 8 }, health);
    for (const body of others.values()) for (let i = 0; i < 6; i++) requests.push(ask(b, body));
    try {
      await Promise.race([full.promise, ...requests.map(async (request) => assert.fail('early response ' + (await request).status))]);
      holding = false;
      assert.equal((await health()).status, 429);
      for (const body of others.values()) assert.equal((await ask(b, body)).status, 429);
      assert.equal(b.host.agent().holdsRecordedPayment(p.jobId), false);
      await recheck(b, p);
      assertReceiptHeld(b, p);
      assertLateDelivery(await askToEnd(b, savedReport(b)));
      assert.deepEqual(effectsOf(b, p), ONE_OF_EACH);
    } finally {
      resume.resolve();
      await Promise.all(requests);
    }
  });
}

// The buyer keeps the command bytes under the same ID as the seller's signed request.
function savedCommands(b, p) {
  const { delegatedSignatures, responseSignatures } = b.host.counts;
  return {
    buyer: Object.entries(protocolOf(b, p).delegatedCommandHandoffs).map(([id, entry]) => [id, entry.bodyB64]),
    seller: b.sellerCommandRows().filter(row => row.jobId === p.jobId).map(row => [row.requestId, row.bodyHash, row.nonce, row.pointer]),
    signatures: [b.signatures(), b.approvalSignatures(), delegatedSignatures, responseSignatures],
  };
}

const cancel = (b, p) => b.service.cancel({ accountId: b.stored(p.id).accountId, operationId: p.id });
const ends = (b, p) => b.events(p.id).map(event => event.type).filter(type => type === 'cancelled' || type === 'expired');

async function cancelUnpaidProposal(t, restart) {
  // Drive the host's own cleanup on the shared clock, with its default session reader.
  const { setInterval } = globalThis;
  let sweep;
  t.mock.method(globalThis, 'setInterval', (callback, ms, ...args) => {
    if (ms === MINUTE) sweep = callback;
    return setInterval(callback, ms, ...args);
  });
  const b = await delegatedBuyerWorld(t, { paid: true, sessionLifetimeMs: APPROVAL_MINUTES * MINUTE,
    paidHost: { deadlineSecAfterCommit: 3600, capabilities: built => ({ ...built, maxJobs: 1 }) } });
  const { p, signature } = await plannedPaidPurchase(b), { proposals } = DACS_SELLER_HTTP_PATHS;
  const { counts } = b.host, { responseSignatures, delegatedSignatures } = counts;
  b.gate(proposals, 'lose-answer');
  await p.call('agreementSubmit', signature);

  const entries = entriesOn(b, p, proposals), rows = b.sellerCommandRows().filter(r => r.route === proposals);
  assert.equal(rows.length, 1);
  const [row] = rows;
  assert.deepEqual(entries.map(([id, entry]) => [id, entry.stage]), [[row.requestId, 'pending']]);
  assert.deepEqual([row.state, row.status, counts.baseCalls.receiveProposal], ['completed', 200, 1]);
  // One Agreement state read and one proposal.
  assert.deepEqual([counts.delegatedSignatures - delegatedSignatures, counts.responseSignatures - responseSignatures], [2, 2]);
  assert.deepEqual(b.commandSends(proposals), [{ route: proposals, requestId: row.requestId }]);
  const { host } = b.relayed(proposals)[0];
  assert.deepEqual([host.body.toString(), host.headers['x-dacs-seller-peer']], [row.text, row.peerHeader]);
  const verified = await verifyWireResponse(JSON.parse(row.envelope).payload, { binding: b.admission.binding, local: b.admission.currentLocal(),
    header: row.peerHeader, status: row.status, body: host.body, now: b.now() });

  assert.deepEqual([verified.body.request.requestId, verified.body.result.answer.disposition], [row.requestId, 'complete']);
  const saved = savedCommands(b, p), sent = b.commandSends(), protocol = protocolOf(b, p);
  const deadline = b.host.agent().retainedAgreementDeadline(p.jobId);
  assert.equal(deadline, protocol.planned.draft.terms.deadline);
  assert.ok(b.now() < protocol.sessionCommandCapability.expiresAt);
  b.advanceBoth(protocol.sessionBegin.scope.expiresAt - b.now());
  // The seller has signed and stored the answer. The buyer still holds the pending request.
  if (restart) await b.host.restart();
  assert.deepEqual(savedCommands(b, p), saved);
  assert.deepEqual(b.sellerCommandRows().filter(r => r.route === proposals), rows);
  assert.ok(protocol.sessionCommandCapability.expiresAt <= b.now() && b.now() < Date.parse(b.stored(p.id).expiresAt));
  await p.call('protocolRecheck');
  assert.equal(b.stored(p.id).status, 'agreement_pending');
  assert.equal((await cancel(b, p)).cancelled, true);
  await assert.rejects(cancel(b, p), { code: 'invalid_state' });
  await p.call('protocolRecheck');
  await sweep();
  assert.deepEqual([b.native.closure(p), placeOf(b, p.jobId)], [null, { units: 'live', retired: 0, details: true }]);

  assert.equal(b.host.agent().retainsCommitmentWork(p.jobId), false);
  assert.equal(b.host.agent().retainsPaymentWork(p.jobId), false);
  assert.ok(Number.isSafeInteger(deadline) && deadline > b.now());
  b.advanceBoth(Math.max(deadline - b.now(), 60 * MINUTE));
  await sweep();
  await sweep();
  assert.deepEqual([b.native.closure(p), placeOf(b, p.jobId)], ['aborted-by-self', { units: 'released', retired: 1, details: false }]);
  assert.deepEqual([b.stored(p.id).status, ends(b, p)], ['cancelled', ['cancelled']]);
  assert.equal(protocolOf(b, p).signatures.agreement, signature.agreementSignature);
  assert.equal(b.events(p.id).filter(event => event.type === 'protocol_agreement_signed').length, 1);
  assert.deepEqual([b.commandSends(), savedCommands(b, p)], [sent, saved]);
  assert.deepEqual([b.approvalSignatures(), counts.buyerTransfers, b.commandSends(PAYMENTS), b.coordinates(p.id) ?? null], [0, 0, [], null]);
  assert.deepEqual([b.native.createsAt(fixedPriceAgreementLogicalAddress(p.jobId)), b.native.createsAt(finalityCommitmentAddress(p.jobId))], [0, 0]);
  assert.notEqual((await plannedPaidPurchase(b)).p.jobId, p.jobId);
}

async function deliverRecordedPayment(t, restart) {
  const { b, p, txHash, minute, cleanUp, nodeAnswers } = await paidAndRecorded(t);
  const saved = savedCommands(b, p), bytes = savedReport(b), report = JSON.parse(bytes), sent = b.commandSends(PAYMENTS).length;
  assert.equal(report.body.payload.txHash, txHash);
  assert.ok(saved.buyer.some(([id]) => id === report.requestId));
  assert.ok(saved.seller.some(([id, hash]) => id === report.requestId && hash === report.bodyHash));
  assert.ok(b.now() < protocolOf(b, p).sessionCommandCapability.expiresAt);
  minute(90);
  // Reopen the seller while the payment is recorded and its evidence still cannot be read.
  if (restart) await b.host.restart();
  assert.deepEqual(savedCommands(b, p), saved);
  assert.ok(protocolOf(b, p).sessionBegin.scope.expiresAt <= b.now());
  await assert.rejects(cancel(b, p), { code: 'invalid_state' });
  await cleanUp();
  assert.deepEqual([b.stored(p.id).status, b.coordinates(p.id).reportedTxHash, ends(b, p)], ['settled_verified', txHash, []]);
  assert.equal(b.host.agent().retainsPaymentClaim(p.jobId, report.body.payload), true);
  assert.deepEqual([b.native.closure(p), placeOf(b, p.jobId)], [null, { units: 'live', retired: 0, details: true }]);
  assert.deepEqual([effectsOf(b, p).transfers, effectsOf(b, p).deliverable], [1, 0]);
  assert.deepEqual(savedCommands(b, p), saved);

  nodeAnswers();
  await recheck(b, p);
  assertReceiptHeld(b, p);
  const again = b.commandSends(PAYMENTS).slice(sent);
  assert.ok(again.length > 0);
  for (const [index, { requestId }] of again.entries()) {
    assert.equal(requestId, report.requestId);
    assert.equal(savedReport(b, index + 1), bytes);
  }
  await assert.rejects(cancel(b, p), { code: 'invalid_state' });
  await recheck(b, p);
  assertReceiptHeld(b, p);
  assert.equal(b.commandSends(PAYMENTS).length, sent + again.length);
  assert.deepEqual([b.approvalSignatures(), ends(b, p), savedCommands(b, p)], [1, [], saved]);
  assert.equal(placeOf(b, p.jobId).units, 'released');
}

for (const restart of [false, true]) {
  const when = restart ? ' across a seller restart' : '';
  test(`an unpaid purchase keeps one signed proposal and returns its place after cancellation and the Agreement deadline${when}`, t => cancelUnpaidProposal(t, restart));
  test(`a recorded payment keeps its place through session expiry and a cancellation request until delivery${when}`, t => deliverRecordedPayment(t, restart));
}
