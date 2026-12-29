// Seller process control: the handoff to the retained-Listing fixture chain, the owned installed-child preparation and its HTTPS
// relay, the production Host-aware readiness adapter, and every refusal and cleanup path of startSellerProcess. The installed
// child uses purchaseWorld with current signed evidence and no test preload; startWorld is checked separately by the handoff test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, fstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { get as httpsGet } from 'node:https';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { canonicalize, ed25519Verify, publicKeyFromRaw, sha256Hex } from '@kynesyslabs/dacs';
import { startWorld } from '../../packages/dacs-seller/test/helpers/cli-start-world.mjs';
import { purchaseWorld } from '../../packages/dacs-seller/test/helpers/cli-start-purchase-world.mjs';
import { readListingPublication } from '../../packages/dacs-seller/src/cli/listing-publication-record.mjs';
import { buildUnsignedIdentityBundle, listingSigningMessage } from '../../packages/dacs-seller/src/dacs/listing.mjs';
import { START_DRAIN_DEADLINE_MS } from '../../packages/dacs-seller/src/cli/start.mjs';
import { fetchSellerReady, startSellerProcess } from '../../scripts/testnet-buy/seller-process.mjs';
import { assertSellerChainHandoff, prepareSellerChild } from './seller-child.mjs';

const CONFIG_MAX_BYTES = 65_536;
const READY_BODY_MAX_BYTES = 1_024;
const STDOUT_LINE_MAX_BYTES = 4_096;
const STDOUT_MAX_BYTES = 65_536;
const STOP_GRACE_MS = START_DRAIN_DEADLINE_MS + 10_000;
const KILL_WAIT_MS = 5_000;
const PUBLIC_ORIGIN = 'https://seller.example.invalid';
const realClock = Object.freeze({ now: () => Date.now(), setTimer: setTimeout, clearTimer: clearTimeout });
const flush = () => new Promise((resolve) => setImmediate(resolve));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; } };

// A private temporary directory removed after the test.
function temporary(t, label) {
  const directory = mkdtempSync(join(tmpdir(), `TEST-${label}-`));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

// An injectable monotonic clock: timers fire only when the test advances it.
function testClock(start = 0) {
  let now = start, nextId = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimer(fire, ms) { const id = ++nextId; timers.set(id, { at: now + ms, fire }); return id; },
    clearTimer(id) { timers.delete(id); },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        const due = [...timers].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (due === undefined) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fire();
      }
      now = target;
    },
  };
}

// A fake Node child with the subset startSellerProcess takes: live async-iterable stdout, a pid, kill(signal) and once('exit').
function fakeChild({ onKill } = {}) {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const child = {
    pid: 900_000 + Math.floor(Math.random() * 10_000), stdout, signals: [], exited: false, exitCode: null, exitSignal: null,
    spawnfile: process.execPath, spawnargs: [], stdin: null,
    kill(signal) { this.signals.push(signal); onKill?.(signal, child); },
    once(event, listener) { emitter.once(event, listener); return this; },
    emitExit(code, signal = null) {
      if (this.exited) return;
      this.exited = true; this.exitCode = code; this.exitSignal = signal;
      emitter.emit('exit', code, signal);
    },
  };
  return child;
}

// A fake child that acknowledges SIGTERM by exiting with `code`, as a well-behaved seller does.
const exitingChild = (options = {}, code = 0) => {
  let child;
  child = fakeChild({ onKill: (signal) => { if (signal === 'SIGTERM') child.emitExit(code, null); }, ...options });
  return child;
};

// Writes `<directory>/seller.json` as `value` (a string is written verbatim).
function writeSellerJson(directory, value) {
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'seller.json'), typeof value === 'string' ? value : `${JSON.stringify(value)}\n`);
}

// A complete-enough seller.json for the pre-spawn config checks.
const sellerConfig = (changes = {}) => ({
  format: 'dacs-seller-config/v1', listener: { mode: 'proxy', host: '127.0.0.1', port: 8080 },
  sellerApproval: { mode: 'policy' }, ...changes,
});

// A startSellerProcess input over `directory`, with counters for calls that must not happen.
function processInput(t, directory, { config = sellerConfig(), spawnImpl, clock = testClock(), fetchImpl } = {}) {
  const sellerDataDir = join(directory, 'seller');
  const stateDir = join(directory, 'state');
  writeSellerJson(sellerDataDir, config);
  mkdirSync(stateDir, { recursive: true });
  const calls = { spawns: 0, fetches: 0 };
  const spawn = spawnImpl ?? (() => { calls.spawns += 1; return exitingChild(); });
  const fetch = fetchImpl ?? (() => { calls.fetches += 1; return Promise.resolve({ status: 503 }); });
  return { input: { sellerDataDir, stateDir, spawnImpl: spawn, clock, fetchImpl: fetch }, calls, sellerDataDir, stateDir };
}

// The rejection carries the settled child outcome beside its primary code.
function assertSettledRefusal(rejection, code) {
  assert.equal(rejection.code, code);
  assert.ok(Object.hasOwn(rejection, 'exitCode'), 'the refusal carries the exit code');
  assert.ok(Object.hasOwn(rejection, 'signal'), 'the refusal carries the signal');
}

// A loopback HTTP stub that answers each request through `handler`; closed after the test.
async function readyStub(t, handler, host = '127.0.0.1') {
  const server = createHttpServer(handler);
  await new Promise((resolve) => server.listen(0, host, resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://${host.includes(':') ? `[${host}]` : host}:${server.address().port}/ready`;
}

// The package root of an installed seller at `preparedBin` (…/node_modules/@kynesyslabs/dacs-seller/bin/dacs-seller.mjs).
const packageRootOf = (preparedBin) => dirname(dirname(preparedBin));

function assertChildPublication(requests, node, stage5) {
  const { nativeAddress, transactionRef: { value: hash } } = stage5.reference;
  const read = requests.find((entry) => entry.method === 'GET' && entry.path === `/storage-program/${nativeAddress}`);
  assert.ok(read !== undefined, 'the child read the retained Listing through the relay');
  assert.equal(read.status, 200);
  const program = JSON.parse(read.response.toString('utf8'));
  assert.equal(canonicalize(program.data), canonicalize(stage5.listing));
  const tx = node.applied.get(hash);
  assert.deepEqual([program.storageAddress, program.owner], [nativeAddress, tx.content.from]);
  assert.equal(tx.content.to, nativeAddress);
  assert.equal(tx.content.data[0], 'storageProgram');
  assert.equal(canonicalize(tx.content.data[1].data), canonicalize(stage5.listing));
  const receipt = requests.find((entry) => {
    if (entry.method !== 'POST' || entry.path !== '/') return false;
    const request = JSON.parse(entry.body);
    return request.method === 'nodeCall' && request.params?.[0]?.message === 'getTxByHash'
      && request.params[0].data?.hash === hash;
  });
  assert.ok(receipt !== undefined, 'the child read the CREATE receipt through the relay');
  assert.equal(receipt.status, 200);
  const result = JSON.parse(receipt.response.toString('utf8'));
  assert.equal(result.result, 200);
  assert.equal(result.response.hash, hash);
  assert.equal(result.response.status, 'confirmed');
  assert.equal(result.response.content.to, nativeAddress);
}

test('before installed-copy preparation or spawn, the fixture handoff exposes the same node instance promised by the predecessor with `fetch` and `applied`; a separate validated publication read supplies stage 5 with the exact retained reference, matching applied storage CREATE and a fresh receipt from that node; deleting or changing any one member fails this handoff test', async (t) => {
  let fixture;
  const world = await startWorld(t, { node: { observe: (observed) => { fixture = observed; } } });
  const stage5 = await assertSellerChainHandoff(world, fixture.node);

  assert.equal(world.node, fixture.node, 'the world hands back the fixture node instance itself');
  assert.equal(typeof world.node.fetch, 'function');
  assert.ok(world.node.applied instanceof Map);
  assert.equal(stage5.stage, 5);
  assert.ok(stage5.reference.transactionRef.value.length === 64, 'the retained reference names a transaction hash');
  assert.equal(stage5.reference.transactionRef.value, stage5.reference.transactionRef.value.toLowerCase());
  const tx = world.node.applied.get(stage5.reference.transactionRef.value);
  assert.equal(tx.content.to, stage5.reference.nativeAddress);
  assert.equal(tx.content.data[0], 'storageProgram');

  const program = await (await world.node.fetch(new URL(`/storage-program/${stage5.reference.nativeAddress}`, world.endpoint).href,
    { method: 'GET' })).json();
  assert.equal(canonicalize(program.data), canonicalize(stage5.listing), 'the node returns the exact retained Listing bytes');
  assert.deepEqual([program.storageAddress, program.owner], [stage5.reference.nativeAddress, tx.content.from]);
  const receipt = await (await world.node.fetch(world.endpoint, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'nodeCall', params: [{ message: 'getTxByHash', data: { hash: stage5.reference.transactionRef.value } }] }) })).json();
  assert.equal(receipt.result, 200);
  assert.equal(receipt.response.status, 'confirmed');

  // Any one member changed or deleted makes the handoff fail before a copy is prepared or a child is spawned.
  const node = world.node, hash = stage5.reference.transactionRef.value;
  const copy = { ...node };
  await assert.rejects(assertSellerChainHandoff({ ...world, node: copy }, node), 'a copied node fails the identity check');
  const noFetch = { ...node, fetch: undefined };
  await assert.rejects(assertSellerChainHandoff({ ...world, node: noFetch }, noFetch));
  const noApplied = { ...node, applied: new Map() };
  await assert.rejects(assertSellerChainHandoff({ ...world, node: noApplied }, noApplied));
  const changedTx = structuredClone(node.applied.get(hash));
  changedTx.content.to = `stor-${'0'.repeat(40)}`;
  const changedApplied = new Map(node.applied); changedApplied.set(hash, changedTx);
  const changedCreate = { ...node, applied: changedApplied };
  await assert.rejects(assertSellerChainHandoff({ ...world, node: changedCreate }, changedCreate));
  const answer = node.fetch;
  const changedProgram = { ...node, fetch: async (url, init) => {
    const response = await answer(url, init);
    if (!new URL(url).pathname.startsWith('/storage-program/')) return response;
    const value = await response.clone().json(); value.data = { ...value.data, title: 'changed' };
    return new Response(JSON.stringify(value), { headers: response.headers });
  } };
  await assert.rejects(assertSellerChainHandoff({ ...world, node: changedProgram }, changedProgram));
  await assert.rejects(assertSellerChainHandoff({ ...world, config: { ...world.config, listing: { ...world.config.listing, listingId: 'TEST-other-listing' } } }, node));
});

test('the owned `prepareSellerChild` helper uses the prepared installed consumer and the purchaseWorld retained-Listing fixture chain; the real child makes a fresh Listing read through the HTTPS relay\'s storage-program GET against that same chain before readiness; the recorded native address, exact Listing bytes, applied CREATE and receipt match the stage-5 reference; the copy has fixture-signed deployment and rail records, matching pins and fixture CA; its `childEnv.NODE_OPTIONS` has no `--import`, and the copy\'s guard source holds the shipped `testnet-tp1` line; the child exposes live async-iterable stdout before exit; the adapter checks exact production executable, argv and stdio, then verifies the running child\'s prepared bin bytes and environment, observes both startup lines while it runs; call `startSellerProcess` without a `fetchImpl`: the production `fetchSellerReady` sends the required public-origin `Host` to loopback `/ready` and returns 200, a plain loopback Host returns 421; an unrelated relay path refuses', { timeout: 900_000 }, async (t) => {
  const world = await purchaseWorld(t);
  const prepared = await prepareSellerChild(t, world);
  const stages = await readListingPublication(world.dataDirectory, world.config.listing.listingId);
  const stage5 = stages.at(-1);
  assert.equal(stage5.stage, 5, 'the retained Listing publication is at stage 5');

  const packageRoot = packageRootOf(prepared.preparedBin), records = join(packageRoot, 'vectors', 'testnet-records');
  const composition = readFileSync(join(packageRoot, 'src/cli/seller-composition.mjs'), 'utf8');
  const qualification = readFileSync(join(packageRoot, 'src/devnet-demo/deployment-qualification.mjs'), 'utf8');
  const rail = readFileSync(join(records, 'rail-record.json'));
  const steward = JSON.parse(readFileSync(join(records, 'steward-public-key.json'), 'utf8'));
  const deployment = readFileSync(join(records, 'deployment-record.json'));
  const deployer = JSON.parse(readFileSync(join(records, 'deployer-public-key.json'), 'utf8'));
  assert.match(composition, new RegExp(`PINNED_RAIL_SHA256 = '${sha256Hex(rail)}'`));
  assert.match(composition, new RegExp(`PINNED_STEWARD_PUBLIC_KEY = '${steward.stewardPublicKey}'`));
  assert.match(qualification, new RegExp(`PINNED_DEPLOYMENT_SHA256 = '${sha256Hex(deployment)}'`));
  assert.match(qualification, new RegExp(`PINNED_DEPLOYER_PUBLIC_KEY = '${deployer}'`));
  assert.match(readFileSync(join(packageRoot, 'src/kit-operation-guard.mjs'), 'utf8'), /export const KIT_OPERATION_GUARD = 'testnet-tp1';/);
  assert.match(readFileSync(prepared.childEnv.NODE_EXTRA_CA_CERTS, 'utf8'), /BEGIN CERTIFICATE/);
  assert.ok(!/--import(?:=|\s)/.test(prepared.childEnv.NODE_OPTIONS ?? ''), 'the child environment carries no import preload');

  prepared.spawnImpl.onSpawn = (child) => {
    assert.equal(child.spawnfile, process.execPath);
    assert.deepEqual(child.spawnargs, [process.execPath, prepared.preparedBin, 'start', '--data-dir', world.dataDirectory]);
    assert.equal(sha256Hex(readFileSync(child.spawnargs[1])), prepared.spawnImpl.preparedDigest, 'the running file is the prepared bin');
    assert.ok(!prepared.preparedBin.startsWith(world.dataDirectory));
    assert.ok(!/--import(?:=|\s)/.test(prepared.childEnv.NODE_OPTIONS ?? ''));
  };

  const stateDir = join(world.dataDirectory, '..', 'seller-run');
  mkdirSync(stateDir);
  const seller = await startSellerProcess({ sellerDataDir: world.dataDirectory, stateDir, spawnImpl: prepared.spawnImpl, clock: realClock });
  try {
    const child = prepared.spawnImpl.lastChild;
    assert.ok(child !== undefined && alive(child.pid), 'the child runs while both startup lines are observed');
    assert.equal(seller.publicOrigin, PUBLIC_ORIGIN);

    assertChildPublication(prepared.fixtureNode.requests, world.node, stage5);

    const readyUrl = new URL('/ready', seller.listening).href;
    const ready = await fetchSellerReady(readyUrl, { method: 'GET', headers: { host: new URL(PUBLIC_ORIGIN).host }, redirect: 'error' });
    assert.equal(ready.status, 200);
    const plainHost = await fetchSellerReady(readyUrl, { method: 'GET', headers: { host: new URL(seller.listening).host }, redirect: 'error' });
    assert.equal(plainHost.status, 421);
    const unrelated = await new Promise((resolve, reject) => {
      httpsGet(new URL('/unrelated', prepared.fixtureNode.endpoint), { ca: readFileSync(prepared.childEnv.NODE_EXTRA_CA_CERTS, 'utf8'),
        rejectUnauthorized: true }, (response) => { response.resume(); resolve(response.statusCode); }).on('error', reject);
    });
    assert.equal(unrelated, 404);
  } finally {
    const stopped = await seller.stop();
    assert.equal(typeof stopped.exitCode, 'number');
    await prepared.dispose();
  }
});

test('installed-child fixture evidence uses the current window and retains a matching Listing CREATE', async (t) => {
  const world = await purchaseWorld(t);
  const node = world.node;
  const original = await assertSellerChainHandoff(world, node);
  const before = Date.now();
  const prepared = await prepareSellerChild(t, world);
  const after = Date.now();
  const current = await assertSellerChainHandoff(world, node);
  assert.ok(current.listing.validity.notBefore <= before);
  assert.ok(current.listing.validity.notAfter > after, 'the Listing is current without changing the child clock');
  assert.ok(current.listing.seller.identity.presentedAt >= before - 60_000);
  assert.notEqual(current.reference.transactionRef.value, original.reference.transactionRef.value);
  const tx = node.applied.get(current.reference.transactionRef.value);
  assert.equal(canonicalize(tx.content.data[1].data), canonicalize(current.listing));
  assert.equal(tx.hash, sha256Hex(JSON.stringify(tx.content)));
  const key = publicKeyFromRaw(Buffer.from(world.signer.address.slice(2), 'hex'));
  assert.ok(ed25519Verify(Buffer.from(tx.hash), Buffer.from(tx.signature.data.slice(2), 'hex'), key));
  const draft = structuredClone(current.listing);
  delete draft.signature;
  assert.ok(ed25519Verify(Buffer.from(listingSigningMessage(draft)), Buffer.from(current.listing.signature.value, 'base64url'), key));
  const identity = current.listing.seller.identity;
  const unsigned = buildUnsignedIdentityBundle({ address: world.signer.address, presentedAt: identity.presentedAt, sessionNonce: identity.sessionNonce });
  assert.ok(ed25519Verify(Buffer.from(unsigned.message), Buffer.from(identity.presentation.signatures[0].signature, 'base64url'), key));
  const deployment = JSON.parse(readFileSync(join(packageRootOf(prepared.preparedBin), 'vectors/testnet-records/deployment-record.json')));
  assert.ok(deployment.payload.observedAt >= before && deployment.payload.observedAt <= after);
});

test('installed-child environment needs no fixture clock preload', async (t) => {
  const prepared = await prepareSellerChild(t, await purchaseWorld(t));
  assert.doesNotMatch(prepared.childEnv.NODE_OPTIONS, /seller-clock-preload|--require/);
  assert.equal(prepared.childEnv.DACS_SELLER_TEST_NOW_MS, undefined);
});

test('installed-child disposal keeps its relay and copy until exit after the kill deadline, sharing concurrent cleanup', async (t) => {
  const prepared = await prepareSellerChild(t, await purchaseWorld(t));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const signals = [];
  let exit;
  prepared.spawnImpl.lastChild = { exitCode: null, signalCode: null, kill: (signal) => signals.push(signal) };
  prepared.spawnImpl.lastExit = new Promise((resolve) => { exit = resolve; });
  const close = t.mock.method(prepared.fixtureNode, 'close');
  let settled = false;
  const disposing = prepared.dispose().then(() => { settled = true; });
  const repeated = prepared.dispose();
  let repeatedSettled = false;
  repeated.then(() => { repeatedSettled = true; });
  try {
    await flush();
    assert.deepEqual(signals, ['SIGTERM']);
    assert.equal(close.mock.callCount(), 0, 'relay stays open while the child can still use it');
    t.mock.timers.tick(10_000);
    await flush();
    assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
    t.mock.timers.tick(10_000);
    await flush();
    assert.equal(settled, false, 'a kill timer is not an exit acknowledgement');
    assert.equal(repeatedSettled, false, 'concurrent cleanup also waits for exit');
    assert.equal(close.mock.callCount(), 0);
    assert.ok(existsSync(prepared.preparedBin), 'the installed copy survives until exit');
  } finally {
    exit();
    await Promise.all([disposing, repeated]);
  }
  assert.equal(close.mock.callCount(), 1);
  assert.equal(existsSync(prepared.preparedBin), false);
  await prepared.dispose();
  assert.equal(close.mock.callCount(), 1);
});

test('installed-child disposal clears its kill timer when graceful exit completes', async (t) => {
  const prepared = await prepareSellerChild(t, await purchaseWorld(t));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const signals = [];
  let exit;
  prepared.spawnImpl.lastExit = new Promise((resolve) => { exit = resolve; });
  prepared.spawnImpl.lastChild = { exitCode: null, signalCode: null, kill: (signal) => { signals.push(signal); exit(); } };
  await prepared.dispose();
  t.mock.timers.tick(20_000);
  assert.deepEqual(signals, ['SIGTERM']);
  assert.equal(existsSync(prepared.preparedBin), false);
});

test('installed-child disposal closes resources without signalling an already exited child', async (t) => {
  const prepared = await prepareSellerChild(t, await purchaseWorld(t));
  const signals = [];
  prepared.spawnImpl.lastChild = { exitCode: 0, signalCode: null, kill: (signal) => signals.push(signal) };
  prepared.spawnImpl.lastExit = Promise.resolve();
  await prepared.dispose();
  assert.deepEqual(signals, []);
  assert.equal(existsSync(prepared.preparedBin), false);
});

test('installed-child disposal closes resources when no child was spawned', async (t) => {
  const prepared = await prepareSellerChild(t, await purchaseWorld(t));
  await prepared.dispose();
  assert.equal(existsSync(prepared.preparedBin), false);
});

test('an explicit manual mode refuses `seller_manual_mode_unsupported` before spawn; TLS listener mode and non-loopback listener each refuse before a readiness request', async (t) => {
  const directory = temporary(t, 'seller-refusals');
  const cases = [
    { config: sellerConfig({ sellerApproval: { mode: 'manual' } }), code: 'seller_manual_mode_unsupported' },
    { config: sellerConfig({ listener: { mode: 'tls', host: '127.0.0.1', port: 8443 } }), code: 'seller_listener_mode_unsupported' },
    { config: sellerConfig({ listener: { mode: 'proxy', host: '0.0.0.0', port: 8080 } }), code: 'seller_listener_not_loopback' },
  ];
  for (const [index, entry] of cases.entries()) {
    const { input, calls } = processInput(t, join(directory, String(index)), { config: entry.config });
    await assert.rejects(startSellerProcess(input), { code: entry.code });
    assert.equal(calls.spawns, 0, 'no child starts');
    assert.equal(calls.fetches, 0, 'no readiness request is made');
  }
});

test('a `seller.json` one byte over `CONFIG_MAX_BYTES` refuses for size before spawn and one at the limit reaches spawn', async (t) => {
  const config = sellerConfig();
  const json = JSON.stringify(config);
  const atLimit = json + ' '.repeat(CONFIG_MAX_BYTES - Buffer.byteLength(json));
  const oversized = `${atLimit} `;
  assert.equal(Buffer.byteLength(atLimit), CONFIG_MAX_BYTES);
  assert.equal(Buffer.byteLength(oversized), CONFIG_MAX_BYTES + 1);
  assert.deepEqual(JSON.parse(oversized), config);

  let spawns = 0;
  const stop = new Error('stop at spawn');
  const { input, calls, sellerDataDir } = processInput(t, temporary(t, 'seller-config-size'), {
    config: oversized,
    spawnImpl: () => { spawns += 1; throw stop; },
  });
  await assert.rejects(startSellerProcess(input), {
    code: 'seller_config_invalid', message: 'seller.json is over its byte limit',
  });
  assert.equal(spawns, 0);
  assert.equal(calls.fetches, 0);

  writeSellerJson(sellerDataDir, atLimit);
  await assert.rejects(startSellerProcess(input), { code: 'seller_start_failed', cause: stop });
  assert.equal(spawns, 1);
  assert.equal(calls.fetches, 0);
});

test('a directory or symlink at `seller.json` refuses before spawn', async (t) => {
  const directory = temporary(t, 'seller-config');
  const nonregular = join(directory, 'nonregular');
  mkdirSync(join(nonregular, 'seller.json'), { recursive: true });
  const symlinked = join(directory, 'symlinked');
  mkdirSync(symlinked, { recursive: true });
  writeFileSync(join(symlinked, 'target.json'), JSON.stringify(sellerConfig()));
  symlinkSync(join(symlinked, 'target.json'), join(symlinked, 'seller.json'));
  for (const [sellerDataDir, label] of [[nonregular, 'directory'], [symlinked, 'symlink']]) {
    const stateDir = join(sellerDataDir, 'state'); mkdirSync(stateDir, { recursive: true });
    let spawns = 0, fetches = 0;
    await assert.rejects(startSellerProcess({ sellerDataDir, stateDir, spawnImpl: () => { spawns += 1; return exitingChild(); },
      clock: testClock(), fetchImpl: () => { fetches += 1; return Promise.resolve({ status: 503 }); } }), { code: 'seller_config_invalid' }, label);
    assert.equal(spawns, 0, `${label}: no child starts`);
    assert.equal(fetches, 0, `${label}: no readiness request is made`);
  }
});

test('`fetchSellerReady` against a loopback stub: a body over 1 KiB, a 3xx answer and a stalled response each refuse without counting as ready; removing the body cap, the redirect refusal or its own 2 s timer makes its case fail', { timeout: 30_000 }, async (t) => {
  const headers = { host: PUBLIC_ORIGIN.slice('https://'.length) };
  const options = { method: 'GET', headers, redirect: 'error' };
  const oversized = await readyStub(t, (_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ pad: 'x'.repeat(READY_BODY_MAX_BYTES) }));
  });
  await assert.rejects(fetchSellerReady(oversized, options), { code: 'seller_not_ready' });

  const redirect = await readyStub(t, (_request, response) => {
    response.writeHead(302, { location: 'https://seller.example.invalid/elsewhere' }).end();
  });
  await assert.rejects(fetchSellerReady(redirect, options), { code: 'seller_not_ready' });

  const stalled = await readyStub(t, (_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.write('{"ready":');
  });
  const startedAt = Date.now();
  await assert.rejects(fetchSellerReady(stalled, options), { code: 'seller_not_ready' });
  assert.ok(Date.now() - startedAt >= 1_900, 'the adapter aborts the attempt on its own 2 s timer');
});

test('a child that exits before both lines refuses `seller_start_failed`; one that never becomes ready refuses `seller_not_ready` at 60 seconds; both reject only after the child has exited and the stderr fd has closed; each `/ready` attempt is bounded to 2 seconds with a 500 ms retry, and removing either timing bound fails its case', { timeout: 60_000 }, async (t) => {
  const earlyDirectory = temporary(t, 'seller-early');
  let earlyFd;
  const early = processInput(t, earlyDirectory, { spawnImpl: (_executable, _argv, options) => {
    earlyFd = options.stdio[2];
    const child = fakeChild({ onKill: (signal) => { if (signal === 'SIGTERM') child.emitExit(0, null); } });
    queueMicrotask(() => { child.emitExit(1, null); child.stdout.end(); });
    return child;
  } });
  const failure = await startSellerProcess(early.input).then(() => null, (error) => error);
  assert.ok(failure !== null);
  assertSettledRefusal(failure, 'seller_start_failed');
  assert.equal(failure.exitCode, 1);
  assert.throws(() => fstatSync(earlyFd), { code: 'EBADF' }, 'the stderr fd is closed before the rejection');

  const clock = testClock();
  const notReady = processInput(t, temporary(t, 'seller-not-ready'), {
    clock,
    spawnImpl: () => {
      const child = fakeChild({ onKill: (signal) => { if (signal === 'SIGTERM') child.emitExit(0, null); } });
      child.stdout.write(`listening: http://127.0.0.1:41234\npublic origin: ${PUBLIC_ORIGIN}\n`);
      return child;
    },
    fetchImpl: (url, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new Error('TEST readiness attempt aborted')), { once: true });
    }),
  });
  let fd;
  const innerSpawn = notReady.input.spawnImpl;
  notReady.input.spawnImpl = (executable, argv, options) => { fd = options.stdio[2]; return innerSpawn(executable, argv, options); };
  const attempts = [];
  const innerFetch = notReady.input.fetchImpl;
  notReady.input.fetchImpl = (url, options) => { attempts.push(clock.now()); return innerFetch(url, options); };
  const settled = startSellerProcess(notReady.input).then(() => null, (error) => error);
  for (let elapsed = 0; elapsed <= 62_500; elapsed += 500) { clock.advance(500); await flush(); }
  const refusal = await settled;
  assert.ok(refusal !== null);
  assertSettledRefusal(refusal, 'seller_not_ready');
  assert.ok(attempts.length >= 20, `the 500 ms retry runs each attempt: ${attempts.length}`);
  assert.equal(attempts[1] - attempts[0], 2_500, 'a 2 s attempt bound then a 500 ms retry');
  assert.throws(() => fstatSync(fd), { code: 'EBADF' });
});

test('no `/ready` attempt starts or runs on after the 60 s start deadline', { timeout: 30_000 }, async (t) => {
  for (const [label, reportedAt, fetchImpl, startsAt] of [
    ['the deadline passes during the retry wait', 59_700, async () => ({ status: 503 }), [59_700]],
    ['the deadline passes during an attempt', 59_000, (_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }), [59_000]],
  ]) {
    const clock = testClock(), attempts = [];
    let child, settledAt;
    const { input } = processInput(t, temporary(t, 'seller-deadline'), {
      clock, spawnImpl: () => { child = exitingChild(); return child; },
      fetchImpl: (...args) => { attempts.push(clock.now()); return fetchImpl(...args); },
    });
    const settled = startSellerProcess(input).then(() => null, (error) => { settledAt = clock.now(); return error; });
    await flush();
    clock.advance(reportedAt);
    child.stdout.write(`listening: http://127.0.0.1:41234\npublic origin: ${PUBLIC_ORIGIN}\n`);
    while (attempts.length === 0) await flush();
    for (let elapsed = 0; elapsed < 5_000; elapsed += 100) { await flush(); clock.advance(100); }
    assertSettledRefusal(await settled, 'seller_not_ready');
    assert.deepEqual(attempts, startsAt, label);
    assert.ok(settledAt <= 60_100, `${label}: refused at ${settledAt}`);
  }
});

test('a silent child that never reports both startup lines refuses `seller_start_failed` at 60 seconds, reaping it and closing the stderr fd; no readiness request is made', { timeout: 30_000 }, async (t) => {
  const clock = testClock();
  let child, fd, fetches = 0;
  const { input } = processInput(t, temporary(t, 'seller-silent'), {
    clock,
    spawnImpl: (_executable, _argv, options) => {
      fd = options.stdio[2];
      child = fakeChild({ onKill: (signal) => { if (signal === 'SIGTERM') { child.emitExit(0, null); child.stdout.end(); } } });
      return child;
    },
    fetchImpl: () => { fetches += 1; return Promise.resolve({ status: 200 }); },
  });
  const settled = startSellerProcess(input).then(() => null, (error) => error);
  await flush();
  clock.advance(61_000);
  await flush();
  assert.deepEqual(child.signals, ['SIGTERM'], 'the startup deadline reaps the child');
  const refusal = await settled;
  assert.ok(refusal !== null);
  assertSettledRefusal(refusal, 'seller_start_failed');
  assert.equal(fetches, 0, 'no readiness request is made');
  assert.equal(child.exited, true);
  assert.throws(() => fstatSync(fd), { code: 'EBADF' }, 'the stderr fd is closed before the rejection');
});

test('two concurrent stops share one termination: one SIGTERM, then one SIGKILL, and the same settled outcome', { timeout: 30_000 }, async (t) => {
  const clock = testClock();
  let child;
  const { input } = processInput(t, temporary(t, 'seller-concurrent-stop'), {
    clock,
    fetchImpl: () => Promise.resolve({ status: 200 }),
    spawnImpl: () => {
      child = fakeChild();
      child.stdout.write(`listening: http://127.0.0.1:41234\npublic origin: ${PUBLIC_ORIGIN}\n`);
      return child;
    },
  });
  const seller = await startSellerProcess(input);
  const first = seller.stop(), second = seller.stop();
  await flush();
  assert.deepEqual(child.signals, ['SIGTERM'], 'only one termination reaches the child');
  clock.advance(STOP_GRACE_MS);
  await flush();
  assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL'], 'only one escalation reaches the child');
  child.emitExit(null, 'SIGKILL');
  const [one, two] = await Promise.all([first, second]);
  assert.deepEqual(one, two);
  assert.deepEqual({ ...one }, { exitCode: null, signal: 'SIGKILL', code: 'seller_stop_timeout' });
});

test('after SIGKILL, stop settles only once the child has exited', { timeout: 30_000 }, async (t) => {
  const clock = testClock();
  let child;
  const { input } = processInput(t, temporary(t, 'seller-settled-stop'), {
    clock,
    fetchImpl: () => Promise.resolve({ status: 200 }),
    spawnImpl: () => {
      child = fakeChild();
      child.stdout.write(`listening: http://127.0.0.1:41234\npublic origin: ${PUBLIC_ORIGIN}\n`);
      return child;
    },
  });
  const seller = await startSellerProcess(input);
  let settled = false;
  const stopping = seller.stop().finally(() => { settled = true; });
  await flush();
  clock.advance(STOP_GRACE_MS);
  await flush();
  assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL']);
  clock.advance(KILL_WAIT_MS);
  await flush();
  assert.equal(settled, false, 'stop waits for the child exit after SIGKILL');
  child.emitExit(null, 'SIGKILL');
  const stopped = await stopping;
  assert.deepEqual({ ...stopped }, { exitCode: null, signal: 'SIGKILL', code: 'seller_stop_timeout' });
});

test('a 204 or 205 readiness answer resolves with that status and no body rather than failing to build the response', { timeout: 30_000 }, async (t) => {
  const options = { method: 'GET', headers: { host: PUBLIC_ORIGIN.slice('https://'.length) }, redirect: 'error' };
  for (const status of [204, 205]) {
    const stub = await readyStub(t, (_request, response) => { response.writeHead(status).end(); });
    const answer = await fetchSellerReady(stub, options);
    assert.equal(answer.status, status);
    assert.equal(await answer.text(), '');
  }
});

// Starts the seller from one stdout chunk holding both startup lines and `trailing` bytes after them.
async function startWithTrailingOutput(t, trailing) {
  const { input } = processInput(t, temporary(t, 'seller-trailing-output'), {
    clock: testClock(),
    fetchImpl: () => Promise.resolve({ status: 200 }),
    spawnImpl: () => {
      const child = exitingChild();
      child.stdout.write(`listening: http://127.0.0.1:41234\npublic origin: ${PUBLIC_ORIGIN}\n${trailing}`);
      return child;
    },
  });
  const seller = await startSellerProcess(input);
  assert.equal(seller.publicOrigin, PUBLIC_ORIGIN);
  const stopped = await seller.stop();
  assert.equal(stopped.exitCode, 0);
}

test('startup lines followed in one stdout chunk by output over the stream bound start the seller; the bytes after the second line are discarded', { timeout: 30_000 }, async (t) => {
  await startWithTrailingOutput(t, 'x'.repeat(STDOUT_MAX_BYTES + 1));
});

test('startup lines followed in one stdout chunk by a line over the line bound start the seller; the bytes after the second line are never line-checked', { timeout: 30_000 }, async (t) => {
  await startWithTrailingOutput(t, 'x'.repeat(STDOUT_LINE_MAX_BYTES + 1));
});

test('a stdout line over 4 KiB or stream over 64 KiB, non-loopback listening URL, or malformed public origin refuses only after child exit and stderr-fd closure, carrying `{ code, exitCode, signal }`; an ignored SIGTERM leads to SIGKILL after `START_DRAIN_DEADLINE_MS + 10_000` and reports `seller_stop_timeout`; stderr stays in a 0600 file and is never printed', { timeout: 60_000 }, async (t) => {
  const stateDirectory = (label) => {
    const sellerDataDir = temporary(t, label), stateDir = join(sellerDataDir, 'state');
    mkdirSync(stateDir);
    writeSellerJson(sellerDataDir, sellerConfig());
    return { sellerDataDir, stateDir };
  };
  async function refusalFor(stdoutText, expectedCode) {
    const { sellerDataDir, stateDir } = stateDirectory('seller-output');
    let child, fd;
    const result = await startSellerProcess({ sellerDataDir, stateDir, clock: realClock,
      spawnImpl: (_executable, _argv, options) => {
        fd = options.stdio[2];
        child = fakeChild({ onKill: (signal) => { if (signal === 'SIGTERM') child.emitExit(0, null); } });
        child.stdout.end(stdoutText);
        return child;
      } }).then(() => null, (error) => error);
    assert.ok(result !== null);
    assertSettledRefusal(result, expectedCode);
    assert.equal(child.exited, true, 'the child has exited before the rejection');
    assert.throws(() => fstatSync(fd), { code: 'EBADF' }, 'the stderr fd is closed before the rejection');
    const log = join(stateDir, 'seller-stderr.log');
    assert.equal(statSync(log).mode & 0o777, 0o600);
    return result;
  }
  await refusalFor(`pad: ${'x'.repeat(STDOUT_LINE_MAX_BYTES)}\n`, 'seller_output_invalid');
  await refusalFor(`${'y'.repeat(4_000)}\n`.repeat(Math.ceil(STDOUT_MAX_BYTES / 4_000) + 1), 'seller_output_invalid');
  await refusalFor(`listening: http://10.1.2.3:8080\npublic origin: ${PUBLIC_ORIGIN}\n`, 'seller_listener_not_loopback');
  await refusalFor('listening: http://127.0.0.1:41234\npublic origin: https://seller.example.invalid/path\n', 'seller_output_invalid');

  const { sellerDataDir, stateDir } = stateDirectory('seller-stop');
  let stubborn;
  const clock = testClock();
  const starting = startSellerProcess({ sellerDataDir, stateDir, clock,
    fetchImpl: () => Promise.resolve({ status: 200 }),
    spawnImpl: () => {
      stubborn = fakeChild({ onKill: (signal) => { if (signal === 'SIGKILL') stubborn.emitExit(null, 'SIGKILL'); } });
      stubborn.stdout.write(`listening: http://127.0.0.1:41234\npublic origin: ${PUBLIC_ORIGIN}\n`);
      return stubborn;
    } });
  const seller = await starting;
  const stopping = seller.stop();
  await flush();
  clock.advance(STOP_GRACE_MS);
  const stopped = await stopping;
  assert.deepEqual(stubborn.signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(stopped.code, 'seller_stop_timeout');
});

for (const host of ['127.0.0.1', '::1']) {
  test(`readiness connects to ${host} and preserves the public authority`, async (t) => {
    const readyUrl = await readyStub(t, (request, response) => {
      assert.equal(request.url, '/ready');
      assert.equal(request.headers.host, 'seller.example.invalid:8443');
      response.end('ready');
    }, host);
    const response = await fetchSellerReady(readyUrl, { headers: { host: 'seller.example.invalid:8443' } });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'ready');
  });

  test(`reported ${host} listener reaches readiness through the production adapter`, async (t) => {
    const readyUrl = await readyStub(t, (request, response) => {
      assert.equal(request.headers.host, 'seller.example.invalid:8443');
      response.end('ready');
    }, host);
    const listening = new URL(readyUrl).origin;
    const child = exitingChild();
    child.stdout.write(`listening: ${listening}\npublic origin: https://seller.example.invalid:8443\n`);
    const { input } = processInput(t, temporary(t, 'loopback'), {
      config: sellerConfig({ listener: { mode: 'proxy', host, port: new URL(readyUrl).port } }),
      spawnImpl: () => child, fetchImpl: fetchSellerReady,
    });
    const seller = await startSellerProcess(input);
    assert.equal(seller.listening, listening);
    await seller.stop();
  });
}

for (const host of ['192.0.2.1', '[2001:db8::1]']) {
  test(`nonloopback ${host} is refused by both URL admission paths`, async (t) => {
    const listening = `http://${host}:8080`;
    await assert.rejects(fetchSellerReady(`${listening}/ready`), { code: 'seller_not_ready' });
    const child = exitingChild();
    child.stdout.write(`listening: ${listening}\npublic origin: ${PUBLIC_ORIGIN}\n`);
    const { input, calls } = processInput(t, temporary(t, 'nonloopback'), { spawnImpl: () => child });
    await assert.rejects(startSellerProcess(input), { code: 'seller_listener_not_loopback' });
    assert.equal(calls.fetches, 0);
  });
}

test('child publication assertions reject each mismatched request, receipt and CREATE field', async (t) => {
  const hash = 'a'.repeat(64), nativeAddress = `stor-${'b'.repeat(40)}`;
  const listing = { title: 'retained listing' };
  const stage5 = { reference: { transactionRef: { value: hash }, nativeAddress }, listing };
  const owner = 'TEST-owner', tx = { content: { from: owner, to: nativeAddress, data: ['storageProgram', { data: listing }] } };
  const request = { method: 'nodeCall', params: [{ message: 'getTxByHash', data: { hash } }] };
  const response = { result: 200, response: { hash, status: 'confirmed', content: tx.content } };
  const requests = [
    { method: 'GET', path: `/storage-program/${nativeAddress}`, status: 200,
      response: JSON.stringify({ storageAddress: nativeAddress, owner, data: listing }) },
    { method: 'POST', path: '/', body: JSON.stringify(request), status: 200, response: JSON.stringify(response) },
  ];
  assertChildPublication(requests, { applied: new Map([[hash, tx]]) }, stage5);
  const cases = {
    'request HTTP method': (r) => { r[1].method = 'GET'; },
    'request path': (r) => { r[1].path = '/other'; },
    'request RPC method': (_r, q) => { q.method = 'other'; },
    'request message': (_r, q) => { q.params[0].message = 'other'; },
    'request hash': (_r, q) => { q.params[0].data.hash = 'c'.repeat(64); },
    'receipt HTTP status': (r) => { r[1].status = 500; },
    'receipt result': (_r, _q, p) => { p.result = 500; },
    'receipt hash': (_r, _q, p) => { p.response.hash = 'c'.repeat(64); },
    'receipt confirmation': (_r, _q, p) => { p.response.status = 'pending'; },
    'receipt destination': (_r, _q, p) => { p.response.content.to = 'other'; },
    'CREATE destination': (_r, _q, _p, create) => { create.content.to = 'other'; },
    'CREATE kind': (_r, _q, _p, create) => { create.content.data[0] = 'other'; },
    'CREATE Listing': (_r, _q, _p, create) => { create.content.data[1].data.title = 'other'; },
    'Listing HTTP status': (r) => { r[0].status = 500; },
    'Listing bytes': (_r, _q, _p, _create, program) => { program.data.title = 'other'; },
    'Listing address': (_r, _q, _p, _create, program) => { program.storageAddress = 'other'; },
    'Listing owner': (_r, _q, _p, _create, program) => { program.owner = 'other'; },
  };
  for (const [label, change] of Object.entries(cases)) await t.test(label, () => {
    const r = structuredClone(requests), q = structuredClone(request), p = structuredClone(response);
    const create = structuredClone(tx), program = JSON.parse(r[0].response);
    change(r, q, p, create, program);
    r[0].response = JSON.stringify(program);
    r[1].body = JSON.stringify(q);
    r[1].response = JSON.stringify(p);
    assert.throws(() => assertChildPublication(r, { applied: new Map([[hash, create]]) }, stage5), assert.AssertionError);
  });
});
