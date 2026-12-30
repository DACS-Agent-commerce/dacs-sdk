import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { privateDirectory } from './delegated-custody-fixture.mjs';
import { acquireSellerStateLock } from '../../src/devnet-demo/seller-state-lock.mjs';
import { canonicalize } from '@kynesyslabs/dacs';
import { ENDPOINT, buyer, pendingIdentity, seller, sessionAnswerWorld } from './session-answer-world.mjs';
import { createRefusedMessageLimit } from '../../src/dacs/seller-presentation.mjs';
import { createSellerReplies } from '../../src/dacs/seller-replies.mjs';

export const bytes = value => Buffer.from(canonicalize(value));
export const conflict = { status: 409, code: 'seller_session_request_conflict' };
export const next = (request, body = { issued: 'one' }) => ({
  ...request, requestId: request.requestId.replace(/\d+$/, n => String(Number(n) + 1)),
  answer: { to: request.requestId, status: 200, body },
});

export async function openReplies(t, previous) {
  const w = await sessionAnswerWorld(t, null, previous?.dataDirectory);
  const { internals } = w.custody, { db, transaction } = internals;
  const now = () => w.clock.time;
  if (previous?.time !== undefined) w.clock.time = previous.time;
  const makeRequest = async n => {
    const { jobId, delegation, minted } = await pendingIdentity(w, n);
    return { jobId, requestId: 'TEST-begin-' + n + '-reply-1', capability: minted.capability, delegation, answer: null };
  };
  const request = previous?.request ?? await makeRequest(1);
  const parties = { jobId: request.jobId, buyer: buyer.claim, seller: seller.claim };
  const challenge = { ...parties, idempotencyKey: '8d2bbbf6-b604-4cc7-98b7-31f68dfd0cb0' };
  const wire = { ...w.wire, binding: w.binding, policyDigest: null, tuple: jobId => w.store.purchaseProfile(jobId) };
  const { handler, counterparty } = createSellerReplies({ internals, capabilityStore: w.capabilities, hostLease: w.lease, wire,
    publicEndpoint: ENDPOINT, now, messageLimit: createRefusedMessageLimit({ db, transaction, now }) });
  const control = new AbortController();
  t.after(() => control.abort());
  const ask = (signal = control.signal, input = challenge) => counterparty.issueChallenge(input, { signal });
  const send = (body = request, signal = control.signal, connection = 'loopback') =>
    handler({ body, rawBody: bytes(body), signal, connection });
  const rows = () => db.prepare('SELECT * FROM seller_replies').all();
  const restart = () => ({ dataDirectory: w.dataDirectory, request, time: now() });
  return { ...w, db, wire, makeRequest, request, challenge, ask, send, rows, restart, control, counterparty };
}

async function saveQuestion(t, dataDirectory, answered) {
  const w = await openReplies(t, { dataDirectory });
  const answer = w.ask();
  const first = await w.send();
  assert.deepEqual(first.bodyBytes, bytes({ kind: 'challenge', ...w.challenge }));
  await assert.rejects(w.send({ ...next(w.request), answer: null }), conflict);
  w.control.abort();
  await assert.rejects(answer, /buyer answer unavailable/);
  if (!answered) return w;
  w.close();
  const receiving = await openReplies(t, w.restart());
  receiving.clock.time += 9999;
  const reply = next(w.request);
  const waiting = receiving.send(reply);
  receiving.control.abort();
  await assert.rejects(waiting, { code: 'seller_session_answer_unavailable' });
  const saved = JSON.parse(receiving.rows()[0].body);
  assert.deepEqual(saved.answer, reply.answer);
  assert.equal(saved.taken, false);
  return receiving;
}

// A second live operator cannot serve the same directory. Reopen only after
// the previous owner releases it, with the original session and capability.
export async function restartQuestion(t, separate, answered = false) {
  const dir = privateDirectory(t);
  let previous;
  if (!separate) {
    const w = await saveQuestion(t, dir, answered);
    previous = w.restart();
    w.close();
  } else {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const child = fork(new URL(import.meta.url), [dir, String(answered)], { env, timeout: 30000 });
    const exited = once(child, 'exit');
    try {
      [previous] = await Promise.race([once(child, 'message'), exited.then(() => assert.fail('owner exited early'))]);
      await assert.rejects(acquireSellerStateLock(dir), { code: 'seller_state_locked', reason: 'held' });
    } finally {
      if (child.connected) child.send('close');
      assert.deepEqual(await exited, [0, null]);
    }
  }
  return openReplies(t, previous);
}

if (import.meta.main) {
  const { test } = await import('node:test');
  await test('save in the owner process', async t => {
    const w = await saveQuestion(t, process.argv[2], process.argv[3] === 'true');
    const release = once(process, 'message');
    process.send(w.restart());
    await release;
    process.disconnect();
  });
}
