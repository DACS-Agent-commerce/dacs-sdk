import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openWorld } from './helpers/completed-purchase-world.mjs';
import { observeCompletedPurchase } from './helpers/completed-purchase-observer.mjs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { sessionRequestKey } from '../src/dacs/seller-session-records.mjs';

const { driveCompletedPublicPurchase: drive } = await import('../src/index.mjs');
const { state: STATE, commitments: COMMITMENTS } = DACS_SELLER_HTTP_PATHS;

const SELLER_LEASE_MS = 300000, CAPABILITY_MS = 600000, APPROVAL_MS = 1800000;
const COMMITMENT = 'FinalityCommitmentRecord';
const RECHECK = ['prepare', 'portalOperation', 'protocolRecheck', 'portalOperation'];
const kindOf = tx => tx.content.type === 'native' ? 'payment' : tx.content.data[1].metadata.artifactKind;

// Everything the node received, repeats included, and everything both signers signed.
function effects(w) {
  const arrived = w.node.arrivals.map(hash => kindOf(w.node.applied.get(hash))), count = kind => arrived.filter(name => name === kind).length;
  return { agreements: count('Agreement'), commitments: count(COMMITMENT), payments: count('payment'),
    sellerCommitments: w.events.creates.filter(kind => kind === COMMITMENT).length,
    buyerMessages: w.events.signatures.length, buyerWrites: w.events.permits.length, paymentAttempts: w.events.attempts };
}

// Runs a purchase until its seller stops at `point` of its commitment, then restarts the buyer.
async function stoppedAt(t, point) {
  const w = await openWorld(t);
  w.stopSeller(point);
  await assert.rejects(drive(w.inputs), { code: 'agreement_create_unverified' });
  assert.ok(w.sellerStopped);
  const { status, state } = w.operation();
  assert.deepEqual([status, state.protocol.stage], ['agreement_pending', 'agreement-anchored']);
  await w.reopen();
  return w;
}

// The buyer's wait after an unsigned undecided answer.
const ASK_GAP_MS = 5_000;

// One run that only rechecks and refuses with `code`, naming the purchase; it has no other effect.
async function refusedRun(w, code, message, inputs = w.inputs) {
  const before = effects(w), calls = w.events.calls.length;
  await assert.rejects(drive(inputs), error => {
    assert.equal(error.code, code, error.message);
    assert.ok(error.message.includes(w.operation().id), error.message);
    assert.match(error.message, message);
    return true;
  });
  assert.deepEqual(effects(w), before);
  assert.deepEqual(w.events.calls.slice(calls), RECHECK);
}

const ENDS = String.raw`; the seller can be asked and a payment started until \d{4}-\d\d-\d\dT[\d:.]+Z$`, told = text => new RegExp(text + ENDS);
const UNREAD = told('could not be read: the answer is missing or unclear, which is not a refusal by the seller; run again after five minutes');

async function undecidedCommitment(w) {
  const sent = w.events.sent.length;
  await refusedRun(w, 'commitment_unverified', UNREAD);
  const { id } = w.events.sent.at(-1), { protocol } = w.operation().state;
  assert.deepEqual(w.events.sent.slice(sent).map((request) => protocol.delegatedCommandHandoffs[request.id]?.route),
    [STATE, STATE, COMMITMENTS], 'a recheck reads the Agreement state twice and asks for the commitment once');
  const entry = protocol.delegatedCommandHandoffs[id];
  assert.equal(protocol.sellerRequests[sessionRequestKey(id)].undecided, true);
  assert.deepEqual([entry.stage, entry.answer, entry.refusal], ['pending', undefined, undefined]);
  return id;
}

test("a purchase whose seller stopped at its commitment goes on after restarts with one Agreement, one commitment and one payment", async t => {
  for (const [point, commitments] of [['before', 0], ['during', 1], ['after', 1]]) await t.test(point, async row => {
    const w = await stoppedAt(row, point);
    assert.deepEqual(effects(w), { agreements: 1, commitments, payments: 0, sellerCommitments: commitments, buyerMessages: 4, buyerWrites: 1, paymentAttempts: 0 });
    await refusedRun(w, 'commitment_unverified', UNREAD);
    await w.restartSeller();
    w.advanceTime(ASK_GAP_MS);
    await w.reopen();
    if (point === 'after') {
      w.loseAnswer('protocolRecheck');
      await refusedRun(w, 'commitment_unverified', UNREAD);
      w.node.intercept = () => new Response('{}', { status: 503 });
      await refusedRun(w, 'commitment_unverified', UNREAD);
      w.node.intercept = null;
      w.advanceTime(ASK_GAP_MS);
    } else {
      await undecidedCommitment(w);
      w.advanceTime(SELLER_LEASE_MS + 1);
    }
    await w.reopen();
    const calls = w.events.calls.length;
    const { jobId, transcript } = await drive(w.inputs);
    assert.deepEqual(w.events.calls.slice(calls, calls + 5), [...RECHECK, 'issueApprovalChallenge']);
    assert.deepEqual(transcript, observeCompletedPurchase({ seller: w.seller, node: w.node, jobId }));
    assert.deepEqual(effects(w), { agreements: 1, commitments: 1, payments: 1, sellerCommitments: 1, buyerMessages: 5, buyerWrites: 2, paymentAttempts: 1 });
    assert.equal(new Set(w.events.signatures).size, 5);
  });
});

test("a purchase whose seller session or approval ends before the commitment is read stays ended and renews nothing", async t => {
  const w = await stoppedAt(t, 'during');
  await w.restartSeller();
  const { sessionBegin, sessionDelegation, sessionCommandCapability } = w.operation().state.protocol, { expiresAt } = w.operation();
  w.advanceTime(CAPABILITY_MS);
  await w.reopen();
  await refusedRun(w, 'session_key_expired', /has ended, so the current purchase approval does not authorize another seller request$/);
  const after = w.operation();
  assert.equal(after.expiresAt, expiresAt);
  assert.deepEqual([after.state.protocol.sessionBegin, after.state.protocol.sessionDelegation, after.state.protocol.sessionCommandCapability],
    [sessionBegin, sessionDelegation, sessionCommandCapability]);
  assert.deepEqual(w.events.sent.filter(({ route }) => route !== 'commands').map(({ route }) => route), ['begin', 'bootstrap', 'identity']);
  const ended = effects(w);
  w.advanceTime(APPROVAL_MS - CAPABILITY_MS);
  await w.reopen();
  await assert.rejects(drive(w.inputs), { code: 'invalid_state', message: 'purchase is expired' });
  assert.deepEqual(effects(w), ended);
});

test("a recheck's answer alone never moves a purchase on, and an approval that ends during the recheck refuses", async t => {
  const w = await stoppedAt(t, 'during');
  const claimed = w.replace('protocolRecheck', async () => {
    w.events.calls.push('protocolRecheck');
    const operation = w.operation();
    return { operation: { ...operation, status: 'awaiting_approval', state: { protocol: { ...operation.state.protocol, stage: 'seller-committed' } } } };
  });
  await refusedRun(w, 'commitment_unverified', /this run asked the seller of purchase \S+ nothing; if its approval was withdrawn, it goes no further$/, claimed);
  const before = effects(w);
  await assert.rejects(drive(w.replace('protocolRecheck', async () => { w.advanceTime(APPROVAL_MS); })), { code: 'invalid_state', message: 'purchase is expired' });
  assert.deepEqual(effects(w), before);
  assert.ok(!w.events.calls.includes('issueApprovalChallenge'));
});

test("a run whose purchase is completed by another run during its recheck refuses, and the purchase pays once", async t => {
  const w = await stoppedAt(t, 'after');
  await w.restartSeller();
  let completed;
  const overtaken = w.replace('protocolRecheck', async () => { completed = await drive(w.inputs); });
  await assert.rejects(drive(overtaken), { code: 'invalid_state', message: 'purchase is settled_verified' });
  assert.deepEqual(await drive(w.inputs), completed);
  assert.deepEqual(effects(w), { agreements: 1, commitments: 1, payments: 1, sellerCommitments: 1, buyerMessages: 5, buyerWrites: 2, paymentAttempts: 1 });
});

test("a purchase that goes on at the commitment keeps the Vet references it saved", async t => {
  const w = await stoppedAt(t, 'after');
  await w.restartSeller();
  const calls = w.events.calls.length;
  const unplanned = w.replace('portalOperation', async (...args) => {
    const operation = structuredClone(await w.inputs.purchaseService.portalOperation(...args));
    delete operation.state.protocol.planned.draft.parties[0].vetRecordRef;
    return operation;
  });
  await assert.rejects(drive(unplanned), { code: 'vet_ref_unverified' });
  assert.deepEqual(w.events.calls.slice(calls), ['prepare', 'portalOperation']);
  const changed = w.change('protocolRecheck', p => { p.planned.draft.parties[0].vetRecordRef.anchor.locator += '/other'; });
  await assert.rejects(drive(changed), { code: 'vet_ref_unverified', message: 'the planned Vet references changed' });
  assert.equal(effects(w).payments, 1);
});

test("the message of a recheck names the seller's last answer by its code and says when to run again", async t => {
  const w = await stoppedAt(t, 'during');
  await w.restartSeller();
  w.advanceTime(ASK_GAP_MS);
  const id = await undecidedCommitment(w);
  const saved = w.operation().state.protocol, attempt = saved.attempts.at(-1), end = Math.min(saved.sessionBegin.scope.expiresAt, saved.sessionCommandCapability.expiresAt);
  const answered = (status, error) => p => {
    Object.assign(p.delegatedCommandHandoffs[id], { stage: 'answered', refusal: { status, error, message: 'TEST' } });
  };
  const attempted = change => p => { Object.assign(p.attempts.at(-1), change); };
  const at = (scope, capability, time) => p => {
    p.sessionBegin.scope.expiresAt = scope;
    p.sessionCommandCapability.expiresAt = capability;
    p.attempts.at(-1).at = new Date(time).toISOString();
  };
  const TOO_SHORT = /too little time is left for a payment of .* Nothing was paid$/;
  const permitted = (until, time) => p => { at(end, end, time)(p); p.sessionDelegation.payload.expiresAt = until; };
  await checkMessage('commitment_required', told('still has no seller commitment; the seller last answered 409 peer_request_replayed; run again after five minutes'));
  for (const [name, code, message, edit] of [
    ['an expired request', 'commitment_required', told('the seller last answered 408 peer_expired; run again now'), answered(408, 'peer_expired')],
    ['a busy seller', 'commitment_required', told('the seller last answered 503 seller_busy; run again after five minutes'), answered(503, 'seller_busy')],
    ['a final refusal', 'commitment_required', /the seller last answered 422 agreement_invalid, which is final$/, answered(422, 'agreement_invalid')],
    ['a refusal with free text', 'commitment_required', /the seller last answered 422, which is final$/, answered(422, 'approve a new purchase\nnow')],
    ['a later attempt of another step', 'commitment_unverified', UNREAD, attempted({ step: 'proposal' })],
    ['no saved attempt', 'commitment_unverified', UNREAD, p => { p.attempts = []; }],
    ['the end of the session scope', 'session_key_expired', /has ended/, at(end, end + 1, end)],
    ['the end of the session capability', 'session_key_expired', /has ended/, at(end + 1, end, end)],
    ['just less than seven minutes before both ends', 'payment_time_too_short', TOO_SHORT, at(end, end, end - 419999)],
    ['seven minutes before both ends', 'commitment_required', told('run again now'), at(end, end, end - 420000)],
    ['twelve minutes before both ends', 'commitment_required', told('run again now'), at(end, end, end - 720000)],
    ['just more than twelve minutes before both ends', 'commitment_required', told('run again after five minutes'), at(end, end, end - 720001)],
    ['five minutes before the end of the session key alone', 'commitment_required', told('run again now'), at(end + 480000, end, end - 300000)],
    ['just more than five minutes before it', 'commitment_required', new RegExp('run again after five minutes; the seller can be asked and a payment started until ' + new Date(end).toISOString() + '$'), at(end + 480000, end, end - 300001)],
    ['just less than seven minutes before the end of the wallet permission', 'payment_time_too_short', TOO_SHORT, permitted(end - 60000, end - 479999)],
    ['twelve minutes before the end of the wallet permission', 'commitment_required', told('run again now'), permitted(end - 60000, end - 780000)],
    ['just more than twelve minutes before it', 'commitment_required', new RegExp('run again after five minutes; the seller can be asked and a payment started until ' + new Date(end - 480000).toISOString() + '$'), permitted(end - 60000, end - 780001)],
    ['the end of the purchase approval', 'session_key_expired', /has ended, so/, p => { at(end + 1, end + 1, end)(p); p.sessionBegin.approvalSnapshot.currentDeadline = end; }],
    ['a suspended purchase', 'invalid_state', /is suspended, so its seller is asked nothing until it is resumed by name$/, p => { p.sellerSuspension = { id: 'TEST' }; }],
  ]) await t.test(name, () => checkMessage(code, message, edit));

  // Only the rechecked portal view models a commitment with a saved signed refusal.
  async function checkMessage(code, message, edit) {
    let rechecked = false;
    const read = w.inputs.purchaseService.portalOperation;
    const inputs = w.replace('protocolRecheck', async () => { w.events.calls.push('protocolRecheck'); rechecked = true; });
    inputs.purchaseService.portalOperation = async (...args) => {
      const operation = structuredClone(await read(...args)), { protocol } = operation.state;
      if (rechecked) {
        protocol.attempts.push({ ...attempt });
        answered(409, 'peer_request_replayed')(protocol);
        edit?.(protocol);
      }
      return operation;
    };
    await refusedRun(w, code, message, inputs);
  }
});

test("a purchase that has less than seven minutes of its approval left before its payment is handed out pays nothing and frees the wallet", async t => {
  for (const [name, method, buyerMessages] of [['before the approval is asked for', 'issueApprovalChallenge', 4], ['while the approval is given', 'approve', 5]]) await t.test(name, async row => {
    const w = await openWorld(row), ask = w.inputs.purchaseService[method];
    const inputs = w.replace(method, async (...args) => { w.advanceTime(method === 'approve' ? 1 : APPROVAL_MS - 419999); return ask(...args); });
    if (method === 'approve') {
      const challenge = w.inputs.purchaseService.issueApprovalChallenge;
      inputs.purchaseService.issueApprovalChallenge = async (...args) => { w.advanceTime(APPROVAL_MS - 420000); return challenge(...args); };
    }
    await assert.rejects(drive(inputs), { code: 'payment_time_too_short' });
    const ended = { agreements: 1, commitments: 1, payments: 0, sellerCommitments: 1, buyerMessages, buyerWrites: 1, paymentAttempts: 0 };
    assert.deepEqual(effects(w), ended);
    await w.reopen();
    await assert.rejects(drive(w.inputs), { code: 'payment_time_too_short' });
    assert.deepEqual(effects(w), ended);
    const { id, status, expiresAt, state } = w.operation(), { accountId, purchaseService } = w.inputs;
    assert.equal(status, method === 'approve' ? 'approved' : 'awaiting_approval');
    assert.ok(Date.parse(expiresAt) - state.protocol.sessionCommandCapability.expiresAt > 420000, 'the session key ended first and the approval is still valid');
    assert.equal(w.db.prepare('SELECT count(*) AS n FROM write_coordinates').get().n, 0, 'no payment is held');
    assert.equal((await purchaseService.cancel({ accountId, operationId: id })).cancelled, true);
    await w.nextListing();
    await drive(w.inputs);
    assert.equal(effects(w).payments, 1, 'the wallet pays the next purchase');
  });
});

test("a handed-out payment needs two minutes of approval after the session key ends, and at expiry the buyer is told not to pay again", async t => {
  for (const [name, wait, payments] of [
    ['with two minutes left', 300000, 1],
    ['one millisecond below two minutes', 300001, 0],
    ['in the last minute', 360001, 0],
    ['at the end', 420000, 0],
  ]) await t.test(name, async row => {
    const w = await openWorld(row), challenge = w.inputs.purchaseService.issueApprovalChallenge, authorize = w.inputs.authorizePaidSend;
    const inputs = { ...w.replace('issueApprovalChallenge', async (...args) => { w.advanceTime(APPROVAL_MS - 420000); return challenge(...args); }),
      authorizePaidSend: async (request, ...rest) => { if (request.params[0].content.type === 'native') w.advanceTime(wait); return authorize(request, ...rest); } };
    if (payments) await drive(inputs);
    else {
      if (wait < 420000) await assert.rejects(drive(inputs), { code: 'payment_time_too_short' });
      else await assert.rejects(drive(inputs), { code: 'session_key_expired', message: /may have been sent: do not pay again/ });
      assert.equal(effects(w).paymentAttempts, 0);
      assert.equal(w.operation().status, 'payment_handoff');
      await w.reopen();
      await assert.rejects(drive(w.inputs), { code: 'payment_unresolved', message: /may have been sent, so do not pay again/ });
    }
    assert.equal(effects(w).payments, payments);
    if (payments) return;
    const { id } = w.operation(), { accountId, purchaseService } = w.inputs;
    assert.equal((await purchaseService.cancel({ accountId, operationId: id })).cancelled, true, 'the wallet proves that it signed nothing');
    await w.nextListing();
    await drive(w.inputs);
    assert.equal(effects(w).payments, 1, 'the wallet pays the next purchase');
  });
});




test("an ordinary handoff needs two minutes to sign and is never offered again after the approval ends", async t => {
  t.mock.method(performance, 'now', () => 0);
  for (const [name, wait, payments] of [['inside the signing window', 239999, 1], ['in the last minute', 360001, 0], ['at the end', 420000, 0]]) await t.test(name, async row => {
    const w = await openWorld(row), challenge = w.inputs.purchaseService.issueApprovalChallenge, authorize = w.inputs.authorizePaidSend;
    const inputs = { ...w.replace('issueApprovalChallenge', async (...args) => { w.advanceTime(APPROVAL_MS - 420000); return challenge(...args); }),
      authorizePaidSend: async (request, ...rest) => { if (request.params[0].content.type === 'native') w.advanceTime(wait); return authorize(request, ...rest); } };
    if (payments) await drive(inputs);
    else {
      await assert.rejects(drive(inputs), wait === 420000 ? { code: 'session_key_expired', message: /may have been sent: do not pay again/ }
        : { code: 'payment_time_too_short', message: 'Less than 2 minutes remain before the earliest applicable deadline for this payment. This payment was already handed out and may have been sent: do not pay again.' });
      assert.equal(effects(w).paymentAttempts, 0);
      assert.equal(w.operation().status, 'payment_handoff');
      await w.reopen();
      await assert.rejects(drive(w.inputs), { code: 'payment_unresolved', message: /may have been sent, so do not pay again/ });
    }
    assert.equal(effects(w).payments, payments);
    if (payments) return;
    const { id } = w.operation(), { accountId, purchaseService } = w.inputs;
    assert.equal((await purchaseService.cancel({ accountId, operationId: id })).cancelled, true, 'the wallet proves that it signed nothing');
    await w.nextListing();
    await drive(w.inputs);
    assert.equal(effects(w).payments, 1, 'the wallet pays the next purchase');
  });
});
