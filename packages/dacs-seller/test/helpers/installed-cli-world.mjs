// Unshipped test helpers for a seller installed from the prepared consumer: run its `dacs-seller` bin and the seller-user child
// under the fixture loader, set up a data directory whose Listing the HTTPS fixture node already holds (before or after
// `listing publish` adopts it), map the packed systemd unit's ExecStart line onto the prepared consumer, and ready such a seller
// for that line's `start` and launch it. For a paid purchase from that seller: seed both parties' enrollments, run the buyer in
// its own child, approve the seller's held writes as its operator, and read the seller's routed commitment back.
import assert from 'node:assert/strict';
import { fork, spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, watch } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalize, contentHash, finalityCommitmentAddress } from '@kynesyslabs/dacs';
import { freePort } from './caddy-harness.mjs';
import { cliFixtureLoader } from './cli-fixture-loader.mjs';
import { startHttpsCliFixtureNode } from './cli-https-fixture-node.mjs';
import { makeFixtureDeploymentRecord } from './fixture-deployment-record.mjs';
import { SELLER_CHILD_OPERATIONS, hasExactFields } from './seller-user-child.mjs';

const { SELLER_CONFIG_FILE, SELLER_KEY_FILE, listingTermsFromConfig, listingTermsFromListing, parseSellerConfig, sellerReceiptFeeCeilings } = await import('../../src/cli/config.mjs');
const { loadServiceProducer } = await import('../../src/cli/service-producer.mjs');
const { approvalIdOfName, approvalPaths, parseAskSummary } = await import('../../src/cli/approval-files.mjs');

const SELLER_CHILD_PATH = fileURLToPath(new URL('./seller-user-child.mjs', import.meta.url));
const BUYER_CHILD_PATH = fileURLToPath(new URL('./installed-buyer-child.mjs', import.meta.url));
// The longest one buyer operation may take: a commitment waits for the operator's approval and the seller's write.
const BUYER_CALL_TIMEOUT_MS = 180_000;
// The current entry of the published test-only enrollment vectors, whose profile, modules and evidence every seeded entry takes.
const ENROLLMENT_VECTOR_ENTRY = JSON.parse(JSON.parse(readFileSync(new URL('../vectors/enrollment/answers.json', import.meta.url), 'utf8'))['current-entry'].answer).response.entries[0];
const SELLER_ACCOUNT = 'dacs-seller';
const CHILD_TIMEOUT_MS = 120_000;
const GATE_TIMEOUT_MS = 10_000;
const MAX_CHILD_OUTPUT_BYTES = 1024 * 1024;
// The most a unit-started seller may write to each of stdout and stderr.
const MAX_UNIT_OUTPUT_BYTES = 32 * 1024;
// The unit's paths that the command-line probe maps onto the prepared consumer and the test's data directory.
const UNIT_APP_ROOT = '/opt/dacs-seller';
const UNIT_DATA_DIRECTORY = '/var/lib/dacs-seller';
const NODE_PATH_PLACEHOLDER = '<node-path>';
// The fixture Listing's terms: a non-default deadline, so a Listing built without the configured one differs.
const FIXTURE_LISTING = Object.freeze({ listingId: 'TEST-installed-listing', displayName: 'TEST installed seller', title: 'TEST text', description: 'TEST description',
  category: 'test.text', tags: ['test'], priceDem: '1.00', deadlineSecAfterCommit: 7200 });
const LISTING_LEAD_MS = 60_000;
const LISTING_VALIDITY_MS = 7 * 24 * 3600_000;
const FUNDING_DEM = 1000;
/** The published test-only enrollment attestation key (base64url) that every installed `start` here pins. */
export const FIXTURE_ENROLLMENT_KEY = JSON.parse(readFileSync(new URL('../vectors/enrollment/test-public-key.json', import.meta.url), 'utf8')).trustedNode.publicKey;
/** The testnet receipt fee ceilings, in OS, that every installed `start` here runs with. */
export const FIXTURE_START_CEILINGS = Object.freeze({ payFeeCeilingOs: '4000000000', anchorFeeCeilingOs: '4000000000' });
const LISTENING_LINE = /^listening: (\S+)$/m;

/**
 * `'seller-user'` exactly when this is the disposable GitHub-hosted runner prepared for the seller account
 * (DACS_SELLER_DISPOSABLE_RUNNER=1, CI=true, RUNNER_ENVIRONMENT=github-hosted, `sudo -n true` succeeds, systemd is the system
 * manager and the `dacs-seller` account exists), otherwise `'same-user'`.
 */
export function sellerChildMode(env = process.env) {
  if (env.DACS_SELLER_DISPOSABLE_RUNNER !== '1' || env.CI !== 'true' || env.RUNNER_ENVIRONMENT !== 'github-hosted') return 'same-user';
  const succeeds = (command, args) => spawnSync(command, args, { stdio: 'ignore', timeout: GATE_TIMEOUT_MS }).status === 0;
  return succeeds('sudo', ['-n', 'true']) && existsSync('/run/systemd/system') && succeeds('id', ['-u', SELLER_ACCOUNT]) ? 'seller-user' : 'same-user';
}

/**
 * Runs `argv` with exactly `env` and `input` on stdin, without blocking this process's event loop, so a fixture node served from
 * this process can answer the child. Resolves `{ pid, status, signal, stdout, stderr }`. Rejects when the child cannot start or
 * writes more than MAX_CHILD_OUTPUT_BYTES; a child still running at CHILD_TIMEOUT_MS is killed.
 */
export function runChild(argv, { env, input = '', cwd }) {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), { env, cwd, stdio: ['pipe', 'pipe', 'pipe'], timeout: CHILD_TIMEOUT_MS, killSignal: 'SIGKILL' });
    const output = { stdout: [], stderr: [] };
    let size = 0;
    for (const name of ['stdout', 'stderr']) {
      child[name].on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_CHILD_OUTPUT_BYTES) { child.kill('SIGKILL'); reject(new Error('TEST-child-output-too-large')); }
        output[name].push(chunk);
      });
    }
    child.on('error', reject);
    child.on('close', (status, signal) => resolve({ pid: child.pid, status, signal, stdout: Buffer.concat(output.stdout).toString('utf8'), stderr: Buffer.concat(output.stderr).toString('utf8') }));
    child.stdin.end(input);
  });
}

/** The environment every installed child gets: PATH, TMPDIR at `work`, and the loader's variables; nothing else is inherited. */
export const childEnvironment = (work, loader) => ({ PATH: process.env.PATH, TMPDIR: work, ...loader.env });

/** The installed bin of the prepared consumer `app`. */
export const installedBin = (app) => join(app, 'node_modules', '@kynesyslabs', 'dacs-seller', 'bin', 'dacs-seller.mjs');

/** Runs the installed bin of `app` with `args` under `loader` in `work`; resolves `{ pid, status, signal, stdout, stderr }`. */
export function runInstalledBin({ app, work, loader, args }) {
  return runChild([process.execPath, installedBin(app), ...args], { env: childEnvironment(work, loader), cwd: work });
}

/** The 0755 directory under RUNNER_TEMP that holds the staged seller-user child; the caller removes it. Throws `TEST-seller-child:runner-temp` without RUNNER_TEMP. */
export function stagedChildDirectory() {
  if (!process.env.RUNNER_TEMP) throw new Error('TEST-seller-child:runner-temp');
  return join(process.env.RUNNER_TEMP, 'dacs-seller-user-child');
}

// The child entry the seller account runs: a copy in `stagedChildDirectory()`, made unless `dryRun`.
function stagedChildPath(dryRun) {
  const directory = stagedChildDirectory(), path = join(directory, 'seller-user-child.mjs');
  if (!dryRun) {
    mkdirSync(directory, { recursive: true, mode: 0o755 });
    chmodSync(directory, 0o755);
    copyFileSync(SELLER_CHILD_PATH, path);
    chmodSync(path, 0o644);
  }
  return path;
}

/**
 * Runs one seller-user child `operation` with `input` on stdin and `env` (a cliFixtureLoader env) added to PATH. `mode` is
 * `'same-user'` (this process's user) or `'seller-user'` (`sudo -n -u dacs-seller` on a staged copy). With `dryRun` it resolves
 * `{ argv, env, stdin }` and spawns nothing. Otherwise resolves the operation's result, whose fields must be exactly the
 * operation's `resultFields`. Throws `TEST-seller-child:mode` for any other mode before a spawn, and an error with the child's
 * `code` and `field` when the child refuses.
 */
export async function runSellerUserChild({ operation, input, env, mode, dryRun = false }) {
  if (mode !== 'same-user' && mode !== 'seller-user') throw new Error('TEST-seller-child:mode');
  const entry = mode === 'same-user' ? SELLER_CHILD_PATH : stagedChildPath(dryRun);
  const argv = [...(mode === 'same-user' ? [] : ['sudo', '-n', '-u', SELLER_ACCOUNT]), process.execPath, entry, operation];
  const childEnv = { PATH: process.env.PATH, ...env }, stdin = JSON.stringify(input);
  if (dryRun) return { argv, env: childEnv, stdin };
  const { status, stdout, stderr } = await runChild(argv, { env: childEnv, input: stdin });
  let result;
  try { result = JSON.parse(stdout); } catch { throw new Error(`TEST-seller-child:${operation}:exit-${status}:${stderr.trim()}`); }
  if (status === 2 && typeof result?.refusal === 'string') throw Object.assign(new Error(`TEST-seller-child:${operation}:${result.refusal}`), { code: result.refusal, field: result.field ?? null });
  if (status !== 0 || !hasExactFields(result, SELLER_CHILD_OPERATIONS[operation].resultFields)) throw new Error(`TEST-seller-child:${operation}:result`);
  return result;
}

/**
 * Sets `enrollmentAttestationKey` and both `receiptFeeCeilings` members in the private seller.json of `dataDirectory` through the
 * seller-user child (operation `writeStartConfig`, in the mode sellerChildMode gives `loader.env`), keeping every other field and
 * replacing the file atomically. Resolves `{ configPath, mode: 384, config }` (the public config). Rejects with the child's refusal
 * `code` and `field`: `fixture_start_config_unavailable` (a missing, linked or non-private seller.json, or a failed write),
 * `fixture_start_config_invalid` (a key or ceiling pair outside its form) or the installed parser's own code; the file is then
 * unchanged. An `app` or `work` member is accepted and not read: the child runs the install `loader` was made for.
 */
export function rewriteSellerStartConfig({ dataDirectory, loader, enrollmentAttestationKey, receiptFeeCeilings }) {
  return runSellerUserChild({ operation: 'writeStartConfig', input: { dataDirectory, enrollmentAttestationKey, receiptFeeCeilings }, env: loader.env,
    mode: sellerChildMode(loader.env) });
}

// The complete seller.json of the fixture world.
const fixtureConfig = ({ dataDirectory, rpcUrl, publicOrigin }) => ({
  format: 'dacs-seller-config/v1', dataDirectory, keyPath: join(dataDirectory, SELLER_KEY_FILE), rpcUrl, publicOrigin,
  listener: { mode: 'proxy', host: '127.0.0.1', port: 8080 }, directoryOrigin: null, listing: { ...FIXTURE_LISTING, tags: [...FIXTURE_LISTING.tags] },
  service: { kind: 'fixed-text', text: 'TEST response' }, sellerApproval: { mode: 'policy' },
});

// The canonical size of the report `config.service` produces as `producerClaim` under `config.listing`'s terms. Every member that
// differs between jobs (job id, Agreement and Listing hashes, settlement id) has a fixed length, so one sample report has the size
// of each real one: the size a Listing must declare for the seller to deliver.
export async function serviceReportSize(config, producerClaim) {
  const produce = await loadServiceProducer(config.service, producerClaim);
  const listing = { listingId: config.listing.listingId, listingVersion: 1, offering: { title: config.listing.title } };
  const listingRef = { listingId: listing.listingId, version: listing.listingVersion, contentHash: contentHash(listing) };
  return Buffer.byteLength(canonicalize(produce({ agreement: { jobId: '0'.repeat(26), listingRef }, listing, settlementId: `demos:${'0'.repeat(64)}` })));
}

/**
 * A new data directory under `work`, made by the installed `init`, with a complete seller.json naming `fixtureNode`'s rpcUrl and
 * `publicOrigin`, and a Listing the installed key signed, declaring the size of the report seller.json's service produces, with
 * its storage CREATE, held by `fixtureNode` as applied, and the
 * seller's address funded. Nothing is published locally: there is no stage. Every child runs under `loader` as this process's
 * user. Resolves `{ node, dataDirectory, listing, config, close() }`; `close()` removes the directory.
 */
export async function preparePrepublicationSeller({ app, work, fixtureNode, loader, publicOrigin }) {
  const parent = realpathSync(mkdtempSync(join(work, 'seller-')));
  chmodSync(parent, 0o700);
  const dataDirectory = join(parent, 'data');
  const init = await runInstalledBin({ app, work, loader, args: ['init', '--data-dir', dataDirectory] });
  assert.equal(init.status, 0, init.stderr);
  const address = /^address: (\S+)$/m.exec(init.stdout)?.[1];
  const config = fixtureConfig({ dataDirectory, rpcUrl: fixtureNode.rpcUrl, publicOrigin });
  const child = (operation, input) => runSellerUserChild({ operation, input, env: loader.env, mode: 'same-user' });
  await child('writeSellerConfig', { dataDirectory, config });
  const now = Date.now(), expectedSizeBytes = await serviceReportSize(config, `did:demos:agent:${address.slice(2)}`);
  const { listing, signedTransaction, claim } = await child('signHeldListing', { dataDirectory, presentedAt: now, sessionNonce: randomBytes(32).toString('hex'),
    listingVersion: 1, notBefore: now - LISTING_LEAD_MS, notAfter: now + LISTING_VALIDITY_MS, expectedSizeBytes, createNonce: 1, timestamp: now });
  assert.equal(canonicalize(listingTermsFromListing(listing)), canonicalize(listingTermsFromConfig(parseSellerConfig(Buffer.from(JSON.stringify(config))), claim)),
    'the held Listing carries the terms seller.json gives');
  fixtureNode.holdListing({ listing, signedTransaction });
  fixtureNode.credit(address, FUNDING_DEM);
  return { node: fixtureNode, dataDirectory, listing, config, close: () => rmSync(parent, { recursive: true, force: true }) };
}

/**
 * preparePrepublicationSeller's world after the installed `listing publish` adopted the held Listing: stage 5 is recorded with
 * origin `adopted`. Resolves the same `{ node, dataDirectory, listing, config, close() }`.
 */
export async function prepareInstalledSeller(options) {
  const world = await preparePrepublicationSeller(options);
  const published = await runInstalledBin({ app: options.app, work: options.work, loader: options.loader, args: ['listing', 'publish', '--data-dir', world.dataDirectory] });
  assert.equal(published.status, 0, published.stderr);
  const { publication } = await runSellerUserChild({ operation: 'inspectSellerState', input: { dataDirectory: world.dataDirectory, listingId: world.config.listing.listingId },
    env: options.loader.env, mode: 'same-user' });
  assert.equal(publication.at(-1)?.origin, 'adopted');
  return world;
}

// The [Service] section's `key=value` lines of `unitText`, as [key, value] pairs in order.
function serviceEntries(unitText) {
  let section = null;
  const entries = [];
  for (const line of unitText.split('\n').map((text) => text.trim())) {
    if (line.startsWith('[')) section = line;
    else if (section === '[Service]' && line !== '' && !line.startsWith('#')) entries.push([line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]);
  }
  return entries;
}

// The one value of `key` in the unit's [Service] section; throws TEST-unit-mapping:<key> for none or more than one.
function onlyValue(entries, key) {
  const values = entries.filter(([name]) => name === key).map(([, value]) => value);
  if (values.length !== 1) throw new Error(`TEST-unit-mapping:${key}`);
  return values[0];
}

// Starts capturing `child`'s stdout and stderr as UTF-8 text, each at most MAX_UNIT_OUTPUT_BYTES: a stream that would pass it
// kills the child, and `exited` then rejects TEST-unit-output-overflow:<stream>. Returns `{ exited, output }`: `exited` resolves
// `{ code, signal }` once the child exited and both streams closed; `output[stream]` is the text so far.
function captureUnitChild(child) {
  const output = { stdout: '', stderr: '' };
  let overflow = null;
  for (const stream of ['stdout', 'stderr']) {
    child[stream].setEncoding('utf8');
    child[stream].on('data', (text) => {
      if (Buffer.byteLength(output[stream]) + Buffer.byteLength(text) > MAX_UNIT_OUTPUT_BYTES) {
        overflow ??= stream;
        child.kill('SIGKILL');
      } else output[stream] += text;
    });
  }
  const exited = new Promise((resolve, reject) => child.on('close', (code, signal) => (overflow === null ? resolve({ code, signal })
    : reject(new Error(`TEST-unit-output-overflow:${overflow}`)))));
  return { exited, output };
}

/**
 * The packed unit's command line run as the unit would run it: its one ExecStart with `<node-path>` as this Node binary,
 * `/opt/dacs-seller` as the prepared consumer `app` and `/var/lib/dacs-seller` as `dataDirectory`, under its UMask through
 * `/bin/sh -c 'umask <mask>; exec "$@"'`, with the environment childEnvironment(work, loader). With `dryRun` resolves
 * `{ argv, env, umask }` and spawns nothing; otherwise also the running child: `child`, its `pid`, `signal(name)` (sends that
 * signal to it), `exited` (a promise of `{ code, signal }` once it exited and its output closed) and `stdout` and `stderr`, its
 * output so far as UTF-8 text, final once `exited` resolved. Each stream is drained as it arrives and capped at 32 KiB: more
 * kills the child and `exited` rejects TEST-unit-output-overflow:<stream>. Throws
 * TEST-unit-mapping:<what> for a unit without exactly one ExecStart and UMask, or with a word it cannot map.
 */
export async function startFromUnit({ unitText, app, work, dataDirectory, loader, dryRun = false }) {
  const entries = serviceEntries(unitText), umask = onlyValue(entries, 'UMask');
  if (!/^0[0-7]{3}$/.test(umask)) throw new Error('TEST-unit-mapping:UMask');
  const command = onlyValue(entries, 'ExecStart').split(' ').map((word) => {
    if (word === NODE_PATH_PLACEHOLDER) return realpathSync(process.execPath);
    if (word === UNIT_DATA_DIRECTORY) return dataDirectory;
    if (word.startsWith(`${UNIT_APP_ROOT}/`)) return join(app, word.slice(UNIT_APP_ROOT.length));
    if (word.startsWith('/') || word.includes('<')) throw new Error(`TEST-unit-mapping:${word}`);
    return word;
  });
  const argv = ['/bin/sh', '-c', `umask ${umask}; exec "$@"`, 'sh', ...command], env = childEnvironment(work, loader);
  if (dryRun) return { argv, env, umask };
  const child = spawn(argv[0], argv.slice(1), { env, cwd: work, stdio: ['ignore', 'pipe', 'pipe'] });
  const { exited, output } = captureUnitChild(child);
  return { argv, env, umask, child, pid: child.pid, signal: (name) => child.kill(name), exited,
    get stdout() { return output.stdout; }, get stderr() { return output.stderr; } };
}

/**
 * One close order for a test's fixtures. `defer(close)` adds a closer; after the test, whether it passed, failed an assertion or
 * stopped part way through setup, each added closer runs once, last added first: Caddy stops before the start child it proxies
 * to, the start child before its world is removed, and the world before its node closes. Every closer runs even when one fails;
 * the failures are then thrown together as one AggregateError `TEST-fixture-close-failed`, so a failed close fails the test
 * instead of being lost. Returns `defer`.
 */
export function closeInReverse(t) {
  const closers = [];
  t.after(async () => {
    const failures = [];
    for (const close of closers.reverse()) {
      try { await close(); } catch (error) { failures.push(error); }
    }
    if (failures.length > 0) throw new AggregateError(failures, 'TEST-fixture-close-failed');
  });
  return (close) => { closers.push(close); };
}

/** The packed systemd unit of the prepared consumer `app`. */
export const installedUnitText = (app) => readFileSync(join(app, 'node_modules', '@kynesyslabs', 'dacs-seller', 'templates', 'dacs-seller.service'), 'utf8');

/**
 * Readies `world`'s seller.json for `start`: its listener on `listenerPort` and its node at `rpcUrl` (the world's by default),
 * written whole, then the fixture enrollment key and receipt fee ceilings set through rewriteSellerStartConfig. Checks that the
 * file on disk parses with both values and that sellerReceiptFeeCeilings accepts it. Resolves rewriteSellerStartConfig's result.
 */
export async function configureSellerStart({ world, loader, listenerPort, rpcUrl = world.config.rpcUrl }) {
  const config = { ...world.config, rpcUrl, listener: { ...world.config.listener, port: listenerPort } };
  await runSellerUserChild({ operation: 'writeSellerConfig', input: { dataDirectory: world.dataDirectory, config }, env: loader.env, mode: 'same-user' });
  const rewritten = await rewriteSellerStartConfig({ dataDirectory: world.dataDirectory, loader, enrollmentAttestationKey: FIXTURE_ENROLLMENT_KEY,
    receiptFeeCeilings: FIXTURE_START_CEILINGS });
  const parsed = parseSellerConfig(readFileSync(join(world.dataDirectory, SELLER_CONFIG_FILE)));
  assert.deepEqual([parsed.enrollmentAttestationKey, { ...sellerReceiptFeeCeilings(parsed) }, parsed.rpcUrl, parsed.listener.port],
    [FIXTURE_ENROLLMENT_KEY, { ...FIXTURE_START_CEILINGS }, rpcUrl, listenerPort], 'seller.json holds the start values');
  return rewritten;
}

/**
 * An installed seller ready for `start`, in `directory` (made private): a fresh HTTPS fixture node, the world
 * prepareInstalledSeller adopted over a connection that trusts the node's CA, its seller.json readied by configureSellerStart on
 * a free listener port, and a test-only deployment record for the node's rpcUrl. Adds the node's and the world's closers to
 * `defer` (closeInReverse), node first. Resolves `{ node, world, listenerPort, fixtureRecord }`.
 */
export async function prepareStartWorld({ app, directory, defer, publicOrigin }) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  const node = await startHttpsCliFixtureNode({ directory, stateFile: join(directory, 'chain.json') });
  defer(() => node.close());
  const loader = cliFixtureLoader({ app, work: directory, allowedPorts: [Number(new URL(node.rpcUrl).port)], nodeCa: node.caFile });
  const world = await prepareInstalledSeller({ app, work: directory, fixtureNode: node, loader, publicOrigin });
  defer(() => world.close());
  const listenerPort = await freePort();
  await configureSellerStart({ world, loader, listenerPort });
  const fixtureRecord = makeFixtureDeploymentRecord({ rpcUrl: node.rpcUrl, now: Date.now(), directory: join(directory, 'deployment-record') });
  return { node, world, listenerPort, fixtureRecord };
}

/**
 * Launches the packed unit's command line (startFromUnit) for `dataDirectory` and resolves once the seller writes its
 * `listening: <url>` line or exits: `{ url, pid, signal(name), exit, output(), stop() }`. `url` is the listener's URL, or null
 * when the child exited first; `pid` and `signal` are startFromUnit's; `exit` resolves `{ status, signal }` once the child exited
 * and its output closed (and rejects as startFromUnit's `exited` does on too much output); `output()` is `{ stdout, stderr }` so
 * far; `stop()` sends SIGTERM unless the child exited and resolves `exit`.
 */
export async function launchUnitStart({ app, work, dataDirectory, loader }) {
  const running = await startFromUnit({ unitText: installedUnitText(app), app, work, dataDirectory, loader });
  const { child, pid, signal } = running;
  const exit = running.exited.then(({ code, signal: name }) => ({ status: code, signal: name }));
  let exited = false;
  const listening = new Promise((resolve) => {
    child.stdout.on('data', () => {
      const url = LISTENING_LINE.exec(running.stdout)?.[1];
      if (url !== undefined) resolve(url);
    });
  });
  const url = await Promise.race([listening, exit.then(() => { exited = true; return null; }, () => { exited = true; return null; })]);
  return { url, pid, signal, exit, output: () => ({ stdout: running.stdout, stderr: running.stderr }),
    stop: () => { if (!exited && child.exitCode === null) child.kill('SIGTERM'); return exit; } };
}

/**
 * The paid purchase's inputs a seller needs before it starts: `node` signs a current enrollment for `buyerClaim` (whom the seller
 * admits) and for `sellerClaim` (whom the buyer's authority reader selects), each with the published test vector's profile,
 * modules and evidence, through seedFixtureEnrollment. Nothing is committed or paid here: the buyer's Agreement CREATE and
 * transfer are signed during the purchase and held by the test as each is made. Returns `{ buyer, seller }`, the stored entries.
 */
export function preparePaidPurchase({ node, sellerClaim, buyerClaim }) {
  const entryFor = (claim) => ({ claim, profile: ENROLLMENT_VECTOR_ENTRY.profile, modules: ENROLLMENT_VECTOR_ENTRY.modules, evidence: ENROLLMENT_VECTOR_ENTRY.evidence, revoked: false });
  const [buyer] = node.seedFixtureEnrollment({ participantClaim: buyerClaim, entries: [entryFor(buyerClaim)] });
  const [seller] = node.seedFixtureEnrollment({ participantClaim: sellerClaim, entries: [entryFor(sellerClaim)] });
  return { buyer, seller };
}

/**
 * Starts the buyer child (installed-buyer-child.mjs) under `loader` in `work`, with only its IPC channel and its output, each
 * stream capped as startFromUnit caps it. Returns `{ pid, call(operation, input), close() }`: `call` resolves the operation's
 * result, and rejects an Error with the child's refusal `code`, `TEST-buyer-child:timeout:<operation>` after
 * BUYER_CALL_TIMEOUT_MS, or `TEST-buyer-child:exit:<stderr>` when the child exits first; `close()` asks a connected child to close
 * its connections and resolves its exit `{ code, signal }`.
 */
export function startInstalledBuyer({ work, loader }) {
  const child = fork(BUYER_CHILD_PATH, [], { cwd: work, env: childEnvironment(work, loader), execArgv: [], stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const { exited, output } = captureUnitChild(child), waiting = new Map();
  let next = 0;
  const settle = (id) => {
    const call = waiting.get(id);
    waiting.delete(id);
    clearTimeout(call.timer);
    return call;
  };
  child.on('message', ({ id, result, refusal }) => {
    const call = settle(id);
    if (refusal === undefined) call.resolve(result);
    else call.reject(Object.assign(new Error(`TEST-buyer-child:${refusal.code}:${refusal.message}`), { code: refusal.code }));
  });
  const failWaiting = () => { for (const id of [...waiting.keys()]) settle(id).reject(new Error(`TEST-buyer-child:exit:${output.stderr}`)); };
  exited.then(failWaiting, failWaiting);
  const call = (operation, input = {}) => new Promise((resolve, reject) => {
    const id = ++next, timer = setTimeout(() => settle(id).reject(new Error(`TEST-buyer-child:timeout:${operation}`)), BUYER_CALL_TIMEOUT_MS);
    waiting.set(id, { resolve, reject, timer });
    child.send({ id, operation, input });
  });
  return { pid: child.pid, call, close: async () => { if (child.connected) await call('close'); return exited; } };
}

/**
 * Runs `during()` while answering the started seller's approval asks as its operator: each ask the seller publishes in the
 * pending approvals of `dataDirectory` is approved once through the installed `approvals approve <approvalId>` (runInstalledBin
 * with `app`, `work` and `loader`). Resolves `{ result, approved }`: `during`'s result and, for each ask, `{ artifactKind, jobId,
 * status }` (its summary and the command's exit status), after every approval it started finished.
 */
export async function approvingAsks({ app, work, loader, dataDirectory }, during) {
  const { pending } = approvalPaths(dataDirectory), seen = new Set(), approvals = [];
  const approveNew = () => {
    for (const name of readdirSync(pending)) {
      const approvalId = approvalIdOfName(name);
      if (approvalId === null || seen.has(approvalId)) continue;
      // An ask whose file is already gone has ended; one that does not parse yet is read again on the next change.
      let summary = null;
      try { summary = parseAskSummary(readFileSync(join(pending, name))); } catch { /* gone: nothing to approve */ }
      if (summary === null) continue;
      seen.add(approvalId);
      const { artifactKind, jobId } = summary;
      approvals.push(runInstalledBin({ app, work, loader, args: ['approvals', 'approve', approvalId, '--data-dir', dataDirectory] })
        .then(({ status }) => ({ artifactKind, jobId, status })));
    }
  };
  const watcher = watch(pending, approveNew);
  try {
    approveNew();
    const result = await during();
    return { result, approved: await Promise.all(approvals) };
  } finally { watcher.close(); }
}

/**
 * The one FinalityCommitmentRecord the seller's commitments route wrote for `jobId`, as `buyer` (startInstalledBuyer) reads it back
 * by name through the node's finality readback: resolves `{ record, nativeAddress, anchorTxRef, anchorReceipt }`, the commitment
 * a payment request carries. Nothing is preseeded: the node must have received exactly one write at the job's commitment
 * address, else this throws `TEST-routed-commitment:<count>`; a readback of another transaction throws
 * `TEST-routed-commitment:transaction`.
 */
export async function readRoutedCommitment({ node, buyer, jobId }) {
  const writes = node.writeRecords().filter((write) => write.logicalAddress === finalityCommitmentAddress(jobId));
  if (writes.length !== 1) throw new Error(`TEST-routed-commitment:${writes.length}`);
  const commitment = await buyer.call('readCommitment', { jobId });
  if (commitment.anchorTxRef.txHash !== writes[0].txHash || commitment.anchorReceipt.transactionRef.value !== writes[0].txHash) throw new Error('TEST-routed-commitment:transaction');
  return commitment;
}
