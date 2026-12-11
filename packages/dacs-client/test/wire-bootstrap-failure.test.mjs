// How a bootstrap that the seller refused or failed ends a purchase, through the client's public purchase service against the
// real delegated seller host. The context step reads the seller's answer to its context command through the DEM delivery route
// caller; each test changes that answer at the front and signs it again with the seller's key, so it still authenticates.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as wire from '@kynesyslabs/dacs/wire';

// Seller source loads after the kit guard fixture; the buyer world installs its admission double before any client source.
await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { delegatedBuyerWorld } = await import('./helpers/delegated-buyer-world.mjs');
const { resignedAnswer } = await import('./helpers/resigned-answer.mjs');
const { DEM_DELIVERY_CONTEXT_SOURCE } = await import('../src/dacs/dem-delivery-context-consumer.mjs');
const { FAILED_BOOTSTRAP_CODES } = await import('../src/dacs/bootstrap-outcome.mjs');
const { purchaseNext } = await import('../src/index.mjs');

const { context: CONTEXT, contextChallenge: CHALLENGE } = wire.DACS_SELLER_HTTP_PATHS;
const { begin: BEGIN, bootstrap: BOOTSTRAP, identity: IDENTITY, commands: COMMANDS } = wire.DACS_SELLER_SESSION_PATHS;
const FRESH_START = /start a new purchase/i;
const NO_WORK_CLAIM = /nothing was (?:sent|written)|did no work|wrote nothing/i;
const CHALLENGE_LIMIT_WINDOW_MS = 60 * 60 * 1000;
const refusal = (expected) => (error) => { assert.equal(error.code, expected); return true; };
const protocolOf = (w, p) => w.stored(p.id).state.protocol;

/** The seller's signed context answer of a refusal: the rejected context answer the buyer keeps for `code` under `status`. */
const refusedWith = (code, status, message, cause) => () => ({ disposition: 'rejected', reason: `${code}: ${message}`, code, status, ...(cause ? { cause } : {}) });
/** The seller's signed command refusal of the context route under `status`: its own error code and message, no context answer. */
const refusedCommand = (code, status, message) => () => ({ error: code, message });
const failedBootstrap = (code, cause) => refusedWith(code, 409, `TEST the seller refused ${code}`, cause);
const vetNonPass = (errorClass = 'counterparty', extra = {}) => () => ({ disposition: 'rejected', reason: 'TEST the buyer Vet did not pass', code: 'party_vet_non_pass', errorClass, ...extra });

/** The delegated world; `contextPurchase()` seeds a purchase that binds the DEM delivery context, and `answer(replace, status)` changes the next context answer. */
async function contextWorld(t) {
  const w = await delegatedBuyerWorld(t, { resolvers: 'delegated-only' });
  return Object.assign(w, { contextPurchase: () => w.purchase({ agreementContext: DEM_DELIVERY_CONTEXT_SOURCE }), answer: (replace, status = 200) => w.changeNext(CONTEXT, resignedAnswer(w, replace, status)) });
}

/** Runs the bootstrap through the seller's challenge and returns the wallet's presentation signature. */
async function presented(w, p) {
  const begin = await p.call('agreementBeginRequest', { address: w.address });
  await p.call('agreementBeginAccept', { buyerProofSignature: w.walletSign(begin.message) });
  const identity = await p.call('agreementIdentity', { address: w.address });
  const delegation = await p.call('agreementDelegation', { delegationSignature: w.walletSign(identity.delegation.message) });
  return w.walletSign(delegation.message);
}
/** Runs the bootstrap to the context step: the presentation is accepted; returns its signature. */
async function toContextStep(w, p) {
  const signature = await presented(w, p);
  await p.call('agreementIdentityAccept', { presentationSignature: signature });
  return signature;
}
/** Accepts the next context answer `replace` makes at `status` and plans: the plan step reads the saved answer, or classifies the
 * signed command refusal the context step threw. */
async function planOn(w, p, signature, replace, status = 200) {
  w.answer(replace, status);
  await p.call('agreementContextAccept').catch(() => {});
  return p.call('agreementPlan', { signature });
}

/** Everything that would show a new seller request or wallet message. */
const activity = (w) => ({ signatures: w.signatures(), sent: [BEGIN, BOOTSTRAP, IDENTITY, COMMANDS].map((path) => w.sent(path).length) });

/** Each bootstrap step on an ended purchase refuses with the end's code and sends and asks nothing. */
async function assertStaysEnded(w, p, code, signature) {
  const before = activity(w);
  await assert.rejects(p.call('agreementIdentity', { address: w.address }), refusal(code));
  await assert.rejects(p.call('agreementDelegation', { delegationSignature: signature }), refusal(code));
  await assert.rejects(p.call('agreementIdentityAccept', { presentationSignature: signature }), refusal(code));
  await assert.rejects(p.call('agreementContextAccept'), refusal(code));
  await assert.rejects(p.call('agreementPlan', { signature }), refusal(code));
  assert.deepEqual(activity(w), before, 'nothing is sent or asked of the wallet');
}

const isTerminal = ({ state }) => state?.protocol?.bootstrapEnd !== undefined;
const terminalEvents = (w, p) => w.events(p.id).filter((event) => ['bootstrap-failed', 'agreement-rejected'].includes(event.data.stage));

test("a definite failed bootstrap through the real consumer and public service ends the purchase bootstrap-failed with the seller's code, offers an explicit fresh Start with a new job, challenge and delegation, and prompts the wallet 0 times until the user starts", async (t) => {
  const w = await contextWorld(t), p = w.contextPurchase();
  const signature = await toContextStep(w, p);
  const ended = protocolOf(w, p);
  await assert.rejects(planOn(w, p, signature, refusedCommand('context_job_closed', 409, 'TEST the seller refused context_job_closed'), 409), refusal('context_job_closed'));

  const row = w.stored(p.id);
  assert.equal(row.status, 'agreement_rejected');
  assert.equal(row.state.protocol.stage, 'bootstrap-failed');
  assert.deepEqual(row.state.protocol.bootstrapEnd, { kind: 'failed-bootstrap', code: 'context_job_closed', status: 409 });
  assert.match(purchaseNext(row), FRESH_START);
  await assertStaysEnded(w, p, 'context_job_closed', signature);
  assert.equal(w.commandSends(CONTEXT).length, 1, 'the context command was sent once');

  // Only the user starts the new purchase: its own job, delegation and seller challenge.
  const fresh = w.contextPurchase();
  await presented(w, fresh);
  const next = protocolOf(w, fresh);
  assert.notEqual(fresh.jobId, row.terms.protocol.jobId);
  assert.notDeepEqual(next.sessionDelegation.payload, ended.sessionDelegation.payload);
  assert.notEqual(next.challenge.sessionNonce, ended.challenge.sessionNonce);
  assert.equal(w.sent(BOOTSTRAP).length, 2);
});

test("context_challenge_consumed after the client's own context timeout stops the job and records no claim that the seller did no work", async (t) => {
  const w = await contextWorld(t), p = w.contextPurchase();
  const signature = await toContextStep(w, p);
  w.gate(CONTEXT, 'lose-answer');
  await assert.rejects(p.call('agreementContextAccept'));
  assert.equal(w.stored(p.id).status, 'agreement_pending', 'an unknown answer ends nothing');

  const error = await planOn(w, p, signature, failedBootstrap('context_challenge_consumed')).catch((thrown) => thrown);
  assert.equal(error.code, 'context_challenge_consumed');
  assert.doesNotMatch(error.message, NO_WORK_CLAIM);
  const row = w.stored(p.id), attempts = row.state.protocol.attempts.filter((attempt) => attempt.step === 'agreement-context');
  assert.equal(row.status, 'agreement_rejected');
  assert.equal(row.state.protocol.stage, 'bootstrap-failed');
  assert.equal(attempts.at(-1).outcome, 'rejected');
  assert.ok(attempts.every((attempt) => !('written' in attempt)), 'no attempt claims nothing was written');
  assert.doesNotMatch(purchaseNext(row), NO_WORK_CLAIM);
  assert.equal(new Set(w.commandSends(CONTEXT).map((sent) => sent.requestId)).size, 1, 'the retry resent the same context command');
});

test('a Vet non-pass keeps party_vet_non_pass and its errorClass through captureAnswer, moves to agreement_rejected, and makes no Agreement signature or anchor and offers no fresh Start', async (t) => {
  const w = await contextWorld(t), p = w.contextPurchase();
  const signature = await toContextStep(w, p);
  await assert.rejects(planOn(w, p, signature, vetNonPass('permanent')), refusal('party_vet_non_pass'));

  const row = w.stored(p.id), saved = row.state.protocol;
  assert.equal(row.status, 'agreement_rejected');
  assert.equal(saved.stage, 'agreement-rejected');
  assert.deepEqual(saved.bootstrapEnd, { kind: 'vet-non-pass', code: 'party_vet_non_pass', errorClass: 'permanent', reason: 'TEST the buyer Vet did not pass' });
  assert.equal(saved.planned, undefined, 'no Agreement was planned for signing');
  assert.equal(saved.agreement, undefined, 'no Agreement was signed or anchored');
  assert.deepEqual(w.commandSends().map((sent) => sent.route), [CHALLENGE, CONTEXT], 'no command after the context');
  assert.doesNotMatch(purchaseNext(row), /new purchase|start again|fresh/i);
});

test('a party_vet_non_pass answer with an errorClass outside counterparty and permanent, or with extra members, stays held indeterminate', async (t) => {
  const w = await contextWorld(t);
  for (const answer of [vetNonPass('transient'), vetNonPass('counterparty', { detail: 'TEST extra member' })]) {
    const p = w.contextPurchase(), signature = await toContextStep(w, p);
    await assert.rejects(planOn(w, p, signature, answer), refusal('agreement_context_held'));
    const row = w.stored(p.id);
    assert.equal(row.status, 'agreement_pending');
    assert.equal(row.state.protocol.bootstrapEnd, undefined);
    assert.equal(row.state.protocol.attempts.at(-1).outcome, 'indeterminate');
  }
});

test('after a restart and on repeated requests both terminal states stay, nothing is retried, and no wallet prompt appears; the stored code, cause and errorClass equal the originals', async (t) => {
  const w = await contextWorld(t);
  const refused = w.contextPurchase(), failed = w.contextPurchase();
  const refusedSignature = await toContextStep(w, refused), failedSignature = await toContextStep(w, failed);
  await assert.rejects(planOn(w, refused, refusedSignature, vetNonPass('counterparty')), refusal('party_vet_non_pass'));
  await assert.rejects(planOn(w, failed, failedSignature, failedBootstrap('context_challenge_failed', 'TEST-vet-source-unavailable')), refusal('context_challenge_failed'));
  const originals = [protocolOf(w, refused).bootstrapEnd, protocolOf(w, failed).bootstrapEnd];
  assert.deepEqual(originals, [
    { kind: 'vet-non-pass', code: 'party_vet_non_pass', errorClass: 'counterparty', reason: 'TEST the buyer Vet did not pass' },
    { kind: 'failed-bootstrap', code: 'context_challenge_failed', status: 409, cause: 'TEST-vet-source-unavailable' },
  ]);

  w.restart();
  for (let repeat = 0; repeat < 2; repeat++) {
    await assertStaysEnded(w, refused, 'party_vet_non_pass', refusedSignature);
    await assertStaysEnded(w, failed, 'context_challenge_failed', failedSignature);
  }
  assert.deepEqual([protocolOf(w, refused).bootstrapEnd, protocolOf(w, failed).bootstrapEnd], originals);
  assert.deepEqual([w.stored(refused.id).status, w.stored(failed.id).status], ['agreement_rejected', 'agreement_rejected']);
  assert.deepEqual([protocolOf(w, refused).stage, protocolOf(w, failed).stage], ['agreement-rejected', 'bootstrap-failed']);
});

test('a classified failure thrown by the resolver keeps its code and cause instead of becoming generic held text', async (t) => {
  const w = await contextWorld(t), p = w.contextPurchase();
  const signature = await toContextStep(w, p);
  await assert.rejects(planOn(w, p, signature, failedBootstrap('context_challenge_failed', 'TEST-vet-source-unavailable')), refusal('context_challenge_failed'));
  const saved = protocolOf(w, p);
  assert.deepEqual(saved.bootstrapEnd, { kind: 'failed-bootstrap', code: 'context_challenge_failed', status: 409, cause: 'TEST-vet-source-unavailable' });
  const attempt = saved.attempts.at(-1);
  assert.match(attempt.reason, /^context_challenge_failed: /);
  assert.doesNotMatch(attempt.reason, /DEM delivery context failed/);
});

test('an unused challenge that expired before the presentation was accepted ends the bootstrap bootstrap-failed with the fresh-Start guidance', async (t) => {
  const w = await contextWorld(t), p = w.contextPurchase();
  const signature = await presented(w, p);
  w.advanceBoth(protocolOf(w, p).challenge.expiresAt - w.now());
  await assert.rejects(p.call('agreementIdentityAccept', { presentationSignature: signature }), refusal('context_challenge_expired'));

  const row = w.stored(p.id);
  assert.equal(row.status, 'agreement_rejected');
  assert.equal(row.state.protocol.stage, 'bootstrap-failed');
  assert.deepEqual(row.state.protocol.bootstrapEnd, { kind: 'failed-bootstrap', code: 'context_challenge_expired', local: true });
  assert.equal(row.state.protocol.buyerBundle, undefined, 'the presentation was never accepted');
  assert.equal(w.sent(IDENTITY).length + w.sent(COMMANDS).length, 0, 'no identity or context command was sent');
  assert.match(purchaseNext(row), FRESH_START);
  await assertStaysEnded(w, p, 'context_challenge_expired', signature);
});

test('a terminal transition that loses its compare-and-set to a concurrent stage change adopts the stored row and makes no second transition', async (t) => {
  const w = await contextWorld(t), p = w.contextPurchase();
  const signature = await toContextStep(w, p), rival = w.secondService().service;
  w.answer(vetNonPass());
  await p.call('agreementContextAccept');
  // Another process plans the same purchase at once: both read the saved answer, and its terminal write lands first.
  const plans = await Promise.allSettled([p.call('agreementPlan', { signature }), rival.agreementPlan({ operationId: p.id, token: p.token, signature })]);
  for (const plan of plans) assert.equal(plan.reason?.code, 'party_vet_non_pass', 'each process ends with the stored code');
  assert.deepEqual(protocolOf(w, p).bootstrapEnd, { kind: 'vet-non-pass', code: 'party_vet_non_pass', errorClass: 'counterparty', reason: 'TEST the buyer Vet did not pass' }, 'the stored end is adopted');
  assert.equal(terminalEvents(w, p).length, 1, 'no second transition');
});

test('no signed refusal on a dispatched context request records "wrote nothing": a table of each failed-bootstrap code, context_challenge_consumed, peer_job_invalid, peer_job_mismatch, another signed 4xx with an error, and a 429; the six context codes and the 429 are a definite failed bootstrap, the others a definite refusal; none sets written: false; earlier dispatches and any compensation or readback decision are preserved', async (t) => {
  const w = await contextWorld(t);
  const rows = [
    ...FAILED_BOOTSTRAP_CODES.map((code) => ({ code, status: 409, message: `TEST the seller refused ${code}`, ends: { kind: 'failed-bootstrap', code, status: 409 } })),
    { code: 'seller_rate_limited', status: 429, message: 'TEST the seller is busy', ends: { kind: 'failed-bootstrap', code: 'seller_rate_limited', status: 429 } },
    { code: 'peer_job_invalid', status: 400, message: 'TEST invalid job', ends: null },
    { code: 'peer_job_mismatch', status: 409, message: 'TEST another job', ends: null },
    { code: 'TEST_other_refusal', status: 403, message: 'TEST refused', ends: null },
  ];
  for (const { code, status, message, ends } of rows) {
    // The seller limits each buyer's context challenges per hour, so each row starts an hour later.
    w.advanceBoth(CHALLENGE_LIMIT_WINDOW_MS);
    const p = w.contextPurchase(), signature = await toContextStep(w, p);
    w.gate(CONTEXT, 'lose-answer');
    await assert.rejects(p.call('agreementContextAccept'));
    const earlier = protocolOf(w, p).attempts;
    await assert.rejects(planOn(w, p, signature, refusedCommand(code, status, message), status), refusal(ends ? code : 'agreement_context_held'));

    const row = w.stored(p.id), saved = row.state.protocol, last = saved.attempts.at(-1);
    assert.equal(row.status, ends ? 'agreement_rejected' : 'agreement_pending', code);
    assert.deepEqual(saved.bootstrapEnd, ends ?? undefined, code);
    assert.deepEqual(saved.attempts.slice(0, earlier.length), earlier, 'earlier dispatch notes stay');
    assert.equal(last.outcome, 'rejected');
    assert.ok(last.reason.startsWith(`${code}: `), 'the attempt names the seller code');
    assert.ok(saved.attempts.every((attempt) => !('written' in attempt)), `${code} claims nothing about seller writes`);
  }
});

test('a cut between a verified definite answer and the terminal write ends the purchase once on the next explicit call with no wallet prompt', async (t) => {
  const w = await contextWorld(t), p = w.contextPurchase();
  const signature = await toContextStep(w, p);
  const earlier = protocolOf(w, p).attempts;
  w.failWrites(isTerminal);
  await assert.rejects(planOn(w, p, signature, failedBootstrap('context_challenge_mismatch')), /TEST the process stops/);
  w.failWrites(null);
  assert.equal(w.stored(p.id).status, 'agreement_pending');

  w.restart();
  const before = activity(w);
  await assert.rejects(p.call('agreementPlan', { signature }), refusal('context_challenge_mismatch'));
  assert.deepEqual(activity(w), before, 'the saved answer ends the purchase and nothing is sent or asked');
  assert.equal(w.stored(p.id).status, 'agreement_rejected');
  assert.equal(terminalEvents(w, p).length, 1, 'the purchase ended once');
  assert.deepEqual(protocolOf(w, p).attempts.slice(0, earlier.length), earlier);
  await assertStaysEnded(w, p, 'context_challenge_mismatch', signature);
});

test('status and cause land in one write; a write failure leaves neither', async (t) => {
  const w = await contextWorld(t), p = w.contextPurchase();
  const signature = await toContextStep(w, p);
  const stage = protocolOf(w, p).stage;
  let failedWrite;
  w.failWrites((write) => { if (!isTerminal(write)) return false; failedWrite = write; return true; });
  await assert.rejects(planOn(w, p, signature, failedBootstrap('context_challenge_failed', 'TEST-vet-source-unavailable')), /TEST the process stops/);
  w.failWrites(null);
  assert.deepEqual([failedWrite.state.protocol.bootstrapEnd.cause, failedWrite.data.stage], ['TEST-vet-source-unavailable', 'bootstrap-failed'], 'the one terminal write carries the cause');
  assert.equal(terminalEvents(w, p).length, 0, 'the status and event writes did not happen');
  const kept = w.stored(p.id);
  assert.equal(kept.status, 'agreement_pending');
  assert.equal(kept.state.protocol.stage, stage);
  assert.equal(kept.state.protocol.bootstrapEnd, undefined);

  await assert.rejects(p.call('agreementPlan', { signature }), refusal('context_challenge_failed'));
  const [end, ...more] = terminalEvents(w, p);
  assert.deepEqual(more, []);
  const row = w.stored(p.id);
  assert.equal(row.status, 'agreement_rejected');
  assert.equal(row.state.protocol.bootstrapEnd.cause, 'TEST-vet-source-unavailable');
  assert.equal(end.data.stage, 'bootstrap-failed', 'the status, stage and end were one write');
});

test('challenge expiry after the accepted presentation never ends the bootstrap; the stored bytes are retried', async (t) => {
  const w = await contextWorld(t), p = w.contextPurchase();
  const signature = await toContextStep(w, p);
  w.gate(CONTEXT, 'lose-answer');
  await assert.rejects(p.call('agreementContextAccept'));
  const accepted = protocolOf(w, p).buyerBundle;
  assert.ok(accepted, 'the presentation was accepted');

  // The seller's session capability ends with its challenge, so the resend past it is refused unsigned and nothing is kept from it.
  w.advanceBoth(protocolOf(w, p).challenge.expiresAt + 1 - w.now());
  await assert.rejects(p.call('agreementContextAccept'), refusal('seller_command_answer_invalid'));
  await assert.rejects(p.call('agreementPlan', { signature }), refusal('invalid_state'));
  const row = w.stored(p.id), [first, ...again] = w.sent(COMMANDS).filter((request) => JSON.parse(request.body.toString('utf8')).body.route === CONTEXT);
  assert.equal(row.status, 'agreement_pending');
  assert.equal(row.state.protocol.bootstrapEnd, undefined);
  assert.deepEqual(row.state.protocol.buyerBundle, accepted, 'the accepted presentation is kept unchanged');
  assert.ok(again.length === 1 && again[0].body.equals(first.body), 'the stored context command is sent again unchanged');
});

test('a terminal bootstrap refuses old operation snapshots without sending or returning wallet messages', async (t) => {
  const w = await contextWorld(t), p = w.contextPurchase();
  const signature = await toContextStep(w, p);
  w.answer(failedBootstrap('context_job_closed'));
  await p.call('agreementContextAccept');
  const stale = w.stored(p.id);
  await assert.rejects(w.protocol.planRequest(stale, signature), refusal('context_job_closed'));
  const before = activity(w);
  await assert.rejects(w.protocol.identityRequest(stale, w.address), refusal('context_job_closed'));
  await assert.rejects(w.protocol.agreementDelegation(stale, null), refusal('context_job_closed'));
  await assert.rejects(w.protocol.planRequest(stale, signature), refusal('context_job_closed'));
  assert.deepEqual(activity(w), before);
});
