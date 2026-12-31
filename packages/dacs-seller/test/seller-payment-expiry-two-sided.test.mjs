// The payment cases of seller-payment-expiry.test.mjs that hold for a two-sided order only. Its seller delivers before it records the
// payment evidence, answers with the saved delivery meanwhile, and finishes a recorded payment on its own.
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import 'better-sqlite3';
// The private build and its host are chosen before the SDK is loaded.
import { twoSidedHostSource as hostSource } from './helpers/two-sided-own-run.mjs';
const { sha256Hex } = await import('@kynesyslabs/dacs');
const { assertReceipt, assertUnsigned, atRead, attempts, expiryWorld, fencedWorld, HELD, lookUp, lookupState, ONE_OF_EACH, PAST_LEASE_MS, PAST_REQUEST_MS, PAYMENT_ANSWER_WAIT_MS,
  receiptAnswer, refusalOf, SESSION_MS, SWEEP_INTERVAL_MS, TWO_SIDED_POINTS, workEnded } = await import('./helpers/payment-expiry-world.mjs');
const { withKeyRefusals } = await import('./helpers/agent-signing.mjs');

// In a two-sided order the buyer signs the Vet record about the seller, and the seller keeps the opening request.
// `paymentWorkEnded()` resolves once the payment work of every command so far has ended: a command can be answered before its work ends.
async function twoSidedWorld(t, options = {}, world = expiryWorld) {
  const works = [];
  const w = await world(t, { hostSource, ...options, onAgent: (agent) => {
    const pay = agent.submitDelegatedPayment;
    agent.submitDelegatedPayment = (...input) => { const work = pay(...input); works.push(work); return work; };
  }, nativeOptions: { vetMode: 'counterparty', policyDigest: sha256Hex('TEST policy'), ...options.nativeOptions } });
  return { ...w, paymentWorkEnded: async () => {
    assert.notEqual(works.length, 0, 'a payment work was started');
    await Promise.allSettled(works);
    // The route writes the work's answer after it.
    for (let turn = 0; turn < 50; turn++) await new Promise(setImmediate);
  } };
}
async function until(what, holds, timeoutMs = 60_000) {
  const end = Date.now() + timeoutMs;
  while (!holds()) {
    if (Date.now() > end) throw new Error(`TEST timed out: ${what}`);
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  }
}

// The second command of a payment whose first attempt delivered nothing: it delivers before it records the payment evidence and answers with
// the saved delivery, while its work goes on. After it either nobody asks, or a third command does.
async function assertDeliveredFirst(w) {
  const held = w.holdSend(), second = await w.pay('second'), answer = second.json.result?.answer;
  assert.deepEqual([second.status, answer?.status, answer?.reason, answer?.deliveredEvidencePending?.delivery.status], [200, 'held', 'payment_evidence_pending', 'delivery-ready'], second.text);
  assert.deepEqual(Object.keys(answer.publicSignedCreates), [`dacs4:deliverable:${w.s.jobId}`]);
  await w.verifyPeer(second.text, second.peerHeader);
  await held.reached;
  assert.deepEqual(w.effects(), { ...ONE_OF_EACH, deliveryEvidence: 0 }, 'one delivery, then one payment evidence');
  held.release();
}
const LAST_STEPS = Object.entries({
  'and nobody asks again': async (w) => {
    await workEnded(w);
    w.advance(SWEEP_INTERVAL_MS);
    await until('the seller\'s own sweep finishes the order', () => { void w.sweep(); return w.agent().durableSessionOf(w.s.jobId).stage === 'delivered'; });
    await workEnded(w);
    const effects = w.effects();
    await assertReceipt(w, await w.pay('later'));
    assert.deepEqual([w.effects(), w.counts.evidenceSignatures, w.native.counts.resends], [effects, 2, 0], 'the later command only reads');
  },
  'and a third command asks': async (w) => { await workEnded(w); await assertReceipt(w, await receiptAnswer(w, 'third')); },
});

// KILL comes at the last read of the transfer, after the seller signed the delivery's source. Only the pass of the CREATE asks for the stop
// after that, so this world runs the shipped pass over the host's own boundary, as a wallet session does.
for (const [then, finish] of LAST_STEPS) test(`KILL still stops the delivery of a payment whose request has expired, ${then}`, async (t) => {
  const w = await twoSidedWorld(t, {}, fencedWorld), kill = join(w.native.dataDirectory, 'KILL');
  let passes = 0;
  w.held.release();
  w.beforeCreate(() => { passes++; });
  atRead(w, TWO_SIDED_POINTS['before the delivery is submitted'](w), () => { writeFileSync(kill, ''); w.advance(PAST_REQUEST_MS); });
  const stopped = await w.pay('first');
  assert.notEqual(stopped.status, 200, stopped.text);
  await w.paymentWorkEnded();
  assert.equal(passes, 1, 'the delivery reached its CREATE pass under KILL');
  assert.deepEqual(w.effects(), { transfers: 1, evidenceSigned: 0, evidenceSent: 0, evidence: 0, deliverable: 0, deliveryEvidence: 0 }, 'nothing is sent under KILL');
  rmSync(kill);
  w.advance(PAST_LEASE_MS);
  await assertDeliveredFirst(w);
  await finish(w);
  assert.deepEqual(w.effects(), ONE_OF_EACH);
});

for (const [then, finish] of LAST_STEPS) test(`an attempt that lost its lease signs and sends nothing more, and its successor finishes the payment once, ${then}`, async (t) => {
  const w = await twoSidedWorld(t);
  atRead(w, TWO_SIDED_POINTS['before the evidence is signed'](w), () => w.advance(PAST_LEASE_MS));
  const lost = await w.pay('first');
  assert.notEqual(lost.status, 200, lost.text);
  await w.paymentWorkEnded();
  assert.deepEqual(w.effects(), { transfers: 1, evidenceSigned: 0, evidenceSent: 0, evidence: 0, deliverable: 0, deliveryEvidence: 0 }, 'the lapsed attempt wrote nothing');
  await assertDeliveredFirst(w);
  await finish(w);
  assert.deepEqual(w.effects(), ONE_OF_EACH);
  assert.deepEqual(attempts(w), [{ status: null }, { status: 200 }], 'the successor owns the outcome');
});

for (const [what, purpose] of [['an early payment answer', 'payment-progress'], ['a payment refusal', 'refusal']]) {
  test(`${what} whose request expires while the read-only role's check waits is refused unsigned, and the next command is answered`, HELD, async (t) => {
    const check = { waits: false };
    check.reached = new Promise((resolve) => { check.reach = resolve; });
    check.released = new Promise((resolve) => { check.release = resolve; });
    t.after(() => check.release());
    // The shipped key signs the refusal of another payment's claim, so this world's signer follows the key's whole refusal rule.
    const w = await twoSidedWorld(t, { capabilities: (own) => { const built = withKeyRefusals(own); return { ...built, signer: { ...built.signer, readOnlyAnswerSigner: async (scope) => {
      const role = await built.signer.readOnlyAnswerSigner(scope);
      return { claim: role.claim, sign: async (bytes) => { if (check.waits && scope.purpose === purpose) { check.waits = false; check.reach(); await check.released; } return role.sign(bytes); } };
    } } }; } });
    const refused = purpose === 'refusal', body = refused ? { ...w.body, txHash: '1'.repeat(64) } : w.body;
    if (refused) await assertReceipt(w, await receiptAnswer(w, 'paid'));
    const held = refused ? null : w.holdObservation(), signatures = w.counts.responseSignatures;
    check.waits = true;
    const sent = w.pay('first', body);
    if (!refused) { await held.reached; w.advance(PAYMENT_ANSWER_WAIT_MS); }
    await check.reached;
    w.advance(PAST_REQUEST_MS);
    check.release();
    assertUnsigned(await sent, 408, 'peer_expired');
    assert.deepEqual([w.counts.responseSignatures - signatures, w.rowOf('first').state], [0, 'pending']);
    held?.release();
    await workEnded(w, 45_000);
    const next = await w.pay('second', body);
    if (refused) assert.deepEqual([next.status, refusalOf(next), next.peerHeader === null], [409, 'payment_already_recorded', false]);
    else await assertReceipt(w, next);
    assert.deepEqual(w.effects(), ONE_OF_EACH);
  });
}

test('a command and its lookup name the saved delivery before the evidence receipt', HELD, async (t) => {
  const w = await twoSidedWorld(t), held = w.holdSend(), first = w.pay('early');
  await held.reached;
  const early = await first, answer = early.json.result.answer;
  assert.equal(early.status, 200);
  assert.equal(answer.reason, 'payment_evidence_pending');
  assert.equal(answer.delivery, undefined);
  assert.equal(answer.deliveredEvidencePending.delivery.status, 'delivery-ready');
  assert.deepEqual(Object.keys(answer.publicSignedCreates), ['dacs4:deliverable:' + w.s.jobId]);
  await w.verifyPeer(early.text, early.peerHeader);
  const pending = lookupState(w), again = await w.pay('early');
  assert.deepEqual([again.status, again.text, again.peerHeader, again.derivedHeader], [200, early.text, early.peerHeader, early.derivedHeader]);
  assertUnsigned(await w.pay('early', { ...w.body, txHash: '1'.repeat(64) }), 409, 'seller_session_request_conflict');
  // A saved delivery that no longer matches the early answer is never hidden behind it.
  const original = w.agent().durableSessionOf;
  const whileSaved = async (change, check) => {
    const changed = t.mock.method(w.agent(), 'durableSessionOf', (jobId) => change(original(jobId)));
    try { check(await w.pay('early')); } finally { changed.mock.restore(); }
  };
  const refused = (answer) => assertUnsigned(answer, 503, 'seller_source_unavailable');
  const otherDelivery = (saved) => ({ ...saved, deliveryReady: { ...saved.deliveryReady, contentHash: '0'.repeat(64) } });
  // With the payment evidence saved and the delivery evidence still awaited, the early answer stays true for the same delivery only.
  const receiptSaved = (saved) => ({ ...saved, nativeEvidenceWork: { ...saved.nativeEvidenceWork, publicSignedProjectionJson: undefined, nativeReceipt: { status: 'TEST-saved' } } });
  await whileSaved(otherDelivery, refused);
  await whileSaved(receiptSaved, (answer) => assert.equal(answer.text, early.text));
  await whileSaved((saved) => otherDelivery(receiptSaved(saved)), refused);
  await whileSaved((saved) => ({ ...receiptSaved(saved), deliveryReady: null }), refused);
  assert.deepEqual(lookupState(w), pending, 'repeats started no work and left the signed command unchanged');
  assert.deepEqual(w.effects(), { ...ONE_OF_EACH, deliveryEvidence: 0 });
  held.release();
  await workEnded(w);
  const finished = lookupState(w), check = t.mock.method(w.agent(), 'revalidateCompletedAnswer');
  await assertReceipt(w, await w.pay('early'));
  assert.equal(check.mock.callCount(), 1);
  assert.deepEqual(lookupState(w), finished, 'the finished receipt was read without another payment attempt');
  w.advance(SESSION_MS);
  await assertReceipt(w, await lookUp(w, 'early'));
  assert.deepEqual(w.effects(), ONE_OF_EACH);
});
