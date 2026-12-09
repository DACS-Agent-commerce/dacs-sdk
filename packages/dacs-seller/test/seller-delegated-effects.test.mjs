// Delegated commands that reach a Base route through the installed `POST /dacs/v1/sessions/commands` route of a real delegated
// host: a completed answer replayed across a clean restart, a command stopped after its row is prepared or after its signed request
// is stored, two identical commands at once, and the longest request ID. A state read needs a held job, which an ordinary host on
// the same directory makes; the context commands run on the delegated host itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_LIMITS, DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { SELLER_DERIVED_REQUEST_HEADER_MAX_LENGTH } from '../src/dacs/seller-delegated-commands.mjs';
import { commandOf, commandRows, commandWorld, contextCommand, contextWorld, derivedOf, holdThroughOrdinaryHost, mint, peerVerifies, refused, restart, send,
  sentAnswer } from './helpers/delegated-command-world.mjs';

const { contextChallenge: CHALLENGE, context: CONTEXT } = DACS_SELLER_HTTP_PATHS;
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
