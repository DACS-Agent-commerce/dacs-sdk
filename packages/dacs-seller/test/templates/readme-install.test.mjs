// The README install's seller commands run from the prepared consumer (DACS_SELLER_SMOKE_DIR) as this test's own user, each world
// with its own HTTPS fixture node: `init`, `status`, `approvals list` and `listing publish` reach their handlers; `start` with a
// complete seller.json reaches the unpublished-Listing refusal, and with the receipt fee pair or enrollment pin left out stops at
// its own config refusal; the packed guard, served off by the test-only loader, refuses `listing publish` and `start` before any read. Every guard-on
// `start` here stops before its first node read.
// The last test runs the README install itself as the seller account under systemd, with Caddy, on a disposable GitHub-hosted
// runner only; anywhere else it checks the README reader and its own command mapping, then fails `disposable_runner_required`.
// These tests run only through npm run seller:templates-test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync,
  writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { tmpdir, userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { canonicalize } from '@kynesyslabs/dacs';
import { runtimeKey } from '../../../../scripts/prepare-seller-consumer.mjs';
import { freePort } from '../helpers/caddy-harness.mjs';
import { cliFixtureLoader, installedGuardUrl } from '../helpers/cli-fixture-loader.mjs';
import { heldNodeOptions } from '../helpers/kit-guard-fixture-register.mjs';
import { startHttpsCliFixtureNode } from '../helpers/cli-https-fixture-node.mjs';
import { makeFixtureDeploymentRecord } from '../helpers/fixture-deployment-record.mjs';
import { FIXTURE_ENROLLMENT_KEY, FIXTURE_START_CEILINGS, childEnvironment, closeInReverse, preparePrepublicationSeller, rewriteSellerStartConfig, runInstalledBin, runSellerUserChild,
  sellerChildMode, stagedChildDirectory } from '../helpers/installed-cli-world.mjs';
import { caddyTestLines, readmeInstallSteps } from '../helpers/readme-steps.mjs';

const { SELLER_CONFIG_FILE, SELLER_CONFIG_FORMAT, SELLER_KEY_FILE, SELLER_SESSION_KEY_FILE, assertConfigBindsDirectory, parseSellerConfig } = await import('../../src/cli/config.mjs');
const { SELLER_POLICY_DEFAULTS } = await import('../../src/devnet-demo/operator-approval.mjs');
const { SELLER_STATE_LOCK_FILE } = await import('../../src/devnet-demo/seller-state-lock.mjs');

const PUBLIC_ORIGIN = 'https://seller.example.invalid';
const TEST_TIMEOUT_MS = 600_000;
const PRIVATE_FILE_MODE = 0o600;
const INSTALLED_SELLER = ['node_modules', '@kynesyslabs', 'dacs-seller'];
const STATUS_SECTIONS = ['guard', 'kill', 'suspensions', 'lock', 'deployment-record', 'approvals', 'payments-to-check', 'wallet'];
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
  assert.deepEqual(status.stdout.split('\n').filter((line) => /^[a-z-]+: /.test(line)).map((line) => line.split(':')[0]), STATUS_SECTIONS);
  assert.ok(status.stdout.split('\n').includes('wallet: closed'), 'no seller is running, so the wallet section says closed');
  const keyText = readFileSync(join(complete.world.dataDirectory, SELLER_KEY_FILE), 'utf8');
  assert.ok(!status.stdout.includes(keyText.trim()) && Object.values(JSON.parse(keyText)).every((value) => typeof value !== 'string' || !status.stdout.includes(value)));
  const approvals = await run(['approvals', 'list']);
  assert.equal(approvals.status, 0, approvals.stderr);
  const report = JSON.parse(approvals.stdout);
  assert.deepEqual([report.format, report.complete, report.asks.entries, report.held.entries], ['dacs-seller-approvals/v1', true, [], []]);
});

test('guard-off commands refuse before fixture reads', { timeout: TEST_TIMEOUT_MS }, async (t) => {
  const app = preparedConsumer(), work = privateWork(t), defer = closeInReverse(t);
  // The test-only loader serves the installed guard off, as a re-held build ships it.
  const held = Object.freeze({ env: Object.freeze({ NODE_OPTIONS: heldNodeOptions([installedGuardUrl(app)]) }) });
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
    const refused = await runInstalledBin({ app, work: parent, loader: held, args: [...command, '--data-dir', dataDirectory] });
    assert.deepEqual([refused.status, refusalOf(refused.stderr).code], [1, 'kit_operation_guard_off'], command.join(' '));
    assertUntouched(command.join(' '));
  }

  // The installed runListingPublish called directly, in a child under the same loader, refuses the same way and writes nothing.
  const direct = `const { kitOperationAdmitted } = await import(${JSON.stringify(installedGuardUrl(app))});
    const { runListingPublish } = await import(${JSON.stringify(installedModuleUrl(app, 'src', 'cli', 'listing-publish.mjs'))});
    const identity = await import(${JSON.stringify(installedModuleUrl(app, 'src', 'cli', 'node-identity.mjs'))});
    let written = '';
    const refusal = await runListingPublish({ dataDirectory: ${JSON.stringify(dataDirectory)}, stdout: { write: (text) => { written += text; } }, identity })
      .then(() => null, (error) => error.code);
    console.log(JSON.stringify({ admitted: kitOperationAdmitted(), refusal, written }));`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', direct], { cwd: app, encoding: 'utf8', timeout: TEST_TIMEOUT_MS,
    env: childEnvironment(parent, held) });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout.trim().split('\n').at(-1)), { admitted: false, refusal: 'kit_operation_guard_off', written: '' });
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

// The README install as root, the seller account and systemd run it, on a disposable GitHub-hosted runner.
const README_TEXT = readFileSync(new URL('../../README.md', import.meta.url), 'utf8');
const CHECKOUT = fileURLToPath(new URL('../../../../', import.meta.url));
const APP = '/opt/dacs-seller', DATA_DIRECTORY = '/var/lib/dacs-seller', RECORD_DIRECTORY = '/var/lib/dacs-seller-fixture';
const SELLER = 'dacs-seller';
const SUDOERS_DROP_IN = '/etc/sudoers.d/zz-dacs-seller-readme-install-test';
const SYSTEMD_DIRECTORY = '/etc/systemd/system', CADDY_DIRECTORY = '/etc/caddy', CADDY_STATE = '/var/lib/dacs-seller-test-caddy';
const CADDYFILE = `${CADDY_DIRECTORY}/Caddyfile`;
// A variable the sudoers drop-in must not keep.
const ENV_PROBE = 'DACS_SELLER_SUDO_ENV_PROBE';
const SENTINEL = 'TEST-sentinel-caddyfile';
const INSTALLED_RECORD_FILES = Object.freeze({ record: 'deployment-record.json', digest: 'deployment.sha256', key: 'deployer-public-key.json' });
const ADOPTION_TEST_TIMEOUT_MS = 1_200_000;
const COMMAND_TIMEOUT_MS = 600_000;
const COMMAND_OUTPUT_BYTES = 16 * 1024 * 1024;
// systemd and Caddy say nothing when a reload or a unit's start completes, so the test checks every WAIT_INTERVAL_MS, at most WAIT_ATTEMPTS times.
const WAIT_INTERVAL_MS = 250;
const WAIT_ATTEMPTS = 240;
const LISTING_LEAD_MS = 60_000;
const LISTING_VALIDITY_MS = 7 * 24 * 3600_000;
const FUNDING_DEM = 1000;
// What the installed `listing publish` reads to adopt the held Listing (as cli-https-fixture-node.test.mjs lists them).
const ADOPTION_READS = ['getChainIdentity', 'getBlockByNumber', 'searchStoragePrograms', 'GET /storage-program/', 'getBlockByNumber', 'searchStoragePrograms',
  'GET /storage-program/', 'getTransactionHistory', 'getTransactionHistory', 'getTransactionHistory', 'getTxByHash', 'GET /storage-program/', 'getTxByHash', 'getTransactionStatus', 'getNetworkInfo', 'getBlockByNumber', 'getTransactionStatus'];
const SUDOERS_USER = /^[a-z_][a-z0-9_-]*$/;
const SUDOERS_UNSAFE = /[:"\\\s\x00-\x1f\x7f]/;
const PLACEHOLDER = /<[a-z-]+>/;
// readmeInstallSteps's substitution kind for enumerated placeholders filled.
const PLACEHOLDERS_FILLED = 2;
const SYSTEM_ENV = Object.freeze({ PATH: process.env.PATH });

const BIN = `${APP}/node_modules/.bin/dacs-seller`, TEMPLATES = `${APP}/node_modules/@kynesyslabs/dacs-seller/templates`;
// The README shell lines this test runs, each as written apart from its recorded substitutions.
const LINE = Object.freeze({
  nodeVersion: 'node --version',
  sudoNodeVersion: 'sudo node --version',
  prepare: `sudo node scripts/prepare-seller-consumer.mjs ${APP}`,
  useradd: `sudo useradd --system --user-group --home-dir ${DATA_DIRECTORY} --shell /usr/sbin/nologin ${SELLER}`,
  dataDirectory: `sudo install -d -m 0700 -o ${SELLER} -g ${SELLER} ${DATA_DIRECTORY}`,
  placeKey: `sudo install -m 0600 -o ${SELLER} -g ${SELLER} <seller-key-file> ${DATA_DIRECTORY}/${SELLER_KEY_FILE}`,
  init: `sudo -u ${SELLER} ${BIN} init --data-dir ${DATA_DIRECTORY}`,
  sessionKey: `sudo -u ${SELLER} ${BIN} session-key --data-dir ${DATA_DIRECTORY}`,
  publish: `sudo -u ${SELLER} ${BIN} listing publish --data-dir ${DATA_DIRECTORY}`,
  unit: `sudo install -m 0644 ${TEMPLATES}/dacs-seller.service ${SYSTEMD_DIRECTORY}/dacs-seller.service`,
  caddyfile: `sudo install -m 0644 ${TEMPLATES}/Caddyfile ${CADDYFILE}`,
  daemonReload: 'sudo systemctl daemon-reload',
  reloadCaddy: 'sudo systemctl reload caddy',
  enable: 'sudo systemctl enable dacs-seller',
  start: 'sudo systemctl start dacs-seller',
  ready: 'curl --fail --silent --show-error https://<your-domain>/ready',
});
// The README shell lines this test does not run, with their classification: the CI job's own setup, which ran before this
// test, and the published-package install, which is not available before publication.
const NOT_RUN = Object.freeze({ 'npm ci --no-audit': 'job-setup', 'npm run build': 'job-setup', 'npm run host:build': 'job-setup',
  [`sudo npm install --prefix ${APP} @kynesyslabs/dacs-seller@next`]: 'release-alternative' });
const [npmCi, npmBuild, hostBuild, registryInstall] = Object.keys(NOT_RUN);
const README_ORDER = [LINE.nodeVersion, LINE.sudoNodeVersion, npmCi, npmBuild, hostBuild, LINE.prepare, registryInstall, LINE.useradd, LINE.dataDirectory,
  LINE.placeKey, LINE.init, LINE.sessionKey, LINE.publish, LINE.unit, LINE.caddyfile, LINE.daemonReload, LINE.reloadCaddy, LINE.enable, LINE.start, LINE.ready];

/**
 * Checks the README's install steps against this test's plan: every shell line in README_ORDER, each line the test runs
 * classified `privileged-ci` exactly when it starts with sudo (else `run`), each other line classified as NOT_RUN says, prose
 * for steps 6, 7, 9 and 12, and one JSON block, in step 7. Returns `{ kindOf, configBlock, configKind }`: each shell line's
 * substitution kind, and the JSON block's text and kind.
 */
function readmePlan(readmeText) {
  const lines = readmeInstallSteps(readmeText).steps.flatMap((step) => step.lines.map((line) => ({ ...line, number: step.number })));
  const shell = lines.filter((line) => line.kind === 'sh');
  assert.deepEqual(shell.map((line) => line.text), README_ORDER);
  for (const { text, classification } of shell) assert.equal(classification, NOT_RUN[text] ?? (text.startsWith('sudo ') ? 'privileged-ci' : 'run'), text);
  assert.deepEqual([...new Set(lines.filter((line) => line.kind === 'prose').map((line) => line.number))], [6, 7, 9, 12]);
  const [block, ...others] = lines.filter((line) => line.kind === 'json');
  assert.deepEqual([block.number, others], [7, []]);
  return { kindOf: new Map(shell.map((line) => [line.text, line.substitutionKind])), configBlock: block.text, configKind: block.substitutionKind };
}

// `text` with each placeholder in `values` replaced by its value.
const fill = (text, values) => Object.entries(values).reduce((filled, [placeholder, value]) => filled.replaceAll(placeholder, String(value)), text);

/** The argv of README line `text` with `values` filled; it runs with no shell. Throws `TEST-readme-placeholder-unfilled` for a placeholder left. */
function readmeArgv(text, values) {
  const argv = fill(text, values).split(' ');
  if (argv.some((word) => PLACEHOLDER.test(word))) throw new Error('TEST-readme-placeholder-unfilled');
  return argv;
}

/**
 * The test-only sudoers drop-in for `runner`: `sudo` finds `nodeDir` (this Node binary and its npm) before `securePath`, and keeps
 * the loader's NODE_OPTIONS and NODE_EXTRA_CA_CERTS. Throws `sudoers_node_dir_unsafe` for a Node directory that is not absolute or
 * holds `:`, a quote, a backslash, white space or a control character, or a user name sudoers would read otherwise, and
 * `disposable_runner_required` for an empty secure path.
 */
function sudoersDropIn({ runner, nodeDir, securePath }) {
  if (!isAbsolute(nodeDir) || SUDOERS_UNSAFE.test(nodeDir) || !SUDOERS_USER.test(runner)) throw new Error('sudoers_node_dir_unsafe');
  if (securePath === '') throw new Error('disposable_runner_required');
  return `Defaults:${runner} secure_path="${nodeDir}:${securePath}"\nDefaults:${runner} env_keep += "NODE_OPTIONS NODE_EXTRA_CA_CERTS"\n`;
}

// Runs `argv` with no shell; resolves `{ status, stdout, stderr }`, failing the test on a non-zero exit unless `allowFailure`.
function run(argv, { env = SYSTEM_ENV, cwd, allowFailure = false } = {}) {
  const result = spawnSync(argv[0], argv.slice(1), { env, cwd, encoding: 'utf8', timeout: COMMAND_TIMEOUT_MS, maxBuffer: COMMAND_OUTPUT_BYTES });
  if (!allowFailure) assert.equal(result.status, 0, `${argv.join(' ')}: ${result.error?.code ?? `exit ${result.status}`}\n${result.stderr}`);
  return result;
}
const output = (argv, options) => run(argv, options).stdout;

/**
 * Runs `argv` like `run` but without blocking this process: the fixture node serves from this process's event loop, so a child
 * that reads it must run through here. Resolves `{ status, stdout, stderr }`; fails the test on a non-zero exit unless
 * `allowFailure`, and rejects when the child cannot start or writes more than `maxBytes`; a child still running at COMMAND_TIMEOUT_MS is killed.
 */
function runAsync(argv, { env = SYSTEM_ENV, cwd, allowFailure = false, maxBytes = COMMAND_OUTPUT_BYTES } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), { env, cwd, stdio: ['ignore', 'pipe', 'pipe'], timeout: COMMAND_TIMEOUT_MS, killSignal: 'SIGKILL' });
    const chunks = { stdout: [], stderr: [] };
    let size = 0;
    for (const name of ['stdout', 'stderr']) {
      child[name].on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) { child.kill('SIGKILL'); reject(new Error(`TEST-command-output-too-large: ${argv.join(' ')}`)); } else chunks[name].push(chunk);
      });
    }
    child.on('error', reject);
    child.on('close', (status, signal) => {
      const result = { status, stdout: Buffer.concat(chunks.stdout).toString('utf8'), stderr: Buffer.concat(chunks.stderr).toString('utf8') };
      if (!allowFailure && status !== 0) reject(new assert.AssertionError({ message: `${argv.join(' ')}: ${signal ?? `exit ${status}`}\n${result.stderr}` }));
      else resolve(result);
    });
  });
}
const outputAsync = async (argv, options) => (await runAsync(argv, options)).stdout;
const succeeds = (argv) => run(argv, { allowFailure: true }).status === 0;
const sudo = (...argv) => output(['sudo', '-n', ...argv]);
const sudoAsync = (...argv) => outputAsync(['sudo', '-n', ...argv]);
const asSeller = (...argv) => output(['sudo', '-n', '-u', SELLER, ...argv]);

/**
 * What stops this run before any privileged step: not a GitHub-hosted CI runner, or a missing prerequisite (the prepared
 * consumer, the pinned Caddy binary, systemd, passwordless sudo, curl and the account tools, a checkout not owned by root), or
 * a path or account this test creates that already exists. Empty when the run may go on.
 */
function disposableRunnerGaps() {
  const { env } = process;
  if (env.CI !== 'true' || env.RUNNER_ENVIRONMENT !== 'github-hosted' || !env.RUNNER_TEMP) return ['a GitHub-hosted CI runner'];
  const gaps = [];
  if (!existsSync(join(env.DACS_SELLER_SMOKE_DIR ?? '', 'prepared.json'))) gaps.push('DACS_SELLER_SMOKE_DIR');
  try { accessSync(env.DACS_SELLER_CADDY ?? '', constants.X_OK); } catch { gaps.push('DACS_SELLER_CADDY'); }
  if (!existsSync('/run/systemd/system')) gaps.push('systemd');
  for (const argv of [['sudo', '-n', 'true'], ['curl', '--version'], ['systemctl', '--version']]) if (!succeeds(argv)) gaps.push(argv.join(' '));
  for (const tool of ['/usr/sbin/visudo', '/usr/sbin/useradd', '/usr/sbin/userdel', '/usr/bin/openssl']) if (!existsSync(tool)) gaps.push(tool);
  if (statSync(CHECKOUT).uid === 0) gaps.push('a checkout not owned by root');
  if (succeeds(['id', '-u', SELLER])) gaps.push(`account ${SELLER}`);
  for (const path of [APP, DATA_DIRECTORY, RECORD_DIRECTORY, CADDY_STATE, CADDYFILE, `${SYSTEMD_DIRECTORY}/dacs-seller.service`, `${SYSTEMD_DIRECTORY}/dacs-seller.service.d`,
    `${SYSTEMD_DIRECTORY}/caddy.service`, SUDOERS_DROP_IN]) if (succeeds(['sudo', '-n', 'test', '-e', path])) gaps.push(path);
  return gaps;
}

/**
 * The README lines this run has run or classified, and the README substitutions it made, kept apart from the loader transcript.
 * `handle(text, detail)` marks shell line `text` handled once and records its substitution kind with `detail`; `record(kind,
 * part, detail)` records a substitution in a part that is not a shell line.
 */
function readmeRecord(kindOf) {
  const handled = [], substitutions = [];
  const record = (kind, part, detail) => { if (kind !== null) substitutions.push({ kind, part, detail }); };
  const handle = (text, detail = null) => {
    assert.ok(kindOf.has(text) && !handled.includes(text), text);
    handled.push(text);
    record(kindOf.get(text), text, detail);
  };
  return { handled, substitutions, record, handle };
}

/** Runs README line `text` with `values` filled (readmeArgv) and records it in `readme`; resolves its stdout. */
function runReadmeLine(readme, text, { values = {}, env, cwd, detail = Object.keys(values).length === 0 ? null : values } = {}) {
  const argv = readmeArgv(text, values);
  readme.handle(text, detail);
  return output(argv, { env, cwd });
}

/** `runReadmeLine` for a line whose command reads the fixture node or the seller, which this process serves or waits on: it leaves the event loop free. */
async function runReadmeLineAsync(readme, text, { values = {}, env, cwd, detail = Object.keys(values).length === 0 ? null : values } = {}) {
  const argv = readmeArgv(text, values);
  readme.handle(text, detail);
  return outputAsync(argv, { env, cwd });
}

/**
 * The directories that `directories` and everything above them pass through and that others cannot search (no `o+x`), each with its
 * mode, outermost first. A runner's home directory is often closed to other accounts, which then cannot reach files below it.
 */
function closedAncestors(directories) {
  const closed = new Map();
  for (const start of directories) {
    for (let directory = start; directory !== dirname(directory); directory = dirname(directory)) {
      const mode = statSync(directory).mode & 0o7777;
      if ((mode & 0o001) === 0) closed.set(directory, mode);
    }
  }
  return [...closed].map(([directory, mode]) => ({ directory, mode })).sort((a, b) => a.directory.length - b.directory.length);
}

/** Lets other accounts search every directory in `closedAncestors(directories)`; resolves the function that puts the original modes back. */
function openSearchForSeller(directories) {
  const closed = closedAncestors(directories);
  const octal = (mode) => mode.toString(8).padStart(4, '0');
  const restore = () => { for (const { directory, mode } of closed.toReversed()) sudo('chmod', octal(mode), directory); };
  return { closed, restore, open: () => { for (const { directory, mode } of closed) sudo('chmod', octal(mode | 0o001), directory); } };
}

// Writes `bytes` to a private copy in `privateDirectory`, then installs it as `path`, owned by `owner`, with `mode`.
function installFile(privateDirectory, path, bytes, mode, owner = 'root') {
  const source = join(privateDirectory, basename(path));
  writeFileSync(source, bytes, { mode: 0o600 });
  sudo('install', '-o', owner, '-g', owner, '-m', mode, source, path);
}

// Stops and disables unit `name` when its file exists, removes the file, its drop-in directory and `extra`, and reloads systemd.
function removeUnit(name, extra = []) {
  const path = `${SYSTEMD_DIRECTORY}/${name}.service`;
  if (existsSync(path)) sudo('systemctl', 'disable', '--now', name);
  sudo('rm', '-rf', path, `${path}.d`, ...extra);
  sudo('systemctl', 'daemon-reload');
  run(['sudo', '-n', 'systemctl', 'reset-failed', name], { allowFailure: true });
}

// Ends a start that exited non-zero: clears the unit's failed state and start count while it is still loaded (stopping a failed
// unit unloads it, and `reset-failed` then fails with "not loaded"), then stops it, which also cancels a pending restart.
async function endRefusedStart(name, { reset = sudo, stop = sudoAsync } = {}) {
  await reset('systemctl', 'reset-failed', name);
  await stop('systemctl', 'stop', name);
}

// The named properties of systemd unit `name`, as `{ property: value }`.
const unitProperties = (name, properties) => Object.fromEntries(output(['systemctl', 'show', name, ...properties.map((property) => `--property=${property}`)])
  .trim().split('\n').map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
const mainPid = (name) => Number(unitProperties(name, ['MainPID']).MainPID);
const journalCursor = () => /^-- cursor: (.+)$/m.exec(sudo('journalctl', '--lines=1', '--show-cursor', '--output=cat'))[1];
const journalSince = (cursor) => sudo('journalctl', '--unit=dacs-seller', '--output=cat', `--after-cursor=${cursor}`).split('\n');

// Resolves the first `probe()` result `done` accepts; fails after WAIT_ATTEMPTS checks with the last result.
async function waitFor(label, probe, done) {
  let value;
  for (let attempt = 0; attempt < WAIT_ATTEMPTS; attempt += 1) {
    value = await probe();
    if (done(value)) return value;
    await delay(WAIT_INTERVAL_MS);
  }
  throw new Error(`TEST-wait:${label}:${JSON.stringify(value)}`);
}

// GET /ready through Caddy at 127.0.0.1:`port` for `localhost:<port>`, trusting `ca`: `{ status, body }`, or a null status and the error code.
const readyViaCaddy = (port, ca) => new Promise((resolve) => {
  const sent = httpsRequest({ host: '127.0.0.1', port, path: '/ready', servername: 'localhost', ca, agent: false, headers: { host: `localhost:${port}` } }, (reply) => {
    const chunks = [];
    reply.on('data', (chunk) => chunks.push(chunk));
    reply.on('end', () => resolve({ status: reply.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
  });
  sent.on('error', (error) => resolve({ status: null, body: error.code }));
  sent.end();
});

// A self-signed certificate for DNS name localhost in `directory`: `{ cert, key, ca }` (paths, and the certificate text).
function localhostCertificate(directory) {
  const cert = join(directory, 'caddy-cert.pem'), key = join(directory, 'caddy-key.pem');
  run(['/usr/bin/openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-subj', '/CN=TEST-readme-caddy',
    '-addext', 'subjectAltName=DNS:localhost', '-keyout', key, '-out', cert]);
  return { cert, key, ca: readFileSync(cert, 'utf8') };
}

// The README's Caddyfile with `values` filled, Caddy's test global block first and its test `tls` line first in the site block.
function filledCaddyfile(template, { globalBlock, tlsLine }, values) {
  const lines = fill(template, values).split('\n'), opening = lines.findIndex((line) => line.endsWith(' {'));
  lines.splice(opening + 1, 0, `\t${tlsLine}`);
  return `${globalBlock}\n\n${lines.join('\n')}`;
}

// One HTTPS read of the URL in `process.argv[1]`, as `read`: `{ status }` when a reply came, or `{ failure }` with the error's code
// (or message). It uses `https.request` with a 60 s socket limit rather than `fetch`, whose connect limit is a fixed 10 s.
const READ_PROBE_SOURCE = `import { request } from 'node:https';
const read = await new Promise((resolve) => {
  const call = request(process.argv[1], { agent: false, timeout: 60_000 }, (reply) => { reply.resume(); resolve({ status: reply.statusCode }); });
  call.on('timeout', () => call.destroy(new Error('read timed out')));
  call.on('error', (error) => resolve({ failure: error.code ?? error.message }));
  call.end();
});`;

// Run by the seller account under the loader: the read above, a connection to another loopback address and to another port, and a
// name lookup. Prints its pid and the read's result.
const TRAP_PROBE_SOURCE = `${READ_PROBE_SOURCE}
import net from 'node:net';
import { promises as dns } from 'node:dns';
const [rpcUrl, port, otherPort] = process.argv.slice(1);
const attempt = (host, to) => new Promise((resolve) => {
  const socket = net.connect({ host, port: Number(to) });
  socket.on('error', resolve);
  socket.on('connect', () => { socket.destroy(); resolve(); });
});
await attempt('127.0.0.2', port);
await attempt('127.0.0.1', otherPort);
await dns.lookup('seller.example.invalid').catch(() => null);
process.stdout.write(JSON.stringify({ pid: process.pid, ...read }));`;

test('the seller account is given search access to exactly the closed directories above its staged files, and the staged child directory sits under RUNNER_TEMP', (t) => {
  const work = privateWork(t), inner = join(work, 'open', 'closed');
  mkdirSync(inner, { recursive: true });
  chmodSync(join(work, 'open'), 0o755);
  chmodSync(inner, 0o750);
  const inWork = (list) => list.filter(({ directory }) => directory.startsWith(work));
  assert.deepEqual(inWork(closedAncestors([inner])), [{ directory: work, mode: 0o700 }, { directory: inner, mode: 0o750 }]);
  assert.deepEqual(inWork(closedAncestors([inner, inner, work])), [{ directory: work, mode: 0o700 }, { directory: inner, mode: 0o750 }]);
  assert.deepEqual(inWork(closedAncestors([join(work, 'open')])), [{ directory: work, mode: 0o700 }]);
  const runnerTemp = process.env.RUNNER_TEMP;
  t.after(() => { if (runnerTemp === undefined) delete process.env.RUNNER_TEMP; else process.env.RUNNER_TEMP = runnerTemp; });
  process.env.RUNNER_TEMP = work;
  assert.equal(stagedChildDirectory(), join(work, 'dacs-seller-user-child'));
  delete process.env.RUNNER_TEMP;
  assert.throws(() => stagedChildDirectory(), { message: 'TEST-seller-child:runner-temp' });
});

test('a command that reads a server of this process completes through the async runner, which still fails a non-zero exit and output over its bound, and the probe read reports a failure as a failure', async (t) => {
  const server = createServer((request, reply) => reply.end('served'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const read = 'fetch(process.argv[1]).then((reply) => reply.text()).then((text) => process.stdout.write(text))';
  assert.equal(await outputAsync([process.execPath, '-e', read, `http://127.0.0.1:${server.address().port}/`]), 'served');
  await assert.rejects(runAsync([process.execPath, '-e', 'process.exit(3)']), /exit 3/);
  assert.equal((await runAsync([process.execPath, '-e', 'process.exit(3)'], { allowFailure: true })).status, 3);
  await assert.rejects(runAsync([process.execPath, '-e', "process.stdout.write('x'.repeat(100))"], { maxBytes: 10 }), /TEST-command-output-too-large/);
  // The probe's HTTPS read: a status from the fixture node when its certificate is trusted; otherwise the failure's code, never a status.
  const directory = join(privateWork(t), 'node');
  mkdirSync(directory);
  const node = await startHttpsCliFixtureNode({ directory, stateFile: join(directory, 'chain.json') });
  t.after(() => node.close());
  const readOf = async (url, env) => JSON.parse(await outputAsync([process.execPath, '--input-type=module', '-e', `${READ_PROBE_SOURCE}\nprocess.stdout.write(JSON.stringify(read));`, url],
    { env: { PATH: process.env.PATH, ...env } }));
  const served = await readOf(node.rpcUrl, { NODE_EXTRA_CA_CERTS: node.caFile });
  assert.deepEqual(Object.keys(served), ['status']);
  assert.equal(typeof served.status, 'number');
  assert.deepEqual(await readOf(node.rpcUrl, {}), { failure: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
  assert.deepEqual(await readOf(`https://127.0.0.1:${await freePort()}/`, {}), { failure: 'ECONNREFUSED' });
});

test('the README adoption path runs from an empty directory with recorded fixture seeding of the externally held Listing prerequisite, through init, listing publish and start on the fixture node; publishing a Listing for a fresh key is outside this test', { timeout: ADOPTION_TEST_TIMEOUT_MS }, async (t) => {
  // Everywhere: the README reader against this plan, a removed privileged step or dropped sudo refused, the command mapping
  // and the sudoers drop-in's refusals.
  const { kindOf, configBlock, configKind } = readmePlan(README_TEXT);
  assert.throws(() => readmeInstallSteps(README_TEXT.replace(LINE.useradd, LINE.useradd.slice('sudo '.length))), { message: 'readme_step_unclassified' });
  assert.throws(() => readmePlan(README_TEXT.replace(`${LINE.daemonReload}\n`, '')), assert.AssertionError);
  assert.deepEqual(readmeArgv(LINE.ready, { '<your-domain>': 'localhost:8443' }), ['curl', '--fail', '--silent', '--show-error', 'https://localhost:8443/ready']);
  assert.throws(() => readmeArgv(LINE.ready, {}), { message: 'TEST-readme-placeholder-unfilled' });
  for (const unsafe of [{ nodeDir: 'relative/bin' }, { nodeDir: '/opt/node:bin' }, { nodeDir: '/opt/node bin' }, { nodeDir: '/opt/"node"' }, { runner: 'Runner User' }]) {
    assert.throws(() => sudoersDropIn({ runner: 'runner', nodeDir: '/opt/node/bin', securePath: '/usr/bin', ...unsafe }), { message: 'sudoers_node_dir_unsafe' });
  }
  assert.throws(() => sudoersDropIn({ runner: 'runner', nodeDir: '/opt/node/bin', securePath: '' }), { message: 'disposable_runner_required' });
  // A refused start is ended by resetting its failed state first and stopping second; a reset that fails stops nothing.
  const calls = [], record = (label) => async (...argv) => { calls.push(`${label} ${argv.join(' ')}`); };
  await endRefusedStart('unit-name', { reset: record('reset'), stop: record('stop') });
  assert.deepEqual(calls, ['reset systemctl reset-failed unit-name', 'stop systemctl stop unit-name']);
  calls.length = 0;
  await assert.rejects(endRefusedStart('unit-name', { reset: async () => { throw new Error('not loaded'); }, stop: record('stop') }), { message: 'not loaded' });
  assert.deepEqual(calls, []);
  const gaps = disposableRunnerGaps();
  if (gaps.length > 0) throw Object.assign(new Error(`disposable_runner_required: ${gaps.join(', ')}`), { code: 'disposable_runner_required' });

  // Each privileged change's cleanup is added before the change and runs in reverse; the sudoers drop-in's removal runs last.
  const defer = closeInReverse(t), readme = readmeRecord(kindOf), runner = userInfo().username, nodeDir = dirname(process.execPath);
  const fixtureSetup = [];
  const privateDirectory = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-readme-adoption-')));
  defer(() => rmSync(privateDirectory, { recursive: true, force: true }));
  const sudoersText = sudoersDropIn({ runner, nodeDir, securePath: sudo('sh', '-c', 'printf %s "$PATH"') });
  const sudoersSource = join(privateDirectory, 'sudoers-drop-in');
  defer(() => {
    sudo('rm', '-f', SUDOERS_DROP_IN);
    assert.equal(succeeds(['sudo', '-n', 'test', '-e', SUDOERS_DROP_IN]), false, 'the sudoers drop-in is removed');
  });
  writeFileSync(sudoersSource, sudoersText, { mode: 0o600 });
  sudo('/usr/sbin/visudo', '-cf', sudoersSource);
  sudo('install', '-o', 'root', '-g', 'root', '-m', '0440', sudoersSource, SUDOERS_DROP_IN);
  sudo('/usr/sbin/visudo', '-cf', SUDOERS_DROP_IN);
  fixtureSetup.push({ step: 'sudoers drop-in', path: SUDOERS_DROP_IN, text: sudoersText });
  // sudo now runs this Node binary and its npm.
  assert.deepEqual([sudo('node', '-p', 'process.execPath').trim(), sudo('sh', '-c', 'command -v npm').trim()], [process.execPath, join(nodeDir, 'npm')]);

  // Steps 2 and 3: the same Node for the runner and root, and the checkout prepared as root into /opt/dacs-seller.
  for (const text of [LINE.nodeVersion, LINE.sudoNodeVersion]) assert.equal(runReadmeLine(readme, text), `${process.version}\n`);
  for (const text of [npmCi, npmBuild, hostBuild, registryInstall]) readme.handle(text, `not run: ${NOT_RUN[text]}`);
  defer(() => sudo('rm', '-rf', APP));
  runReadmeLine(readme, LINE.prepare, { cwd: CHECKOUT });
  const prepared = JSON.parse(readFileSync(join(APP, 'prepared.json'), 'utf8'));
  assert.deepEqual([statSync(APP).uid, prepared.runtime], [0, runtimeKey()]);
  for (const { filename } of [prepared.corePack, prepared.sellerPack, prepared.clientPack, prepared.nodePack]) assert.ok(existsSync(join(APP, filename)), `npm pack wrote ${filename}`);
  assert.ok(existsSync(join(APP, 'node_modules', '.package-lock.json')), 'npm ci installed the locked graph');

  // Step 4: the account and its private data directory; the seller runs this Node binary through sudo.
  defer(() => { if (succeeds(['id', '-u', SELLER])) sudo('userdel', SELLER); });
  runReadmeLine(readme, LINE.useradd);
  defer(() => sudo('rm', '-rf', DATA_DIRECTORY));
  runReadmeLine(readme, LINE.dataDirectory);
  const seller = { uid: Number(output(['id', '-u', SELLER])), gid: Number(output(['id', '-g', SELLER])) };
  const sellerStat = (mode) => ({ uid: seller.uid, gid: seller.gid, mode });
  assert.equal(asSeller('node', '-p', 'process.execPath').trim(), process.execPath);
  assert.equal(sellerChildMode({ ...process.env, DACS_SELLER_DISPOSABLE_RUNNER: '1' }), 'seller-user');

  // The fixture node, its signed test-only deployment record installed for the seller, and the loader over both.
  const staging = realpathSync(mkdtempSync(join(process.env.RUNNER_TEMP, 'dacs-seller-readme-')));
  defer(() => rmSync(staging, { recursive: true, force: true }));
  chmodSync(staging, 0o755);
  // The seller account reads the staging directory, the staged child and the checkout's loader hooks: it must search every directory above them.
  const search = openSearchForSeller([staging, realpathSync(CHECKOUT)]);
  defer(search.restore);
  search.open();
  defer(() => {
    rmSync(stagedChildDirectory(), { recursive: true, force: true });
    assert.equal(existsSync(stagedChildDirectory()), false, 'the staged seller-user child is removed');
  });
  const nodeDirectory = join(staging, 'node');
  mkdirSync(nodeDirectory, { mode: 0o755 });
  const node = await startHttpsCliFixtureNode({ directory: nodeDirectory, stateFile: join(nodeDirectory, 'chain.json') });
  defer(() => node.close());
  const nodePort = Number(new URL(node.rpcUrl).port);
  const made = makeFixtureDeploymentRecord({ rpcUrl: node.rpcUrl, now: Date.now(), directory: join(privateDirectory, 'deployment-record') });
  defer(() => sudo('rm', '-rf', RECORD_DIRECTORY));
  sudo('install', '-d', '-m', '0700', '-o', SELLER, '-g', SELLER, RECORD_DIRECTORY);
  const installedPaths = Object.fromEntries(Object.entries(INSTALLED_RECORD_FILES).map(([name, file]) => [name, join(RECORD_DIRECTORY, file)]));
  for (const name of Object.keys(installedPaths)) sudo('install', '-o', SELLER, '-g', SELLER, '-m', '0600', made.paths[name], installedPaths[name]);
  const fixtureRecord = { recordBytes: made.recordBytes, digest: made.digest, publicKeyHex: made.publicKeyHex, paths: installedPaths };
  assert.deepEqual([sudo('cat', installedPaths.record), sudo('cat', installedPaths.digest), sudo('cat', installedPaths.key)],
    [Buffer.from(made.recordBytes).toString('utf8'), made.digest, JSON.stringify(made.publicKeyHex)]);
  fixtureSetup.push({ step: 'deployment record', digest: made.digest, paths: installedPaths });
  const transcriptFile = join(staging, 'transcript.jsonl');
  sudo('install', '-m', '0660', '-o', runner, '-g', SELLER, '/dev/null', transcriptFile);
  assert.equal(readFileSync(transcriptFile, 'utf8'), '');
  asSeller('test', '-w', transcriptFile);
  // The record names the one reviewed build, whose window is not proven, so readiness needs the practice deployment.
  const loader = cliFixtureLoader({ app: APP, work: staging, allowedPorts: [nodePort], nodeCa: node.caFile, fixtureRecord, windowDeployment: true });
  const registerFile = join(staging, 'register-cli-fixture.mjs'), registerText = readFileSync(registerFile, 'utf8');
  const registerModules = [...registerText.matchAll(/"(file:\/\/[^"]+)"/g)].map(([, url]) => fileURLToPath(url));
  const hook = registerModules.find((path) => path.endsWith('/cli-fixture-loader-hook.mjs'));
  assert.ok(hook, 'the register loads the start hook');
  for (const path of [registerFile, hook]) assert.deepEqual([statSync(path).uid, statSync(path).mode & 0o777], [process.getuid(), 0o644], path);
  assert.ok(registerText.includes(JSON.stringify(installedPaths)), 'the register serves the installed record paths');
  assert.equal(loader.env.NODE_EXTRA_CA_CERTS, node.caFile);
  for (const path of [...Object.values(installedPaths), registerFile, ...registerModules, node.caFile]) asSeller('test', '-r', path);
  // Through sudo the seller gets exactly the loader's two variables.
  const probeEnv = { PATH: process.env.PATH, ...loader.env, [ENV_PROBE]: '1' };
  const printenv = (name) => {
    const { status, stdout } = run(['sudo', '-n', '-u', SELLER, 'printenv', name], { env: probeEnv, allowFailure: true });
    return [status, stdout.trim()];
  };
  assert.deepEqual(['NODE_OPTIONS', 'NODE_EXTRA_CA_CERTS', ENV_PROBE, 'DACS_SELLER_APP'].map(printenv),
    [[0, loader.env.NODE_OPTIONS], [0, loader.env.NODE_EXTRA_CA_CERTS], [1, ''], [1, '']]);
  // The trap in a seller process: the HTTPS fixture read admitted with the loader's CA; another address, another port and a name lookup refused.
  const sellerEnv = { PATH: process.env.PATH, ...loader.env }, otherPort = await freePort();
  const probe = JSON.parse(await outputAsync(['sudo', '-n', '-u', SELLER, 'node', '--input-type=module', '-e', TRAP_PROBE_SOURCE, node.rpcUrl, String(nodePort), String(otherPort)], { env: sellerEnv }));
  const probed = loader.transcript().connections.filter((record) => record.pid === probe.pid);
  assert.equal(probe.failure, undefined, `the fixture read failed: ${probe.failure}`);
  assert.equal(typeof probe.status, 'number');
  assert.ok(probed.some((record) => record.admitted && record.call === 'net.Socket.connect' && record.port === nodePort), JSON.stringify(probed));
  assert.deepEqual(probed.filter((record) => !record.admitted), [{ pid: probe.pid, call: 'net.Socket.connect', admitted: false, host: '127.0.0.2', port: nodePort },
    { pid: probe.pid, call: 'net.Socket.connect', admitted: false, host: '127.0.0.1', port: otherPort },
    { pid: probe.pid, call: 'dns.promises.lookup', admitted: false, hostname: 'seller.example.invalid' }]);

  // Step 5: a fresh key staged by the seller-user child in place of `<seller-key-file>`; `init` keeps it and prints its identity.
  const child = (operation, input) => runSellerUserChild({ operation, input, env: loader.env, mode: 'seller-user' });
  readme.handle(LINE.placeKey, 'a fresh key, staged as the seller by the seller-user child (stageAdoptedKey)');
  const staged = await child('stageAdoptedKey', { dataDirectory: DATA_DIRECTORY });
  assert.deepEqual([Object.keys(staged).sort(), staged.keyStat], [['address', 'claim', 'keyStat'], sellerStat(0o600)]);
  assert.equal(await runReadmeLineAsync(readme, LINE.init, { env: sellerEnv }), `claim: ${staged.claim}\naddress: ${staged.address}\n`);
  // The session key is created as the seller account, prints only its path, and is a private file of that account.
  const sessionKeyPath = join(DATA_DIRECTORY, SELLER_SESSION_KEY_FILE);
  assert.equal(await runReadmeLineAsync(readme, LINE.sessionKey, { env: sellerEnv }), `session key: ${sessionKeyPath}\n`);
  // The data directory is closed to this runner, so the seller account reads the file's owner and mode.
  assert.equal(asSeller('stat', '-c', '%u %a', sessionKeyPath).trim(), `${seller.uid} 600`);

  // Step 7: seller.json is init's three fields and the README's JSON block, filled.
  const listenerPort = await freePort(), caddyPorts = { http: await freePort(), https: await freePort() }, domain = `localhost:${caddyPorts.https}`;
  const numbers = { '"<listener-port>"': listenerPort, '"<deadline-seconds>"': 7200 };
  const values = { '<testnet-rpc-url>': node.rpcUrl, '<your-domain>': domain, '<listing-id>': 'TEST-readme-listing', '<listing-display-name>': 'TEST README seller',
    '<listing-title>': 'TEST text', '<listing-description>': 'TEST description', '<listing-category>': 'test.text', '<price-dem>': '1.00', '<service-text>': 'TEST response',
    '<enrollment-attestation-key>': FIXTURE_ENROLLMENT_KEY, '<pay-fee-ceiling-os>': FIXTURE_START_CEILINGS.payFeeCeilingOs, '<anchor-fee-ceiling-os>': FIXTURE_START_CEILINGS.anchorFeeCeilingOs };
  const filledBlock = fill(configBlock, { ...numbers, ...values });
  assert.doesNotMatch(filledBlock, PLACEHOLDER);
  const config = { format: SELLER_CONFIG_FORMAT, dataDirectory: DATA_DIRECTORY, keyPath: join(DATA_DIRECTORY, SELLER_KEY_FILE), ...JSON.parse(filledBlock) };
  readme.record(configKind, 'step 7 JSON block', { ...numbers, ...values });
  const written = await child('writeSellerConfig', { dataDirectory: DATA_DIRECTORY, config });
  assert.deepEqual(written, { configStat: sellerStat(0o600) });

  // The externally held Listing, signed by the seller-user child with the installed key, held by the node as applied, and funding.
  const now = Date.now();
  const signed = await child('signHeldListing', { dataDirectory: DATA_DIRECTORY, presentedAt: now, sessionNonce: randomBytes(32).toString('hex'), listingVersion: 1,
    notBefore: now - LISTING_LEAD_MS, notAfter: now + LISTING_VALIDITY_MS, createNonce: 1, timestamp: now });
  assert.deepEqual([Object.keys(signed).sort(), signed.claim, signed.listing.seller.identity.presentedBy], [['claim', 'listing', 'signedTransaction'], staged.claim, staged.claim]);
  node.holdListing({ listing: signed.listing, signedTransaction: signed.signedTransaction });
  node.credit(staged.address, FUNDING_DEM);
  fixtureSetup.push({ step: 'held Listing', hash: signed.signedTransaction.hash }, { step: 'funding', address: staged.address, dem: FUNDING_DEM });

  // Step 8: `listing publish` under the guard admitted by the loader adopts the held Listing with no chain write.
  const readsBefore = node.reads().length, substitutionsBefore = loader.transcript().moduleSubstitutions.length;
  await runReadmeLineAsync(readme, LINE.publish, { env: sellerEnv });
  assert.ok(loader.transcript().moduleSubstitutions.slice(substitutionsBefore).some((record) => record.url === installedGuardUrl(APP)), 'the installed guard was substituted');
  assert.deepEqual(node.reads().slice(readsBefore).map((read) => (read.startsWith('GET /storage-program/') ? 'GET /storage-program/' : read)), ADOPTION_READS);
  const state = await child('inspectSellerState', { dataDirectory: DATA_DIRECTORY, listingId: config.listing.listingId });
  const adopted = state.publication.at(-1);
  assert.deepEqual([adopted.stage, adopted.origin, canonicalize(adopted.listing), adopted.reference.transactionRef.value, node.chainWrites()],
    [5, 'adopted', canonicalize(signed.listing), signed.signedTransaction.hash, 0]);
  assert.deepEqual([Object.keys(state).sort(), state.keyStat, state.configStat, state.directoryStat],
    [['configStat', 'directoryStat', 'keyStat', 'publication'], sellerStat(0o600), sellerStat(0o600), sellerStat(0o700)]);

  // Caddy as a systemd unit on the pinned binary, serving a sentinel Caddyfile first.
  const tls = localhostCertificate(privateDirectory), caddyLines = caddyTestLines({ ports: caddyPorts, cert: tls.cert, key: tls.key });
  const readyNow = () => readyViaCaddy(caddyPorts.https, tls.ca);
  const createdCaddyDirectory = !existsSync(CADDY_DIRECTORY);
  defer(() => sudo('rm', '-rf', createdCaddyDirectory ? CADDY_DIRECTORY : CADDYFILE));
  if (createdCaddyDirectory) sudo('install', '-d', '-m', '0755', CADDY_DIRECTORY);
  installFile(privateDirectory, CADDYFILE, `${caddyLines.globalBlock}\n\n${domain} {\n\t${caddyLines.tlsLine}\n\trespond "${SENTINEL}" 200\n}\n`, '0644');
  defer(() => removeUnit('caddy', [CADDY_STATE]));
  const caddyUnit = ['[Unit]', 'Description=TEST Caddy for the README install', '', '[Service]', 'Type=simple',
    `ExecStart=${process.env.DACS_SELLER_CADDY} run --config ${CADDYFILE} --adapter caddyfile`, 'ExecReload=/bin/kill -USR1 $MAINPID',
    `StateDirectory=${basename(CADDY_STATE)}`, `Environment=XDG_DATA_HOME=${CADDY_STATE} XDG_CONFIG_HOME=${CADDY_STATE}`, ''].join('\n');
  installFile(privateDirectory, `${SYSTEMD_DIRECTORY}/caddy.service`, caddyUnit, '0644');
  sudo('systemctl', 'daemon-reload');
  sudo('systemctl', 'start', 'caddy');
  await waitFor('sentinel served', readyNow, (reply) => reply.body === SENTINEL);
  const caddyPid = mainPid('caddy');
  fixtureSetup.push({ step: 'caddy unit', unit: caddyUnit });

  // Step 9: the unit with `<node-path>` filled and a test-only drop-in naming the loader; the Caddyfile filled with the test lines.
  defer(() => removeUnit('dacs-seller'));
  runReadmeLine(readme, LINE.unit);
  const sellerUnit = `${SYSTEMD_DIRECTORY}/dacs-seller.service`;
  installFile(privateDirectory, sellerUnit, fill(readFileSync(sellerUnit, 'utf8'), { '<node-path>': process.execPath }), '0644');
  readme.record(PLACEHOLDERS_FILLED, 'unit <node-path>', process.execPath);
  for (const value of [loader.env.NODE_OPTIONS, loader.env.NODE_EXTRA_CA_CERTS]) assert.doesNotMatch(value, /[\s"%\\]/);
  const dropIn = `[Service]\nEnvironment="NODE_OPTIONS=${loader.env.NODE_OPTIONS}" "NODE_EXTRA_CA_CERTS=${loader.env.NODE_EXTRA_CA_CERTS}"\n`;
  sudo('install', '-d', '-m', '0755', `${sellerUnit}.d`);
  installFile(privateDirectory, `${sellerUnit}.d/test-loader.conf`, dropIn, '0644');
  fixtureSetup.push({ step: 'seller unit drop-in', text: dropIn });
  runReadmeLine(readme, LINE.caddyfile);
  assert.equal(readFileSync(CADDYFILE, 'utf8'), readFileSync(join(TEMPLATES, 'Caddyfile'), 'utf8'));
  const caddyfile = filledCaddyfile(readFileSync(CADDYFILE, 'utf8'), caddyLines, { '<your-domain>': domain, '<listener-port>': listenerPort });
  installFile(privateDirectory, CADDYFILE, caddyfile, '0644');
  readme.record(kindOf.get(LINE.caddyfile), 'Caddyfile', { domain, listenerPort, ...caddyLines });
  runReadmeLine(readme, LINE.daemonReload);
  runReadmeLine(readme, LINE.reloadCaddy);
  await waitFor('sentinel gone', readyNow, (reply) => reply.body !== SENTINEL);
  assert.deepEqual([mainPid('caddy'), readFileSync(CADDYFILE, 'utf8')], [caddyPid, caddyfile]);
  assert.deepEqual(unitProperties('dacs-seller', ['Environment', 'User', 'Group', 'UMask', 'Restart', 'NoNewPrivileges']), { Environment:
    `NODE_OPTIONS=${loader.env.NODE_OPTIONS} NODE_EXTRA_CA_CERTS=${loader.env.NODE_EXTRA_CA_CERTS}`, User: SELLER, Group: SELLER, UMask: '0077', Restart: 'on-failure', NoNewPrivileges: 'yes' });
  assert.deepEqual(sudo('find', RECORD_DIRECTORY, '-printf', '%p %u %g %m\\n').trim().split('\n').sort(),
    [`${RECORD_DIRECTORY} ${SELLER} ${SELLER} 700`, ...Object.values(installedPaths).map((path) => `${path} ${SELLER} ${SELLER} 600`)].sort());

  // A start that cannot read one installed record file fails its node qualification before /ready answers 200, with no chain write.
  sudo('chmod', '0200', installedPaths.digest);
  const cursor = journalCursor();
  await sudoAsync('systemctl', 'start', 'dacs-seller');
  const refusalLine = await waitFor('refused start', () => journalSince(cursor).findLast((line) => line.startsWith('{')), (line) => line !== undefined);
  await waitFor('refused start exit', () => unitProperties('dacs-seller', ['ExecMainCode']).ExecMainCode, (code) => code !== '0');
  assert.equal(JSON.parse(refusalLine).code, 'deployment_unqualified');
  assert.notEqual((await readyNow()).status, 200);
  assert.equal(node.chainWrites(), 0);
  await endRefusedStart('dacs-seller');
  sudo('chmod', '0600', installedPaths.digest);

  // Steps 10 and 11: the seller starts under systemd as its own user and is ready through Caddy.
  runReadmeLine(readme, LINE.enable);
  await runReadmeLineAsync(readme, LINE.start, { detail: dropIn });
  await waitFor('seller ready', readyNow, (reply) => reply.status === 200);
  const ready = await runReadmeLineAsync(readme, LINE.ready, { values: { '<your-domain>': domain }, env: { ...SYSTEM_ENV, CURL_CA_BUNDLE: tls.cert } });
  assert.deepEqual(JSON.parse(ready), { ready: true, causes: [] });
  const sellerPid = mainPid('dacs-seller');
  assert.equal(output(['ps', '-o', 'uid=', '-p', String(sellerPid)]).trim(), String(seller.uid));
  const installedModule = (...segments) => pathToFileURL(realpathSync(join(APP, 'node_modules', '@kynesyslabs', ...segments))).href;
  assert.deepEqual(loader.transcript().moduleSubstitutions.filter((record) => record.pid === sellerPid).map((record) => record.url).sort(), [installedGuardUrl(APP),
    installedModule('dacs-seller', 'src', 'devnet-demo', 'deployment-qualification.mjs')].sort());

  // Stopped, the seller wrote its connections: each one admitted, to the fixture node.
  await sudoAsync('systemctl', 'stop', 'dacs-seller');
  const connections = loader.transcript().connections.filter((record) => record.pid === sellerPid);
  assert.ok(connections.length > 0 && connections.every((record) => record.admitted && (record.call !== 'net.Socket.connect' || record.port === nodePort)),
    JSON.stringify(connections));
  assert.equal(node.chainWrites(), 0);

  // Every README shell line was run or classified once; the README substitutions hold all five kinds, apart from the loader's.
  assert.deepEqual([...readme.handled].sort(), [...README_ORDER].sort());
  assert.deepEqual([...new Set(readme.substitutions.map((entry) => entry.kind))].sort(), [1, 2, 3, 4, 5]);
  assert.deepEqual(fixtureSetup.map((entry) => entry.step), ['sudoers drop-in', 'deployment record', 'held Listing', 'funding', 'caddy unit', 'seller unit drop-in']);
});
