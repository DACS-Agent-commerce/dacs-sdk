// The README install's seller commands run from the prepared consumer (DACS_SELLER_SMOKE_DIR) as this test's own user, each world
// with its own HTTPS fixture node: `init`, `status`, `approvals list` and `listing publish` reach their handlers; `start` with a
// complete seller.json reaches the unpublished-Listing refusal, and with the receipt fee pair or enrollment pin left out stops at
// its own config refusal; the packed guard, off as shipped, refuses `listing publish` and `start` before any read. Every guard-on
// `start` here stops before its first node read. These tests run only through npm run seller:templates-test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cliFixtureLoader, installedGuardUrl } from '../helpers/cli-fixture-loader.mjs';
import { startHttpsCliFixtureNode } from '../helpers/cli-https-fixture-node.mjs';
import { makeFixtureDeploymentRecord } from '../helpers/fixture-deployment-record.mjs';
import { FIXTURE_ENROLLMENT_KEY, FIXTURE_START_CEILINGS, closeInReverse, preparePrepublicationSeller, rewriteSellerStartConfig, runInstalledBin, runSellerUserChild,
  sellerChildMode } from '../helpers/installed-cli-world.mjs';

const { SELLER_CONFIG_FILE, SELLER_KEY_FILE, assertConfigBindsDirectory, parseSellerConfig } = await import('../../src/cli/config.mjs');
const { SELLER_POLICY_DEFAULTS } = await import('../../src/devnet-demo/operator-approval.mjs');
const { SELLER_STATE_LOCK_FILE } = await import('../../src/devnet-demo/seller-state-lock.mjs');

const PUBLIC_ORIGIN = 'https://seller.example.invalid';
const TEST_TIMEOUT_MS = 600_000;
const PRIVATE_FILE_MODE = 0o600;
const INSTALLED_SELLER = ['node_modules', '@kynesyslabs', 'dacs-seller'];
const STATUS_SECTIONS = ['guard', 'kill', 'suspensions', 'lock', 'approvals'];
// Installed commands run with no fixture loader: only PATH and TMPDIR, so no loader import, network trap or extra CA.
const NO_FIXTURE_LOADER = Object.freeze({ env: Object.freeze({}) });

function preparedConsumer() {
  assert.ok(process.env.DACS_SELLER_SMOKE_DIR, 'set DACS_SELLER_SMOKE_DIR to a directory made by npm run seller:prepare -- <dir>');
  return realpathSync(process.env.DACS_SELLER_SMOKE_DIR);
}

function privateWork(t) {
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-readme-install-')));
  chmodSync(work, 0o700);
  t.after(() => rmSync(work, { recursive: true, force: true }));
  return work;
}

const installedModuleUrl = (app, ...segments) => pathToFileURL(realpathSync(join(app, ...INSTALLED_SELLER, ...segments))).href;
const portOf = (node) => Number(new URL(node.rpcUrl).port);
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
// The child's one refusal line on stderr, parsed.
const refusalOf = (stderr) => JSON.parse(stderr.split('\n').findLast((line) => line.startsWith('{')));

// Every entry under `directory`, sorted, each with its file's SHA-256, or its kind.
const directorySnapshot = (directory) => readdirSync(directory, { recursive: true }).sort().map((name) => {
  const stat = lstatSync(join(directory, name));
  return [name, stat.isFile() ? sha256(readFileSync(join(directory, name))) : stat.isDirectory() ? 'directory' : 'other'];
});

/**
 * One same-user world in its own private directory `label` under `work`: a fresh HTTPS fixture node, a loader admitting its port
 * and trusting its CA (with a test-only deployment record for `start` children when `startRecord`), and preparePrepublicationSeller's
 * seller on that node. The node and the world close through `defer`, node last.
 */
async function sameUserWorld({ app, work, defer, label, startRecord }) {
  const directory = join(work, label);
  mkdirSync(directory, { mode: 0o700 });
  const node = await startHttpsCliFixtureNode({ directory, stateFile: join(directory, 'chain.json') });
  defer(() => node.close());
  const fixtureRecord = startRecord ? makeFixtureDeploymentRecord({ rpcUrl: node.rpcUrl, now: Date.now(), directory: join(directory, 'deployment-record') }) : undefined;
  const loader = cliFixtureLoader({ app, work: directory, allowedPorts: [portOf(node)], nodeCa: node.caFile, fixtureRecord });
  assert.equal(sellerChildMode(loader.env), 'same-user');
  const world = await preparePrepublicationSeller({ app, work: directory, fixtureNode: node, loader, publicOrigin: PUBLIC_ORIGIN });
  defer(() => world.close());
  assert.equal(world.node, node);
  return { directory, node, loader, world };
}

// sameUserWorld with its seller.json completed for `start` by rewriteSellerStartConfig; resolves it with that complete `config`.
async function completeStartWorld(options) {
  const scene = await sameUserWorld({ ...options, startRecord: true });
  const { dataDirectory } = scene.world;
  const rewritten = await rewriteSellerStartConfig({ app: options.app, work: scene.directory, dataDirectory, loader: scene.loader,
    enrollmentAttestationKey: FIXTURE_ENROLLMENT_KEY, receiptFeeCeilings: FIXTURE_START_CEILINGS });
  assert.deepEqual([rewritten.configPath, rewritten.mode, rewritten.config.enrollmentAttestationKey, rewritten.config.receiptFeeCeilings],
    [join(dataDirectory, SELLER_CONFIG_FILE), PRIVATE_FILE_MODE, FIXTURE_ENROLLMENT_KEY, { ...FIXTURE_START_CEILINGS }]);
  return { ...scene, config: rewritten.config };
}

// Writes `config` whole as seller.json of `dataDirectory` through the same-user child, and checks it is this user's, mode 0600.
async function writeWholeConfig({ dataDirectory, config, loader }) {
  const { configStat } = await runSellerUserChild({ operation: 'writeSellerConfig', input: { dataDirectory, config }, env: loader.env, mode: 'same-user' });
  assert.deepEqual([configStat.uid, configStat.mode], [process.getuid(), PRIVATE_FILE_MODE]);
}

/**
 * Runs the installed `start` of `scene`'s world under its loader, and checks what every guard-on start here leaves: exit 1 with no
 * listener, the installed guard and deployment qualification modules served substituted to that child, no node read, no chain
 * write, no state lock left and the key unchanged. Resolves the child's refusal line.
 */
async function refusedStart(app, { directory, node, loader, world }) {
  const readsBefore = node.reads().length, keyBefore = readFileSync(join(world.dataDirectory, SELLER_KEY_FILE));
  const started = await runInstalledBin({ app, work: directory, loader, args: ['start', '--data-dir', world.dataDirectory] });
  assert.equal(started.status, 1, started.stderr);
  assert.doesNotMatch(started.stdout, /^listening: /m);
  const substituted = loader.transcript().moduleSubstitutions.filter((record) => record.pid === started.pid).map((record) => record.url);
  for (const url of [installedGuardUrl(app), installedModuleUrl(app, 'src', 'devnet-demo', 'deployment-qualification.mjs')]) assert.ok(substituted.includes(url), url);
  assert.deepEqual([node.reads().length - readsBefore, node.chainWrites(), existsSync(join(world.dataDirectory, SELLER_STATE_LOCK_FILE))], [0, 0, false]);
  assert.deepEqual(readFileSync(join(world.dataDirectory, SELLER_KEY_FILE)), keyBefore);
  return refusalOf(started.stderr);
}

const publicationOf = (scene) => runSellerUserChild({ operation: 'inspectSellerState', input: { dataDirectory: scene.world.dataDirectory,
  listingId: scene.world.config.listing.listingId }, env: scene.loader.env, mode: 'same-user' }).then(({ publication }) => publication);

// A fresh world whose seller.json is the complete start config with `change` applied, written whole; `start` must refuse it with
// `expected` and leave the data directory as it was.
async function assertStartConfigRefused(t, label, change, expected) {
  const app = preparedConsumer(), work = privateWork(t), defer = closeInReverse(t);
  const scene = await sameUserWorld({ app, work, defer, label, startRecord: true });
  const config = { ...scene.world.config, enrollmentAttestationKey: FIXTURE_ENROLLMENT_KEY, receiptFeeCeilings: { ...FIXTURE_START_CEILINGS } };
  change(config);
  await writeWholeConfig({ dataDirectory: scene.world.dataDirectory, config, loader: scene.loader });
  const before = directorySnapshot(scene.world.dataDirectory);
  assert.deepEqual(await refusedStart(app, scene), expected, label);
  assert.deepEqual(directorySnapshot(scene.world.dataDirectory), before, label);
}

test('start with complete seller config refuses an unpublished Listing', { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const app = preparedConsumer(), defer = closeInReverse(t);
  const scene = await completeStartWorld({ app, work: privateWork(t), defer, label: 'complete' });
  assert.equal((await refusedStart(app, scene)).code, 'seller_listing_unpublished');
  assert.deepEqual(await publicationOf(scene), []);
});

test('start reports the missing receipt pair', { timeout: TEST_TIMEOUT_MS }, async (t) => {
  await assertStartConfigRefused(t, 'no-pair', (config) => { delete config.receiptFeeCeilings; },
    { code: 'seller_config_incomplete', field: 'receiptFeeCeilings.payFeeCeilingOs,receiptFeeCeilings.anchorFeeCeilingOs' });
});

test('start rejects each partial receipt pair', { timeout: TEST_TIMEOUT_MS }, async (t) => {
  for (const kept of ['anchorFeeCeilingOs', 'payFeeCeilingOs']) {
    await assertStartConfigRefused(t, `only-${kept}`, (config) => { config.receiptFeeCeilings = { [kept]: FIXTURE_START_CEILINGS[kept] }; },
      { code: 'seller_config_invalid', field: 'receiptFeeCeilings' });
  }
});

test('start reports the missing enrollment pin', { timeout: TEST_TIMEOUT_MS }, async (t) => {
  await assertStartConfigRefused(t, 'no-pin', (config) => { delete config.enrollmentAttestationKey; },
    { code: 'seller_config_incomplete', field: 'enrollmentAttestationKey' });
});

test('installed seller commands reach their handlers in same-user fixture worlds', { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const app = preparedConsumer(), work = privateWork(t), defer = closeInReverse(t);
  const adoption = await sameUserWorld({ app, work, defer, label: 'adoption', startRecord: false });

  // init in an empty private directory: the key and seller.json, private and this user's, the config bound to that directory.
  const parent = join(work, 'init');
  mkdirSync(parent, { mode: 0o700 });
  const dataDirectory = join(parent, 'data');
  const init = await runInstalledBin({ app, work: adoption.directory, loader: adoption.loader, args: ['init', '--data-dir', dataDirectory] });
  assert.equal(init.status, 0, init.stderr);
  assert.match(init.stdout, /^claim: \S+\naddress: \S+\n$/);
  for (const name of [SELLER_KEY_FILE, SELLER_CONFIG_FILE]) {
    const stat = lstatSync(join(dataDirectory, name));
    assert.deepEqual([stat.isFile(), stat.uid, stat.mode & 0o077], [true, process.getuid(), 0], name);
  }
  assertConfigBindsDirectory(parseSellerConfig(readFileSync(join(dataDirectory, SELLER_CONFIG_FILE))), dataDirectory);

  // listing publish adopts the Listing the node holds over an admitted connection to it, recording stage 5 with no chain write.
  const readsBefore = adoption.node.reads().length, connectionsBefore = adoption.loader.transcript().connections.length;
  const published = await runInstalledBin({ app, work: adoption.directory, loader: adoption.loader, args: ['listing', 'publish', '--data-dir', adoption.world.dataDirectory] });
  assert.equal(published.status, 0, published.stderr);
  assert.ok(adoption.node.reads().length > readsBefore, 'the adoption read the node');
  assert.ok(adoption.loader.transcript().connections.slice(connectionsBefore).some((record) => record.admitted && record.port === portOf(adoption.node)));
  const adopted = (await publicationOf(adoption)).at(-1);
  assert.deepEqual([adopted?.stage, adopted?.origin, adoption.node.chainWrites()], [5, 'adopted', 0]);

  // status and approvals list in a complete start world: their reports, with nothing from the key.
  const complete = await completeStartWorld({ app, work, defer, label: 'complete' });
  const run = (args) => runInstalledBin({ app, work: complete.directory, loader: complete.loader, args: [...args, '--data-dir', complete.world.dataDirectory] });
  const status = await run(['status']);
  assert.equal(status.status, 0, status.stderr);
  assert.deepEqual(status.stdout.split('\n').filter((line) => /^[a-z]+: /.test(line)).map((line) => line.split(':')[0]), STATUS_SECTIONS);
  const keyText = readFileSync(join(complete.world.dataDirectory, SELLER_KEY_FILE), 'utf8');
  assert.ok(!status.stdout.includes(keyText.trim()) && Object.values(JSON.parse(keyText)).every((value) => typeof value !== 'string' || !status.stdout.includes(value)));
  const approvals = await run(['approvals', 'list']);
  assert.equal(approvals.status, 0, approvals.stderr);
  const report = JSON.parse(approvals.stdout);
  assert.deepEqual([report.format, report.complete, report.asks.entries, report.held.entries], ['dacs-seller-approvals/v1', true, [], []]);
});

test('guard-off commands refuse before fixture reads', { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const app = preparedConsumer(), work = privateWork(t), defer = closeInReverse(t);
  const { kitOperationAdmitted } = await import(installedGuardUrl(app));
  assert.equal(kitOperationAdmitted(), false, 'the installed package bytes keep the guard off');
  const complete = await completeStartWorld({ app, work, defer, label: 'complete' });
  // A fresh directory made by the installed init, holding the complete config rebound to it and no stage.
  const parent = join(work, 'guard-off');
  mkdirSync(parent, { mode: 0o700 });
  const dataDirectory = join(parent, 'data');
  assert.equal((await runInstalledBin({ app, work: parent, loader: NO_FIXTURE_LOADER, args: ['init', '--data-dir', dataDirectory] })).status, 0);
  await writeWholeConfig({ dataDirectory, config: { ...complete.config, dataDirectory, keyPath: join(dataDirectory, SELLER_KEY_FILE) }, loader: complete.loader });
  const before = directorySnapshot(dataDirectory), readsBefore = complete.node.reads().length;
  const assertUntouched = (label) => assert.deepEqual([directorySnapshot(dataDirectory), complete.node.reads().length], [before, readsBefore], label);

  for (const command of [['listing', 'publish'], ['start']]) {
    const refused = await runInstalledBin({ app, work: parent, loader: NO_FIXTURE_LOADER, args: [...command, '--data-dir', dataDirectory] });
    assert.deepEqual([refused.status, refusalOf(refused.stderr).code], [1, 'kit_operation_guard_off'], command.join(' '));
    assertUntouched(command.join(' '));
  }

  // The installed runListingPublish called directly refuses the same way and writes nothing.
  const [{ runListingPublish }, identity] = await Promise.all([import(installedModuleUrl(app, 'src', 'cli', 'listing-publish.mjs')),
    import(installedModuleUrl(app, 'src', 'cli', 'node-identity.mjs'))]);
  let written = '';
  await assert.rejects(runListingPublish({ dataDirectory, stdout: { write: (text) => { written += text; } }, identity }), { code: 'kit_operation_guard_off' });
  assert.equal(written, '');
  assertUntouched('direct runListingPublish');
});

test('seller config refuses a per-write cap above the default and admits changed hourly values', { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const app = preparedConsumer(), defer = closeInReverse(t);
  const scene = await completeStartWorld({ app, work: privateWork(t), defer, label: 'fees' });
  const { maxWriteTotalOs, maxWritesPerHour, maxTotalOsPerHour } = SELLER_POLICY_DEFAULTS;
  const startWith = async (sellerApproval) => {
    await writeWholeConfig({ dataDirectory: scene.world.dataDirectory, config: { ...scene.config, sellerApproval }, loader: scene.loader });
    return refusedStart(app, scene);
  };
  assert.deepEqual(await startWith({ mode: 'policy', maxWriteTotalOs: (BigInt(maxWriteTotalOs) + 1n).toString() }),
    { code: 'seller_config_invalid', field: 'sellerApproval.maxWriteTotalOs' });
  // Half the default hourly limits, then double them.
  const changedHourly = [[maxWritesPerHour / 2, BigInt(maxTotalOsPerHour) / 2n], [maxWritesPerHour * 2, BigInt(maxTotalOsPerHour) * 2n]];
  for (const hourly of changedHourly.map(([writes, total]) => ({ maxWritesPerHour: writes, maxTotalOsPerHour: total.toString() }))) {
    assert.equal((await startWith({ mode: 'policy', maxWriteTotalOs, ...hourly })).code, 'seller_listing_unpublished', JSON.stringify(hourly));
  }
});
