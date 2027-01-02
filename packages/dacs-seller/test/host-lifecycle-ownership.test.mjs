import { onWindowDeployment } from './helpers/order-deployment.mjs';
// The seller host's ownership of its state lock and of everything opened under it. One controller adopts each resource as the
// host opens it and closes them newest first, on a failed start and at close(); a registered writer closes and settles before
// the store closes; the lock is released last, and only when every closer resolved. Host starts go through the spied copy of
// src/host.mjs (helpers/host-start-spies.mjs), which records each adoption, closer call, sync, listen and lock release.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs, { existsSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { createServer as createHttpServer, globalAgent } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { generateCanonicalJobId } from '@kynesyslabs/dacs';
import { isBoundedCallTimeout } from '../src/dacs/bounded-call.mjs';
import { createHostOwnership } from '../src/dacs/host-ownership.mjs';
import { admitStartOptions, productionPaymentPairOptionError } from '../src/dacs/host-start-options.mjs';
import { agreementInput } from '../src/dacs/purchase-protocol.mjs';
import { createOperatorBuyerAccess } from '../src/devnet-demo/buyer-access.mjs';
import { OPERATOR_CLOSING, createExactOperatorApproval, parsePolicyLedger } from '../src/devnet-demo/operator-approval.mjs';
import { SELLER_STATE_LOCK_FILE, acquireSellerStateLock } from '../src/devnet-demo/seller-state-lock.mjs';
import { sellerRecordsPurchaseResolver } from '../src/devnet-demo/seller-purchase-source.mjs';
import { trackConnections } from '../src/host-connections.mjs';
import { HOST_CLOSED, createHostEffectGate } from '../src/host-effect-gate.mjs';
import { createOwnedWork } from '../src/host-owned-work.mjs';
import { createHostPhases } from '../src/host-phases.mjs';
import { createStopCheck } from '../src/kill-switch.mjs';
import { ebWorld } from './helpers/effect-boundary-fixture.mjs';
import { fixtureIdentityBundle } from './fixtures/listings.mjs';
import { keyRecordBytes, replayNode } from './helpers/seller-node-wallet-world.mjs';
import { createSellerWalletSession, portOptions } from './helpers/seller-wallet-session-world.mjs';
import { commitmentFixture, paymentEvidenceFor } from './helpers/commitment-fixture.mjs';
import { contextCapability, contextHostFixture, presentContextAnswer } from './helpers/host-context-client.mjs';
import * as d5 from './helpers/d5-policy-fixtures.mjs';
import { T0, requestFor } from './helpers/d5-policy-fixtures.mjs';
import { events, faults, importSpiedHost, records, releaseRetainedState, resetSpies } from './helpers/host-start-spies.mjs';
import { enrollment, testWalletSession } from './helpers/kit-wallet-session.mjs';
import { proxyListener, tlsListener } from './helpers/listener-host.mjs';
import { proposalForInput } from './helpers/proposal-admission-fixture.mjs';
import { JOB, NOW, buyer, seller } from './helpers/protocol-fixture.mjs';
import { FIXTURE_ENDPOINT, wireBuyer } from './helpers/wire-buyer.mjs';
import { PATHS } from './helpers/wire-routes-world.mjs';
import { heldNodeOptions } from './helpers/kit-guard-fixture-register.mjs';

const { startSellerHost, KIT_TP1_VET_MODE } = await importSpiedHost();
const { receiptFeeCeilingsConfig } = await import('../src/dacs/seller-agent.mjs');
const REQUEST_DEADLINE_MS = 15_000;
const SIGNING_DEADLINE_MS = 10_000;
const IDENTITY_READ_DEADLINE_MS = 10_000;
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

/** Newest adoption first, except that every lease registration not closed yet closes just before the store. */
function reverseWithWriterBarrier() {
  const reversed = adoptions().reverse(), order = [];
  for (const name of reversed) {
    if (order.includes(name)) continue;
    if (name === 'store') order.push(...reversed.filter((other) => other.startsWith('lease:') && !order.includes(other)));
    order.push(name);
  }
  return order;
}

/** Asserts that the closers ran newest adoption first, registered writers before the store, and the lock was released after all of them. */
function assertReleasedInReverse(label) {
  assert.deepEqual(closes(), reverseWithWriterBarrier(), `${label}: every adopted resource closed, newest first`);
  assert.equal(events.at(-1), 'release:state-lock', `${label}: the state lock is released last`);
}

/** A wallet-session port whose close() also closes its transport owner, counted in `closes`. */
function ownedPort(options) {
  const port = testWalletSession(options);
  const owned = { owner: port.owner, closes: 0 };
  owned.walletSession = { ...port.walletSession, close: () => { owned.closes++; port.owner.close(); } };
  return owned;
}

/**
 * Starts hosts through the spied copy over one commitment fixture and one data directory, in the factory form; the spies start
 * cleared. The factory opens a payment-evidence journal (`lease:1`) and a wallet-session port under the lease. `start(changes)`
 * puts a `dataDirectory` in `changes` at the top level and every other member in the factory's result; `start(build)` with a
 * function makes the factory return `build(lease, members)` instead; `start(changes, abort)` also passes `abort`'s `signal` and
 * `abortDeadlineMs`. `counts.factory` counts the factory's calls.
 */
async function spiedHostFixture(t) {
  resetSpies();
  const f = await commitmentFixture(t, { vetMode: KIT_TP1_VET_MODE, publicEndpoint: FIXTURE_ENDPOINT, deferPaymentEvidence: true });
  const dataDirectory = await mkdtemp(join(tmpdir(), 'TEST-host-ownership-'));
  const { nativeArtifactAnchor, ...config } = f.config;
  // The host owns its durable directory, Vet mode and challenge ledger; without the early commitment setting that route is unmounted.
  for (const key of ['durableDirectory', 'commitOnSignature', 'vetMode', 'challengeLedger']) delete config[key];
  const hosts = [], counts = { factory: 0 };
  const optionsFor = (changes = {}) => {
    const { dataDirectory: directory = dataDirectory, ...members } = typeof changes === 'function' ? {} : changes;
    return { dataDirectory: directory, buildCapabilities: async (lease) => {
      counts.factory++;
      const result = { ...config, ...paymentEvidenceFor(lease), artifactAnchor: nativeArtifactAnchor, walletSession: testWalletSession().walletSession,
        participantImplementations: enrollment(), listener: proxyListener(), ...members };
      return typeof changes === 'function' ? changes(lease, result) : result;
    } };
  };
  const start = async (changes, abort = {}) => {
    const host = await onWindowDeployment(startSellerHost, { ...optionsFor(changes), ...abort });
    hosts.push(host);
    return host;
  };
  t.after(async () => {
    for (const host of hosts) await host.close().catch(() => {});
    releaseRetainedState();
    await rm(dataDirectory, { recursive: true, force: true });
  });
  return { ...f, config, dataDirectory, start, optionsFor, counts };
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
  // A port the stages refuse by shape, and one whose connection names an endpoint the binding refuses.
  const withoutFinalize = (port) => ({ ...port.walletSession, finalize: undefined });
  const unbindable = (port) => ({ ...port.walletSession, authority: { ...port.walletSession.authority, context: () => ({ ...port.walletSession.authority.context(), endpoint: 'http://rpc.example.invalid/rpc' }) } });
  const rows = [
    { stage: 'the factory throws after two registrations, having closed its port', opened: ['lease:1', 'lease:2'], arrange: () => {
      const original = new Error('TEST factory failed'), port = ownedPort();
      return { port, build: (lease) => { lease.register(() => {}); port.walletSession.close(); throw original; }, refused: (error) => error === original };
    } },
    { stage: 'the result carries dataDirectory', opened: ['lease:1', 'wallet-session'], arrange: () => {
      const port = ownedPort();
      return { port, build: (lease, members) => ({ ...members, walletSession: port.walletSession, dataDirectory: lease.dataDirectory }), refused: /must not carry dataDirectory/ };
    } },
    { stage: 'the result has an unknown member', opened: ['lease:1', 'wallet-session'], arrange: () => {
      const port = ownedPort();
      return { port, changes: { walletSession: port.walletSession, TEST_unknown: true }, refused: /unknown seller host option: TEST_unknown/ };
    } },
    { stage: 'the listener is invalid', opened: ['lease:1', 'wallet-session'], arrange: () => {
      const port = ownedPort();
      return { port, changes: { walletSession: port.walletSession, listener: { mode: 'proxy' } }, refused: { code: 'listener_invalid' } };
    } },
    { stage: 'the stages refuse the port by shape', opened: ['lease:1', 'wallet-session'], arrange: () => {
      const port = ownedPort();
      return { port, changes: { walletSession: withoutFinalize(port) }, refused: /walletSession needs authority/ };
    } },
    { stage: 'the binding refuses the connection', opened: ['lease:1', 'wallet-session'], arrange: () => {
      const port = ownedPort();
      return { port, changes: { walletSession: unbindable(port) }, refused: { code: 'tp1_local_binding_invalid' } };
    } },
    { stage: 'finalize rejects', opened: ['lease:1', 'wallet-session'], arrange: () => {
      const original = new Error('TEST finalize failed'), port = ownedPort({ finalize: async () => { throw original; } });
      return { port, changes: { walletSession: port.walletSession }, refused: (error) => error === original };
    } },
    { stage: 'the agent refuses an incomplete native artifact anchor', opened: ['lease:1', 'wallet-session', 'store'], arrange: (f) => {
      const incomplete = { ...f.native }, port = ownedPort();
      delete incomplete.readRetained;
      return { port, changes: { walletSession: port.walletSession, artifactAnchor: incomplete }, refused: /native demo artifact capability is incomplete/ };
    } },
    { stage: 'the wire journal path is a file', opened: ['lease:1', 'wallet-session', 'store', 'agent', 'host-work'], arrange: async (f) => {
      const planted = await plantJournalFile(f), port = ownedPort();
      return { port, changes: { walletSession: port.walletSession }, refused: (error) => error?.code === 'seller_replay_guard_invalid', undo: () => rmSync(planted) };
    } },
  ];
  for (const row of rows) {
    const f = await spiedHostFixture(t);
    const { port, build, changes, refused, undo } = await row.arrange(f), intervals = t.mock.method(globalThis, 'setInterval');
    await assert.rejects(f.start(build ?? changes), refused, row.stage);
    assert.deepEqual(adoptions(), row.opened, `${row.stage}: what the host had opened`);
    assertReleasedInReverse(row.stage);
    assert.equal(lockPresent(f.dataDirectory), false, `${row.stage}: no lock file is left`);
    // The host may close a port the stages refused or already closed a second time.
    assert.ok(port.closes >= 1, `${row.stage}: the port was closed`);
    assert.throws(() => port.owner.currentLocal(), { code: 'transport_closed' }, `${row.stage}: the port's owner handle is closed`);
    assert.equal(intervals.mock.calls.some((call) => call.arguments[1] === SWEEP_INTERVAL_MS), false, `${row.stage}: no sweep was scheduled`);
    assert.equal(records.signals.at(-1).aborted, true, `${row.stage}: the host's shutdown signal is aborted`);
    if (row.opened.includes('agent')) {
      // The admission buyer lookup is bound before the agent step; a start that fails after it leaves the lookup closed.
      const lease = records.leases.at(-1);
      assert.deepEqual([lease.admissionBuyerForJob(JOB), lease.admissionBuyerLookupReady()], [null, false], `${row.stage}: the buyer lookup answers nothing after release`);
    }
    intervals.mock.restore();
    undo?.();
    const fresh = await f.start();
    await fresh.close();
  }
});

/** The kinds of active handle a host leaves behind when it does not clean up: servers, sockets and timers. */
const HOST_HANDLE_KINDS = ['TCPServerWrap', 'TCPSocketWrap', 'Timeout'];
/** Counts the process's active handles of each of those kinds. */
const hostHandles = () => {
  const counts = Object.fromEntries(HOST_HANDLE_KINDS.map((kind) => [kind, 0]));
  for (const kind of process.getActiveResourcesInfo()) if (kind in counts) counts[kind]++;
  return counts;
};

/** Asserts that `after` holds no more handles of any kind than `before`. A handle that ended in between, such as a timer of an earlier test, is not a leak. */
function assertNoHandleLeft(before, after, message) {
  const leaked = Object.fromEntries(HOST_HANDLE_KINDS.map((kind) => [kind, after[kind] - before[kind]]).filter(([, extra]) => extra > 0));
  assert.deepEqual(leaked, {}, `${message} (handles above the count before, by kind: ${JSON.stringify(leaked)})`);
}

const UNRELATED_TIMER_MS = 60_000;
/** Starts a timer no host owns and returns a function that ends it, as a timer of an earlier test ends while a later one runs. */
function startUnrelatedTimer(t) {
  const timer = setTimeout(() => {}, UNRELATED_TIMER_MS);
  t.after(() => clearTimeout(timer));
  return () => clearTimeout(timer);
}

const leakedHandleOpeners = {
  TCPServerWrap: async (t) => {
    const server = createServer();
    t.after(() => server.close());
    server.listen({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
  },
  TCPSocketWrap: async (t) => {
    const server = createServer();
    server.listen({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    const socket = connect({ host: '127.0.0.1', port: server.address().port });
    t.after(() => { socket.destroy(); server.close(); });
    await once(socket, 'connect');
  },
  Timeout: async (t) => { startUnrelatedTimer(t); },
};
for (const [kind, open] of Object.entries(leakedHandleOpeners)) {
  test(`a ${kind} left open fails the host handle check`, async (t) => {
    const before = hostHandles();
    await open(t);
    assert.throws(() => assertNoHandleLeft(before, hostHandles(), 'a stage left a handle'), (error) => error.message.includes(kind));
  });
}

test('a leaked server is not hidden by a timer that ended', async (t) => {
  const endTimer = startUnrelatedTimer(t), before = hostHandles();
  await leakedHandleOpeners.TCPServerWrap(t);
  endTimer();
  assert.throws(() => assertNoHandleLeft(before, hostHandles(), 'a stage left a handle'), (error) => error.message.includes('TCPServerWrap'));
});

test('a timer that ended is not a left-over handle', (t) => {
  const endTimer = startUnrelatedTimer(t), before = hostHandles();
  endTimer();
  assertNoHandleLeft(before, hostHandles(), 'nothing was left');
});

/** The handles of those kinds active now beyond the `before` snapshot, each kind counted: what a host left behind, not what else in the process closed meanwhile. */
function handlesSince(before) {
  const now = hostHandles(), extra = [];
  for (const kind of HOST_HANDLE_KINDS) for (let count = before[kind]; count < now[kind]; count++) extra.push(kind);
  return extra;
}

/** Waits for the connections and timers a closed host is still ending to go, then returns the handles left beyond the `before` snapshot. */
async function handlesLeftSince(before) {
  await holds(() => handlesSince(before).length === 0);
  return handlesSince(before);
}

test('handles left behind are counted beyond the snapshot, and a handle that closed meanwhile is not one', async () => {
  const closing = setTimeout(() => {}, 60_000), before = hostHandles();
  clearTimeout(closing);
  assert.deepEqual(await handlesLeftSince(before), [], 'a closed handle of the snapshot leaves nothing behind');
  const snapshot = hostHandles(), left = setTimeout(() => {}, 60_000);
  assert.deepEqual(handlesSince(snapshot), ['Timeout'], 'an added handle is reported');
  clearTimeout(left);
});

test('a listen failure after the wallet and journals are built closes them and the server, then releases the lock', async (t) => {
  const f = await spiedHostFixture(t), taken = createServer(), port = ownedPort();
  taken.listen({ host: '127.0.0.1', port: 0 });
  await once(taken, 'listening');
  t.after(() => taken.close());
  const handlesBefore = hostHandles();
  const signalListeners = { added: 0, removed: 0 };
  t.mock.method(AbortSignal.prototype, 'addEventListener', function added(...args) { signalListeners.added++; return EventTarget.prototype.addEventListener.apply(this, args); });
  t.mock.method(AbortSignal.prototype, 'removeEventListener', function removed(...args) { signalListeners.removed++; return EventTarget.prototype.removeEventListener.apply(this, args); });
  await assert.rejects(f.start({ walletSession: port.walletSession, listener: proxyListener({ port: taken.address().port }) }), { code: 'listener_unavailable', reason: 'address-in-use' });
  assert.deepEqual(adoptions(), ['lease:1', 'wallet-session', 'store', 'agent', 'host-work', 'readiness', 'listener']);
  assertReleasedInReverse('a refused listen');
  assert.ok(before('close:listener', 'release:state-lock') && before('close:lease:1', 'close:store'), 'the server and the journal closed before the lock was released');
  assert.equal(records.servers.length, 1, 'one server was constructed');
  assert.equal(records.servers[0].listening, false, 'and it is closed');
  assert.deepEqual([port.closes, lockPresent(f.dataDirectory)], [1, false], 'the port is closed and the lock is gone');
  assert.deepEqual(await handlesLeftSince(handlesBefore), [], 'no server, socket or timer of the failed start is left');
  assert.equal(signalListeners.added, signalListeners.removed, 'every abort listener the start added was removed');
  t.mock.restoreAll();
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
  assert.deepEqual(Object.keys(lease).sort(), ['admissionBuyerForJob', 'admissionBuyerLookupReady', 'dataDirectory', 'register', 'sellerSessions']);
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

test('a refused state lock runs no factory, calls no openSellerStages and closes no stages', async (t) => {
  const f = await spiedHostFixture(t), holder = await f.start();
  resetSpies();
  const factoryBefore = f.counts.factory;
  await assert.rejects(f.start(), lockedOut);
  assert.deepEqual([f.counts.factory - factoryBefore, records.stages], [0, []], 'the refused start ran no factory and opened and closed no stages');
  assert.deepEqual(events, [], 'it made no controller and released nothing');
  assert.equal(records.locks.at(-1).held(), true, 'the holder keeps its lock');
  await holder.close();
});

test('two simultaneous starts on one data directory run exactly one capability factory; the other refuses seller_state_locked before any journal is built', async (t) => {
  const f = await spiedHostFixture(t);
  const [first, second] = await Promise.allSettled([f.start(), f.start()]);
  const winners = [first, second].filter((outcome) => outcome.status === 'fulfilled');
  const losers = [first, second].filter((outcome) => outcome.status === 'rejected');
  assert.deepEqual([winners.length, losers.length, lockedOut(losers[0]?.reason)], [1, 1, true], 'one start won and the other was refused the lock');
  assert.equal(f.counts.factory, 1, 'one factory ran');
  assert.equal(count('adopt:lease:1'), 1, 'one payment-evidence journal was opened, by the winner');
  await winners[0].value.close();
  assert.equal(lockPresent(f.dataDirectory), false);
});

test('a direct startSellerHost call in the old ready-capability form is refused host_capability_factory_required after the guard and the runtime check and before any file opens, with zero database opens and no lock taken; with the guard off, or on an unsupported runtime, that refusal comes first', async (t) => {
  const f = await spiedHostFixture(t), empty = await mkdtemp(join(tmpdir(), 'TEST-host-old-form-'));
  t.after(() => rm(empty, { recursive: true, force: true }));
  const { buildCapabilities } = f.optionsFor();
  const oldForm = { ...f.config, artifactAnchor: f.native, dataDirectory: empty, walletSession: testWalletSession().walletSession, participantImplementations: enrollment(), listener: proxyListener() };
  const cases = [
    ['the old ready-capability form', oldForm],
    ['a data directory alone', { dataDirectory: empty }],
    ['a capability beside the factory', { dataDirectory: empty, buildCapabilities, listener: proxyListener() }],
    ['a factory that is not a function', { dataDirectory: empty, buildCapabilities: {} }],
    ['a beforeListen that is not a function', { dataDirectory: empty, buildCapabilities, beforeListen: {} }],
  ];
  const locksBefore = records.locks.length;
  for (const [label, options] of cases) {
    await assert.rejects(startSellerHost(options), (error) => error instanceof TypeError && error.code === 'host_capability_factory_required'
      && error.message.startsWith('host_capability_factory_required: startSellerHost takes { dataDirectory, buildCapabilities, signal?, abortDeadlineMs?, beforeListen?, delegatedSessions? }'), label);
  }
  assert.deepEqual([readdirSync(empty), records.locks.length - locksBefore, f.counts.factory], [[], 0, 0], 'no file, no lock and no factory');
  const version = Object.getOwnPropertyDescriptor(process, 'version');
  Object.defineProperty(process, 'version', { value: 'v22.12.0', configurable: true });
  try {
    await assert.rejects(startSellerHost(oldForm), (error) => error.code === 'runtime_unsupported' && error.message.includes('^22.22.2 || ^24.15.0'), 'the runtime is checked before the options');
  } finally { Object.defineProperty(process, 'version', version); }
  assert.deepEqual(readdirSync(empty), []);
  // With the guard re-held (the held preload), the guard refuses first, also on an unsupported runtime.
  const probe = spawnSync(process.execPath, ['--input-type=module', '-e', `
    Object.defineProperty(process, 'version', { value: 'v22.12.0', configurable: true });
    const { startSellerHost } = await import(${JSON.stringify(new URL('../src/host.mjs', import.meta.url).href)});
    const codes = [];
    for (const options of [{ dataDirectory: ${JSON.stringify(empty)} }, {}]) await startSellerHost(options).catch((error) => codes.push(error.code));
    console.log(JSON.stringify(codes));`], { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: heldNodeOptions() } });
  assert.equal(probe.status, 0, probe.stderr);
  assert.deepEqual(JSON.parse(probe.stdout.trim().split('\n').at(-1)), ['kit_operation_guard_off', 'kit_operation_guard_off']);
  assert.deepEqual(readdirSync(empty), []);
});

/** Resolves once the spied publisher's signer is asked for; fails at once if its `serve()` ends first. */
const signingReached = (reached) => Promise.race([reached.promise, records.serves.at(-1).then((outcome) => { throw new Error(`TEST serve ended first: ${outcome}`); })]);

test('the discovery publisher is adopted as readiness right after it is built: with a discovery attempt in flight, normal close and startup failure close it before host work, the agent and the store, answer the waiting serve (discovery_superseded once close drains and signs not ready, discovery_closed on a failed start), leave no publisher timer and release the lock last', async (t) => {
  const setTimer = t.mock.method(globalThis, 'setTimeout'), clearTimer = t.mock.method(globalThis, 'clearTimeout');
  const timers = [];
  const stallSigning = () => {
    const reached = deferred();
    faults.discoverySigning = () => { timers.push(setTimer.mock.calls.findLast((call) => call.arguments[1] === SIGNING_DEADLINE_MS).result); reached.resolve(); };
    return reached;
  };
  const assertPublisherClosed = async (label, cause) => {
    const served = await records.serves.at(-1);
    assert.deepEqual([served.code, served.cause], ['discovery_unavailable', cause], label);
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
  await assertPublisherClosed('normal close', 'discovery_superseded');

  const g = await spiedHostFixture(t), failed = new Error('TEST data directory sync failed'), held = stallSigning();
  faults.beforeSync = async (path) => { if (path === g.dataDirectory && records.publishers.length > 0) { await signingReached(held); throw failed; } };
  await assert.rejects(g.start(), (error) => error === failed);
  assert.equal(adoptions().includes('listener'), false, 'the failure came before the server was made');
  assert.ok(before('close:store', 'close:wallet-session'));
  await assertPublisherClosed('startup failure', 'discovery_closed');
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

test('no capability builder acquires the state lock; one acquisition per start is counted', async (t) => {
  const f = await spiedHostFixture(t);
  for (const run of ['first', 'restart']) {
    const locksBefore = records.locks.length;
    let inFactory = null;
    const host = await f.start((lease, members) => { inFactory = [records.locks.length - locksBefore, records.locks.at(-1).held(), lockPresent(lease.dataDirectory)]; return members; });
    assert.deepEqual(inFactory, [1, true, true], `${run}: the factory runs under the one lock the host took`);
    assert.equal(records.locks.length - locksBefore, 1, `${run}: one acquisition for the start`);
    await host.close();
  }
});

test('a resource closer that throws while its work is still alive, at startup and at runtime close, keeps the lock and that store and reports unsettled with its cause, never a cleaned-up failure', async (t) => {
  const injected = new Error('TEST writer close failed'), work = deferred();
  t.after(() => work.resolve());
  const withLiveWriter = (lease, members) => { lease.register(() => { throw injected; }, work.promise); return members; };
  const startup = await spiedHostFixture(t);
  await plantJournalFile(startup);
  const unsettled = await failureOf(startup.start(withLiveWriter));
  assert.equal(unsettled?.code, 'host_start_unsettled', String(unsettled));
  assert.equal(unsettled.cause?.code, 'seller_replay_guard_invalid', 'the startup error stays the cause');
  assert.deepEqual([unsettled.errors.includes(injected), unsettled.pending], [true, ['lease:2', 'store', 'state-lock']]);
  assert.deepEqual([count('close:store'), count('release:state-lock'), lockPresent(startup.dataDirectory)], [0, 0, true], 'the store stays open and the lock is kept');
  await assert.rejects(startup.start(), lockedOut);

  const runtime = await spiedHostFixture(t), host = await runtime.start(withLiveWriter), failure = await failureOf(host.close());
  assert.ok(failure instanceof AggregateError, String(failure));
  assert.deepEqual([failure.message, failure.cause, failure.pending], ['seller host cleanup failed', injected, ['lease:2', 'store', 'state-lock']]);
  assert.deepEqual([count('close:store'), count('release:state-lock'), lockPresent(runtime.dataDirectory)], [0, 0, true]);
  await assert.rejects(runtime.start(), lockedOut);
});

test('a wallet-session port whose close rejects is never treated as closed: after a factory-result refusal, a stage-shape refusal and a frozen binding error the start rejects host_start_unsettled, keeps the lock and reports wallet-session pending', async (t) => {
  const frozen = Object.freeze(new Error('TEST enrollment source failed'));
  const rows = [
    ['the result carries dataDirectory', (port) => (lease, members) => ({ ...members, walletSession: port, dataDirectory: lease.dataDirectory }),
      (cause) => /must not carry dataDirectory/.test(cause.message)],
    ['the port has no finalize', (port) => ({ walletSession: { ...port, finalize: undefined } }), (cause) => /walletSession needs authority/.test(cause.message)],
    ['the enrollment source throws a frozen error', (port) => ({ walletSession: port, participantImplementations: { get entriesFor() { throw frozen; } } }), (cause) => cause === frozen],
  ];
  for (const [label, changesFor, isCause] of rows) {
    const f = await spiedHostFixture(t), closeError = new Error('TEST port close failed');
    let closing = null;
    const port = { ...testWalletSession().walletSession, close: () => closing ??= Promise.reject(closeError) };
    const failure = await failureOf(f.start(changesFor(port)));
    assert.equal(failure?.code, 'host_start_unsettled', `${label}: ${failure}`);
    assert.ok(isCause(failure.cause), `${label}: the cause is the row's own error`);
    assert.deepEqual([failure.pending, failure.errors.includes(closeError)], [['wallet-session', 'state-lock'], true], label);
    assert.deepEqual([count('release:state-lock'), lockPresent(f.dataDirectory)], [0, true], `${label}: the lock is kept`);
    await assert.rejects(f.start(), lockedOut, label);
  }
});

test('the factory\'s receipt fee ceilings reach the native agent through the host, and missing or invalid ceilings refuse startup', async (t) => {
  const f = await spiedHostFixture(t), ceilings = { payFeeCeilingOs: '0', anchorFeeCeilingOs: '0' };
  const host = await f.start({ receiptFeeCeilings: ceilings });
  assert.deepEqual(records.agentInputs.at(-1).receiptFeeCeilings, receiptFeeCeilingsConfig(ceilings), 'the agent is made with the host-validated pair');
  assert.ok(Object.isFrozen(records.agentInputs.at(-1).receiptFeeCeilings));
  await host.close();
  const validatorMessage = (value) => { try { receiptFeeCeilingsConfig(value); } catch (error) { return error.message; } throw new Error('TEST the value is valid'); };
  const noncanonical = { ...ceilings, payFeeCeilingOs: '01' }, extraKey = { ...ceilings, TEST_extra: '0' };
  const rows = [
    ['omitted', (lease, members) => Object.fromEntries(Object.entries(members).filter(([key]) => key !== 'receiptFeeCeilings')), 'the seller host requires receiptFeeCeilings'],
    ['a noncanonical amount', { receiptFeeCeilings: noncanonical }, validatorMessage(noncanonical)],
    ['an extra key', { receiptFeeCeilings: extraKey }, validatorMessage(extraKey)],
  ];
  for (const [label, changes, message] of rows) {
    resetSpies();
    const port = ownedPort(), build = (lease, members) => ({ ...(typeof changes === 'function' ? changes(lease, members) : { ...members, ...changes }), walletSession: port.walletSession });
    await assert.rejects(f.start(build), { name: 'TypeError', message }, label);
    assert.deepEqual([adoptions(), records.agentInputs.length], [['lease:1', 'wallet-session'], 0], `${label}: no store or agent was made`);
    assertReleasedInReverse(label);
    assert.deepEqual([port.closes, lockPresent(f.dataDirectory)], [1, false], `${label}: the port is closed and the lock released`);
  }
});

const CHILD = fileURLToPath(new URL('./helpers/host-ownership-child.mjs', import.meta.url));
// Loaded before the child's own imports, so that every `import 'better-sqlite3'` in it reaches the counted constructor.
const COUNT_OPENS = new URL('./helpers/count-database-opens.mjs', import.meta.url).href;
/** Starts helpers/host-ownership-child.mjs in `role`. `next(event)` resolves with its first JSON line of that event, and fails once it exited without one. */
function hostChild(t, role, ...args) {
  const child = spawn(process.execPath, [`--import=${COUNT_OPENS}`, CHILD, role, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = [], waiters = [];
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  createInterface({ input: child.stdout }).on('line', (line) => { lines.push(JSON.parse(line)); for (const wake of waiters.splice(0)) wake('line'); });
  const exited = once(child, 'exit').then(() => 'exited');
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const next = async (event) => {
    for (;;) {
      const found = lines.find((line) => line.event === event);
      if (found) return found;
      if (await Promise.race([new Promise((wake) => waiters.push(wake)), exited]) === 'exited' && !lines.some((line) => line.event === event)) {
        throw new Error(`TEST the ${role} child exited before ${event}: ${stderr}`);
      }
    }
  };
  return { child, next, kill: async () => { child.kill('SIGKILL'); await exited; } };
}
const privateDirectory = async (t, label) => {
  const directory = await mkdtemp(join(tmpdir(), `TEST-host-${label}-`));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
};

test('a start killed after it takes the state lock and before its capability factory opens anything leaves no state but the lock record, and the next start takes over only on proof of the holder\'s death, runs its factory once, and a concurrent loser runs none', async (t) => {
  const f = await spiedHostFixture(t), holder = hostChild(t, 'factory-hold', f.dataDirectory);
  await holder.next('factory');
  await assert.rejects(f.start(), lockedOut, 'a live holder keeps the lock');
  assert.equal(f.counts.factory, 0, 'and the refused start ran no factory');
  await holder.kill();
  assert.deepEqual(readdirSync(f.dataDirectory).sort(), ['holders', SELLER_STATE_LOCK_FILE], 'the killed start left its lock record (with the lock\'s own holders entry) and nothing else');
  const outcomes = await Promise.allSettled([f.start(), f.start()]);
  const winners = outcomes.filter((outcome) => outcome.status === 'fulfilled'), losers = outcomes.filter((outcome) => outcome.status === 'rejected');
  assert.deepEqual([winners.length, losers.length, lockedOut(losers[0]?.reason)], [1, 1, true], 'one start took the lock over and the other was refused');
  assert.equal(f.counts.factory, 1, 'one factory ran');
  await winners[0].value.close();
});

test('two direct factory callers in two child processes sharing one data directory open exactly one writable journal (counted at the database constructor), invoke the losing caller\'s factory zero times, and the loser refuses seller_state_locked', async (t) => {
  const directory = await privateDirectory(t, 'two-callers'), winner = hostChild(t, 'journal-hold', directory);
  const opened = await winner.next('journal');
  const refused = await hostChild(t, 'start', directory).next('refused');
  assert.deepEqual([refused.code, refused.factory, refused.opens], ['seller_state_locked', 0, 0], 'the loser was refused before its factory ran, and opened no database');
  assert.equal(opened.opens, 1, 'the winner opened one writable database');
  winner.child.stdin.write('go\n');
  const ended = await winner.next('ended');
  assert.deepEqual([ended.opens, ended.outcome, ended.lockPresent], [1, 'TEST the factory failed after opening its journal', false], 'the winner opened nothing more, closed its journal and released the lock');
  assert.deepEqual(readdirSync(directory).filter((name) => name.endsWith('.sqlite')), ['TEST-payment-evidence.sqlite'], 'one journal exists, the winner\'s');
});

test('a host killed after its last store closed and before it removed its lock leaves only a stale lock record, and the next start takes over on proof of the holder\'s death and reopens the retained state without sending any effect again', async (t) => {
  const jobId = jobOf('killed-before-unlock'), directory = await privateDirectory(t, 'killed-before-unlock'), holder = hostChild(t, 'answer-then-pause', directory, jobId);
  const answered = await holder.next('answered');
  assert.deepEqual([answered.status, typeof JSON.parse(answered.text).contribution], [200, 'object'], `the proposal was answered: ${answered.text}`);
  assert.equal((await holder.next('paused')).lockPresent, true, 'every closer ran and the lock is still recorded');
  await holder.kill();
  assert.ok(lockPresent(directory), 'the killed host left a stale lock record');
  // The anchor, the session admission and the buyer contexts stand in for the chain and the operator's records, which outlive the killed process.
  const f = await contextHostFixture(t), publishes = t.mock.method(f.native, 'publish'), { anchorRows, admission, contexts } = answered.retained;
  for (const [address, row] of anchorRows) f.local.rows.set(address, row);
  for (const [jobOfContext, context] of contexts) f.contexts.set(jobOfContext, context);
  f.admission.restore(admission);
  const host = await f.start({ dataDirectory: directory, demDeliveryContext: f.config.demDeliveryContext }), client = await f.buyerFor(host);
  const wire = await wireBuyer({ buyer: { claim: buyer.claim, sign: buyer.signBytes }, seller: { claim: seller.claim, sign: seller.signBytes }, listingPin: host.listingPin, clock: () => NOW });
  const replay = await client.post(PATHS.proposals, await wire.signRequest(PATHS.proposals, answered.body, { jobId, agreementHash: answered.body.transportIdentity.agreementHash }));
  assert.deepEqual([replay.status, replay.text], [answered.status, answered.text], 'the proposal sent again gets the retained answer, byte for byte');
  assert.deepEqual([publishes.mock.callCount(), f.local.rows.size], [0, anchorRows.length], 'and no anchor write was sent again');
  await host.close();
  assert.equal(lockPresent(directory), false);
});

/** Rows of the composed host's transport store, through a separate read-only handle. */
const storeRows = (f, sql, ...args) => {
  const db = new Database(join(f.dataDirectory, 'transport', 'transport.sqlite'), { readonly: true });
  try { return db.prepare(sql).all(...args).map((row) => ({ ...row })); } finally { db.close(); }
};

/**
 * A spied host whose session admission holds one job's first context until `release()`, keeping close()'s serving window open.
 * `members` replace members of the factory's result. Its client keeps its connections open.
 */
async function hostHoldingWork(t, members = {}) {
  const heldJob = jobOf('held-work'), gate = deferred(), entered = deferred();
  t.after(() => gate.resolve());
  resetSpies();
  const f = await contextHostFixture(t, { startHost: startSellerHost }), { sessionAdmission } = f.config;
  const holding = { ...sessionAdmission, admit: async (query) => {
    if (query?.jobId === heldJob) { entered.resolve(); await gate.promise; }
    return sessionAdmission.admit(query);
  } };
  const host = await f.start({ demDeliveryContext: f.config.demDeliveryContext, sessionAdmission: holding, ...members }), client = await f.buyerFor(host, { agent: globalAgent });
  const wire = await wireBuyer({ buyer: { claim: buyer.claim, sign: buyer.signBytes }, seller: { claim: seller.claim, sign: seller.signBytes }, listingPin: host.listingPin, clock: () => NOW });
  const send = async (path, body, jobId, agreementHash) => client.post(path, await wire.signRequest(path, body, { jobId, agreementHash }));
  return { f, host, client, release: () => gate.resolve(), entered: entered.promise,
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

test("close keeps the host's serving drain for a retained continuation and signs a new-request refusal", async (t) => {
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

/** Whether `promise` settles within `turns` event-loop turns; no timer is involved. */
async function settlesWithin(promise, turns = 5000) {
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  for (let turn = 0; turn < turns && !settled; turn++) await new Promise((resolve) => setImmediate(resolve));
  return settled;
}
const WAIT_LIMIT_MS = 30_000;
/** Polls `condition` once per event-loop turn until it holds or WAIT_LIMIT_MS passes; a turn can take microseconds, so only the clock bounds a wait on file or socket work. Returns whether it holds. */
async function holds(condition) {
  const end = Date.now() + WAIT_LIMIT_MS;
  while (!condition() && Date.now() < end) await new Promise((resolve) => setImmediate(resolve));
  return condition();
}
const until = async (condition) => assert.ok(await holds(condition), 'TEST condition not reached');
const getRequest = (path) => `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`;

/**
 * A loopback server whose connections `trackConnections` tracks; each request is counted as started and held, its response pushed
 * onto `responses`. `gate.closed` is the closing gate. `open(text)` connects a raw client socket, waits until the server accepted
 * it, writes `text`, and returns `{ closed, isClosed() }`, `closed` resolving once the socket has closed.
 */
async function trackedServer(t, tls) {
  const gate = { closed: false }, responses = [], notices = { owedChanges: 0 }, clients = [];
  const onRequest = (req, res) => { tracker.requestStarted(req, res); responses.push(res); };
  const server = tls === undefined ? createHttpServer(onRequest) : createHttpsServer(tls, onRequest);
  const tracker = trackConnections(server, { closingGate: () => gate.closed, onOwedChange: () => { notices.owedChanges++; } });
  t.after(() => { for (const socket of clients) socket.destroy(); server.close(); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const open = (text = '') => openOn(server, text, clients);
  return { server, tracker, gate, responses, notices, open };
}

/**
 * Connects a raw client socket to `server`, pushes it onto `clients`, waits until the server accepted it, writes `text`, and returns
 * `{ closed, isClosed() }`, `closed` resolving once the socket has closed.
 */
async function openOn(server, text = '', clients = []) {
  const accepted = once(server, 'connection'), socket = connect({ host: '127.0.0.1', port: server.address().port }).resume();
  let isClosed = false;
  const closed = once(socket, 'close').then(() => { isClosed = true; });
  clients.push(socket);
  await accepted;
  if (text !== '') socket.write(text);
  return { closed, isClosed: () => isClosed };
}

test('endUnstarted ends every accepted connection that owes no response, one that sent no bytes, one with an incomplete header and an idle keep-alive one, and keeps a connection whose response is owed', async (t) => {
  const s = await trackedServer(t);
  const silent = await s.open(), partial = await s.open('GET /partial HTTP/1.1\r\nHost: 127.0.0.1\r\n'), idle = await s.open(getRequest('/idle'));
  await until(() => s.responses.length === 1);
  s.responses[0].end('idle');
  await until(() => s.tracker.owedCount() === 0);
  const busy = await s.open(getRequest('/busy'));
  await until(() => s.responses.length === 2);
  assert.equal(s.tracker.owedCount(), 1, 'one response is owed');
  s.tracker.endUnstarted();
  await Promise.all([silent.closed, partial.closed, idle.closed]);
  await flush();
  assert.equal(busy.isClosed(), false, 'the connection that owes a response stays open');
  s.responses[1].end('busy');
  await until(() => s.tracker.owedCount() === 0);
  await flush();
  assert.equal(busy.isClosed(), false, 'with the closing gate open a connection outlives its last response');
  assert.equal(s.notices.owedChanges, 2, 'each finished response notified the owed change');
});

test('a connection owing two pipelined responses keeps its socket when the first finishes after the closing gate is set, and is ended when the last one finishes', async (t) => {
  const s = await trackedServer(t);
  const client = await s.open(getRequest('/first') + getRequest('/second'));
  await until(() => s.responses.length === 2);
  assert.equal(s.tracker.owedCount(), 2, 'both responses are owed on one connection');
  s.gate.closed = true;
  s.responses[0].end('first');
  await until(() => s.tracker.owedCount() === 1);
  await flush();
  assert.equal(client.isClosed(), false, 'the first response leaves the socket open: a second is still owed');
  s.responses[1].end('second');
  await client.closed;
  assert.equal(s.tracker.owedCount(), 0);
});

test('endUnstarted ends a tls connection whose handshake never finished', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'TEST-tracked-tls-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const s = await trackedServer(t, tlsListener(directory).listener.tls);
  const unfinished = await s.open('\x16\x03\x01');
  await flush();
  assert.equal(unfinished.isClosed(), false, 'a partial handshake holds the connection open');
  s.tracker.endUnstarted();
  await unfinished.closed;
});

test('closeServer stops accepting, ends the connections that owe nothing and answers each call with one promise that resolves once the server has closed', async (t) => {
  const s = await trackedServer(t);
  const silent = await s.open(), busy = await s.open(getRequest('/busy'));
  await until(() => s.responses.length === 1);
  s.gate.closed = true;
  const closing = s.tracker.closeServer();
  assert.equal(s.tracker.closeServer(), closing, 'a second call returns the same promise');
  await silent.closed;
  assert.equal(s.server.listening, false, 'the server no longer accepts');
  assert.equal(busy.isClosed(), false, 'a connection that owes a response is kept');
  s.responses[0].end('busy');
  await Promise.all([busy.closed, closing]);
});

/** Holds `res`'s 'finish' and 'close' events until the returned function is called, which emits the held ones in order. */
function holdResponseEnd(res) {
  const held = [], emit = res.emit;
  res.emit = function heldEmit(event, ...args) {
    if (event !== 'finish' && event !== 'close') return emit.call(this, event, ...args);
    held.push([event, args]);
    return true;
  };
  return () => { res.emit = emit; for (const [event, args] of held.splice(0)) emit.call(res, event, ...args); };
}

test('the host tracks its accepted connections through trackConnections: the closing gate and the owed-change notice reach the serving window, and close ends held sockets through the helper', async (t) => {
  const h = await hostHoldingWork(t);
  assert.equal(records.connections.length, 1, 'one start tracks its connections once');
  const [{ server, options, real, tracker, responses, counts }] = records.connections;
  assert.equal(server, records.servers.at(-1), 'the tracked server is the one the host listens on');
  assert.deepEqual(Object.entries(options).map(([name, value]) => [name, typeof value]).sort(), [['closingGate', 'function'], ['onOwedChange', 'function']]);
  assert.deepEqual(['requestStarted', 'owedCount', 'endUnstarted', 'endIdle', 'closeServer'].map((name) => typeof tracker[name]), Array(5).fill('function'));
  assert.equal(options.closingGate(), false, 'the gate is open while the host runs');
  const held = await h.hold();
  server.on('connection', (socket) => {
    const destroy = socket.destroy, port = socket.remotePort;
    socket.destroy = function recordedDestroy(...args) { events.push(`socket-destroyed:${port}`); return destroy.apply(this, args); };
  });
  const raw = [connect({ host: '127.0.0.1', port: server.address().port }).resume(), connect({ host: '127.0.0.1', port: server.address().port }).resume()];
  t.after(() => { for (const socket of raw) socket.destroy(); });
  const rawClosed = raw.map((socket) => once(socket, 'close'));
  await Promise.all(raw.map((socket) => once(socket, 'connect')));
  raw[1].write('POST /partial HTTP/1.1\r\nHost: 127.0.0.1\r\n');
  await flush();
  const rawDestroyed = raw.map((socket) => `socket-destroyed:${socket.localPort}`);
  assert.equal(real.owedCount(), 1, 'the held request owes one response');
  const releaseEnd = holdResponseEnd(responses.at(-1));

  t.mock.timers.enable({ apis: ['setTimeout'] });
  // Plain wrappers over the mocked timers, undone in order below: the tracker's own restore at the end of the test would put the
  // mocked timers back after the reset and leave them in place for every later row.
  const spyOn = (name) => {
    const target = globalThis[name], calls = [];
    globalThis[name] = function recorded(...args) { const result = target.apply(this, args); calls.push({ arguments: args, result }); return result; };
    return { mock: { calls, restore: () => { globalThis[name] = target; } } };
  };
  const setTimer = spyOn('setTimeout'), clearTimer = spyOn('clearTimeout');
  const owedReads = counts.owedCount;
  const closing = h.host.close();
  try {
    await flush();
    assert.ok(counts.owedCount > owedReads, "the serving window reads the helper's owed count");
    assert.equal(options.closingGate(), false, 'the gate stays open while the window waits');
    assert.equal(await settlesWithin(closing, 50), false, 'close waits for the held request');
    assert.deepEqual(rawDestroyed.filter((event) => events.includes(event)), rawDestroyed, 'the drain ended the raw sockets (no bytes, incomplete header), which owe no response');

    h.release();
    assert.deepEqual(refusal(await held.answer), NOT_READY, 'the held request is answered');
    await flush();
    assert.equal(records.ownerships.at(-1).trackedCount(), 0, 'the tracked work has settled');
    assert.equal(real.owedCount(), 1, 'its response is still owed');
    assert.equal(options.closingGate(), false);
    assert.equal(await settlesWithin(closing, 50), false, 'close still waits for the owed response');
    const notices = counts.onOwedChange;
    releaseEnd();
    assert.equal(await settlesWithin(closing), true, 'the finished response alone ends the window, with the mocked timer never advanced');
    assert.equal(await closing, undefined, 'a no-argument close fulfils with undefined');
    assert.ok(counts.onOwedChange > notices, 'the owed-change notice reached the window');
    assert.equal(real.owedCount(), 0);
    const deadline = setTimer.mock.calls.find((call) => call.arguments[1] === REQUEST_DEADLINE_MS);
    assert.ok(deadline && clearTimer.mock.calls.some((call) => call.arguments[0] === deadline.result), 'the window armed its deadline and cleared it');
  } finally {
    // A failed assertion above must not leave close() waiting on the held work, the held response or the mocked window deadline.
    h.release();
    releaseEnd();
    setTimer.mock.restore();
    clearTimer.mock.restore();
    t.mock.timers.tick(REQUEST_DEADLINE_MS);
    t.mock.timers.reset();
  }
  assert.equal(options.closingGate(), true, 'the gate is closed once the window ended');
  assert.ok(counts.closeServer >= 1, "close closes the server through the helper's closeServer");
  await Promise.all(rawClosed);
  assert.equal(server.listening, false, 'the server no longer listens');
  assert.equal(count('release:state-lock'), 1, 'the lock is released once');
  for (const event of ['connections:closeServer', ...rawDestroyed]) assert.ok(before(event, 'release:state-lock'), `${event} precedes the lock release`);
  assert.equal(counts.endUnstarted, 1, 'a close with no deadline begins with the drain, which ends the unstarted connections once');
});

/**
 * A context host on the spied host whose factory builds the operator's buyer access over the lease's admission buyer reader, as the
 * README example does. `seen.leases` holds each lease the factory was given and `seen.access` the last buyer access it built;
 * `seen.inFactory(lease)`, when set, runs as the factory starts.
 */
async function leaseReaderHost(t) {
  resetSpies();
  const seen = { leases: [], access: null, inFactory: null };
  const f = await contextHostFixture(t, { startHost: (options) => startSellerHost({ ...options, buildCapabilities: async (lease) => {
    seen.leases.push(lease);
    seen.inFactory?.(lease);
    seen.access = createOperatorBuyerAccess({ openBuyerAccess: true, buyerForJob: lease.admissionBuyerForJob, buyerLookupReady: lease.admissionBuyerLookupReady });
    return { ...(await options.buildCapabilities(lease)), buyerAccess: seen.access };
  } }) });
  return { f, seen };
}

/** Writes one context admission row under `key` into the host's transport store, through a separate handle; `changes` replace its fields. */
function writeAdmissionRow(f, key, changes) {
  const record = { jobId: key, buyer: buyer.claim, seller: seller.claim, listingPin: null, contextScopeHash: '0'.repeat(64), nonce: '1'.repeat(64),
    presentationHash: '2'.repeat(64), state: 'admitted', rev: 1, admittedAt: NOW, contextOutcome: null,
    cleanup: { releasePending: false, holdCall: 'settled', cause: null, tries: 0 }, ...changes };
  const db = new Database(join(f.dataDirectory, 'transport', 'transport.sqlite'));
  try {
    db.prepare('DELETE FROM kit_context_admissions WHERE jobId = ?').run(key);
    db.prepare('INSERT INTO kit_context_admissions VALUES (?, ?, ?, ?, ?, ?)').run(key, record.buyer, record.admittedAt, record.state, record.rev, JSON.stringify(record));
  } finally { db.close(); }
}

/** A context row's state, its record as stored, and the state of the purchase allocation that holds its slot. */
const contextRow = (f, jobId) => {
  const [row] = storeRows(f, 'SELECT state, record FROM kit_context_admissions WHERE jobId = ?', jobId);
  const [allocation] = storeRows(f, 'SELECT state FROM kit_allocations WHERE jobId = ?', jobId);
  return { state: row.state, record: row.record, allocation: allocation?.state ?? null };
};

test('once release begins the lease readers answer null and the buyer lookup is not ready, also after a failed closer kept the lock, and a later bind is refused host_ownership_closed', async (t) => {
  const directory = await privateDirectory(t, 'lease-readers'), lock = await acquireSellerStateLock(directory);
  t.after(() => { if (lock.held()) lock.release(); });
  const ownership = createHostOwnership(lock), lease = ownership.lease(directory), reads = [];
  const answers = () => [lease.sellerSessions.durableSessionOf(JOB), lease.admissionBuyerForJob(JOB), lease.admissionBuyerLookupReady()];
  ownership.bindSellerSessions((jobId) => { reads.push(jobId); return { jobId }; });
  ownership.bindAdmissionBuyerLookup((jobId) => { reads.push(jobId); return buyer.address; });
  assert.deepEqual(answers(), [{ jobId: JOB }, buyer.address, true], 'while bound');
  lease.register(() => { throw new Error('TEST writer close failed'); });
  const releasing = ownership.release();
  assert.deepEqual(answers(), [null, null, false], 'from the moment release begins');
  await assert.rejects(releasing, { pending: ['lease:1', 'state-lock'] });
  assert.equal(lock.held(), true, 'the failed closer keeps the lock');
  assert.deepEqual(answers(), [null, null, false], 'after a release that kept the lock');
  assert.throws(() => ownership.bindAdmissionBuyerLookup(() => buyer.address), { code: 'host_ownership_closed' });
  assert.deepEqual([answers(), reads], [[null, null, false], [JOB, JOB]], 'no reader ran once release began');
});

test("the host binds its agent's durable-session reader to the lease once the agent is adopted: the lease answers null before the bind and once release begins, and the agent's own read-only copy while the host runs", async (t) => {
  const { f, seen } = await leaseReaderHost(t), jobId = jobOf('durable-session'), start = () => f.start({ demDeliveryContext: f.config.demDeliveryContext });
  const host = await start(), lease = seen.leases.at(-1), agent = records.agents.at(-1);
  assert.deepEqual([Object.keys(lease.sellerSessions), Object.isFrozen(lease.sellerSessions)], [['durableSessionOf'], true], 'one frozen reader, with no payment reader beside it');
  assert.equal('observePayment' in lease, false, 'the lease reads no payment');
  const observePayment = t.mock.fn();
  const resolvePurchase = sellerRecordsPurchaseResolver({ sessionOf: lease.sellerSessions.durableSessionOf, buyerAccess: () => seen.access, now: () => NOW, observePayment });
  assert.equal(await resolvePurchase(jobId), null, 'the purchase resolver answers null before a durable session exists');
  assert.equal(observePayment.mock.callCount(), 0, 'and reads no payment');

  const client = await f.buyerFor(host), body = await f.proposal(host, jobId);
  const wire = await wireBuyer({ buyer: { claim: buyer.claim, sign: buyer.signBytes }, seller: { claim: seller.claim, sign: seller.signBytes }, listingPin: host.listingPin, clock: () => NOW });
  const answer = await client.post(PATHS.proposals, await wire.signRequest(PATHS.proposals, body, { jobId, agreementHash: body.transportIdentity.agreementHash }));
  assert.equal(answer.status, 200, answer.text);
  const copy = lease.sellerSessions.durableSessionOf(jobId);
  assert.deepEqual(copy, agent.durableSessionOf(jobId), 'the agent\'s own view of the session');
  assert.equal(copy.agreementHash, body.transportIdentity.agreementHash);
  copy.agreementHash = 'TEST-changed';
  assert.equal(lease.sellerSessions.durableSessionOf(jobId).agreementHash, body.transportIdentity.agreementHash, 'a copy: changing it changes nothing kept');

  await host.close();
  assert.equal(lease.sellerSessions.durableSessionOf(jobId), null, 'after release the lease reads nothing');
  let beforeBind;
  seen.inFactory = (next) => { beforeBind = next.sellerSessions.durableSessionOf(jobId); };
  const restarted = await start();
  assert.equal(beforeBind, null, 'before the bind the kept session is not read');
  assert.equal(seen.leases.at(-1).sellerSessions.durableSessionOf(jobId).agreementHash, body.transportIdentity.agreementHash, 'once bound, the next host reads it');
  await restarted.close();
});

test("the lease's admission buyer reader answers the buyer only from the current admission row of the same job, seller and Listing pin in a granting state, answers null for every other row, and is not ready before its bind or once release begins", async (t) => {
  const { f, seen } = await leaseReaderHost(t);
  let beforeBind;
  seen.inFactory = (lease) => { beforeBind = [lease.admissionBuyerForJob(JOB), lease.admissionBuyerLookupReady()]; };
  const host = await f.start(), lease = seen.leases.at(-1), pin = host.listingPin;
  assert.deepEqual(beforeBind, [null, false], 'before the bind');
  const rows = [
    ['admitted', {}, buyer.address],
    ['running', { state: 'running' }, buyer.address],
    ['settled with a successful context', { state: 'settled', contextOutcome: 'success' }, buyer.address],
    ['another job\'s record', { jobId: jobOf('another job') }, null],
    ['another seller', { seller: buyer.claim }, null],
    ['another Listing version', { listingPin: { ...pin, version: pin.version + 1 } }, null],
    ['a pin with a fourth field', { listingPin: { ...pin, extra: 1 } }, null],
    ['no pin', { listingPin: null }, null],
    ['intent', { state: 'intent' }, null],
    ['compensating', { state: 'compensating' }, null],
    ['aborted', { state: 'aborted' }, null],
    ['settled with another context outcome', { state: 'settled', contextOutcome: 'other' }, null],
    ['settled with no context outcome', { state: 'settled', contextOutcome: null }, null],
    ['a malformed buyer', { buyer: 'TEST-not-a-claim' }, null],
  ];
  for (const [label, changes] of rows) writeAdmissionRow(f, jobOf(label), { listingPin: pin, ...changes });
  for (const [label, , expected] of rows) assert.equal(lease.admissionBuyerForJob(jobOf(label)), expected, label);
  assert.equal(lease.admissionBuyerForJob(jobOf('no row')), null, 'no row');
  assert.equal(lease.admissionBuyerLookupReady(), true, 'ready once bound, whatever a row answers');
  writeAdmissionRow(f, jobOf('admitted'), { listingPin: pin, state: 'compensating' });
  assert.equal(lease.admissionBuyerForJob(jobOf('admitted')), null, 'the current row is read on each call');

  await host.close();
  assert.deepEqual([lease.admissionBuyerForJob(jobOf('running')), lease.admissionBuyerLookupReady()], [null, false], 'after release');
});

test("a context step whose provider fails leaves a compensating row that keeps its hold and slot, and the operator's buyer access over the lease refuses that job buyer_access_closed, before and after a sweep", async (t) => {
  const timers = [], setInterval = globalThis.setInterval;
  t.mock.method(globalThis, 'setInterval', (callback, ms, ...rest) => { const timer = setInterval(callback, ms, ...rest); timers.push({ callback, ms }); return timer; });
  const { f, seen } = await leaseReaderHost(t);
  const host = await f.start({ demDeliveryContext: contextCapability({ resolveBuyer: async (input, options) => { options.writable(); throw new Error('TEST the Vet readback failed'); } }) });
  const lease = seen.leases.at(-1), failed = await (await f.buyerFor(host)).requestContext();
  assert.equal(failed.status >= 500, true, failed.text);
  const kept = contextRow(f, JOB);
  assert.deepEqual([kept.state, JSON.parse(kept.record).cleanup.releasePending, kept.allocation], ['compensating', false, 'live'], 'the row keeps its hold and its slot');
  const refusedAccess = (label) => {
    assert.deepEqual([lease.admissionBuyerForJob(JOB), lease.admissionBuyerLookupReady()], [null, true], `${label}: the reader answers no buyer`);
    assert.throws(() => seen.access.assertSellerJob(JOB), { code: 'buyer_access_closed' }, `${label}: the buyer access refuses the job`);
  };
  refusedAccess('after the failure');

  // The row's recorded cause is cleared first: a sweep that cannot finish the row records it again, which shows the sweep ran.
  const db = new Database(join(f.dataDirectory, 'transport', 'transport.sqlite'));
  try { db.prepare('UPDATE kit_context_admissions SET record = json_set(record, \'$.cleanup.cause\', json(\'null\')) WHERE jobId = ?').run(JOB); } finally { db.close(); }
  const causeOf = () => JSON.parse(contextRow(f, JOB).record).cleanup.cause;
  timers.find(({ ms }) => ms === SWEEP_INTERVAL_MS).callback();
  for (let turn = 0; turn < 200 && causeOf() === null; turn++) await flush();
  const swept = contextRow(f, JOB);
  assert.notEqual(causeOf(), null, 'the sweep visited the row');
  assert.deepEqual([swept.state, JSON.parse(swept.record).cleanup.releasePending, swept.allocation], ['compensating', false, 'live'], 'the sweep leaves the hold and the slot');
  refusedAccess('after the sweep');
});

// The session capabilities an afterFinalize hook supplies beside a wallet-session port other than the production one.
const HOOK_MEMBERS = Object.freeze(['agreementAnchor', 'demDeliveryContext', 'railAuthority', 'sessionAdmission', 'readCommitmentReceipt']);
const pick = (members, names) => Object.fromEntries(names.map((name) => [name, members[name]]));
const omit = (members, names) => Object.fromEntries(Object.entries(members).filter(([name]) => !names.includes(name)));

/**
 * A factory for `f.start` whose result leaves the session capabilities to `afterFinalize`, which resolves `hook(input, session)` (the
 * moved members by default). `port` replaces the result's walletSession; `factory(result, members)` changes the result last.
 */
const withHook = ({ port = null, hook = (input, session) => session, factory = (result) => result } = {}) => (lease, members) => factory({
  ...omit(members, HOOK_MEMBERS), ...(port === null ? {} : { walletSession: port }), afterFinalize: async (input) => hook(input, pick(members, HOOK_MEMBERS)) }, members);

test("afterFinalize runs once after the wallet session is finalized and before the host opens its store, with the finalized session, the binding, an identity observer and the factory's own lease, and its session capabilities reach the agent beside the factory's payment-evidence pair and nativeDemDelivery", async (t) => {
  const f = await spiedHostFixture(t), port = testWalletSession(), calls = [];
  let factoryLease = null, built = null;
  const host = await f.start((lease, members) => {
    [factoryLease, built] = [lease, members];
    return withHook({ port: port.walletSession, hook: (input, session) => {
      const { sellerSessions, admissionBuyerForJob, admissionBuyerLookupReady } = input.lease;
      const readers = [sellerSessions.durableSessionOf(JOB), admissionBuyerForJob(JOB), admissionBuyerLookupReady()];
      calls.push({ input, readers, opened: adoptions(), finalized: port.events.some((event) => event.finalize !== undefined) });
      input.lease.register(() => {});
      return session;
    } })(lease, members);
  });
  assert.equal(calls.length, 1, 'the hook ran once');
  const [{ input, readers, opened, finalized }] = calls;
  assert.deepEqual(Object.keys(input).sort(), ['binding', 'lease', 'observeIdentity', 'session'], 'the hook gets no finalize or state-lock handle');
  assert.deepEqual([finalized, opened], [true, ['lease:1', 'wallet-session']], 'the hook runs after finalize and before the store');
  assert.deepEqual(readers, [null, null, false], 'inside the hook the lease readers are not bound yet: they answer null and the buyer lookup is not ready');
  assert.deepEqual([input.session.input.binding === input.binding, input.lease === factoryLease, typeof input.observeIdentity], [true, true, 'function'],
    'the finalized session over the binding the hook gets, and the factory\'s lease');
  const agentInput = records.agentInputs.at(-1);
  for (const name of ['agreementAnchor', 'demDeliveryContext', 'railAuthority', 'sessionAdmission', 'nativeDemDelivery', 'nativePaymentEvidence', 'reconcilePaymentEvidence']) {
    assert.equal(agentInput[name], built[name], `the agent is made with ${name}`);
  }
  await host.close();
  assert.deepEqual(adoptions().slice(0, 3), ['lease:1', 'wallet-session', 'lease:2'], 'the hook\'s registration is adopted after the wallet session');
  assertReleasedInReverse('a closed host');
});

test("the identity observer afterFinalize gets reads the wallet session's connection decision for the current connection: the decision's chain identity, undefined without an authenticated decision, the reader's own failure, tp1_authority_timeout at 10,000 ms, and an aborted signal's reason before any read", async (t) => {
  const f = await spiedHostFixture(t), port = testWalletSession(), asked = [];
  let answer = null, given = null;
  const connectionAuthority = async (input) => { asked.push(input); return answer === null ? port.walletSession.connectionAuthority(input) : answer(input); };
  const host = await f.start(withHook({ port: { ...port.walletSession, connectionAuthority }, hook: (input, session) => { given = input; return session; } }));
  const { endpoint, transportAuthority, connectionId } = port.walletSession.authority.context();
  asked.length = 0;
  assert.equal(await given.observeIdentity(), given.binding.profile.chainIdentity, 'the chain identity of the current decision');
  assert.deepEqual(asked, [{ local: { endpoint, transportAuthority, connectionId }, sessionId: null, participants: [] }], 'one read of the current connection scope');
  answer = async () => undefined;
  assert.equal(await given.observeIdentity(), undefined, 'no authenticated decision');
  const failure = new Error('TEST authority read failed');
  answer = async () => { throw failure; };
  await assert.rejects(given.observeIdentity(), (error) => error === failure, 'the reader\'s own failure');
  const aborted = new Error('TEST observation aborted'), reads = asked.length;
  await assert.rejects(given.observeIdentity({ signal: AbortSignal.abort(aborted) }), (error) => error === aborted, 'the signal\'s reason');
  assert.equal(asked.length, reads, 'an aborted observation reads nothing');
  answer = () => new Promise(() => {});
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let outcome = 'pending';
  given.observeIdentity({ timeoutMs: 60_000 }).then(() => { outcome = 'resolved'; }, (error) => { outcome = error; });
  t.mock.timers.tick(IDENTITY_READ_DEADLINE_MS - 1);
  await flush();
  assert.equal(outcome, 'pending', 'still waiting just before 10,000 ms');
  t.mock.timers.tick(1);
  await flush();
  t.mock.timers.reset();
  assert.deepEqual({ code: outcome.code, deadline: isBoundedCallTimeout(outcome.cause) }, { code: 'tp1_authority_timeout', deadline: true });
  answer = null;
  await host.close();
});

test("a malformed afterFinalize, factory result beside it or hook result is refused with its TypeError, as is a hook that throws, and each refusal closes the hook's registration, then the wallet session, then the factory's registration, releases the lock last and opens no store, agent or listener", async (t) => {
  const thrown = new Error('TEST afterFinalize failed');
  const factoryRows = [
    ['afterFinalize is not a function', (result) => ({ ...result, afterFinalize: 'TEST' }), { message: 'afterFinalize must be a function' }],
    ['a session capability is also in the factory result', (result, members) => ({ ...result, sessionAdmission: members.sessionAdmission }),
      { message: 'with afterFinalize, sessionAdmission must come from the hook\'s result, not the capability factory\'s' }],
    ['the factory result omits nativePaymentEvidence', (result) => omit(result, ['nativePaymentEvidence']), { message: 'the seller host requires nativePaymentEvidence' }],
    ['the factory result omits reconcilePaymentEvidence', (result) => omit(result, ['reconcilePaymentEvidence']), { message: 'the seller host requires reconcilePaymentEvidence' }],
    ['the factory result omits nativeDemDelivery beside a port other than the production one', (result) => omit(result, ['nativeDemDelivery']), { message: 'the seller host requires nativeDemDelivery' }],
  ].map(([label, factory, refused]) => ({ label, arrange: { factory }, refused, opened: ['lease:1', 'wallet-session'] }));
  const registering = (resolve) => (input, session) => { input.lease.register(() => {}); return resolve(session); };
  const hookRows = [
    ['the hook resolves no object', () => null, { message: 'afterFinalize must resolve the session capabilities object' }],
    ['the hook result has an unknown member', (session) => ({ ...session, TEST_unknown: true }), { message: 'unknown afterFinalize member: TEST_unknown' }],
    ['the hook result lacks railAuthority', (session) => omit(session, ['railAuthority']), { message: 'the seller host requires railAuthority' }],
    ['the hook result carries nativeDemDelivery beside a port other than the production one', (session) => ({ ...session, nativeDemDelivery: {} }), { message: 'unknown afterFinalize member: nativeDemDelivery' }],
    ['the hook result carries nativePaymentEvidence', (session) => ({ ...session, nativePaymentEvidence: {} }), { message: 'unknown afterFinalize member: nativePaymentEvidence' }],
    ['the hook result\'s readCommitmentReceipt is not a function', (session) => ({ ...session, readCommitmentReceipt: 'TEST' }), { message: 'readCommitmentReceipt must be a function' }],
    ['the hook throws after its registration', () => { throw thrown; }, (error) => error === thrown],
  ].map(([label, resolve, refused]) => ({ label, arrange: { hook: registering(resolve) }, refused, opened: ['lease:1', 'wallet-session', 'lease:2'] }));
  for (const { label, arrange, refused, opened } of [...factoryRows, ...hookRows]) {
    const f = await spiedHostFixture(t), port = ownedPort();
    await assert.rejects(f.start(withHook({ port: port.walletSession, ...arrange })), typeof refused === 'function' ? refused : { name: 'TypeError', ...refused }, label);
    assert.deepEqual(adoptions(), opened, `${label}: what the host had opened`);
    assertReleasedInReverse(label);
    assert.deepEqual([port.closes >= 1, lockPresent(f.dataDirectory), count('listen'), records.agentInputs.length], [true, false, 0, 0], `${label}: the port closed, the lock released, no listener or agent`);
  }
});

test('beside the production wallet session afterFinalize also supplies nativeDemDelivery: a factory result that carries it or a payment-evidence member is refused with its TypeError, the port closed and the lock released', async (t) => {
  const rows = [
    ['nativeDemDelivery is also in the factory result', (result, members) => ({ ...result, nativeDemDelivery: members.nativeDemDelivery }),
      'with afterFinalize, nativeDemDelivery must come from the hook\'s result, not the capability factory\'s'],
    ['nativePaymentEvidence is in the factory result', (result, members) => ({ ...result, nativePaymentEvidence: members.nativePaymentEvidence }), productionPaymentPairOptionError().message],
    ['reconcilePaymentEvidence is in the factory result', (result, members) => ({ ...result, reconcilePaymentEvidence: members.reconcilePaymentEvidence }), productionPaymentPairOptionError().message],
  ];
  for (const [label, change, message] of rows) {
    const f = await spiedHostFixture(t), port = createSellerWalletSession(await portOptions(replayNode(), async () => keyRecordBytes()));
    t.after(() => port.close());
    const factory = (result, members) => change({ ...omit(result, ['nativeDemDelivery', 'nativePaymentEvidence', 'reconcilePaymentEvidence']), artifactAnchor: port.artifactAnchor, newOrdersUntil: result.listing.validity.notAfter }, members);
    await assert.rejects(f.start(withHook({ port, factory })), { name: 'TypeError', message }, label);
    assert.deepEqual(adoptions(), ['lease:1', 'wallet-session'], `${label}: refused before the stages`);
    assertReleasedInReverse(label);
    await assert.rejects(port.artifactAnchor.read({}), { code: 'wallet_session_closed' }, `${label}: the host closed the port`);
  }
});

test("a hook registration whose closer fails after the hook threw keeps the state lock with that registration pending, still closes the wallet session and the factory's registration, and opens no store or listener", async (t) => {
  const f = await spiedHostFixture(t), thrown = new Error('TEST afterFinalize failed'), closeError = new Error('TEST hook registration close failed');
  const failure = await failureOf(f.start(withHook({ hook: ({ lease }) => { lease.register(() => { throw closeError; }); throw thrown; } })));
  assert.equal(failure?.code, 'host_start_unsettled', String(failure));
  assert.deepEqual([failure.cause, failure.errors.includes(closeError), failure.pending], [thrown, true, ['lease:2', 'state-lock']]);
  assert.deepEqual(closes(), ['lease:2', 'wallet-session', 'lease:1'], 'the other closers still ran, newest first');
  assert.deepEqual([count('release:state-lock'), lockPresent(f.dataDirectory), adoptions().includes('store'), count('listen')], [0, true, false, 0], 'the lock is kept and nothing more opened');
  await assert.rejects(f.start(), lockedOut);
});

test("a start killed inside afterFinalize, after the wallet session is finalized and the hook registered a resource, leaves no store or wire journal of the host's own, and the next start takes over on proof of the holder's death", async (t) => {
  const f = await spiedHostFixture(t), holder = hostChild(t, 'hook-hold', f.dataDirectory);
  await holder.next('hook');
  await assert.rejects(f.start(), lockedOut, 'a live holder keeps the lock');
  await holder.kill();
  const left = readdirSync(f.dataDirectory);
  assert.ok(left.includes('effects'), `the killed start had finalized its wallet session: ${left}`);
  assert.deepEqual(['seller', 'transport', 'wire-journal', 'resume-proofs'].filter((name) => left.includes(name)), [], `no state of the host's own: ${left}`);
  const host = await f.start();
  await host.close();
  assert.equal(lockPresent(f.dataDirectory), false);
});

// ---------------------------------------------------------------- the effect gate, drain, idle and close

const DEADLINE_INVALID = { name: 'TypeError', message: 'deadlineMs must be a positive integer number of milliseconds' };
const MALFORMED_DEADLINES = [0, -1, 1.5, Number.NaN, '1000', 2 ** 31];
const hostClosed = (error) => error?.code === 'seller_stopped' && Object.hasOwn(error, 'reason') && error.reason === HOST_CLOSED;
const statesOf = async (history, lane) => (await history.read(lane)).map((record) => record.state);

/**
 * An effect boundary world whose boundary takes a host gate over the world's stop check, as a factory builds one from the lease.
 * `holdStop(n)` parks the pass's n-th stop check from now: `{ reached, answer(value) }`. `closeAfterStop(n)` closes the gate when the
 * boundary clock's wait for the n-th stop check from now is cancelled, which happens once its answer arrived and before the pass
 * continues. `rebuild()` is a restart: a new open gate and boundary over the same directory.
 */
async function gatedWorld(t) {
  const e = await ebWorld(t), after = e.clock.after;
  const w = { e, closeAt: null };
  e.clock.after = (ms, callback) => {
    const cancel = after(ms, callback);
    return () => { cancel(); if (w.closeAt !== null && e.control.stops >= w.closeAt) { w.closeAt = null; w.hostGate.close(); } };
  };
  w.rebuild = () => { w.hostGate = createHostEffectGate(e.stopped); Object.assign(w, e.build({ hostGate: w.hostGate })); return w; };
  w.op = (id, changes = {}) => e.op({ operationId: id, lane: `lane-${id}`, ...changes });
  w.holdStop = (n) => {
    const target = e.control.stops + n, reached = deferred(), held = deferred();
    e.control.stopHook = (count) => { if (count !== target) return false; reached.resolve(); return held.promise; };
    return { reached: reached.promise, answer: held.resolve };
  };
  w.closeAfterStop = (n) => { w.closeAt = e.control.stops + n; };
  return w.rebuild();
}

test("the gate closing while the stop check's final answer is pending refuses at EB5r with no signature and at EB8f with dispatch-withheld and no transmission, including a retained-byte dispatch; the stop check's failure, timeout and non-boolean answers keep their own codes; the EB composition the host builds always carries the hook", async (t) => {
  // EB5r: the pass's third stop check is the last one before the signer.
  const s = await gatedWorld(t);
  let hold = s.holdStop(3);
  const signing = failureOf(s.boundary.pass(s.op('eb5r'), s.e.sign(), s.e.send()));
  await hold.reached;
  s.hostGate.close();
  hold.answer(false);
  assert.ok(hostClosed(await signing), 'EB5r refuses as host-closed');
  assert.deepEqual([s.e.counts.signer, s.e.counts.transport], [0, 0], 'no signature at EB5r');

  // EB8f: the fifth stop check is the dispatch's own, after the signed record and dispatch-started.
  const d = await gatedWorld(t);
  hold = d.holdStop(5);
  const dispatching = failureOf(d.boundary.pass(d.op('eb8f', { kind: 'seller-create' }), d.e.sign(), d.e.send()));
  await hold.reached;
  d.hostGate.close();
  hold.answer(false);
  assert.ok(hostClosed(await dispatching), 'EB8f refuses as host-closed');
  assert.deepEqual(await statesOf(d.history, 'lane-eb8f'), ['signed', 'dispatch-started', 'dispatch-withheld']);
  assert.deepEqual([d.e.counts.signer, d.e.counts.transport], [1, 0], 'signed once, nothing sent');
  // A retained-byte dispatch: a signature held at the post-sign stop check, then after a restart its kept bytes are dispatched with no
  // new signature, and withheld when the gate closes while that dispatch's stop answer is pending.
  const r = await gatedWorld(t);
  hold = r.holdStop(4);
  const heldSignature = failureOf(r.boundary.pass(r.op('retained', { kind: 'seller-create' }), r.e.sign(), r.e.send()));
  await hold.reached;
  r.hostGate.close();
  hold.answer(false);
  assert.ok(hostClosed(await heldSignature));
  assert.deepEqual(await statesOf(r.history, 'lane-retained'), ['signed', 'signed-held']);
  r.rebuild();
  hold = r.holdStop(5);
  const retained = failureOf(r.boundary.pass(r.op('retained', { kind: 'seller-create' }), r.e.sign(), r.e.send()));
  await hold.reached;
  r.hostGate.close();
  hold.answer(false);
  assert.ok(hostClosed(await retained), 'the retained-byte dispatch refuses as host-closed');
  assert.deepEqual(await statesOf(r.history, 'lane-retained'), ['signed', 'signed-held', 'dispatch-started', 'dispatch-withheld']);
  assert.deepEqual([r.e.counts.signer, r.e.counts.transport], [1, 0], 'no new signature and no transmission');

  // With the gate open the stop check's own answers keep their codes.
  const p = await gatedWorld(t);
  p.e.control.stopHook = () => { throw new Error('TEST stop check failed'); };
  await assert.rejects(p.boundary.pass(p.op('failed'), p.e.sign(), p.e.send()), { code: 'stop_check_failed' });
  p.e.control.stopHook = () => 'yes';
  await assert.rejects(p.boundary.pass(p.op('invalid'), p.e.sign(), p.e.send()), { code: 'stop_check_invalid' });
  p.e.control.stopHook = () => new Promise(() => {});
  const timing = failureOf(p.boundary.pass(p.op('timeout'), p.e.sign(), p.e.send()));
  await flush();
  await p.e.clock.advance(10_000);
  assert.equal((await timing)?.code, 'stop_check_timeout');
  // A read that timed out while the gate closed refuses as host-closed.
  const q = await gatedWorld(t);
  q.e.control.stopHook = () => new Promise(() => {});
  const timedOutClosed = failureOf(q.boundary.pass(q.op('timeout-closed'), q.e.sign(), q.e.send()));
  await flush();
  q.hostGate.close();
  await q.e.clock.advance(10_000);
  assert.ok(hostClosed(await timedOutClosed), 'a timed-out read with the gate closed refuses as host-closed');
  // A pass that starts after the close refuses before the stop check is asked.
  const stops = q.e.control.stops;
  await assert.rejects(q.boundary.pass(q.op('after-close'), q.e.sign(), q.e.send()), hostClosed);
  assert.equal(q.e.control.stops, stops, 'the stop check was not asked');
  assert.deepEqual([p.e.counts.signer + q.e.counts.signer, p.e.counts.transport + q.e.counts.transport], [0, 0]);

  // The host's own boundary, read from the wallet-session double's finalize input, carries the lease's hook.
  const f = await spiedHostFixture(t), port = testWalletSession();
  const host = await f.start({ walletSession: port.walletSession });
  const { finalize: input } = port.events.find((event) => event.finalize !== undefined);
  const lease = records.hostLeases.at(-1);
  assert.equal(input.assertLocalEffectAdmission, lease.assertLocalEffectAdmission, 'the wallet session gets the lease\'s hook');
  assert.equal(input.assertLocalEffectAdmission(), undefined, 'open while the host runs');
  assert.deepEqual(await host.close({ deadlineMs: 60_000 }), { settled: true });
  assert.throws(() => input.assertLocalEffectAdmission(), hostClosed, 'closed with the host');
  assert.equal(await lease.stopCheck(), true, 'the lease\'s stop check answers true once closed');
  let signed = 0;
  const hostOp = { operationId: 'host-op', lane: 'host-lane', kind: 'seller-create', paidWrite: false, approvalRef: null, k1Rev: null, pinVersion: input.binding.profile.pinVersion };
  await assert.rejects(input.effectBoundary.signPass(hostOp, () => { signed++; return new Uint8Array([1]); }), hostClosed);
  assert.equal(signed, 0, 'the host\'s boundary signs nothing once closed');
});

test("the host's close closes the effect gate after its requests settled", async (t) => {
  const port = testWalletSession(), h = await hostHoldingWork(t, { walletSession: port.walletSession });
  const { finalize: input } = port.events.find((event) => event.finalize !== undefined);
  const held = await h.hold();
  let closed = false;
  const closing = h.host.close().then(() => { closed = true; });
  await flush();
  assert.equal(closed, false, 'close waits for the held request');
  assert.equal(input.assertLocalEffectAdmission(), undefined, 'the gate stays open while the held request runs');
  h.release();
  const answer = await held.answer;
  assert.deepEqual(refusal(answer), NOT_READY, `the held request is answered with its real outcome, not host-closed: ${answer.text}`);
  await closing;
  assert.throws(() => input.assertLocalEffectAdmission(), hostClosed, 'closed once close() resolved');
  let signed = 0;
  const op = { operationId: 'after-close', lane: 'after-close', kind: 'seller-create', paidWrite: false, approvalRef: null, k1Rev: null, pinVersion: input.binding.profile.pinVersion };
  await assert.rejects(input.effectBoundary.signPass(op, () => { signed++; return new Uint8Array([1]); }), hostClosed);
  assert.equal(signed, 0, 'the host\'s boundary signs nothing once closed');
});

test('the gate closing after the final stop check resolved false and before the EB continuation runs is refused by the synchronous hook at EB5r and at EB8f: zero new signatures or transmissions after closure, and the retained evidence is signed-held or dispatch-withheld', async (t) => {
  const s = await gatedWorld(t);
  s.closeAfterStop(3);
  await assert.rejects(s.boundary.pass(s.op('eb5r'), s.e.sign(), s.e.send()), hostClosed);
  assert.deepEqual([s.e.counts.signer, s.e.counts.transport], [0, 0], 'no signature at EB5r');
  assert.deepEqual(await statesOf(s.history, 'lane-eb5r'), [], 'nothing signed, nothing retained');
  const d = await gatedWorld(t);
  d.closeAfterStop(5);
  await assert.rejects(d.boundary.pass(d.op('eb8f'), d.e.sign(), d.e.send()), hostClosed);
  assert.deepEqual([d.e.counts.signer, d.e.counts.transport], [1, 0], 'signed before the close, never sent');
  const records8f = await d.history.read('lane-eb8f');
  assert.deepEqual(records8f.map((record) => record.state), ['signed', 'dispatch-started', 'dispatch-withheld']);
  assert.equal(records8f.at(-1).cause.code, 'seller_stopped');
});

test('a close with a deadline while a pass waits at its stop check (EB2), at signing (EB5r) or at dispatch (EB8f) refuses it as host-closed with no suspension recorded, and after one restart the same operation completes once', async (t) => {
  const w = await gatedWorld(t);
  // The first, third and fifth stop checks of a pass: EB2 before the fence, EB5r before the signer, EB8f after dispatch-started.
  for (const [id, n] of [['eb2', 1], ['eb5r', 3], ['eb8f', 5]]) {
    w.rebuild();
    const hold = w.holdStop(n);
    const refused = failureOf(w.boundary.pass(w.op(id, { kind: 'seller-create' }), w.e.sign(), w.e.send()));
    await hold.reached;
    w.hostGate.close();
    hold.answer(false);
    assert.ok(hostClosed(await refused), `${id}: refused as host-closed`);
    assert.equal(await w.suspensions.latest(id), null, `${id}: no suspension recorded`);
  }
  assert.equal((await statesOf(w.history, 'lane-eb8f')).at(-1), 'dispatch-withheld', 'the EB8f lane holds dispatch-withheld');
  assert.deepEqual([w.e.counts.signer, w.e.counts.transport], [1, 0], 'only the EB8f pass signed, and nothing was sent');
  // One restart: each operation completes once, with one signature and one transmission each.
  w.rebuild();
  w.e.control.stopHook = null;
  for (const id of ['eb2', 'eb5r', 'eb8f']) await w.boundary.pass(w.op(id, { kind: 'seller-create' }), w.e.sign(), w.e.send());
  assert.deepEqual([w.e.counts.signer, w.e.counts.transport], [3, 3], 'three operations, each signed once and sent once');
  // KILL with the gate open records one suspension.
  const stop = createStopCheck(w.e.dataDirectory);
  w.e.control.stopHook = () => stop();
  writeFileSync(join(w.e.dataDirectory, 'KILL'), '');
  await assert.rejects(w.boundary.pass(w.op('killed'), w.e.sign(), w.e.send()), { code: 'seller_stopped' });
  assert.equal((await w.suspensions.latest('killed'))?.state, 'suspended', 'KILL records its suspension');
});

test('a close during the post-sign binding read cannot return a signature', async (t) => {
  const s = await gatedWorld(t), reached = deferred(), held = deferred();
  let armed = false;
  s.e.control.appendHook = (record) => { if (record.state === 'signed') armed = true; };
  s.e.control.readHook = (n, scope, base) => {
    if (!armed) return base(scope);
    armed = false;
    reached.resolve();
    return held.promise.then(() => base(scope));
  };
  const signing = failureOf(s.boundary.signPass(s.op('post-sign'), s.e.sign()));
  await reached.promise;
  s.hostGate.close();
  held.resolve();
  const refusal = await signing;
  assert.ok(hostClosed(refusal), `the pass refuses as host-closed, returning no signature: ${refusal}`);
  const lane = await s.history.read('lane-post-sign');
  assert.deepEqual(lane.map((record) => record.state), ['signed', 'signed-held'], 'the signature is durable and held');
  assert.equal(lane[1].cause.code, 'seller_stopped');
  assert.deepEqual([s.e.counts.signer, s.e.counts.transport], [1, 0], 'one signature, never sent');
});

test('a signature that returns after the gate closed is retained as signed-held or dispatch-withheld and never transmitted', async (t) => {
  const s = await gatedWorld(t);
  const signThenClose = () => { const bytes = s.e.sign()(); s.hostGate.close(); return bytes; };
  await assert.rejects(s.boundary.pass(s.op('late-signer'), signThenClose, s.e.send()), hostClosed);
  assert.deepEqual(await statesOf(s.history, 'lane-late-signer'), ['signed', 'signed-held']);
  // A pass signed before the close whose dispatch runs after it: dispatch-withheld.
  const d = await gatedWorld(t), op = d.op('late-dispatch');
  await assert.rejects(d.boundary.withFence(op, async (held) => {
    await d.boundary.signPass(held, d.e.sign());
    d.hostGate.close();
    return d.boundary.dispatchPass(held, d.e.send());
  }), hostClosed);
  assert.deepEqual(await statesOf(d.history, 'lane-late-dispatch'), ['signed', 'dispatch-started', 'dispatch-withheld']);
  // A restart sends nothing on its own.
  s.rebuild();
  d.rebuild();
  await flush();
  assert.deepEqual([s.e.counts.signer, s.e.counts.transport, d.e.counts.signer, d.e.counts.transport], [1, 0, 1, 0], 'signed once each, never transmitted');
});

/**
 * A spied host whose factory, as a winning direct caller, builds an effect boundary from the lease's stopCheck and hook over an
 * effect boundary world, started with `abort`'s startup abort options. `runPass(op, sign, send)` registers the pass's lifetime with the lease, then runs it: the registration's
 * settled promise ends once the pass, and so its last history write, settled. A registration refused because release began starts
 * no pass.
 */
async function directCallerHost(t, abort = {}) {
  const f = await spiedHostFixture(t), e = await ebWorld(t), built = {};
  const host = await f.start((lease, members) => { built.lease = lease; Object.assign(built, e.build({ hostGate: lease })); return members; }, abort);
  const runPass = (op, sign, send) => {
    let settle;
    const settled = new Promise((resolve) => { settle = resolve; });
    built.lease.register(() => settled, settled);
    const pass = built.boundary.pass(op, sign, send);
    pass.then(settle, settle);
    return pass;
  };
  return { f, e, host, built, runPass, op: (id, changes = {}) => e.op({ operationId: id, lane: `lane-${id}`, ...changes }) };
}

test("the winning direct caller's real EB paths, built inside its factory from the lease, receive the lease's stopCheck and hook: after close, and with the gate closing while the stop check's final answer is pending, zero new inner signer and transport calls are made, and the evidence is signed-held or dispatch-withheld", async (t) => {
  const d = await directCallerHost(t);
  await d.runPass(d.op('running', { kind: 'seller-create' }), d.e.sign(), d.e.send());
  assert.deepEqual([d.e.counts.signer, d.e.counts.transport], [1, 1], 'a pass while the host runs signs and sends');
  // A signature still running when the host closes is held and never sent.
  const signer = deferred(), reached = deferred();
  const pending = failureOf(d.runPass(d.op('closing'), async () => { reached.resolve(); await signer.promise; return d.e.sign()(); }, d.e.send()));
  await reached.promise;
  const closing = d.host.close({ deadlineMs: 60_000 });
  await until(() => d.host.phase() === 'closed');
  signer.resolve();
  assert.ok(hostClosed(await pending), 'the late signature refuses as host-closed');
  assert.deepEqual(await statesOf(d.built.history, 'lane-closing'), ['signed', 'signed-held']);
  assert.deepEqual(await closing, { settled: true });
  // After close the same boundary refuses before the stop check or any signer.
  const stops = d.e.control.stops;
  await assert.rejects(d.built.boundary.pass(d.op('after-close'), d.e.sign(), d.e.send()), hostClosed);
  assert.equal(d.e.control.stops, stops, 'the stop check was not asked');
  assert.deepEqual([d.e.counts.signer, d.e.counts.transport], [2, 1], 'no new inner signer or transport call after the close');
});

test("a direct caller's lease-built effect pass keeps the state lock through close until its held record is durable", async (t) => {
  const d = await directCallerHost(t), signer = deferred(), reached = deferred(), appendHeld = deferred();
  d.e.control.appendHook = async (record) => { if (record.state === 'signed-held') { events.push('append:signed-held'); await appendHeld.promise; } };
  const pass = failureOf(d.runPass(d.op('direct'), async () => { reached.resolve(); await signer.promise; return d.e.sign()(); }, d.e.send()));
  await reached.promise;
  let closed = false;
  const closing = d.host.close().then(() => { closed = true; });
  await until(() => d.host.phase() === 'closed');
  await flush();
  assert.ok(lockPresent(d.f.dataDirectory) && count('close:store') === 0 && !closed, 'the lock and the store stay while the signer is pending');
  assert.ok(lockedOut(await failureOf(d.f.start())), 'a second start is refused meanwhile');
  signer.resolve();
  await until(() => events.includes('append:signed-held'));
  await flush();
  assert.ok(lockPresent(d.f.dataDirectory) && count('close:store') === 0, 'the store stays open while the held record is written');
  appendHeld.resolve();
  await closing;
  assert.ok(hostClosed(await pass));
  assert.ok(before('append:signed-held', 'close:store'), 'the held record was written before the store closed');
  assert.deepEqual(await statesOf(d.built.history, 'lane-direct'), ['signed', 'signed-held']);
  assert.equal(events.at(-1), 'release:state-lock');
  // Once release began a pass is refused before its signer runs.
  const signs = d.e.counts.signer;
  assert.throws(() => d.runPass(d.op('late'), d.e.sign(), d.e.send()), { code: 'host_ownership_closed' });
  assert.equal(d.e.counts.signer, signs);
});

test('idle resolves true once the tracked requests settle and false at the deadline, never rejects, and closes nothing and changes no phase', async (t) => {
  const h = await hostHoldingWork(t), lease = records.hostLeases.at(-1);
  for (const deadlineMs of MALFORMED_DEADLINES) assert.throws(() => h.host.idle({ deadlineMs }), DEADLINE_INVALID, String(deadlineMs));
  assert.throws(() => h.host.idle(), DEADLINE_INVALID, 'absent');
  const held = await h.hold();
  const setTimer = t.mock.method(globalThis, 'setTimeout'), clearTimer = t.mock.method(globalThis, 'clearTimeout');
  try {
    assert.equal(await h.host.idle({ deadlineMs: 50 }), false, 'the held request has not settled at the deadline');
    assert.deepEqual([h.host.phase(), closes(), lease.signal.aborted, lease.manualApprovalSignal.aborted], ['running', [], false, false], 'nothing closed or aborted');
    assert.equal(lease.assertLocalEffectAdmission(), undefined, 'the gate is open');
    const settling = h.host.idle({ deadlineMs: 1000 });
    h.release();
    await held.answer;
    assert.equal(await settling, true, 'true once the request settled');
    await h.host.drain();
    assert.equal(h.host.phase(), 'draining');
    assert.equal(await h.host.idle({ deadlineMs: 1000 }), true, 'also while draining');
    const failing = deferred();
    records.ownerships.at(-1).track(failing.promise.then(() => { throw new Error('TEST request failed'); }));
    const afterRejection = h.host.idle({ deadlineMs: 1000 });
    failing.resolve();
    assert.equal(await afterRejection, true, 'a request that rejects still answers true');
    const closing = h.host.close(), besideClose = h.host.idle({ deadlineMs: 1000 });
    await closing;
    assert.equal(await besideClose, true, 'an idle beside close changes neither outcome');
    assert.equal(await h.host.idle({ deadlineMs: 1000 }), true, 'after the close it answers true at once');
    const deadlines = setTimer.mock.calls.filter((call) => call.arguments[1] === 1000 || call.arguments[1] === 50).map((call) => call.result);
    assert.ok(deadlines.length >= 5 && deadlines.every((timer) => clearTimer.mock.calls.some((call) => call.arguments[0] === timer)), 'every idle deadline was cancelled');
  } finally {
    h.release();
    setTimer.mock.restore();
    clearTimer.mock.restore();
  }
});

test('drain is idempotent and deadline close validates its deadline and leaves no timer', async (t) => {
  const f = await spiedHostFixture(t), host = await f.start();
  for (const deadlineMs of MALFORMED_DEADLINES) await assert.rejects(host.close({ deadlineMs }), DEADLINE_INVALID, String(deadlineMs));
  assert.deepEqual([host.phase(), closes()], ['running', []], 'a refused deadline changes nothing');
  const first = host.drain(), second = host.drain(), drained = failureOf(first);
  assert.equal(first, second, 'both calls return the same promise, so one re-sign runs');
  assert.equal(host.phase(), 'draining');
  const setTimer = t.mock.method(globalThis, 'setTimeout'), clearTimer = t.mock.method(globalThis, 'clearTimeout');
  try {
    assert.deepEqual(await host.close({ deadlineMs: 120_000 }), { settled: true });
    const deadline = setTimer.mock.calls.find((call) => call.arguments[1] === 120_000)?.result;
    assert.ok(deadline && clearTimer.mock.calls.some((call) => call.arguments[0] === deadline), 'the settled close cancelled its deadline');
  } finally {
    setTimer.mock.restore();
    clearTimer.mock.restore();
  }
  assert.equal(await drained, null, 'the drain signed discovery again');
  assert.equal(await host.close(), undefined, 'a later no-argument close gets the first outcome in its own form');
  assert.equal(events.at(-1), 'release:state-lock');
});

test('ordinary startup failure waits for registered stops before closing stores', async (t) => {
  const f = await spiedHostFixture(t), failed = new Error('TEST data directory sync failed'), stopping = deferred(), called = deferred();
  let stops = 0;
  faults.beforeSync = async (path) => { if (path === f.dataDirectory) throw failed; };
  const registerStop = (stop) => (lease, members) => { lease.register(() => {}, undefined, { stop }); return members; };
  const starting = failureOf(f.start(registerStop(() => { stops += 1; called.resolve(); return stopping.promise; })));
  await called.promise;
  await flush();
  assert.equal(stops, 1, 'the stop ran once');
  assert.deepEqual(closes(), [], 'no resource closes while the stop is pending');
  assert.ok(lockPresent(f.dataDirectory), 'the lock is held');
  assert.equal(records.signals.at(-1).aborted, true, 'the lease signal aborted at the failure');
  stopping.resolve();
  assert.equal(await starting, failed, 'the startup error, unchanged');
  assertReleasedInReverse('a stop that resolved');
  assert.equal(stops, 1);

  // A stop that rejects, after a result the host refuses before any store of its own: the factory's registration and port stay open.
  const g = await spiedHostFixture(t), stopFailure = new Error('TEST stop failed');
  const refusedResult = (lease, members) => { lease.register(() => {}, undefined, { stop: async () => { throw stopFailure; } }); return { ...members, maxRecords: 0 }; };
  const unsettled = await failureOf(g.start(refusedResult));
  assert.deepEqual([unsettled?.code, unsettled?.cause?.message, unsettled?.pending, unsettled?.errors], ['host_start_unsettled', 'maxRecords must be a positive integer', ['stop', 'state-lock'], [stopFailure]]);
  assert.deepEqual(closes(), [], 'a stop that failed leaves every store open');
  assert.ok(lockPresent(g.dataDirectory), 'and keeps the lock');
  assert.ok(lockedOut(await failureOf(g.start())), 'a second start is refused');
});

test('the extended lease preserves the seller-session and buyer readers through binding, drain and release', async (t) => {
  const f = await spiedHostFixture(t), job = jobOf('lease-readers');
  let extended = null, stops = 0, beforeBind = null;
  const host = await f.start((lease, members) => {
    extended = lease;
    beforeBind = [lease.admissionBuyerForJob(job), lease.admissionBuyerLookupReady(), lease.sellerSessions.durableSessionOf(job)];
    assert.throws(() => lease.register(() => {}, undefined, { stop: 'stop' }), { name: 'TypeError', message: 'register stop must be a function' });
    lease.register(() => {}, undefined, { stop: () => { stops += 1; } });
    return members;
  });
  const inner = records.leases.at(-1);
  assert.equal(extended, records.hostLeases.at(-1));
  for (const name of ['dataDirectory', 'sellerSessions', 'admissionBuyerForJob', 'admissionBuyerLookupReady']) assert.equal(extended[name], inner[name], `${name} is the controller's own`);
  assert.notEqual(extended.register, inner.register, 'only register is wrapped');
  assert.ok(Object.isFrozen(extended));
  const { admissionBuyerForJob, admissionBuyerLookupReady, sellerSessions: { durableSessionOf } } = extended;
  assert.deepEqual(beforeBind, [null, false, null], 'unbound before the host binds them');
  assert.deepEqual([admissionBuyerForJob(job), admissionBuyerLookupReady(), durableSessionOf(job)], [null, true, null], 'bound while the host runs');
  await host.drain();
  assert.equal(admissionBuyerLookupReady(), true, 'still bound through drain');
  assert.equal(stops, 0, 'a drain calls no stop');
  await host.close();
  assert.deepEqual([admissionBuyerForJob(job), admissionBuyerLookupReady(), durableSessionOf(job)], [null, false, null], 'unbound once released');
  assert.equal(stops, 1, 'the registered stop ran once, at close');
});

test('during drain a committed continuation completes, a new purchase is refused and a pending manual ask ends undecided', async (t) => {
  const h = await hostHoldingWork(t), lease = records.hostLeases.at(-1), retainedJob = jobOf('drain-retained');
  const retained = await h.admittedProposal(retainedJob);
  const ledger = join(h.f.dataDirectory, 'TEST-manual-ledger');
  let asked = 0;
  const manual = createExactOperatorApproval({ maxTotalOs: '10000000000', evidencePath: ledger, now: () => T0, sellerApproval: { mode: 'manual' },
    signal: lease.manualApprovalSignal, authorize: () => { asked += 1; return new Promise(() => {}); } });
  t.after(() => manual.stop());
  const ask = failureOf(manual(requestFor()));
  await until(() => asked === 1);
  await h.host.drain();
  await flush();
  assert.equal(h.host.phase(), 'draining');
  assert.equal((await ask)?.code, OPERATOR_CLOSING, 'the pending manual ask ends undecided');
  assert.equal(existsSync(ledger), false, 'and records no decision');
  const answer = await retained.send();
  assert.deepEqual([answer.status, answer.signed], [200, true], `the committed continuation completes: ${answer.text}`);
  assert.deepEqual(refusal(await h.client.challenge(jobOf('drain-new'))), NOT_READY, 'a new purchase is refused');
  assert.deepEqual(refusal(await h.newProposal(jobOf('drain-new-proposal'))), NOT_READY, 'and so is a new proposal');
  assert.equal(lease.assertLocalEffectAdmission(), undefined, 'the gate stays open in drain');
});

test("KILL during drain blocks the committed continuation's effects through the stop check's unchanged answer", async (t) => {
  const h = await hostHoldingWork(t), kill = join(h.f.dataDirectory, 'KILL');
  const stopped = await h.admittedProposal(jobOf('drain-kill'));
  await h.host.drain();
  await flush();
  writeFileSync(kill, '');
  t.after(() => rmSync(kill, { force: true }));
  assert.deepEqual(refusal(await stopped.send()), STOPPED, 'KILL refuses the committed continuation seller_stopped');
  const lease = records.hostLeases.at(-1);
  assert.equal(await lease.stopCheck(), true, "the stop check's own answer, with the gate open");
  assert.equal(lease.assertLocalEffectAdmission(), undefined, 'the gate is still open: KILL, not the drain, refused it');
});

test('close waits for child work a committed continuation registers after the first wait began, before it declares settlement or closes that work\'s stores', async (t) => {
  const h = await hostHoldingWork(t), held = await h.hold(), child = deferred();
  let outcome = null;
  const closing = h.host.close({ deadlineMs: 120_000 }).then((settled) => { outcome = settled; });
  await until(() => h.host.phase() === 'closed');
  // The request wait has begun on the held request; the child is tracked after it.
  records.ownerships.at(-1).track(child.promise);
  h.release();
  await held.answer.catch(() => {});
  await flush();
  assert.equal(outcome, null, 'close has not declared settlement');
  assert.equal(count('close:store'), 0, 'and has not closed the stores');
  assert.ok(lockPresent(h.f.dataDirectory));
  child.resolve();
  await closing;
  assert.deepEqual(outcome, { settled: true });
  assert.equal(events.at(-1), 'release:state-lock');
});

test('work that ignores cancellation at the deadline leaves close unsettled with stores and lock in place, and after the process ends the next start takes over only on proof and the old work can no longer write or transmit', async (t) => {
  const directory = await privateDirectory(t, 'unsettled-close'), signals = await privateDirectory(t, 'unsettled-signal'), go = join(signals, 'go');
  const holder = hostChild(t, 'close-unsettled', directory, go), ended = await holder.next('closed');
  assert.deepEqual([ended.settled, ended.name, ended.lockPresent], [false, 'TimeoutError', true], 'close returned unsettled at its deadline with the lock held');
  assert.ok(ended.pending.length > 0, `the report names what still ran: ${ended.pending}`);
  assert.ok(existsSync(join(directory, 'transport')), 'the stores are in place');
  const f = await contextHostFixture(t);
  await assert.rejects(f.start({ dataDirectory: directory }), lockedOut, 'a live holder keeps the lock');
  await holder.kill();
  // The work the dead process was waiting for is released; it can no longer write.
  writeFileSync(go, '');
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(existsSync(join(directory, 'TEST-late-write')), false, 'the old work wrote nothing after its process ended');
  const host = await f.start({ dataDirectory: directory });
  assert.equal(existsSync(join(directory, 'TEST-late-write')), false, 'and nothing wrote after the takeover');
  await host.close();
  assert.equal(lockPresent(directory), false);
});

const paidPurchase = () => ({ jobId: d5.JOBS[0], seller: d5.seller, buyer: d5.buyer, listingPin: d5.pin, sourceBinding: d5.sourceBinding, verifiedAgreementBinding: d5.sourceBinding,
  agreementHash: 'e'.repeat(64), amountOs: '1000000000',
  paymentObserved: true, paymentTxRef: { ...d5.PAYMENT_TX_REF }, prePaymentOpen: false });
const vetRequest = () => requestFor({ artifactKind: 'CompositeVerificationRecord' });
const payDem = () => requestFor({ artifactKind: 'SettlementEvidence', phase: 'pay-dem' });

/** A spied host whose factory registers a real policy approver's `stop` with the lease; its ledger is read through `ledger()`. */
async function approverHost(t, resolvePurchase = () => null) {
  const f = await spiedHostFixture(t), directory = await privateDirectory(t, 'approver'), evidencePath = join(directory, 'ledger');
  const approve = createExactOperatorApproval({ maxTotalOs: '10000000000', evidencePath, now: () => T0, sellerApproval: { mode: 'policy' },
    policy: { address: d5.address, seller: d5.seller, sourceBinding: d5.sourceBinding, artifactAuthority: d5.artifactAuthority, listingPin: () => d5.pin, resolvePurchase,
      paymentPhaseIndex: () => 2, deliveryPhaseIndex: () => 3, deliveredPayloadHash: d5.deliveredHashFor } });
  const host = await f.start((lease, members) => { lease.register(() => {}, undefined, { stop: approve.stop }); return members; });
  const ledger = async () => parsePolicyLedger(await readFile(evidencePath, 'utf8'));
  return { f, host, approve, ledger, evidencePath,
    openAttempts: async () => [...(await ledger()).attempts.values()].filter((attempt) => attempt.outcome === null),
    attemptReasons: async () => [...(await ledger()).attempts.values()].map((attempt) => attempt.reason),
    openSignRows: async () => (await ledger()).rows.filter((row) => row.signAuthorized && row.outcome === null) };
}

/** The next ledger append opens fail once with EIO until the returned function restores them. */
function failingAppend(t) {
  const { openSync } = fs;
  let armed = true;
  fs.openSync = (path, flags, ...rest) => {
    if (armed && flags === 'a+') { armed = false; throw Object.assign(new Error('TEST append failed'), { code: 'EIO' }); }
    return openSync(path, flags, ...rest);
  };
  syncBuiltinESMExports();
  const restore = () => { fs.openSync = openSync; syncBuiltinESMExports(); };
  t.after(restore);
  return restore;
}

/** A raw client socket on the host's own listener; `closed` resolves once the socket closes. */
async function openRawClient(t, server, text) {
  const socket = connect({ host: '127.0.0.1', port: server.address().port }).resume(), closed = once(socket, 'close').then(() => true);
  t.after(() => socket.destroy());
  await once(socket, 'connect');
  if (text !== '') socket.write(text);
  return { socket, closed };
}
const INBOUND_WITHOUT_RESPONSE = [['no bytes', ''], ['an incomplete HTTP header', 'POST /partial HTTP/1.1\r\nHost: 127.0.0.1\r\n']];

test('each inbound state held open at drain and at close ends or settles: connections owing nothing end, a request with an admitted effect keeps running in drain and is aborted through the lease signal only at close, close({ deadlineMs }) returns settled before the deadline and the lock is released last', async (t) => {
  // Running, then drain.
  const h = await hostHoldingWork(t), lease = records.hostLeases.at(-1), server = records.servers.at(-1);
  lease.signal.addEventListener('abort', h.release, { once: true });
  const accepted = [];
  server.on('connection', (socket) => accepted.push(socket));
  const held = await h.hold();
  const idleAnswer = await h.client.challenge(jobOf('idle-connection'));
  assert.equal(idleAnswer.status, 200, `a response was sent on a connection that is now idle: ${idleAnswer.text}`);
  assert.equal(accepted.length, 2, 'the held request and the idle connection each have their own socket');
  const idleClosed = once(accepted[1], 'close').then(() => true);
  const raw = [];
  for (const [, text] of INBOUND_WITHOUT_RESPONSE) raw.push(await openRawClient(t, server, text));
  await flush();
  await h.host.drain();
  for (const [index, [state]] of INBOUND_WITHOUT_RESPONSE.entries()) assert.equal(await settlesWithin(raw[index].closed), true, `drain ends a connection with ${state}`);
  assert.equal(await settlesWithin(idleClosed), true, 'drain ends the idle connection that was sent a response');
  assert.equal(accepted[0].destroyed, false, 'and keeps the connection that owes the held request its response');
  assert.equal(lease.signal.aborted, false, 'drain aborts no work');
  assert.equal(h.host.phase(), 'draining');
  assert.equal(await h.host.idle({ deadlineMs: 50 }), false, 'the held request is still running in drain');
  // Draining, then close: connections opened in drain end at close too, and the held request is aborted through the signal.
  const lateRaw = [];
  for (const [, text] of INBOUND_WITHOUT_RESPONSE) lateRaw.push(await openRawClient(t, server, text));
  await flush();
  const closing = h.host.close({ deadlineMs: 60_000 });
  assert.deepEqual(await closing, { settled: true }, 'close settles before its deadline');
  assert.equal(lease.signal.aborted, true, 'the lease signal aborted at close');
  const answered = await held.answer;
  assert.equal(answered.signed, true, 'the held request ended with a signed answer');
  for (const [index, [state]] of INBOUND_WITHOUT_RESPONSE.entries()) assert.equal(await settlesWithin(lateRaw[index].closed), true, `close ends a connection with ${state} opened in drain`);
  assert.equal(server.listening, false);
  assert.equal(events.at(-1), 'release:state-lock', 'the lock is released last');
});

test('a context request aborted through the lease signal at a deadline close is refused signed, and after one restart the same signed request gets the retained refusal with its admission applied at most once', async (t) => {
  const h = await hostHoldingWork(t), heldJob = jobOf('held-work'), lease = records.hostLeases.at(-1);
  const admit = t.mock.method(h.f.config.sessionAdmission, 'admit');
  lease.signal.addEventListener('abort', h.release, { once: true });
  const issued = await h.client.challenge(heldJob);
  assert.equal(issued.status, 200, issued.text);
  const first = h.client.context(heldJob, issued.body.sessionNonce);
  await Promise.race([h.entered, first.then((ended) => { throw new Error(`TEST the request ended first: ${ended.status} ${ended.text}`); })]);
  assert.deepEqual(await h.host.close({ deadlineMs: 60_000 }), { settled: true }, 'the close aborts the parked request and settles');
  const ended = await first;
  assert.equal(ended.signed, true, `the aborted request got a signed answer: ${ended.text}`);
  const appliedBefore = admit.mock.callCount();
  assert.equal(lockPresent(h.f.dataDirectory), false);
  // One clean restart over the same directory; the buyer sends the same signed request again.
  const restarted = await h.f.start({ dataDirectory: h.f.dataDirectory, demDeliveryContext: h.f.config.demDeliveryContext });
  const again = await (await h.f.buyerFor(restarted)).context(heldJob, issued.body.sessionNonce);
  assert.deepEqual([ended.status, ended.body.error], [503, 'seller_not_ready'], 'the aborted request is refused as the draining host refuses it');
  assert.deepEqual([again.status, again.body.error], [409, 'context_challenge_failed'], `the resent request is answered with the retained refusal: ${again.text}`);
  const applied = admit.mock.calls.filter((call) => call.arguments[0]?.jobId === heldJob).length;
  assert.deepEqual([appliedBefore, applied], [1, 1], 'the admission was applied once, and the resent request did not apply it again');
  await restarted.close();
});

const WIRE_LEASE_MS = 300_000;
const ADMISSION_STATE = 'SELECT state FROM kit_context_admissions WHERE jobId = ?';

/**
 * A spied host whose context provider applies its write for the job, then parks until the lease's signal aborts (a cooperative
 * capability), and a deadline close that aborts it. `applied` counts the provider's writes; `answer` is what the aborted request got.
 * `restart(changes)` starts a host over the same directory with a provider that writes again if it is ever run, and captures its sweep.
 */
async function contextAbortedMidEffect(t) {
  resetSpies();
  const f = await contextHostFixture(t, { startHost: startSellerHost }), applied = [], parked = deferred();
  const provider = (park) => contextCapability({ resolveBuyer: async (input, options) => {
    if (options.writable() !== true) throw Object.assign(new Error('the purchase is no longer pending'), { code: 'not-pending' });
    applied.push(input.jobId);
    if (!park) return presentContextAnswer(input);
    parked.resolve();
    await new Promise((resolve) => records.hostLeases.at(-1).signal.addEventListener('abort', resolve, { once: true }));
    throw Object.assign(new Error('TEST the provider stopped with the host'), { code: 'aborted' });
  } });
  const host = await f.start({ demDeliveryContext: provider(true) }), client = await f.buyerFor(host);
  const issued = await client.challenge(JOB);
  const signed = await client.signContext(JOB, issued.body.sessionNonce), request = client.post(PATHS.context, signed);
  await Promise.race([parked.promise, request.then((ended) => { throw new Error(`TEST the request ended first: ${ended.status} ${ended.text}`); })]);
  const closed = await host.close({ deadlineMs: 60_000 });
  const timers = [], setIntervalReal = globalThis.setInterval;
  const restart = async (changes = {}) => {
    t.mock.method(globalThis, 'setInterval', (callback, ms, ...rest) => { timers.push({ callback, ms }); return setIntervalReal(callback, ms, ...rest); });
    const started = await f.start({ demDeliveryContext: provider(false), ...changes });
    return { host: started, sweep: async () => { timers.findLast(({ ms }) => ms === SWEEP_INTERVAL_MS).callback(); for (let turn = 0; turn < 20; turn++) await flush(); } };
  };
  return { f, closed, signed, answer: await request, applied, restart, rows: () => storeRows(f, 'SELECT state FROM kit_reservations'), state: () => storeRows(f, ADMISSION_STATE, JOB)[0]?.state };
}

test('a context request whose provider applied its write and parks cooperatively is aborted by a deadline close and answered uncertain; after one restart its row keeps its hold and the startup sweep, the first sweep and a sweep after the wire lease lapsed apply no second effect', async (t) => {
  const w = await contextAbortedMidEffect(t);
  assert.deepEqual(w.closed, { settled: true }, 'the close aborts the parked provider and settles before its deadline');
  assert.deepEqual([w.answer.status, w.answer.signed, w.answer.body.error], [503, true, 'operation_uncertain'], `the aborted request is answered uncertain: ${w.answer.text}`);
  assert.equal(events.at(-1), 'release:state-lock', 'the lock is released last');
  assert.deepEqual([w.applied.length, w.state(), w.rows()], [1, 'compensating', [{ state: 'new' }]], 'the effect was applied once and its row keeps the hold');
  const restarted = await w.restart(), resend = async () => {
    const answer = await (await w.f.buyerFor(restarted.host)).post(PATHS.context, w.signed);
    return [answer.status, answer.signed, answer.body.error];
  };
  assert.deepEqual([w.applied.length, w.state()], [1, 'compensating'], 'the startup sweep applies no second effect and releases nothing it cannot prove');
  // The aborted request ended the job's own row, so its buyer gets the signed, final refusal of a closed admission.
  assert.deepEqual(await resend(), [409, true, 'context_admission_closed'], 'the same signed request, resent before the wire lease lapsed, is refused');
  await restarted.sweep();
  assert.deepEqual([w.applied.length, w.state(), w.rows()], [1, 'compensating', [{ state: 'new' }]], 'the first sweep after the restart');
  w.f.advance(WIRE_LEASE_MS);
  await restarted.sweep();
  assert.deepEqual([w.applied.length, w.state(), w.rows()], [1, 'compensating', [{ state: 'new' }]], 'a sweep once the wire lease has lapsed keeps the hold and applies no second effect');
  assert.deepEqual(await resend(), [408, true, 'peer_expired'], 'and so is the same signed request resent after it lapsed, by then past its own signed lifetime');
  assert.deepEqual([w.applied.length, w.state()], [1, 'compensating'], 'neither resend applied a second effect');
});

test('a native readback the sweep parked cooperatively is aborted through the lease signal by close({ deadlineMs }), which settles before its deadline, counts the readback uncertain, keeps the row\'s hold and releases the lock last', async (t) => {
  const w = await contextAbortedMidEffect(t), anchor = w.f.native, parked = deferred();
  let parking = false, aborted = 0;
  const artifactAnchor = Object.freeze({ ...anchor, readRetained: async (query, options) => {
    if (!parking) return anchor.readRetained(query, options);
    parked.resolve();
    await new Promise((resolve) => { if (options.signal.aborted) resolve(); else options.signal.addEventListener('abort', resolve, { once: true }); });
    aborted++;
    throw new Error('TEST the readback was stopped');
  } });
  const restarted = await w.restart({ artifactAnchor });
  parking = true;
  const sweeping = restarted.sweep();
  await parked.promise;
  const applied = w.applied.length;
  assert.deepEqual(await restarted.host.close({ deadlineMs: 60_000 }), { settled: true }, 'the close aborts the parked readback and settles before its deadline');
  await sweeping;
  assert.ok(aborted >= 1, 'the readback was told to stop through the lease signal');
  assert.deepEqual([w.applied.length - applied, w.state(), w.rows()], [0, 'compensating', [{ state: 'new' }]], 'the uncertain readback proves nothing, so the row keeps its hold and nothing is applied');
  assert.equal(events.at(-1), 'release:state-lock', 'the lock is released last');
  assert.equal(lockPresent(w.f.dataDirectory), false);
});

test('a close, with or without a deadline, ends the wallet session\'s approval waits and stops the sweep before it awaits anything, ahead of the listener and the gate; a drain alone ends no approval wait', async (t) => {
  const f = await spiedHostFixture(t);
  const phasesOver = async (order) => {
    const gate = createHostEffectGate(() => false), lock = await acquireSellerStateLock(f.dataDirectory);
    const phases = createHostPhases({ dataDirectory: f.dataDirectory, gate, writers: createOwnedWork() });
    phases.own(createHostOwnership(lock));
    const host = phases.serve({ markDraining: async () => {}, endApprovalWaits: () => order.push('approvals'), endUnstarted: () => order.push('unstarted'), endIdle: () => {},
      servingWindow: async () => {}, setClosingGate: () => order.push('window'), stopSweep: () => order.push('sweep'), stopAccepting: async () => { order.push('listener'); },
      backgroundWork: async () => { order.push('host-work'); } });
    return { host, gate };
  };
  for (const options of [undefined, { deadlineMs: 1000 }]) {
    const order = [], { host, gate } = await phasesOver(order);
    const closing = host.close(options);
    assert.deepEqual(order.slice(0, 2), ['approvals', 'sweep'], `${JSON.stringify(options)}: both ran first, inside the call, before anything was awaited`);
    await closing;
    assert.ok(order.indexOf('approvals') < order.indexOf('listener') && order.includes('host-work'), `${JSON.stringify(options)}: the approvals ended before the listener stopped`);
    assert.throws(() => gate.assertLocalEffectAdmission(), { code: 'seller_stopped', reason: HOST_CLOSED });
  }
  const order = [], { host } = await phasesOver(order);
  await host.drain();
  assert.deepEqual(order, ['unstarted'], 'a drain ends connections that owe nothing and no approval wait');
  assert.equal(await host.close(), undefined);
});

test('a deadline close closes the request gate and the effect gate before discovery is signed again', async (t) => {
  const f = await spiedHostFixture(t), gate = createHostEffectGate(() => false), signed = deferred();
  const phases = createHostPhases({ dataDirectory: f.dataDirectory, gate, writers: createOwnedWork() });
  phases.own(createHostOwnership(await acquireSellerStateLock(f.dataDirectory)));
  let requestGate = 'open', signing = 0;
  const host = phases.serve({ markDraining: () => { signing += 1; return signed.promise; }, endApprovalWaits: () => {}, endUnstarted: () => {}, endIdle: () => {},
    servingWindow: async () => {}, setClosingGate: () => { requestGate = 'closed'; }, stopSweep: () => {}, stopAccepting: async () => {}, backgroundWork: async () => {} });
  const closing = host.close({ deadlineMs: 5000 });
  assert.equal(requestGate, 'closed', 'the request gate closed inside the call, before anything was awaited');
  assert.throws(() => gate.assertLocalEffectAdmission(), hostClosed, 'the effect gate closed inside the call, before anything was awaited');
  await until(() => signing === 1);
  assert.equal(await settlesWithin(closing, 50), false, 'the close waits while discovery is signed again');
  assert.equal(await gate.stopCheck(), true, 'the effect gate stays closed meanwhile');
  signed.resolve();
  assert.deepEqual(await closing, { settled: true });
});

test('a failed approver release is retried for the same held attempt and leaves exactly one terminal record', async (t) => {
  const a = await approverHost(t);
  assert.equal((await a.approve.decide(vetRequest())).outcome, 'held');
  const restore = failingAppend(t);
  const outcome = await a.host.close({ deadlineMs: 60_000 });
  restore();
  assert.equal(outcome.settled, false, 'close is unsettled');
  assert.equal(outcome.cause?.code, 'EIO', "with the release's own error");
  assert.equal((await a.openAttempts()).length, 1, 'the attempt is still held');
  assert.ok(lockPresent(a.f.dataDirectory), 'and the lock is kept');
  assert.ok(lockedOut(await failureOf(a.f.start())), 'a second start is refused');
  await a.approve.stop();
  assert.equal((await a.openAttempts()).length, 0, 'the retried stop releases it');
  assert.deepEqual(await a.attemptReasons(), ['operator-released'], 'with exactly one terminal record for the attempt');
  const lines = (await readFile(a.evidencePath, 'utf8')).split('\n').length;
  await a.approve.stop();
  assert.equal((await readFile(a.evidencePath, 'utf8')).split('\n').length, lines, 'a further stop writes nothing');
});

test('a reservation settled after the approvers stopped is still recorded, and a release that fails leaves close unsettled with the attempt held and the lock kept', async (t) => {
  const paid = await approverHost(t, paidPurchase), request = payDem();
  assert.equal(await paid.approve.prepare(request), true, 'a sign line is open');
  assert.deepEqual(await paid.host.close({ deadlineMs: 60_000 }), { settled: true });
  assert.equal((await paid.openSignRows()).length, 1, 'the approvers stopped with the sign line still open');
  await paid.approve.settle(request, 'spent');
  assert.equal((await paid.openSignRows()).length, 0, 'the settlement after the stop is recorded');
  assert.equal((await paid.ledger()).rows.find((row) => row.signAuthorized).outcome, 'spent');
  // A release that fails at close leaves it unsettled with the attempt held and the lock kept; a later settlement still ends the attempt.
  const held = await approverHost(t), heldRequest = vetRequest();
  assert.equal((await held.approve.decide(heldRequest)).outcome, 'held');
  const restore = failingAppend(t);
  const outcome = await held.host.close({ deadlineMs: 60_000 });
  restore();
  assert.deepEqual([outcome.settled, outcome.cause?.code], [false, 'EIO']);
  assert.equal((await held.openAttempts()).length, 1, 'the attempt stays held');
  assert.ok(lockPresent(held.f.dataDirectory), 'and the lock is kept');
  await held.approve.settle(heldRequest, 'released');
  assert.equal((await held.openAttempts()).length, 0, 'a late settlement ends it');
});

// Startup abort: the caller's `signal` cancels a start in progress, within `abortDeadlineMs`.
const ABORT_DEADLINE_MS = 60_000;
const STARTUP_STEPS = ['lock', 'factory', 'stages', 'format', 'finalize', 'afterFinalize', 'resume-proofs', 'agent', 'reconciliation', 'sweep', 'beforeListen', 'directory-sync', 'listen'];
const abortedBy = (reason) => (error) => error?.code === 'host_start_aborted' && error.cause === reason;

/** Records the listeners added to and removed from `signal` alone: `added()` counts the additions, `live()` those still on it. */
function callerListeners(t, signal) {
  const live = new Set();
  let additions = 0;
  t.mock.method(AbortSignal.prototype, 'addEventListener', function add(type, listener, options) {
    if (this === signal) { additions++; live.add(listener); }
    return EventTarget.prototype.addEventListener.call(this, type, listener, options);
  });
  t.mock.method(AbortSignal.prototype, 'removeEventListener', function remove(type, listener, options) {
    if (this === signal) live.delete(listener);
    return EventTarget.prototype.removeEventListener.call(this, type, listener, options);
  });
  return { added: () => additions, live: () => live.size };
}

/**
 * Holds the first startup step named `name`: `reached` resolves once it started, and the host sees its result only after `go.resolve()`.
 * At afterFinalize and beforeListen nothing is held here: the test's hook resolves `reached` and waits for `go` itself.
 */
function holdFirstStep(name) {
  const reached = deferred(), go = deferred();
  let holding = name !== 'afterFinalize' && name !== 'beforeListen';
  faults.holdStep = (step) => {
    if (step !== name || !holding) return undefined;
    holding = false;
    reached.resolve();
    return go.promise;
  };
  return { reached, go };
}

/**
 * Starts a spied host with a startup abort signal and a registered stop that holds cleanup until `stop.resolve()`. Its server's listen
 * waits until `abort()`, which aborts the start, lets the server listen and resolves once it does.
 */
async function lateListenStart(t) {
  const f = await spiedHostFixture(t), controller = new AbortController(), listening = deferred(), stop = deferred(), listenStep = deferred();
  faults.holdListen = listening.promise;
  faults.holdStep = (name) => { if (name === 'listen') listenStep.resolve(); };
  const build = (lease, members) => { lease.register(() => {}, undefined, { stop: () => stop.promise }); return members; };
  const starting = failureOf(f.start(build, { signal: controller.signal, abortDeadlineMs: ABORT_DEADLINE_MS }));
  await listenStep.promise;
  const server = records.servers.at(-1);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const abort = async () => {
    const listened = once(server, 'listening');
    controller.abort();
    listening.resolve();
    await listened;
  };
  return { f, server, starting, stop, abort };
}

/** Sends one complete request on a new connection to `server` and resolves the raw reply once the server closed the connection. */
async function rawReply(server) {
  const socket = connect({ host: '127.0.0.1', port: server.address().port });
  let text = '';
  socket.setEncoding('utf8').on('data', (chunk) => { text += chunk; });
  socket.write(getRequest('/health'));
  await once(socket, 'close');
  return text;
}
const BARE_503 = /^HTTP\/1\.1 503 /;

test('an abort during each awaited startup stage closes the gate at once, waits for the factory, afterFinalize and listen to settle, closes what is open in reverse order, releases the lock last, rejects host_start_aborted and leaves no listener, timer or signal listener', async (t) => {
  for (const name of STARTUP_STEPS) {
    const f = await spiedHostFixture(t), port = ownedPort(), controller = new AbortController(), reason = new Error(`TEST abort at ${name}`);
    const counts = { stops: 0, lateStops: 0, hookClosers: 0 }, lateStop = deferred();
    const { reached, go } = holdFirstStep(name);
    // At afterFinalize the hook itself is still running at the abort, and registers a resource once it goes on.
    const hook = async (input, session) => { reached.resolve(); await go.promise; input.lease.register(() => {}); return session; };
    // At beforeListen the host awaits the start's own hook, which registers a closer once it goes on.
    const beforeListen = async ({ register }) => { reached.resolve(); await go.promise; register(() => { counts.hookClosers++; }); };
    const build = (lease, members) => {
      lease.register(() => {}, undefined, { stop: () => { counts.stops++; } });
      const result = { ...members, walletSession: port.walletSession };
      return name === 'afterFinalize' ? withHook({ hook })(lease, result) : result;
    };
    const listeners = callerListeners(t, controller.signal), handlesBefore = hostHandles();
    const starting = failureOf(f.start(build, { signal: controller.signal, abortDeadlineMs: ABORT_DEADLINE_MS, ...(name === 'beforeListen' ? { beforeListen } : {}) }));
    await reached.promise;
    controller.abort(reason);
    const lease = records.hostLeases.at(-1);
    if (name !== 'lock') {
      assert.deepEqual([lease.signal.aborted, lease.manualApprovalSignal.aborted], [true, true], `${name}: both lease signals abort at once`);
      assert.throws(() => lease.assertLocalEffectAdmission(), hostClosed, `${name}: the gate closed at once`);
      lease.register(() => {}, undefined, { stop: () => { counts.lateStops++; return lateStop.promise; } });
    }
    if (name === 'lock') await flush(); else await until(() => counts.stops > 0 && counts.lateStops > 0);
    assert.deepEqual([counts.stops, counts.lateStops, closes()], name === 'lock' ? [0, 0, []] : [1, 1, []], `${name}: each stop ran once before any closer`);
    go.resolve();
    await flush();
    if (name !== 'lock') assert.ok(lockPresent(f.dataDirectory) && !events.includes('release:state-lock'), `${name}: a pending stop holds the lock`);
    lateStop.resolve();
    assert.ok(abortedBy(reason)(await starting), `${name}: host_start_aborted with the signal's reason`);
    assert.equal(records.steps.at(-1), name, `${name}: no later stage started`);
    assertReleasedInReverse(name);
    if (name === 'afterFinalize') assert.ok(before('close:lease:4', 'close:wallet-session'), 'the hook\'s late registration closed before the wallet session');
    if (name === 'beforeListen') assert.equal(counts.hookClosers, 1, 'the start\'s hook registered a closer after the abort, and it was closed');
    assert.deepEqual([lockPresent(f.dataDirectory), port.closes > 0, f.counts.factory], [false, name !== 'lock', name === 'lock' ? 0 : 1], `${name}: lock released, late port closed`);
    assert.deepEqual([listeners.added(), listeners.live()], [1, 0], `${name}: the caller's abort listener was removed`);
    assert.deepEqual(await handlesLeftSince(handlesBefore), [], `${name}: no server, socket or timer is left`);
    t.mock.restoreAll();
  }

  // Unsettled at the deadline or in cleanup: the lock is kept and `pending` ends in state-lock once the lock was taken.
  const unsettledRows = [
    { label: 'afterFinalize still running at the deadline', step: 'afterFinalize', pending: ['afterFinalize', 'state-lock'], deadline: true },
    { label: 'a stop that rejects', step: 'format', pending: ['stop', 'state-lock'], stopFails: true },
    { label: 'an adopted store closer that throws', step: 'agent', pending: ['store', 'state-lock'], storeFails: true },
    { label: 'a lock not yet delivered at the deadline', step: 'lock', pending: ['lock'], deadline: true },
  ];
  for (const row of unsettledRows) {
    const f = await spiedHostFixture(t), controller = new AbortController(), reason = new Error(`TEST abort: ${row.label}`), failure = new Error(`TEST cleanup: ${row.label}`);
    const { reached, go } = holdFirstStep(row.step);
    if (row.storeFails) faults.storeClose = failure;
    const build = (lease, members) => {
      if (row.stopFails) lease.register(() => {}, undefined, { stop: async () => { throw failure; } });
      return row.step === 'afterFinalize' ? withHook({ hook: () => { reached.resolve(); return new Promise(() => {}); } })(lease, members) : members;
    };
    const starting = failureOf(f.start(build, { signal: controller.signal, abortDeadlineMs: ABORT_DEADLINE_MS }));
    await reached.promise;
    if (row.deadline) t.mock.timers.enable({ apis: ['setTimeout'] });
    controller.abort(reason);
    await flush();
    if (row.deadline) t.mock.timers.tick(ABORT_DEADLINE_MS); else go.resolve();
    const unsettled = await starting;
    if (row.deadline) t.mock.timers.reset();
    assert.deepEqual([unsettled?.code, abortedBy(reason)(unsettled?.cause), unsettled?.pending], ['host_start_unsettled', true, row.pending], row.label);
    if (!row.deadline) assert.deepEqual(unsettled.errors, [failure], `${row.label}: the cleanup failure`);
    assert.ok(lockPresent(f.dataDirectory) && !events.includes('release:state-lock'), `${row.label}: the lock is kept`);
    assert.ok(lockedOut(await failureOf(f.start())), `${row.label}: a second start is refused`);
    go.resolve();
  }

  // An abort queued as the listen resolves: cleanup answers instead of a running host.
  const f = await spiedHostFixture(t), controller = new AbortController(), reason = new Error('TEST abort as listen resolves');
  faults.afterStep = (name) => { if (name === 'listen') controller.abort(reason); };
  assert.ok(abortedBy(reason)(await failureOf(f.start(undefined, { signal: controller.signal, abortDeadlineMs: ABORT_DEADLINE_MS }))), 'host_start_aborted, never a running host');
  assertReleasedInReverse('an abort as listen resolves');
  assert.equal(records.servers.at(-1).listening, false, 'its server is closed');

  // A refused lock without an abort also removes the caller's listener.
  const g = await spiedHostFixture(t), running = await g.start(), other = new AbortController(), listeners = callerListeners(t, other.signal);
  await assert.rejects(g.start(undefined, { signal: other.signal, abortDeadlineMs: ABORT_DEADLINE_MS }), lockedOut);
  assert.deepEqual([listeners.added(), listeners.live()], [1, 0], 'the refused start removed its listener');
  t.mock.restoreAll();
  await running.close();
});

test('an awaited factory or agent that ignores cancellation and opens a resource late is still owned: before the deadline startup waits for it and closes it before the lock; at the deadline startup rejects host_start_unsettled with the lock kept, a second start refuses throughout, and after the child process ends the next start takes over on proof while the old continuation can no longer act', async (t) => {
  for (const late of ['factory', 'agent']) {
    const f = await spiedHostFixture(t), port = ownedPort(), controller = new AbortController();
    // The agent's result is held at its step; the factory holds itself.
    const { reached, go } = late === 'agent' ? holdFirstStep('agent') : { reached: deferred(), go: deferred() };
    const build = async (lease, members) => {
      if (late === 'factory') { reached.resolve(); await go.promise; lease.register(() => {}); }
      return { ...members, walletSession: port.walletSession };
    };
    const starting = failureOf(f.start(build, { signal: controller.signal, abortDeadlineMs: ABORT_DEADLINE_MS }));
    await reached.promise;
    controller.abort();
    await flush();
    assert.deepEqual([closes(), lockPresent(f.dataDirectory)], [[], true], `${late}: nothing closes and the lock stays while it runs`);
    go.resolve();
    assert.equal((await starting)?.code, 'host_start_aborted', late);
    assert.ok(adoptions().includes(late === 'factory' ? 'lease:2' : 'agent'), `${late}: its late resource was adopted`);
    assertReleasedInReverse(late);
    assert.deepEqual([port.closes, lockPresent(f.dataDirectory)], [1, false], `${late}: the late port closed once, before the lock was released`);
  }

  const directory = await privateDirectory(t, 'abort-unsettled'), signals = await privateDirectory(t, 'abort-unsettled-signal'), go = join(signals, 'go');
  const holder = hostChild(t, 'abort-unsettled', directory, go), ended = await holder.next('unsettled');
  assert.deepEqual([ended.code, ended.causeCode, ended.pending, ended.lockPresent], ['host_start_unsettled', 'host_start_aborted', ['factory', 'state-lock'], true],
    'the start is unsettled at its deadline with the factory pending and the lock kept');
  const f = await contextHostFixture(t);
  await assert.rejects(f.start({ dataDirectory: directory }), lockedOut, 'a live holder keeps the lock');
  await holder.kill();
  // The factory the dead process was waiting for is released; it can no longer write.
  writeFileSync(go, '');
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(existsSync(join(directory, 'TEST-late-write')), false, 'the old factory wrote nothing after its process ended');
  const host = await f.start({ dataDirectory: directory });
  assert.equal(existsSync(join(directory, 'TEST-late-write')), false, 'and nothing wrote after the takeover');
  await host.close();
  assert.equal(lockPresent(directory), false);
});

test('a listen that completes after the abort never serves, and its server is closed before the lock is released', async (t) => {
  const l = await lateListenStart(t);
  await l.abort();
  assert.match(await rawReply(l.server), BARE_503, 'the late port answers a bare 503');
  assert.ok(lockPresent(l.f.dataDirectory), 'the lock is held while cleanup waits');
  l.stop.resolve();
  assert.equal((await l.starting)?.code, 'host_start_aborted');
  assert.ok(before('close:listener', 'release:state-lock'), 'the server closed before the lock was released');
  assert.equal(l.server.listening, false);

  // A writer that ignores cancellation past the deadline: the start is unsettled, and the lock and the server stay, refusing every request.
  const u = await lateListenStart(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await u.abort();
  await flush();
  t.mock.timers.tick(ABORT_DEADLINE_MS);
  const unsettled = await u.starting;
  t.mock.timers.reset();
  assert.deepEqual([unsettled?.code, unsettled?.pending], ['host_start_unsettled', ['stop', 'state-lock']]);
  assert.deepEqual([lockPresent(u.f.dataDirectory), u.server.listening, events.includes('release:state-lock')], [true, true, false], 'the lock and the server are kept');
  assert.match(await rawReply(u.server), BARE_503, 'the kept server still answers a bare 503');
});

test('each inbound state a startup abort can meet on a late listener ends or is refused: a connection that sent no bytes and one with an incomplete header end at cleanup, a complete request gets a bare 503, and the listener then the lock are released before the abort deadline', async (t) => {
  const l = await lateListenStart(t);
  await l.abort();
  const silent = await openOn(l.server, ''), partial = await openOn(l.server, 'GET /partial HTTP/1.1\r\nHost: 127.0.0.1\r\n');
  assert.match(await rawReply(l.server), BARE_503, 'a complete request reaches no handler');
  await flush();
  assert.deepEqual([silent.isClosed(), partial.isClosed()], [false, false], 'the other two stay open until cleanup');
  l.stop.resolve();
  assert.equal((await l.starting)?.code, 'host_start_aborted', 'cleanup settled before the deadline');
  await Promise.all([silent.closed, partial.closed]);
  assert.ok(before('close:listener', 'release:state-lock'), 'the listener closed, then the lock was released');
});

test('startSellerHost admits signal with abortDeadlineMs, and refuses either one alone or malformed with a TypeError before the lock', async (t) => {
  const f = await spiedHostFixture(t), options = f.optionsFor(), signal = new AbortController().signal, locksBefore = records.locks.length;
  assert.deepEqual(admitStartOptions({ ...options, signal, abortDeadlineMs: 1000 }), { ...options, signal, abortDeadlineMs: 1000, beforeListen: undefined });
  assert.deepEqual(admitStartOptions(options), { ...options, signal: undefined, abortDeadlineMs: undefined, beforeListen: undefined }, 'both are optional');
  const keyOption = { encryptionKey: new Uint8Array(32).fill(7) };
  const admittedWithKey = admitStartOptions({ ...options, delegatedSessions: keyOption });
  assert.deepEqual([Object.hasOwn(admittedWithKey, 'delegatedSessions'), Object.values(admittedWithKey).includes(keyOption)], [false, false], 'the admission result never carries the key option');
  const deadlineInvalid = { name: 'TypeError', message: 'abortDeadlineMs must be a positive integer number of milliseconds' };
  const refusals = [
    ['a signal alone', { signal }, deadlineInvalid],
    ['a deadline alone', { abortDeadlineMs: 1000 }, { name: 'TypeError', message: 'abortDeadlineMs is taken only with signal' }],
    ['a signal that is not an AbortSignal', { signal: {}, abortDeadlineMs: 1000 }, { name: 'TypeError', message: 'signal must be an AbortSignal' }],
    ...MALFORMED_DEADLINES.map((abortDeadlineMs) => [`the deadline ${String(abortDeadlineMs)}`, { signal, abortDeadlineMs }, deadlineInvalid]),
  ];
  for (const [label, extra, refused] of refusals) await assert.rejects(startSellerHost({ ...options, ...extra }), refused, label);
  await assert.rejects(startSellerHost({ ...options, TEST_unknown: true }), (error) => error.code === 'host_capability_factory_required'
    && error.message.startsWith('host_capability_factory_required: startSellerHost takes { dataDirectory, buildCapabilities, signal?, abortDeadlineMs?, beforeListen?, delegatedSessions? }'), 'an unknown key');
  const reason = new Error('TEST aborted before the start');
  await assert.rejects(startSellerHost({ ...options, signal: AbortSignal.abort(reason), abortDeadlineMs: 1000 }), abortedBy(reason), 'an aborted signal');
  assert.deepEqual([records.locks.length - locksBefore, f.counts.factory, readdirSync(f.dataDirectory)], [0, 0, []], 'no lock, no factory and no file');
});

test('ordinary startup failure through the step wrapper waits for registered stops before release', async (t) => {
  const abort = { signal: new AbortController().signal, abortDeadlineMs: ABORT_DEADLINE_MS };
  const f = await spiedHostFixture(t), taken = createServer(), stopping = deferred(), called = deferred();
  taken.listen({ host: '127.0.0.1', port: 0 });
  await once(taken, 'listening');
  t.after(() => taken.close());
  let stops = 0;
  const registerStop = (stop) => (lease) => lease.register(() => {}, undefined, { stop });
  const starting = failureOf(f.start((lease, members) => {
    registerStop(() => { stops += 1; called.resolve(); return stopping.promise; })(lease);
    return { ...members, listener: proxyListener({ port: taken.address().port }) };
  }, abort));
  await called.promise;
  await flush();
  assert.deepEqual([records.steps.at(-1), stops, closes(), lockPresent(f.dataDirectory)], ['listen', 1, [], true], 'a pending stop holds every closer and the lock');
  stopping.resolve();
  assert.equal((await starting)?.code, 'listener_unavailable', 'the startup error, unchanged');
  assertReleasedInReverse('a stop that resolved');

  // A stop that rejects, after a failure at the agent step: the stores and the lock stay.
  const g = await spiedHostFixture(t), stopFailure = new Error('TEST stop failed'), incomplete = { ...g.native };
  delete incomplete.readRetained;
  const unsettled = await failureOf(g.start((lease, members) => {
    registerStop(async () => { throw stopFailure; })(lease);
    return { ...members, artifactAnchor: incomplete };
  }, abort));
  assert.deepEqual([unsettled?.code, unsettled?.pending, unsettled?.errors, records.steps.at(-1)], ['host_start_unsettled', ['stop', 'state-lock'], [stopFailure], 'agent']);
  assert.deepEqual([closes(), lockPresent(g.dataDirectory)], [[], true], 'a stop that failed leaves every store open and keeps the lock');
  assert.ok(lockedOut(await failureOf(g.start())), 'a second start is refused');
});

test('a successful start removes its caller abort listener before the running host is returned', async (t) => {
  const controller = new AbortController(), listeners = callerListeners(t, controller.signal);
  const d = await directCallerHost(t, { signal: controller.signal, abortDeadlineMs: ABORT_DEADLINE_MS });
  assert.deepEqual([listeners.added(), listeners.live()], [1, 0], 'the start added one listener and removed it before it returned');
  t.mock.restoreAll();
  controller.abort();
  assert.equal(d.host.phase(), 'running', 'a later abort changes no phase');
  await d.runPass(d.op('after-abort', { kind: 'seller-create' }), d.e.sign(), d.e.send());
  assert.deepEqual([d.e.counts.signer, d.e.counts.transport], [1, 1], 'the gate still admits a factory-built pass, which signs and sends');
  assert.equal(await d.host.close(), undefined);
});
