// The seller host's ownership of its state lock and of everything opened under it. One controller adopts each resource as the
// host opens it and closes them newest first, on a failed start and at close(); a registered writer closes and settles before
// the store closes; the lock is released last, and only when every closer resolved. Host starts go through the spied copy of
// src/host.mjs (helpers/host-start-spies.mjs), which records each adoption, closer call, sync, listen and lock release.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { generateCanonicalJobId } from '@kynesyslabs/dacs';
import { createHostOwnership } from '../src/dacs/host-ownership.mjs';
import { agreementInput } from '../src/dacs/purchase-protocol.mjs';
import { SELLER_STATE_LOCK_FILE, acquireSellerStateLock } from '../src/devnet-demo/seller-state-lock.mjs';
import { fixtureIdentityBundle } from './fixtures/listings.mjs';
import { commitmentFixture } from './helpers/commitment-fixture.mjs';
import { contextHostFixture } from './helpers/host-context-client.mjs';
import { events, faults, importSpiedHost, records, releaseRetainedState, resetSpies } from './helpers/host-start-spies.mjs';
import { enrollment, testWalletSession } from './helpers/kit-wallet-session.mjs';
import { proxyListener } from './helpers/listener-host.mjs';
import { proposalForInput } from './helpers/proposal-admission-fixture.mjs';
import { NOW, buyer, seller } from './helpers/protocol-fixture.mjs';
import { FIXTURE_ENDPOINT, wireBuyer } from './helpers/wire-buyer.mjs';
import { PATHS } from './helpers/wire-routes-world.mjs';

const { startSellerHost, KIT_TP1_VET_MODE } = await importSpiedHost();
const REQUEST_DEADLINE_MS = 15_000;
const SIGNING_DEADLINE_MS = 10_000;
const SWEEP_INTERVAL_MS = 60_000;
const NOT_READY = [503, true, 'seller_not_ready'];
const STOPPED = [503, true, 'seller_stopped'];

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};
const flush = async () => { for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setImmediate(resolve)); };
const failureOf = (work) => work.then(() => null, (error) => error);
const lockedOut = (error) => error?.code === 'seller_state_locked';
const lockPresent = (directory) => existsSync(join(directory, SELLER_STATE_LOCK_FILE));
const jobOf = (label) => generateCanonicalJobId({ timestamp: NOW, entropy: createHash('sha256').update(String(label)).digest().subarray(0, 10) });
const refusal = (answer) => [answer.status, answer.signed, answer.body.error];
const adoptions = () => events.filter((event) => event.startsWith('adopt:')).map((event) => event.slice('adopt:'.length));
const closes = () => events.filter((event) => event.startsWith('close:')).map((event) => event.slice('close:'.length));
const count = (event) => events.filter((seen) => seen === event).length;
const before = (first, second) => events.indexOf(first) >= 0 && events.indexOf(first) < events.indexOf(second);

/** Asserts that the closers ran newest adoption first and that the state lock was released after all of them. */
function assertReleasedInReverse(label) {
  assert.deepEqual(closes(), adoptions().reverse(), `${label}: every adopted resource closed, newest first`);
  assert.equal(events.at(-1), 'release:state-lock', `${label}: the state lock is released last`);
}

/** A wallet-session port whose close() also closes its transport owner, counted in `closes`. */
function ownedPort(options) {
  const port = testWalletSession(options);
  const owned = { owner: port.owner, closes: 0 };
  owned.walletSession = { ...port.walletSession, close: () => { owned.closes++; port.owner.close(); } };
  return owned;
}

/** Starts hosts through the spied copy over one commitment fixture and one data directory; the spies start cleared. */
async function spiedHostFixture(t) {
  resetSpies();
  const f = await commitmentFixture(t, { vetMode: KIT_TP1_VET_MODE, publicEndpoint: FIXTURE_ENDPOINT });
  const dataDirectory = await mkdtemp(join(tmpdir(), 'TEST-host-ownership-'));
  const { nativeArtifactAnchor, ...config } = f.config;
  // The host owns its durable directory, Vet mode and challenge ledger and has no early commit.
  for (const key of ['durableDirectory', 'commitOnSignature', 'vetMode', 'challengeLedger']) delete config[key];
  const hosts = [];
  const start = async (changes = {}) => {
    const host = await startSellerHost({ ...config, artifactAnchor: nativeArtifactAnchor, dataDirectory, walletSession: testWalletSession().walletSession,
      participantImplementations: enrollment(), listener: proxyListener(), ...changes });
    hosts.push(host);
    return host;
  };
  t.after(async () => {
    for (const host of hosts) await host.close().catch(() => {});
    releaseRetainedState();
    await rm(dataDirectory, { recursive: true, force: true });
  });
  return { ...f, dataDirectory, start };
}

/** Starts and closes a host once, so the directory carries its format marker, then puts a file where the wire journal goes. */
async function plantJournalFile(f) {
  await (await f.start()).close();
  const planted = join(f.dataDirectory, 'wire-journal');
  rmSync(planted, { recursive: true });
  writeFileSync(planted, '');
  resetSpies();
  return planted;
}

/** A store stand-in that refuses a write once it is closed; its close is pushed onto `order`. */
function storeDouble(order) {
  const store = { written: [], closes: 0, closed: false };
  store.write = (entry) => { if (store.closed) throw new Error('TEST the store is closed'); store.written.push(entry); };
  store.close = () => { store.closes++; store.closed = true; order.push('store'); };
  return store;
}

test('a failure at each startup stage closes everything opened before it in reverse order, except registered writers close before the store, and releases the lock last', async (t) => {
  const rows = [
    { stage: 'finalize rejects', opened: ['wallet-session'], arrange: () => {
      const original = new Error('TEST finalize failed');
      return { port: ownedPort({ finalize: async () => { throw original; } }), refused: (error) => error === original };
    } },
    { stage: 'the agent refuses an incomplete native artifact anchor', opened: ['wallet-session', 'store'], arrange: (f) => {
      const incomplete = { ...f.native };
      delete incomplete.readRetained;
      return { port: ownedPort(), changes: { artifactAnchor: incomplete }, refused: /native demo artifact capability is incomplete/ };
    } },
    { stage: 'the wire journal path is a file', opened: ['wallet-session', 'store', 'agent', 'host-work'], arrange: async (f) => {
      const planted = await plantJournalFile(f);
      return { port: ownedPort(), refused: (error) => error?.code === 'seller_replay_guard_invalid', undo: () => rmSync(planted) };
    } },
  ];
  for (const row of rows) {
    const f = await spiedHostFixture(t);
    const { port, changes = {}, refused, undo } = await row.arrange(f), intervals = t.mock.method(globalThis, 'setInterval');
    await assert.rejects(f.start({ walletSession: port.walletSession, ...changes }), refused, row.stage);
    assert.deepEqual(adoptions(), row.opened, `${row.stage}: what the host had opened`);
    assertReleasedInReverse(row.stage);
    assert.equal(lockPresent(f.dataDirectory), false, `${row.stage}: no lock file is left`);
    assert.equal(port.closes, 1, `${row.stage}: the port was closed once`);
    assert.throws(() => port.owner.currentLocal(), { code: 'transport_closed' }, `${row.stage}: the port's owner handle is closed`);
    assert.equal(intervals.mock.calls.some((call) => call.arguments[1] === SWEEP_INTERVAL_MS), false, `${row.stage}: no sweep was scheduled`);
    assert.equal(records.signals.at(-1).aborted, true, `${row.stage}: the host's shutdown signal is aborted`);
    intervals.mock.restore();
    undo?.();
    const fresh = await f.start();
    await fresh.close();
  }
});

test('a pre-listen EADDRINUSE refusal closes the constructed server before lock release', async (t) => {
  const f = await spiedHostFixture(t), taken = createServer();
  taken.listen({ host: '127.0.0.1', port: 0 });
  await once(taken, 'listening');
  t.after(() => taken.close());
  await assert.rejects(f.start({ listener: proxyListener({ port: taken.address().port }) }), { code: 'EADDRINUSE' });
  assert.deepEqual(adoptions(), ['wallet-session', 'store', 'agent', 'host-work', 'readiness', 'listener']);
  assertReleasedInReverse('a refused listen');
  assert.equal(records.servers.length, 1, 'one server was constructed');
  assert.equal(records.servers[0].listening, false, 'and it is closed');
  assert.equal(lockPresent(f.dataDirectory), false);
  const host = await f.start();
  await host.close();
});

test('a fresh start syncs the new `seller/` and `transport/` entries in the data directory, and the new database entries, before it listens; an injected sync failure rejects startup, closes in reverse order, releases the lock last and serves no answer first', async (t) => {
  const f = await spiedHostFixture(t), transport = join(f.dataDirectory, 'transport');
  const host = await f.start();
  const transportSync = events.indexOf(`sync:${transport}`), dataSync = events.indexOf(`sync:${f.dataDirectory}`, transportSync);
  assert.ok(transportSync >= 0 && dataSync > transportSync, `both syncs completed: ${events.join(' ')}`);
  assert.ok(dataSync < events.indexOf('listen'), 'both completed before the server was asked to listen');
  await host.close();
  for (const path of [transport, f.dataDirectory]) {
    resetSpies();
    const injected = new Error(`TEST the sync of ${path} failed`);
    // The data directory is also synced earlier, by its format check; only the sync after the publisher is built fails here.
    faults.beforeSync = (synced) => { if (synced === path && records.publishers.length > 0) throw injected; };
    await assert.rejects(f.start(), (error) => error === injected, path);
    assert.deepEqual([count('listen'), records.servers.length], [0, 0], `${path}: no server was made, so nothing was answered`);
    assertReleasedInReverse(path);
    assert.ok(adoptions().includes('readiness') && !adoptions().includes('listener'), `${path}: the publisher was built and closed`);
    assert.equal(lockPresent(f.dataDirectory), false);
  }
  faults.beforeSync = null;
  await (await f.start()).close();
});

test('a registered closer that resolves while its settled promise is still pending keeps the state lock until that promise settles; a second start is refused meanwhile, and the lock is released once it settles', async (t) => {
  const f = await spiedHostFixture(t), lock = await acquireSellerStateLock(f.dataDirectory);
  t.after(() => lock.release());
  const ownership = createHostOwnership(lock), lease = ownership.lease(f.dataDirectory);
  assert.ok(Object.isFrozen(lease));
  assert.deepEqual(Object.keys(lease).sort(), ['dataDirectory', 'register']);
  assert.equal(lease.dataDirectory, f.dataDirectory);
  assert.throws(() => lease.register(1), TypeError, 'a closer must be a function');
  assert.throws(() => lease.register(() => {}, 1), TypeError, 'a settled value must be a promise');
  const registeredWork = deferred(), adoptedWork = deferred();
  lease.register(() => {}, registeredWork.promise);
  ownership.adopt('x', () => {}, adoptedWork.promise);
  let released = false, lateCloses = 0;
  const releasing = ownership.release().then(() => { released = true; });
  await flush();
  assert.deepEqual([released, lockPresent(f.dataDirectory), lock.held()], [false, true, true], 'the closers resolved and the lock is kept');
  await assert.rejects(f.start(), lockedOut);
  const late = [() => ownership.adopt('late', () => { lateCloses++; }), () => ownership.track(Promise.resolve()), () => lease.register(() => { lateCloses++; })];
  for (const call of late) assert.throws(call, { code: 'host_ownership_closed' });
  registeredWork.resolve();
  await flush();
  assert.deepEqual([released, lock.held()], [false, true], 'the registered work settled; the adopted work still holds the lock');
  adoptedWork.resolve();
  await releasing;
  assert.deepEqual([lockPresent(f.dataDirectory), lateCloses], [false, 0], 'the lock is gone and nothing adopted late was closed');
  await (await f.start()).close();
});

test('a registered writer finishes its store write before the store closer starts, and a writer whose closer failed is reported without waiting for its work', { timeout: 5000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'TEST-host-ownership-barrier-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  // A closer that resolves starts the writer's last write; the store stays open until that write settles.
  const lock = await acquireSellerStateLock(directory), order = [], store = storeDouble(order);
  const ownership = createHostOwnership(Object.freeze({ ...lock, release: () => { lock.release(); order.push('state-lock'); } }));
  const writeGate = deferred(), written = deferred();
  ownership.lease(directory).register(() => { writeGate.promise.then(() => store.write('TEST final record')).then(written.resolve, written.resolve); }, written.promise);
  ownership.adopt('store', () => store.close());
  let released = false;
  const releasing = ownership.release().then(() => { released = true; });
  await flush();
  assert.deepEqual([released, store.closes, lock.held()], [false, 0, true], 'the store and the lock wait for the writer');
  writeGate.resolve();
  await releasing;
  assert.deepEqual([store.written, order], [['TEST final record'], ['store', 'state-lock']], 'the write landed, then the store closed, then the lock');

  // A failed closer, registered or adopted: its work is never awaited, the store stays open, the lock is kept.
  const cases = [
    { pending: ['lease:1', 'store', 'state-lock'], arrange: (owner, failing, work, doubles) => {
      owner.lease(directory).register(failing, work);
      owner.adopt('store', () => doubles.store.close());
      owner.lease(directory).register(doubles.counted('lease:2'), Promise.resolve());
      owner.adopt('x', doubles.counted('x'));
    } },
    { pending: ['y', 'state-lock'], arrange: (owner, failing, work, doubles) => {
      owner.adopt('z', doubles.counted('z'));
      owner.adopt('y', failing, work);
    } },
  ];
  for (const { pending, arrange } of cases) {
    const held = await acquireSellerStateLock(directory), owner = createHostOwnership(held), injected = new Error('TEST writer close failed'), work = deferred();
    const calls = {}, doubles = { store: storeDouble([]), counted: (name) => () => { calls[name] = (calls[name] ?? 0) + 1; } };
    arrange(owner, () => Promise.reject(injected), work.promise, doubles);
    const failure = await failureOf(owner.release());
    assert.ok(failure instanceof AggregateError, `${pending[0]}: release rejects while the failed closer's work is pending`);
    assert.deepEqual([failure.message, failure.cause, failure.errors.includes(injected)], ['seller host cleanup failed', injected, true]);
    assert.deepEqual(failure.pending, pending);
    assert.ok(Object.isFrozen(failure.pending));
    assert.ok(Object.values(calls).every((n) => n === 1) && Object.keys(calls).length === (pending.length === 3 ? 2 : 1), `${pending[0]}: every other closer ran once`);
    assert.equal(doubles.store.closes, 0, 'the store is never closed');
    assert.deepEqual([lockPresent(directory), held.held()], [true, true], 'the lock is kept');
    assert.equal(await failureOf(owner.release()), failure, 'a second release gives the same rejection');
    work.resolve();
    held.release();
  }
});

test('a failed adopted store closer keeps the lock at startup and runtime close', async (t) => {
  const injected = new Error('TEST store close failed');
  const startup = await spiedHostFixture(t);
  await plantJournalFile(startup);
  faults.storeClose = injected;
  const unsettled = await failureOf(startup.start());
  assert.equal(unsettled?.code, 'host_start_unsettled', String(unsettled));
  assert.equal(unsettled.cause?.code, 'seller_replay_guard_invalid', 'the startup error stays the cause');
  assert.deepEqual([unsettled.errors.includes(injected), unsettled.pending], [true, ['store', 'state-lock']]);
  assert.deepEqual([count('release:state-lock'), records.unclosedStores.length, lockPresent(startup.dataDirectory)], [0, 1, true]);
  await assert.rejects(startup.start(), lockedOut);

  // The startup row's store stays open until the test ends.
  const runtime = await spiedHostFixture(t), keptBefore = records.unclosedStores.length;
  faults.storeClose = injected;
  const host = await runtime.start(), failure = await failureOf(host.close());
  assert.ok(failure instanceof AggregateError, String(failure));
  assert.deepEqual([failure.cause, failure.pending], [injected, ['store', 'state-lock']]);
  assert.deepEqual([count('release:state-lock'), records.unclosedStores.length - keptBefore, lockPresent(runtime.dataDirectory)], [0, 1, true]);
  await assert.rejects(runtime.start(), lockedOut);
});

test('a refused state lock followed by a failed pre-ownership stages close preserves both errors', async (t) => {
  const f = await spiedHostFixture(t), holder = await f.start();
  resetSpies();
  const closeError = new Error('TEST stages close failed'), port = testWalletSession();
  const failure = await failureOf(f.start({ walletSession: { ...port.walletSession, close: () => Promise.reject(closeError) } }));
  assert.ok(failure instanceof AggregateError, String(failure));
  assert.equal(failure.message, 'seller host startup failed');
  assert.ok(lockedOut(failure.cause), 'the lock refusal is the cause');
  assert.deepEqual([failure.errors, failure.cause.cleanupError], [[closeError], undefined], 'the close error is reported, not attached');
  assert.deepEqual(events, [], 'the refused start made no controller and released nothing');
  assert.equal(records.locks.at(-1).held(), true, 'the holder keeps its lock');
  await assert.rejects(f.start(), lockedOut);
  await holder.close();
});

/** Resolves once the spied publisher's signer is asked for; fails at once if its `serve()` ends first. */
const signingReached = (reached) => Promise.race([reached.promise, records.serves.at(-1).then((outcome) => { throw new Error(`TEST serve ended first: ${outcome}`); })]);

test('the discovery publisher is adopted as readiness right after it is built: with a discovery attempt in flight, normal close and startup failure close it before host work, the agent and the store, answer the waiting serve discovery_closed, leave no publisher timer and release the lock last', async (t) => {
  const setTimer = t.mock.method(globalThis, 'setTimeout'), clearTimer = t.mock.method(globalThis, 'clearTimeout');
  const timers = [];
  const stallSigning = () => {
    const reached = deferred();
    faults.discoverySigning = () => { timers.push(setTimer.mock.calls.findLast((call) => call.arguments[1] === SIGNING_DEADLINE_MS).result); reached.resolve(); };
    return reached;
  };
  const assertPublisherClosed = async (label) => {
    const served = await records.serves.at(-1);
    assert.deepEqual([served.code, served.cause], ['discovery_unavailable', 'discovery_closed'], label);
    assert.ok(timers.length > 0 && timers.every((timer) => clearTimer.mock.calls.some((call) => call.arguments[0] === timer)), `${label}: no publisher timer is left`);
    for (const later of ['close:host-work', 'close:agent', 'close:store']) assert.ok(before('close:readiness', later), `${label}: readiness closes before ${later}`);
    assert.equal(events.at(-1), 'release:state-lock', label);
  };

  const f = await spiedHostFixture(t), reached = stallSigning(), host = await f.start();
  await signingReached(reached);
  records.signals.at(-1).addEventListener('abort', () => events.push('shutdown:abort'));
  await host.close();
  assert.ok(before('shutdown:abort', 'close:sweep'), 'close() stops the host work before release begins');
  assert.equal(count('close:host-work'), 1, 'release calls the memoized host-work closer once');
  assert.ok(before('close:listener', 'close:readiness'), 'the listener closes first');
  await assertPublisherClosed('normal close');

  const g = await spiedHostFixture(t), failed = new Error('TEST data directory sync failed'), held = stallSigning();
  faults.beforeSync = async (path) => { if (path === g.dataDirectory && records.publishers.length > 0) { await signingReached(held); throw failed; } };
  await assert.rejects(g.start(), (error) => error === failed);
  assert.equal(adoptions().includes('listener'), false, 'the failure came before the server was made');
  assert.ok(before('close:store', 'close:wallet-session'));
  await assertPublisherClosed('startup failure');
});

test('a rejecting host-work drain is accounted for by release on runtime close', async (t) => {
  const f = await spiedHostFixture(t), host = await f.start(), injected = new Error('TEST artifact drain failed');
  faults.artifactDrain = injected;
  const failure = await failureOf(host.close());
  assert.ok(failure instanceof AggregateError, `close rejects with the cleanup aggregate, not the raw drain error: ${failure}`);
  assert.deepEqual([failure.message, failure.cause, failure.errors.includes(injected)], ['seller host cleanup failed', injected, true]);
  assert.deepEqual(failure.pending, ['host-work', 'state-lock']);
  assert.equal(count('close:host-work'), 1);
  assert.ok(before('close:host-work', 'close:agent') && before('close:host-work', 'close:store'), 'the agent and the store were still closed');
  assert.deepEqual([count('release:state-lock'), records.locks.at(-1).held()], [0, true], 'the lock is kept');
  await assert.rejects(f.start(), lockedOut);
});

/** Rows of the composed host's transport store, through a separate read-only handle. */
const storeRows = (f, sql, ...args) => {
  const db = new Database(join(f.dataDirectory, 'transport', 'transport.sqlite'), { readonly: true });
  try { return db.prepare(sql).all(...args).map((row) => ({ ...row })); } finally { db.close(); }
};

/** A spied host whose session admission holds one job's first context until `release()`, keeping close()'s serving window open. */
async function hostHoldingWork(t) {
  const heldJob = jobOf('held-work'), gate = deferred(), entered = deferred();
  t.after(() => gate.resolve());
  resetSpies();
  const f = await contextHostFixture(t, { startHost: startSellerHost }), { sessionAdmission } = f.config;
  const holding = { ...sessionAdmission, admit: async (query) => {
    if (query?.jobId === heldJob) { entered.resolve(); await gate.promise; }
    return sessionAdmission.admit(query);
  } };
  const host = await f.start({ demDeliveryContext: f.config.demDeliveryContext, sessionAdmission: holding }), client = await f.buyerFor(host);
  const wire = await wireBuyer({ buyer: { claim: buyer.claim, sign: buyer.signBytes }, seller: { claim: seller.claim, sign: seller.signBytes }, listingPin: host.listingPin, clock: () => NOW });
  const send = async (path, body, jobId, agreementHash) => client.post(path, await wire.signRequest(path, body, { jobId, agreementHash }));
  return { f, host, client, release: () => gate.resolve(),
    hold: async () => {
      const answer = client.requestContext(heldJob);
      await Promise.race([entered.promise, answer.then((ended) => { throw new Error(`TEST the held request ended first: ${ended.status} ${ended.text}`); })]);
      return { answer };
    },
    // Admits the job's context now; `send()` posts its proposal, a retained purchase stage.
    admittedProposal: async (jobId) => {
      const body = await f.proposal(host, jobId), agreementHash = body.transportIdentity.agreementHash;
      return { send: () => send(PATHS.proposals, body, jobId, agreementHash) };
    },
    newProposal: async (jobId) => {
      const body = await proposalForInput(agreementInput({ jobId, listing: f.config.listing, buyerBundle: fixtureIdentityBundle(buyer, NOW), generatedAt: NOW }), seller.claim);
      return send(PATHS.proposals, body, jobId, body.transportIdentity.agreementHash);
    } };
}

test('close keeps the serving window for a retained continuation and signs a new-request refusal', async (t) => {
  const h = await hostHoldingWork(t), retainedJob = jobOf('window-retained'), kill = join(h.f.dataDirectory, 'KILL');
  const retained = await h.admittedProposal(retainedJob), stopped = await h.admittedProposal(jobOf('window-stopped'));
  const held = await h.hold();
  const setTimer = t.mock.method(globalThis, 'setTimeout'), clearTimer = t.mock.method(globalThis, 'clearTimeout');
  let closed = false;
  const closing = h.host.close().then(() => { closed = true; });
  await flush();
  const answer = await retained.send();
  assert.deepEqual([answer.status, answer.signed, typeof answer.body.contribution], [200, true, 'object'], `the retained stage is answered and signed: ${answer.text}`);
  assert.deepEqual(storeRows(h.f, 'SELECT class FROM kit_reservations WHERE jobId = ? AND route = ?', retainedJob, PATHS.proposals), [{ class: 'purchase' }], 'charged once to its allocation');
  assert.deepEqual(storeRows(h.f, 'SELECT status FROM kit_ordinary_completions WHERE route = ?', PATHS.proposals), [{ status: 200 }], 'and its attempt completed');
  assert.deepEqual(refusal(await h.client.challenge(jobOf('window-new'))), NOT_READY, 'an ordinary close is no stop: a new job is refused not ready');
  assert.deepEqual(refusal(await h.newProposal(jobOf('window-new-proposal'))), NOT_READY, 'and so is a new proposal');
  writeFileSync(kill, '');
  assert.deepEqual(refusal(await h.client.challenge(jobOf('window-kill'))), STOPPED, 'KILL stops a challenge');
  assert.deepEqual(refusal(await stopped.send()), STOPPED, 'and an effect');
  rmSync(kill);
  assert.equal(closed, false, 'the held work keeps the window open');
  h.release();
  assert.deepEqual(refusal(await held.answer), NOT_READY, 'the held new purchase ends refused');
  await closing;
  const deadline = setTimer.mock.calls.find((call) => call.arguments[1] === REQUEST_DEADLINE_MS);
  assert.ok(deadline && clearTimer.mock.calls.some((call) => call.arguments[0] === deadline.result), 'the window armed its deadline and cleared it');
  assert.ok(before('close:listener', 'release:state-lock') && events.at(-1) === 'release:state-lock');

  // An idle host closes at once, with no deadline armed.
  const idle = await contextHostFixture(t, { startHost: startSellerHost }), idleHost = await idle.start(), armed = setTimer.mock.calls.length;
  await idleHost.close();
  assert.equal(setTimer.mock.calls.slice(armed).some((call) => call.arguments[1] === REQUEST_DEADLINE_MS), false, 'an idle close arms no deadline');
  setTimer.mock.restore();
  clearTimer.mock.restore();

  // Held work past the deadline: the listener closes at 15,000 ms and a later request reaches no handler.
  const late = await hostHoldingWork(t), lateHeld = await late.hold();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const lateClosing = late.host.close();
  await flush();
  assert.deepEqual(refusal(await late.client.challenge(jobOf('before-deadline'))), NOT_READY, 'before the deadline the listener still serves');
  t.mock.timers.tick(REQUEST_DEADLINE_MS);
  await flush();
  t.mock.timers.reset();
  await assert.rejects(late.client.challenge(jobOf('after-deadline')), 'after the deadline nothing answers');
  late.release();
  assert.deepEqual(refusal(await lateHeld.answer), NOT_READY, 'the held request is still answered');
  await lateClosing;
});
