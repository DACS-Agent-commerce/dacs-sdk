// The seller's read-only role signs the committed status and body on each call. The session store keeps the first proof.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_DISCOVERY_FORMAT } from '@kynesyslabs/dacs/wire';
import { verifySessionAnswer } from '../../dacs-client/src/dacs/session-answer-proof.mjs';
import { loadRecoveryStart } from './helpers/seller-recovery-profile.mjs';
import { saveTwoSidedOrder } from './helpers/saved-two-sided-order.mjs';
import { walletFor, verifiesUnder } from './helpers/seller-key-fixture.mjs';

await loadRecoveryStart();
const { jobOf, privateDirectory, withDatabase } = await import('./helpers/delegated-custody-fixture.mjs');
const { ENDPOINT, NOW, PATHS, buyer, pendingIdentity, requestBytesOf, reservedBegin, seller, sessionAnswerWorld, signSessionAnswer } = await import('./helpers/session-answer-world.mjs');

const { SESSION_ANSWER_DOMAIN } = await import('../src/seller-key.mjs');
const { setKitOperationGuardForTest } = await import('../src/kit-operation-guard.mjs');

const UNAVAILABLE = { code: 'seller_session_answer_unavailable', status: 503 }, CONFLICT = { code: 'seller_session_request_conflict', status: 409 };
const ROW_INVALID = { code: 'seller_session_row_invalid' };
const SIGNED_MEMBERS = ['bodyHash', 'endpoint', 'expiresAt', 'issuedAt', 'path', 'requestHash', 'requestId', 'seller', 'status', 'version'];
// The protocol fixture's seller is the test wallet of seed byte 17.
const SELLER_WALLET = walletFor(17);

const readRow = (w, requestId) => w.answers.readAnswerRow({ seller: seller.claim, requestId, lease: w.lease });
const rawRow = (w, requestId) => withDatabase(w.path, (db) => db.prepare('SELECT state, revision, proofHeader FROM seller_delegated_answers WHERE requestId = ?')
  .get(requestId));
const capabilityCount = (w) => withDatabase(w.path, (db) => db.prepare('SELECT count(*) AS count FROM seller_delegated_capabilities').get().count);
const completeIdentity = (w, id) => w.complete(PATHS.identity, id.requestId, id.requestBytes);
const stored = (w, requestId) => withDatabase(w.path, (db) => db.prepare('SELECT * FROM seller_delegated_answers WHERE requestId = ?').get(requestId));
function verify(answer, { requestId, requestBytes }, at, path = PATHS.identity) {
  const { status, bodyBytes, proofHeader } = answer;
  verifySessionAnswer({ header: proofHeader, status, bodyBytes, requestBytes, requestId, path, endpoint: ENDPOINT, seller: seller.claim, now: () => at });
  const { issuedAt, expiresAt } = JSON.parse(proofHeader);
  assert.deepEqual([issuedAt, expiresAt], [at, at + 30_000]);
}
async function completedIdentity(t) {
  const w = await sessionAnswerWorld(t);
  const id = await pendingIdentity(w);
  saveTwoSidedOrder(w.custody.internals.db, id.jobId, w.clock.time);
  const first = await completeIdentity(w, id);
  w.clock.time += 61_000;
  return { w, id, first, before: stored(w, id.requestId) };
}
/** Lets the role's signing-time discovery authority read wait until `release()`; `entered` resolves once it waits. */
function holdAuthority(w, remaining = 1) {
  let release, enter;
  const open = new Promise((resolve) => { release = resolve; }), entered = new Promise((resolve) => { enter = resolve; });
  w.control.answer = (scope) => {
    if (scope.sessionId !== DACS_SELLER_DISCOVERY_FORMAT) return undefined;
    if (--remaining === 0) enter();
    return open;
  };
  return { entered, release };
}
/** Flips one byte of the sealed answer of `jobId`'s capability through a separate connection. */
const flipSealedByte = (w, jobId) => withDatabase(w.path, (db) => {
  const { sealedCiphertext } = db.prepare('SELECT sealedCiphertext FROM seller_delegated_capabilities WHERE jobId = ?').get(jobId);
  sealedCiphertext[0] ^= 1;
  db.prepare('UPDATE seller_delegated_capabilities SET sealedCiphertext = ? WHERE jobId = ?').run(sealedCiphertext, jobId);
});

test('session answer completion signs one pending row and stores its header through the real transaction', async (t) => {
  const w = await sessionAnswerWorld(t);
  const id = await pendingIdentity(w);
  const before = readRow(w, id.requestId), signs = w.roles.counts.readOnly;
  assert.equal(before.state, 'answer-pending');
  const answer = await completeIdentity(w, id);
  assert.equal(w.roles.counts.readOnly, signs + 1, 'one signature');
  const after = readRow(w, id.requestId);
  assert.deepEqual([after.state, after.revision, after.proofHeader, after.status], ['completed', before.revision + 1, answer.proofHeader, answer.status]);
  assert.deepEqual(Buffer.from(after.bodyBytes), Buffer.from(answer.bodyBytes));
  const { signature, ...signed } = JSON.parse(answer.proofHeader);
  assert.equal(answer.proofHeader, canonicalize({ ...signed, signature }), 'the header is canonical JSON');
  assert.deepEqual(Object.keys(signed).sort(), SIGNED_MEMBERS);
  assert.deepEqual(signed, { version: '1', seller: seller.claim, endpoint: ENDPOINT, path: PATHS.identity, requestId: id.requestId,
    requestHash: sha256Hex(id.requestBytes), status: 200, bodyHash: sha256Hex(before.bodyBytes), issuedAt: NOW, expiresAt: NOW + 30_000 });
  assert.ok(verifiesUnder(SELLER_WALLET, Buffer.from(SESSION_ANSWER_DOMAIN + canonicalize(signed)), Buffer.from(signature, 'base64url')));
});

test('session answer completion refuses a changed request byte or path with a conflict before signing', async (t) => {
  const w = await sessionAnswerWorld(t);
  const id = await pendingIdentity(w);
  const before = rawRow(w, id.requestId), signs = w.roles.counts.readOnly;
  const changed = requestBytesOf(`${id.requestId}x`, id.jobId);
  await assert.rejects(w.complete(PATHS.identity, id.requestId, changed), CONFLICT, 'a changed request byte');
  await assert.rejects(w.complete(PATHS.bootstrap, id.requestId, id.requestBytes), CONFLICT, 'another path');
  assert.equal(w.roles.counts.readOnly, signs);
  assert.deepEqual(rawRow(w, id.requestId), before);
});

test('session answer completion has no answer to sign for an unknown or a reserved request ID', async (t) => {
  const w = await sessionAnswerWorld(t);
  await assert.rejects(w.complete(PATHS.identity, 'TEST-unknown-1', requestBytesOf('TEST-unknown-1', null)), UNAVAILABLE, 'an unknown request ID');
  const reserved = reservedBegin(w);
  const before = rawRow(w, reserved.requestId);
  await assert.rejects(w.complete(PATHS.begin, reserved.requestId, reserved.requestBytes), UNAVAILABLE, 'a reserved request ID');
  assert.deepEqual(rawRow(w, reserved.requestId), before);
  assert.equal(w.roles.counts.readOnly, 0);
});

function stageBeginRefusal(w, { requestId, requestBytes }, jobId) {
  const bodyHash = sha256Hex(requestBytes);
  const request = { requestId, method: 'POST', path: PATHS.begin, route: PATHS.begin, bodyHash, wireBodyHash: null, jobId: null, buyer: null, seller: null,
    listingPin: null, contextScopeHash: null, agreementHash: null, nonce: null, expiresAt: null, generation: null };
  return w.answers.stageRefusalAnswer({ seller: seller.claim, requestId, route: PATHS.begin, bodyHash, jobId, buyer: jobId === null ? null : buyer.claim, request,
    status: 422, code: 'context_scope_invalid', message: w.answers.REFUSAL_MESSAGES.context_scope_invalid, expectedRevision: jobId === null ? null : 1, lease: w.lease });
}

test('a refusal with no saved scope is signed by an ordinary host and stays pending at a two-sided one', async (t) => {
  const w = await sessionAnswerWorld(t);
  const requestId = 'TEST-refusal-1', requestBytes = requestBytesOf(requestId, null);
  stageBeginRefusal(w, { requestId, requestBytes }, null);
  const before = stored(w, requestId);
  await assert.rejects(w.complete(PATHS.begin, requestId, requestBytes, true), UNAVAILABLE);
  assert.equal(w.roles.counts.readOnly, 0);
  assert.deepEqual(stored(w, requestId), before);
  verify(await w.complete(PATHS.begin, requestId, requestBytes), { requestId, requestBytes }, NOW, PATHS.begin);
});

test('an admitted begin refusal is signed under the binding alone and completed like a success', async (t) => {
  const w = await sessionAnswerWorld(t);
  const { requestId, requestBytes } = reservedBegin(w);
  const staged = stageBeginRefusal(w, { requestId, requestBytes }, jobOf(1));
  saveTwoSidedOrder(w.custody.internals.db, jobOf(1), w.clock.time);
  const answer = await w.complete(PATHS.begin, requestId, requestBytes);
  assert.equal(answer.status, 422);
  assert.deepEqual(Buffer.from(answer.bodyBytes), Buffer.from(staged.bodyBytes));
  assert.equal(JSON.parse(answer.proofHeader).status, 422);
  assert.equal(readRow(w, requestId).state, 'completed');
  const before = stored(w, requestId);
  w.clock.time += 61_000;
  setKitOperationGuardForTest('off');
  try {
    const again = await w.complete(PATHS.begin, requestId, requestBytes);
    assert.deepEqual([again.status, again.bodyBytes], [422, answer.bodyBytes]);
    verify(again, { requestId, requestBytes }, w.clock.time, PATHS.begin);
    assert.deepEqual(stored(w, requestId), before);
  } finally {
    setKitOperationGuardForTest('testnet-tp1');
  }
});

test('all three saved session answers verify after 61 seconds and again after restart', async (t) => {
  let w = await sessionAnswerWorld(t);
  const { jobId } = await pendingIdentity(w);
  saveTwoSidedOrder(w.custody.internals.db, jobId, w.clock.time);
  const requests = Object.entries(PATHS).map(([route, path]) => {
    const requestId = `TEST-${route}-1`;
    return { path, requestId, requestBytes: requestBytesOf(requestId, jobId) };
  });
  const complete = ({ path, requestId, requestBytes }) => w.complete(path, requestId, requestBytes);
  for (const request of requests) {
    if (readRow(w, request.requestId).state === 'answer-pending') await complete(request);
  }
  const rows = () => requests.map(({ requestId }) => readRow(w, requestId));
  const initial = rows();
  const invalid = [];
  for (const restart of [false, true]) {
    if (restart) w = await w.restart();
    w.clock.time += 61_000;
    for (const [index, request] of requests.entries()) {
      const again = await complete(request);
      assert.deepEqual([again.status, again.bodyBytes], [initial[index].status, initial[index].bodyBytes]);
      try { verify(again, request, w.clock.time, request.path); } catch (error) {
        if (error.code !== 'seller_session_answer_invalid') throw error;
        invalid.push([request.path, restart, error.code]);
      }
    }
    assert.deepEqual(rows(), initial);
    assert.equal(w.custody.sessions.state(jobId).generation, 1);
    assert.deepEqual(sessionCounts(w), [3, 1, 1, 1]);
  }
  assert.deepEqual(invalid, []);
});

test('a completed session answer gives the same status and body across restart with a new proof', async (t) => {
  const w = await sessionAnswerWorld(t);
  const id = await pendingIdentity(w);
  saveTwoSidedOrder(w.custody.internals.db, id.jobId, w.clock.time);
  const first = await completeIdentity(w, id);
  const next = await w.restart();
  next.clock.time += 60_000;
  const signs = next.roles.counts.readOnly, revision = rawRow(next, id.requestId).revision;
  const again = await completeIdentity(next, id);
  assert.equal(next.roles.counts.readOnly, signs + 1);
  assert.equal(again.status, first.status);
  verify(again, id, NOW + 60_000);
  assert.deepEqual(Buffer.from(again.bodyBytes), Buffer.from(first.bodyBytes));
  assert.deepEqual(rawRow(next, id.requestId), { state: 'completed', revision, proofHeader: first.proofHeader });
  assert.equal(capabilityCount(next), 1, 'no second mint');
});

test('concurrent completions keep the first stored proof and return a fresh proof to the slower caller', async (t) => {
  const w = await sessionAnswerWorld(t);
  const id = await pendingIdentity(w);
  saveTwoSidedOrder(w.custody.internals.db, id.jobId, w.clock.time);
  const { revision, status, bodyBytes } = readRow(w, id.requestId);
  const winnerHeader = await signSessionAnswer({ wire: w.wire, publicEndpoint: ENDPOINT, path: PATHS.identity, requestId: id.requestId, requestBytes: id.requestBytes,
    status, bodyBytes, jobId: id.jobId, buyer: buyer.claim, now: () => NOW });
  w.clock.time += 61_000;
  const hold = holdAuthority(w);
  const completing = completeIdentity(w, id);
  await hold.entered;
  const winner = w.custody.internals.transaction((tx) => w.answers.completeAnswerRow({ tx, seller: seller.claim, requestId: id.requestId, expectedRevision: revision,
    proofHeader: winnerHeader, lease: w.lease }));
  hold.release();
  const answer = await completing;
  assert.equal(answer.status, winner.status);
  verify(answer, id, NOW + 61_000);
  assert.deepEqual(Buffer.from(answer.bodyBytes), Buffer.from(winner.bodyBytes));
  assert.deepEqual(rawRow(w, id.requestId), { state: 'completed', revision: revision + 1, proofHeader: winnerHeader });
});

test('a failed signature or lost lease leaves the session answer pending and returns no success', async (t) => {
  const w = await sessionAnswerWorld(t);
  const id = await pendingIdentity(w);
  const pending = rawRow(w, id.requestId);
  assert.equal(pending.proofHeader, null);
  w.control.answer = (scope) => { if (scope.sessionId === DACS_SELLER_DISCOVERY_FORMAT) throw new Error('TEST the authority refused'); };
  await assert.rejects(completeIdentity(w, id), UNAVAILABLE, 'a failed signature');
  assert.deepEqual(rawRow(w, id.requestId), pending);

  const hold = holdAuthority(w);
  const losing = completeIdentity(w, id);
  await hold.entered;
  w.stop(true);
  hold.release();
  await assert.rejects(losing, UNAVAILABLE, 'a lease lost during signing');
  w.stop(false);
  assert.deepEqual(rawRow(w, id.requestId), pending);

  w.flags.stopped = true;
  await assert.rejects(completeIdentity(w, id), UNAVAILABLE, 'a host stopped during signing');
  assert.deepEqual(rawRow(w, id.requestId), pending);

  w.flags.stopped = false;
  w.control.answer = () => undefined;
  const answer = await completeIdentity(w, id);
  assert.deepEqual(rawRow(w, id.requestId), { state: 'completed', revision: pending.revision + 1, proofHeader: answer.proofHeader });
});

test('session answer completion after restart keeps one capability and one generation', async (t) => {
  const w = await sessionAnswerWorld(t);
  const id = await pendingIdentity(w);
  const next = await w.restart();
  assert.equal(next.custody.sessions.state(id.jobId).generation, 1);
  assert.equal(capabilityCount(next), 1);
  const pending = readRow(next, id.requestId);
  assert.deepEqual([pending.state, pending.status], ['answer-pending', id.minted.status]);
  assert.deepEqual(Buffer.from(pending.bodyBytes), Buffer.from(id.minted.bodyBytes));
  const answer = await completeIdentity(next, id);
  assert.deepEqual(Buffer.from(answer.bodyBytes), Buffer.from(id.minted.bodyBytes));
  assert.deepEqual(rawRow(next, id.requestId), { state: 'completed', revision: pending.revision + 1, proofHeader: answer.proofHeader });
  assert.equal(next.custody.sessions.state(id.jobId).generation, 1);
  assert.equal(capabilityCount(next), 1, 'no second mint');
});

test('an identity session answer signs the bytes mint returned and refuses a sealed body that was altered at rest', async (t) => {
  const first = await sessionAnswerWorld(t);
  const id = await pendingIdentity(first);
  const w = await first.restart();
  const pending = rawRow(w, id.requestId), signs = w.roles.counts.readOnly;
  flipSealedByte(w, id.jobId);
  await assert.rejects(completeIdentity(w, id), ROW_INVALID, 'an altered sealed body');
  assert.equal(w.roles.counts.readOnly, signs);
  assert.deepEqual(rawRow(w, id.requestId), pending);

  flipSealedByte(w, id.jobId);
  const answer = await completeIdentity(w, id);
  assert.equal(JSON.parse(answer.proofHeader).bodyHash, sha256Hex(id.minted.bodyBytes));
  assert.deepEqual(Buffer.from(answer.bodyBytes), Buffer.from(id.minted.bodyBytes));

  flipSealedByte(w, id.jobId);
  const completedSigns = w.roles.counts.readOnly;
  await assert.rejects(completeIdentity(w, id), ROW_INVALID, 'a completed row whose sealed body no longer opens');
  assert.equal(w.roles.counts.readOnly, completedSigns);
});

test('a repeat checks the request, path, reservation and sealed identity body before signing', async (t) => {
  const { w, id, before } = await completedIdentity(t);
  const signs = w.roles.counts.readOnly;
  await assert.rejects(w.complete(PATHS.identity, id.requestId, requestBytesOf(id.requestId, null)), CONFLICT);
  await assert.rejects(w.complete(PATHS.bootstrap, id.requestId, id.requestBytes), CONFLICT);
  await assert.rejects(w.complete(PATHS.identity, 'TEST-unknown-1', id.requestBytes), UNAVAILABLE);
  const reserved = reservedBegin(w, 2);
  await assert.rejects(w.complete(PATHS.begin, reserved.requestId, reserved.requestBytes), UNAVAILABLE);
  flipSealedByte(w, id.jobId);
  await assert.rejects(completeIdentity(w, id), ROW_INVALID);
  assert.equal(w.roles.counts.readOnly, signs);
  assert.deepEqual(stored(w, id.requestId), before);
});

test('a completed identity stays intact through a signing failure and a successful retry', async (t) => {
  const { w, id, first, before } = await completedIdentity(t);
  const signs = w.roles.counts.readOnly;
  w.control.answer = () => { throw new Error('TEST authority unavailable'); };
  await assert.rejects(completeIdentity(w, id), UNAVAILABLE);
  assert.equal(w.roles.counts.readOnly, signs);
  assert.deepEqual(stored(w, id.requestId), before);
  w.control.answer = () => undefined;
  const again = await completeIdentity(w, id);
  assert.equal(again.status, 200);
  assert.deepEqual(again.bodyBytes, first.bodyBytes);
  verify(again, id, w.clock.time);
  assert.deepEqual(stored(w, id.requestId), before);
});

test('a stop or lost lease during signing withholds the proof of a completed answer', async (t) => {
  const { w, id, before } = await completedIdentity(t);
  for (const stop of [(value) => { w.flags.stopped = value; }, w.stop]) {
    const hold = holdAuthority(w);
    const repeat = completeIdentity(w, id);
    await hold.entered;
    stop(true);
    hold.release();
    await assert.rejects(repeat, UNAVAILABLE);
    stop(false);
    assert.deepEqual(stored(w, id.requestId), before);
  }
});

test('direct session answer signatures verify at each signing time for the same request and reply', async (t) => {
  const w = await sessionAnswerWorld(t);
  const { jobId, requestId, requestBytes, minted: { status, bodyBytes } } = await pendingIdentity(w);
  const sign = (time) => signSessionAnswer({ wire: w.wire, publicEndpoint: ENDPOINT, path: PATHS.identity, requestId, requestBytes,
    status, bodyBytes, jobId, buyer: buyer.claim, now: () => time });
  const first = await sign(NOW), second = await sign(NOW + 61_000);
  assert.notEqual(first, second);
  verify({ status, bodyBytes, proofHeader: first }, { requestId, requestBytes }, NOW);
  verify({ status, bodyBytes, proofHeader: second }, { requestId, requestBytes }, NOW + 61_000);
});

test('two simultaneous repeats sign the same stored identity independently without writing', async (t) => {
  const { w, id, first, before } = await completedIdentity(t);
  const hold = holdAuthority(w, 2);
  const left = completeIdentity(w, id);
  w.clock.time += 1;
  const right = completeIdentity(w, id);
  await hold.entered;
  hold.release();
  for (const [answer, at] of [[await left, NOW + 61_000], [await right, NOW + 61_001]]) {
    assert.deepEqual([answer.status, answer.bodyBytes], [first.status, first.bodyBytes]);
    verify(answer, id, at);
  }
  assert.deepEqual(stored(w, id.requestId), before);
});

test('a repeat checks admission and the seller key and leaves the answer intact across clock changes', async (t) => {
  const { w, id, before } = await completedIdentity(t);
  setKitOperationGuardForTest('off');
  try {
    await assert.rejects(completeIdentity(w, id), UNAVAILABLE);
  } finally {
    setKitOperationGuardForTest('testnet-tp1');
  }
  w.clock.time = NOW - 61_000;
  const early = await completeIdentity(w, id);
  assert.throws(() => verify(early, id, NOW), { code: 'seller_session_answer_invalid' });
  w.clock.time = NOW + 61_000;
  verify(await completeIdentity(w, id), id, w.clock.time);
  w.roles.key.close();
  await assert.rejects(completeIdentity(w, id), (error) => error.code === UNAVAILABLE.code && error.status === 503 && error.cause?.code === 'seller_key_closed');
  assert.deepEqual(stored(w, id.requestId), before);
});

function sessionCounts(w) {
  return withDatabase(w.path, (db) => ['seller_delegated_answers', 'seller_delegated_keys', 'kit_challenges', 'seller_delegated_capabilities']
    .map((table) => db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n));
}

test('an ordinary answer is signed and replayed as saved, without a check of its saved ends', async (t) => {
  const w = await sessionAnswerWorld(t), id = await pendingIdentity(w), end = NOW + 2 * 86_400_000;
  for (const [value, time] of [['unreadable', NOW], [null, end]]) {
    withDatabase(w.path, (db) => db.prepare('UPDATE seller_delegated_answers SET delegation_expires_at = ? WHERE requestId = ?').run(value, id.requestId));
    w.clock.time = time;
    const answer = await completeIdentity(w, id), signs = w.roles.counts.readOnly, before = stored(w, id.requestId);
    verify(answer, id, NOW);
    assert.deepEqual(await completeIdentity(w, id), answer);
    assert.equal(w.roles.counts.readOnly, signs, 'a completed answer is returned without a new signature');
    assert.deepEqual(stored(w, id.requestId), before);
  }
  saveTwoSidedOrder(w.custody.internals.db, id.jobId, w.clock.time);
  await assert.rejects(completeIdentity(w, id), UNAVAILABLE);
});

test('missing and nonnumeric delegation ends withhold all associated answers of a two-sided order', async (t) => {
  const w = await sessionAnswerWorld(t), { jobId } = await pendingIdentity(w);
  saveTwoSidedOrder(w.custody.internals.db, jobId, w.clock.time);
  const signs = w.roles.counts.readOnly;
  for (const value of [null, 'unreadable']) {
    withDatabase(w.path, (db) => db.prepare('UPDATE seller_delegated_answers SET delegation_expires_at = ? WHERE route IN (?, ?)')
      .run(value, PATHS.bootstrap, PATHS.identity));
    for (const [route, path] of Object.entries(PATHS)) {
      const requestId = `TEST-${route}-1`, before = stored(w, requestId);
      await assert.rejects(w.complete(path, requestId, requestBytesOf(requestId, jobId)), path === PATHS.bootstrap ? ROW_INVALID : UNAVAILABLE);
      assert.equal(w.roles.counts.readOnly, signs);
      assert.deepEqual(stored(w, requestId), before);
    }
  }
});

async function checkRestartEnd(w, path, requestId, requestBytes, permissionEnd) {
  const before = stored(w, requestId), signs = w.roles.counts.readOnly, end = permissionEnd ?? before.scope_expires_at;
  const expired = path === PATHS.begin ? { code: 'seller_session_request_invalid', status: 400 }
    : { code: permissionEnd ? 'peer_delegation_expired' : 'seller_session_expired', status: 408 };
  w.clock.time = end;
  await assert.rejects(w.complete(path, requestId, requestBytes), expired);
  assert.equal(w.roles.counts.readOnly, signs);
  assert.deepEqual(stored(w, requestId), before);
  w.clock.time = end - 1;
  w.control.answer = () => { w.clock.time = end; };
  await assert.rejects(w.complete(path, requestId, requestBytes), expired);
  assert.equal(w.roles.counts.readOnly, signs + 1);
  assert.deepEqual(stored(w, requestId), before);
  w.control.answer = () => undefined;
}

function killAfter(directory, route, step) {
  const worker = fileURLToPath(new URL('./helpers/session-answer-worker.mjs', import.meta.url));
  const child = spawnSync(process.execPath, [worker, directory, route, step], { encoding: 'utf8' });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
}

for (const step of ['permission', 'refusal']) {
  test(`the earlier delegation end survives a process kill at each saved ${step} step`, async (t) => {
    for (const [route, path] of Object.entries(PATHS)) {
      if (step === 'refusal' && route === 'begin') continue;
      const directory = privateDirectory(t), requestId = `TEST-${route}-1`, requestBytes = requestBytesOf(requestId, jobOf(1));
      killAfter(directory, route, step);
      const w = await sessionAnswerWorld(t, null, directory);
      const pending = readRow(w, requestId), end = NOW + 120_000;
      saveTwoSidedOrder(w.custody.internals.db, pending.request.jobId, w.clock.time);
      assert.deepEqual([pending.state, pending.status, pending.permissionExpiresAt], ['answer-pending', step === 'refusal' ? 409 : 200, end]);
      const counts = sessionCounts(w);
      await checkRestartEnd(w, path, requestId, requestBytes, end);
      w.close();
      killAfter(directory, route, 'complete');
      const next = await sessionAnswerWorld(t, w, directory);
      const completed = readRow(next, requestId);
      assert.deepEqual([completed.state, completed.revision, completed.bodyBytes], ['completed', pending.revision + 1, pending.bodyBytes]);
      verify(completed, { requestId, requestBytes }, NOW, path);
      await checkRestartEnd(next, path, requestId, requestBytes, end);
      next.clock.time = end - 1;
      verify(await next.complete(path, requestId, requestBytes), { requestId, requestBytes }, end - 1, path);
      assert.deepEqual(readRow(next, requestId), completed);
      assert.deepEqual(sessionCounts(next), counts);
    }
  });
}

test('a process kill after staging and after completion keeps one answer for each session route', async (t) => {
  for (const [route, path] of Object.entries(PATHS)) {
    const directory = privateDirectory(t), requestId = `TEST-${route}-1`;
    killAfter(directory, route, 'stage');
    const w = await sessionAnswerWorld(t, null, directory);
    const pending = readRow(w, requestId);
    saveTwoSidedOrder(w.custody.internals.db, pending.request.jobId, w.clock.time);
    assert.equal(pending.state, 'answer-pending');
    const requestBytes = requestBytesOf(requestId, pending.request.jobId);
    const counts = sessionCounts(w);
    assert.deepEqual(counts, [Object.keys(PATHS).indexOf(route) + 1, 1, Number(route !== 'begin'), Number(route === 'identity')]);
    await checkRestartEnd(w, path, requestId, requestBytes);
    w.close();
    killAfter(directory, route, 'complete');
    const next = await sessionAnswerWorld(t, w, directory);
    const completed = readRow(next, requestId);
    assert.deepEqual([completed.state, completed.revision], ['completed', pending.revision + 1]);
    verify(completed, { requestId, requestBytes }, NOW, path);
    next.clock.time += 61_000;
    const again = await next.complete(path, requestId, requestBytes);
    assert.deepEqual([again.status, again.bodyBytes], [pending.status, pending.bodyBytes]);
    verify(again, { requestId, requestBytes }, next.clock.time, path);
    await checkRestartEnd(next, path, requestId, requestBytes);
    next.clock.time -= 1;
    verify(await next.complete(path, requestId, requestBytes), { requestId, requestBytes }, next.clock.time, path);
    assert.deepEqual(readRow(next, requestId), completed);
    assert.deepEqual(sessionCounts(next), counts);
  }
});
