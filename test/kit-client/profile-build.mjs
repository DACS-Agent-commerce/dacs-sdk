import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliDecompressSync } from 'node:zlib';
import { FIXTURE, writeFiles, writeRows } from './released-purchase.mjs';
import { digest, directory, paths, storeEntries } from '../../packages/dacs-client/test/helpers/purchase-start-files.mjs';

const pinned = '70c09e665a6e39f89b75008d3c8600292aee4018';
const local = { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' };
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', env: local });

// What a lock installs. A release changes only the version of the repository's own packages, here and where they name
// each other; the writer takes those from its own tree. Everything else, with the exact version and hash of every
// other package, must stay the same.
function installedBy(bytes) {
  const lock = JSON.parse(bytes), own = Object.entries(lock.packages).filter(([path]) => !path.includes('node_modules/')).map(([, entry]) => entry);
  const names = own.map((entry) => entry.name).filter(Boolean);
  delete lock.version;
  for (const entry of own) {
    delete entry.version;
    for (const list of ['dependencies', 'peerDependencies']) for (const name of names) if (entry[list]?.[name]) entry[list][name] = 'own';
  }
  return lock;
}

// Reuse a clean build of the pinned tree, or build it from the local history with the same dependencies.
export function buildWriter(t, revision = pinned) {
  const lock = spawnSync('git', ['cat-file', 'blob', revision + ':package-lock.json'], { env: local });
  assert.ifError(lock.error);
  if (lock.status !== 0) assert.fail('The writer needs local commit ' + revision + ' with package-lock.json.');
  assert.deepEqual(installedBy(readFileSync('package-lock.json')), installedBy(lock.stdout),
    'The current package-lock.json must install the same packages as the one at ' + revision + '.');
  for (const entry of git('worktree', 'list', '--porcelain').split('\n\n')) {
    const [path, head] = entry.split('\n'), root = path.slice('worktree '.length);
    if (head === 'HEAD ' + revision && existsSync(join(root, 'packages/dacs-node/dist/index.js')) &&
        existsSync(join(root, 'dist/index.js')) && !git('-C', root, 'status', '--porcelain')) return root;
  }
  const root = directory(t), archive = join(root, 'source.tar');
  git('archive', '--output', archive, revision, 'package.json', 'package-lock.json', 'tsconfig.json', 'tsconfig.build.json', 'src', 'packages', 'test', 'scripts');
  execFileSync('tar', ['-xf', archive, '-C', root]);
  const modules = join(root, 'node_modules'), scope = join(modules, '@kynesyslabs');
  mkdirSync(scope, { recursive: true });
  for (const name of readdirSync('node_modules')) {
    if (name !== '@kynesyslabs' && !name.startsWith('.')) symlinkSync(resolve('node_modules', name), join(modules, name), 'dir');
  }
  symlinkSync(resolve('node_modules/@kynesyslabs/demosdk'), join(scope, 'demosdk'), 'dir');
  symlinkSync(root, join(scope, 'dacs'), 'dir');
  for (const name of ['dacs-node', 'dacs-client', 'dacs-seller']) symlinkSync(join(root, 'packages', name), join(scope, name), 'dir');
  for (const dir of [root, join(root, 'packages/dacs-node')]) {
    execFileSync(process.execPath, [resolve('node_modules/typescript/bin/tsc'), '-p', 'tsconfig.build.json'], { cwd: dir });
  }
  return root;
}

export function program(cwd, root, step, stage, kill = false) {
  const script = fileURLToPath(new URL('./profile-program.mjs', import.meta.url));
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ['--experimental-vm-modules', '--experimental-test-module-mocks',
    '--import', './test/kit-client/test-loader.mjs', script, root, step, stage], { cwd, env, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.deepEqual([result.signal, result.status], kill ? ['SIGKILL', null] : [null, 0], result.stderr + result.stdout);
}

export function copyStore(t, root) {
  assert.ok(lstatSync(root).isDirectory());
  const copy = directory(t);
  cpSync(root, copy, { recursive: true, verbatimSymlinks: true });
  for (const name of [...storeEntries(root), '']) {
    const source = lstatSync(join(root, name)), target = join(copy, name);
    if (!source.isSymbolicLink()) chmodSync(target, source.mode & 0o7777);
    assert.equal(lstatSync(target).mode, source.mode, name);
  }
  assert.deepEqual(digest(copy), digest(root));
  return copy;
}

export function releasedPayment(t) {
  const { states: { paid }, seller, chain, purchase } = JSON.parse(brotliDecompressSync(readFileSync(FIXTURE)));
  const root = directory(t), buyer = join(root, 'buyer'), host = join(root, 'seller');
  const [file, wallet] = paths(buyer);
  mkdirSync(buyer, { mode: 0o700 });
  writeRows(file, paid.database);
  writeRows(wallet, paid.journal);
  writeFiles(host, seller.files);
  const applied = chain.slice(0, paid.transactions);
  const contextRow = seller.files.seller.files['seller-state.sqlite'].rows.seller_meta.find(([key]) => key === 'context');
  const listing = JSON.parse(contextRow[1]).payload.body.validation.listing;
  writeFileSync(join(root, 'snapshot.json'), JSON.stringify({ purchase, records: seller.vetRecords, listing,
    chain: { applied, nonces: paid.nonces, hashes: applied.map(tx => tx.hash) }, state: ['settled_verified', 'payment-observed'] }), { mode: 0o600 });
  return { root, buyer, host, file };
}
