// After the seller's unsigned undecided answer to a commitment, a payment or an Agreement context command the buyer waits before it asks
// again. The wait only delays the next ask: the answer proves nothing, so it changes no state, ends nothing and is never saved as an answer
// or a refusal.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { finalityCommitmentAddress, fixedPriceAgreementLogicalAddress } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_HEADER, DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';

await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { delegatedBuyerWorld } = await import('./helpers/delegated-buyer-world.mjs');
const { approvedPaidPurchase, assertReceiptHeld, assertUndecidedAnswer, entriesOn, paymentHeaders, plannedPaidPurchase, protocolOf, sentOn } = await import('./helpers/paid-receipt-steps.mjs');
const { storedWorld } = await import('./helpers/stored-request-fixture.mjs');
const { createSellerSessionCommandClient } = await import('../src/dacs/seller-session-command-client.mjs');
const { commandExpectation, delegatedCommandBody, savedCommandBody, REASK_GAP_MS } = await import('../src/dacs/delegated-commands.mjs');
const { sessionRequestKey } = await import('../src/dacs/seller-session-records.mjs');

const { DEM_DELIVERY_CONTEXT_SOURCE } = await import('../src/dacs/dem-delivery-context-consumer.mjs');
const { SELLER_DELEGATION_SAFETY_MARGIN_MS, sellerSessionEnd } = await import('../src/dacs/protocol-purchases.mjs');
const { SELLER_REQUEST_POLICY } = await import('../src/dacs/seller-http.mjs');
const { ACTIONABLE } = await import('../src/purchases.mjs');
const { expectedPurchaseChargeOs } = await import('../src/public-admission.mjs');

const { contextChallenge: CHALLENGE, context: CONTEXT, commitments: COMMITMENTS, payments: PAYMENTS, state: STATE } = DACS_SELLER_HTTP_PATHS;
/** How long before the seller's session capability the approval ends in its own case. */
const EARLIER_MS = 2 * 60 * 1000;

/** An unsigned answer in place of the seller's own, by default in the form of its undecided one. */
const unsigned = (body = { error: 'operation_uncertain', message: 'TEST the outcome is not known yet' }, status = 503) => () => (
  { status, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(body)) });
/** The ID of each command sent on `route`, in order. */
const idsOn = (b, route) => b.commandSends(route).map(({ requestId }) => requestId);
/**
 * Everything signed, written or paid so far: the wallet's signatures, the seller session key's (each Agreement state read of a recheck
 * takes one of its own, which is left out), the job's Agreement and commitment writes, and the transfers.
 */
const effectsOf = (b, p) => ({ wallet: b.signatures(), sessionKey: b.host.counts.delegatedSignatures - b.commandSends(STATE).length,
  agreements: b.native.createsAt(fixedPriceAgreementLogicalAddress(p.jobId)), commitments: b.native.createsAt(finalityCommitmentAddress(p.jobId)), transfers: b.host.counts.buyerTransfers });
/** What the buyer's own wallet signed and paid, and what was written: `effectsOf` without the seller's session key. */
const paidAndWritten = (b, p) => ({ ...effectsOf(b, p), sessionKey: undefined });
const recordOf = (b, p, requestId) => protocolOf(b, p).sellerRequests[sessionRequestKey(requestId)];
/** Rechecks `p` once the clock stands `ms` after the latest send on `route`. */
const recheckAt = (b, p, ms, route = COMMITMENTS) => {
  b.advanceBoth(recordOf(b, p, idsOn(b, route).at(-1)).sentAt + ms - b.now());
  return p.call('protocolRecheck');
};

/** A planned purchase whose Agreement the seller cannot find while the first commitment command runs, so that its own answer is undecided. */
async function undecidedCommitment(t, options = {}) {
  const b = await delegatedBuyerWorld(t, { paid: true, connectionWaitFactor: 8, ...options }), { p, signature } = await plannedPaidPurchase(b), { agreementReads } = b.native;
  agreementReads.hide = (address) => address === fixedPriceAgreementLogicalAddress(p.jobId) && b.commandSends(COMMITMENTS).length > 0 && b.relayed(COMMITMENTS).length === 0;
  await p.call('agreementSubmit', signature);
  agreementReads.hide = null;
  assertUndecidedAnswer(b, p, COMMITMENTS, /^422 agreement_not_anchored$/);
  assert.equal(b.commandSends(COMMITMENTS).length, 1, 'one command was sent');
  return { b, p, id: idsOn(b, COMMITMENTS)[0] };
}

test('a commitment with an undecided answer is asked again only after the gap, with the same ID and bytes, and nothing is signed anew', async (t) => {
  const { b, p, id } = await undecidedCommitment(t), before = effectsOf(b, p), row = b.stored(p.id), { undecided, ...record } = recordOf(b, p, id);
  assert.equal(undecided, true, 'the request record is marked');
  assert.deepEqual(Object.keys(record).sort(), ['attemptId', 'attempts', 'bodyB64', 'bodyHash', 'clearAttempts', 'lastClass', 'path', 'sentAt', 'stage'], 'and holds nothing else of the answer');
  assert.equal(record.lastClass, 'unknown', 'the request stays unanswered');
  await recheckAt(b, p, REASK_GAP_MS - 1);
  assert.equal(b.commandSends(COMMITMENTS).length, 1, 'inside the gap nothing is sent');
  assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage, effectsOf(b, p)], [row.status, row.state.protocol.stage, before], 'the purchase stays as it is');
  await recheckAt(b, p, REASK_GAP_MS);
  const [first, ...again] = sentOn(b, COMMITMENTS);
  assert.deepEqual(again, [first], 'the same request goes out once more, byte for byte');
  assert.deepEqual([b.stored(p.id).status, effectsOf(b, p)], [row.status, before], 'nothing is signed anew, written or paid for it');
  await recheckAt(b, p, REASK_GAP_MS);
  assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage], ['awaiting_approval', 'seller-committed'], 'the ask under a new ID gets the commitment');
  assert.deepEqual(paidAndWritten(b, p), { ...before, commitments: 1, sessionKey: undefined }, 'one commitment is written, and the wallet signs and pays nothing');
});

test('after three undecided answers in a row each next ask goes out one gap after the send before it, also across a restart', async (t) => {
  const { b, p, id } = await undecidedCommitment(t), before = paidAndWritten(b, p);
  for (const sends of [1, 2, 3]) {
    if (sends < 3) b.changeNext(COMMITMENTS, unsigned());
    b.restart();
    await recheckAt(b, p, REASK_GAP_MS - 1);
    assert.equal(b.commandSends(COMMITMENTS).length, sends, `inside gap ${sends} nothing is sent`);
    await recheckAt(b, p, REASK_GAP_MS);
    assert.equal(b.commandSends(COMMITMENTS).length, sends + 1, `after gap ${sends} one ask goes out`);
  }
  const [first, second, ...later] = idsOn(b, COMMITMENTS);
  assert.deepEqual([first, second, new Set([id, ...later]).size], [id, id, 3], 'the same ID goes first, then new ones');
  assert.ok(entriesOn(b, p, COMMITMENTS).slice(1).every(([, entry]) => entry.reaskOf === id), 'each new one names the first');
  assert.equal(protocolOf(b, p).stage, 'seller-committed', 'the fourth ask gets the commitment');
  assert.deepEqual(paidAndWritten(b, p), { ...before, commitments: 1 }, 'one commitment is written, and the wallet signs and pays nothing');
});

/** Ends the buyer's approval of `p` at `end`, on the row and in the approval kept with the session. */
function endApprovalAt(b, p, end) {
  const { sessionBegin } = protocolOf(b, p);
  b.writeStore('UPDATE operations SET expires_at = ? WHERE id = ?', new Date(end).toISOString(), p.id);
  b.seedProtocol(p.id, { sessionBegin: { ...sessionBegin, approvalSnapshot: { ...sessionBegin.approvalSnapshot, currentDeadline: end } } });
}
for (const name of ['session', 'approval']) {
  test(`near the end of the ${name} the ask after an undecided answer goes out at once`, async (t) => {
    // The purchase service reads the approval against the wall clock too, so both cases start at it.
    const startAt = Math.floor(Date.now() / 1000) * 1000, { b, p, id } = await undecidedCommitment(t, { paidHost: { nativeOptions: { startAt } } });
    const { sessionCommandCapability: { expiresAt }, sessionBegin: { scope } } = protocolOf(b, p), end = name === 'session' ? expiresAt : expiresAt - EARLIER_MS;
    if (name === 'approval') endApprovalAt(b, p, end);
    assert.equal(end, Math.min(Date.parse(b.stored(p.id).expiresAt), expiresAt, scope.expiresAt), `the ${name} ends first`);
    b.changeNext(COMMITMENTS, unsigned());
    b.advanceBoth(end - REASK_GAP_MS - b.now());
    await p.call('protocolRecheck');
    const sent = idsOn(b, COMMITMENTS);
    assert.deepEqual([sent.slice(0, 2), sent.length, sent[2] === id], [[id, id], 3, false], 'the resend and the ask under a new ID go out in one call');
  });
}

test('a lost answer after an undecided one is asked for again at once, and a send with no saved time or a later one holds nothing back', async (t) => {
  const { b, p, id } = await undecidedCommitment(t), key = sessionRequestKey(id);
  b.gate(COMMITMENTS, 'lose-answer');
  await recheckAt(b, p, REASK_GAP_MS);
  assert.equal(b.commandSends(COMMITMENTS).length, 2, 'the answer to the second ask is lost');
  b.gate(COMMITMENTS, 'lose-answer');
  await p.call('protocolRecheck');
  assert.equal(b.commandSends(COMMITMENTS).length, 3, 'it is asked for again at once');
  for (const [name, sentAt] of [['no saved time', undefined], ['a later time', b.now() + 1]]) {
    const { sellerRequests } = protocolOf(b, p), sends = b.commandSends(COMMITMENTS).length;
    b.seedProtocol(p.id, { sellerRequests: { ...sellerRequests, [key]: { ...sellerRequests[key], undecided: true, sentAt } } });
    b.gate(COMMITMENTS, 'lose-answer');
    await p.call('protocolRecheck');
    assert.equal(b.commandSends(COMMITMENTS).length, sends + 1, `${name} holds nothing back`);
  }
  const sends = b.commandSends(COMMITMENTS).length;
  await p.call('protocolRecheck');
  assert.deepEqual([b.commandSends(COMMITMENTS).length, protocolOf(b, p).stage], [sends + 1, 'seller-committed'], 'the lost answer is asked for at once');
});

test('a payment with an undecided answer is asked about again only after the gap, and nothing is signed, written or paid twice', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true, connectionWaitFactor: 8 }), p = await approvedPaidPurchase(b);
  // An unsigned answer in any other form holds nothing back: each recheck asks at once.
  const others = [[{ error: 'seller_stopped', message: 'TEST' }], [undefined, 500], [{ error: 'operation_uncertain', message: 'TEST', result: {} }], [{ error: 'operation_uncertain', message: 1 }]];
  b.changeNext(PAYMENTS, unsigned(...others[0]));
  await p.call('reportWalletResult', { txHash: b.buyerPays(p) });
  const reportTime = recordOf(b, p, idsOn(b, PAYMENTS)[0]).sentAt;
  for (const [index, other] of [...others.slice(1), []].entries()) {
    assert.deepEqual([b.commandSends(PAYMENTS).length, recordOf(b, p, idsOn(b, PAYMENTS).at(-1)).undecided], [index + 1, undefined], `form ${index + 1} leaves no mark`);
    b.changeNext(PAYMENTS, unsigned(...other));
    b.advanceBoth(1);
    await p.call('protocolRecheck');
  }
  const [[first]] = entriesOn(b, p), [last, { stage, refusal, answer }] = entriesOn(b, p).at(-1), before = paidAndWritten(b, p);
  assert.deepEqual([stage, refusal, answer, recordOf(b, p, last).undecided], ['pending', undefined, undefined, undefined], 'the request stays open and nothing is saved as its answer');
  assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage], ['settled_verified', 'payment-observed'], 'the payment stands');
  assert.equal(paymentHeaders(b).at(-1)['x-dacs-replay-only'], '1');
  assert.equal(recordOf(b, p, last).sentAt, reportTime);

  // At the report's deadline the lookup and the identical report each receive an unsigned answer.
  b.changeNext(PAYMENTS, () => {
    b.changeNext(PAYMENTS, unsigned());
    return unsigned()();
  });
  const prior = b.commandSends(PAYMENTS).length;
  await recheckAt(b, p, REASK_GAP_MS, PAYMENTS);
  assert.deepEqual(paymentHeaders(b).slice(prior).map(headers => headers['x-dacs-replay-only']), ['1', undefined]);
  assert.deepEqual(idsOn(b, PAYMENTS).slice(prior), [last, last]);
  const report = recordOf(b, p, last);
  assert.deepEqual([report.sentAt, report.undecided], [reportTime + REASK_GAP_MS, true]);

  const sends = b.commandSends(PAYMENTS).length;
  await recheckAt(b, p, REASK_GAP_MS - 1, PAYMENTS);
  assert.equal(b.commandSends(PAYMENTS).length, sends, 'inside the gap nothing is sent');
  await recheckAt(b, p, REASK_GAP_MS, PAYMENTS);
  assert.equal(b.commandSends(PAYMENTS).length, sends + 1, 'after the gap one report is sent');
  assert.equal(paymentHeaders(b).at(-1)['x-dacs-replay-only'], undefined);
  assert.ok(entriesOn(b, p).slice(1).every(([, { reaskOf }]) => reaskOf === first), 'under a new ID that names the first');
  assertReceiptHeld(b, p);
  assert.deepEqual(paidAndWritten(b, p), before, 'the wallet signs nothing and one transfer stays one');
});

test('an undecided payment answer keeps its full wait across the end of the session', async (t) => {
  const startAt = Math.floor(Date.now() / 1000) * 1000;
  // The seller can finish its writes before the answer reaches the buyer. Keep block times off the wait clock.
  const b = await delegatedBuyerWorld(t, { paid: true, ownClocks: true, connectionWaitFactor: 8, paidHost: { nativeOptions: { startAt } } }), p = await approvedPaidPurchase(b), txHash = b.buyerPays(p);
  const end = sellerSessionEnd(protocolOf(b, p));
  b.advanceBoth(end - 2_000 - b.now());
  b.changeNext(PAYMENTS, unsigned());
  await p.call('reportWalletResult', { txHash });
  const [id] = idsOn(b, PAYMENTS), before = paidAndWritten(b, p);
  assert.deepEqual([b.commandSends(PAYMENTS).length, recordOf(b, p, id).undecided, recordOf(b, p, id).sentAt], [1, true, end - 2_000]);
  b.advanceBoth(2_500);
  b.restart();
  assert.equal(b.now() - recordOf(b, p, id).sentAt, 2_500);
  await p.call('protocolRecheck');
  assert.equal(b.commandSends(PAYMENTS).length, 1);
  b.advanceBoth(REASK_GAP_MS - 2_500);
  assert.equal(b.now() - recordOf(b, p, id).sentAt, 5_000);
  await p.call('protocolRecheck');
  assert.ok(b.commandSends(PAYMENTS).length > 1);
  assert.deepEqual(idsOn(b, PAYMENTS), [id, id]);
  const [report, lookup] = sentOn(b, PAYMENTS);
  assert.equal(lookup, report);
  assert.deepEqual(paymentHeaders(b).map(headers => headers['x-dacs-replay-only']), [undefined, '1']);
  assertReceiptHeld(b, p);
  assert.deepEqual(paidAndWritten(b, p), before, 'the wallet signs nothing and one transfer stays one');
});

test('an unsigned payment answer leaves delivery open and only signed state supplies the resume pointer', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true, connectionWaitFactor: 8, sendControl: true }), p = await approvedPaidPurchase(b);
  b.approval.script.push('refuse');
  const signatures = b.signatures();
  await p.call('reportWalletResult', { txHash: b.buyerPays(p) });
  assertUndecidedAnswer(b, p, PAYMENTS, /^503 seller_stopped$/);
  const protocol = protocolOf(b, p), [[id, entry]] = entriesOn(b, p);
  assert.deepEqual([b.stored(p.id).status, protocol.stage, protocol.sellerSuspension, entry.explicitResumeScope],
    ['settled_verified', 'payment-observed', undefined, undefined]);
  assert.match(protocol.attempts.at(-1).reason, /^paid, delivery not confirmed yet; do not pay again/);
  const { host } = b.relayed(PAYMENTS).at(-1);
  assert.deepEqual([host.headers['x-dacs-derived-request'], recordOf(b, p, id).undecided], [undefined, true]);
  assert.doesNotMatch(host.body.toString('utf8'), /resumeHint|operationId|explicit_resume_required/);
  assert.deepEqual([b.host.counts.buyerTransfers, b.native.createsAt(`dacs4:deliverable:${p.jobId}`)], [1, 0]);

  // The buyer makes two explicit commands over the same connector, keeping their request records separately.
  const store = await storedWorld(t), requestRecords = store.records(), { seller } = b.native.listing;
  const client = createSellerSessionCommandClient({ endpoint: seller.publicEndpoint, seller: seller.identity.presentedBy, connector: b.connector,
    requestRecords, admission: b.admission, assertNotStopped: requestRecords.assertNotStopped, now: b.now });
  const command = (requestId, route, payload, explicitResumeScope) => {
    const body = delegatedCommandBody(protocol, requestId, route, payload);
    return client.command({ body, expected: commandExpectation(protocol, body), explicitResumeScope });
  };
  const read = await command('TEST-read-payment', STATE, { transportIdentity: protocol.agreementTransportIdentity });
  assert.equal(read.status, 200);
  const { path, ...scope } = JSON.parse(Buffer.from(read.bodyBytes).toString('utf8')).result.answer.resumeHint;
  read.finish();
  assert.equal(path, PAYMENTS);
  assert.deepEqual(scope, await b.withheldScope(p.jobId));
  const resumed = await command('TEST-resume-payment', PAYMENTS, savedCommandBody(entry).body.payload, scope);
  assert.equal(resumed.status, 200);
  resumed.finish();
  assert.deepEqual(b.native.node.applied.filter((item) => item.artifactKind === 'Deliverable').map((item) => item.hash), [scope.hash]);
  assert.deepEqual([b.signatures(), b.host.counts.buyerTransfers], [signatures, 1]);
});

/** `effectsOf` with the identity records the seller wrote as well. */
const allEffects = (b, p) => ({ ...effectsOf(b, p), identities: b.native.retain().admission.made });
/** A purchase paid and delivered in a new world, which `prepare(b)` may change before the buyer's first step. */
async function deliveredPurchase(t, prepare = () => {}) {
  const b = await delegatedBuyerWorld(t, { paid: true, connectionWaitFactor: 8 });
  prepare(b);
  const p = await approvedPaidPurchase(b);
  await p.call('reportWalletResult', { txHash: b.buyerPays(p) });
  assertReceiptHeld(b, p);
  return { b, p };
}

test('a context command with an undecided answer goes out again after the gap with the same ID and bytes, and the purchase goes on to its end', async (t) => {
  const answeredAt = new Map([CHALLENGE, CONTEXT].map((route) => [route, []]));
  const note = (route, answer) => { answeredAt.get(route).push(process.hrtime.bigint()); return answer; };
  const { b, p } = await deliveredPurchase(t, (world) => {
    for (const route of answeredAt.keys()) world.changeNext(route, () => { world.changeNext(route, (answer) => note(route, answer)); return note(route, unsigned()()); });
  });
  for (const [route, [first, second]] of answeredAt) {
    const [sent, ...again] = sentOn(b, route);
    assert.deepEqual(again, [sent], `${route} goes out once more, byte for byte`);
    assert.ok(second - first >= BigInt(REASK_GAP_MS) * 1_000_000n, `${route} waits for the gap`);
  }
  const plain = await deliveredPurchase(t);
  assert.deepEqual(allEffects(b, p), allEffects(plain.b, plain.p), 'every signature, write and transfer is made as often as without the undecided answers');
  assert.deepEqual({ ...allEffects(b, p), wallet: null, sessionKey: null }, { wallet: null, sessionKey: null, identities: 2, agreements: 1, commitments: 1, transfers: 1 }, 'and each write and the transfer once');
});

/** How long the buyer's context step takes at most. */
const CONTEXT_STEP_MS = SELLER_REQUEST_POLICY[CONTEXT].timeoutMs;
/** A purchase whose next buyer step is the Agreement context; `ask()` makes that step and resolves with the code it rejects with. */
async function contextStep(t, paidHost = {}) {
  const b = await delegatedBuyerWorld(t, { paid: true, connectionWaitFactor: 8, paidHost }), p = b.purchase({ agreementContext: DEM_DELIVERY_CONTEXT_SOURCE });
  const begin = await p.call('agreementBeginRequest', { address: b.address });
  await p.call('agreementBeginAccept', { buyerProofSignature: b.walletSign(begin.message) });
  const identity = await p.call('agreementIdentity', { address: b.address });
  const delegation = await p.call('agreementDelegation', { delegationSignature: b.walletSign(identity.delegation.message) });
  await p.call('agreementIdentityAccept', { presentationSignature: b.walletSign(delegation.message) });
  return { b, p, ask: () => p.call('agreementContextAccept').then(() => 'accepted', ({ code }) => code) };
}

/** The seller's saved admission of the context job of `p`. */
function admissionOf(b, p) {
  const db = new DatabaseSync(join(b.native.dataDirectory, 'transport', 'transport.sqlite'), { readonly: true });
  try { return JSON.parse(db.prepare('SELECT record FROM kit_context_admissions WHERE jobId = ?').get(p.jobId).record); } finally { db.close(); }
}

for (const outcome of ['decline', 'indeterminate']) {
  test(`three context repeats after a first Vet ${outcome} keep the buyer and seller holds, signatures and writes unchanged`, async (t) => {
    const { contextCapability } = await import('../../dacs-seller/test/helpers/host-context-client.mjs');
    const { provenUnsignedAbsence } = await import('../../dacs-seller/src/dacs/native-dem-delivery-consumer.mjs');
    const declined = outcome === 'decline';
    let starts = 0;
    const capabilities = (built) => ({ ...built,
      demDeliveryContext: contextCapability({ bindRetainedScope: () => ({ sellerBundlePresentedBy: built.signer.claim }),
        resolveBuyer: async () => { starts++; throw new Error(`TEST first Vet ${outcome}`); } }),
      artifactAnchor: { ...built.artifactAnchor, unsignedProof: async () => declined ? provenUnsignedAbsence('TEST declined') : null,
        readRetained: async () => ({ status: 'indeterminate', reason: 'TEST awaiting Vet' }) } });
    const { b, p, ask } = await contextStep(t, { capabilities });
    const counts = () => {
      const { hold, reservations, allocations, writes, payments, wallet } = b.host.order(p.jobId);
      return { ...allEffects(b, p), approvals: b.approvalSignatures(), sellerSignatures: b.native.counts.walletSignatures,
        broadcasts: b.native.counts.walletBroadcasts, starts, holds: hold.length, reservations: reservations.length, allocations,
        writes: writes.length, payments: payments.length, wallet, status: b.stored(p.id).status };
    };
    const snapshots = [];
    function record(answer) {
      snapshots.push(counts());
      if (snapshots.length < 4) b.changeNext(CONTEXT, record);
      else b.advanceBoth(CONTEXT_STEP_MS);
      return answer;
    }
    b.changeNext(CONTEXT, record);
    assert.equal(await ask(), declined ? 'context_job_closed' : 'seller_command_answer_invalid');
    const before = counts();
    assert.equal(starts, 1);
    assert.deepEqual([before.status, before.agreements, before.commitments, before.transfers, before.identities],
      [declined ? 'agreement_rejected' : 'agreement_pending', 0, 0, 0, 0]);
    if (declined) {
      for (let repeat = 1; repeat <= 3; repeat++) {
        await assert.rejects(p.call('agreementContextAccept'), { code: 'context_job_closed' });
        assert.deepEqual(counts(), before);
      }
    } else {
      assert.deepEqual(snapshots, Array(4).fill(before));
      assert.equal(entriesOn(b, p, CONTEXT)[0][1].stage, 'pending');
    }
    const [first, ...repeats] = sentOn(b, CONTEXT);
    assert.deepEqual(repeats, Array(declined ? 1 : 3).fill(first));
  });
}

test('while the seller cannot decide the context the purchase stays open, and nothing is signed or written for the second ask', async (t) => {
  // The seller has no proof that it signed nothing for the job, so its admission stays in cleanup.
  const capabilities = (built) => ({ ...built, artifactAnchor: { ...built.artifactAnchor, unsignedProof: async () => null } });
  const { b, p, ask } = await contextStep(t, { capabilities }), { status, state: { protocol: { stage } } } = b.stored(p.id), wallet = b.signatures();
  // The seller's own identity record write stays undecided once. Its answer to the second ask comes when the time for a third is over.
  b.native.faults.identityWrite = 1;
  let sessionKey;
  b.changeNext(CONTEXT, (first) => {
    sessionKey = b.host.counts.delegatedSignatures;
    b.changeNext(CONTEXT, (second) => { b.advanceBoth(CONTEXT_STEP_MS); return second; });
    return first;
  });
  assert.equal(await ask(), 'seller_command_answer_invalid');
  for (const { host } of b.relayed(CONTEXT)) assert.deepEqual([host.status, JSON.parse(host.body.toString('utf8')).error, host.headers[DACS_SELLER_HTTP_HEADER]], [503, 'operation_uncertain', undefined], 'the seller signs no undecided answer');
  const [sent, ...again] = sentOn(b, CONTEXT), [[id, entry]] = entriesOn(b, p, CONTEXT);
  assert.deepEqual(again, [sent], 'the same request goes out once more, byte for byte');
  assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage, entry.stage, entry.refusal, entry.answer], [status, stage, 'pending', undefined, undefined], 'the purchase and its request stay open');
  assert.deepEqual([b.signatures(), b.host.counts.delegatedSignatures, b.native.retain().admission.made, b.host.counts.buyerTransfers], [wallet, sessionKey, 0, 0], 'nothing is signed anew, written or paid');

  // A call made inside the gap waits for the rest of it before the request goes out.
  const { sellerRequests } = protocolOf(b, p), key = sessionRequestKey(id), rest = 2_000, started = process.hrtime.bigint();
  b.seedProtocol(p.id, { sellerRequests: { ...sellerRequests, [key]: { ...sellerRequests[key], sentAt: b.now() - REASK_GAP_MS + rest } } });
  let waited;
  b.changeNext(CONTEXT, (answer) => { waited = process.hrtime.bigint() - started; b.advanceBoth(CONTEXT_STEP_MS); return answer; });
  assert.equal(await ask(), 'seller_command_answer_invalid');
  assert.ok(waited >= BigInt(rest) * 1_000_000n, 'the rest of the gap is waited for');
  assert.deepEqual([b.native.faults.identityWrite, admissionOf(b, p).state], [0, 'compensating']);
});

test('a context start that ends undecided before any Vet write closes the job on the proof of the seller\'s own journals, and the purchase ends unpaid once', { timeout: 120_000 }, async (t) => {
  const { b, p, ask } = await contextStep(t), before = b.stored(p.id), wallet = b.signatures();
  const amounts = ({ status, terms }) => (ACTIONABLE.has(status) ? [BigInt(terms.price.amountOs), expectedPurchaseChargeOs(1n)] : [0n, 0n]);
  // Everything the seller's wallet and anchor have saved, signed or sent, and the account number of its next write.
  const seller = () => ({ journals: b.native.retain().journals, number: b.native.node.accountNonce(b.native.sellerKey.address), wallet: b.native.counts.walletSignatures,
    broadcasts: b.native.counts.walletBroadcasts, applied: b.native.node.applied.length, evidence: b.native.counts.evidenceSignatures });
  const untouched = seller();
  assert.ok(amounts(before).every((amount) => amount > 0n));
  b.native.faults.identityWrite = 1;
  assert.equal(await ask(), 'context_job_closed');
  assert.deepEqual(b.relayed(CONTEXT).map(({ host }) => [host.status, host.headers[DACS_SELLER_HTTP_HEADER] !== undefined]), [[503, false], [409, true]]);
  const ended = () => {
    const { state, compensation: { proof, evidence, cause }, vetAddresses } = admissionOf(b, p), { status, state: { protocol } } = b.stored(p.id);
    assert.deepEqual([state, proof, evidence], ['aborted', 'no-effect', [vetAddresses.buyer, vetAddresses.seller].map((address) => ({ address, kind: 'proven-unsigned' }))]);
    assert.deepEqual([status, protocol.stage, protocol.bootstrapEnd, protocol.planned, amounts(b.stored(p.id))],
      ['agreement_rejected', 'bootstrap-failed', { kind: 'failed-bootstrap', code: 'context_job_closed', status: 409 }, undefined, [0n, 0n]]);
    assert.equal(b.events(p.id).filter(({ data }) => data.stage === 'bootstrap-failed').length, 1);
    assert.deepEqual(paidAndWritten(b, p), { wallet, sessionKey: undefined, agreements: 0, commitments: 0, transfers: 0 });
    assert.deepEqual([b.native.retain().admission.made, b.host.order(p.jobId).payments, b.host.order(p.jobId).writes, seller()], [0, [], [], untouched]);
    return { cause, order: b.host.order(p.jobId), sent: b.commandSends(CONTEXT) };
  };
  const first = ended();
  assert.equal(await ask(), 'context_job_closed');
  assert.deepEqual(ended(), first);
  b.restart();
  await b.native.restart();
  assert.equal(await ask(), 'context_job_closed');
  assert.deepEqual(ended(), first);
});

for (const store of ['approval ledger', 'wallet journal']) {
  test(`the same undecided context start stays open while the ${store} cannot be read`, async (t) => {
    const { b, p, ask } = await contextStep(t), wallet = b.signatures(), { anchors, faults } = b.native, unreadable = async () => { throw new Error(`TEST unreadable ${store}`); };
    if (store === 'approval ledger') anchors.controls.approvedCreateRequests = unreadable;
    else anchors.journal.entries = unreadable;
    await b.native.restart();
    faults.identityWrite = 1;
    b.changeNext(CONTEXT, (first) => {
      b.changeNext(CONTEXT, (second) => { b.advanceBoth(CONTEXT_STEP_MS); return second; });
      return first;
    });
    assert.equal(await ask(), 'seller_command_answer_invalid');
    assert.deepEqual(b.relayed(CONTEXT).map(({ host }) => [host.status, host.headers[DACS_SELLER_HTTP_HEADER]]), [[503, undefined], [503, undefined]]);
    const { state, compensation } = admissionOf(b, p);
    assert.deepEqual([faults.identityWrite, state, compensation.proof, b.stored(p.id).status, entriesOn(b, p, CONTEXT)[0][1].stage], [0, 'compensating', null, 'agreement_pending', 'pending']);
    assert.deepEqual(paidAndWritten(b, p), { wallet, sessionKey: undefined, agreements: 0, commitments: 0, transfers: 0 });
  });
}

test('near the end of the session a context command with an undecided answer is not waited for', async (t) => {
  const { b, p, ask } = await contextStep(t), { sessionCommandCapability, sessionDelegation, sessionBegin: { scope } } = protocolOf(b, p);
  const end = Math.min(sessionCommandCapability.expiresAt, scope.expiresAt, sessionDelegation.payload.expiresAt - SELLER_DELEGATION_SAFETY_MARGIN_MS);
  b.advanceBoth(end - REASK_GAP_MS - b.now());
  b.changeNext(CONTEXT, unsigned());
  assert.equal(await ask(), 'seller_command_answer_invalid');
  assert.equal(b.commandSends(CONTEXT).length, 1, 'the step ends with the answer to its one ask');
});
