// Delegated commands that reach a Base route through the installed `POST /dacs/v1/sessions/commands` route of a real delegated
// host: a completed answer replayed across a clean restart, a command stopped after its row is prepared or after its signed request
// is stored, two identical commands at once, and the longest request ID. A state read needs a held job, which an ordinary host on
// the same directory makes; the context commands run on the delegated host itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_LIMITS, DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { sellerCapabilityStore } from '../src/dacs/seller-delegated-capabilities.mjs';
import { SELLER_DERIVED_REQUEST_HEADER_MAX_LENGTH } from '../src/dacs/seller-delegated-commands.mjs';
import { createEffectCommandRows } from '../src/dacs/seller-effect-rows.mjs';
import { anchorAgreement, commandOf, commandRows, commandWorld, contextCommand, contextWorld, derivedOf, effectCommand, holdThroughOrdinaryHost, mint, openContext,
  peerVerifies, proposalOf, proposeAndAnchor, purchaseWorld, refused, restart, send, sentAnswer } from './helpers/delegated-command-world.mjs';

const { contextChallenge: CHALLENGE, context: CONTEXT, state: STATE, proposals: PROPOSALS, commitments: COMMITMENTS, payments: PAYMENTS, bundleRequest: BUNDLE_REQUEST,
  bundleCountersignature: COUNTERSIGNATURE } = DACS_SELLER_HTTP_PATHS;
const BARRIER = Symbol.for('TEST-command-barrier');
const LONGEST_REQUEST_ID = 'R'.repeat(128);

// The state command of session `s` under `requestId` for the job `held` (holdThroughOrdinaryHost) holds.
const stateCommand = (s, held, requestId = 'TEST-state') => commandOf(s, { requestId, payload: { transportIdentity: held.request.transportIdentity } });
// The signatures, dispatches and answer signatures since the last reset.
const effects = (w) => [w.spy.signer.length, w.spy.dispatches, w.spy.answerSigns];
// The one row of `requestId`.
const rowOf = (w, requestId) => commandRows(w).find((row) => row.requestId === requestId);
// A command that stops before its dispatch reaches the Base route answers this, and leaves its row pending.
const stoppedBeforeDispatch = (answer, leg) => refused(answer, 503, 'operation_uncertain', leg);
const stopBeforeDispatch = (w) => { w.faults.dispatch = () => { throw new Error('TEST the process stops before the dispatch'); }; };

test('seller command replay keeps one derived request across restart', async (t) => {
  const w = await commandWorld(t);
  const s = await mint(w);
  const held = await holdThroughOrdinaryHost(w, s);
  w.reset();
  const first = await send(w, stateCommand(s, held));
  assert.equal(first.status, 200, first.text);
  const row = rowOf(w, 'TEST-state');
  await restart(w);
  w.reset();
  const again = await send(w, stateCommand(s, held));
  assert.deepEqual(sentAnswer(again), sentAnswer(first));
  assert.deepEqual(commandRows(w), [row]);
  assert.deepEqual(effects(w), [0, 0, 0]);
  const { envelope, request } = derivedOf(again);
  assert.deepEqual([envelope.payload.nonce, envelope.payload.expiresAt, request.nonce, request.expiresAt], [row.nonce, row.expiresAt, row.nonce, row.expiresAt]);
  assert.equal(canonicalize(envelope), row.envelope, 'the stored signed request, not a rebuilt one');
  await peerVerifies(w, again);
});

test('a prepared command finishes once and a pending command is recovered', async (t) => {
  await t.test('a state command stopped after its row is prepared signs once after a restart, with the stored nonce and expiry', async (t) => {
    const w = await commandWorld(t);
    const s = await mint(w);
    const held = await holdThroughOrdinaryHost(w, s);
    w.faults.sign = () => { throw new Error('TEST the process stops before signing'); };
    refused(await send(w, stateCommand(s, held)), 503, 'operation_uncertain', 'the process stops before signing');
    const prepared = rowOf(w, 'TEST-state');
    assert.equal(prepared.state, 'prepared');
    await restart(w);
    w.reset();
    const answer = await send(w, stateCommand(s, held));
    assert.equal(answer.status, 200, answer.text);
    const completed = rowOf(w, 'TEST-state');
    assert.deepEqual([completed.state, completed.nonce, completed.expiresAt, commandRows(w).length], ['completed', prepared.nonce, prepared.expiresAt, 1]);
    assert.deepEqual(effects(w), [1, 1, 1]);
  });

  await t.test('a state command stopped after its signed request is stored dispatches those bytes after a restart, with no signature', async (t) => {
    const w = await commandWorld(t);
    const s = await mint(w);
    const held = await holdThroughOrdinaryHost(w, s);
    w.reset();
    stopBeforeDispatch(w);
    stoppedBeforeDispatch(await send(w, stateCommand(s, held)), 'the process stops before the dispatch');
    const pending = rowOf(w, 'TEST-state');
    assert.deepEqual([pending.state, w.spy.signer.length, w.spy.dispatches], ['pending', 1, 0]);
    await restart(w);
    w.reset();
    const answer = await send(w, stateCommand(s, held));
    assert.equal(answer.status, 200, answer.text);
    assert.equal(canonicalize(derivedOf(answer).envelope), pending.envelope);
    assert.deepEqual([rowOf(w, 'TEST-state').state, ...effects(w)], ['completed', 0, 1, 1]);
    await peerVerifies(w, answer);
  });

  await t.test('the context commands stopped after their signed requests are stored are dispatched once after a restart, with no signature', async (t) => {
    const w = await contextWorld(t);
    const s = await mint(w);
    const baseCalls = () => w.base.challenges.length + w.base.contexts.length;
    for (const [route, requestId] of [[CHALLENGE, 'TEST-challenge'], [CONTEXT, 'TEST-context']]) {
      w.reset();
      const before = baseCalls();
      stopBeforeDispatch(w);
      stoppedBeforeDispatch(await send(w, contextCommand(s, route, requestId)), route);
      const pending = rowOf(w, requestId);
      assert.deepEqual([pending.state, baseCalls() - before], ['pending', 0], route);
      await restart(w);
      w.reset();
      const answer = await send(w, contextCommand(s, route, requestId));
      assert.equal(answer.status, 200, answer.text);
      assert.equal(canonicalize(derivedOf(answer).envelope), pending.envelope, route);
      assert.deepEqual([rowOf(w, requestId).state, ...effects(w)], ['completed', 0, 1, 1], route);
      await peerVerifies(w, answer);
    }
    assert.deepEqual([w.base.challenges.length, w.base.contexts.length], [1, 1]);
    const [challenged] = w.base.challenges, [stepped] = w.base.contexts;
    assert.equal(challenged.request.nonce, rowOf(w, 'TEST-challenge').nonce, 'the stored request nonce');
    assert.equal(JSON.parse(stepped.body).buyerIdentityBundle.sessionNonce, s.sessionNonce);
    assert.equal(canonicalize(JSON.parse(stepped.body).buyerIdentityBundle), canonicalize(s.bundle));
  });

  await t.test('a context challenge whose saved nonce cannot be read after the Base answered stays pending, and a retry after a restart finishes it with no second signature', async (t) => {
    const w = await contextWorld(t);
    const s = await mint(w);
    w.reset();
    w.storeFaults.after.readIdentityPresentation = () => {
      delete w.storeFaults.after.readIdentityPresentation;
      throw new Error('TEST the presentation read fails');
    };
    refused(await send(w, contextCommand(s, CHALLENGE, 'TEST-challenge')), 503, 'operation_uncertain', 'the nonce check cannot read');
    assert.deepEqual([rowOf(w, 'TEST-challenge').state, ...effects(w)], ['pending', 1, 1, 0]);
    await restart(w);
    w.reset();
    const answer = await send(w, contextCommand(s, CHALLENGE, 'TEST-challenge'));
    assert.equal(answer.status, 200, answer.text);
    assert.equal(JSON.parse(answer.text).result.answer.sessionNonce, s.sessionNonce);
    assert.deepEqual([rowOf(w, 'TEST-challenge').state, ...effects(w)], ['completed', 0, 1, 1]);
    await peerVerifies(w, answer);
  });
});

test('concurrent commands with one request ID sign once and dispatch once', async (t) => {
  const w = await commandWorld(t, { barrier: true });
  const s = await mint(w);
  const held = await holdThroughOrdinaryHost(w, s);
  let release, waiting = 0;
  const gate = new Promise((resolve) => { release = resolve; });
  globalThis[BARRIER] = () => { if (++waiting === 2) release(); return gate; };
  t.after(() => { delete globalThis[BARRIER]; });
  w.reset();
  const [a, b] = await Promise.all([send(w, stateCommand(s, held)), send(w, stateCommand(s, held))]);
  delete globalThis[BARRIER];
  assert.equal(a.status, 200, a.text);
  assert.deepEqual(sentAnswer(b), sentAnswer(a));
  assert.deepEqual([commandRows(w).length, ...effects(w)], [1, 1, 1, 1]);
  w.reset();
  const other = commandOf(s, { requestId: 'TEST-state', payload: { transportIdentity: { ...held.request.transportIdentity, other: 1 } } });
  refused(await send(w, other), 409, 'seller_session_request_conflict', 'another body under the same request ID');
  assert.deepEqual(effects(w), [0, 0, 0]);
});

test('the largest derived request header is stored and replayed whole', async (t) => {
  const w = await commandWorld(t);
  const s = await mint(w);
  const held = await holdThroughOrdinaryHost(w, s);
  const first = await send(w, stateCommand(s, held, LONGEST_REQUEST_ID));
  assert.equal(first.status, 200, first.text);
  const row = rowOf(w, LONGEST_REQUEST_ID);
  assert.equal(first.derived, row.derivedHeader, 'the client read the stored header whole');
  assert.ok(first.derived.length <= SELLER_DERIVED_REQUEST_HEADER_MAX_LENGTH);
  const envelopeHeader = Buffer.from(canonicalize(derivedOf(first).envelope), 'utf8').toString('base64url');
  assert.ok(envelopeHeader.length <= DACS_SELLER_HTTP_LIMITS.maxHeaderLength);
  await restart(w);
  w.reset();
  assert.deepEqual(sentAnswer(await send(w, stateCommand(s, held, LONGEST_REQUEST_ID))), sentAnswer(first));
  assert.deepEqual(effects(w), [0, 0, 0]);
});

// Regression coverage: the state route is installed without the effect rows too.
test('the mounted delegated state command reaches its Base route', async (t) => {
  const w = await purchaseWorld(t);
  const s = await mint(w);
  const { request, h } = await proposeAndAnchor(w, s);
  const read = (requestId, transportIdentity = request.transportIdentity) => effectCommand(s, STATE, requestId, { transportIdentity }, h);
  w.reset();
  const answer = await send(w, read('TEST-state-1'));
  assert.equal(answer.status, 200, answer.text);
  const { request: projected, envelope } = derivedOf(answer), sent = JSON.parse(answer.text).request;
  assert.deepEqual([w.base.calls, envelope.payload.path, Object.keys(sent).length, sent.agreementHash], [['state'], STATE, 15, h]);
  assert.deepEqual(projected, sent);
  await peerVerifies(w, answer);
  await send(w, read('TEST-state-2'));
  await send(w, read('TEST-state-3', { ...request.transportIdentity, TEST: 1 }));
  const [one, two, changed] = ['TEST-state-1', 'TEST-state-2', 'TEST-state-3'].map((requestId) => rowOf(w, requestId));
  assert.deepEqual([one.bodyHash === two.bodyHash, one.wireBodyHash === two.wireBodyHash], [false, true], 'one payload under two request IDs');
  assert.deepEqual([one.bodyHash === changed.bodyHash, one.wireBodyHash === changed.wireBodyHash], [false, false], 'a changed payload');
});

test('the five effect rows rebuild the Base body and name the hash the wire binds', async (t) => {
  const rows = createEffectCommandRows({ agent: { transportAgreementOf: () => null }, publicSignedCreates: null });
  assert.deepEqual(Object.keys(rows).filter((label) => Object.hasOwn(rows[label], 'afterEffect')), ['commitment', 'payment']);
  const w = await purchaseWorld(t);
  const signedHashOf = (requestId) => JSON.parse(rowOf(w, requestId).envelope).payload.agreementHash;
  const s = await mint(w, 1);
  await openContext(w, s);
  const request = await proposalOf(w, s), h = request.transportIdentity.agreementHash;
  // A draft the signing plan refuses is refused before any row, signature or Base call.
  w.reset();
  const unplanned = { ...request, proposal: { ...request.proposal, plan: { ...request.proposal.plan, draft: { TEST: 'not a draft' } } } };
  refused(await send(w, effectCommand(s, PROPOSALS, 'TEST-proposal-unplanned', unplanned)), 422, 'peer_proposal_invalid', 'a draft the plan refuses');
  assert.deepEqual([rowOf(w, 'TEST-proposal-unplanned'), ...effects(w), w.base.calls], [undefined, 0, 0, 0, []]);
  // With nothing retained, a proposal names the hash of the draft it carries, and its payload goes to the Base as sent.
  const proposed = await send(w, effectCommand(s, PROPOSALS, 'TEST-proposal', request));
  assert.equal(proposed.status, 200, proposed.text);
  assert.deepEqual([signedHashOf('TEST-proposal'), contentHash(request.proposal.plan.draft), rowOf(w, 'TEST-proposal').wireBody], [h, h, canonicalize(request)]);
  await anchorAgreement(w, request, JSON.parse(proposed.text).result.answer);
  // With an Agreement retained, an effect names the retained hash, whatever draft a proposal carries.
  assert.equal((await send(w, effectCommand(s, COMMITMENTS, 'TEST-commit', { jobId: s.jobId }, h))).status, 200);
  assert.deepEqual([signedHashOf('TEST-commit'), rowOf(w, 'TEST-commit').wireBody], [h, canonicalize({ jobId: s.jobId })]);
  w.clock.time += 1;
  const redrafted = await proposalOf(w, s);
  assert.notEqual(contentHash(redrafted.proposal.plan.draft), h);
  await send(w, effectCommand(s, PROPOSALS, 'TEST-proposal-redrafted', redrafted, h));
  assert.equal(signedHashOf('TEST-proposal-redrafted'), h, 'the retained Agreement, not the new draft');

  // With nothing retained, the bundle routes keep a prepared row and refuse unsigned, and commitment and payment are refused by
  // their gate before any row: unbound, or bound to an Agreement the agent does not retain.
  const empty = await mint(w, 2);
  await openContext(w, empty);
  for (const [route, requestId] of [[BUNDLE_REQUEST, 'TEST-bundle-empty'], [COUNTERSIGNATURE, 'TEST-countersignature-empty']]) {
    w.reset();
    refused(await send(w, effectCommand(empty, route, requestId, { jobId: empty.jobId })), 404, 'peer_unknown_job', route);
    assert.deepEqual([rowOf(w, requestId).state, w.spy.signer.length, w.base.calls], ['prepared', 0, []], route);
  }
  const other = sha256Hex('TEST another Agreement');
  for (const [hash, code, leg] of [[null, 'session_agreement_unbound', 'unbound'], [other, 'session_agreement_mismatch', 'mismatch']]) {
    if (hash !== null) {
      sellerCapabilityStore(w.captured.at(-1).internals).bindDelegatedAgreement({ jobId: empty.jobId, capabilityDigest: w.stores.at(-1).delegatedDigest(Buffer.from(empty.capability, 'utf8')),
        agreementHash: other, expectedGeneration: 1, lease: w.lease() });
    }
    for (const route of [COMMITMENTS, PAYMENTS]) {
      const count = commandRows(w).length;
      w.reset();
      refused(await send(w, effectCommand(empty, route, `TEST-${leg}-${route.split('/').pop()}`, { jobId: empty.jobId }, hash)), 409, code, route);
      assert.deepEqual([commandRows(w).length, ...effects(w), w.spy.proofCalls.length], [count, 0, 0, 0, 0], route);
    }
  }
});

test('a payment answers the suspension only for the route\'s own withheld CREATE result', async () => {
  const scope = Object.freeze({ operationId: 'TEST-journal', lane: 'dacs4:deliverable:TEST-job', hash: 'ab'.repeat(32) });
  const agent = { transportAgreementOf: () => null, retainsPaymentClaim: () => true, paymentWithheldNeverInvoked: () => true, retainedPaymentCreate: async () => scope };
  const rows = createEffectCommandRows({ agent, publicSignedCreates: null });
  const hookCtx = { jobId: 'TEST-job', payload: { txHash: 'ab'.repeat(32), payerPayingKey: 'TEST-payer' } };
  const replayed = { status: 409, text: JSON.stringify({ error: 'peer_request_replayed', message: 'TEST the stored request is a replay' }) };
  // A definite Base answer that is not the withheld refusal is kept exactly as the route wrote it.
  for (const outcome of [
    { status: 409, text: JSON.stringify({ error: 'seller_native_evidence_conflict', message: 'TEST the retained payment differs' }) },
    { status: 503, text: JSON.stringify({ error: 'seller_effect_pending', message: 'TEST the attempt is live' }) },
    { status: 503, text: JSON.stringify({ error: 'seller_source_unavailable', message: 'TEST the source cannot be read' }) },
    { status: 200, text: JSON.stringify({ status: 'delivered' }) },
    replayed,
  ]) assert.deepEqual(await rows.payment.afterEffect(hookCtx, outcome), outcome);
  // The route's own withheld refusal, the uncertain answer another assembly classifies it as, and the 200 whose payment is not
  // final become the closed suspension.
  const withheld = { status: 503, text: JSON.stringify({ error: 'seller_stopped', message: 'TEST withheld', cause: 'explicit_resume_required' }) };
  const uncertain = { status: 503, text: JSON.stringify({ error: 'operation_uncertain', message: 'TEST the outcome is unknown' }) };
  const pending = { status: 200, text: JSON.stringify({ status: 'payment-evidenced', delivery: { status: 'held', reason: 'explicit_resume_required: TEST' } }) };
  for (const outcome of [withheld, uncertain, pending]) {
    const answer = await rows.payment.afterEffect(hookCtx, outcome);
    assert.deepEqual([answer.status, answer.resumeScope, JSON.parse(answer.text).cause], [503, scope, 'explicit_resume_required']);
  }
  // The job's prepared CREATE carries a scope only with the explicit resume refusal.
  const prepared = createEffectCommandRows({ agent: { ...agent,
    paymentWithheldNeverInvoked: (jobId, includePrepared) => jobId === hookCtx.jobId && includePrepared === true }, publicSignedCreates: null });
  const stopped = await prepared.payment.afterEffect(hookCtx, withheld);
  assert.deepEqual([stopped.status, stopped.resumeScope, JSON.parse(stopped.text).cause], [503, scope, 'explicit_resume_required']);
  for (const outcome of [uncertain, pending]) assert.deepEqual(await prepared.payment.afterEffect(hookCtx, outcome), outcome);
  // An answer for a claim the seller does not retain, or for a CREATE that may already have been broadcast, is kept as written,
  // withheld refusal included.
  const otherClaim = createEffectCommandRows({ agent: { ...agent, retainsPaymentClaim: () => false }, publicSignedCreates: null });
  const broadcast = createEffectCommandRows({ agent: { ...agent, paymentWithheldNeverInvoked: () => false }, publicSignedCreates: null });
  for (const outcome of [withheld, uncertain, pending]) {
    assert.deepEqual(await otherClaim.payment.afterEffect(hookCtx, outcome), outcome);
    assert.deepEqual(await broadcast.payment.afterEffect(hookCtx, outcome), outcome);
  }
});
