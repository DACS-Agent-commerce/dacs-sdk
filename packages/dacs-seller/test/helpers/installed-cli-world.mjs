// Unshipped test helpers for a seller installed from the prepared consumer: run its `dacs-seller` bin and the seller-user child
// under the fixture loader, set up a data directory whose Listing the HTTPS fixture node already holds (before or after
// `listing publish` adopts it), and map the packed systemd unit's ExecStart line onto the prepared consumer.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalize } from '@kynesyslabs/dacs';
import { SELLER_CHILD_OPERATIONS, hasExactFields } from './seller-user-child.mjs';

const { SELLER_KEY_FILE, listingTermsFromConfig, listingTermsFromListing, parseSellerConfig } = await import('../../src/cli/config.mjs');

const SELLER_CHILD_PATH = fileURLToPath(new URL('./seller-user-child.mjs', import.meta.url));
const SELLER_ACCOUNT = 'dacs-seller';
const CHILD_TIMEOUT_MS = 120_000;
const GATE_TIMEOUT_MS = 10_000;
const MAX_CHILD_OUTPUT_BYTES = 1024 * 1024;
// The unit's paths that the command-line probe maps onto the prepared consumer and the test's data directory.
const UNIT_APP_ROOT = '/opt/dacs-seller';
const UNIT_DATA_DIRECTORY = '/var/lib/dacs-seller';
const NODE_PATH_PLACEHOLDER = '<node-path>';
// The fixture Listing's terms: a non-default deadline, so a Listing built without the configured one differs.
const FIXTURE_LISTING = Object.freeze({ listingId: 'TEST-installed-listing', displayName: 'TEST installed seller', title: 'TEST text', description: 'TEST description',
  category: 'test.text', tags: ['test'], priceDem: '1.00', deadlineSecAfterCommit: 7200 });
const LISTING_LEAD_MS = 60_000;
const LISTING_VALIDITY_MS = 7 * 24 * 3600_000;
const EXPECTED_SIZE_BYTES = 1024;
const FUNDING_DEM = 1000;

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

// Runs `argv` with exactly `env` and `input` on stdin; resolves `{ pid, status, signal, stdout, stderr }`. Rejects when the child
// cannot start or writes more than MAX_CHILD_OUTPUT_BYTES; a child still running at CHILD_TIMEOUT_MS is killed.
function runChild(argv, { env, input = '', cwd }) {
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

// The child entry the seller account runs: a copy in a 0755 directory under RUNNER_TEMP, made unless `dryRun`.
function stagedChildPath(dryRun) {
  if (!process.env.RUNNER_TEMP) throw new Error('TEST-seller-child:runner-temp');
  const directory = join(process.env.RUNNER_TEMP, 'dacs-seller-user-child'), path = join(directory, 'seller-user-child.mjs');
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

// The complete seller.json of the fixture world.
const fixtureConfig = ({ dataDirectory, rpcUrl, publicOrigin }) => ({
  format: 'dacs-seller-config/v1', dataDirectory, keyPath: join(dataDirectory, SELLER_KEY_FILE), rpcUrl, publicOrigin,
  listener: { mode: 'proxy', host: '127.0.0.1', port: 8080 }, directoryOrigin: null, listing: { ...FIXTURE_LISTING, tags: [...FIXTURE_LISTING.tags] },
  service: { kind: 'fixed-text', text: 'TEST response' }, sellerApproval: { mode: 'policy' },
});

/**
 * A new data directory under `work`, made by the installed `init`, with a complete seller.json naming `fixtureNode`'s rpcUrl and
 * `publicOrigin`, and a Listing the installed key signed with its storage CREATE, held by `fixtureNode` as applied, and the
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
  const now = Date.now();
  const { listing, signedTransaction, claim } = await child('signHeldListing', { dataDirectory, presentedAt: now, sessionNonce: randomBytes(32).toString('hex'),
    listingVersion: 1, notBefore: now - LISTING_LEAD_MS, notAfter: now + LISTING_VALIDITY_MS, expectedSizeBytes: EXPECTED_SIZE_BYTES, createNonce: 1, timestamp: now });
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

/**
 * The packed unit's command line run as the unit would run it: its one ExecStart with `<node-path>` as this Node binary,
 * `/opt/dacs-seller` as the prepared consumer `app` and `/var/lib/dacs-seller` as `dataDirectory`, under its UMask through
 * `/bin/sh -c 'umask <mask>; exec "$@"'`, with the environment childEnvironment(work, loader). With `dryRun` resolves
 * `{ argv, env, umask }` and spawns nothing; otherwise also `child`, whose stdout and stderr are pipes the caller reads, and
 * `exit`, a promise of `{ status, signal }`. Throws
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
  const exit = new Promise((resolve) => child.on('exit', (status, signal) => resolve({ status, signal })));
  return { argv, env, umask, child, exit };
}
