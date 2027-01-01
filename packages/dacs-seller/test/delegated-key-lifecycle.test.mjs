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
  reportRows, requestFor as custodyRequest, seller, transportPath, wireSignerFor, withDatabase } from './helpers/delegated-custody-fixture.mjs';
import { testWallet } from './helpers/protocol-fixture.mjs';
import { PUBLIC_PROFILE } from './helpers/wire-authority-fixture.mjs';

const requestFor = (scope, expiresAt) => custodyRequest(scope, expiresAt, { profile: PUBLIC_PROFILE });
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

test('seller key creation replays one claim after a restart', async (t) => {
  const world = await delegatedHostWorld(t), draws = builtinCalls(t, 'randomBytes');
  const pin = listingPin(world.options.listing), expiresAt = NOW + LIFETIME_MS;
  // A malformed key option is refused before the lock and any file, and no copy is made.
  for (const delegatedSessions of [{}, { encryptionKey: KEY.subarray(0, 31) }, { encryptionKey: Buffer.alloc(33, 1) }, null, { encryptionKey: [...KEY] },
    { encryptionKey: Uint8Array.from(KEY), graceMs: 1000 }, { encryptionKey: Uint8Array.from(KEY), extra: true }]) {
    await assert.rejects(world.start({ delegatedSessions }), (error) => error instanceof TypeError && error.code === 'seller_session_key_invalid', JSON.stringify(delegatedSessions));
    assert.deepEqual(readdirSync(world.dataDirectory), []);
    assert.equal(sellerDelegatedKeyProbe(delegatedSessions).keyCopyZeroed(), false);
  }

  // A seller process commits a key and is killed before it answers; the host that takes the lock over replays that claim.
  const scope = { jobId: jobOf(1), buyer: buyer.claim, listingPin: pin, expiresAt };
  const child = fork(WORKER, [JSON.stringify({ dataDirectory: world.dataDirectory, keyHex: KEY.toString('hex'), seller: seller.claim, listingPin: pin, now: NOW, scope })]);
  const [, signal] = await once(child, 'exit');
  assert.equal(signal, 'SIGKILL');
  const [saved, ...others] = keyRows(world.path);
  assert.deepEqual(others, []);
  const crashed = await world.start();
  assert.deepEqual(draws.during(() => crashed.sessions.begin(scope)), { claim: saved.claim });
  assert.deepEqual(draws.calls, [], 'a replay draws no seed or nonce');
  assert.equal(keyRows(world.path).length, 1);

  // After that crash restart the reopened row signs with the original key, and signing writes nothing.
  const request = requestFor({ jobId: scope.jobId, listingPin: pin }, expiresAt);
  const signOnce = ({ internals, hostLease }) => internals.signDelegatedRequest({ jobId: scope.jobId, request, generation: 0, lease: hostLease });
  const firstHandle = world.captured.at(-1), beforeSignature = fileBytes(world.path);
  const signed = draws.during(() => signOnce(firstHandle));
  assert.deepEqual(draws.calls, []);
  assert.equal(signed.claim, saved.claim);
  assert.match(signed.signature, /^[A-Za-z0-9_-]{86}$/);
  assert.deepEqual(fileBytes(world.path), beforeSignature);
  await openDelegatedRequest({ request, claim: saved.claim, signature: signed.signature, profile: PUBLIC_PROFILE });

  // A new job draws exactly one seed and one nonce: the counter is bound to the module's draws.
  const second = { ...scope, jobId: jobOf(2) };
  draws.during(() => crashed.sessions.begin(second));
  assert.deepEqual(draws.calls, [32, 12]);

  // Conflicts and malformed forms refuse with the rows unchanged.
  const rowsBefore = keyRows(world.path);
  assert.throws(() => crashed.sessions.begin({ ...scope, buyer: OTHER_BUYER }), refusal('seller_session_request_conflict', 409));
  assert.throws(() => crashed.sessions.begin({ ...scope, expiresAt: expiresAt + 1 }), refusal('seller_session_request_conflict', 409));
  for (const input of [{ ...scope, extra: 1 }, { jobId: scope.jobId, buyer: buyer.claim, listingPin: pin }, { ...scope, jobId: 'not-a-job' }, { ...scope, buyer: 'did:demos:agent:XYZ' },
    { ...scope, buyer: seller.claim }, { ...scope, listingPin: { ...pin, version: pin.version + 1 } }, { ...scope, expiresAt: 1.5 }, { ...scope, jobId: jobOf(3), expiresAt: NOW }, null]) {
    assert.throws(() => crashed.sessions.begin(input), invalidRequest, JSON.stringify(input));
  }
  world.clock.time = expiresAt;
  assert.throws(() => crashed.sessions.begin(second), refusal('seller_session_expired', 408));
  world.clock.time = NOW;
  assert.deepEqual(keyRows(world.path), rowsBefore);

  // A clean restart with a separately allocated copy of the key signs for the saved row; the first start's handle signs nothing.
  await crashed.close();
  const callerKey = { encryptionKey: Uint8Array.from(KEY) };
  const restarted = await world.start({ delegatedSessions: callerKey });
  callerKey.encryptionKey.fill(0);
  assert.equal(world.captured.length, 2);
  const beforeRestartSignature = fileBytes(world.path);
  const resigned = draws.during(() => signOnce(world.captured.at(-1)));
  assert.deepEqual(draws.calls, []);
  assert.equal(resigned.claim, saved.claim);
  assert.deepEqual(fileBytes(world.path), beforeRestartSignature);
  await openDelegatedRequest({ request, claim: saved.claim, signature: resigned.signature, profile: PUBLIC_PROFILE });
  const signatures = builtinCalls(t, 'sign');
  assert.throws(() => signatures.during(() => signOnce(firstHandle)), stoppedRefusal);
  assert.deepEqual(signatures.calls, []);
  assert.deepEqual(restarted.sessions.begin(scope), { claim: saved.claim }, 'the caller overwriting its array changes nothing');
  await restarted.close();
  assert.deepEqual(keyRows(world.path)[0], saved, 'no restart changed the row');

  // A restart with a different key refuses the row as invalid, regenerates nothing and reports it failed.
  const wrongKey = await world.start({ key: OTHER_KEY });
  const rowsWithOriginalKey = keyRows(world.path);
  assert.throws(() => draws.during(() => wrongKey.sessions.begin(scope)), refusal('seller_session_row_invalid', 503));
  assert.throws(() => draws.during(() => signOnce(world.captured.at(-1))), refusal('seller_session_row_invalid', 503));
  assert.deepEqual(draws.calls, []);
  wrongKey.sessions.sweep();
  assert.equal(wrongKey.sessions.reports().items.find((item) => item.jobId === scope.jobId).code, RETIREMENT_FAILED);
  assert.deepEqual(keyRows(world.path), rowsWithOriginalKey);
  await wrongKey.close();
  const original = await world.start();
  assert.deepEqual(original.sessions.begin(scope), { claim: saved.claim });
});

test('startup and sweep keep keys when authenticated retirement proof is unavailable', async (t) => {
  const world = await delegatedHostWorld(t), pin = listingPin(world.options.listing), expiresAt = NOW + LIFETIME_MS;
  const buyerReads = { buyerForJob: 0, paymentObserved: 0 };
  const buyerAccess = createOperatorBuyerAccess({ openBuyerAccess: true, buyerForJob: () => { buyerReads.buyerForJob++; return null; },
    paymentObserved: () => { buyerReads.paymentObserved++; return false; } });
  const scopes = [jobOf(1), jobOf(2)].map((jobId) => ({ jobId, buyer: buyer.claim, listingPin: pin, expiresAt }));
  const first = await world.start({ buyerAccess });
  for (const scope of scopes) first.sessions.begin(scope);
  await first.close();
  world.clock.time = NOW + 1000;
  const host = await world.start({ buyerAccess });
  const { internals, hostLease } = world.captured.at(-1);
  assert.deepEqual(host.sessions.reports(), { items: scopes.map(({ jobId }) => ({ jobId, code: PROOF_UNAVAILABLE, at: NOW + 1000, revision: 1 })), nextCursor: null });
  const rows = keyRows(world.path), journal = readdirSync(join(world.dataDirectory, 'wire-journal')).sort(), reads = { ...buyerReads };
  world.clock.time = NOW + 2000;
  assert.deepEqual(host.sessions.sweep(), { scanned: 2, reported: 2 });
  assert.deepEqual(host.sessions.reports().items.map(({ jobId, at }) => [jobId, at]), scopes.map(({ jobId }) => [jobId, NOW + 2000]));
  assert.deepEqual(keyRows(world.path), rows, 'the keys stay live with their generation and revision');
  assert.deepEqual(readdirSync(join(world.dataDirectory, 'wire-journal')).sort(), journal);
  assert.deepEqual(buyerReads, reads, 'the sweep reads no buyer access');
  assert.deepEqual(host.sessions.state(scopes[0].jobId), { claim: rows[0].claim, scope: { jobId: scopes[0].jobId, buyer: buyer.claim, seller: seller.claim, listingPin: pin },
    generation: 0, expiresAt, status: 'live', revision: 1 });
  assert.equal(host.sessions.state(jobOf(9)), null);
  assert.throws(() => host.sessions.state('not-a-job'), invalidRequest);
  for (const cursor of ['%%', Buffer.from('not-a-job').toString('base64url'), 7, null]) assert.throws(() => host.sessions.reports(cursor), invalidRequest, String(cursor));

  // The handle's report: one upsert per job, refusals that write nothing, and a damaged row reported failed.
  assert.deepEqual(internals.reportRetirement(scopes[0].jobId, NOW + 3000), { jobId: scopes[0].jobId, code: PROOF_UNAVAILABLE, at: NOW + 3000, revision: 1 });
  assert.equal(reportRows(world.path).length, 2);
  const reportsBefore = reportRows(world.path);
  assert.throws(() => withoutLockFile(world.dataDirectory, () => internals.reportRetirement(scopes[0].jobId, NOW + 4000)), stoppedRefusal);
  assert.throws(() => internals.reportRetirement(jobOf(9), NOW), refusal('seller_session_unknown_job', 404));
  assert.throws(() => internals.reportRetirement('not-a-job', NOW), invalidRequest);
  assert.throws(() => internals.reportRetirement(scopes[0].jobId, -1), invalidRequest);
  assert.deepEqual(reportRows(world.path), reportsBefore);
  withDatabase(world.path, (db) => db.prepare('UPDATE seller_delegated_keys SET ciphertext = ? WHERE jobId = ?').run(Buffer.alloc(48, 1), scopes[1].jobId));
  assert.equal(internals.reportRetirement(scopes[1].jobId, NOW + 5000).code, RETIREMENT_FAILED);

  // Under KILL reads answer as before and every write and signature refuses; removing KILL lets the sweep write again.
  const request = requestFor({ jobId: scopes[0].jobId, listingPin: pin }, expiresAt);
  const readsNow = () => [host.sessions.state(scopes[0].jobId), host.sessions.reports(), internals.readSession(scopes[0].jobId)];
  const beforeKill = readsNow(), reportsBeforeKill = reportRows(world.path);
  writeFileSync(join(world.dataDirectory, 'KILL'), '');
  assert.deepEqual(readsNow(), beforeKill);
  assert.throws(() => host.sessions.begin({ ...scopes[0], jobId: jobOf(3) }), stoppedRefusal);
  assert.throws(() => host.sessions.sweep(), stoppedRefusal);
  assert.throws(() => internals.signDelegatedRequest({ jobId: scopes[0].jobId, request, generation: 0, lease: hostLease }), stoppedRefusal);
  assert.equal(keyRows(world.path).length, 2);
  assert.deepEqual(reportRows(world.path), reportsBeforeKill);
  // With the lock file gone each read refuses, with no raw SQLite error.
  withoutLockFile(world.dataDirectory, () => {
    for (const read of [() => host.sessions.state(scopes[0].jobId), () => host.sessions.reports(), () => internals.readSession(scopes[0].jobId)]) assert.throws(read, stoppedRefusal);
  });
  await host.close();
  for (const read of [() => host.sessions.state(scopes[0].jobId), () => host.sessions.reports(), () => internals.readSession(scopes[0].jobId)]) assert.throws(read, stoppedRefusal);
  world.clock.time = NOW + 6000;
  const killed = await world.start({ buyerAccess });
  assert.deepEqual(reportRows(world.path), reportsBeforeKill, 'a start under KILL writes no report');
  rmSync(join(world.dataDirectory, 'KILL'));
  assert.deepEqual(killed.sessions.sweep(), { scanned: 2, reported: 2 });
  assert.ok(reportRows(world.path).every((row) => row.at === NOW + 6000));
});

test('a sweep and the reports page through every key, 100 at a time', async (t) => {
  const world = await custodyWorld(t), { sessions } = world.custody;
  const jobs = Array.from({ length: 105 }, (_, index) => jobOf(index + 1));
  for (const jobId of [...jobs].reverse()) sessions.begin({ jobId, buyer: buyer.claim, listingPin: PIN, expiresAt: NOW + LIFETIME_MS });
  assert.deepEqual(sessions.sweep(), { scanned: 105, reported: 105 });
  const firstPage = sessions.reports();
  assert.equal(firstPage.items.length, 100);
  assert.equal(firstPage.nextCursor, Buffer.from(jobs[99]).toString('base64url'));
  const secondPage = sessions.reports(firstPage.nextCursor);
  assert.deepEqual([...firstPage.items, ...secondPage.items].map((item) => item.jobId), jobs);
  assert.equal(secondPage.nextCursor, null);
  assert.throws(() => { firstPage.items[0].code = 'changed'; }, TypeError);
  assert.equal(sessions.reports().items[0].code, PROOF_UNAVAILABLE);
});

test('a changed buyer access setting between runs keeps uncertain keys and reports each row', async (t) => {
  const world = await delegatedHostWorld(t), pin = listingPin(world.options.listing);
  const scope = { jobId: jobOf(1), buyer: buyer.claim, listingPin: pin, expiresAt: NOW + LIFETIME_MS };
  const closed = await world.start({ buyerAccess: createOperatorBuyerAccess({ openBuyerAccess: false, custodyBuyer: buyer.claim }) });
  const { claim } = closed.sessions.begin(scope);
  await closed.close();
  const [row] = keyRows(world.path);
  const open = await world.start({ buyerAccess: createOperatorBuyerAccess({ openBuyerAccess: true }) });
  assert.deepEqual(keyRows(world.path), [row], 'no key was regenerated or deleted');
  assert.equal(open.sessions.state(scope.jobId).claim, claim);
  assert.deepEqual(open.sessions.reports().items, [{ jobId: scope.jobId, code: PROOF_UNAVAILABLE, at: NOW, revision: 1 }]);
});

for (const damaged of [false, true]) for (const drainFirst of [false, true]) {
  test(`retireNow reports ${damaged ? 'damaged' : 'intact'} keys ${drainFirst ? 'before and after drain' : 'before close'} and refuses reports once close starts`, async (t) => {
    const world = await delegatedHostWorld(t);
    const host = await world.start();
    const jobId = jobOf(1), unknown = jobOf(2);
    host.sessions.begin({ jobId, buyer: buyer.claim, listingPin: listingPin(world.options.listing), expiresAt: NOW + LIFETIME_MS });
    if (damaged) withDatabase(world.path, (db) => db.prepare('UPDATE seller_delegated_keys SET ciphertext = ? WHERE jobId = ?').run(Buffer.alloc(48, 1), jobId));
    const before = keyRows(world.path);
    const drained = host.sessions.retireNow(jobId);
    const savedBeforeShutdown = reportRows(world.path);
    if (drainFirst) {
      const draining = host.drain();
      assert.equal(host.phase(), 'draining');
      assert.deepEqual(host.sessions.retireNow(jobId), drained);
      await draining;
      assert.deepEqual(host.sessions.retireNow(jobId), drained);
      assert.deepEqual(reportRows(world.path), savedBeforeShutdown);
      assert.throws(() => host.sessions.retireNow(unknown), refusal('seller_session_unknown_job', 404));
      assert.throws(() => host.sessions.retireNow(null), invalidRequest);
      assert.deepEqual(keyRows(world.path), before);
    }
    assert.equal(drained.code, damaged ? RETIREMENT_FAILED : PROOF_UNAVAILABLE);
    const closing = host.close();
    assert.equal(host.phase(), 'draining');
    try {
      world.clock.time++;
      assert.throws(() => host.sessions.retireNow(jobId), stoppedRefusal);
      assert.equal(drained.at, world.clock.time - 1);
      assert.ok(Object.isFrozen(drained));
      assert.deepEqual(reportRows(world.path), savedBeforeShutdown);
      assert.deepEqual(keyRows(world.path), before);
      assert.throws(() => host.sessions.retireNow(unknown), stoppedRefusal);
      for (const id of [undefined, 7, '', jobId.toLowerCase(), jobId + jobId, 'A'.repeat(10000)]) {
        assert.throws(() => host.sessions.retireNow(id), invalidRequest);
      }
      const saved = reportRows(world.path);
      writeFileSync(join(world.dataDirectory, 'KILL'), '');
      assert.throws(() => host.sessions.retireNow(jobId), stoppedRefusal);
      assert.throws(() => host.sessions.retireNow(unknown), stoppedRefusal);
      assert.throws(() => host.sessions.retireNow(null), invalidRequest);
      assert.deepEqual(reportRows(world.path), saved);
      unlinkSync(join(world.dataDirectory, 'KILL'));
      assert.throws(() => host.sessions.retireNow(jobId), stoppedRefusal);
    } finally { await closing; }
    assert.equal(host.phase(), 'closed');
    assert.throws(() => host.sessions.retireNow(jobId), stoppedRefusal);
    assert.throws(() => host.sessions.retireNow(unknown), stoppedRefusal);
    assert.throws(() => host.sessions.retireNow(null), invalidRequest);
    const restarted = await world.start();
    assert.equal(restarted.sessions.reports().items.find((row) => row.jobId === jobId).code, drained.code);
    assert.deepEqual(keyRows(world.path), before);
  });
}

test('seller shutdown cancels the retirement sweep before releasing its lock', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const world = await delegatedHostWorld(t), pin = listingPin(world.options.listing);
  const delegatedSessions = { encryptionKey: Uint8Array.from(KEY) };
  const host = await world.start({ delegatedSessions });
  const scope = { jobId: jobOf(1), buyer: buyer.claim, listingPin: pin, expiresAt: NOW + LIFETIME_MS };
  host.sessions.begin(scope);
  const release = world.holdSweep();
  t.mock.timers.tick(60000);
  assert.equal(world.heldSweeps(), 1, 'the periodic sweep started and waits at the barrier');
  let closed = false;
  const closing = host.close().then(() => { closed = true; });
  // The lease ended as close() was called, while the host still serves in its draining phase: every member refuses at once.
  assert.equal(host.phase(), 'draining');
  assert.throws(() => host.sessions.begin({ ...scope, jobId: jobOf(2) }), stoppedRefusal);
  assert.throws(() => host.sessions.sweep(), stoppedRefusal);
  assert.throws(() => host.sessions.state(scope.jobId), stoppedRefusal);
  assert.throws(() => host.sessions.reports(), stoppedRefusal);
  // The host's private handle shares the lease: it refuses from the same call.
  const { internals, hostLease } = world.captured.at(-1);
  assert.throws(() => internals.seal(new Uint8Array(1), { label: 'test-label', jobId: scope.jobId, version: 1 }), stoppedRefusal);
  assert.throws(() => internals.transaction(() => undefined), stoppedRefusal);
  assert.throws(() => internals.readSession(scope.jobId), stoppedRefusal);
  assert.throws(() => internals.signDelegatedRequest({ jobId: scope.jobId, request: {}, generation: 0, lease: hostLease }), stoppedRefusal);
  assert.equal(keyRows(world.path).length, 1, 'the refused begin made no key');
  // The periodic sweep is held: the lock and the key copy stay until it ends.
  assert.equal(closed, false);
  assert.ok(existsSync(lockPathOf(world.dataDirectory)));
  assert.equal(sellerDelegatedKeyProbe(delegatedSessions).keyCopyZeroed(), false);
  release();
  await closing;
  assert.deepEqual(reportRows(world.path).filter((row) => row.jobId === scope.jobId), [], 'the held sweep wrote no report after the lease ended');
  assert.equal(existsSync(lockPathOf(world.dataDirectory)), false);
  assert.equal(sellerDelegatedKeyProbe(delegatedSessions).keyCopyZeroed(), true);
});

test('the private handle refuses a stale lease before it touches the store', async (t) => {
  const ddl = 'CREATE TABLE IF NOT EXISTS stale_lease_rows (id TEXT PRIMARY KEY)';
  const stale = (internals) => [() => internals.transaction(() => undefined), () => internals.registerSchema('stale-lease-rows', ddl)];
  // After close the store is shut: the lease error comes first, not a database error.
  const closedWorld = await delegatedHostWorld(t);
  const host = await closedWorld.start({ delegatedSessions: { encryptionKey: Uint8Array.from(KEY) } });
  const closedInternals = closedWorld.captured.at(-1).internals;
  await host.close();
  for (const call of stale(closedInternals)) assert.throws(call, stoppedRefusal);
  // With the store open and the state lock gone, no transaction is begun.
  const world = await custodyWorld(t), { internals } = world.custody;
  const exec = t.mock.method(internals.db, 'exec');
  withoutLockFile(world.dataDirectory, () => { for (const call of stale(internals)) assert.throws(call, stoppedRefusal); });
  assert.deepEqual(exec.mock.calls.map((call) => call.arguments[0]), [], 'no statement ran');
  assert.equal(internals.db.inTransaction, false);
});

test('the host key copy is private and zeroed on close and on a failed start', async (t) => {
  const world = await delegatedHostWorld(t), pin = listingPin(world.options.listing);
  const running = { encryptionKey: Uint8Array.from(KEY) };
  const host = await world.start({ delegatedSessions: running });
  const probe = sellerDelegatedKeyProbe(running);
  assert.deepEqual(Object.keys(probe), ['keyCopyZeroed']);
  assert.equal(probe.keyCopyZeroed(), false);
  const { claim } = host.sessions.begin({ jobId: jobOf(1), buyer: buyer.claim, listingPin: pin, expiresAt: NOW + LIFETIME_MS });

  // A start refused at the lock made its copy first and zeroed it; it built no store.
  const locked = { encryptionKey: Uint8Array.from(KEY) }, storeBytes = fileBytes(world.path), transportEntries = readdirSync(join(world.dataDirectory, 'transport'));
  await assert.rejects(world.startSellerHost({ dataDirectory: world.dataDirectory, delegatedSessions: locked, buildCapabilities: async () => assert.fail('no factory under a held lock') }),
    (error) => error.code === 'seller_state_locked');
  assert.equal(sellerDelegatedKeyProbe(locked).keyCopyZeroed(), true);
  assert.deepEqual(fileBytes(world.path), storeBytes);
  assert.deepEqual(readdirSync(join(world.dataDirectory, 'transport')), transportEntries);

  await host.close();
  assert.equal(probe.keyCopyZeroed(), true);
  assert.deepEqual(running.encryptionKey, Uint8Array.from(KEY), 'the caller\'s array is never changed');

  // A start that fails after its custody exists (here at the startup sweep) zeroes its copy and releases the lock.
  const triggers = ['INSERT', 'UPDATE'].map((event) => `CREATE TRIGGER test_refuse_report_${event.toLowerCase()} BEFORE ${event} ON seller_delegated_retirement_reports BEGIN SELECT RAISE(ABORT, 'TEST report refused'); END`);
  withDatabase(world.path, (db) => { for (const trigger of triggers) db.exec(trigger); });
  const failing = { encryptionKey: Uint8Array.from(KEY) };
  await assert.rejects(world.start({ delegatedSessions: failing }), /TEST report refused/);
  assert.equal(sellerDelegatedKeyProbe(failing).keyCopyZeroed(), true);
  assert.equal(existsSync(lockPathOf(world.dataDirectory)), false);
  withDatabase(world.path, (db) => db.exec('DROP TRIGGER test_refuse_report_insert; DROP TRIGGER test_refuse_report_update'));
  const recovered = await world.start();
  assert.deepEqual(recovered.sessions.begin({ jobId: jobOf(1), buyer: buyer.claim, listingPin: pin, expiresAt: NOW + LIFETIME_MS }), { claim });
});

test('the key option is checked apart from its copy, and a custody\'s internals are found only from its store and host lease', async (t) => {
  const key = Uint8Array.from(KEY);
  assert.equal(validateDelegatedSessions({ encryptionKey: key }), key, 'the caller\'s own array comes back, uncopied');
  for (const bad of [{}, null, { encryptionKey: KEY.subarray(0, 31) }, { encryptionKey: [...KEY] }, { encryptionKey: key, extra: true }]) {
    assert.throws(() => validateDelegatedSessions(bad), (error) => error instanceof TypeError && error.code === 'seller_session_key_invalid', JSON.stringify(bad));
  }
  const { custody, store } = await custodyWorld(t);
  assert.equal(sellerDelegatedKeyInternals(store, custody.hostLease), custody.internals);
  const refused = (error) => error instanceof TypeError && error.code === undefined;
  // The public sessions object, alone or with the store, finds no handle; nor does a lease without its store or a copied lease.
  for (const [first, second] of [[custody.sessions], [store, custody.sessions], [store], [{}, custody.hostLease], [store, { ...custody.hostLease }],
    [store, null], [null, custody.hostLease], [custody.internals, custody.hostLease]]) {
    assert.throws(() => sellerDelegatedKeyInternals(first, second), refused);
  }
});

test('the internals constructor builds the handle for a store and a host lease, and the custody takes its handle from it', async (t) => {
  const { custody, store, dataDirectory, stop, clock } = await custodyWorld(t);
  const { internals, hostLease, sessions } = custody;
  const otherStore = createSellerTransportStore({ path: join(dataDirectory, 'transport', 'other.sqlite'), now: () => clock.time, delegatedKeys: true });
  t.after(() => otherStore.close());
  const plainStore = createSellerTransportStore({ path: join(dataDirectory, 'transport', 'plain.sqlite'), now: () => clock.time });
  t.after(() => plainStore.close());
  // The custody's own handle is the one the constructor gives for its store, every time.
  assert.equal(sellerDelegatedKeyInternals(store, hostLease), internals);
  assert.equal(sellerDelegatedKeyInternals(store, hostLease), internals);
  // Another key store under the same lease gets a handle of its own, built over that store's database.
  const built = sellerDelegatedKeyInternals(otherStore, hostLease);
  assert.notEqual(built, internals);
  assert.equal(sellerDelegatedKeyInternals(otherStore, hostLease), built);
  assert.equal(built.db, sellerStoreInternals(otherStore).db);
  assert.deepEqual(Object.keys(built).sort(), Object.keys(internals).sort());
  const job = jobOf(1);
  sessions.begin({ jobId: job, buyer: buyer.claim, listingPin: PIN, expiresAt: NOW + LIFETIME_MS });
  assert.notEqual(internals.readSession(job), null);
  assert.equal(built.readSession(job), null, 'the new handle reads its own store, not the custody\'s');
  assert.equal(built.open(built.seal(new Uint8Array([7]), { label: 'test-label', jobId: job, version: 1 }), { label: 'test-label', jobId: job, version: 1 })[0], 7);
  // A store without the key tables gets nothing, and a lease only `openDelegatedCustody` makes is required.
  assert.throws(() => sellerDelegatedKeyInternals(plainStore, hostLease), (error) => error instanceof TypeError && error.code === undefined);
  assert.throws(() => sellerDelegatedKeyInternals(otherStore, Object.freeze({ assertCurrent() {} })), (error) => error instanceof TypeError && error.code === undefined);
  // The built handle ends with the lease it was built under.
  stop(true);
  assert.throws(() => built.transaction(() => undefined), stoppedRefusal);
  assert.throws(() => built.seal(new Uint8Array([7]), { label: 'test-label', jobId: job, version: 1 }), stoppedRefusal);
});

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
  const issue = (scopeHash, assertStillLive) => world.store.challenges.issue({ jobId: jobA, buyer: buyer.claim }, scopeHash, { assertStillLive });
  const [hashA, hashB] = [sha256Hex('TEST scope A'), sha256Hex('TEST scope B')];
  let seenInside = null;
  const issued = issue(hashA, () => { seenInside = { inTransaction: internals.db.inTransaction, session: internals.readSession(jobA) }; internals.assertLease(hostLease); });
  assert.deepEqual(Object.keys(issued).sort(), ['expiresAt', 'sessionNonce']);
  assert.deepEqual(seenInside, { inTransaction: true, session: sessions.state(jobA) });
  assert.equal(challenges(), 1);
  assert.throws(() => issue(hashB, () => {
    internals.db.prepare('UPDATE seller_delegated_keys SET revision = revision + 1 WHERE jobId = ?').run(jobA);
    assert.equal(internals.readSession(jobA).revision, 2);
    throw new Error('TEST hook refuses');
  }), /TEST hook refuses/);
  assert.equal(internals.readSession(jobA).revision, 1);
  assert.throws(() => issue(hashB, () => internals.assertLease(Object.freeze({ assertCurrent() {} }))), stoppedRefusal);
  assert.equal(internals.db.inTransaction, false);
  assert.equal(challenges(), 1);
  issue(hashB, () => internals.assertLease(hostLease));
  assert.equal(challenges(), 2);

  // The signer: exactly the request's signing bytes, under the row's own claim.
  const request = requestFor({ jobId: jobA }, expiresAt);
  const input = { jobId: jobA, request, generation: 0, lease: hostLease };
  const adapter = wireSignerFor(internals, input);
  const signature = adapter.sign(wireEnvelopeSigningBytes(request));
  assert.equal(adapter.claim, claimA);
  assert.throws(() => adapter.sign(Buffer.from('TEST other bytes')), /signs only its own request/);
  await openDelegatedRequest({ request, claim: claimA, signature, profile: PUBLIC_PROFILE });
  await assert.rejects(openDelegatedRequest({ request, claim: claimB, signature, profile: PUBLIC_PROFILE }), (error) => error.code === 'peer_signature_invalid');
  const requestB = requestFor({ jobId: jobB }, expiresAt);
  await openDelegatedRequest({ request: requestB, claim: claimB, signature: internals.signDelegatedRequest({ ...input, jobId: jobB, request: requestB }).signature, profile: PUBLIC_PROFILE });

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
  await openDelegatedRequest({ request, claim: claimA, signature: resigned.signature, profile: PUBLIC_PROFILE });
});

// The public retirement entry, run from the packed package in the consumer made by `npm run seller:prepare`:
// `retireNow` records one report for a live key and one for a damaged key, keeps both rows and the records across a clean
// restart, and reads no node, buyer or journal source. The same installed package with its guard switch at the documented
// refusing value, started with no loader, refuses first.
test('retireNow keeps a live key and durable report without any retirement source read', { timeout: INSTALLED_RUN_TIMEOUT_MS * 3 }, (t) => {
  assert.ok(process.env.DACS_SELLER_SMOKE_DIR, 'set DACS_SELLER_SMOKE_DIR to a directory made by npm run seller:prepare -- <dir>');
  const app = realpathSync(process.env.DACS_SELLER_SMOKE_DIR);
  assert.equal(staleSetupReason(app), null, 'setup must provision these exact sources, lock and runtime');
  assert.ok(relativePathIsOutside(join(app, 'node_modules')), 'the consumer is outside the repository');
  const work = mkdtempSync(join(app, 'retirement-probe-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  for (const helper of ['installed-seller-host.mjs', 'signed-buyer-driver.mjs']) copyFileSync(fileURLToPath(new URL(`./helpers/${helper}`, import.meta.url)), join(work, helper));
  const installedGuard = pathToFileURL(realpathSync(join(app, 'node_modules', '@kynesyslabs', 'dacs-seller', 'src', 'kit-operation-guard.mjs'))).href;
  const register = join(work, 'register-kit-guard-fixture.mjs');
  writeFileSync(register, `import { registerKitGuardFixture } from ${JSON.stringify(new URL('./helpers/kit-guard-fixture.mjs', import.meta.url).href)};\n`
    + `registerKitGuardFixture([${JSON.stringify(installedGuard)}]);\n`);
  // Records every file the child opens, so the run can prove the retirement call opened nothing under the wire journal.
  const recorder = join(work, 'record-data-opens.mjs');
  writeFileSync(recorder, `import fs from 'node:fs';\nimport fsp from 'node:fs/promises';\nimport { syncBuiltinESMExports } from 'node:module';\n`
    + `import { resolve } from 'node:path';\nconst opened = (globalThis.__TEST_DATA_OPENS = []);\n`
    + `const record = (original) => (path, ...rest) => { if (typeof path === 'string') opened.push(resolve(path)); return original(path, ...rest); };\n`
    + `for (const [target, names] of [[fs, ['open', 'openSync', 'readFile', 'readFileSync', 'createReadStream']], [fsp, ['open', 'readFile']]]) `
    + `for (const name of names) target[name] = record(target[name]);\nsyncBuiltinESMExports();\n`);
  const nodeOptions = [`--import=${pathToFileURL(register).href}`, `--import=${pathToFileURL(recorder).href}`].join(' ');
  const run = spawnSync(process.execPath, [join(work, 'installed-seller-host.mjs'), '--retirement-probe'],
    { cwd: app, encoding: 'utf8', timeout: INSTALLED_RUN_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, env: { PATH: process.env.PATH, TMPDIR: work, NODE_OPTIONS: nodeOptions } });
  assert.equal(run.status, 0, `the installed retirement run failed\n${run.stdout}\n${run.stderr}`);
  const out = JSON.parse(run.stdout.trim().split('\n').at(-1));
  assert.deepEqual(out.environment, { execArgv: [], nodeOptions }, 'the child runs with only its own two loaders');

  // Two claims, one report each, and the live row's claim, scope, status, generation and revision unchanged.
  assert.match(out.claims.intact, /^did:demos:agent:[0-9a-f]{64}$/);
  assert.match(out.claims.damaged, /^did:demos:agent:[0-9a-f]{64}$/);
  assert.deepEqual(Object.keys(out.report).sort(), ['at', 'code', 'jobId', 'revision']);
  assert.equal(out.report.code, 'seller_session_retirement_proof_unavailable');
  assert.equal(out.report.revision, 1);
  assert.ok(Number.isSafeInteger(out.report.at) && out.report.at > 0, 'the report carries the host clock');
  assert.equal(out.report.jobId, out.state.intact.scope.jobId);
  for (const [who, claim] of [['intact', out.claims.intact], ['damaged', out.claims.damaged]]) {
    assert.equal(out.state[who].claim, claim);
    assert.equal(out.state[who].status, 'live');
    assert.equal(out.state[who].generation, 0);
    assert.equal(out.state[who].revision, 1);
  }
  assert.deepEqual(out.stateAfterRestart, out.state, 'a restart keeps the row, its generation and its revision');
  assert.equal(out.damagedReport.jobId, out.state.damaged.scope.jobId);
  assert.equal(out.damagedReport.code, 'seller_session_retirement_failed');
  assert.equal(out.damagedReport.revision, 1);
  assert.equal(out.swept.scanned, 2);
  assert.equal(out.swept.reported, 2);
  assert.equal(out.keyRows, 2, 'no key was deleted or added');
  assert.equal(out.keyPrinted, false, 'no report carries the seller key');

  // The report is on disk before the restart and is the same row after it.
  const persisted = Object.fromEntries(out.persisted.map((item) => [item.jobId, item]));
  assert.deepEqual(persisted[out.report.jobId], out.report);
  assert.equal(persisted[out.damagedReport.jobId].code, 'seller_session_retirement_proof_unavailable', 'the row was still intact at the sweep');
  const afterRestart = Object.fromEntries(out.reportsAfterRestart.map((item) => [item.jobId, item]));
  assert.deepEqual(afterRestart[out.report.jobId], out.report);
  assert.equal(afterRestart[out.damagedReport.jobId].code, 'seller_session_retirement_failed');
  const afterRetire = Object.fromEntries(out.reportsAfterRetire.map((item) => [item.jobId, item]));
  assert.deepEqual(afterRetire[out.report.jobId], out.report);
  assert.deepEqual(afterRetire[out.damagedReport.jobId], out.damagedReport);

  // Every refusal names its cause and writes no report.
  assert.deepEqual(out.refusals.unknown, { name: 'Error', code: 'seller_session_unknown_job', status: 404, hasCause: false });
  for (const [reason, refusal] of Object.entries(out.refusals).filter(([name]) => name !== 'unknown')) {
    assert.deepEqual(refusal, { name: 'Error', code: 'seller_session_request_invalid', status: 400, hasCause: false }, reason);
  }
  assert.deepEqual(out.reportsAfterRefusals, out.reportsBeforeRefusals);
  assert.deepEqual(out.killed, { name: 'Error', code: 'seller_stopped', status: 503, hasCause: false });
  assert.deepEqual(out.reportsUnderKill.map(({ jobId }) => jobId), out.reportsAfterRefusals);
  assert.deepEqual(out.closed, { name: 'Error', code: 'seller_stopped', status: 503, hasCause: false });

  // Neither the report nor the sweep asks a node, a buyer source or the wire journal.
  for (const [before, after] of [['beforeRetire', 'afterRetire'], ['beforeSweep', 'afterSweep'], ['beforeRetireDamaged', 'afterRetireDamaged']]) {
    assert.deepEqual(out.reads[after], out.reads[before], `${after} reads nothing`);
  }

  // The shipped switch admits. The same installed package with only that switch at its documented refusing value, 'off', and started
  // clean, with no loader or option, reads it and refuses before a directory, lock, session or report.
  const installedPackage = join(app, 'node_modules', '@kynesyslabs', 'dacs-seller');
  const held = join(work, 'held-consumer'), heldPackage = join(held, 'node_modules', '@kynesyslabs', 'dacs-seller');
  const guardFile = join(heldPackage, 'src', 'kit-operation-guard.mjs');
  const switchLine = /^(export const KIT_OPERATION_GUARD = )'testnet-tp1';$/m;
  cpSync(installedPackage, heldPackage, { recursive: true, filter: (source) => basename(source) !== 'node_modules' });
  if (existsSync(join(installedPackage, 'node_modules'))) symlinkSync(join(installedPackage, 'node_modules'), join(heldPackage, 'node_modules'));
  for (const helper of ['installed-seller-host.mjs', 'signed-buyer-driver.mjs']) copyFileSync(join(work, helper), join(held, helper));
  assert.match(readFileSync(join(installedPackage, 'src', 'kit-operation-guard.mjs'), 'utf8'), switchLine, 'the shipped switch admits');
  writeFileSync(guardFile, readFileSync(guardFile, 'utf8').replace(switchLine, "$1'off';"));
  const off = spawnSync(process.execPath, [join(held, 'installed-seller-host.mjs')],
    { cwd: app, encoding: 'utf8', timeout: INSTALLED_RUN_TIMEOUT_MS, env: { PATH: process.env.PATH, TMPDIR: work } });
  assert.equal(off.status, 0, `the guard-off run failed\n${off.stdout}\n${off.stderr}`);
  const refused = JSON.parse(off.stdout.trim().split('\n').at(-1));
  assert.deepEqual(refused.environment, { execArgv: [], nodeOptions: null }, 'the child has no loader or option');
  assert.equal(realpathSync(join(app, refused.packageRoot)), realpathSync(heldPackage), 'the child loaded the package with the off switch');
  assert.deepEqual(refused.guardOff,
    { guard: 'off', start: { name: 'KitOperationGuardError', code: 'kit_operation_guard_off', entry: 'startSellerHost' } });
});

// True when `path` resolves above this repository's root.
function relativePathIsOutside(path) {
  return !realpathSync(path).startsWith(realpathSync(fileURLToPath(new URL('../../../', import.meta.url))));
}
