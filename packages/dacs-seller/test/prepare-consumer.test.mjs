// The setup script is the only path from this checkout to an installable
// package. It only ever fills a directory it creates itself, so these cases
// pin that an existing path is never touched, a failed setup leaves nothing
// behind and concurrent runs cannot share one directory. A stub `npm` on PATH
// keeps the cases offline and deterministic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sellerSourceFingerprint, staleSetupReason } from '../../../scripts/prepare-seller-consumer.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const script = join(root, 'scripts', 'prepare-seller-consumer.mjs');
const RUN_TIMEOUT_MS = 120000;
const WAIT_STEP_MS = 10;
const PACKAGE_VERSION = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;

// pack answers with the tarball names the consumer lock records; ci installs
// the tree npm would have built, without the registry or the native build.
// PREPARE_PROBE_FAIL makes one step fail; PREPARE_PROBE_BARRIER holds ci until
// two runs reach it; PREPARE_PROBE_HOLD holds ci until the test releases it.
const STUB = `import {existsSync,mkdirSync,readdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
const args=process.argv.slice(2),env=process.env,deadline=Date.now()+60000;
const waitUntil=ready=>{while(!ready())if(Date.now()>deadline)process.exit(3);};
writeFileSync(env.PREPARE_PROBE_LOG,args.join(' ')+'\\n',{flag:'a'});
if(env.PREPARE_PROBE_FAIL===args[0])process.exit(1);
if(args[0]==='pack'){
 const destination=args[args.indexOf('--pack-destination')+1],workspace=args.includes('--workspace')?args[args.indexOf('--workspace')+1]:'@kynesyslabs/dacs';
 const name=workspace.replace('@kynesyslabs/',''),file=name+'-${PACKAGE_VERSION}.tgz';
 writeFileSync(join(destination,file),'stub tarball');
 process.stdout.write(JSON.stringify([{filename:file,integrity:'sha512-stub',files:[]}])+'\\n');
}
if(args[0]==='ci'){
 if(env.PREPARE_PROBE_BARRIER){writeFileSync(join(env.PREPARE_PROBE_BARRIER,String(process.pid)),'');waitUntil(()=>readdirSync(env.PREPARE_PROBE_BARRIER).length>=2);}
 if(env.PREPARE_PROBE_HOLD){writeFileSync(join(env.PREPARE_PROBE_HOLD,'started'),'');waitUntil(()=>existsSync(join(env.PREPARE_PROBE_HOLD,'release')));}
 for(const name of ['dacs','dacs-client','dacs-node','dacs-seller']){mkdirSync(join(process.cwd(),'node_modules/@kynesyslabs',name),{recursive:true});writeFileSync(join(process.cwd(),'node_modules/@kynesyslabs',name,'package.json'),'{}\\n');}
}
`;

// Fixtures need an absolute folder outside this checkout: TMPDIR may be relative
// or lie inside it, and the script rightly refuses to prepare a consumer there.
function fixtureParent() {
  const temporary = realpathSync(tmpdir()), checkout = statSync(root, { bigint: true });
  for (let directory = temporary; ; directory = dirname(directory)) {
    const entry = statSync(directory, { bigint: true });
    if (entry.dev === checkout.dev && entry.ino === checkout.ino) return dirname(directory);
    if (dirname(directory) === directory) return temporary;
  }
}

function fixture(t) {
  const base = mkdtempSync(join(fixtureParent(), 'dacs-seller-prepare-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const bin = join(base, 'bin'), stub = join(base, 'stub.mjs'), log = join(base, 'npm.log'), temp = join(base, 'tmp');
  mkdirSync(bin);
  mkdirSync(temp);
  writeFileSync(stub, STUB);
  writeFileSync(join(bin, 'npm'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(stub)} "$@"\n`);
  chmodSync(join(bin, 'npm'), 0o755);
  writeFileSync(log, '');
  const env = { ...process.env, PATH: bin + ':' + process.env.PATH, PREPARE_PROBE_LOG: log, TMPDIR: temp };
  const args = (directory) => (directory === undefined ? [script] : [script, directory]);
  return {
    base,
    temp,
    env,
    calls: () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean),
    run: (directory, extra = {}) => spawnSync(process.execPath, args(directory), { env: { ...env, ...extra }, encoding: 'utf8', timeout: RUN_TIMEOUT_MS }),
    start: (directory, extra = {}) => new Promise((resolve) => {
      const child = spawn(process.execPath, args(directory), { env: { ...env, ...extra } });
      let stdout = '', stderr = '';
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.on('close', (status) => resolve({ status, stdout, stderr }));
    }),
  };
}

// Every name, link target, mode and byte under a path.
function snapshot(path) {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) return { link: readlinkSync(path) };
  if (stat.isDirectory()) return { mode: stat.mode, entries: Object.fromEntries(readdirSync(path).sort().map((name) => [name, snapshot(join(path, name))])) };
  return { mode: stat.mode, bytes: readFileSync(path).toString('base64') };
}

async function waitFor(path) {
  const deadline = Date.now() + RUN_TIMEOUT_MS;
  while (!existsSync(path)) {
    assert.ok(Date.now() < deadline, `${path} appears`);
    await new Promise((resolve) => setTimeout(resolve, WAIT_STEP_MS));
  }
}

const preparedPath = (stdout) => stdout.match(/^Prepared locked seller consumer: (.+)$/m)?.[1];

// A minimal checkout reaches the first pack only for an admissible location.
// No registry, build or install is needed to exercise the directory boundary.
function pathFixture(t) {
  const probe = fixture(t), checkout = join(probe.base, 'checkout');
  for (const [file, content] of Object.entries({
    'dist/index.js': '',
    'packages/dacs-node/dist/secrets.js': '',
    'package.json': '{"name":"@kynesyslabs/dacs","version":"0.1.0-alpha.0"}',
  })) {
    mkdirSync(dirname(join(checkout, file)), { recursive: true });
    writeFileSync(join(checkout, file), content);
  }
  mkdirSync(join(checkout, 'scripts'));
  const copy = join(checkout, 'scripts', 'prepare-seller-consumer.mjs');
  copyFileSync(script, copy);
  const link = join(probe.base, 'checkout-link');
  symlinkSync(checkout, link);
  return { ...probe, checkout, link,
    run: (directory, extra = {}) => spawnSync(process.execPath, [copy, ...(directory === undefined ? [] : [directory])], {
      cwd: checkout, env: { ...probe.env, PREPARE_PROBE_FAIL: 'pack', ...extra }, encoding: 'utf8', timeout: RUN_TIMEOUT_MS,
    }),
  };
}

const INSIDE = {
  'a relative directory from the checkout': () => 'smoke',
  'an absolute directory under packages': ({ checkout }) => join(checkout, 'packages', 'smoke'),
  'a relative directory normalized back into the checkout': () => '../checkout/smoke',
  'the checkout root': ({ checkout }) => checkout,
  'an outside symlink into the checkout': ({ link }) => join(link, 'smoke'),
  'missing descendants of a symlink into the checkout': ({ link }) => join(link, 'missing', 'nested', 'smoke'),
  'a symlink naming the checkout root itself': ({ link }) => link,
  'a symlink into a checkout subdirectory': ({ base, checkout }) => {
    const link = join(base, 'packages-link');
    symlinkSync(join(checkout, 'packages'), link);
    return join(link, 'smoke');
  },
};

for (const [label, target] of Object.entries(INSIDE)) test(`${label} is refused before creating a consumer or invoking npm`, (t) => {
  const probe = pathFixture(t), directory = target(probe), before = snapshot(probe.base);
  const result = probe.run(directory);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /refusing to prepare .*outside the checkout/);
  assert.match(result.stderr, /npm run seller:prepare --/);
  assert.deepEqual(probe.calls(), [], 'nothing was packed or installed');
  assert.deepEqual(snapshot(probe.base), before, 'no directory, file or symlink was changed');
});

for (const kind of ['checkout', 'link']) test(`a default temporary directory under the ${kind} is refused before creating anything`, (t) => {
  const probe = pathFixture(t), before = snapshot(probe.base);
  const result = probe.run(undefined, { TMPDIR: probe[kind] });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /refusing to prepare .*outside the checkout/);
  assert.deepEqual(probe.calls(), []);
  assert.deepEqual(snapshot(probe.base), before);
});

const OUTSIDE = {
  'an absolute sibling sharing the checkout name prefix': ({ checkout }) => checkout + '-consumer',
  'a relative directory outside the checkout': () => '../consumer',
  'a directory through a symlink to an outside parent': ({ base }) => {
    const parent = join(base, 'outside'), link = join(base, 'outside-link');
    mkdirSync(parent);
    symlinkSync(parent, link);
    return join(link, 'consumer');
  },
};

for (const [label, target] of Object.entries(OUTSIDE)) test(`${label} reaches setup and retains failed-install cleanup`, (t) => {
  const probe = pathFixture(t), directory = target(probe), before = snapshot(probe.checkout);
  const result = probe.run(directory);
  assert.notEqual(result.status, 0, 'the stub deliberately fails the first pack');
  assert.equal(probe.calls().length, 1, 'the outside location reached the first pack');
  assert.match(probe.calls()[0], /^pack /);
  assert.doesNotMatch(result.stderr, /outside the checkout/);
  assert.equal(existsSync(resolve(probe.checkout, directory)), false, 'failed setup leaves no consumer');
  assert.deepEqual(snapshot(probe.checkout), before);
});

for (const kind of ['child', 'root', 'missing descendants', 'temporary parent']) test(`a differently cased ${kind} follows the filesystem's directory identity`, (t) => {
  const probe = pathFixture(t), alias = join(probe.base, 'CHECKOUT');
  const original = lstatSync(probe.checkout), alternate = existsSync(alias) ? lstatSync(alias) : null;
  const same = alternate !== null && alternate.dev === original.dev && alternate.ino === original.ino;
  t.diagnostic(`case variant names the checkout: ${same}`);
  // On a case-sensitive filesystem this is a distinct outside directory.
  if (!same) mkdirSync(alias);
  const directory = kind === 'temporary parent' ? undefined : kind === 'root' ? alias :
    kind === 'missing descendants' ? join(alias, 'missing', 'nested', 'smoke') : join(alias, 'smoke');
  const before = snapshot(probe.base);
  const result = probe.run(directory, kind === 'temporary parent' ? { TMPDIR: alias } : {});
  assert.notEqual(result.status, 0, 'refusal or the deliberate first-pack failure');
  if (same) {
    assert.match(result.stderr, /refusing to prepare .*outside the checkout/);
    assert.match(result.stderr, /npm run seller:prepare --/);
    assert.deepEqual(probe.calls(), [], 'the alias is refused before npm');
    assert.deepEqual(snapshot(probe.base), before, 'no consumer or other entry was created or changed');
  } else {
    assert.doesNotMatch(result.stderr, /outside the checkout/);
    if (kind === 'root' || kind === 'missing descendants') {
      assert.match(result.stderr, kind === 'root' ? /it already exists; pass a new directory/ : /ENOENT/);
      assert.deepEqual(probe.calls(), []);
      assert.deepEqual(snapshot(probe.base), before);
    } else {
      assert.equal(probe.calls().length, 1, 'the distinct outside directory reaches setup');
      assert.match(probe.calls()[0], /^pack /);
      const after = snapshot(probe.base);
      delete before.entries['npm.log'];
      delete after.entries['npm.log'];
      assert.deepEqual(after, before, 'the failed outside setup leaves no consumer');
    }
  }
});

// glibc's realpath keeps the caller's letter case, so on a case-insensitive folder
// two spellings of the checkout stay different strings. A link whose spelling
// realpath keeps reproduces that on any filesystem; its identity is still real.
const KEEP_SPELLING = `import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
const native=fs.realpathSync.native,alias=process.env.PREPARE_PROBE_ALIAS;
fs.realpathSync.native=path=>{const real=native(path);return path===alias||path.startsWith(alias+'/')?path:real;};
syncBuiltinESMExports();
`;

for (const kind of ['child', 'root', 'nested directory', 'missing descendants', 'temporary parent']) test(`a ${kind} of a checkout alias that realpath leaves unresolved is refused by directory identity`, (t) => {
  const probe = pathFixture(t), preload = join(probe.base, 'keep-spelling.mjs');
  writeFileSync(preload, KEEP_SPELLING);
  const directory = { child: join(probe.link, 'smoke'), root: probe.link, 'nested directory': join(probe.link, 'packages', 'smoke'),
    'missing descendants': join(probe.link, 'missing', 'nested', 'smoke') }[kind];
  const before = snapshot(probe.base);
  const result = probe.run(directory, { NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`, PREPARE_PROBE_ALIAS: probe.link,
    ...(kind === 'temporary parent' ? { TMPDIR: probe.link } : {}) });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /refusing to prepare .*outside the checkout/);
  assert.deepEqual(probe.calls(), [], 'the alias is refused before npm');
  assert.deepEqual(snapshot(probe.base), before, 'no consumer or other entry was created or changed');
});

test('a new directory is created and prepared, with prepared.json binding runtime, sources and lock', (t) => {
  const probe = fixture(t), directory = join(probe.base, 'consumer');
  const result = probe.run(directory);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(preparedPath(result.stdout), directory);
  assert.equal(probe.calls().length, 5, 'pack core, pack seller, pack the client, pack dacs-node and install once');
  assert.ok(existsSync(join(directory, 'run.mjs')));
  const marker = JSON.parse(readFileSync(join(directory, 'prepared.json'), 'utf8'));
  assert.deepEqual(Object.keys(marker).sort(), ['clientPack', 'corePack', 'lockDigest', 'nodePack', 'runtime', 'sellerPack', 'sourceFingerprint']);
  assert.equal(staleSetupReason(directory, sellerSourceFingerprint([], [])), null, 'the setup matches the files its seller and client packs contained');
});

test('the consumer lock gives the seller the demosdk version its own manifest pins', (t) => {
  const probe = fixture(t), directory = join(probe.base, 'consumer');
  const result = probe.run(directory);
  assert.equal(result.status, 0, result.stderr);
  const lock = JSON.parse(readFileSync(join(directory, 'package-lock.json'), 'utf8'));
  const pinned = JSON.parse(readFileSync(join(root, 'packages/dacs-seller/package.json'), 'utf8')).dependencies['@kynesyslabs/demosdk'];
  const seller = 'node_modules/@kynesyslabs/dacs-seller';
  const resolved = lock.packages[`${seller}/node_modules/@kynesyslabs/demosdk`] ?? lock.packages['node_modules/@kynesyslabs/demosdk'];
  assert.equal(resolved.version, pinned);
});

test('without a directory, each run prepares its own fresh temporary directory', (t) => {
  const probe = fixture(t);
  const first = probe.run(), second = probe.run();
  assert.equal(first.status, 0, first.stderr);
  assert.equal(second.status, 0, second.stderr);
  const paths = [preparedPath(first.stdout), preparedPath(second.stdout)];
  assert.notEqual(paths[0], paths[1]);
  for (const path of paths) {
    assert.equal(dirname(path), probe.temp);
    assert.ok(existsSync(join(path, 'prepared.json')));
  }
});

test('running the script through a symbolic link prepares the directory', (t) => {
  const probe = fixture(t), directory = join(probe.base, 'consumer'), link = join(probe.base, 'prepare-link.mjs');
  symlinkSync(script, link);
  const result = spawnSync(process.execPath, [link, directory], { env: probe.env, encoding: 'utf8', timeout: RUN_TIMEOUT_MS });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(preparedPath(result.stdout), directory);
  assert.ok(existsSync(join(directory, 'prepared.json')));
});

test('importing the script from standard input does not run the setup', (t) => {
  const probe = fixture(t);
  const source = `import { runtimeKey } from ${JSON.stringify(pathToFileURL(script).href)}; console.log(typeof runtimeKey);`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-'], { input: source, env: probe.env, encoding: 'utf8', timeout: RUN_TIMEOUT_MS });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'function');
  assert.equal(readdirSync(probe.temp).length, 0);
});

const EXISTING = {
  'an empty directory': (path) => mkdirSync(path),
  'a foreign project': (path) => { mkdirSync(path); writeFileSync(join(path, 'package.json'), '{"name":"unrelated-project"}'); writeFileSync(join(path, 'notes.txt'), 'TEST project data'); },
  'a directory with an empty prepared.json': (path) => { mkdirSync(path); writeFileSync(join(path, 'prepared.json'), ''); writeFileSync(join(path, 'notes.txt'), 'TEST project data'); },
  'a directory with a malformed prepared.json': (path) => { mkdirSync(path); writeFileSync(join(path, 'prepared.json'), '{'); writeFileSync(join(path, 'notes.txt'), 'TEST project data'); },
  'a directory whose manifest has the setup name': (path) => { mkdirSync(path); writeFileSync(join(path, 'package.json'), '{"name":"dacs-seller-locked-smoke"}\n'); writeFileSync(join(path, 'notes.txt'), 'TEST project data'); },
  'a regular file': (path) => writeFileSync(path, 'TEST project data'),
  'a link to another project': (path) => { const other = path + '-target'; mkdirSync(other); writeFileSync(join(other, 'notes.txt'), 'TEST project data'); symlinkSync(other, path); },
};

for (const [label, make] of Object.entries(EXISTING)) test(`${label} is refused and left byte-for-byte unchanged`, (t) => {
  const probe = fixture(t), path = join(probe.base, 'existing');
  make(path);
  const before = snapshot(probe.base);
  const result = probe.run(path);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /refusing to prepare .*existing: it already exists; pass a new directory/);
  assert.deepEqual(probe.calls(), [], 'nothing was packed or installed');
  assert.deepEqual(snapshot(probe.base), before);
});

for (const kind of ['a completed earlier setup', 'a foreign project holding a matching-looking prepared.json']) test(`${kind} is refused and left byte-for-byte unchanged`, (t) => {
  const probe = fixture(t), path = join(probe.base, 'existing');
  assert.equal(probe.run(path).status, 0);
  if (kind !== 'a completed earlier setup') {
    writeFileSync(join(path, 'package.json'), '{"name":"unrelated-project"}');
    writeFileSync(join(path, 'notes.txt'), 'TEST project data');
  }
  const before = snapshot(path), calls = probe.calls().length;
  const result = probe.run(path);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /it already exists; pass a new directory/);
  assert.equal(probe.calls().length, calls, 'nothing was packed or installed');
  assert.deepEqual(snapshot(path), before);
});

for (const step of ['pack', 'ci']) test(`a failing ${step} removes only the directory this run created and writes no prepared.json`, (t) => {
  const probe = fixture(t), directory = join(probe.base, 'consumer');
  writeFileSync(join(probe.base, 'sentinel.txt'), 'TEST sibling');
  const named = probe.run(directory, { PREPARE_PROBE_FAIL: step });
  assert.notEqual(named.status, 0);
  assert.equal(existsSync(directory), false);
  assert.equal(readFileSync(join(probe.base, 'sentinel.txt'), 'utf8'), 'TEST sibling');
  writeFileSync(join(probe.temp, 'sentinel.txt'), 'TEST temporary sibling');
  const temporary = probe.run(undefined, { PREPARE_PROBE_FAIL: step });
  assert.notEqual(temporary.status, 0);
  assert.deepEqual(readdirSync(probe.temp), ['sentinel.txt'], 'the fresh temporary directory is removed, and nothing else');
});

test('two setups of separate directories at once both succeed', async (t) => {
  const probe = fixture(t), barrier = join(probe.base, 'barrier');
  mkdirSync(barrier);
  const [first, second] = await Promise.all(['one', 'two'].map((name) => probe.start(join(probe.base, name), { PREPARE_PROBE_BARRIER: barrier })));
  assert.equal(first.status, 0, first.stderr);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(readdirSync(barrier).length, 2, 'both installs were running together');
  for (const name of ['one', 'two']) assert.equal(staleSetupReason(join(probe.base, name), sellerSourceFingerprint([], [])), null);
});

test('two setups of one directory: the first wins, the second is refused and the winner is left intact', async (t) => {
  const probe = fixture(t), hold = join(probe.base, 'hold'), directory = join(probe.base, 'shared');
  mkdirSync(hold);
  const winner = probe.start(directory, { PREPARE_PROBE_HOLD: hold });
  await waitFor(join(hold, 'started'));
  const before = snapshot(directory);
  const loser = probe.run(directory);
  assert.notEqual(loser.status, 0);
  assert.match(loser.stderr, /it already exists; pass a new directory/);
  assert.deepEqual(snapshot(directory), before, 'the refused run touched nothing of the running setup');
  writeFileSync(join(hold, 'release'), '');
  const finished = await winner;
  assert.equal(finished.status, 0, finished.stderr);
  assert.equal(staleSetupReason(directory, sellerSourceFingerprint([], [])), null);
});

test('setup before the core build is refused with a clear message and creates nothing', (t) => {
  const probe = fixture(t), checkout = join(probe.base, 'checkout'), directory = join(probe.base, 'consumer');
  mkdirSync(join(checkout, 'scripts'), { recursive: true });
  copyFileSync(script, join(checkout, 'scripts', 'prepare-seller-consumer.mjs'));
  const result = spawnSync(process.execPath, [join(checkout, 'scripts', 'prepare-seller-consumer.mjs'), directory], { encoding: 'utf8', timeout: RUN_TIMEOUT_MS });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /the core is not built: run npm run build before npm run seller:prepare/);
  assert.equal(existsSync(directory), false);
});

// A checkout holding only the files the fingerprint reads, so a test can change one without touching this repository.
async function fingerprintCheckout(t) {
  const checkout = mkdtempSync(join(tmpdir(), 'dacs-seller-fingerprint-'));
  t.after(() => rmSync(checkout, { recursive: true, force: true }));
  const files = {
    'package.json': '{"name":"root"}',
    'package-lock.json': '{}',
    'packages/dacs-seller/test/helpers/installed-seller-host.mjs': '',
    'packages/dacs-seller/package.json': '{"name":"seller"}',
    'packages/dacs-node/package.json': '{"name":"node-host","exports":{".":"./dist/index.js"}}',
    'packages/dacs-node/dist/index.js': 'export {};',
    'dist/index.js': 'export {};',
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(checkout, path)), { recursive: true });
    writeFileSync(join(checkout, path), content);
  }
  mkdirSync(join(checkout, 'scripts'));
  copyFileSync(script, join(checkout, 'scripts', 'prepare-seller-consumer.mjs'));
  const copy = await import(pathToFileURL(join(checkout, 'scripts', 'prepare-seller-consumer.mjs')).href);
  return { checkout, fingerprint: () => copy.sellerSourceFingerprint(['package.json'], []) };
}

test('a changed Node host manifest makes a prepared setup stale', async (t) => {
  const { checkout, fingerprint } = await fingerprintCheckout(t);
  const before = fingerprint();
  assert.equal(fingerprint(), before, 'the same files give the same fingerprint');
  writeFileSync(join(checkout, 'packages/dacs-node/package.json'), '{"name":"node-host","exports":{".":"./dist/index.js","./secrets":"./dist/secrets.js"}}');
  assert.notEqual(fingerprint(), before);
});

test('a setup for another runtime, other sources, a changed lock or no marker is stale', (t) => {
  const probe = fixture(t), directory = join(probe.base, 'consumer'), fingerprint = sellerSourceFingerprint([], []);
  assert.equal(probe.run(directory).status, 0);
  const markerPath = join(directory, 'prepared.json'), marker = readFileSync(markerPath, 'utf8'), lock = readFileSync(join(directory, 'package-lock.json'));
  const fresh = /; prepare a fresh directory with npm run seller:prepare -- <new directory>$/;
  writeFileSync(markerPath, JSON.stringify({ ...JSON.parse(marker), runtime: 'other-abi-other-platform-other-arch' }));
  assert.match(staleSetupReason(directory, fingerprint), /prepared for another Node runtime/);
  assert.match(staleSetupReason(directory, fingerprint), fresh);
  writeFileSync(markerPath, marker);
  assert.equal(staleSetupReason(directory, fingerprint), null);
  assert.match(staleSetupReason(directory, 'a'.repeat(64)), /prepared from other sources/);
  assert.match(staleSetupReason(directory), /prepared from other sources/, 'a setup whose packed files differ from the seller pack now is stale');
  writeFileSync(join(directory, 'package-lock.json'), lock + ' ');
  assert.match(staleSetupReason(directory, fingerprint), /has a changed lock/);
  writeFileSync(join(directory, 'package-lock.json'), lock);
  for (const content of ['', '{']) {
    writeFileSync(markerPath, content);
    assert.match(staleSetupReason(directory, fingerprint), /has no completed setup/);
  }
  rmSync(markerPath);
  assert.match(staleSetupReason(directory, fingerprint), /has no completed setup \(ENOENT\)/);
});
