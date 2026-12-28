// Paid delegated commands through the installed `POST /dacs/v1/sessions/commands` route of a real delegated host over native
// payments: readiness and the Listing window, a crash at either side of a payment's completion, the decorated payment answer, the
// bundle routes and the buyer copy. Every effect is counted where it happens: the delegated key's signatures, the answer
// signatures, the calls that reach the agent's Base methods, the node's transfers and CREATEs, and the command rows.
import { WireError } from '@kynesyslabs/dacs/wire';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { canonicalize, finalityCommitmentAddress, paymentEvidenceAddress, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { createRefusalDiagnostics, refusalIdentity, DIAGNOSTIC_LINES_WAITING_MAX, writeDiagnosticLine } from '../src/seller-diagnostics.mjs';
import { readSellerSessionState } from '../src/dacs/seller-transport-auth.mjs';
import { DELEGATED_COMMANDS_PATH } from '../src/dacs/seller-delegated-commands.mjs';
import { commandOf, commandRows, derivedOf } from './helpers/delegated-command-world.mjs';
import { transportPath } from './helpers/delegated-custody-fixture.mjs';
import { paidDelegatedHostWorld } from './helpers/delegated-host.mjs';
import { assertUndecided } from './helpers/undecided-answer.mjs';

const { contextChallenge: CHALLENGE, proposals: PROPOSALS, commitments: COMMITMENTS, payments: PAYMENTS, bundleRequest: BUNDLE_REQUEST,
  bundleCountersignature: COUNTERSIGNATURE, bundleBuyerCopy: BUYER_COPY } = DACS_SELLER_HTTP_PATHS;
// The host capacity in which one purchase's allotment fits and a second does not.
const ONE_PURCHASE_UNITS = 100;
// The Listing's validity after the world's start, and how far the clock moves to stand past it.
const LISTING_WINDOW_MS = 120_000;
const PAST_WINDOW_MS = 150_000;
// A delivered native payment signs two settlement-evidence artifacts: the payment's evidence and the delivery's.
const PAYMENT_EVIDENCE_SIGNATURES = 2;
// The fifteen members of a command's request, as its answer and derived header carry them.
const REQUEST_KEYS = ['agreementHash', 'bodyHash', 'buyer', 'contextScopeHash', 'expiresAt', 'generation', 'jobId', 'listingPin', 'method', 'nonce', 'path',
  'requestId', 'route', 'seller', 'wireBodyHash'];
// No change in any counted effect.
const NONE = Object.freeze({ proofReads: 0, delegatedSignatures: 0, responseSignatures: 0, contextChallenges: 0, journalRows: 0, buyerTransfers: 0,
  evidenceSignatures: 0, rows: 0, baseCalls: { receiveProposal: 0, commit: 0, submitPayment: 0, submitDelegatedPayment: 0, bundleRequest: 0, countersign: 0, confirmBuyerCopy: 0 } });
const only = (moves, baseCalls = {}) => ({ ...NONE, ...moves, baseCalls: { ...NONE.baseCalls, ...baseCalls } });

const rowsOf = (w) => commandRows({ path: transportPath(w.native.dataDirectory) });
const rowOf = (w, requestId) => rowsOf(w).find((row) => row.requestId === requestId);
// Every counted effect of the world now; `moved(before, after)` is the change between two of these.
const tally = (w) => ({ proofReads: w.counts.proofReads, delegatedSignatures: w.counts.delegatedSignatures, responseSignatures: w.counts.responseSignatures,
  contextChallenges: w.counts.contextChallenges, journalRows: w.counts.journalRows, buyerTransfers: w.counts.buyerTransfers,
  evidenceSignatures: w.counts.evidenceSignatures, rows: rowsOf(w).length, baseCalls: { ...w.counts.baseCalls } });
const moved = (before, after) => Object.fromEntries(Object.entries(after).map(([key, value]) => [key, typeof value === 'number' ? value - before[key] : moved(before[key], value)]));
// The payment's effects on the node: its payment-evidence and delivery-evidence CREATEs and the buyer's transfers.
const paymentOnNode = (w, s) => {
  const { railId, phaseIndex } = w.native.agreementOf(s.jobId).terms.payoutBindings[0];
  return { paymentEvidence: w.createsAt(paymentEvidenceAddress(s.jobId, railId, phaseIndex)), deliveryEvidence: w.createsAt(`dacs4:evidence:${s.jobId}`),
    buyerTransfers: w.counts.buyerTransfers };
};
// The node's effects of exactly one Base payment.
const ONE_PAYMENT = Object.freeze({ paymentEvidence: 1, deliveryEvidence: 1, buyerTransfers: 1 });
// Asserts an unsigned refusal: HTTP `status`, error `code`, and neither the peer nor the derived header.
const unsigned = (answer, status, code, leg) => assert.deepEqual([answer.status, answer.json.error, answer.peerHeader, answer.derivedHeader], [status, code, null, null], leg);
// Asserts that `answer` is the completed `row`'s stored answer, byte for byte: its status, text and both headers.
const storedAnswer = (answer, row, leg) => assert.deepEqual([answer.status, answer.text, answer.derivedHeader, answer.peerHeader],
  [row.status, row.text, row.derivedHeader, row.peerHeader], leg);
// Sends the world's body of `route` for session `s` and requires a 200.
const step = async (w, s, route) => {
  const answer = await w.command(s, { route, requestId: `TEST-${route.split('/').pop()}-${s.jobId}`, payload: await w.payload(s, route) });
  assert.equal(answer.status, 200, `${route}: ${answer.text}`);
  return answer;
};
// A session whose proposal and commitment were answered 200, and whose buyer made the transfer.
const paidReady = async (w) => {
  const s = await w.session();
  await step(w, s, PROPOSALS);
  await step(w, s, COMMITMENTS);
  w.paymentTransfer(s);
  return s;
};
// Asserts a signed answer: the seller's peer header verifies, and the derived header carries the answer's own request.
const assertSigned = async (w, answer) => {
  assert.ok(answer.peerHeader !== null && answer.derivedHeader !== null, `a signed answer: ${answer.text}`);
  await w.verifyPeer(answer.text, answer.peerHeader);
  assert.deepEqual(derivedOf({ derived: answer.derivedHeader }).request, answer.json.request);
};
// The body of the command `sent` of session `s`, as the world sends it.
const bodyOf = (s, sent) => commandOf(s, { ...sent, scope: { agreementHash: s.agreementHash } });
// Asserts the fifteen request members of an answer to the command `sent` of session `s`, against its stored row.
const assertRequest = (w, s, sent, { json: { request } }) => {
  const row = rowOf(w, sent.requestId), { bodyHash } = bodyOf(s, sent);
  assert.deepEqual(Object.keys(request).sort(), REQUEST_KEYS);
  assert.deepEqual(request, { requestId: sent.requestId, method: 'POST', path: sent.route, route: sent.route, bodyHash, wireBodyHash: sha256Hex(canonicalize(sent.payload)),
    jobId: s.jobId, buyer: w.native.buyerKey.claim, seller: s.scope.seller, listingPin: s.scope.listingPin, contextScopeHash: s.scope.contextScopeHash,
    agreementHash: s.agreementHash, nonce: row.nonce, expiresAt: row.expiresAt, generation: row.generation });
};
const HELD_WAIT_MS = 10_000;
// Resolves once the command `answer` is held at `held`; rejects, naming `what`, when the command answers first or when
// neither happens within `waitMs`.
const heldBefore = async (held, answer, what, waitMs = HELD_WAIT_MS) => {
  let timer;
  const stalled = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`TEST timed out after ${waitMs} ms waiting for ${what}`)), waitMs); });
  try {
    return await Promise.race([held.reached, answer.then(() => { throw new Error(`TEST the command answered before ${what}`); }), stalled]);
  } finally { clearTimeout(timer); }
};
// Retries the payment `sent` of session `s`, whose row is `pending` after its Base payment. The same request ID sends the stored signed
// request again, which the wire journal refuses as a replay before any Base method runs. That answer decides nothing about the payment, and an
// undecided answer is not signed: the row stays pending. A new request ID is signed afresh and gets the payment's kept outcome from the
// wire journal. Neither pays again. `proofReads` is the endpoint-proof reads the new request makes.
const retryPendingPayment = async (w, s, sent, pending, { proofReads }) => {
  const before = tally(w), order = w.order(s.jobId);
  for (const leg of ['the same request ID', 'the same request ID again']) {
    await assertUndecided(w, { body: bodyOf(s, sent), answer: await w.command(s, sent), base: [409, 'peer_request_replayed'], before: order }, leg);
    assert.deepEqual(rowOf(w, sent.requestId), pending, `${leg}: the stored signed request was sent again and stays pending`);
    assert.deepEqual(moved(before, tally(w)), NONE, `${leg}: neither the stored request nor its answer was signed, and it reached no Base method`);
  }

  const fresh = { ...sent, requestId: `${sent.requestId}-again` }, renewing = tally(w);
  const renewed = await w.command(s, fresh);
  assert.equal(renewed.status, 200, renewed.text);
  await assertSigned(w, renewed);
  assertRequest(w, s, fresh, renewed);
  const { delivery, publicSignedCreates } = renewed.json.result.answer;
  assert.deepEqual([delivery.status, Object.keys(publicSignedCreates)], ['delivered', [`dacs4:deliverable:${s.jobId}`, `dacs4:evidence:${s.jobId}`]]);
  assert.deepEqual(moved(renewing, tally(w)), only({ proofReads, delegatedSignatures: 1, responseSignatures: 1, rows: 1 }), 'the kept outcome, with no Base call');
  assert.deepEqual(paymentOnNode(w, s), ONE_PAYMENT, 'still one Base payment');
};

test('a not-ready seller refuses a new purchase and lets an admitted one continue', async (t) => {
  const w = await paidDelegatedHostWorld(t, { maxReservationUnits: ONE_PURCHASE_UNITS });
  // Both sessions begin while the seller has room: a bootstrap runs the Base context challenge, which a full seller refuses.
  const admitted = await w.session(), second = await w.session();
  await step(w, admitted, PROPOSALS);

  const before = tally(w);
  const refused = await w.command(second, { route: CHALLENGE, requestId: 'TEST-challenge-b', payload: {} });
  unsigned(refused, 503, 'seller_not_ready', 'a new purchase is refused while the admitted one holds the capacity');
  assert.deepEqual(moved(before, tally(w)), only({ rows: 1 }), 'nothing was signed, dispatched or journaled for the refused purchase');
  const { state, envelope } = rowOf(w, 'TEST-challenge-b');
  assert.deepEqual([state, envelope], ['prepared', null]);

  const committing = tally(w);
  const committed = await step(w, admitted, COMMITMENTS);
  assert.equal(committed.json.result.answer.status, 'committed');
  await assertSigned(w, committed);
  assert.deepEqual(moved(committing, tally(w)), only({ delegatedSignatures: 1, responseSignatures: 1, journalRows: 1, rows: 1 }, { commit: 1 }));
  assert.equal(w.createsAt(`dacs3:commit:${admitted.jobId}`), 1);
});

test('a paid continuation keeps its endpoint proof after the Listing window ends, a retried payment gets its stored answer, and a new order is refused', async (t) => {
  const w = await paidDelegatedHostWorld(t, { listingNotAfterMs: LISTING_WINDOW_MS });
  const s = await paidReady(w);
  const second = await w.session();
  w.advance(PAST_WINDOW_MS);
  assert.ok(w.native.clock() > w.native.listing.validity.notAfter, 'the Listing window has ended');

  const sent = { route: PAYMENTS, requestId: 'TEST-payment-after-window', payload: await w.payload(s, PAYMENTS) };
  const before = tally(w);
  const paid = await w.command(s, sent);
  assert.equal(paid.status, 200, paid.text);
  await assertSigned(w, paid);
  assertRequest(w, s, sent, paid);
  // Past the window nothing is kept: the proof is read before the row and again for the signature.
  assert.deepEqual(moved(before, tally(w)), only({ proofReads: 2, delegatedSignatures: 1, responseSignatures: 1, journalRows: 1, evidenceSignatures: PAYMENT_EVIDENCE_SIGNATURES, rows: 1 },
    { submitDelegatedPayment: 1 }));

  const stored = rowOf(w, sent.requestId);
  await w.restart();
  const restarted = tally(w);
  const retried = await w.command(s, sent);
  storedAnswer(retried, stored, 'a completed payment is answered again from its row');
  assert.deepEqual(moved(restarted, tally(w)), NONE, 'the retry read, signed, wrote, transferred and dispatched nothing');
  assert.deepEqual(rowOf(w, sent.requestId), stored, 'the stored row keeps its nonce, expiry and bytes');
  assert.equal(w.counts.baseCalls.submitDelegatedPayment, 1, 'one Base payment over the whole run');

  const ordering = tally(w);
  const refused = await w.command(second, { route: CHALLENGE, requestId: 'TEST-challenge-after-window', payload: {} });
  unsigned(refused, 503, 'seller_endpoint_proof_unavailable', 'a new order after the window has no endpoint proof');
  assert.deepEqual(moved(ordering, tally(w)), only({ proofReads: 1 }), 'the new order read the proof afresh and nothing else');
});

test('a retried delegated payment after a crash never repeats the effect', async (t) => {
  await t.test('a payment cut after its Base effect and before its answer is signed is never paid again, its own retry is an undecided answer that is not signed, and a new request gets its delivered answer', async (st) => {
    const w = await paidDelegatedHostWorld(st);
    const s = await paidReady(w);
    const sent = { route: PAYMENTS, requestId: 'TEST-payment-cut-before-completion', payload: await w.payload(s, PAYMENTS) };
    const before = tally(w);
    w.native.faults.responseSignature = 1;
    const cut = await w.command(s, sent);
    unsigned(cut, 503, 'operation_uncertain', 'the answer signature failed');
    assert.equal(w.native.faults.responseSignature, 0, 'the payment\'s answer signature took the fault');
    const pending = rowOf(w, sent.requestId);
    assert.deepEqual([pending.state, typeof pending.envelope, pending.status], ['pending', 'string', null]);
    assert.deepEqual(paymentOnNode(w, s), ONE_PAYMENT, 'the Base payment happened once');
    assert.deepEqual(moved(before, tally(w)), only({ delegatedSignatures: 1, journalRows: 1, evidenceSignatures: PAYMENT_EVIDENCE_SIGNATURES, rows: 1 }, { submitDelegatedPayment: 1 }));

    // The restarted host keeps no endpoint proof, so the new request reads it once.
    await w.restart();
    await retryPendingPayment(w, s, sent, pending, { proofReads: 1 });
  });

  await t.test('a payment whose answer is lost after its row completed gets its stored answer on retry with no further effect', async (st) => {
    const w = await paidDelegatedHostWorld(st);
    const s = await paidReady(w);
    const sent = { route: PAYMENTS, requestId: 'TEST-payment-cut-after-completion', payload: await w.payload(s, PAYMENTS) };
    const held = w.holdAfterCompletion();
    let settled = false;
    const answer = w.command(s, sent);
    answer.then(() => { settled = true; }, () => { settled = true; });
    try {
      await heldBefore(held, answer, 'it was held after completion');
      const row = rowOf(w, sent.requestId);
      assert.deepEqual([row.state, row.status, ...['text', 'derivedHeader', 'peerHeader'].map((member) => typeof row[member])],
        ['completed', 200, 'string', 'string', 'string']);
      assert.equal(settled, false, 'the answer has not reached the buyer');
    } finally { held.release(new Error('TEST answer cut')); }
    unsigned(await answer, 503, 'operation_uncertain', 'the signed answer never left the host');
    const stored = rowOf(w, sent.requestId);

    await w.restart();
    const restarted = tally(w);
    const retried = await w.command(s, sent);
    storedAnswer(retried, stored, 'a completed payment is answered again from its row');
    assert.deepEqual(moved(restarted, tally(w)), NONE);
    assert.deepEqual(rowOf(w, sent.requestId), stored);
    assert.deepEqual(paymentOnNode(w, s), ONE_PAYMENT);
    assert.equal(w.counts.baseCalls.submitDelegatedPayment, 1);
  });
});

test('delegated payment reaches its Base route with a decorated signed answer, and the world proves its own contract', async (t) => {
  await t.test('a delivered payment is signed once with its full request and the Deliverable pointer, and the bundle routes reach the Base once each, with an undecided answer that is not signed', async (st) => {
    const w = await paidDelegatedHostWorld(st, { publishSignedCreates: true });
    const s = await paidReady(w);
    const deliverable = `dacs4:deliverable:${s.jobId}`, evidence = `dacs4:evidence:${s.jobId}`, lookups = [];
    w.lookupWith((input) => { lookups.push(input); return w.native.artifactAnchor.retainedSignedCreate(input); });
    const sent = { route: PAYMENTS, requestId: 'TEST-payment', payload: await w.payload(s, PAYMENTS) };
    const before = tally(w), answerSignatures = w.native.counts.responseSignatures;
    const paid = await w.command(s, sent);
    w.lookupWith(null);
    assert.equal(paid.status, 200, paid.text);
    await assertSigned(w, paid);
    assertRequest(w, s, sent, paid);
    // The real agent's settlement credit passed, so the 200 was signed, once.
    assert.equal(w.native.counts.responseSignatures - answerSignatures, 1);
    assert.deepEqual(moved(before, tally(w)), only({ delegatedSignatures: 1, responseSignatures: 1, journalRows: 1, evidenceSignatures: PAYMENT_EVIDENCE_SIGNATURES, rows: 1 }, { submitDelegatedPayment: 1 }));
    const { delivery, publicSignedCreates } = paid.json.result.answer;
    assert.deepEqual([delivery.status, delivery.logicalAddress], ['delivered', deliverable]);
    assert.deepEqual(lookups, [{ logicalAddress: deliverable, artifactKind: 'Deliverable' }, { logicalAddress: evidence, artifactKind: 'SettlementEvidence' }],
      'the answer looked up the Deliverable\'s and then the delivery evidence\'s signed CREATE once each');
    assert.deepEqual(Object.keys(publicSignedCreates), [deliverable, evidence]);
    assert.equal(JSON.parse(publicSignedCreates[deliverable]).content.data[1].metadata.logicalAddress, deliverable);
    assert.equal(w.createsAt(deliverable), 1);

    // The agent refuses bundle finalization: a native payment records no bundle payment, and no finalizer is wired.
    const agreement = w.native.agreementOf(s.jobId);
    for (const [route, status, code, method] of [[BUNDLE_REQUEST, 422, 'not_delivered', 'bundleRequest'], [COUNTERSIGNATURE, 503, 'bundle_finalization_unavailable', 'countersign']]) {
      const bundleSent = { route, requestId: `TEST-${method}`, payload: await w.payload(s, route) };
      const bundleBefore = tally(w), order = w.order(s.jobId);
      const asked = await assertUndecided(w, { body: bodyOf(s, bundleSent), answer: await w.command(s, bundleSent), base: [status, code], before: order, first: true }, route);
      assertRequest(w, s, bundleSent, { json: asked });
      assert.deepEqual([rowOf(w, bundleSent.requestId).state, rowOf(w, bundleSent.requestId).text], ['pending', null], route);
      assert.deepEqual(moved(bundleBefore, tally(w)), only({ delegatedSignatures: 1, journalRows: 1, rows: 1 }, { [method]: 1 }), route);
    }
    assert.deepEqual(paymentOnNode(w, s), ONE_PAYMENT);
    assert.deepEqual(w.native.agreementOf(s.jobId), agreement, 'the stored Agreement is unchanged');
  });

  await t.test('a pointer lookup that throws after the payment leaves the row pending, no retry pays again or is signed while undecided, and a new request gets the pointer', async (st) => {
    const w = await paidDelegatedHostWorld(st);
    const s = await paidReady(w);
    const sent = { route: PAYMENTS, requestId: 'TEST-payment-lookup-failed', payload: await w.payload(s, PAYMENTS) };
    const before = tally(w);
    w.lookupWith(() => { throw new Error('TEST lookup failed'); });
    const refused = await w.command(s, sent);
    unsigned(refused, 503, 'signed_create_unavailable', 'the answer cannot carry its pointer');
    const pending = rowOf(w, sent.requestId);
    assert.deepEqual([pending.state, typeof pending.envelope], ['pending', 'string']);
    assert.deepEqual(paymentOnNode(w, s), ONE_PAYMENT, 'the Base payment happened once');
    assert.deepEqual(moved(before, tally(w)), only({ delegatedSignatures: 1, journalRows: 1, evidenceSignatures: PAYMENT_EVIDENCE_SIGNATURES, rows: 1 }, { submitDelegatedPayment: 1 }),
      'no answer was signed');

    // The running host still keeps its endpoint proof, so the new request reads none.
    w.lookupWith(null);
    await retryPendingPayment(w, s, sent, pending, { proofReads: 0 });
  });
});

// Asserts that `text` is a signed CREATE's exact signed JSON text: its hash covers its content in the order it was written, and
// canonical JSON, which sorts keys, would write it otherwise. Returns the CREATE.
const assertSignedText = (text, what) => {
  assert.equal(typeof text, 'string', `${what} travels as text`);
  const create = JSON.parse(text);
  assert.equal(sha256Hex(JSON.stringify(create.content)), create.hash, `${what}: the hash covers the content as written`);
  assert.notEqual(canonicalize(create), text, `${what}: canonical JSON would reorder it`);
  return create;
};

test('delegated commitment and payment answers carry each signed CREATE as its signed text, which canonical JSON would reorder', async (t) => {
  const w = await paidDelegatedHostWorld(t);
  const s = await w.session();
  await step(w, s, PROPOSALS);
  const committed = await step(w, s, COMMITMENTS);
  w.paymentTransfer(s);
  const paid = await step(w, s, PAYMENTS);
  const retained = async (logicalAddress, artifactKind) => JSON.stringify(await w.native.artifactAnchor.retainedSignedCreate({ logicalAddress, artifactKind }));

  const commitment = finalityCommitmentAddress(s.jobId), commitmentCreates = committed.json.result.answer.publicSignedCreates;
  assert.deepEqual(Object.keys(commitmentCreates), [commitment]);
  assertSignedText(commitmentCreates[commitment], 'the commitment CREATE');
  assert.equal(commitmentCreates[commitment], await retained(commitment, 'FinalityCommitmentRecord'), 'the commitment CREATE as the anchor retains it');

  const { publicSignedCreates, signedProjection } = paid.json.result.answer;
  for (const [address, kind] of [[`dacs4:deliverable:${s.jobId}`, 'Deliverable'], [`dacs4:evidence:${s.jobId}`, 'SettlementEvidence']]) {
    assertSignedText(publicSignedCreates[address], kind);
    assert.equal(publicSignedCreates[address], await retained(address, kind), `the ${kind} CREATE as the anchor retains it`);
  }
  const { railId, phaseIndex } = w.native.agreementOf(s.jobId).terms.payoutBindings[0];
  const projection = assertSignedText(signedProjection, 'the payment evidence projection');
  assert.equal(projection.content.data[1].metadata.logicalAddress, paymentEvidenceAddress(s.jobId, railId, phaseIndex));
  await assertSigned(w, paid);
});

test('the mounted delegated `buyerCopy` command reaches its Base route after delivery, and its undecided answer is not signed', async (t) => {
  const w = await paidDelegatedHostWorld(t);
  const s = await paidReady(w);
  await step(w, s, PAYMENTS);
  const payload = await w.payload(s, BUYER_COPY), answers = [];
  for (const requestId of ['TEST-buyer-copy-1', 'TEST-buyer-copy-2']) {
    const sent = { route: BUYER_COPY, requestId, payload }, before = tally(w), order = w.order(s.jobId);
    const answer = await w.command(s, sent);
    // No seller copy is anchored for a native payment, so the agent refuses the buyer copy with no effect. A read route keeps no
    // wire-journal attempt.
    const { request } = await assertUndecided(w, { body: bodyOf(s, sent), answer, base: [422, 'no_seller_copy'], before: order }, requestId);
    assertRequest(w, s, sent, { json: { request } });
    assert.deepEqual([rowOf(w, requestId).state, rowOf(w, requestId).text], ['pending', null], requestId);
    assert.deepEqual(moved(before, tally(w)), only({ delegatedSignatures: 1, rows: 1 }, { confirmBuyerCopy: 1 }));
    answers.push(request);
  }
  const [first, second] = answers;
  assert.notEqual(first.bodyHash, second.bodyHash, 'the request ID is part of the command body');
  assert.equal(first.wireBodyHash, second.wireBodyHash, 'the Base body is the same payload');
  assert.deepEqual(paymentOnNode(w, s), ONE_PAYMENT);
});

test('a command that is neither held nor answered fails the wait with a named message', async () => {
  await assert.rejects(heldBefore({ reached: new Promise(() => {}) }, new Promise(() => {}), 'it was held', 20), /timed out after 20 ms waiting for it was held/);
  await assert.rejects(heldBefore({ reached: new Promise(() => {}) }, Promise.resolve(), 'it was held', 20), /answered before it was held/);
  assert.equal(await heldBefore({ reached: Promise.resolve('held') }, new Promise(() => {}), 'it was held', 20), 'held');
});


// The operator's lines, as the process hands them to stderr; `stuck` keeps every write from ending until `finish()`.
function stderrLines(t, { stuck = false } = {}) {
  const lines = [], ends = [], { write } = fs;
  t.mock.method(fs, 'write', (fd, ...rest) => {
    if (fd !== 2) return write.call(fs, fd, ...rest);
    const [line, done] = rest;
    lines.push(line);
    if (stuck) ends.push(done); else setImmediate(done);
  });
  return { lines, finish: () => { stuck = false; for (const done of ends.splice(0)) done(); } };
}

test('an unsigned command failure reports only its route, codes and error classes', async (t) => {
  const w = await paidDelegatedHostWorld(t), s = await paidReady(w);
  const marker = 'private-test-marker', { lines } = stderrLines(t);
  const held = w.holdAfterCompletion();
  const sent = w.command(s, { route: PAYMENTS, requestId: 'TEST-report', payload: await w.payload(s, PAYMENTS) });
  await heldBefore(held, sent, 'completed');
  try { readSellerSessionState(() => { throw Object.assign(new TypeError(marker), { code: 'EIO' }); }); }
  catch (error) { error.message = marker; held.release(error); }
  const answer = await sent;
  assert.deepEqual([answer.status, answer.peerHeader], [503, null]);
  assert.equal(lines.length, 1);
  assert.ok(!lines[0].includes(marker) && !lines[0].includes('.mjs'), 'no message and no stack');
  assert.deepEqual(JSON.parse(lines[0]), { route: DELEGATED_COMMANDS_PATH, status: 503, class: 'SellerTransportError', code: 'session_admission_unavailable',
    causes: [{ class: 'TypeError', code: 'EIO' }], omitted: 0 });
});

test('a stderr that takes no line delays no refusal, and the line is written once it takes one again', async (t) => {
  const w = await paidDelegatedHostWorld(t), s = await paidReady(w), stderr = stderrLines(t, { stuck: true });
  t.after(() => stderr.finish());
  writeDiagnosticLine('TEST a line that stays in stderr');
  const held = w.holdAfterCompletion();
  const sent = w.command(s, { route: PAYMENTS, requestId: 'TEST-stuck', payload: await w.payload(s, PAYMENTS) });
  await heldBefore(held, sent, 'completed');
  held.release(Object.assign(new Error('TEST'), { code: 'EIO' }));
  assert.equal((await sent).status, 503, 'the refusal went out');
  assert.deepEqual(stderr.lines, ['TEST a line that stays in stderr\n'], 'its line waits behind the first');
  for (let at = 1; at < DIAGNOSTIC_LINES_WAITING_MAX; at++) writeDiagnosticLine(`TEST ${at}`);
  writeDiagnosticLine('TEST no place left');
  stderr.finish();
  while (stderr.lines.length <= DIAGNOSTIC_LINES_WAITING_MAX) await new Promise(setImmediate);
  await new Promise(setImmediate);
  assert.equal(JSON.parse(stderr.lines[1]).status, 503);
  assert.deepEqual(stderr.lines.slice(2), Array.from({ length: DIAGNOSTIC_LINES_WAITING_MAX - 1 }, (_, at) => `TEST ${at + 1}\n`), 'the line that found no place is dropped');
});

test('a refusal line names every server-side refusal the wire can raise', () => {
  const directory = new URL('../../../src/wire/', import.meta.url), raised = new Set();
  for (const name of fs.readdirSync(directory).filter((file) => file.endsWith('.ts'))) {
    for (const [, code] of fs.readFileSync(new URL(name, directory), 'utf8').matchAll(/(?:fail|WireError)\(\s*"([a-z0-9_]+)", 5\d\d/g)) raised.add(code);
  }
  assert.ok(raised.has('commitment_unverified') && raised.size > 40);
  for (const code of raised) assert.deepEqual(refusalIdentity(new WireError(code, 503)), { code, class: 'WireError' });
  assert.equal(refusalIdentity(new WireError('TEST_unlisted', 503)).code, 'seller_diagnostic_unknown');
});

test('refusal counts are separate by route and code, and causes stop at four', () => {
  let now = 0;
  const report = createRefusalDiagnostics(new Set([PAYMENTS, COMMITMENTS]), () => now);
  const error = Object.assign(new Error(), { code: 'tp1_fence_timeout' });
  error.cause = error;
  assert.equal(report(PAYMENTS, 500, error).causes.length, 4);
  assert.equal(report(PAYMENTS, 500, error), null);
  now = 9999;
  assert.equal(report(PAYMENTS, 503, error), null);
  assert.equal(report(COMMITMENTS, 500, error).omitted, 0);
  assert.equal(report(PAYMENTS, 500, new Error()).omitted, 0);
  now++;
  assert.equal(report(PAYMENTS, 500, error).omitted, 2);
});

test('a refusal line is written again at once after the clock was set back, with what was left out before', () => {
  let now = 1_000_000;
  const report = createRefusalDiagnostics(new Set([PAYMENTS]), () => now), error = Object.assign(new Error(), { code: 'tp1_fence_timeout' });
  assert.equal(report(PAYMENTS, 500, error).omitted, 0);
  assert.equal(report(PAYMENTS, 500, error), null, 'the same time is the same period');
  now -= 600_000;
  assert.equal(report(PAYMENTS, 500, error)?.omitted, 1, 'an earlier time is a new period');
  now += 9_999;
  assert.equal(report(PAYMENTS, 500, error), null, 'which also lasts ten seconds');
  now += 1;
  assert.equal(report(PAYMENTS, 500, error).omitted, 1);
});
