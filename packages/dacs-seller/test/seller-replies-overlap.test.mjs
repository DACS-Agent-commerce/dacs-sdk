import test from 'node:test';
import assert from 'node:assert/strict';
import { FIXTURE_PROFILE } from './helpers/wire-authority-fixture.mjs';
// Load the restart reader before linking any seller modules.
await import('./helpers/order-revisions.mjs');
const { bytes, conflict, next, openReplies } = await import('./helpers/seller-replies-store.mjs');
const { createRefusalDiagnostics } = await import('../src/seller-diagnostics.mjs');
const { SellerTransportError } = await import('../src/dacs/seller-transport-body.mjs');
const { DACS_SELLER_SESSION_PATHS } = await import('@kynesyslabs/dacs/wire');

function saveProfile(w, { jobId }) {
  w.db.prepare('INSERT INTO kit_purchase_profiles VALUES (?, ?, ?)').run(jobId, bytes(FIXTURE_PROFILE).toString(), w.clock.time);
}

test('18. A repeated opening poll cannot displace the buyer waiting on a saved two-sided order', async t => {
  const w = await openReplies(t);
  saveProfile(w, w.request);
  const before = w.roles.counts.readOnly;
  const first = w.send();
  const repeat = w.send();
  const question = w.ask();
  t.after(() => question.catch(() => {}));
  const [original, duplicate] = await Promise.allSettled([first, repeat]);
  assert.equal(original.status, 'fulfilled');
  assert.equal(JSON.parse(original.value.bodyBytes).kind, 'challenge');
  assert.deepEqual(original.value.bodyBytes, bytes({ kind: 'challenge', ...w.challenge }));
  assert.equal(duplicate.status, 'rejected');
  assert.equal(duplicate.reason.code, conflict.code);
  assert.equal(duplicate.reason.status, conflict.status);
  assert.equal(w.roles.counts.readOnly, before + 1);
  const saved = w.rows();
  const other = await w.makeRequest(2);
  const signed = w.roles.counts.readOnly;
  const answer = next(w.request);
  await assert.rejects(w.send({ ...answer, capability: other.capability, delegation: other.delegation }), conflict);
  await assert.rejects(w.ask(undefined, { ...w.challenge, buyer: w.challenge.seller }), { status: 503 });
  assert.deepEqual(w.rows(), saved);
  const waiting = w.send(answer);
  assert.deepEqual(await question, answer.answer.body);
  const taken = w.rows();
  await assert.rejects(w.send(answer), conflict);
  assert.deepEqual(w.rows(), taken);
  assert.equal(w.roles.counts.readOnly, signed);
  const following = { ...w.challenge, idempotencyKey: 'following' };
  const again = w.ask(undefined, following);
  assert.deepEqual((await waiting).bodyBytes, bytes({ kind: 'challenge', ...following }));
  w.control.abort();
  await assert.rejects(again, /buyer answer unavailable/);
  assert.equal(w.roles.counts.effect, 0);
});

test('18. Damage refuses a repeat without displacing the poll or changing a neighbour without a profile', async t => {
  const w = await openReplies(t);
  const neighbour = await w.makeRequest(2);
  saveProfile(w, w.request);
  const waiting = w.send();
  const signed = w.roles.counts.readOnly;
  const change = w.db.prepare('UPDATE kit_purchase_profiles SET profile = ? WHERE job = ?');
  for (const damaged of ['{', '{}', 'null', ' ' + bytes(FIXTURE_PROFILE)]) {
    change.run(damaged, w.request.jobId);
    await assert.rejects(w.send(), { status: 503, code: 'seller_session_answer_unavailable' });
  }
  assert.equal(w.roles.counts.readOnly, signed);
  change.run(bytes(FIXTURE_PROFILE).toString(), w.request.jobId);
  // The unprofiled handler fixture keeps the overlap behavior of seller-replies.test.mjs.
  const older = w.send(neighbour);
  const newer = w.send(neighbour);
  assert.deepEqual((await older).bodyBytes, bytes({ kind: 'none', jobId: neighbour.jobId }));
  const question = w.ask();
  assert.deepEqual((await waiting).bodyBytes, bytes({ kind: 'challenge', ...w.challenge }));
  assert.deepEqual(w.rows().map(row => row.jobId), [w.request.jobId]);
  w.control.abort();
  await assert.rejects(newer, { code: 'seller_session_answer_unavailable' });
  await assert.rejects(question, /buyer answer unavailable/);
});

test('A failed reply gives the buyer one fixed code and the operator the code of its cause, without its text', async t => {
  const w = await openReplies(t);
  saveProfile(w, w.request);
  for (const code of ['EIO', 'tp1_authority_timeout']) {
    const prepare = w.db.prepare.bind(w.db);
    let failed = 0;
    const failing = t.mock.method(w.db, 'prepare', sql => {
      if (!sql.includes('seller_replies')) return prepare(sql);
      failed++;
      throw Object.assign(new Error('TEST private text ' + w.request.jobId), { code });
    });
    const error = await w.send().then(() => assert.fail('the reply did not fail'), failure => failure);
    failing.mock.restore();
    assert.equal(failed, 1);
    assert.deepEqual([error.code, error.status, error.message], ['seller_session_answer_unavailable', 503, 'seller_session_answer_unavailable']);
    // The route answers a timed out check with another code. A reply keeps its own, as before its cause was kept.
    assert.equal(SellerTransportError.isAuthorityTimeout(error), false);
    const line = createRefusalDiagnostics(new Set([DACS_SELLER_SESSION_PATHS.replies]), () => 0)(DACS_SELLER_SESSION_PATHS.replies, 503, error);
    assert.deepEqual(line, { route: DACS_SELLER_SESSION_PATHS.replies, status: 503, code: 'seller_session_answer_unavailable', class: 'SellerTransportError',
      causes: [{ code, class: 'Error' }], omitted: 0 });
  }
});

test('Two saved orders reopen independently before and after the answer, then a new order can ask', async t => {
  const w = await openReplies(t);
  const second = await w.makeRequest(2);
  saveProfile(w, w.request);
  saveProfile(w, second);
  const other = { ...w.challenge, jobId: second.jobId };
  const a = w.ask(), b = w.ask(undefined, other);
  const firstQuestion = await w.send();
  assert.deepEqual((await w.send(second)).bodyBytes, bytes({ kind: 'challenge', ...other }));
  w.control.abort();
  await assert.rejects(a, /buyer answer unavailable/);
  await assert.rejects(b, /buyer answer unavailable/);
  w.close();

  const receiver = await openReplies(t, w.restart());
  const secondAnswer = next(second, { issued: 'second' });
  const poll = receiver.send(secondAnswer);
  receiver.control.abort();
  await assert.rejects(poll, { code: 'seller_session_answer_unavailable' });
  const saved = receiver.rows();
  assert.equal(saved.length, 2);
  const entry = JSON.parse(saved.find(row => row.jobId === second.jobId).body);
  assert.deepEqual(entry.question, { kind: 'challenge', ...other });
  assert.deepEqual(entry.answer, secondAnswer.answer);
  assert.equal(entry.taken, false);
  receiver.close();

  const after = await openReplies(t, receiver.restart());
  assert.deepEqual(after.rows(), saved);
  const signed = after.roles.counts.readOnly;
  const unanswered = after.ask();
  assert.deepEqual(await after.ask(undefined, other), secondAnswer.answer.body);
  assert.equal(JSON.parse(after.rows().find(row => row.jobId === second.jobId).body).taken, true);
  assert.equal(after.roles.counts.readOnly, signed);
  assert.deepEqual((await after.send()).bodyBytes, firstQuestion.bodyBytes);
  const firstAnswer = next(w.request, { issued: 'first' });
  const pending = after.send(firstAnswer);
  assert.deepEqual(await unanswered, firstAnswer.answer.body);
  await assert.rejects(after.send(firstAnswer), conflict);
  const third = await after.makeRequest(3);
  saveProfile(after, third);
  const last = { ...w.challenge, jobId: third.jobId };
  const asking = after.ask(undefined, last);
  assert.deepEqual((await after.send(third)).bodyBytes, bytes({ kind: 'challenge', ...last }));
  const fresh = next(third, { issued: 'third' });
  const idle = after.send(fresh);
  assert.deepEqual(await asking, fresh.answer.body);
  after.control.abort();
  for (const request of [pending, idle]) await assert.rejects(request, { code: 'seller_session_answer_unavailable' });
  assert.equal(after.roles.counts.effect, 0);
});
