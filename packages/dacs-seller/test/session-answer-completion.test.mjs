// Completing a session route's answer after its row commits: completeSessionAnswer signs an answer-pending row once with the seller
// key's real read-only role, records the proof header through the delegated custody's transaction, and replays a completed row
// byte for byte without signing. Every row is built by the real session and capability stores.
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_DISCOVERY_FORMAT } from '@kynesyslabs/dacs/wire';
import { withDatabase } from './helpers/delegated-custody-fixture.mjs';
import { walletFor, verifiesUnder } from './helpers/seller-key-fixture.mjs';
import { ENDPOINT, NOW, PATHS, buyer, pendingIdentity, requestBytesOf, reservedBegin, seller, sessionAnswerWorld, signSessionAnswer } from './helpers/session-answer-world.mjs';

const { SESSION_ANSWER_DOMAIN } = await import('../src/seller-key.mjs');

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
/** Lets the role's signing-time discovery authority read wait until `release()`; `entered` resolves once it waits. */
function holdAuthority(w) {
  let release, enter;
  const open = new Promise((resolve) => { release = resolve; }), entered = new Promise((resolve) => { enter = resolve; });
  w.control.answer = (scope) => { if (scope.sessionId !== DACS_SELLER_DISCOVERY_FORMAT) return undefined; enter(); return open; };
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

test('an admitted refusal row with no job is signed under the binding alone and completed like a success', async (t) => {
  const w = await sessionAnswerWorld(t);
  const requestId = 'TEST-refusal-1', requestBytes = requestBytesOf(requestId, null), bodyHash = sha256Hex(requestBytes);
  const request = { requestId, method: 'POST', path: PATHS.begin, route: PATHS.begin, bodyHash, wireBodyHash: null, jobId: null, buyer: null, seller: null,
    listingPin: null, contextScopeHash: null, agreementHash: null, nonce: null, expiresAt: null, generation: null };
  const staged = w.answers.stageRefusalAnswer({ seller: seller.claim, requestId, route: PATHS.begin, bodyHash, jobId: null, buyer: null, request, status: 422,
    code: 'context_scope_invalid', message: w.answers.REFUSAL_MESSAGES.context_scope_invalid, expectedRevision: null, lease: w.lease });
  const answer = await w.complete(PATHS.begin, requestId, requestBytes);
  assert.equal(answer.status, 422);
  assert.deepEqual(Buffer.from(answer.bodyBytes), Buffer.from(staged.bodyBytes));
  assert.equal(JSON.parse(answer.proofHeader).status, 422);
  assert.equal(readRow(w, requestId).state, 'completed');
});

test('a completed session answer replays status body and header across restart without signing', async (t) => {
  const w = await sessionAnswerWorld(t);
  const id = await pendingIdentity(w);
  const first = await completeIdentity(w, id);
  const next = await w.restart();
  next.clock.time += 60_000;
  const signs = next.roles.counts.readOnly, revision = rawRow(next, id.requestId).revision;
  const again = await completeIdentity(next, id);
  assert.equal(next.roles.counts.readOnly, signs, 'no signature');
  assert.deepEqual([again.status, again.proofHeader], [first.status, first.proofHeader]);
  assert.deepEqual(Buffer.from(again.bodyBytes), Buffer.from(first.bodyBytes));
  assert.equal(rawRow(next, id.requestId).revision, revision, 'no write');
  assert.equal(capabilityCount(next), 1, 'no second mint');
});

test('session answer completion returns the winner when another completion lands during signing', async (t) => {
  const w = await sessionAnswerWorld(t);
  const id = await pendingIdentity(w);
  const { revision, status, bodyBytes } = readRow(w, id.requestId);
  // The winner's proof is a real signature, made a millisecond later than the loser's will be, so the two headers differ.
  const winnerHeader = await signSessionAnswer({ wire: w.wire, publicEndpoint: ENDPOINT, path: PATHS.identity, requestId: id.requestId, requestBytes: id.requestBytes,
    status, bodyBytes, jobId: id.jobId, buyer: buyer.claim, now: () => NOW + 1 });
  const hold = holdAuthority(w);
  const completing = completeIdentity(w, id);
  await hold.entered;
  const winner = w.custody.internals.transaction((tx) => w.answers.completeAnswerRow({ tx, seller: seller.claim, requestId: id.requestId, expectedRevision: revision,
    proofHeader: winnerHeader, lease: w.lease }));
  hold.release();
  const answer = await completing;
  assert.equal(answer.proofHeader, winnerHeader);
  assert.equal(JSON.parse(answer.proofHeader).issuedAt, NOW + 1, 'the loser returns the winner\'s proof, not its own');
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
