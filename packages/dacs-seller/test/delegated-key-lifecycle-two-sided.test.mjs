// The self-hosted seller's custody of delegated session keys: creation and replay across a crash and a clean restart, the
// startup and periodic sweep, shutdown, the host's key copy and the private handle the host gives its own routes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sha256Hex } from '@kynesyslabs/dacs';
import { wireEnvelopeSigningBytes } from '@kynesyslabs/dacs/wire';
import { staleSetupReason } from '../../../scripts/prepare-seller-consumer.mjs';
import { sellerDelegatedKeyInternals, sellerDelegatedKeyProbe, validateDelegatedSessions } from '../src/dacs/seller-delegated-keys.mjs';
import { listingPin } from '../src/dacs/purchase-protocol.mjs';
import { sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import { createSellerTransportStore } from './helpers/bound-transport-store.mjs';
import { createOperatorBuyerAccess } from '../src/devnet-demo/buyer-access.mjs';
import { SELLER_STATE_LOCK_FILE } from '../src/devnet-demo/seller-state-lock.mjs';
import { KEY, LIFETIME_MS, NOW, OTHER_KEY, PIN, buyer, builtinCalls, custodyWorld, delegatedHostWorld, fileBytes, jobOf, keyRows, openDelegatedRequest,
  reportRows, requestFor, seller, transportPath, wireSignerFor, withDatabase } from './helpers/delegated-custody-fixture.mjs';
import { testWallet } from './helpers/protocol-fixture.mjs';

const WORKER = fileURLToPath(new URL('./helpers/delegated-custody-worker.mjs', import.meta.url));
const INSTALLED_RUN_TIMEOUT_MS = 120_000;
const OTHER_BUYER = testWallet(13).claim, OTHER_SELLER = testWallet(14).claim;
const PROOF_UNAVAILABLE = 'seller_session_retirement_proof_unavailable', RETIREMENT_FAILED = 'seller_session_retirement_failed';
const refusal = (code, status) => (error) => error?.code === code && (status === undefined || error.status === status) && error.cause === undefined;
const stoppedRefusal = refusal('seller_stopped', 503);
const invalidRequest = refusal('seller_session_request_invalid', 400);
const lockPathOf = (dataDirectory) => join(dataDirectory, SELLER_STATE_LOCK_FILE);
// Removes the state lock file for `work`, then puts the same holder record back.
const withoutLockFile = (dataDirectory, work) => {
  const path = lockPathOf(dataDirectory), text = readFileSync(path);
  unlinkSync(path);
  try { return work(); } finally { writeFileSync(path, text, { mode: 0o600 }); }
};

test('the private key handle signs and seals only for a live row under the current lease', async (t) => {
  const world = await custodyWorld(t), { custody } = world, { internals, hostLease, sessions } = custody;
  const signatures = builtinCalls(t, 'sign');
  const expiresAt = NOW + LIFETIME_MS, jobA = jobOf(1), jobB = jobOf(2);
  const claimA = sessions.begin({ jobId: jobA, buyer: buyer.claim, listingPin: PIN, expiresAt }).claim;
  const claimB = sessions.begin({ jobId: jobB, buyer: buyer.claim, listingPin: PIN, expiresAt }).claim;
  assert.deepEqual(Object.keys(custody).sort(), ['hostLease', 'internals', 'sessions']);
  assert.deepEqual(Object.keys(internals).sort(), ['assertLease', 'db', 'now', 'open', 'readSession', 'registerSchema', 'reportRetirement', 'seal', 'signDelegatedRequest', 'transaction']);
  assert.ok(Object.values(internals).every((member) => !(member instanceof Uint8Array)), 'no member is key material');
  assert.equal(internals.db, sellerStoreInternals(world.store).db);
  assert.equal(internals.now(), NOW);

  // Schema registration and the lease-fenced transaction.
  const ddl = 'CREATE TABLE IF NOT EXISTS test_handle_rows (id TEXT PRIMARY KEY)';
  assert.equal(internals.registerSchema('test-handle-rows', ddl), undefined);
  assert.equal(internals.registerSchema('test-handle-rows', ddl), undefined);
  for (const [id, text] of [['test-handle-rows', `${ddl} -- changed`], ['Test_Rows', ddl], ['test-other', 'x'.repeat(8193)], ['test-other', 7]]) {
    assert.throws(() => internals.registerSchema(id, text), invalidRequest, id);
  }
  const rowsOf = () => internals.db.prepare('SELECT id FROM test_handle_rows ORDER BY id').all().map((row) => row.id);
  internals.transaction((tx) => {
    assert.deepEqual(Object.keys(tx).sort(), ['assertLease', 'db', 'readSession']);
    assert.deepEqual(tx.readSession(jobA), sessions.state(jobA));
    tx.assertLease(hostLease);
    tx.db.prepare('INSERT INTO test_handle_rows VALUES (?)').run('committed');
    assert.throws(() => internals.transaction(() => {}), invalidRequest, 'no nested transaction');
  });
  assert.throws(() => internals.transaction((tx) => { tx.db.prepare('INSERT INTO test_handle_rows VALUES (?)').run('thrown'); throw new Error('TEST refused'); }), /TEST refused/);
  assert.throws(() => internals.transaction((tx) => { tx.db.prepare('INSERT INTO test_handle_rows VALUES (?)').run('thenable'); return Promise.resolve(); }), /a store transaction is synchronous/);
  assert.throws(() => internals.transaction((tx) => { tx.db.prepare('INSERT INTO test_handle_rows VALUES (?)').run('stale'); tx.assertLease(Object.freeze({ assertCurrent() {} })); }), stoppedRefusal);
  assert.throws(() => internals.transaction('not a function'), invalidRequest);
  assert.deepEqual(rowsOf(), ['committed']);
  assert.deepEqual(internals.readSession(jobA), sessions.state(jobA));
  assert.equal(JSON.stringify(internals.readSession(jobA)).includes('ciphertext'), false);

  // Inside the challenge ledger's own issue transaction, on the same connection, the outer reads see its uncommitted writes.
  const challenges = () => internals.db.prepare('SELECT COUNT(*) AS count FROM kit_challenges').get().count;
  const issue = (jobId, scopeHash, assertStillLive) => world.store.challenges.issue({ jobId, buyer: buyer.claim }, scopeHash, { assertStillLive });
  const [hashA, hashB] = [sha256Hex('TEST scope A'), sha256Hex('TEST scope B')];
  let seenInside = null;
  const issued = issue(jobA, hashA, () => { seenInside = { inTransaction: internals.db.inTransaction, session: internals.readSession(jobA) }; internals.assertLease(hostLease); });
  assert.deepEqual(Object.keys(issued).sort(), ['expiresAt', 'sessionNonce']);
  assert.deepEqual(seenInside, { inTransaction: true, session: sessions.state(jobA) });
  assert.equal(challenges(), 1);
  assert.throws(() => issue(jobB, hashB, () => {
    internals.db.prepare('UPDATE seller_delegated_keys SET revision = revision + 1 WHERE jobId = ?').run(jobA);
    assert.equal(internals.readSession(jobA).revision, 2);
    throw new Error('TEST hook refuses');
  }), /TEST hook refuses/);
  assert.equal(internals.readSession(jobA).revision, 1);
  assert.throws(() => issue(jobB, hashB, () => internals.assertLease(Object.freeze({ assertCurrent() {} }))), stoppedRefusal);
  assert.equal(internals.db.inTransaction, false);
  assert.equal(challenges(), 1);
  issue(jobB, hashB, () => internals.assertLease(hostLease));
  assert.equal(challenges(), 2);

  // The signer: exactly the request's signing bytes, under the row's own claim.
  const request = requestFor({ jobId: jobA }, expiresAt);
  const input = { jobId: jobA, request, generation: 0, lease: hostLease };
  const adapter = wireSignerFor(internals, input);
  const signature = adapter.sign(wireEnvelopeSigningBytes(request));
  assert.equal(adapter.claim, claimA);
  assert.throws(() => adapter.sign(Buffer.from('TEST other bytes')), /signs only its own request/);
  await openDelegatedRequest({ request, claim: claimA, signature });
  await assert.rejects(openDelegatedRequest({ request, claim: claimB, signature }), (error) => error.code === 'peer_signature_invalid');
  const requestB = requestFor({ jobId: jobB }, expiresAt);
  await openDelegatedRequest({ request: requestB, claim: claimB, signature: internals.signDelegatedRequest({ ...input, jobId: jobB, request: requestB }).signature });

  // Each refusal signs nothing.
  const refusals = [
    [{ ...input, generation: 1 }, refusal('seller_session_stale', 409)],
    [{ ...input, request: requestFor({ jobId: jobB }, expiresAt) }, refusal('seller_session_request_conflict', 409)],
    [{ ...input, request: requestFor({ jobId: jobA, buyer: OTHER_BUYER }, expiresAt) }, refusal('seller_session_request_conflict', 409)],
    [{ ...input, request: requestFor({ jobId: jobA, seller: OTHER_SELLER }, expiresAt) }, refusal('seller_session_request_conflict', 409)],
    [{ ...input, request: requestFor({ jobId: jobA, listingPin: { ...PIN, version: 2 } }, expiresAt) }, refusal('seller_session_request_conflict', 409)],
    [{ ...input, request: requestFor({ jobId: jobA }, expiresAt + 1) }, refusal('seller_session_expired', 408)],
    [{ ...input, jobId: jobOf(9), request: requestFor({ jobId: jobOf(9) }, expiresAt) }, refusal('seller_session_unknown_job', 404)],
    [{ ...input, extra: true }, invalidRequest],
    [{ ...input, jobId: 'not-a-job' }, invalidRequest],
    [{ ...input, request: { ...request, kind: 'response' } }, invalidRequest],
    [{ ...input, generation: -1 }, invalidRequest],
    [{ ...input, lease: Object.freeze({ assertCurrent() {} }) }, stoppedRefusal],
    [{ jobId: jobA, request, generation: 0 }, stoppedRefusal],
  ];
  for (const [given, expected] of refusals) {
    assert.throws(() => signatures.during(() => internals.signDelegatedRequest(given)), expected, JSON.stringify(Object.keys(given)));
    assert.deepEqual(signatures.calls, []);
  }
  assert.throws(() => withoutLockFile(world.dataDirectory, () => signatures.during(() => internals.signDelegatedRequest(input))), stoppedRefusal);
  world.stop(true);
  assert.throws(() => signatures.during(() => internals.signDelegatedRequest(input)), stoppedRefusal);
  world.stop(false);
  world.clock.time = expiresAt;
  assert.throws(() => signatures.during(() => internals.signDelegatedRequest(input)), refusal('seller_session_expired', 408));
  world.clock.time = NOW;
  assert.deepEqual(signatures.calls, []);

  // Seal and open: exact round trips up to 8192 bytes, and any changed metadata or byte refused as an invalid row.
  const meta = { label: 'test-replay-token', jobId: jobA, version: 1 };
  const largest = Buffer.alloc(8192, 7);
  assert.deepEqual(internals.open(internals.seal(largest, meta), meta), largest);
  const sealed = internals.seal(Buffer.from('TEST token'), meta);
  assert.deepEqual(internals.open(sealed, meta), Buffer.from('TEST token'));
  const flipped = (bytes, index) => { const copy = Buffer.from(bytes); copy[index] ^= 1; return copy; };
  for (const [given, metadata] of [[sealed, { ...meta, label: 'test-other' }], [sealed, { ...meta, jobId: jobB }], [sealed, { ...meta, version: 2 }],
    [{ ...sealed, ciphertext: flipped(sealed.ciphertext, 0) }, meta], [{ ...sealed, nonce: flipped(sealed.nonce, 0) }, meta],
    [{ ...sealed, ciphertext: flipped(sealed.ciphertext, sealed.ciphertext.length - 1) }, meta]]) {
    assert.throws(() => internals.open(given, metadata), refusal('seller_session_row_invalid', 503));
  }
  for (const [bytes, metadata] of [[Buffer.alloc(8193), meta], [Buffer.alloc(0), meta], ['TEST', meta], [largest, { ...meta, label: 'Bad Label' }], [largest, { ...meta, jobId: 'x' }],
    [largest, { ...meta, version: 2 }], [largest, { label: 'test', jobId: jobA }]]) {
    assert.throws(() => internals.seal(bytes, metadata), invalidRequest);
  }
  for (const [given, metadata] of [[{ ciphertext: sealed.ciphertext }, meta], [{ ...sealed, nonce: 'n' }, meta], [sealed, { ...meta, label: '' }]]) {
    assert.throws(() => internals.open(given, metadata), invalidRequest);
  }
  world.stop(true);
  assert.throws(() => internals.seal(largest, meta), stoppedRefusal);
  assert.throws(() => internals.open(sealed, meta), stoppedRefusal);
  world.stop(false);

  // After the host side closes, a second store, lock and key copy over the same file sign for the saved row and write nothing.
  const savedRows = keyRows(world.path);
  world.close();
  const reopened = await custodyWorld(t, { dataDirectory: world.dataDirectory });
  const beforeSignature = fileBytes(world.path);
  const resigned = reopened.custody.internals.signDelegatedRequest({ ...input, lease: reopened.custody.hostLease });
  assert.equal(resigned.claim, claimA);
  assert.deepEqual(fileBytes(world.path), beforeSignature);
  assert.deepEqual(keyRows(transportPath(world.dataDirectory)), savedRows);
  await openDelegatedRequest({ request, claim: claimA, signature: resigned.signature });
});

// True when `path` resolves above this repository's root.
function relativePathIsOutside(path) {
  return !realpathSync(path).startsWith(realpathSync(fileURLToPath(new URL('../../../', import.meta.url))));
}
