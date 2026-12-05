// `dacs-seller start`: the command's order, refusals, printed lines, signals and exits, and the stores a start leaves. Start runs
// in this process over the purchase world's CLI fixture node (helpers/cli-start-run.mjs), through `main` where the printed line
// matters; a SIGTERM is emitted to this process, which only start listens for. Where start ends the process, `process.exit` is a
// recording double. The guard-off bin row runs the bin in a child with no guard loader. The rows "through the bin", and the
// signal, lock and held-write rows, run the shipped bin from a test copy of the package in a child against the same fixture
// node served over HTTPS (helpers/cli-start-child.mjs), and drive its buyer from this process.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { callbackSink, fixtureIdentity, hostStarts, routeStatus, runStart, runStartOver, sendStop, startEvidence, useWorldNode } from './helpers/cli-start-run.mjs';

const { purchaseWorld } = await import('./helpers/cli-start-purchase-world.mjs');
const { DEPLOYMENT_MAX_AGE_MS, approveAsk, packageCopy, runStartChild, startChildWorld } = await import('./helpers/cli-start-child.mjs');
const { T0 } = await import('./helpers/seller-node-wallet-world.mjs');
const { approverCalls, walletSessionCalls } = await import('./helpers/cli-start-factory-stand-ins.mjs');
const { FIXTURE_RECEIPT_FEE_CEILINGS } = await import('./helpers/cli-start-world.mjs');
const { FIXTURE_MNEMONIC, keyRecordBytes } = await import('./helpers/seller-node-wallet-world.mjs');
const { writeConfig } = await import('./helpers/listing-publish-world.mjs');
const { main } = await import('../src/cli/main.mjs');
const { START_DRAIN_DEADLINE_MS, START_DRAIN_PERIOD_MS } = await import('../src/cli/start.mjs');
const { START_SOURCE_STORE_INVENTORY } = await import('../src/cli/start-source-stores.mjs');
const { SELLER_CONFIG_FILE, SELLER_KEY_FILE, parseSellerConfig } = await import('../src/cli/config.mjs');
const { createSellerCapabilityFactory } = await import('../src/cli/seller-composition.mjs');
const { listingRefusal } = await import('../src/cli/listing-publication-record.mjs');
const { generateWalletMnemonic } = await import('../src/cli/node-identity.mjs');
const { acquireSellerStateLock, SELLER_STATE_LOCK_FILE } = await import('../src/devnet-demo/seller-state-lock.mjs');
const guard = await import('../src/kit-operation-guard.mjs');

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

test('start refuses with the guard off before the journal or listener opens, through the bin, a direct import of start and a direct import of the capability factory', async (t) => {
  const world = await purchaseWorld(t);
  const before = snapshot(world.dataDirectory);
  const nodeOptions = (process.env.NODE_OPTIONS ?? '').split(' ').filter((option) => option !== '' && !option.includes('kit-guard-fixture.mjs')).join(' ');
  const child = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', binPath, 'start', '--data-dir', world.dataDirectory],
    { cwd: packageDirectory, encoding: 'utf8', timeout: CHILD_TIMEOUT_MS, env: { ...process.env, NODE_OPTIONS: nodeOptions } });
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
  assert.equal(run.stdout.text, `listening: ${run.host.url}\npublic origin: ${world.config.publicOrigin}\n`);
  assert.equal(hostStarts.at(-1).args[0].dataDirectory, world.dataDirectory);
  const { result } = startEvidence.builds.at(-1);
  assert.equal(typeof result.signer.sign, 'function');
  for (const role of ['readOnlyAnswerSigner', 'integritySigner']) assert.ok(result.signer[role], `the host's signer is the key's roles object, with ${role}`);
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
const EXITED_CLEANLY = { code: 0, signal: null };
const SIGNING_STEPS = ['confirmTx', 'broadcastTx'];
// A child row's bound: its starts, requests and stops take seconds.
const CHILD_TEST = { timeout: 120_000 };

// What each approval-ledger line records: a policy decision, a manual answer, a sign authorization or an attempt's outcome.
const ledgerSteps = (world) => world.ledger().lines.map((line) => {
  if (line.format === SIGN_FORMAT) return 'sign';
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
  assert.equal(child.stdout.text, `listening: ${host.url}\npublic origin: ${world.config.publicOrigin}\n`);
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
  while (await routeStatus(host, '/ready') === 200);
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
