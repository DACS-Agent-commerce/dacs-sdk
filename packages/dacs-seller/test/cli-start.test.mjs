// `dacs-seller start`: the command's order, refusals, printed lines, signals and exits, and the stores a start leaves. Start runs
// in this process over the purchase world's CLI fixture node (helpers/cli-start-run.mjs), through `main` where the printed line
// matters; a SIGTERM is emitted to this process, which only start listens for. Where start ends the process, `process.exit` is a
// recording double. The guard-off bin row runs the bin in a child with no guard loader. The rows "through the bin", and the
// signal, lock and held-write rows, run the shipped bin from a test copy of the package in a child against the same fixture
// node served over HTTPS (helpers/cli-start-child.mjs), and drive its buyer from this process.
import { START_AGE_REPORT } from './helpers/credential-age-report.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess, { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { callbackSink, fixtureIdentity, hostStarts, routeAnswer, routeStatus, runStart, runStartOver, sendStop, startEvidence, useWorldNode } from './helpers/cli-start-run.mjs';
import { heldNodeOptions } from './helpers/kit-guard-fixture-register.mjs';

const { finalityCommitmentAddress } = await import('@kynesyslabs/dacs');
const { DACS_SELLER_HTTP_PATHS, TP1_PROFILE_REVISION } = await import('@kynesyslabs/dacs/wire');
const { purchaseWorld } = await import('./helpers/cli-start-purchase-world.mjs');
const { DEPLOYMENT_MAX_AGE_MS, approveAsk, packageCopy, runStartChild, startChildWorld } = await import('./helpers/cli-start-child.mjs');
const { ENDPOINT, T0 } = await import('./helpers/seller-node-wallet-world.mjs');
const { approverCalls, walletSessionCalls } = await import('./helpers/cli-start-factory-stand-ins.mjs');
const { FIXTURE_RECEIPT_FEE_CEILINGS } = await import('./helpers/cli-start-world.mjs');
const { FIXTURE_MNEMONIC, keyRecordBytes } = await import('./helpers/seller-node-wallet-world.mjs');
const { completeConfig, writeConfig } = await import('./helpers/listing-publish-world.mjs');
const { main } = await import('../src/cli/main.mjs');
const { START_DRAIN_DEADLINE_MS, START_DRAIN_PERIOD_MS } = await import('../src/cli/start.mjs');
const { START_SOURCE_STORE_INVENTORY } = await import('../src/cli/start-source-stores.mjs');
const { SELLER_CONFIG_FILE, SELLER_KEY_FILE, parseSellerConfig } = await import('../src/cli/config.mjs');
const { createSellerCapabilityFactory } = await import('../src/cli/seller-composition.mjs');
const { listingRefusal } = await import('../src/cli/listing-publication-record.mjs');
const { generateWalletMnemonic } = await import('../src/cli/node-identity.mjs');
const { acquireSellerStateLock, SELLER_STATE_LOCK_FILE } = await import('../src/devnet-demo/seller-state-lock.mjs');
const guard = await import('../src/kit-operation-guard.mjs');
const { refusedForAnotherOrder } = await import('./helpers/settlement-contest.mjs');

const packageDirectory = fileURLToPath(new URL('..', import.meta.url));
const binPath = fileURLToPath(new URL('../bin/dacs-seller.mjs', import.meta.url));
const CHILD_TIMEOUT_MS = 60_000;
const STOP_SIGNALS = ['SIGTERM', 'SIGINT'];
// The keys the closed projection may print.
const PROJECTION_KEYS = new Set(['code', 'field', 'capability', 'detail', 'reason']);
// The settle time a startup stall is held past its signal: long enough for the host to see the abort first.
const RELEASE_AFTER_MS = 50;
// The key, the host lock and the lock machinery beside the stores, which the inventory leaves out. The approval ledger's lock
// directory stays after every ledger write (only the lock file inside it is removed on release), so the directory and its holder
// records are expected; a lock file left inside it is not.
const NOT_SOURCE_STORES = /^(?:seller-key\.json|seller-state\.lock|(?:seller\/)?holders(?:\/.*)?|seller\/sdk-(?:agreements|fulfilment)\/locks(?:\/.*)?|seller-approvals\.jsonl\.policy-lock(?:\/holders(?:\/.*)?)?)$/;

const lockPath = (world) => join(world.dataDirectory, SELLER_STATE_LOCK_FILE);
const listenerCounts = () => STOP_SIGNALS.map((name) => process.listenerCount(name));
const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
// Resolves once the listening child no longer reports readiness. A connection the closing listener refuses counts as
// drained: the stop can close it between one poll and the next.
async function waitUntilNotReady(host) {
  for (;;) {
    try {
      if (await routeStatus(host, '/ready') !== 200) return;
    } catch (error) {
      if (error?.code === 'ECONNREFUSED' || error?.code === 'ECONNRESET' || error?.code === 'EPIPE') return;
      throw error;
    }
  }
}

// Every file and directory under `directory` with its mode and bytes, links not followed.
const snapshot = (directory) => readdirSync(directory, { recursive: true }).sort().map((name) => {
  const stat = statSync(join(directory, name));
  return [name, stat.mode, stat.isFile() ? readFileSync(join(directory, name)).toString('base64') : null];
});

// seller.json as written, changed by `change(config)` and written again.
function rewriteConfig(world, change) {
  const config = JSON.parse(readFileSync(join(world.dataDirectory, SELLER_CONFIG_FILE), 'utf8'));
  writeConfig(world.dataDirectory, change(config));
}

// seller.json with every operator field set and no enrollment attestation key.
const withoutEnrollmentPin = (config) => Object.fromEntries(Object.entries(config).filter(([key]) => key !== 'enrollmentAttestationKey'));

// A loopback port another server holds until the test ends, as when another process took it after seller.json named it.
async function takenPort(t) {
  const server = createServer().listen({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  t.after(() => server.close());
  return server.address().port;
}

// A seller.json change that names `port` for the listener.
const listeningAt = (port) => (config) => ({ ...config, listener: { ...config.listener, port } });

/** Runs `dacs-seller start` through main in this process over `world`: `{ status, stdout, stderr }`. */
async function dispatchStart(t, world, { identity = fixtureIdentity } = {}) {
  useWorldNode(t, world);
  const stdout = callbackSink(), stderr = callbackSink();
  const status = await main(['start', '--data-dir', world.dataDirectory], { stdout, stderr, identity });
  return { status, stdout: stdout.text, stderr: stderr.text };
}

// Holds start's capability factory, once it has built everything, until `release()`; the hold ignores the start's cancellation.
// Resolves `{ reached, release }`: `reached` once the factory waits. Released after the test.
function holdFactory(t) {
  let release, reached;
  const reaching = new Promise((resolve) => { reached = resolve; });
  startEvidence.holdBuild = new Promise((resolve) => { release = resolve; }).finally(() => { startEvidence.holdBuild = null; });
  const builds = startEvidence.builds.length;
  const poll = setInterval(() => { if (startEvidence.builds.length > builds && startEvidence.builds.at(-1).result) { clearInterval(poll); reached(); } }, 5);
  t.after(() => { clearInterval(poll); release(); });
  return { reached: reaching, release: () => release() };
}

test('the test helper routeAnswer rejects when the connection is cut after the headers and before the body ends', { timeout: 10_000 }, async (t) => {
  const server = createServer((socket) => {
    socket.on('error', () => {});
    socket.once('data', () => socket.end('HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nhalf'));
  }).listen({ host: '127.0.0.1', port: 0 });
  t.after(() => server.close());
  await once(server, 'listening');
  await assert.rejects(routeAnswer({ url: `http://127.0.0.1:${server.address().port}`, publicOrigin: 'https://seller.example.com' }, '/ready'),
    { code: 'ECONNRESET' });
});

test('start refuses with the guard off before the journal or listener opens, through the bin, a direct import of start and a direct import of the capability factory', async (t) => {
  const world = await purchaseWorld(t);
  const before = snapshot(world.dataDirectory);
  const child = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', binPath, 'start', '--data-dir', world.dataDirectory],
    { cwd: packageDirectory, encoding: 'utf8', timeout: CHILD_TIMEOUT_MS, env: { ...process.env, NODE_OPTIONS: heldNodeOptions() } });
  assert.deepEqual({ status: child.status, stdout: child.stdout, stderr: child.stderr }, { status: 1, stdout: '', stderr: '{"code":"kit_operation_guard_off"}\n' });

  const config = parseSellerConfig(readFileSync(join(world.dataDirectory, SELLER_CONFIG_FILE)));
  guard.setKitOperationGuardForTest('off');
  try {
    const refused = await runStart({ dataDirectory: world.dataDirectory, identity: fixtureIdentity, stdout: callbackSink() }).then(() => null, (error) => error);
    assert.deepEqual({ name: refused?.name, code: refused?.code, entry: refused?.entry }, { name: 'KitOperationGuardError', code: 'kit_operation_guard_off', entry: 'runStart' });
    const factoryRefused = (() => { try { createSellerCapabilityFactory(config, {}); return null; } catch (error) { return error; } })();
    assert.deepEqual({ name: factoryRefused?.name, entry: factoryRefused?.entry }, { name: 'KitOperationGuardError', entry: 'createSellerCapabilityFactory' });
  } finally { guard.setKitOperationGuardForTest('testnet-tp1'); }
  assert.deepEqual(snapshot(world.dataDirectory), before, 'no journal, lock or other file was written');
});

test('start composes the host from seller.json with every required capability and serves /ready on the fixture node', async (t) => {
  const world = await purchaseWorld(t);
  const run = await runStartOver(t, world);
  assert.ok(run.host, 'start listens');
  assert.equal(await routeStatus(run.host, '/ready'), 200);
  assert.equal(run.stdout.text, `listening: ${run.host.url}\npublic origin: ${world.config.publicOrigin}\n${START_AGE_REPORT}`);
  assert.equal(hostStarts.at(-1).args[0].dataDirectory, world.dataDirectory);
  const { result } = startEvidence.builds.at(-1);
  assert.equal(typeof result.signer.sign, 'function');
  for (const role of ['readOnlyAnswerSigner', 'integritySigner']) assert.ok(result.signer[role], `the host's signer is the key's roles object, with ${role}`);
  assert.deepEqual(Object.keys(walletSessionCalls().at(-1).args[0].clock), ['now']);
  assert.deepEqual(Object.keys(walletSessionCalls().at(-1).args[0].signer).sort(), ['claim', 'sign'], 'the wallet session signs with { claim, sign } only');
  assert.deepEqual({ ...result.receiptFeeCeilings }, FIXTURE_RECEIPT_FEE_CEILINGS, 'the explicit seller.json fee ceilings reach the host');
  for (const member of ['nativePaymentEvidence', 'reconcilePaymentEvidence']) assert.equal(Object.hasOwn(result, member), false, member);
  assert.deepEqual(await run.stop(), { error: null });
  assert.equal(existsSync(lockPath(world)), false, 'the stop released the lock');
});

test('start refuses an incomplete seller.json, a missing key and a key whose claim differs from the published Listing\'s seller', async (t) => {
  const world = await purchaseWorld(t);
  const builds = startEvidence.builds.length, sessions = walletSessionCalls().length;
  rewriteConfig(world, withoutEnrollmentPin);
  assert.deepEqual(await dispatchStart(t, world), { status: 1, stdout: '', stderr: '{"code":"seller_config_incomplete","field":"enrollmentAttestationKey"}\n' });
  assert.equal(startEvidence.builds.length, builds, 'the factory never ran: no key read');
  assert.equal(existsSync(lockPath(world)), false);

  const loads = startEvidence.loads.length;
  rewriteConfig(world, (config) => ({ ...config, publicOrigin: null }));
  assert.deepEqual(await dispatchStart(t, world), { status: 1, stdout: '', stderr: '{"code":"seller_config_incomplete","field":"publicOrigin"}\n' });
  assert.equal(startEvidence.loads.length, loads, 'start refused the unset operator field itself, before it read the packaged evidence');
  assert.equal(startEvidence.builds.length, builds, 'the factory never ran');
  assert.equal(existsSync(lockPath(world)), false);
  writeConfig(world.dataDirectory, world.config);

  const keyFile = join(world.dataDirectory, SELLER_KEY_FILE);
  renameSync(keyFile, `${keyFile}.moved`);
  const missing = await dispatchStart(t, world);
  assert.deepEqual({ status: missing.status, code: JSON.parse(missing.stderr).code }, { status: 1, code: 'seller_key_unavailable' });
  renameSync(`${keyFile}.moved`, keyFile);

  writeFileSync(keyFile, keyRecordBytes(await generateWalletMnemonic()), { mode: 0o600 });
  const other = await dispatchStart(t, world);
  assert.deepEqual({ status: other.status, stderr: other.stderr }, { status: 1, stderr: '{"code":"seller_key_claim_mismatch"}\n' });
  assert.equal(walletSessionCalls().length, sessions, 'no wallet session was opened');
  assert.equal(existsSync(lockPath(world)), false, 'each refusal released the lock');
});

test('start reports known differing listing fields for seller_config_listing_mismatch', async (t) => {
  const world = await purchaseWorld(t);
  rewriteConfig(world, (config) => ({
    ...config,
    listing: { ...config.listing, title: 'TEST another title', priceDem: '2.00' },
  }));
  assert.deepEqual(await dispatchStart(t, world), {
    status: 1,
    stdout: '',
    stderr: '{"code":"seller_config_listing_mismatch","field":"listing.title,listing.priceDem"}\n',
  });
});

for (const seconds of [60, 61]) test(`start serves a published Listing at ${seconds} seconds and names a short deadline`, async t => {
  const world = await purchaseWorld(t, { config: config => ({ ...config, listing: { ...config.listing, deadlineSecAfterCommit: seconds } }) });
  const run = await runStartOver(t, world);
  assert.ok(run.host);
  assert.equal(await routeStatus(run.host, '/ready'), 200);
  if (seconds === 60) assert.match(run.stdout.text, /deadlineSecAfterCommit set to 60 seconds.*at least 61 seconds/);
  else assert.doesNotMatch(run.stdout.text, /deadlineSecAfterCommit/);
  assert.deepEqual(await run.stop(), { error: null });
});

test('a second start on the same data directory refuses seller_state_locked with exit 1 before building any capability', async (t) => {
  const world = await purchaseWorld(t);
  const lock = await acquireSellerStateLock(world.dataDirectory);
  t.after(() => lock.release());
  const builds = startEvidence.builds.length;
  assert.deepEqual(await dispatchStart(t, world), { status: 1, stdout: '', stderr: '{"code":"seller_state_locked"}\n' });
  assert.equal(startEvidence.builds.length, builds, 'the factory never ran');
  assert.equal(lock.held(), true, 'the holder keeps its lock');
});

test('start refuses an unsupported runtime before any file opens', async (t) => {
  const world = await purchaseWorld(t);
  // With seller.json moved away a read would refuse seller_data_directory_unavailable instead.
  renameSync(join(world.dataDirectory, SELLER_CONFIG_FILE), join(world.dataDirectory, `${SELLER_CONFIG_FILE}.moved`));
  const before = snapshot(world.dataDirectory);
  const version = Object.getOwnPropertyDescriptor(process, 'version');
  Object.defineProperty(process, 'version', { ...version, value: 'v22.12.0' });
  try {
    assert.deepEqual(await dispatchStart(t, world), { status: 1, stdout: '', stderr: '{"code":"runtime_unsupported"}\n' });
  } finally { Object.defineProperty(process, 'version', version); }
  assert.deepEqual(snapshot(world.dataDirectory), before);
});

test('every startup failure logs only the closed diagnostic projection', async (t) => {
  const world = await purchaseWorld(t);
  const keyFile = join(world.dataDirectory, SELLER_KEY_FILE), reserved = join(world.dataDirectory, 'seller-wallet.sqlite');
  const notPem = join(world.dataDirectory, '..', 'TEST-not-a-certificate.pem');
  writeFileSync(notPem, 'TEST\n');
  const failures = [
    ['incomplete seller.json', () => rewriteConfig(world, withoutEnrollmentPin), { code: 'seller_config_incomplete', field: 'enrollmentAttestationKey' }],
    ['another data directory', () => rewriteConfig(world, (config) => ({ ...config, dataDirectory: `${config.dataDirectory}-other`, keyPath: join(`${config.dataDirectory}-other`, SELLER_KEY_FILE) })),
      { code: 'seller_config_directory_mismatch', field: 'dataDirectory' }],
    ['packaged rail evidence refused', () => { startEvidence.refuseLoad = listingRefusal('listing_evidence_invalid'); }, { code: 'listing_evidence_invalid' }],
    ['packaged evidence unavailable', () => { startEvidence.refuseLoad = listingRefusal('listing_evidence_unavailable', { detail: 'missing' }); }, { code: 'listing_evidence_unavailable' }],
    ['deployment evidence unqualified', () => { startEvidence.refuseLoad = Object.assign(listingRefusal('deployment_unqualified'), { details: 'node_build_unverified' }); },
      { code: 'deployment_unqualified', detail: 'node_build_unverified' }],
    ['missing key', () => renameSync(keyFile, `${keyFile}.moved`), { code: 'seller_key_unavailable' }],
    ['wallet journal that no port opens', () => writeFileSync(reserved, ''), { code: 'seller_capability_unavailable', capability: 'walletSession' }],
    ['certificate and key that are no pair', () => rewriteConfig(world, (config) => ({ ...config, listener: { mode: 'tls', host: '127.0.0.1', port: config.listener.port, certificatePath: notPem, privateKeyPath: notPem } })),
      { code: 'listener_invalid' }],
  ];
  const restore = () => {
    writeConfig(world.dataDirectory, world.config);
    startEvidence.refuseLoad = null;
    if (existsSync(`${keyFile}.moved`)) renameSync(`${keyFile}.moved`, keyFile);
    rmSync(reserved, { force: true });
  };
  for (const [label, fail, expected] of failures) {
    const counts = listenerCounts();
    fail();
    let dispatched;
    try { dispatched = await dispatchStart(t, world); } finally { restore(); }
    const { status, stdout, stderr } = dispatched;
    const lines = stderr.split('\n').filter(Boolean);
    assert.equal(lines.length, 1, `${label}: one line`);
    const printed = JSON.parse(lines[0]);
    assert.deepEqual({ status, stdout, printed }, { status: 1, stdout: '', printed: expected }, label);
    assert.ok(Object.keys(printed).every((key) => PROJECTION_KEYS.has(key)), `${label}: projection keys only`);
    assert.ok(!stderr.includes(FIXTURE_MNEMONIC.split(' ')[0]) && !stderr.includes('PRIVATE KEY'), `${label}: no key material`);
    assert.deepEqual(listenerCounts(), counts, `${label}: start's signal handlers were removed`);
  }
});

test('a start on a port in use exits 1 with listener_unavailable and address-in-use, signs and sends nothing and releases the lock; a start on a free port then serves', async (t) => {
  const world = await purchaseWorld(t, { config: listeningAt(await takenPort(t)) });
  const effects = () => ({ signatures: world.signatures.length, broadcasts: world.node.broadcasts.length }), before = effects();
  startEvidence.keepConfiguredPort = true;
  let refused;
  try { refused = await dispatchStart(t, world); } finally { startEvidence.keepConfiguredPort = false; }
  assert.deepEqual(refused, { status: 1, stdout: '', stderr: '{"code":"listener_unavailable","reason":"address-in-use"}\n' });
  assert.deepEqual(effects(), before, 'nothing was signed or sent');
  assert.equal(existsSync(lockPath(world)), false, 'the state lock is released');
  const run = await runStartOver(t, world);
  assert.equal(await routeStatus(run.host, '/ready'), 200, 'the refused start left nothing that stops the next one');
  assert.deepEqual(await run.stop(), { error: null });
});

test('a seller.json naming another data directory is refused before the lock is taken', async (t) => {
  const world = await purchaseWorld(t);
  rewriteConfig(world, (config) => ({ ...config, dataDirectory: `${config.dataDirectory}-other`, keyPath: join(`${config.dataDirectory}-other`, SELLER_KEY_FILE) }));
  const loads = startEvidence.loads.length;
  assert.deepEqual(await dispatchStart(t, world), { status: 1, stdout: '', stderr: '{"code":"seller_config_directory_mismatch","field":"dataDirectory"}\n' });
  assert.equal(startEvidence.loads.length, loads, 'nothing after the config was reached');
  assert.equal(existsSync(lockPath(world)), false);
});

test('start passes dataDirectory to startSellerHost, which validates and locks it before the factory runs; the factory cannot replace it; and drain aborts the exact signal the manual approver was given', async (t) => {
  const world = await purchaseWorld(t);
  const run = await runStartOver(t, world);
  const [{ dataDirectory }] = hostStarts.at(-1).args;
  const { lease, result } = startEvidence.builds.at(-1);
  assert.equal(dataDirectory, world.dataDirectory, 'the canonical --data-dir reaches the host');
  assert.equal(lease.dataDirectory, world.dataDirectory);
  assert.equal(Object.hasOwn(result, 'dataDirectory'), false, 'the factory result names no data directory');
  const { args: [approverOptions] } = approverCalls().at(-1);
  assert.equal(approverOptions.manualApprovalSignal, lease.manualApprovalSignal, 'the manual approver has the lease\'s own signal');
  assert.equal(approverOptions.manualApprovalSignal.aborted, false);
  assert.deepEqual(await run.stop(), { error: null });
  assert.equal(approverOptions.manualApprovalSignal.aborted, true, 'the stop aborted that signal');
});

test('SIGTERM drains within the bound, lets committed work finish, closes journal and agent, releases the lock and exits 0', async (t) => {
  const world = await purchaseWorld(t);
  const run = await runStartOver(t, world);
  const counts = listenerCounts();
  // The context request's fresh Listing readback (its admission) is held at the node until after the stop began.
  let release, reached;
  const held = new Promise((resolve) => { release = resolve; }), reading = new Promise((resolve) => { reached = resolve; });
  const answerOthers = world.node.intercept;
  world.node.intercept = async (row) => {
    if (row.body === null && new URL(row.url).pathname.startsWith('/storage-program/')) { reached(); await held; }
    return answerOthers(row);
  };
  const admitted = run.started.buyer.admit().then(() => 'admitted', (error) => error.message);
  await reading;
  sendStop();
  await delay(RELEASE_AFTER_MS);
  assert.equal(run.host.phase(), 'draining', 'the stop began with the drain');
  release();
  // Before the approval channel exists the request's seller Vet write waits for a manual answer, which the drain ends.
  assert.match(await admitted, /^TEST the context request was refused: \d{3} /, 'the committed context request ended with the host\'s own answer');
  assert.match(run.stdout.text, /"testnetListingAdmission"/, 'its admission ran during the drain');
  assert.deepEqual(await run.outcome, { error: null });
  assert.equal(run.host.phase(), 'closed');
  assert.equal(existsSync(lockPath(world)), false, 'the lock is released');
  assert.deepEqual(listenerCounts(), counts.map((count) => count - 1), 'start removed its handlers');
});

test('a SIGTERM during an awaited startup stage with a cooperative builder aborts and cleans up, prints `host_start_aborted`, removes both handlers, and main exits 1 without arming forced `process.exit`', async (t) => {
  const world = await purchaseWorld(t);
  const exits = t.mock.method(process, 'exit', () => {});
  const counts = listenerCounts();
  const hold = holdFactory(t);
  useWorldNode(t, world);
  const stdout = callbackSink(), stderr = callbackSink();
  const status = main(['start', '--data-dir', world.dataDirectory], { stdout, stderr, identity: fixtureIdentity });
  await hold.reached;
  sendStop();
  setTimeout(hold.release, RELEASE_AFTER_MS);
  assert.equal(await status, 1);
  assert.equal(stderr.text, '{"code":"host_start_aborted"}\n');
  await delay(RELEASE_AFTER_MS);
  assert.equal(exits.mock.callCount(), 0, 'no forced process end was armed');
  assert.deepEqual(listenerCounts(), counts);
  assert.equal(existsSync(lockPath(world)), false, 'the cleanup released the lock');
});

test('a SIGTERM during an awaited startup stage whose builder ignores cancellation exits 1 with host_start_unsettled after START_DRAIN_DEADLINE_MS, leaves the lock file, and a second start refuses until the process has ended', { timeout: START_DRAIN_DEADLINE_MS * 2 }, async (t) => {
  const world = await purchaseWorld(t);
  const exits = t.mock.method(process, 'exit', () => {});
  const hold = holdFactory(t);
  useWorldNode(t, world);
  const stderr = callbackSink();
  const startedAt = performance.now();
  const status = main(['start', '--data-dir', world.dataDirectory], { stdout: callbackSink(), stderr, identity: fixtureIdentity });
  await hold.reached;
  sendStop();
  assert.equal(await status, 1);
  assert.ok(performance.now() - startedAt >= START_DRAIN_DEADLINE_MS, 'the abort waited its whole deadline');
  assert.equal(stderr.text, '{"code":"host_start_unsettled"}\n');
  await delay(RELEASE_AFTER_MS);
  assert.deepEqual(exits.mock.calls.map((call) => call.arguments), [[1]], 'the process end is armed with status 1');
  assert.ok(existsSync(lockPath(world)), 'the lock file stays');
  const second = await dispatchStart(t, world);
  assert.deepEqual({ status: second.status, stderr: second.stderr }, { status: 1, stderr: '{"code":"seller_state_locked"}\n' });
});

test('after a real fixture start and stop, every created source store matches the frozen inventory and every after-marker row exists', async (t) => {
  const world = await purchaseWorld(t);
  const run = await runStartOver(t, world);
  assert.deepEqual(await run.stop(), { error: null });
  const { listingId } = world.config.listing;
  const stores = START_SOURCE_STORE_INVENTORY.map((row) => ({ row, pattern: inventoryPattern(row.path, row.kind, listingId) }));
  // The directories some row's store sits under.
  const parents = START_SOURCE_STORE_INVENTORY.flatMap(({ path }) => {
    const segments = path.replace(/\/$/, '').split('/');
    return segments.slice(1).map((_, index) => inventoryPattern(segments.slice(0, index + 1).join('/'), 'parent', listingId));
  });
  const entries = readdirSync(world.dataDirectory, { recursive: true }).filter((name) => !NOT_SOURCE_STORES.test(name));
  for (const name of entries) {
    const isDirectory = statSync(join(world.dataDirectory, name)).isDirectory();
    const matching = stores.filter(({ row, pattern }) => (isDirectory ? row.kind === 'directory' && pattern.test(`${name}/`) : pattern.test(name)));
    const isParent = isDirectory && parents.some((pattern) => pattern.test(name));
    assert.ok(matching.length === 1 || (matching.length === 0 && isParent), `${name} matches exactly one inventory row`);
  }
  for (const row of START_SOURCE_STORE_INVENTORY.filter(({ requirement }) => requirement !== 'optional')) {
    assert.ok(existsSync(join(world.dataDirectory, row.path)), `${row.path} exists`);
  }
  assert.equal(existsSync(join(world.dataDirectory, 'seller-approvals.jsonl.policy-lock', SELLER_STATE_LOCK_FILE)), false, 'the ledger lock is released');
});

// The pattern an inventory path matches: each `<...>` placeholder by its validated form, `{a,b}` as one of the names, and a SQLite
// store's side files beside it.
function inventoryPattern(path, kind, listingId) {
  const forms = { lane: '[A-Za-z0-9][A-Za-z0-9._-]{0,127}', '8-digit': '[0-9]{8}', key: '[0-9a-f]{64}', listingId: listingId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
    'known-stage': '[1-5]-[a-z-]+', op: '[0-9a-f]{64}', n: '[0-9]+', 'safe-id': '[A-Za-z0-9._-]+' };
  const escaped = path.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/<([a-zA-Z0-9-]+)>/g, (_, name) => `(?:${forms[name]})`)
    .replace(/\{([^}]*)\}/g, (_, names) => `(?:${names.split(',').join('|')})`);
  return new RegExp(`^${escaped}${kind === 'sqlite' ? '(?:-wal|-shm|-journal)?' : ''}$`);
}

// The rows below run the bin in a child (helpers/cli-start-child.mjs).
const CHILD_JOBS = ['01J8N4YV7YVYQ4DB7M8T000001', '01J8N4YV7YVYQ4DB7M8T000002'];
// The policy's hold of a seller Vet record before the seller holds an Agreement, and the release of that hold when the stop
// ends its operator ask undecided.
const VET_HOLD = 'refused:seller-record-missing';
const UNDECIDED_RELEASE = 'released:manual-undecided';
// The operator's approval of a held write through `approvals approve`, and the sign authorization that follows it.
const MANUAL_APPROVAL = 'manual:approved';
const SIGN_AUTHORIZATION = 'sign';
const ATTEMPT_FORMAT = 'dacs-node2-seller-policy-attempt/v1';
const SIGN_FORMAT = 'dacs-node2-seller-policy-sign-authorization/v1';
const ASKED_FORMAT = 'dacs-node2-seller-policy-wallet-asked/v1';
const EXITED_CLEANLY = { code: 0, signal: null };
const SIGNING_STEPS = ['confirmTx', 'broadcastTx'];
// A child row's bound: its starts, requests and stops take seconds.
const CHILD_TEST = { timeout: 120_000 };

// What each approval-ledger line records: a policy decision, a manual answer, a sign authorization, the wallet about to be asked
// for the signature (`asked`) or an attempt's outcome.
const ledgerSteps = (world) => world.ledger().lines.map((line) => {
  if (line.format === SIGN_FORMAT) return 'sign';
  if (line.format === ASKED_FORMAT) return 'asked';
  if (line.format === ATTEMPT_FORMAT) return `${line.outcome}:${line.reason}`;
  if (line.approvalMode !== 'policy') return `manual:${line.decision}`;
  return line.decision === 'approved' ? 'confirmed' : `refused:${line.policyReason}`;
});

// The fixture node's signing or broadcast requests: none may come from a held write.
const signingRequests = (world) => world.https.requests.filter(({ message }) => SIGNING_STEPS.includes(message));

/**
 * Sends `jobId`'s challenge and context request to the listening `child` and resolves once the child asked its manual approver
 * for the request's seller Vet write. Resolves `{ ask, answer }`: the recorded ask and the promise of the context request's
 * `{ status, body }`, which settles once the held write ends.
 */
async function heldContext(child, jobId) {
  const buyer = await child.buyer(), issued = await buyer.challenge(jobId);
  assert.equal(issued.status, 200, issued.text);
  const answer = buyer.context(jobId, issued.body.sessionNonce).then(({ status, body }) => ({ status, body }));
  return { ask: await child.recorded('manualAsk'), answer };
}

test('start composes the host from seller.json with every required capability and serves /ready on the fixture node (through the bin)', CHILD_TEST, async (t) => {
  const world = await startChildWorld(t), child = runStartChild(world), host = await child.host();
  assert.equal(await routeStatus(host, '/ready'), 200);
  assert.equal(child.stdout.text, `listening: ${host.url}\npublic origin: ${world.config.publicOrigin}\n${START_AGE_REPORT}`);
  assert.deepEqual(child.recordsOf('startSellerHost').map(({ dataDirectory }) => dataDirectory), [world.dataDirectory]);
  const [factory] = child.recordsOf('factoryResult'), [walletSession] = child.recordsOf('walletSession');
  assert.deepEqual(factory.signerRoles, ['sign', 'readOnlyAnswerSigner', 'integritySigner'], 'the host\'s signer is the key\'s roles object');
  assert.deepEqual(walletSession.signerKeys, ['claim', 'sign'], 'the wallet session signs with { claim, sign } only');
  assert.deepEqual(factory.receiptFeeCeilings, FIXTURE_RECEIPT_FEE_CEILINGS, 'the explicit seller.json fee ceilings reach the host');
  for (const member of ['nativePaymentEvidence', 'reconcilePaymentEvidence']) assert.equal(factory.members.includes(member), false, member);
  child.signal('SIGTERM');
  assert.deepEqual(await child.exited, EXITED_CLEANLY);
  assert.equal(existsSync(lockPath(world)), false, 'the stop released the lock');
});

test('two sellers started side by side each listen on a port of their own after another server took the port their seller.json names (through the bin)', CHILD_TEST, async (t) => {
  const taken = await takenPort(t), options = { config: listeningAt(taken) };
  const worlds = [await startChildWorld(t, options), await startChildWorld(t, options)];
  const children = worlds.map((world) => runStartChild(world)), hosts = await Promise.all(children.map((child) => child.host()));
  const ports = hosts.map((host) => Number(new URL(host.url).port));
  assert.equal(new Set([taken, ...ports]).size, 3, `three ports: ${taken} is held by another server, the sellers listen on ${ports.join(' and ')}`);
  for (const child of children) child.signal('SIGTERM');
  assert.deepEqual(await Promise.all(children.map((child) => child.exited)), [EXITED_CLEANLY, EXITED_CLEANLY]);
});

test('start passes dataDirectory to startSellerHost, which validates and locks it before the factory runs; the factory cannot replace it; and drain aborts the exact signal the manual approver was given (through the bin)', CHILD_TEST, async (t) => {
  const world = await startChildWorld(t), child = runStartChild(world);
  await child.host();
  assert.deepEqual(child.recordsOf('startSellerHost').map(({ dataDirectory }) => dataDirectory), [world.dataDirectory], 'the canonical --data-dir reaches the host');
  const [factory] = child.recordsOf('factoryResult');
  assert.equal(factory.lockHeld, true, 'the host held the lock when the factory ran');
  assert.equal(factory.members.includes('dataDirectory'), false, 'the factory result names no data directory');
  child.signal('SIGTERM');
  assert.deepEqual(await child.exited, EXITED_CLEANLY);
  const [exit] = child.recordsOf('exit');
  assert.deepEqual({ same: exit.manualSignalIsLeaseSignal, aborted: exit.manualSignalAborted }, { same: true, aborted: true },
    'the manual approver had the lease\'s own signal, and the stop aborted it');
});

test('SIGTERM drains within the bound, lets committed work finish, closes journal and agent, releases the lock and exits 0 (through the bin)', { timeout: START_DRAIN_DEADLINE_MS * 2 }, async (t) => {
  const world = await startChildWorld(t), child = runStartChild(world), host = await child.host(), buyer = await child.buyer();
  // The context request's fresh Listing readback (its admission) is held at the node until the drain has begun.
  const readback = world.https.hold(({ path }) => path.startsWith('/storage-program/'));
  const issued = await buyer.challenge(CHILD_JOBS[0]);
  const answer = buyer.context(CHILD_JOBS[0], issued.body.sessionNonce).then(({ status }) => status);
  await readback.reached;
  const stoppedAt = performance.now();
  child.signal('SIGTERM');
  await waitUntilNotReady(host);
  readback.release();
  assert.equal(await answer, 503, 'the committed context request ended with the host\'s own answer');
  assert.deepEqual(await child.exited, EXITED_CLEANLY);
  assert.ok(performance.now() - stoppedAt < START_DRAIN_DEADLINE_MS, 'within the stop\'s bound');
  assert.deepEqual(child.recordsOf('approversStop').map(({ lockHeld }) => lockHeld), [true], 'the approvers stopped once, before the lock was released');
  assert.equal(existsSync(lockPath(world)), false, 'the lock is released');
});

test('SIGTERM ends a pending manual ask undecided before signing', CHILD_TEST, async (t) => {
  const world = await startChildWorld(t), child = runStartChild(world);
  const { ask, answer } = await heldContext(child, CHILD_JOBS[0]);
  const [hold] = world.ledger().lines;
  assert.equal(ask.approvalHash, hold.approvalHash, 'the manual approver was asked for the held write');
  assert.deepEqual(ledgerSteps(world), [VET_HOLD]);
  child.signal('SIGTERM');
  assert.equal((await answer).status, 503);
  assert.deepEqual(await child.exited, EXITED_CLEANLY);
  assert.deepEqual(ledgerSteps(world), [VET_HOLD, UNDECIDED_RELEASE], 'the ask ended with no manual answer');
  assert.equal(child.recordsOf('exit')[0].manualSignalAborted, true, 'the stop aborted the ask');
  assert.deepEqual(signingRequests(world), [], 'nothing was signed or sent');
});

test('a stop while a write is held ends it undecided and unsigned; through the bin a held write no decision answers stays undecided until shutdown', CHILD_TEST, async (t) => {
  const world = await startChildWorld(t), child = runStartChild(world), host = await child.host();
  const { answer } = await heldContext(child, CHILD_JOBS[0]);
  let settled = false;
  answer.then(() => { settled = true; });
  // The host goes on answering other requests while the write waits.
  assert.equal(await routeStatus(host, '/ready'), 200);
  assert.equal((await (await child.buyer()).challenge(CHILD_JOBS[1])).status, 200);
  assert.equal(settled, false, 'the held write was not decided');
  assert.deepEqual(ledgerSteps(world), [VET_HOLD]);
  child.signal('SIGTERM');
  assert.equal((await answer).status, 503);
  assert.deepEqual(await child.exited, EXITED_CLEANLY);
  assert.deepEqual(ledgerSteps(world), [VET_HOLD, UNDECIDED_RELEASE], 'the stop ended the hold with no decision and no signature');
  assert.deepEqual(signingRequests(world), []);
});

test('both approvers stop on every way down: a stop releases a held unsigned attempt as manual-undecided and exits 0, a failed start stops them before the lock is released, and a release that fails keeps the attempt held, the lock kept and the exit 1', { timeout: START_DRAIN_DEADLINE_MS * 2 }, async (t) => {
  const released = await startChildWorld(t), releasing = runStartChild(released);
  await heldContext(releasing, CHILD_JOBS[0]);
  const stoppedAt = performance.now();
  releasing.signal('SIGTERM');
  assert.deepEqual(await releasing.exited, EXITED_CLEANLY);
  assert.ok(performance.now() - stoppedAt < START_DRAIN_PERIOD_MS, 'no pause timer kept the process alive');
  assert.deepEqual(ledgerSteps(released), [VET_HOLD, UNDECIDED_RELEASE]);
  assert.deepEqual(signingRequests(released), []);

  const failed = await startChildWorld(t), failing = runStartChild(failed, { failures: ['demDeliveryContext'] });
  assert.deepEqual({ ...await failing.exited, stderr: failing.stderr.text },
    { code: 1, signal: null, stderr: '{"code":"seller_capability_unavailable","capability":"demDeliveryContext"}\n' });
  assert.deepEqual(failing.recordsOf('approversStop').map(({ lockHeld }) => lockHeld), [true], 'both approvers stopped, once, while the lock was held');
  assert.equal(existsSync(lockPath(failed)), false, 'then the lock was released');

  const kept = await startChildWorld(t), keeping = runStartChild(kept, { failures: ['ledgerReleaseAfterStop'] });
  await heldContext(keeping, CHILD_JOBS[0]);
  keeping.signal('SIGTERM');
  assert.equal((await keeping.exited).code, 1);
  assert.equal(keeping.stderr.text.split('\n').filter(Boolean).at(-1), '{"code":"drain_deadline_exceeded"}');
  assert.ok(existsSync(lockPath(kept)), 'the lock is kept');
  assert.deepEqual(ledgerSteps(kept), [VET_HOLD], 'the attempt is still held, with no outcome');
  assert.deepEqual(signingRequests(kept), [], 'and unsigned');
});

test('after SIGKILL the next start takes the lock only when the holder is proven gone', CHILD_TEST, async (t) => {
  const world = await startChildWorld(t), holder = runStartChild(world);
  await holder.host();
  const refused = runStartChild(world);
  assert.deepEqual({ ...await refused.exited, stderr: refused.stderr.text }, { code: 1, signal: null, stderr: '{"code":"seller_state_locked"}\n' }, 'a live holder keeps the lock');
  holder.signal('SIGKILL');
  assert.deepEqual(await holder.exited, { code: null, signal: 'SIGKILL' });
  assert.ok(existsSync(lockPath(world)), 'the killed holder left its lock file');
  const next = runStartChild(world);
  assert.equal(await routeStatus(await next.host(), '/ready'), 200, 'the next start took the lock of the gone holder');
  next.signal('SIGTERM');
  assert.deepEqual(await next.exited, EXITED_CLEANLY);
  assert.equal(existsSync(lockPath(world)), false);
});

test('through the packaged evidence loader, start hands the wallet session a verified deployment reader built from the exact packaged bytes with the 30-day bound; evidence that expires after load refuses at the native-write gate with zero signatures and transmissions, while evidence already expired at load refuses before start', CHILD_TEST, async (t) => {
  const world = await startChildWorld(t), child = runStartChild(world);
  await child.host();
  const packaged = readFileSync(join(world.kit, 'vectors', 'testnet-records', 'deployment-record.json'));
  assert.deepEqual(child.recordsOf('deploymentReader').map(({ recordSha256, evidenceMaxAgeMs }) => ({ recordSha256, evidenceMaxAgeMs })),
    [{ recordSha256: createHash('sha256').update(packaged).digest('hex'), evidenceMaxAgeMs: DEPLOYMENT_MAX_AGE_MS }], 'one reader over the packaged bytes, 30 days');
  assert.equal(child.recordsOf('walletSession')[0].deploymentReaderIsLoaded, true, 'the wallet session got that very reader');
  child.signal('SIGTERM');
  assert.deepEqual(await child.exited, EXITED_CLEANLY);

  const expired = packageCopy(t, { endpoint: world.https.endpoint, observedAt: T0 - DEPLOYMENT_MAX_AGE_MS - 1 });
  const refused = runStartChild(world, { kit: expired.kit });
  assert.deepEqual({ ...await refused.exited, stderr: refused.stderr.text },
    { code: 1, signal: null, stderr: '{"code":"deployment_unqualified","detail":"node_build_unverified"}\n' });
  assert.deepEqual(refused.recordsOf('startSellerHost'), [], 'refused before startSellerHost, the key and the wallet');
  assert.deepEqual(refused.recordsOf('walletSession'), []);
  assert.equal(existsSync(lockPath(world)), false);
});

test('through the packaged evidence loader, start hands the wallet session a verified deployment reader built from the exact packaged bytes with the 30-day bound; evidence that expires after load refuses at the native-write gate with zero signatures and transmissions, while evidence already expired at load refuses before start (native-write case)', CHILD_TEST, async (t) => {
  // The evidence is observed at T0 and loaded at T0; the child's clock passes its bound as the first write is asked.
  const aged = T0 + DEPLOYMENT_MAX_AGE_MS + 1;
  const world = await startChildWorld(t), child = runStartChild(world, { advanceAtFirstAskMs: DEPLOYMENT_MAX_AGE_MS + 1 });
  const { ask, answer } = await heldContext(child, CHILD_JOBS[0]);
  assert.equal(ask.nowMs, aged, 'the write is asked after the bound');
  assert.deepEqual(child.recordsOf('deploymentRefused'), [], 'the evidence passed at load');
  await approveAsk(world, ask);
  assert.equal((await answer).status, 503);
  assert.deepEqual(child.recordsOf('deploymentRefused'), [{ event: 'deploymentRefused', code: 'deployment_unqualified', details: 'node_build_unverified', nowMs: aged }],
    'the verified reader refused once, at the native-write gate');
  assert.deepEqual(ledgerSteps(world), [VET_HOLD, MANUAL_APPROVAL, SIGN_AUTHORIZATION, 'released:wallet-released'], 'approved and authorized, then released unsent');
  assert.deepEqual(signingRequests(world), [], 'no confirmTx or broadcastTx reached the node');
  assert.equal(world.node.broadcasts.length, 0);
  child.signal('SIGTERM');
  assert.deepEqual(await child.exited, EXITED_CLEANLY);
});

// Where a stop finds a context request's first seller Vet write, which the child's hook then holds for good (`haltAt`), and what
// the node has seen by then: the confirm and broadcast steps that reached it and the broadcasts it took. `admission` is the job's row
// after the next start, as admissionRow answers it: by default its admission stays open.
const WRITE_CUTS = [
  // Approved and authorized, and stopped before the ledger recorded that the wallet is asked: the key signed nothing, so the next
  // start ends the authorization as never signed, and then the job with no effect.
  { haltAt: 'signature', steps: [], broadcasts: 0, signatures: 0, recovered: ['released:never-signed'],
    admission: ['aborted', null, ['proven-unsigned', 'proven-unsigned']] },
  // The key signed. An empty dispatch history cannot end its open approval or admission.
  { haltAt: 'signed', steps: [], broadcasts: 0, signatures: 1 },
  // The dispatch intent is persisted: from here the write may have been sent.
  { haltAt: 'dispatch-started', steps: ['confirmTx'], broadcasts: 0, signatures: 1 },
  // The node took the broadcast and its reply was lost; the client recorded the send as unknown. The next start finds the write
  // included on chain and records it as spent, without sending it again. The write's receipt is final and verifies, and the buyer's Vet
  // was never asked for, so what became of both is known and the row ends as settled with no context outcome.
  { haltAt: 'dispatch-unknown', steps: ['confirmTx', 'broadcastTx'], broadcasts: 1, signatures: 1, lostReply: true, recovered: ['spent:undefined'],
    admission: ['settled', 'none', ['proven-unsigned', 'executed']] },
];
// A stop that does not settle by START_DRAIN_DEADLINE_MS: start's exit and its last printed line.
const DEADLINE_EXIT = { code: 1, signal: null, line: '{"code":"drain_deadline_exceeded"}' };
// The wire lease during which a restarted host holds out a retry of an operation an ended process left open, in milliseconds.
const WIRE_LEASE_MS = 300_000;

const deadlineExit = async (child) => ({ ...await child.exited, line: child.stderr.text.split('\n').filter(Boolean).at(-1) });
// Whether no process with `pid` exists any more.
const processGone = (pid) => { try { process.kill(pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; } };
// The commitment CREATEs the node took for `jobId`.
const commitmentWrites = (world, jobId) => world.node.broadcasts.filter((tx) => tx.content?.data?.[1]?.metadata?.logicalAddress === finalityCommitmentAddress(jobId)).length;

// `jobId`'s context admission row, read through a separate read-only handle: its state, its context outcome and the kinds of evidence of
// the buyer's and the seller's Vet address that ended it, or null while nothing did.
const OPEN_ADMISSION = ['compensating', null, null];
const admissionRow = (world, jobId) => {
  const db = new Database(join(world.dataDirectory, 'transport', 'transport.sqlite'), { readonly: true });
  try {
    const { state, contextOutcome, compensation } = JSON.parse(db.prepare('SELECT record FROM kit_context_admissions WHERE jobId = ?').get(jobId).record);
    return [state, contextOutcome, compensation?.evidence?.map(({ kind }) => kind) ?? null];
  } finally { db.close(); }
};

// The same operation links the approval, the publication intent and the saved transaction.
function assertSignedVetHeld(world) {
  const [line, ...others] = world.ledger().rows.filter(row => row.signAuthorized && row.jobId === CHILD_JOBS[0]);
  assert.deepEqual([line.walletAsked, line.confirmed, line.outcome, others.length], [true, null, null, 0]);
  const rows = file => {
    const db = new Database(join(world.dataDirectory, file), { readonly: true });
    try { return db.prepare('SELECT key, value FROM records').all().map(({ key, value }) => [key, JSON.parse(value)]); }
    finally { db.close(); }
  };
  const intent = new Map(rows('seller-artifacts.sqlite')).get(line.operationId);
  assert.deepEqual([intent.stage, intent.asked, intent.vetClose], ['intent', true, undefined]);
  const transport = rows('node2-transport.sqlite');
  const history = transport.filter(([key, row]) => key.startsWith('eb/') && row.operationId === line.operationId).map(([, row]) => row);
  assert.deepEqual(history.map(row => row.state), ['signed']);
  const tx = JSON.parse(Buffer.from(history[0].bytes, 'base64').toString('utf8'));
  assert.equal(tx.content.data[1].metadata.logicalAddress, line.request.content.logicalAddress);
  assert.equal(tx.content.nonce, line.request.content.nonce);
  assert.equal(transport.some(([key]) => key === `devnet/native-transfer/${tx.hash}`), false);
}

// A stop while a context request's first seller Vet write is held at `haltAt`, then the next start on the same directory.
async function stopAtWriteCut(t, { haltAt, steps, broadcasts, signatures, lostReply = false, recovered = [], admission = OPEN_ADMISSION }) {
  const world = await startChildWorld(t);
  if (lostReply) world.https.hold(({ message }) => message === 'broadcastTx', { answered: true });
  const child = runStartChild(world, { haltAt });
  const { ask, answer } = await heldContext(child, CHILD_JOBS[0]), told = answer.then(() => 'answered', () => 'ended');
  await approveAsk(world, ask);
  assert.equal((await child.recorded('halted'))?.step, haltAt, `${haltAt}: the write reached its cut`);
  child.signal('SIGTERM');
  assert.deepEqual(await deadlineExit(child), DEADLINE_EXIT, `${haltAt}: the stop exits 1 at its deadline`);
  assert.ok(existsSync(lockPath(world)), `${haltAt}: the lock is kept`);
  assert.equal(await told, 'ended', `${haltAt}: the buyer was told no outcome of the write`);
  assert.deepEqual(signingRequests(world).map(({ message }) => message), steps, `${haltAt}: what reached the node`);
  assert.equal(world.node.broadcasts.length, broadcasts);
  assert.equal(child.recordsOf('transactionSigned').length, signatures, `${haltAt}: the transactions the key signed`);
  const ledgerAtStop = ledgerSteps(world);
  if (haltAt === 'signed') {
    assert.deepEqual(ledgerAtStop, [VET_HOLD, MANUAL_APPROVAL, SIGN_AUTHORIZATION, 'asked']);
    assertSignedVetHeld(world);
  }
  assert.deepEqual(ledgerAtStop.filter((step) => step.startsWith('released:')), [], `${haltAt}: no attempt is recorded as released unsent`);
  assert.ok(processGone(child.pid), `${haltAt}: the old process is gone, so it changes no store and sends nothing`);

  const sentBefore = world.https.requests.length, next = runStartChild(world);
  const readiness = await routeAnswer(await next.host({ ready: false }), '/ready');
  assert.deepEqual(admissionRow(world, CHILD_JOBS[0]), admission, `${haltAt}: the next start took the lock and, from the journals, ends the job's admission only when both Vet addresses are proven, else keeps it open`);
  assert.deepEqual({ status: readiness.status, ...JSON.parse(readiness.body) }, { status: 200, ready: true, causes: [] }, `${haltAt}: which holds back only its own order`);
  assert.deepEqual(world.https.requests.slice(sentBefore).filter(({ message }) => SIGNING_STEPS.includes(message)), [], `${haltAt}: the next start sends nothing`);
  assert.equal(world.node.broadcasts.length, broadcasts);
  const ledgerAfterStart = ledgerSteps(world);
  if (haltAt === 'signed') assertSignedVetHeld(world);
  assert.deepEqual(ledgerAfterStart, [...ledgerAtStop, ...recovered], `${haltAt}: and records only what the ledger and the journals prove`);
  assert.deepEqual(ledgerAfterStart.filter((step) => step.startsWith('released:')), signatures === 0 ? ['released:never-signed'] : [], `${haltAt}: the next start releases no attempt that has a signature`);
  next.signal('SIGTERM');
  assert.deepEqual(await next.exited, EXITED_CLEANLY);
}

// A stop while a commit request's commitment readback is pending, then the same request signed anew on the next starts: at once,
// and after the wire lease lapsed on the seller's clock.
async function stopAtCommitmentReadback(t) {
  const [jobId] = CHILD_JOBS;
  let buyerNowMs = T0;
  const world = await startChildWorld(t), child = runStartChild(world, { haltAt: 'commitment-readback' });
  const jobs = await child.buyerJobs({ clock: () => buyerNowMs });
  const agreed = jobs.agree(jobId);
  for (const count of [1, 2]) await approveAsk(world, await child.recorded('manualAsk', count));
  await agreed;
  const committing = jobs.commit(jobId);
  assert.equal((await child.recorded('halted'))?.step, 'commitment-readback');
  child.signal('SIGTERM');
  assert.deepEqual(await deadlineExit(child), DEADLINE_EXIT, 'the close that cannot settle exits 1 at the deadline');
  const { status, body } = await committing;
  assert.deepEqual([status, body.error], [503, 'operation_uncertain'], 'the request was answered uncertain');
  assert.ok(existsSync(lockPath(world)), 'the lock is kept');
  assert.equal(commitmentWrites(world, jobId), 0);
  const retry = async (next) => (await next.buyer()).post(DACS_SELLER_HTTP_PATHS.commitments, await jobs.signCommit(jobId));

  const early = runStartChild(world), held = await retry(early);
  assert.deepEqual([held.status, held.body.error], [503, 'seller_effect_pending'], 'while the wire lease is open the retry is held out');
  early.signal('SIGTERM');
  assert.deepEqual(await early.exited, EXITED_CLEANLY);
  buyerNowMs = T0 + WIRE_LEASE_MS + 1;
  const late = runStartChild(world, { nowMs: buyerNowMs }), completing = retry(late);
  await approveAsk(world, await late.recorded('manualAsk'));
  const completed = await completing, again = await retry(late);
  assert.deepEqual([completed.status, completed.body.status, again.status, again.body.status], [200, 'committed', 200, 'committed'], 'once the lease lapsed the retry completes');
  assert.equal(commitmentWrites(world, jobId), 1, 'the commitment was written once');
  late.signal('SIGTERM');
  assert.deepEqual(await late.exited, EXITED_CLEANLY);
}

test('a stop at the deadline after each cut (before signing, after signature persistence, after dispatch intent, and after node acceptance with a lost response) exits 1, leaves the lock, never reports a sent effect as unsent, and the next start recovers from the journals while the old process can no longer change stores or transmit; for one more cut, a stop while a commitment readback is pending, the stop\'s exit follows the host\'s unsettled-close rule, and after restart the same authenticated request follows the host\'s restart rule for that route and completes once', { timeout: START_DRAIN_DEADLINE_MS * 5 }, async (t) => {
  await Promise.all([...WRITE_CUTS.map((cut) => stopAtWriteCut(t, cut)), stopAtCommitmentReadback(t)]);
});

// The rows below pay through the child: its buyer agrees, commits, commits again so the child reads its commitment back, and pays.
// The operator approves each write the child asks about, in order, while it runs.
function approveEachAsk(world, child) {
  const approveFrom = async (count) => {
    const ask = await child.recorded('manualAsk', count);
    if (ask === undefined) return;
    await approveAsk(world, ask);
    await approveFrom(count + 1);
  };
  approveFrom(1).catch(() => {});
}

// The buyer driver of a ready child, with each job of `jobIds` committed and its commitment read back by the child.
async function committedJobs(world, child, jobIds) {
  approveEachAsk(world, child);
  const jobs = await child.buyerJobs(), states = [];
  for (const jobId of jobIds) {
    states.push(await jobs.agree(jobId));
    await jobs.commit(jobId);
    await jobs.commit(jobId);
  }
  return { jobs, states };
}

// The payment evidence and Deliverable CREATEs the node took for `jobId`.
const paidWrites = (world, jobId) => {
  const addresses = world.node.broadcasts.map((tx) => tx.content?.data?.[1]?.metadata?.logicalAddress);
  return { evidence: addresses.filter((address) => address?.startsWith(`dacs4:payment:${jobId}:`)).length, deliverable: addresses.filter((address) => address === `dacs4:deliverable:${jobId}`).length };
};
// The records of `jobId`'s lane of seller effect signatures.
const effectRecords = (world, jobId) => readdirSync(join(world.dataDirectory, 'effects', `job-${jobId}`)).length;
// How long a claim that found the settlement held is watched for an answer; one that binds without waiting is answered well inside it.
const GATE_WAIT_MS = 2_000;
// The settlement wait taken out of a package copy: a claim that finds the settlement held is answered at once.
const WITHOUT_SETTLEMENT_WAIT = { file: 'src/dacs/signing-gate-bind.mjs', from: 'while (gates.has(settlementId)) await gates.get(settlementId);', to: '' };

// Job 1 pays and the answer of its Deliverable submission is held, so job 1 keeps the settlement's signing gate past its final
// signing check; job 2, bound to the same Agreement terms, then pays with job 1's transfer. Then one restart.
async function sharedTransfer(t, { changes = [] } = {}) {
  const world = await startChildWorld(t), { kit } = packageCopy(t, { endpoint: world.https.endpoint, changes });
  const [first, second] = CHILD_JOBS, child = runStartChild(world, { kit, hold: 'delivery' });
  const { jobs, states: [firstJob] } = await committedJobs(world, child, CHILD_JOBS);
  const secondRecords = effectRecords(world, second);
  const paying = jobs.pay(first);
  paying.catch(() => {});
  assert.equal((await child.recorded('deliveryHeld'))?.address, `dacs4:deliverable:${first}`, 'job 1 sent its Deliverable and still holds the signing gate');
  let answered = null;
  const contesting = jobs.pay(second, { txHash: firstJob.txHash }).then((answer) => { answered = answer; return answer; });
  contesting.catch(() => {});
  assert.ok(await child.recorded('settlementWait'), 'job 2\'s claim found the settlement held by job 1\'s signing gate');
  await delay(GATE_WAIT_MS);
  assert.equal(answered, null, 'job 2\'s claim waits while job 1 holds the signing gate');
  assert.deepEqual(paidWrites(world, second), { evidence: 0, deliverable: 0 }, 'no evidence or delivery for job 2 while job 1 holds the gate');
  child.signal('SIGUSR2');
  await paying;
  const refused = { status: 200, body: refusedForAnotherOrder(first) };
  assert.deepEqual(await contesting, refused, 'once the gate opened, job 2\'s claim is refused');
  child.signal('SIGTERM');
  assert.deepEqual(await child.exited, EXITED_CLEANLY);

  const next = runStartChild(world, { kit });
  jobs.moveTo(await next.host());
  assert.deepEqual(await jobs.pay(second, { txHash: firstJob.txHash }), refused, 'after restart job 2 is still refused');
  const repeated = await jobs.pay(first, { txHash: firstJob.txHash });
  assert.deepEqual([repeated.status, repeated.body.status], [200, 'payment-evidenced'], `job 1 reads its delivery: ${JSON.stringify(repeated.body)}`);
  assert.deepEqual([paidWrites(world, first), paidWrites(world, second)], [{ evidence: 1, deliverable: 1 }, { evidence: 0, deliverable: 0 }],
    'the settlement has one evidence record and one delivery, both job 1\'s');
  assert.equal(effectRecords(world, second), secondRecords, 'job 2 signed no evidence');
  next.signal('SIGTERM');
  assert.deepEqual(await next.exited, EXITED_CLEANLY);
}

test('another job claiming the same settlement while the first job\'s delivery signing gate is closing waits and is refused, also after a restart, with no second credit, evidence or delivery; the first job keeps its delivery', { timeout: START_DRAIN_DEADLINE_MS * 5 }, async (t) => {
  await Promise.all([
    sharedTransfer(t),
    // Without the settlement wait, job 2's claim is answered while job 1 holds the gate, and this row fails.
    assert.rejects(sharedTransfer(t, { changes: [WITHOUT_SETTLEMENT_WAIT] }), { message: /^job 2's claim waits while job 1 holds the signing gate/ }),
  ]);
});

// Only the two-sided build reads the packaged profile before it starts. The ordinary build starts as Phase 0 did.
const TWO_SIDED = TP1_PROFILE_REVISION !== 'TP-1';
const PROFILE_HINT = 'This installation is damaged. Reinstall the same version of the package and keep the data folder. Orders that are already paid go on after that.';

test('start and doctor give installation instructions only for the packaged profile', async (t) => {
  const { kit } = packageCopy(t, { endpoint: ENDPOINT });
  const profile = join(kit, 'PROFILE.json'), original = readFileSync(profile), marker = 'TEST-private-content';
  const data = join(kit, 'data');
  mkdirSync(data, { mode: 0o700 });
  const { main: run } = await import(pathToFileURL(join(kit, 'src/cli/main.mjs')).href);
  const changed = (fields) => writeFileSync(profile, JSON.stringify({ ...JSON.parse(original), ...fields }));
  for (const [name, prepare, code, cause] of [
    ['missing', () => {}, 'profile_file_unavailable', 'unavailable'],
    ['unreadable', () => mkdirSync(profile), 'profile_file_unavailable', 'unavailable'],
    ['invalid', () => writeFileSync(profile, marker), 'profile_file_invalid', 'invalid'],
    ['standard revision', () => changed({ standardRevision: marker }), 'profile_standard_revision_mismatch', 'conflict'],
    ['document versions', () => changed({ documentVersions: { CORE: marker } }), 'profile_versions_mismatch', 'conflict'],
    ['seller settings', () => writeFileSync(profile, original), 'profile_standard_revision_mismatch', 'conflict'],
  ]) {
    const local = name === 'seller settings', field = local ? 'profile.standardRevision' : 'PROFILE.json';
    const next = local ? 'stop' : 'operator';
    rmSync(profile, { recursive: true, force: true });
    prepare();
    writeConfig(data, { ...completeConfig(data), ...(local ? { profile: { standardRevision: '0'.repeat(40) } } : {}) });
    for (const command of ['start', 'doctor']) await t.test(`${command} with ${name}`, async () => {
      const stdout = callbackSink(), stderr = callbackSink();
      assert.equal(await run([command, '--data-dir', data], { stdout, stderr }), 1);
      assert.ok(!(stderr.text + stdout.text).includes(marker));
      if (command === 'start') {
        assert.deepEqual(JSON.parse(stderr.text), local || TWO_SIDED ? { code, field, cause, effect: 'none', next, ...(local ? {} : { hint: PROFILE_HINT }) }
          : { code: 'seller_identity_unavailable' });
      } else {
        const line = stdout.text.split('\n').find(row => row.startsWith('profile: '));
        // The profile check belongs to two-sided orders. An ordinary doctor has no such line, as in Phase 0.
        if (!TWO_SIDED) { assert.equal(line, undefined); return; }
        assert.ok(line.startsWith(`profile: FAIL ${code}{${field}}`), line);
        assert.ok(line.endsWith(` cause=${cause} effect=none next=${next}${local ? '' : ' hint=' + PROFILE_HINT}`), line);
        if (local) assert.ok(!stdout.text.includes(PROFILE_HINT));
      }
    });
  }
});

test('with a paid order open, start refuses a changed service text and says to restore the published one; with the text restored it starts and delivers the order once', { timeout: START_DRAIN_DEADLINE_MS * 3 }, async (t) => {
  await paidOrderAcrossRepair(t, false);
});

test('a paid order survives a kill and delivers once after the packaged profile is restored', { timeout: START_DRAIN_DEADLINE_MS * 3 }, async (t) => {
  await paidOrderAcrossRepair(t, true);
});

async function paidOrderAcrossRepair(t, repairProfile) {
  const world = await startChildWorld(t), [jobId] = CHILD_JOBS, child = runStartChild(world);
  const { jobs, states: [job] } = await committedJobs(world, child, [jobId]);
  const [payout] = job.agreement.terms.payoutBindings;
  // The buyer's transfer is on chain, and the seller stops before it is told of it.
  const { timestamp } = child.recordsOf('commitmentRead').at(-1).read.receipt.blockRef;
  const txHash = world.transfers.include({ payee: payout.payeeAddress, amountOs: job.amountOs, includedAt: Math.max(T0, Math.ceil(timestamp / 1000) * 1000) });
  child.signal(repairProfile ? 'SIGKILL' : 'SIGTERM');
  assert.deepEqual(await child.exited, repairProfile ? { code: null, signal: 'SIGKILL' } : EXITED_CLEANLY);
  const published = world.config, sent = world.node.broadcasts.length;
  if (repairProfile) {
    const file = join(world.kit, 'PROFILE.json'), original = readFileSync(file);
    rmSync(file);
    // The ordinary build goes on to deliver without the file.
    if (TWO_SIDED) {
      const damaged = runStartChild(world);
      assert.equal((await damaged.exited).code, 1);
      assert.deepEqual(JSON.parse(damaged.stderr.text.trimEnd().split('\n').at(-1)), {
        code: 'profile_file_unavailable', field: 'PROFILE.json', cause: 'unavailable', effect: 'none', next: 'operator', hint: PROFILE_HINT,
      });
      writeFileSync(file, original);
    }
  } else {
    writeConfig(world.dataDirectory, { ...published, service: { ...published.service, text: `${published.service.text} changed` } });
    const changed = runStartChild(world);
    assert.equal((await changed.exited).code, 1);
    assert.equal(changed.stderr.text, '{"code":"listing_expected_size_mismatch","hint":"restore-published-service"}\n');
    writeConfig(world.dataDirectory, published);
  }
  assert.equal(world.node.broadcasts.length, sent, 'the refused start sent nothing');
  const next = runStartChild(world);
  jobs.moveTo(await next.host());
  approveEachAsk(world, next);
  const answers = [await jobs.pay(jobId, { txHash }), await jobs.pay(jobId, { txHash })];
  assert.deepEqual(answers.map(({ status, body }) => [status, body.status]), [[200, 'payment-evidenced'], [200, 'payment-evidenced']], JSON.stringify(answers.map(({ body }) => body)));
  assert.deepEqual(paidWrites(world, jobId), { evidence: 1, deliverable: 1 }, 'one payment record and one delivery');
  next.signal('SIGTERM');
  assert.deepEqual(await next.exited, EXITED_CLEANLY);
}

// The records of `jobId`'s effect lane that belong to `operationId`, in order.
const operationRecords = (world, jobId, operationId) => {
  const lane = join(world.dataDirectory, 'effects', `job-${jobId}`);
  return readdirSync(lane).sort().map((name) => JSON.parse(readFileSync(join(lane, name), 'utf8'))).filter((record) => record.operationId === operationId);
};
// The fixture node's confirm and broadcast requests from the `from`-th request on.
const signingRequestsFrom = (world, from) => world.https.requests.slice(from).filter(({ message }) => SIGNING_STEPS.includes(message));
// The hook's records of a signature hold, in the order each hold must show them: the gate closes while the signer's answer, or the
// stop check after it, is still pending.
const HOLD_EVENTS = ['signatureHeld', 'signatureReturned', 'stopCheckHeld', 'stopCheckAnswered', 'gateClosed'];
const HELD_UNTIL_CLOSE = { 'evidence-signature': ['signatureHeld', 'gateClosed', 'signatureReturned'], 'final-stop-check': ['signatureHeld', 'stopCheckHeld', 'gateClosed', 'stopCheckAnswered'] };
// The cause the boundary keeps for a signature the closed host gate refused.
const GATE_CLOSED_CAUSE = { code: 'seller_stopped', message: 'seller_stopped: host-closed' };

// A paid job's settlement evidence signature held by the child's hook (`hold`) across SIGTERM until the host's effect gate closed,
// then the next start on the same directory.
async function signatureAtClosedGate(t, hold) {
  const world = await startChildWorld(t), [jobId] = CHILD_JOBS, child = runStartChild(world, { hold });
  const { jobs } = await committedJobs(world, child, [jobId]);
  const sentBefore = world.https.requests.length, paying = jobs.pay(jobId);
  paying.catch(() => {});
  const { operationId } = await child.recorded('signatureHeld');
  child.signal('SIGTERM');
  assert.deepEqual(await child.exited, EXITED_CLEANLY);
  assert.deepEqual(child.records().map(({ event }) => event).filter((event) => HOLD_EVENTS.includes(event)), HELD_UNTIL_CLOSE[hold], `${hold}: the gate closed while the hold was pending`);
  const records = operationRecords(world, jobId, operationId);
  assert.deepEqual(records.map(({ state }) => state), ['signed', 'signed-held'], `${hold}: the signature is kept, then held`);
  const [signed, held] = records, bytes = Buffer.from(signed.bytes, 'base64');
  assert.ok(bytes.length > 0 && createHash('sha256').update(bytes).digest('hex') === signed.artifactHash, `${hold}: the signed record keeps the exact signed bytes`);
  assert.deepEqual({ artifactHash: held.artifactHash, ...held.cause }, { artifactHash: signed.artifactHash, ...GATE_CLOSED_CAUSE }, `${hold}: the closed gate, not a timer, refused it`);
  assert.deepEqual(signingRequestsFrom(world, sentBefore), [], `${hold}: no confirmTx or broadcastTx after the payment`);
  assert.deepEqual(paidWrites(world, jobId), { evidence: 0, deliverable: 0 }, `${hold}: nothing was broadcast for it`);

  const restartedFrom = world.https.requests.length, next = runStartChild(world);
  await next.host();
  next.signal('SIGTERM');
  assert.deepEqual(await next.exited, EXITED_CLEANLY);
  assert.deepEqual(operationRecords(world, jobId, operationId), records, `${hold}: after restart the signature is still kept and held`);
  assert.deepEqual(signingRequestsFrom(world, restartedFrom), [], `${hold}: and the next start transmits nothing`);
  assert.deepEqual(paidWrites(world, jobId), { evidence: 0, deliverable: 0 });
}

test('a signature that returns after the gate closed at shutdown, including a gate closure while the final stop check is pending, is retained and never transmitted', { timeout: START_DRAIN_DEADLINE_MS * 5 }, async (t) => {
  await Promise.all(['evidence-signature', 'final-stop-check'].map((hold) => signatureAtClosedGate(t, hold)));
});


// Drive runStartChild with a controlled process. Only the synchronous spawn is replaced.
// The file, snapshots, waiters, exit listener and test cleanup belong to runStartChild.
function recordWorld(t) {
  const kit = mkdtempSync(join(tmpdir(), 'TEST-start-records-')), checks = [];
  t.after(() => rmSync(kit, { recursive: true, force: true }));
  const world = { kit, dataDirectory: join(kit, 'seller'), https: {}, t: { after: (check) => checks.push(check) } };
  const cleanup = async () => { for (const check of checks.splice(0)) await check(); };
  t.after(cleanup);
  return { world, cleanup };
}

function recordWriter({ world }) {
  const writer = new EventEmitter(), finish = (code = 0, signal = null) => writer.emit('exit', code, signal);
  writer.stdout = new PassThrough();
  writer.stderr = new PassThrough();
  writer.kill = (signal) => finish(null, signal);
  let file;
  const spawn = childProcess.spawn;
  childProcess.spawn = (_command, _args, { env }) => {
    file = JSON.parse(env.DACS_SELLER_TEST_START_CHILD).recordFile;
    return writer;
  };
  syncBuiltinESMExports();
  try {
    const child = runStartChild(world, { nowMs: 0 });
    return { child, writer, file, append: (part) => appendFileSync(file, part), finish };
  } finally {
    childProcess.spawn = spawn;
    syncBuiltinESMExports();
  }
}

const firstRow = '{"event":"read","text":"first"}\n';
const readRow = { event: 'read', text: 'first' };

test('start child records keep a split character and a parseable tail pending until LF', async (t) => {
  const { child, append, finish } = recordWriter(recordWorld(t));
  const next = Buffer.from('{"event":"read","text":"café"}'), split = next.indexOf('é') + 1;
  append(firstRow + '{"event":"other"}\n');
  append(next.subarray(0, split));
  assert.deepEqual(child.records(), [readRow, { event: 'other' }]);
  assert.deepEqual(await child.recorded('read'), readRow);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const second = child.recorded('read', 2);
  append(next.subarray(split));
  t.mock.timers.runAll();
  assert.deepEqual(await child.recorded('read'), readRow);
  assert.equal(await Promise.race([second, 'pending']), 'pending');
  assert.deepEqual(child.recordsOf('read'), [readRow]);
  append('\n' + firstRow + '{"event":');
  t.mock.timers.runAll();
  const complete = { event: 'read', text: 'café' };
  assert.deepEqual(await second, complete);
  assert.deepEqual(child.recordsOf('read'), [readRow, complete, readRow]);
  const fourth = child.recorded('read', 4);
  append('"read"}\n');
  finish();
  await child.exited;
  t.mock.timers.runAll();
  assert.deepEqual(await fourth, { event: 'read' });
});

test('start child records preserve clean exit outcomes and empty histories', async (t) => {
  const scope = recordWorld(t), empty = recordWriter(scope), refused = recordWriter(scope);
  assert.deepEqual(empty.child.records(), []);
  empty.finish();
  assert.deepEqual(await empty.child.exited, EXITED_CLEANLY);
  assert.equal(await empty.child.recorded('missing'), undefined);
  refused.append(firstRow);
  assert.deepEqual(refused.child.records(), [readRow]);
  refused.finish(1);
  assert.deepEqual(await refused.child.exited, { code: 1, signal: null });
  assert.equal(await refused.child.recorded('read', 2), undefined);
  await scope.cleanup();
});

test('start child records reject malformed complete lines before filtering', async (t) => {
  for (const bad of ['{\n' + firstRow, firstRow + ' \n', firstRow + 'bad\n{', Buffer.from([34, 255, 34, 10])]) {
    const scope = recordWorld(t), { child, append, finish } = recordWriter(scope);
    append(bad);
    let failure;
    assert.throws(() => child.recordsOf('read'), (error) => {
      failure = error;
      return /live.*line/.test(error.message) && (error.cause instanceof SyntaxError || error.cause instanceof TypeError);
    });
    await assert.rejects(child.recorded('missing'), (error) => error === failure);
    finish(1);
    await assert.rejects(child.exited, (error) => error === failure);
    await assert.rejects(scope.cleanup(), (error) => error === failure);
  }
});

test('start child records retain a losing poll failure after a clean final read', async (t) => {
  const scope = recordWorld(t), { child, file, append, finish } = recordWriter(scope);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const waiting = child.recorded('read');
  assert.equal(await Promise.race([waiting, 'response']), 'response');
  append('broken\n');
  t.mock.timers.runAll();
  await assert.rejects(waiting, /live.*line 1/);
  writeFileSync(file, firstRow);
  finish();
  await assert.rejects(scope.cleanup(), /live.*line 1/);
});

test('start child records fail if the file disappears', async (t) => {
  const scope = recordWorld(t), { child, file, append, finish } = recordWriter(scope);
  append(firstRow);
  assert.deepEqual(await child.recorded('read'), readRow);
  rmSync(file);
  finish();
  const missing = (error) => /final.*line 1/.test(error.message) && error.cause?.code === 'ENOENT' && error.cause.path === file;
  await assert.rejects(child.exited, missing);
  await assert.rejects(scope.cleanup(), missing);
});

test('start child records reject bad final bytes on every exit path', async (t) => {
  for (const [tail, code, signal, problem] of [
    ['{"event":', 0, null, /final.*unterminated/],
    ['{"event":"read"}', 1, null, /final.*unterminated/],
    [' ', null, 'SIGKILL', /final.*unterminated/],
    ['bad\n', 1, null, /final.*line 2/],
    [Buffer.from([34, 195, 34, 10]), 0, null, /final.*line 2/],
  ]) {
    const scope = recordWorld(t), { child, append, finish } = recordWriter(scope);
    append(firstRow);
    assert.deepEqual(await child.recorded('read'), readRow);
    append(tail);
    finish(code, signal);
    await assert.rejects(child.exited, { message: problem, outcome: { code, signal } });
    await assert.rejects(child.recorded('read'), problem);
    assert.throws(child.records, problem);
    await assert.rejects(scope.cleanup(), problem);
  }
});

test('start child records keep holder, refusal and restart histories separate', async (t) => {
  const scope = recordWorld(t), holder = recordWriter(scope), contender = recordWriter(scope);
  holder.append('{"event":"commitmentRead"');
  assert.deepEqual(holder.child.records(), []);
  contender.finish(1);
  assert.deepEqual(await contender.child.exited, { code: 1, signal: null });
  holder.append(',"read":"old"}\n');
  holder.finish(null, 'SIGKILL');
  assert.deepEqual(await holder.child.exited, { code: null, signal: 'SIGKILL' });
  const next = recordWriter(scope);
  next.append('{"event":"commitmentRead","read":"new"}\n');
  next.finish();
  await next.child.exited;
  await scope.cleanup();
  holder.child.records()[0].read = 'changed';
  assert.equal(holder.child.recordsOf('commitmentRead')[0].read, 'old');
  assert.equal(next.child.recordsOf('commitmentRead')[0].read, 'new');
});

test('start child records check every abandoned writer outside the expected failure', async (t) => {
  const scope = recordWorld(t), one = recordWriter(scope);
  let cleaned = false;
  scope.world.t.after(() => { cleaned = true; });
  const two = recordWriter(scope);
  one.append(firstRow);
  assert.deepEqual(one.child.records(), [readRow]);
  await assert.rejects(async () => { throw new Error('expected assertion'); }, /^Error: expected assertion$/);
  one.append('true');
  two.append('bad\n');
  await assert.rejects(scope.cleanup(), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors.length, 2);
    assert.match(error.errors[0].message, /final.*unterminated/);
    assert.match(error.errors[1].message, /final.*line 1/);
    return true;
  });
  assert.ok(cleaned, 'a record failure must not skip the next world’s cleanup');
  assert.equal(existsSync(one.file) || existsSync(two.file), false);
});

test('start child records reject a spawn failure without waiting for exit', async (t) => {
  const scope = recordWorld(t), { child, writer } = recordWriter(scope);
  const failure = new Error('spawn failed');
  writer.emit('error', failure);
  await assert.rejects(child.exited, (error) => error === failure);
  await assert.rejects(scope.cleanup(), (error) => error === failure);
});

// A small command on the same real pseudo-terminal. It writes one more line on stop.
async function terminalWriter(scope) {
  const { world } = scope, command = join(world.kit, 'writer.cjs');
  writeFileSync(command, `#!${process.execPath}
const { appendFileSync } = require('node:fs');
const { recordFile } = JSON.parse(process.env.DACS_SELLER_TEST_START_CHILD);
const record = (event) => appendFileSync(recordFile, JSON.stringify({ event, pid: process.pid }) + '\\n');
process.on('SIGTERM', () => { record('late'); process.exit(0); });
process.stdin.once('data', () => {
  appendFileSync(recordFile, '{"event":"pending"}');
  console.log('fragment written');
});
record('terminal');
console.log('started');
`, { mode: 0o700 });
  const executable = process.execPath;
  let child;
  try {
    process.execPath = command;
    child = runStartChild(world, { terminal: true, nowMs: 0 });
  } finally { process.execPath = executable; }
  await child.stdout.written(/started/);
  assert.match(child.stdout.text, /started/);
  return child;
}

test('start child records include the terminal writer’s last append', async (t) => {
  const child = await terminalWriter(recordWorld(t)), { pid } = await child.recorded('terminal');
  assert.notEqual(child.pid, pid);
  child.signal('SIGTERM');
  assert.deepEqual(await child.exited, EXITED_CLEANLY);
  assert.deepEqual(child.records(), [{ event: 'terminal', pid }, { event: 'late', pid }]);
});

test('start child records withhold valid JSON and reject it on forced terminal cleanup without LF', async (t) => {
  const scope = recordWorld(t), child = await terminalWriter(scope);
  child.type('write\n');
  await child.stdout.written(/fragment written/);
  assert.match(child.stdout.text, /fragment written/);
  assert.deepEqual(child.recordsOf('pending'), []);
  await assert.rejects(scope.cleanup(), /final.*unterminated/);
  await assert.rejects(child.exited, /final.*unterminated/);
});

test('start child records fail on early terminal wrapper loss', async (t) => {
  const scope = recordWorld(t), child = await terminalWriter(scope);
  process.kill(child.pid, 'SIGKILL');
  await assert.rejects(child.exited, /terminal.*unverified/);
  await assert.rejects(scope.cleanup(), /terminal.*unverified/);
});
