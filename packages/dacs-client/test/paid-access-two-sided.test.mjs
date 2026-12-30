const { assertLatePending, paymentEnded, recheckForReceipt } = await import('./helpers/paid-access-world.mjs');
const { sellerSessionEnd } = await import('../src/dacs/protocol-purchases.mjs');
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

async function healthOf(b) {
  const { fetchAsHost } = await import('../../dacs-seller/test/helpers/listener-host.mjs');
  const get = fetchAsHost({ authority: new URL(b.native.listing.seller.publicEndpoint).host });
  return () => get(b.native.host().url + '/health');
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


const { resignedAnswer } = await import('./helpers/resigned-answer.mjs');

const paymentSends = (b) => b.sent(COMMANDS).filter((request) => JSON.parse(request.body.toString('utf8')).body.route === PAYMENTS);
const unsignedReply = (status, error) => () => ({ status, headers: { 'content-type': 'application/json' },
  body: Buffer.from(JSON.stringify({ error, message: `TEST-${error}` })) });
async function insidePending(t) {
  const w = await paidAndRecorded(t, { at: 3 }), { b, p } = w;
  assert.ok(b.now() < sellerSessionEnd(protocolOf(b, p)), 'inside the buyer session');
  const pending = protocolOf(b, p).deliveredPending;
  assert.ok(pending, 'delivery is already pending');
  if (pending.retryAt > b.now()) b.advanceBoth(pending.retryAt - b.now());
  assert.ok(b.now() < sellerSessionEnd(protocolOf(b, p)), 'still inside the buyer session at retry');
  w.nodeAnswers();
  return w;
}


for (const at of [31, 90]) {
  test(`a seller restarted after delivery finishes the payment evidence once on a late report at minute ${at}`, async (t) => {
    const w = await paidAndRecorded(t), { b, p } = w;
    const delivered = effectsOf(b, p);
    assert.deepEqual([delivered.deliverable, delivered.deliveryEvidence], [1, 0]);
    await b.host.restart();
    w.minute(at);
    w.nodeAnswers();
    assert.deepEqual(effectsOf(b, p), delivered, 'nothing resumes by itself');
    await w.cleanUp();
    await paymentEnded(b, p);
    await recheckForReceipt(b, p);
    assertReceiptHeld(b, p);
  });
}

test('a late report receives the delivery while the payment evidence is pending, also across a seller restart', async (t) => {
  const w = await committedPurchase(t), { b, p } = w;
  w.minute(9);
  await b.handOff(p);
  // The in-time payment waits after its evidence is signed and before it is sent.
  const sending = b.native.hold('walletBroadcast'), txHash = b.buyerPays(p), reported = p.call('reportWalletResult', { txHash });
  const finished = reported.then(() => paymentEnded(b, p));
  await whileHeld(sending, finished, async () => {
    w.minute(31);
    const late = await ask(b, savedReport(b));
    assertLatePending(late, p.jobId);
  });
  await finished;
  await b.host.restart();
  await recheckForReceipt(b, p);
  assertReceiptHeld(b, p);
});

test('a payment the seller withheld, whose answer was lost, is only looked up after the session, and a late report of it is refused and sends nothing', async (t) => {
  const w = await committedPurchase(t, { world: { sendControl: true } }), { b, p } = w;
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
  assert.deepEqual(await ask(b, savedReport(b)), REFUSED);
  assert.deepEqual([await b.withheldScope(p.jobId), effectsOf(b, p).deliverable], [kept, 0]);
});

test('a late payment_evidence_pending retries the saved payment across seller and buyer session ends and restarts', async (t) => {
  const w = await paidReportLost(t, { approved: 8, paid: 9 }), { b, p } = w;
  const { script } = b.native.node;
  script.programRead = (record) => { if (record?.metadata.logicalAddress.startsWith('dacs4:payment:')) throw new Error('TEST evidence held'); return record; };
  w.minute(11);
  await p.call('protocolRecheck');
  assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage], ['settled_verified', 'delivered-evidence-pending']);
  assert.deepEqual({ deliverable: effectsOf(b, p).deliverable, evidence: effectsOf(b, p).evidence, evidenceSigned: effectsOf(b, p).evidenceSigned, transfers: effectsOf(b, p).transfers },
    { deliverable: 1, evidence: 0, evidenceSigned: 0, transfers: 1 });
  const headersAfterFirst = paymentHeaders(b).length;
  await b.host.restart();
  w.minute(12);
  const retryAt = protocolOf(b, p).deliveredPending?.retryAt;
  if (retryAt && retryAt > b.now()) b.advanceBoth(retryAt - b.now());
  await p.call('protocolRecheck');
  const midHeaders = paymentHeaders(b).slice(headersAfterFirst);
  assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage, protocolOf(b, p).attempts.at(-1).reason],
    ['settled_verified', 'delivered-evidence-pending', 'payment_evidence_pending']);
  assert.ok(midHeaders.some((headers) => headers['x-dacs-replay-only'] !== '1'), 'the saved payment command is retried late after unsigned 408/503');
  assert.deepEqual({ deliverable: effectsOf(b, p).deliverable, transfers: effectsOf(b, p).transfers },
    { deliverable: 1, transfers: 1 });
  assert.ok(effectsOf(b, p).evidenceSigned <= 1, 'at most one payment evidence signature before buyer session end');
  b.restart();
  w.minute(31);
  script.programRead = null;
  await recheck(b, p);
  assertReceiptHeld(b, p);
});

for (const [status, error] of [[408, 'seller_session_expired'], [503, 'seller_unavailable']]) {
  test(`inside the session a pending delivery whose lookup gets unsigned ${status} retries the saved payment late and settles`, async (t) => {
    const { b, p } = await insidePending(t);
    const saved = savedReport(b), savedId = JSON.parse(saved).requestId;
    const before = paymentSends(b).length, transfers = effectsOf(b, p).transfers, signed = b.signatures(), approvals = b.approvalSignatures();
    b.changeNext(PAYMENTS, unsignedReply(status, error));
    await p.call('protocolRecheck');
    const sent = paymentSends(b).slice(before);
    assert.equal(sent.length, 2, 'lookup followed by same-command late retry');
    assert.equal(sent[0].headers['x-dacs-replay-only'], '1');
    assert.equal(sent[1].headers['x-dacs-replay-only'], undefined);
    assert.equal(sent[0].body.toString('utf8'), saved);
    assert.equal(sent[1].body.toString('utf8'), saved);
    assert.equal(JSON.parse(sent[1].body.toString('utf8')).requestId, savedId);
    assert.deepEqual([effectsOf(b, p).transfers, b.signatures(), b.approvalSignatures()], [transfers, signed, approvals], 'no new payment and no new wallet signature');
    await recheck(b, p);
    assertReceiptHeld(b, p);
  });
}

test('inside the session a pending delivery whose lookup gets unsigned 502 throws and sends nothing more', async (t) => {
  const { b, p } = await insidePending(t);
  const before = paymentSends(b).length, transfers = effectsOf(b, p).transfers, signed = b.signatures(), approvals = b.approvalSignatures();
  b.changeNext(PAYMENTS, unsignedReply(502, 'seller_unavailable'));
  await p.call('protocolRecheck');
  const sent = paymentSends(b).slice(before);
  assert.equal(sent.length, 1, 'no retry after unsigned 502');
  assert.equal(sent[0].headers['x-dacs-replay-only'], '1');
  const last = protocolOf(b, p).attempts.at(-1);
  assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage, last.outcome],
    ['settled_verified', 'delivered-evidence-pending', 'held']);
  assert.match(last.reason, /the seller command answer does not match the saved command/);
  assert.deepEqual([effectsOf(b, p).transfers, b.signatures(), b.approvalSignatures()], [transfers, signed, approvals]);
});

test('inside the session a pending delivery whose lookup gets a signed refusal throws and sends nothing more', async (t) => {
  const { b, p } = await insidePending(t);
  const before = paymentSends(b).length, transfers = effectsOf(b, p).transfers, signed = b.signatures(), approvals = b.approvalSignatures();
  b.changeNext(PAYMENTS, resignedAnswer(b, () => ({ error: 'seller_stopped', message: 'TEST refused' }), 503));
  await p.call('protocolRecheck');
  const sent = paymentSends(b).slice(before);
  assert.equal(sent.length, 1, 'no retry after signed refusal');
  assert.equal(sent[0].headers['x-dacs-replay-only'], '1');
  const last = protocolOf(b, p).attempts.at(-1);
  assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage, last.outcome],
    ['settled_verified', 'delivered-evidence-pending', 'held']);
  assert.match(last.reason, /the seller answered 503 seller_stopped/);
  assert.deepEqual([effectsOf(b, p).transfers, b.signatures(), b.approvalSignatures()], [transfers, signed, approvals]);
});
