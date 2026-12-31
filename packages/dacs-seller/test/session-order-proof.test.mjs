import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize } from '@kynesyslabs/dacs';
import { FIXTURE_PROFILE, PUBLIC_PROFILE } from './helpers/wire-authority-fixture.mjs';
// Load the restart reader before linking any seller modules.
await import('./helpers/order-revisions.mjs');
const { verifySessionAnswer } = await import('../../dacs-client/src/dacs/session-answer-proof.mjs');
const { ENDPOINT, PATHS, pendingIdentity, requestBytesOf, seller, sessionAnswerWorld } = await import('./helpers/session-answer-world.mjs');

const unavailable = { code: 'seller_session_answer_unavailable', status: 503 };
function profile(w, job, value) {
  w.custody.internals.db.prepare('INSERT OR REPLACE INTO kit_purchase_profiles VALUES (?, ?, ?)')
    .run(job.jobId, canonicalize(value), w.clock.time);
}

async function purchase(w, n, saved) {
  const job = await pendingIdentity(w, n);
  if (saved) profile(w, job, saved);
  const requests = [];
  for (const [route, path] of Object.entries(PATHS)) {
    const requestId = 'TEST-' + route + '-' + n;
    const requestBytes = requestBytesOf(requestId, job.jobId);
    const first = await w.complete(path, requestId, requestBytes);
    requests.push({ path, requestId, requestBytes, first });
  }
  return { ...job, requests };
}

async function replay(w, job, fresh) {
  for (const { path, requestId, requestBytes, first } of job.requests) {
    const signs = w.roles.counts.readOnly;
    const reply = await w.complete(path, requestId, requestBytes);
    assert.deepEqual(reply.bodyBytes, first.bodyBytes);
    assert.equal(reply.status, first.status);
    assert.equal(w.roles.counts.readOnly - signs, fresh ? 1 : 0, requestId);
    if (!fresh) assert.equal(reply.proofHeader, first.proofHeader);
    else {
      assert.equal(JSON.parse(reply.proofHeader).issuedAt, w.clock.time);
      verifySessionAnswer({ ...reply, header: reply.proofHeader, requestId, requestBytes, path, seller: seller.claim,
        endpoint: ENDPOINT, now: () => w.clock.time });
    }
  }
}

test('only the saved order renews its three proofs across restart and the next purchase', async t => {
  let w = await sessionAnswerWorld(t);
  const ordinary = await purchase(w, 1, PUBLIC_PROFILE);
  const privateJob = await purchase(w, 2, FIXTURE_PROFILE);
  const beforeAdmission = await purchase(w, 3);
  const rows = () => w.custody.internals.db.prepare('SELECT * FROM seller_delegated_answers ORDER BY requestId').all();
  const saved = rows();
  for (const restart of [false, true]) {
    if (restart) w = await w.restart();
    w.clock.time += 61_000;
    await replay(w, ordinary, false);
    await replay(w, privateJob, true);
    await replay(w, beforeAdmission, false);
    assert.deepEqual(rows(), saved);
  }
  profile(w, privateJob, { ...FIXTURE_PROFILE, modules: null });
  const signs = w.roles.counts.readOnly;
  await assert.rejects(w.complete(PATHS.identity, privateJob.requestId, privateJob.requestBytes), unavailable);
  assert.equal(w.roles.counts.readOnly, signs);
  assert.deepEqual(rows(), saved);
  const next = await purchase(w, 4, PUBLIC_PROFILE);
  await replay(w, next, false);
  profile(w, privateJob, FIXTURE_PROFILE);
  await replay(w, privateJob, true);
  assert.equal(w.roles.counts.effect, 0);
});

test('two-sided proof renewal keeps one stored answer through authority failure, stop and concurrent repeats', async t => {
  const w = await sessionAnswerWorld(t);
  const job = await purchase(w, 1, FIXTURE_PROFILE);
  const read = () => w.custody.internals.db.prepare('SELECT * FROM seller_delegated_answers WHERE requestId = ?').get(job.requestId);
  const before = read();
  w.clock.time += 61_000;
  const again = () => w.complete(PATHS.identity, job.requestId, job.requestBytes);
  w.control.answer = () => { throw new Error('test authority unavailable'); };
  await assert.rejects(again(), unavailable);
  assert.deepEqual(read(), before);
  for (const stop of [value => { w.flags.stopped = value; }, w.stop]) {
    const entered = Promise.withResolvers(), resume = Promise.withResolvers();
    w.control.answer = () => { entered.resolve(); return resume.promise; };
    const pending = again();
    await entered.promise;
    stop(true);
    resume.resolve();
    await assert.rejects(pending, unavailable);
    stop(false);
    assert.deepEqual(read(), before);
  }
  const both = Promise.withResolvers();
  let calls = 0;
  w.control.answer = () => { if (++calls === 2) both.resolve(); return both.promise; };
  const left = again();
  w.clock.time++;
  const right = again();
  for (const [i, reply] of (await Promise.all([left, right])).entries()) {
    assert.equal(JSON.parse(reply.proofHeader).issuedAt, w.clock.time - 1 + i);
    verifySessionAnswer({ ...reply, header: reply.proofHeader, requestId: job.requestId, requestBytes: job.requestBytes,
      path: PATHS.identity, seller: seller.claim, endpoint: ENDPOINT, now: () => w.clock.time });
  }
  assert.deepEqual(read(), before);
});

test('racing completions return the stored winner for ordinary jobs and a current proof for saved two-sided jobs', async t => {
  const w = await sessionAnswerWorld(t);
  for (const [n, saved] of [PUBLIC_PROFILE, FIXTURE_PROFILE].entries()) {
    const job = await pendingIdentity(w, n + 1);
    profile(w, job, saved);
    const complete = () => w.complete(PATHS.identity, job.requestId, job.requestBytes);
    const entered = Promise.withResolvers(), resume = Promise.withResolvers();
    w.control.answer = () => { entered.resolve(); return resume.promise; };
    const earlier = complete();
    await entered.promise;
    w.control.answer = () => undefined;
    w.clock.time++;
    const first = await complete();
    resume.resolve();
    const last = await earlier;
    const row = w.answers.readAnswerRow({ seller: seller.claim, requestId: job.requestId, lease: w.lease });
    assert.equal(row.proofHeader, first.proofHeader);
    assert.deepEqual(last.bodyBytes, first.bodyBytes);
    assert.equal(last.status, first.status);
    if (saved === PUBLIC_PROFILE) assert.equal(last.proofHeader, first.proofHeader);
    else assert.equal(JSON.parse(last.proofHeader).issuedAt, w.clock.time - 1);
  }
});
