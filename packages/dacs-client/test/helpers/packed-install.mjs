// Packs the core, client and dacs-node archives and installs them offline in an empty app
// directory (no registry, no source-tree import). `copyWithAdmission` packs a temporary,
// never committed copy of the client whose hold constant is set to a state the test names.
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';

export const packageDir = fileURLToPath(new URL('../..', import.meta.url));
export const sdkDir = resolve(packageDir, '../..');
const nodeDir = join(sdkDir, 'packages/dacs-node');
const STATE_MODULE = 'src/dacs/purchase-admission-state.mjs';
const ADMISSION_STATES = ['held', 'testnet-tp1'];
const SHIPPED_DECLARATION = /^export const PURCHASE_ADMISSION = '(?:held|testnet-tp1)';$/gm;
// The lock records a version as published ("1.0.01" for pqcrypto); the installed manifest holds npm's normalized form ("1.0.1").
const canonicalVersion = version => version.replace(/(^|\.)0+(?=\d)/g, '$1');

// Where npm finds `name` for the package at `path`: its own node_modules, then each parent's, then the root's.
function lockEntryPath(packages, path, name) {
  for (let base = path; ; base = base.slice(0, Math.max(base.lastIndexOf('/node_modules/'), 0))) {
    const candidate = (base ? base + '/' : '') + 'node_modules/' + name;
    if (packages[candidate]) return candidate;
    if (!base.includes('/node_modules/')) return base ? lockEntryPath(packages, '', name) : null;
  }
}

/** Every [package path, dependency name] where a dependency or optional dependency named in a lock entry has no lock entry; `npm ci` refuses such a lock. */
export function lockMissingEntries(lock) {
  const missing = [];
  for (const [path, entry] of Object.entries(lock.packages)) {
    for (const name of Object.keys({ ...entry.dependencies, ...entry.optionalDependencies })) {
      if (!lockEntryPath(lock.packages, path, name)) missing.push([path, name]);
    }
  }
  return missing;
}

// npm's installed-tree lock has no entry for optional packages that were not installed on this platform, but the
// entries that name them still list them. Those packages are never installed here, so drop the names from the lock.
function dropUninstalledOptionalNames(lock) {
  for (const [path, entry] of Object.entries(lock.packages)) {
    for (const name of Object.keys(entry.optionalDependencies ?? {})) {
      if (!lockEntryPath(lock.packages, path, name)) delete entry.optionalDependencies[name];
    }
    if (entry.optionalDependencies && !Object.keys(entry.optionalDependencies).length) delete entry.optionalDependencies;
  }
}

/**
 * A temporary copy of the client package whose hold constant reads `state` ('held' or 'testnet-tp1'), whichever of the two
 * the checkout declares. Removed after the test. Throws TypeError for any other state, and fails unless the copy's state module
 * holds exactly one declaration of either value.
 */
export function copyWithAdmission(t, state) {
  if (!ADMISSION_STATES.includes(state)) throw new TypeError(`copyWithAdmission takes 'held' or 'testnet-tp1', not ${String(state)}`);
  const directory = mkdtempSync(join(tmpdir(), 'dacs-client-admission-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const path of ['src', 'package.json', 'README.md', 'LICENSE']) cpSync(join(packageDir, path), join(directory, path), { recursive: true });
  const stateModule = join(directory, STATE_MODULE);
  const source = readFileSync(stateModule, 'utf8');
  const declarations = source.match(SHIPPED_DECLARATION) ?? [];
  assert.equal(declarations.length, 1, `${STATE_MODULE} holds exactly one shipped PURCHASE_ADMISSION declaration`);
  writeFileSync(stateModule, source.replace(declarations[0], `export const PURCHASE_ADMISSION = '${state}';`));
  return directory;
}

// What the composition world needs besides the installed package.
const COMPOSITION_FILES = ['test/helpers/public-composition-world.mjs', 'test/helpers/payment-approval.mjs', 'test/helpers/purchase-integrity-operations.mjs',
  'test/helpers/purchase-integrity-database.mjs', 'test/helpers/passive-native-world.mjs', 'test/helpers/network-info.mjs', 'test/helpers/read-only-boundary.mjs', 'test/fixtures/listings.mjs', 'test/fixtures/wallet.mjs',
  'test/helpers/lease-relay.mjs', 'test/helpers/tp1-node-fixture.mjs', 'test/helpers/tp1-node-recorded-reads.json',
  'test/helpers/purchase-admission-hook.mjs', 'test/helpers/purchase-admission-double.mjs', 'test/helpers/payment-evidence-approval-double.mjs',
  'test/helpers/signed-transfer.mjs', 'test/fixtures/tp1-authority-reader.mjs', 'test/helpers/discovery-connector-loader.mjs'];

/** Copies the composition world's files, and any `extra` test files, into the empty `app`. The helpers reach the package as ../../src; here that is the installed copy. */
export function copyCompositionFiles(app, extra = []) {
  for (const path of [...COMPOSITION_FILES, ...extra]) {
    mkdirSync(dirname(join(app, path)), { recursive: true });
    cpSync(join(packageDir, path), join(app, path));
  }
  // The installed app has no monorepo parent. Keep the shared answer helpers of the node fixtures inside the app.
  for (const [answer, names] of [['node-transaction-answer.mjs', ['tp1-node-fixture.mjs', 'passive-native-world.mjs']], ['rc35-node-answer.mjs', ['network-info.mjs']]]) {
    cpSync(join(sdkDir, 'test/helpers', answer), join(app, 'test/helpers', answer));
    for (const name of names) {
      const fixture = join(app, 'test/helpers', name);
      writeFileSync(fixture, readFileSync(fixture, 'utf8').replace(`../../../../test/helpers/${answer}`, `./${answer}`));
    }
  }
  symlinkSync(join(app, 'node_modules/@kynesyslabs/dacs-client/src'), join(app, 'src'));
}

/**
 * Installs three archives offline; installedDependencyGraph selects npm's installed lock (including CI's --no-save demosdk version). Returns app, runner and node archive URL.
 * `stepTimeoutMs`, when given, kills any spawned step (SIGKILL) that runs longer, during the install and in the returned runner.
 * `installDeadlineMs`, when given, bounds the whole install: a step that would start at or after it fails without spawning, and each
 * step's timeout is cut to the time left. Without them no step is timed, as `spawnSync` itself has no timeout.
 */
export function installPackedPair(t, { clientDir = packageDir, installedDependencyGraph = false, stepTimeoutMs, installDeadlineMs, ingressRoot } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'dacs-client-consumer-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const spawnStep = (command, args, cwd, env, timeout) => {
    // A nested `node --test` must not inherit this runner's test context, or it reports nothing.
    const childEnv = { ...process.env, ...env, npm_config_cache: join(directory, '.npm-cache') };
    delete childEnv.NODE_TEST_CONTEXT;
    const result = spawnSync(command, args, { cwd, encoding: 'utf8', maxBuffer: 4 << 20, env: childEnv, ...(timeout === undefined ? {} : { timeout, killSignal: 'SIGKILL' }) });
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}${result.signal ? `\nsignal: ${result.signal}` : ''}${result.error?.code ? `\nerror: ${result.error.code}` : ''}`);
    return result.stdout;
  };
  const run = (command, args, cwd, env = {}) => spawnStep(command, args, cwd, env, stepTimeoutMs);
  const deadline = installDeadlineMs === undefined ? undefined : Date.now() + installDeadlineMs;
  const installStep = (command, args, cwd) => {
    if (deadline === undefined) return run(command, args, cwd);
    const left = deadline - Date.now();
    if (left <= 0) assert.fail(`install deadline passed before ${command} ${args.join(' ')}`);
    return spawnStep(command, args, cwd, {}, Math.min(stepTimeoutMs ?? Infinity, left));
  };
  const root = ingressRoot ?? sdkDir;
  const sources = [
    ['@kynesyslabs/dacs', root],
    ['@kynesyslabs/dacs-client', ingressRoot ? join(root, 'packages/dacs-client') : clientDir],
    ['@kynesyslabs/dacs-node', ingressRoot ? join(root, 'packages/dacs-node') : nodeDir],
  ];
  if (ingressRoot) sources.push(['@kynesyslabs/dacs-seller', join(root, 'packages/dacs-seller')]);
  const packedPackages = sources.map(([name, source]) => [
    name, JSON.parse(installStep('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', directory], source))[0], source,
  ]);
  const app = join(directory, 'app');
  mkdirSync(app);
  const dependencies = Object.fromEntries(packedPackages.map(([name, packed]) => [name, 'file:' + join(directory, packed.filename)]));
  const manifest = { name: 'TEST-packed-buyer', private: true, type: 'module', dependencies };
  writeFileSync(join(app, 'package.json'), JSON.stringify(manifest));
  // Stage exact installed runtime packages as local artifacts. This test owns
  // its fresh npm cache and never needs ambient registry tarballs or a network.
  const lock = JSON.parse(readFileSync(join(root, installedDependencyGraph ? 'node_modules/.package-lock.json' : 'package-lock.json')));
  lock.name = manifest.name;
  lock.packages[''] = manifest;
  for (const path of Object.keys(lock.packages)) {
    if (path && (!path.startsWith('node_modules/') || lock.packages[path].link)) delete lock.packages[path];
  }
  const dependencyArtifacts = join(directory, 'dependencies');
  mkdirSync(dependencyArtifacts);
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (!path || entry.dev || entry.optional) continue;
    const installed = join(root, path);
    const installedVersion = JSON.parse(readFileSync(join(installed, 'package.json'))).version;
    assert.equal(canonicalVersion(installedVersion), canonicalVersion(entry.version), path);
    entry.version = installedVersion;
    const artifact = join(dependencyArtifacts, String(Object.keys(lock.packages).indexOf(path)) + '.tgz');
    installStep('tar', ['-czf', artifact, '--exclude=./node_modules', '--transform=s,^.,package,', '-C', installed, '.'], directory);
    entry.resolved = 'file:' + artifact;
    entry.integrity = 'sha512-' + createHash('sha512').update(readFileSync(artifact)).digest('base64');
  }
  for (const [name, packed, source] of packedPackages) {
    const pkg = JSON.parse(readFileSync(join(source, 'package.json')));
    lock.packages['node_modules/' + name] = { version: pkg.version, resolved: dependencies[name], integrity: packed.integrity,
      dependencies: pkg.dependencies, optionalDependencies: pkg.optionalDependencies,
      peerDependencies: pkg.peerDependencies, peerDependenciesMeta: pkg.peerDependenciesMeta, engines: pkg.engines };
  }
  writeFileSync(join(app, 'package-lock.json'), JSON.stringify(lock));
  if (installedDependencyGraph) {
    // Recompute flags after removing workspace roots, so the seller's mandatory
    // SQLite dependency does not survive as a required dependency of this app.
    installStep('npm', ['install', '--package-lock-only', '--offline', '--ignore-scripts', '--omit=dev', '--omit=optional', '--no-audit', '--no-fund'], app);
    // That step does not keep entries for optional packages absent from this machine, so drop the names that point at them.
    const recomputed = JSON.parse(readFileSync(join(app, 'package-lock.json')));
    dropUninstalledOptionalNames(recomputed);
    writeFileSync(join(app, 'package-lock.json'), JSON.stringify(recomputed));
  }
  assert.deepEqual(lockMissingEntries(JSON.parse(readFileSync(join(app, 'package-lock.json')))), []);
  // With the seller the lock is a cut of the repository's own. npm 11 would resolve the peers of its packages again and refuse it. Without
  // the seller the flag would leave the optional peer better-sqlite3 installed.
  installStep('npm', ['ci', ...(ingressRoot ? ['--legacy-peer-deps'] : []), '--offline', '--ignore-scripts', '--omit=dev', '--omit=optional', '--no-audit', '--no-fund'], app);
  if (ingressRoot) {
    const artifacts = Object.fromEntries(packedPackages.map(([name, packed]) => [
      name, createHash('sha256').update(readFileSync(join(directory, packed.filename))).digest('hex'),
    ]));
    return { app, artifacts };
  }
  return { app, run, nodeArchive: dependencies['@kynesyslabs/dacs-node'] };
}
