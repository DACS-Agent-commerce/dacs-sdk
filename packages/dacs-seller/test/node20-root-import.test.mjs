// The packed seller root and the release import check on Node 20.19.0, the oldest Node the release range admits. Every
// child runs on the binary DACS_NODE20_BIN names, whatever Node runs this file. It runs on its own, with
// npm run seller:node20-root-import after npm run seller:prepare, DACS_SELLER_SMOKE_DIR naming the prepared consumer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expectedNode20Rejection } from '../../../scripts/release-checks.mjs';
import { IMPORT_CHECK_PACKAGE, writeImportCheckFixture } from '../../../test/scripts/helpers/import-check-fixture.mjs';
import { INSTALLED_RUN_TIMEOUT_MS, installedSellerFile, preparedConsumer, runInConsumer } from './helpers/installed-consumer.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const NODE20_VERSION = 'v20.19.0';
const IMPORT_CHECK_DRIVER = fileURLToPath(new URL('../../../test/scripts/helpers/import-check-driver.mjs', import.meta.url));
const NODE20_SQLITE_REFUSAL = { code: 'ERR_UNKNOWN_BUILTIN_MODULE', message: 'No such built-in module: node:sqlite' };

// Returns `binary` when it is a Node 20.19.0 binary; fails, never skips, when it is unset, missing or another version.
function node20Binary(binary) {
  assert.ok(binary, 'set DACS_NODE20_BIN to a Node 20.19.0 binary (CI job seller-node20-import sets it)');
  assert.ok(existsSync(binary), `DACS_NODE20_BIN names no file: ${binary}`);
  const version = spawnSync(binary, ['--version'], { encoding: 'utf8', timeout: INSTALLED_RUN_TIMEOUT_MS });
  assert.equal(version.stdout?.trim(), NODE20_VERSION, `DACS_NODE20_BIN must be Node 20.19.0: ${binary}`);
  return binary;
}
const node20 = () => node20Binary(process.env.DACS_NODE20_BIN);

// A fresh work directory, removed after the test.
function workDirectory(t, label) {
  const work = realpathSync(mkdtempSync(join(tmpdir(), `dacs-seller-node20-${label}-`)));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  return work;
}

test('the Node 20 binary variable names a Node 20.19.0 binary, and the test fails, never skips, without it', (t) => {
  assert.throws(() => node20Binary(undefined), /set DACS_NODE20_BIN to a Node 20\.19\.0 binary/);
  assert.throws(() => node20Binary(join(workDirectory(t, 'absent'), 'node')), /DACS_NODE20_BIN names no file/);
  assert.equal(node20(), process.env.DACS_NODE20_BIN);
});

test('a fresh Node 20.19.0 child imports the packed seller root', async (t) => {
  const nodeBinary = node20(), app = preparedConsumer(), work = workDirectory(t, 'root');
  const answer = runInConsumer(app, work, `const seller = await import('@kynesyslabs/dacs-seller');
    console.log(JSON.stringify({ version: process.version, exports: Object.keys(seller).sort() }));`, { nodeBinary });
  const rootExports = Object.keys(await import('../src/index.mjs')).sort();
  assert.deepEqual(answer, { version: NODE20_VERSION, exports: rootExports });
});

test('a Node 20.19.0 child accepts the real node:sqlite refusal of a listed subpath through the predicate\'s own source, and refuses it on an unlisted subpath', async (t) => {
  const nodeBinary = node20(), work = workDirectory(t, 'predicate');
  const { consumer } = await writeImportCheckFixture(work, { sqliteMode: 'real' });
  const answer = runInConsumer(consumer, work, `const expectedNode20Rejection = ${expectedNode20Rejection.toString()};
    const results = {};
    for (const subpath of ['./wallet/durable-journal', './other-sqlite']) {
      results[subpath] = await import(${JSON.stringify(IMPORT_CHECK_PACKAGE)} + subpath.slice(1)).then(() => 'imported', error =>
        ({ code: error.code, message: error.message, accepted: expectedNode20Rejection(['./wallet/durable-journal'], subpath, error, process.versions.node) }));
    }
    console.log(JSON.stringify({ version: process.version, results }));`, { nodeBinary });
  assert.deepEqual(answer, { version: NODE20_VERSION, results: {
    './wallet/durable-journal': { ...NODE20_SQLITE_REFUSAL, accepted: true }, './other-sqlite': { ...NODE20_SQLITE_REFUSAL, accepted: false } } });
});

test('a Node 20.19.0 run of the real import check accepts the node:sqlite refusal of a listed subpath with its rejected line, and fails an unlisted subpath and a listed module that exits early', async (t) => {
  const nodeBinary = node20(), work = workDirectory(t, 'import-check');
  const { consumer, artifacts } = await writeImportCheckFixture(work, { sqliteMode: 'real' });
  const artifactsFile = join(work, 'artifacts.json');
  writeFileSync(artifactsFile, JSON.stringify(artifacts));
  const child = spawnSync(nodeBinary, [IMPORT_CHECK_DRIVER, consumer, artifactsFile], { cwd: root, encoding: 'utf8', timeout: INSTALLED_RUN_TIMEOUT_MS,
    maxBuffer: 8 * 1024 * 1024, env: { PATH: process.env.PATH, TMPDIR: work } });
  assert.equal(child.status, 0, `the import-check driver failed\n${child.stdout}\n${child.stderr}`);
  const { logged, error } = JSON.parse(child.stdout.trim().split('\n').at(-1));
  const spec = (subpath) => IMPORT_CHECK_PACKAGE + subpath.slice(1);
  assert.deepEqual(logged.filter((line) => /^(?:imported|rejected) /.test(line)), [`imported ${IMPORT_CHECK_PACKAGE}`,
    `rejected ${spec('./wallet/durable-journal')}: node:sqlite is not available on Node 20`]);
  for (const refused of ['./other-sqlite', './exits-early']) assert.ok(error?.includes(`${spec(refused)}: `), `${refused} fails the check: ${error}`);
  assert.ok(!error.includes(`${spec('./wallet/durable-journal')}: `), error);
});

test('with the kit guard admitted, the Node 20 wallet constructor refuses runtime_unsupported before the journal module is loaded or any journal is opened', (t) => {
  const nodeBinary = node20(), app = preparedConsumer(), work = workDirectory(t, 'wallet');
  const dataDirectory = join(work, 'seller'), loadLog = join(work, 'loaded-urls.txt'), hooks = join(work, 'load-log-hooks.mjs');
  mkdirSync(dataDirectory);
  chmodSync(dataDirectory, 0o700);
  // module.register is the Node 20 hook API (the synchronous registerHooks is newer); the hook records every loaded URL.
  writeFileSync(hooks, `import { appendFileSync } from 'node:fs';
    let loadLog;
    export async function initialize(data) { loadLog = data.loadLog; }
    export async function load(url, context, next) { appendFileSync(loadLog, url + '\\n'); return next(url, context); }\n`);
  const walletUrl = installedSellerFile(app, 'src/devnet-demo/seller-node-wallet.mjs');
  const answer = runInConsumer(app, work, `import { register } from 'node:module';
    import { readdirSync } from 'node:fs';
    register(${JSON.stringify(pathToFileURL(hooks).href)}, import.meta.url, { data: { loadLog: ${JSON.stringify(loadLog)} } });
    const { KIT_OPERATION_GUARD } = await import(${JSON.stringify(installedSellerFile(app, 'src/kit-operation-guard.mjs'))});
    const { createSellerNodeWallet } = await import(${JSON.stringify(walletUrl)});
    const calls = [], called = (name) => () => { calls.push(name); throw new Error('TEST-' + name + ' was called'); };
    const keyRecord = new TextEncoder().encode('TEST-key-record');
    const refusal = await createSellerNodeWallet({ dataDirectory: ${JSON.stringify(dataDirectory)}, journalMode: 'create', approvalMode: 'policy', keyRecord,
      stateLock: { path: ${JSON.stringify(join(dataDirectory, 'seller-state.lock'))}, held: called('stateLock.held') }, signer: { claim: 'TEST-claim', sign: called('signer.sign') },
      approve: called('approve'), readDeploymentEvidence: called('readDeploymentEvidence'), diagnostics: () => {} }).then(() => null, (error) => error.code);
    console.log(JSON.stringify({ version: process.version, guard: KIT_OPERATION_GUARD, refusal, calls, keyZeroed: keyRecord.every((byte) => byte === 0),
      dataDirectory: readdirSync(${JSON.stringify(dataDirectory)}) }));`, { nodeBinary });
  assert.equal(answer.guard, 'testnet-tp1', 'the packed kit operation guard must admit (testnet-tp1) for the wallet constructor to reach its Node floor');
  assert.deepEqual(answer, { version: NODE20_VERSION, guard: 'testnet-tp1', refusal: 'runtime_unsupported', calls: [], keyZeroed: true, dataDirectory: [] });
  const loaded = readFileSync(loadLog, 'utf8').trim().split('\n');
  assert.ok(loaded.includes(walletUrl), 'the load hook saw the wallet module');
  assert.deepEqual(loaded.filter((url) => url.endsWith('/wallet/durable-journal.mjs') || url === 'node:sqlite'), [], 'the journal module and node:sqlite were never loaded');
  assert.deepEqual(readdirSync(dataDirectory), []);
});
