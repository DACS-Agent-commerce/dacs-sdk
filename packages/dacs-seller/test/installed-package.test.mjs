// The seller package as a stranger gets it. `npm run seller:prepare` has already packed
// the core and the seller and installed the tarballs into the application directory that
// DACS_SELLER_SMOKE_DIR names, outside this repository. These tests check that directory, then
// import and host the package from it in a `node` process; they pack and install nothing there.
import test, { after } from 'node:test';
import {sellerPackFiles,staleSetupReason}from'../../../scripts/prepare-seller-consumer.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse } from 'yaml';
import { INSTALLED_RUN_TIMEOUT_MS, installedSellerFile, preparedConsumer, runInConsumer } from './helpers/installed-consumer.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
// The unshipped guard loader (K11 fixture bypass); the packed archive never carries it.
const KIT_GUARD_FIXTURE_URL = new URL('./helpers/kit-guard-fixture.mjs', import.meta.url).href;
const KIT_GUARD_REGISTER_URL = new URL('./helpers/kit-guard-fixture-register.mjs', import.meta.url).href;
const HOST_CAPTURE_HOOK_URL = new URL('./helpers/host-factory-capture-hook.mjs', import.meta.url).href;
const packageDirectory = join(root, 'packages', 'dacs-seller');
// Entry modules that could not be imported without test hooks before the run-time port.
const ENTRY_MODULES = ['src/dacs/seller-transport-auth.mjs', 'src/dacs/seller-context-route.mjs', 'src/dacs/seller-http.mjs', 'src/dacs/seller-agent.mjs',
  'src/dacs/seller-durable-state.mjs', 'src/devnet-demo/artifact-anchor.mjs', 'src/dacs/commit-on-signature.mjs'];
// Shared helpers lower parts added after the package was first cut; each once went unshipped.
const ADDED_HELPERS = ['src/dacs/process-lease.mjs', 'src/devnet-demo/approval-ledger-append.mjs', 'src/util/bounded-resolution.mjs', 'src/dacs/fixture-settlement.mjs'];
// Operator-side sources that need the operator's wallet, journal or custody.
const NOT_SHIPPED = ['src/devnet-demo/operator-custody.mjs', 'src/devnet-demo/seller-issuance.mjs'];
const SELLER_BIN = 'bin/dacs-seller.mjs';
const TEMPLATES = ['templates/Caddyfile', 'templates/dacs-seller.service'];
const DOCUMENTS = ['ADMISSION.md', 'LICENSE', 'PROFILE.json', 'README.md', 'SOURCES.md', 'package.json',
  ...['deployer-public-key.json', 'deployment-record.json', 'deployment.sha256', 'rail-record.json', 'rail.sha256', 'steward-public-key.json'].map((name) => `vectors/testnet-records/${name}`)];
const PUBLIC_API = ['SellerAgentError', 'agreementInput', 'attachIdentityPresentation', 'attachListingSignature', 'buildListingDraft', 'buildUnsignedIdentityBundle',
  'contributionVerifier', 'createDeliverableWalletJournal', 'createOperatorBuyerAccess', 'createPaymentEvidenceWalletJournal', 'createSellerAgentClient', 'createSellerAuthorityReader', 'createSellerContextRoute', 'createSellerHttpHandler',
  'createSellerTransportStore', 'createSellerWalletSession', 'createWireSellerContextRoute', 'listingPin', 'listingSigningMessage', 'openVerifiedEnrollmentReader', 'startSellerHost', 'validateListing'];
// The seller's Node wallet suites.
const NODE_WALLET_TESTS = ['node-wallet-approval.test.mjs', 'node-wallet-balance.test.mjs', 'node-wallet-composition.test.mjs', 'node-wallet-payment-evidence.test.mjs', 'node-wallet-sr2-bounds.test.mjs'];
const INSTALLED_TEST_TIMEOUT_MS = 600000;
// The seller test that runs on its own, under its own root script and CI job, not in seller:test.
const SEPARATE_RUN = 'node20-root-import.test.mjs';

// Every source module in the checkout, package-relative.
function sourceModules() {
  const found = [];
  const walk = (dir) => { for (const entry of readdirSync(join(packageDirectory, dir), { withFileTypes: true })) { const path = dir + '/' + entry.name; if (entry.isDirectory()) walk(path); else if (path.endsWith('.mjs')) found.push(path); } };
  walk('src');
  return found.sort();
}
const shippedModules = () => sourceModules().filter((file) => !NOT_SHIPPED.includes(file));
// Specifiers a module loads: static, side-effect, re-export and literal dynamic imports.
function importSpecifiers(source) {
  const patterns = [/(?:^|[\s;}])(?:import|export)\b[^'";]*?\bfrom\s*['"]([^'"\s]+)['"]/g, /(?:^|[\s;])import\s*['"]([^'"\s]+)['"]/g, /\bimport\s*\(\s*['"]([^'"\s]+)['"]\s*\)/g];
  return patterns.flatMap((pattern) => [...source.matchAll(pattern)].map((match) => match[1]));
}
// Relative specifiers a module loads, package-relative.
function relativeImports(file, source = readFileSync(join(packageDirectory, file), 'utf8')) {
  return importSpecifiers(source).filter((specifier) => /^\.{1,2}\//.test(specifier)).map((specifier) => join(dirname(file), specifier));
}
// The packages a module loads by bare specifier (Node builtins excluded).
function bareImportPackages(file) {
  return importSpecifiers(readFileSync(join(packageDirectory, file), 'utf8')).filter((specifier) => !specifier.startsWith('.') && !isBuiltin(specifier))
    .map((specifier) => specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/'));
}
// NODE_OPTIONS that load the unshipped guard loader, told where the guard module of the kit installed in `app` and of each kit copy
// in `extraKits` is, with the guard starting at `initial`: 'testnet-tp1' (admitted) or 'off' (re-held, whatever the shipped switch
// says). The register file goes in `work`.
function kitGuardLoaderOptions(app, work, { initial = 'testnet-tp1', extraKits = [], deploymentSeam = false } = {}) {
  const kits = [realpathSync(join(app, 'node_modules', '@kynesyslabs', 'dacs-seller')), ...extraKits];
  const guards = kits.map((kit) => pathToFileURL(join(kit, 'src', 'kit-operation-guard.mjs')).href);
  const registerLoader = join(work, `register-kit-guard-fixture-${initial}.mjs`);
  const engage = deploymentSeam ? `import { engageFixtureDeploymentSeam } from ${JSON.stringify(DEPLOYMENT_SEAM_URL)};
    engageFixtureDeploymentSeam({ kit: ${JSON.stringify(kits[0])} });` : '';
  writeFileSync(registerLoader, `import { registerKitGuardFixture } from ${JSON.stringify(KIT_GUARD_REGISTER_URL)};\n`
    + `registerKitGuardFixture(${JSON.stringify(guards)}, { initial: ${JSON.stringify(initial)} });\n` + engage);
  return `--import=${pathToFileURL(registerLoader).href}`;
}

// The guard loader's NODE_OPTIONS and a second loader that records what the installed host's capability factory returns, so the
// README example runs unchanged and the run can read the capabilities the host was given.
function readmeLoaderOptions(app, work, loaderOptions) {
  const hostUrl = pathToFileURL(realpathSync(join(app, 'node_modules', '@kynesyslabs', 'dacs-seller', 'src', 'host.mjs'))).href;
  const registerCapture = join(work, 'register-host-factory-capture.mjs');
  writeFileSync(registerCapture, `import { register } from 'node:module';\nregister(${JSON.stringify(HOST_CAPTURE_HOOK_URL)}, import.meta.url, { data: { hostUrl: ${JSON.stringify(hostUrl)} } });\n`);
  return `${loaderOptions} --import=${pathToFileURL(registerCapture).href}`;
}

test('the seller test registry has three entries: every test/*.test.mjs except the Node 20 file is in seller:test, the Node 20 file is in seller:node20-root-import, every test/templates/*.test.mjs is in seller:templates-test, and CI runs each once',()=>{
 const testFiles=dir=>readdirSync(join(packageDirectory,dir)).filter(name=>name.endsWith('.test.mjs')).sort();
 const list=script=>JSON.parse(execFileSync(process.execPath,[script,'--list'],{cwd:root,encoding:'utf8'}));
 const actual=testFiles('test').filter(name=>name!==SEPARATE_RUN),listed=list('scripts/run-seller-tests.mjs');
 assert.deepEqual(listed,actual);assert.ok(testFiles('test').includes(SEPARATE_RUN));assert.equal(listed.includes(SEPARATE_RUN),false);assert.equal(new Set(listed).size,actual.length);assert.ok(listed.includes('seller-wire-client-auth.test.mjs'));
 const templateTests=testFiles('test/templates'),templateListed=list('scripts/run-seller-template-tests.mjs');
 assert.ok(templateTests.length>0);assert.deepEqual(templateListed,templateTests);assert.deepEqual(listed.filter(name=>templateTests.includes(name)),[]);
 const scripts=JSON.parse(readFileSync(join(root,'package.json'),'utf8')).scripts;
 assert.equal(scripts['seller:test'],'node scripts/run-seller-tests.mjs');assert.equal(scripts['seller:templates-test'],'node scripts/run-seller-template-tests.mjs');
 assert.equal(scripts['seller:node20-root-import'],'node --test packages/dacs-seller/test/node20-root-import.test.mjs');
 const ci=readFileSync(join(root,'.github/workflows/ci.yml'),'utf8');assert.equal((ci.match(/run: npm run seller:test/g)??[]).length,1);assert.doesNotMatch(ci,/run: node[^\n]+packages\/dacs-seller\/test\/\*/);
 const jobs=parse(ci).jobs,stepsRunning=command=>Object.entries(jobs).flatMap(([id,job])=>(job.steps??[]).filter(step=>(step.run??'').includes(command)).map(step=>({id,job,step})));
 const [seller,...moreSeller]=stepsRunning('npm run seller:test');assert.deepEqual(moreSeller,[]);assert.equal(seller.id,'build-test');
 const [node20,...moreNode20]=stepsRunning('npm run seller:node20-root-import');assert.deepEqual(moreNode20,[]);assert.equal(node20.id,'seller-node20-import');
 const [templates,...moreTemplates]=stepsRunning('npm run seller:templates-test');assert.deepEqual(moreTemplates,[]);assert.equal(templates.id,'seller-templates');
 assert.match(templates.step.run,/ --caddy /);assert.doesNotMatch(templates.step.run,/--test-name-pattern/);
 for(const field of['if','continue-on-error'])assert.equal(Object.hasOwn(templates.step,field),false,field);
 assert.equal(Object.hasOwn(templates.job,'continue-on-error'),false);
 // The job's only condition: it is skipped when the merge queue already passed the pushed commit.
 assert.equal(templates.job.if,'${{ !cancelled() && !needs.build-test-plan.outputs.passed-run-id }}');
 assert.equal(existsSync(join(root,'test/seller/standalone.test.ts')),false);
});

test('seller manifest declares its pinned native dependency', () => {
  const manifest = JSON.parse(readFileSync(join(packageDirectory, 'package.json'), 'utf8')), lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
  assert.equal(manifest.dependencies?.['better-sqlite3'], lock.packages['node_modules/better-sqlite3'].version);
  assert.equal(lock.packages['packages/dacs-seller'].dependencies?.['better-sqlite3'], manifest.dependencies['better-sqlite3']);
});

test('seller manifest declares @kynesyslabs/dacs-client and every bare runtime import of its shipped files', () => {
  const manifest = JSON.parse(readFileSync(join(packageDirectory, 'package.json'), 'utf8')), lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
  const { version } = JSON.parse(readFileSync(join(root, 'packages', 'dacs-client', 'package.json'), 'utf8'));
  assert.equal(manifest.dependencies['@kynesyslabs/dacs-client'], version, 'the client at its exact release version');
  assert.equal(lock.packages['packages/dacs-seller'].dependencies['@kynesyslabs/dacs-client'], version);
  const declared = [...Object.keys(manifest.dependencies), ...Object.keys(manifest.peerDependencies)];
  for (const file of sellerPackFiles().filter((path) => path.endsWith('.mjs'))) {
    for (const name of bareImportPackages(file)) assert.ok(declared.includes(name), `${file} imports ${name}, which the manifest declares`);
  }
});

test('the Node wallet test files are in the seller:test list and in exactly one CI shard each', async () => {
  const listed = JSON.parse(execFileSync(process.execPath, ['scripts/run-seller-tests.mjs', '--list'], { cwd: root, encoding: 'utf8' }));
  const { assign } = await import('../../../scripts/ci-shards.mjs');
  const sharded = assign('seller', listed).flat();
  for (const file of NODE_WALLET_TESTS) {
    assert.ok(listed.includes(file), `${file} is in the seller:test list`);
    assert.equal(sharded.filter((name) => name === file).length, 1, `${file} runs in one CI shard`);
  }
});

test('seller manifest and lock depend on dacs-node at the release version, for the key loader', () => {
  const manifest = JSON.parse(readFileSync(join(packageDirectory, 'package.json'), 'utf8')), lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
  const { version } = JSON.parse(readFileSync(join(root, 'packages', 'dacs-node', 'package.json'), 'utf8'));
  assert.equal(manifest.dependencies['@kynesyslabs/dacs-node'], version);
  assert.equal(lock.packages['packages/dacs-seller'].dependencies['@kynesyslabs/dacs-node'], version);
});

test('operator-custody.mjs stays out of the packed files and no shipped module imports it', () => {
  const packed = sellerPackFiles();
  assert.ok(!packed.includes('src/devnet-demo/operator-custody.mjs'), 'operator-custody.mjs is not packed');
  for (const file of packed.filter((path) => path.endsWith('.mjs'))) {
    assert.deepEqual(relativeImports(file).filter((target) => target.endsWith('operator-custody.mjs')), [], `${file} imports operator-custody.mjs`);
  }
});

test('the seller pack ships every source module but the operator ones, and everything each shipped module imports', () => {
  const packed = sellerPackFiles().sort();
  assert.deepEqual(packed.filter((path) => path.startsWith('src/')), shippedModules());
  assert.deepEqual(packed.filter((path) => !path.startsWith('src/')), [SELLER_BIN, ...TEMPLATES, ...DOCUMENTS].sort());
  for (const file of ADDED_HELPERS) assert.ok(packed.includes(file), `${file} ships`);
  for (const file of NOT_SHIPPED) assert.ok(!packed.includes(file), `${file} is not part of the package`);
  for (const path of packed) assert.doesNotMatch(path, /(?:^|\/)(?:wallet|embedded-wallet|test|port-sources)\/|operator-custody|seller-issuance/, `${path} is a run-time seller module`);
  for (const file of packed.filter((path) => path.endsWith('.mjs'))) {
    for (const target of relativeImports(file)) {
      assert.ok(existsSync(join(packageDirectory, target)), `${file} imports ${target}, which exists`);
      assert.ok(packed.includes(target), `${file} imports ${target}, which ships`);
    }
  }
});

test('the seller-effect-routes module ships: the manifest lists every local runtime import and a clean packed install imports seller-http with no source-tree fallback', () => {
  const effectRoutes = 'src/dacs/seller-effect-routes.mjs', packed = sellerPackFiles();
  assert.ok(packed.includes(effectRoutes), `${effectRoutes} ships`);
  for (const file of ['src/dacs/seller-http.mjs', 'src/dacs/seller-wire-requests.mjs', effectRoutes]) {
    for (const target of relativeImports(file)) assert.ok(packed.includes(target), `${file} imports ${target}, which ships`);
  }
  assert.ok(relativeImports('src/dacs/seller-http.mjs').includes(effectRoutes), 'seller-http imports the module');
  const preparedPath = process.env.DACS_SELLER_SMOKE_DIR;
  assert.ok(preparedPath, 'set DACS_SELLER_SMOKE_DIR to a directory made by npm run seller:prepare -- <dir>');
  const installed = join(realpathSync(preparedPath), 'node_modules', '@kynesyslabs', 'dacs-seller');
  assert.ok(existsSync(join(installed, effectRoutes)), 'the installed package holds the module');
  const probe = `const http = await import(${JSON.stringify(pathToFileURL(join(installed, 'src/dacs/seller-http.mjs')).href)});
    const routes = await import(${JSON.stringify(pathToFileURL(join(installed, effectRoutes)).href)});
    console.log(JSON.stringify({ handler: typeof http.createSellerHttpHandler, rows: Object.keys(routes.SELLER_EFFECT_ROUTES).length }));`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', probe], { cwd: realpathSync(preparedPath), env: { PATH: process.env.PATH }, encoding: 'utf8', timeout: INSTALLED_RUN_TIMEOUT_MS });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.trim().split('\n').at(-1)), { handler: 'function', rows: 6 });
});

test('a packed kit installed outside the checkout imports its new modules', (t) => {
  const modules = ['src/readiness.mjs', 'src/journal-directory-state.mjs', 'src/discovery-document.mjs', 'src/public-routes.mjs'], packed = sellerPackFiles();
  for (const file of modules) assert.ok(packed.includes(file), `${file} ships`);
  const preparedPath = process.env.DACS_SELLER_SMOKE_DIR;
  assert.ok(preparedPath, 'set DACS_SELLER_SMOKE_DIR to a directory made by npm run seller:prepare -- <dir>');
  const app = realpathSync(preparedPath), installed = join(app, 'node_modules', '@kynesyslabs', 'dacs-seller');
  const [readinessUrl, journalStateUrl, discoveryUrl, routesUrl] = modules.map((file) => JSON.stringify(pathToFileURL(join(installed, file)).href));
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-installed-journal-'))), directory = join(parent, 'wire-journal');
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  mkdirSync(directory, { mode: 0o700 });
  // Seven providers that each answer false, and the journal state over a fresh private directory and the wire's own journal. The
  // publisher signs over a TP-1 binding whose test-only reader admits every scope, with a key made here; the routes serve it twice.
  const probe = `const { createHostReadiness } = await import(${readinessUrl});
    const { wireJournalState } = await import(${journalStateUrl});
    const { createDiscoveryPublisher } = await import(${discoveryUrl});
    const { createPublicRoutes } = await import(${routesUrl});
    const wire = await import('@kynesyslabs/dacs/wire');
    const crypto = await import('node:crypto');
    const causes = ['draining', 'kill_present', 'journal_unavailable', 'kit_admission_cleanup_pending', 'kit_journal_accounting_mismatch', 'kit_capacity_drain', 'deployment_record_ending', 'kit_operation_guard_off'];
    const readiness = createHostReadiness(Object.fromEntries(causes.map((cause) => [cause, () => false])));
    const directory = ${JSON.stringify(directory)};
    const state = wireJournalState(directory, () => wire.openWireRequestJournal(directory, { leaseMs: 300000, clock: () => 0 }));
    const record = wire.TP1_APPROVED_IDENTITY_RECORD, local = { endpoint: 'https://rpc.example.invalid/', transportAuthority: 'TEST-authority', connectionId: 'TEST-connection' };
    const profile = { id: wire.TP1_PROFILE_ID, revision: wire.TP1_PROFILE_REVISION, base: wire.TP1_BASE_REVISION, chainIdentity: record.chainIdentity, pinVersion: record.pinVersion };
    const readAuthority = async (scope) => ({ local: { ...scope.local }, chainIdentity: profile.chainIdentity, provenance: 'test-only-independent-authority/v1', sessionId: scope.sessionId,
      participants: scope.participants.map((claim) => ({ claim, profile, modules: wire.TESTNET_PROFILE_TP1.tuple })) });
    const binding = await wire.bindTp1Profile({ record, local, readAuthority });
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const seller = 'did:demos:agent:' + publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
    let signs = 0;
    const readSigner = async () => ({ claim: seller, sign: async (bytes) => { signs++; return crypto.sign(null, bytes, privateKey); } });
    const listingPin = { listingId: 'TEST-installed-listing', version: 1, contentHash: '0'.repeat(64) };
    const discovery = createDiscoveryPublisher({ seller, readSigner, binding, local: () => ({ ...local }), publicOrigin: 'https://seller.example.invalid', listingPin, readiness, now: () => 1793102400000, monotonicNow: () => 0 });
    const routes = createPublicRoutes({ readiness, discovery, listingPin });
    const first = await routes.answer(wire.DACS_SELLER_DISCOVERY_PATH), again = await routes.answer(wire.DACS_SELLER_DISCOVERY_PATH), ready = await routes.answer('/ready');
    discovery.close();
    console.log(JSON.stringify({ readiness: readiness.current(), journal: state.current(), discovery: { status: first.status, cached: first.bytes.equals(again.bytes), signs, ready: JSON.parse(first.bytes).payload.ready },
      ready: { status: ready.status, body: JSON.parse(ready.bytes) } }));`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', probe], { cwd: app, env: { PATH: process.env.PATH }, encoding: 'utf8', timeout: INSTALLED_RUN_TIMEOUT_MS });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.trim().split('\n').at(-1)), { readiness: { ready: true, causes: [] }, journal: { usable: true, cause: null },
    discovery: { status: 200, cached: true, signs: 1, ready: true }, ready: { status: 200, body: { ready: true, causes: [] } } });
});

test('a packed kit installed outside the checkout imports the package root and exposes startSellerHost, and re-held its start still refuses kit_operation_guard_off', (t) => {
  const app = preparedConsumer(), installed = join(app, 'node_modules', '@kynesyslabs', 'dacs-seller');
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-installed-held-')));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const probe = `const kit = await import('@kynesyslabs/dacs-seller');
    const start = await kit.startSellerHost({}).then(() => 'started', (error) => ({ name: error.name, code: error.code }));
    console.log(JSON.stringify({ startSellerHost: typeof kit.startSellerHost, start }));`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', probe], { cwd: app, env: { PATH: process.env.PATH, NODE_OPTIONS: kitGuardLoaderOptions(app, work, { initial: 'off' }) },
    encoding: 'utf8', timeout: INSTALLED_RUN_TIMEOUT_MS });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.trim().split('\n').at(-1)), { startSellerHost: 'function', start: { name: 'KitOperationGuardError', code: 'kit_operation_guard_off' } });
  // A copy of the installed package, resolving its dependencies from the consumer, with one of the host's readiness modules removed.
  for (const missing of ['src/readiness.mjs', 'src/discovery-document.mjs']) {
    const parent = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-installed-missing-')));
    t.after(() => rmSync(parent, { recursive: true, force: true }));
    cpSync(installed, join(parent, 'kit'), { recursive: true });
    symlinkSync(join(app, 'node_modules'), join(parent, 'node_modules'));
    rmSync(join(parent, 'kit', missing));
    const rootImport = `await import(${JSON.stringify(pathToFileURL(join(parent, 'kit', 'src', 'index.mjs')).href)}).then(() => console.log('imported'), (error) => console.log(error.code));`;
    const copy = spawnSync(process.execPath, ['--input-type=module', '-e', rootImport], { cwd: parent, env: { PATH: process.env.PATH }, encoding: 'utf8', timeout: INSTALLED_RUN_TIMEOUT_MS });
    assert.equal(copy.stdout.trim().split('\n').at(-1), 'ERR_MODULE_NOT_FOUND', `without ${missing}: ${copy.stderr}`);
  }
});

test('the packed seller ships the dacs-seller bin, the CLI modules and durable-file.mjs, and the installed bin prints usage', () => {
  const manifest = JSON.parse(readFileSync(join(packageDirectory, 'package.json'), 'utf8'));
  assert.deepEqual(manifest.bin, { 'dacs-seller': './' + SELLER_BIN });
  const packed = sellerPackFiles();
  for (const file of [SELLER_BIN, 'src/cli/main.mjs', 'src/cli/config.mjs', 'src/cli/init.mjs', 'src/cli/testnet-capabilities.mjs', 'src/cli/seller-enrollment-source.mjs',
    'src/cli/seller-composition.mjs', 'src/cli/seller-approvers.mjs', 'src/cli/service-producer.mjs', 'src/dacs/receipt-fee-ceilings.mjs', 'src/devnet-demo/durable-file.mjs',
    'src/cli/start.mjs', 'src/cli/testnet-admission.mjs', 'src/cli/start-source-stores.mjs']) {
    assert.ok(packed.includes(file), file);
  }
  const app = process.env.DACS_SELLER_SMOKE_DIR;
  assert.ok(app, 'set DACS_SELLER_SMOKE_DIR to a directory made by npm run seller:prepare -- <dir>');
  assert.equal(staleSetupReason(app), null, 'setup must provision these exact sources, lock and runtime');
  const child = spawnSync(join(app, 'node_modules', '.bin', 'dacs-seller'), ['--help'], {
    cwd: app, encoding: 'utf8', timeout: INSTALLED_RUN_TIMEOUT_MS, env: { PATH: process.env.PATH },
  });
  assert.equal(child.status, 0, child.stderr || child.error?.message);
  assert.match(child.stdout, /Usage: dacs-seller/);
  assert.match(child.stdout, /--data-dir/);
});

test('the packed seller release contains the backup command and no restore command', () => {
  const packed = sellerPackFiles();
  for (const file of ['src/cli/backup.mjs', 'src/cli/backup-allowlist.mjs']) assert.ok(packed.includes(file), `${file} ships`);
  assert.deepEqual(packed.filter((path) => /restore|backup-hooks/.test(path)), []);
  const app = preparedConsumer();
  const child = spawnSync(join(app, 'node_modules', '.bin', 'dacs-seller'), ['--help'], { cwd: app, encoding: 'utf8', timeout: INSTALLED_RUN_TIMEOUT_MS, env: { PATH: process.env.PATH } });
  assert.equal(child.status, 0, child.stderr || child.error?.message);
  assert.match(child.stdout, /^ {2}backup +copy the allowlisted stores to a new private directory \(--output <absolute new dir>\)$/m);
  assert.doesNotMatch(child.stdout, /restore/);
});

test('the packed bin runs init on the running Node, and the identity entry it imports loads no SQLite', t => {
  const app = process.env.DACS_SELLER_SMOKE_DIR;
  assert.ok(app, 'prepare a locked installed consumer');
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-installed-init-')));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const child = spawnSync(process.execPath, [join(app, 'node_modules', '.bin', 'dacs-seller'), 'init', '--data-dir', join(work, 'seller')], {
    cwd: app, encoding: 'utf8', timeout: INSTALLED_RUN_TIMEOUT_MS, env: { ...process.env, NODE_OPTIONS: '' },
  });
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /^claim: did:demos:agent:[0-9a-f]{64}\naddress: (?:0x)?[0-9a-f]{64}\n$/);
  assert.equal(child.stderr, '');
  assert.deepEqual(readdirSync(join(work, 'seller')).sort(), ['seller-key.json', 'seller.json']);
  const probe = `import { createRequire } from 'node:module';
    const { generateWalletMnemonic, deriveWalletIdentity } = await import(${JSON.stringify(installedSellerFile(app, 'src/cli/node-identity.mjs'))});
    await deriveWalletIdentity(await generateWalletMnemonic());
    process.stdout.write(JSON.stringify(Object.keys(createRequire(import.meta.url).cache).filter(path => /sqlite/i.test(path))));`;
  const loaded = spawnSync(process.execPath, ['--input-type=module', '-e', probe], { cwd: app, encoding: 'utf8', timeout: INSTALLED_RUN_TIMEOUT_MS, env: { PATH: process.env.PATH } });
  assert.equal(loaded.status, 0, loaded.stderr);
  assert.equal(loaded.stdout, '[]');
});

test('packed bin/main and identity/runtime imports avoid SQLite before doctor; on Node 20.19 and below check 6 fails with runtime_unsupported and exit one, while doctor reaches a bounded report without wallet or writable store; above the floor check 6 passes', t => {
  const app = preparedConsumer();
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-installed-doctor-')));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const probe = `import { createRequire } from 'node:module';
    await import(${JSON.stringify(installedSellerFile(app, 'src/cli/main.mjs'))});
    await import(${JSON.stringify(installedSellerFile(app, 'src/cli/node-identity.mjs'))});
    const { runtimeSupported } = await import(${JSON.stringify(installedSellerFile(app, 'src/seller-runtime.mjs'))});
    const sqlite = [...Object.keys(createRequire(import.meta.url).cache), ...process.moduleLoadList].filter((name) => /sqlite/i.test(name));
    process.stdout.write(JSON.stringify({ sqlite, versions: ['v20.19.0', 'v20.18.0', 'v22.22.2'].map(runtimeSupported) }));`;
  const loaded = spawnSync(process.execPath, ['--input-type=module', '-e', probe], { cwd: app, encoding: 'utf8', timeout: INSTALLED_RUN_TIMEOUT_MS, env: { PATH: process.env.PATH } });
  assert.equal(loaded.status, 0, loaded.stderr);
  assert.deepEqual(JSON.parse(loaded.stdout), { sqlite: [], versions: [false, false, true] });

  const dataDirectory = join(work, 'seller');
  const runDoctor = (nodeOptions) => spawnSync(process.execPath, [join(app, 'node_modules', '.bin', 'dacs-seller'), 'doctor', '--data-dir', dataDirectory], {
    cwd: app, encoding: 'utf8', timeout: INSTALLED_RUN_TIMEOUT_MS, env: { PATH: process.env.PATH, NODE_OPTIONS: nodeOptions } });
  const oldNode = join(work, 'node-20-19.mjs');
  writeFileSync(oldNode, "Object.defineProperty(process, 'version', { value: 'v20.19.0' });\n");
  for (const [nodeOptions, runtimeLine] of [[`--import=${pathToFileURL(oldNode).href}`, 'runtime: FAIL runtime_unsupported start=false listingPublish=false'],
    ['', 'runtime: PASS start=true listingPublish=true']]) {
    const child = runDoctor(nodeOptions);
    assert.equal(child.status, 1, child.stderr);
    const lines = child.stdout.split('\n');
    assert.equal(lines.length, 17, 'fifteen checks, the verdict and the final newline');
    assert.deepEqual(lines.slice(0, 15).map(line => line.split(':')[0]), [
      'config', 'data-directory', 'seller-key', 'operation-guard', 'kill', 'runtime', 'node-pin',
      'node-qualification', 'balance', 'tls', 'listing', 'readiness', 'wallet-journals', 'served-certificate', 'signed-discovery',
    ]);
    assert.equal(lines[5], runtimeLine);
    assert.equal(lines[12], 'wallet-journals: NOT-RUN config_unavailable');
    assert.deepEqual(lines.slice(15), ['doctor: failed', '']);
    assert.deepEqual(readdirSync(work).sort(), ['node-20-19.mjs'], 'no data directory, store or lock was created');
  }
});

test('P10-T15 the packed archive contains no authority fixture', () => {
  const packed = sellerPackFiles().sort();
  assert.deepEqual(packed.filter((path) => /authority-fixture/.test(path)), []);
  for (const file of ['src/dacs/bounded-call.mjs', 'src/dacs/kit-data-format.mjs', 'src/dacs/seller-wire-requests.mjs']) assert.ok(packed.includes(file), `${file} ships`);
});

test('no EB test double or authority fixture ships in the packed kit', () => {
  const packed = sellerPackFiles().sort();
  const effectModules = ['src/dacs/effect-boundary.mjs', 'src/dacs/effect-history.mjs', 'src/devnet-demo/durable-file.mjs'];
  for (const file of effectModules) assert.ok(packed.includes(file), `${file} ships`);
  assert.deepEqual(packed.filter((path) => /authority-fixture|effect-boundary-fixture|kit-guard-fixture|(?:^|\/)test\//.test(path)), []);
  for (const file of effectModules) {
    assert.deepEqual(relativeImports(file).filter((target) => /(?:^|\/)test\//.test(target)), [], `${file} imports no test module`);
    assert.doesNotMatch(readFileSync(join(packageDirectory, file), 'utf8'), /setKitOperationGuardForTest|authority-fixture|effect-boundary-fixture/, `${file} names no test setter or fixture`);
  }
});

test('the import scan sees static, side-effect, re-export and literal dynamic imports', () => {
  const probe = "import { a } from './dacs/a.mjs';\nimport './dacs/b.mjs';\nexport { c } from \"../c.mjs\";\nconst d = await import('./util/d.mjs');\n";
  assert.deepEqual(relativeImports('src/probe.mjs', probe).sort(), ['c.mjs', 'src/dacs/a.mjs', 'src/dacs/b.mjs', 'src/util/d.mjs']);
});

test('the packed host test passes with the wire buyer helper; the packed seller installs outside the repository, refuses to start when re-held, and serves one Listing only under the unshipped fixture loader', { timeout: INSTALLED_TEST_TIMEOUT_MS }, () => {
  const manifestPath = join(packageDirectory, 'package.json');
  assert.ok(existsSync(manifestPath), 'packages/dacs-seller/package.json is the package manifest');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const core = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(manifest.name, '@kynesyslabs/dacs-seller');
  assert.equal(Object.hasOwn(manifest, 'private'), false, 'the seller is one of the five release packages');
  assert.deepEqual(manifest.publishConfig, { access: 'public', provenance: true });
  assert.equal(manifest.version, core.version);
  assert.equal(manifest.type, 'module');
  assert.deepEqual(manifest.exports, { '.': './src/index.mjs', './package.json': './package.json', './PROFILE.json': './PROFILE.json' });
  assert.equal(manifest.engines.node,core.engines.node);
  assert.equal(manifest.peerDependencies['@kynesyslabs/dacs'], core.version);
  assert.ok(existsSync(join(root, 'dist', 'index.js')), 'the core is built (npm run build) before it is packed');
  assert.equal(manifest.exports['./PROFILE.json'], './PROFILE.json');
  const { app, sellerPack, refused, out, loaderOptions, heldOptions } = packedHostRun();

  // Exactly the shipped modules, the bin, the templates, the governing documents, the manifest, README and LICENSE.
  const packed = sellerPack.files.map((entry) => entry.path).sort();
  assert.deepEqual(packed, [...shippedModules(), SELLER_BIN, ...TEMPLATES, ...DOCUMENTS].sort());
  for (const file of ENTRY_MODULES) assert.ok(packed.includes(file), `${file} is shipped`);

  assert.ok(!existsSync(join(app,'node_modules','@kynesyslabs','dacs-seller','test')),'test files are not shipped');
  assert.deepEqual(refused.environment, { execArgv: [], nodeOptions: heldOptions });
  assert.deepEqual(refused.guardOff, { guard: 'off', start: { name: 'KitOperationGuardError', code: 'kit_operation_guard_off', entry: 'startSellerHost' } }, 'the packed host refuses to start when re-held');
  assert.equal(refused.imports, undefined, 'a refused start goes no further');
  assertInstalledRun(out, loaderOptions);
});

test('the README run\'s host capture finds each of its edits once in the shipped host source and records the lease and the factory result', async () => {
  const hostPath = join(packageDirectory, 'src', 'host.mjs');
  const hostUrl = pathToFileURL(hostPath).href;
  const hook = await import(HOST_CAPTURE_HOOK_URL);
  await hook.initialize({ hostUrl });
  const served = await hook.load(hostUrl, {}, async () => ({ source: readFileSync(hostPath, 'utf8') }));
  assert.match(served.source, /hostStartCalls \?\?= \[\]\)\.push\(true\)/);
  assert.equal(served.source.split('hostCapture(admitStartOptions(options))').length, 2, 'the admitted options pass through the capture wrapper once');
  assert.match(served.source, /hostFactoryLeases \?\?= \[\]\)\.push\(lease\);\s+return Promise\.resolve\(factory\(lease\)\)\.then\(\(result\) => \{\s+\(globalThis\.hostFactoryResults \?\?= \[\]\)\.push\(result\)/);
});

// Beyond the title's claims, the run also asks the lease's admission readers, which the example's buyerAccess is built from, and that buyerAccess, about a job with no admission.
test('the README host API example block, extracted and run unchanged from the packed consumer in factory form against doubles, imports and starts; a valid old ready-capability form is refused host_capability_factory_required; an import that fails with ERR_MODULE_NOT_FOUND fails the test', { timeout: INSTALLED_TEST_TIMEOUT_MS }, () => {
  const { app, loaderOptions, env } = packedHostRun();
  const result = spawnSync(process.execPath, ['run.mjs', '--readme'], { cwd: app, env: { ...env, NODE_OPTIONS: readmeLoaderOptions(app, env.TMPDIR, loaderOptions) }, encoding: 'utf8', timeout: INSTALLED_RUN_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 });
  assert.equal(result.status, 0, `the README example run failed\n${result.stdout}\n${result.stderr}`);
  assert.doesNotMatch(result.stderr, /ERR_MODULE_NOT_FOUND/, 'every import in the README example names a module the package ships');
  const readme = JSON.parse(result.stdout.trim().split('\n').at(-1));
  assert.deepEqual(readme, { factoryResults: 1, url: true, publicOrigin: 'https://seller.example.invalid', buyerAccess: { fromLease: true, readyWhileRunning: true, buyerOfUnknownJob: null, readyAfterClose: false, unknownRefusal: 'buyer_access_closed' }, locked: true, closed: true,
    oldForm: { startReached: true, refusal: 'host_capability_factory_required', factoryRuns: 0, touchedLock: false } });
});

// The packed host test, run once in the prepared consumer outside the repository and shared by the tests that read it: first
// in a clean child with the kit guard off, then the same install under the unshipped fixture loader. Returns
// `{ app, sellerPack, refused, out, loaderOptions }`, `refused` and `out` being the two runs' reports.
let packedHostResult = null, packedHostWork = null;
after(() => { if (packedHostWork !== null) rmSync(packedHostWork, { recursive: true, force: true }); });
function packedHostRun() {
  if (packedHostResult !== null) return packedHostResult;
  const work = packedHostWork = realpathSync(mkdtempSync(join(tmpdir(), 'dacs-seller-installed-')));
  const preparedPath = process.env.DACS_SELLER_SMOKE_DIR;
  assert.ok(preparedPath, 'set DACS_SELLER_SMOKE_DIR to a directory made by npm run seller:prepare -- <dir>');
  const app = realpathSync(preparedPath);
  assert.ok(relative(root, app).startsWith('..') && isAbsolute(app), 'prepared consumer is outside the repository');
  assert.equal(staleSetupReason(app), null, 'setup must provision these exact sources, lock and runtime');
  for (const helper of ['wire-buyer.mjs', 'wire-authority-fixture.mjs', 'signed-buyer-driver.mjs']) {
    writeFileSync(join(app, helper), readFileSync(new URL(`./helpers/${helper}`, import.meta.url)));
  }
  const { sellerPack } = JSON.parse(readFileSync(join(app, 'prepared.json'), 'utf8'));
  // Clean children: no inherited flags, loaders or hooks. The first runs under the held register preload and the second under the
  // admitted one, each told where the installed guard module is.
  const env={PATH:process.env.PATH,TMPDIR:work,NPM_CONFIG_OFFLINE:'true',NPM_CONFIG_CACHE:join(work,'empty-npm-cache')};mkdirSync(env.NPM_CONFIG_CACHE);
  const runInstalled = (environment) => {
    const result = spawnSync(process.execPath, ['run.mjs'], { cwd: app, env: environment, encoding: 'utf8', timeout: INSTALLED_RUN_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 });
    assert.equal(result.status, 0, `installed seller run failed\n${result.stdout}\n${result.stderr}`);
    return JSON.parse(result.stdout.trim().split('\n').at(-1));
  };
  const heldOptions = kitGuardLoaderOptions(app, work, { initial: 'off' });
  const refused = runInstalled({ ...env, NODE_OPTIONS: heldOptions });
  const loaderOptions = kitGuardLoaderOptions(app, work);
  const out = runInstalled({ ...env, NODE_OPTIONS: loaderOptions });
  packedHostResult = { app, sellerPack, refused, out, loaderOptions, heldOptions, env };
  return packedHostResult;
}

// What the packed host run under the fixture loader reported, checked as the packed host test always has.
function assertInstalledRun(out, loaderOptions) {
  assert.deepEqual(out.environment, { execArgv: [], nodeOptions: loaderOptions });
  assert.equal(out.guardOff, undefined, 'under the loader the installed guard admits');
  assert.equal(out.packageRoot, join('node_modules', '@kynesyslabs', 'dacs-seller'));
  assert.deepEqual(out.imports.filter((entry) => !entry.loaded), [], 'every installed module imports');
  assert.deepEqual(out.imports.map((entry) => entry.file).sort(), shippedModules());
  for (const file of ENTRY_MODULES) assert.ok(out.imports.some((entry) => entry.file === file && entry.loaded), `${file} loads`);
  assert.deepEqual(out.exports, PUBLIC_API);
  assert.deepEqual(out.kitModules, { artifactAnchor: 'function', contextRoute: 'function' }, 'the installed artifact anchor file and the root context route load');

  assert.match(out.refusedConfigurations.missingAgreementAnchor, /^TypeError: .*agreementAnchor/);
  assert.match(out.refusedConfigurations.missingDelivery, /^TypeError: .*requires nativeDemDelivery$/, 'the host starts only with the whole chain to delivery');
  assert.match(out.refusedConfigurations.missingRailAuthority, /^TypeError: .*requires railAuthority$/, 'the host selects its rail only from the steward-signed definition');
  assert.match(out.refusedConfigurations.missingSessionAdmission, /^TypeError: .*requires sessionAdmission$/, 'the host opens sessions only under the seller\'s session admission');
  assert.match(out.refusedConfigurations.missingJournal, /^TypeError: .*requires reconcilePaymentEvidence$/, 'the host takes payment only with the wallet journal\'s question, so a paid order always has a way on');
  assert.match(out.refusedConfigurations.missingReadCommitmentReceipt, /requires readCommitmentReceipt/);
  assert.match(out.refusedConfigurations.invalidReadCommitmentReceipt, /readCommitmentReceipt must be a function/);
  assert.match(out.refusedConfigurations.publicInterface, /^TypeError: .*loopback/);
  assert.match(out.refusedConfigurations.unknownOption, /^TypeError: .*anchors/);
  assert.match(out.refusedConfigurations.relativeDirectory, /^TypeError: .*dataDirectory/);
  assert.match(out.refusedConfigurations.otherSigner, /does not control this Listing/);
  assert.equal(out.deliverableJournal.guarded, null, 'the packed host starts with the Deliverable journal\'s guarded submit and its resume');
  assert.match(out.deliverableJournal.unguarded, /^TypeError: resumeDeliverableCreate/, 'and refuses its resume beside a capability with no guarded submit');
  assert.match(out.refusedConfigurations.scriptedJournal, /^TypeError: .*only from one createPaymentEvidenceWalletJournal/, 'the answers that allow a second evidence signature come only from the package wallet journal');
  assert.match(out.refusedConfigurations.scriptedAgent, /^TypeError: .*only from one createPaymentEvidenceWalletJournal/, 'an agent the operator composes takes them only from the package wallet journal too');

  assert.equal(out.host.origin.startsWith('http://127.0.0.1:'), true);
  assert.deepEqual(out.host.timeouts, { headersTimeout: 10000, requestTimeout: 15000, keepAliveTimeout: 5000 });
  assert.deepEqual(out.proposal, { disposition: 'complete', role: 'seller', signer: out.sellerClaim });
  assert.equal(out.agreement.hash, out.agreement.expected, 'the buyer finalizes the Agreement with the seller contribution');
  assert.deepEqual(out.agreement.listingRef, out.host.listingPin, 'the Agreement names the served Listing');
  assert.equal(out.repeatSameContribution, true);
  assert.equal(out.stateSameContribution, true);
  // A request for another Listing opens no bootstrap scope, so the wire refuses it at its participant check, unsigned.
  assert.deepEqual(out.refusals.otherListingPin, { name: 'SellerUnavailableError', code: 'seller_unavailable', status: null });
  assert.deepEqual(out.refusals.unsigned, { status: 401, body: { error: 'peer_envelope_invalid', message: 'peer_envelope_invalid' } });
  assert.notEqual(out.refusals.unvettedProposal.disposition, 'complete', 'a proposal over synthetic Vet references is not signed');
  assert.equal(out.refusals.unvettedProposal.contribution, null);
  assert.notEqual(out.refusals.fabricatedVetProposal.disposition, 'complete', 'a Vet reference no record backs is not signed');
  assert.equal(out.refusals.fabricatedVetProposal.contribution, null);
  assert.deepEqual(out.refusals.replayedPresentation, { name: 'SellerRefusedError', code: 'context_admission_closed', status: 409 }, 'a proposal is taken only for a job whose context request was admitted');
  assert.equal(out.refusals.bareNoNonce, true);
  assert.deepEqual(out.refusals.missingNonce, { status: 409, body: { error: 'context_challenge_mismatch', message: 'context_challenge_mismatch' } }, 'DACS-1 §6.3.2: a context request whose presentation carries no session nonce is refused');
  assert.deepEqual(out.issuedChallenge, { nonce: true, lifetimeMs: 600000 }, 'the installed host issues a fresh 256-bit challenge on its wire route, with its lifetime');
  assert.equal(out.presentsIssuedChallenge, true, 'the buyer presents the random challenge the host issued through the public builder');
  assert.deepEqual(out.refusals.contextChallenge, { status: 401, body: { error: 'peer_envelope_invalid', message: 'peer_envelope_invalid' } }, 'the challenge route is mounted and refuses an unsigned request');
  for (const attempt of [out.refusals.secondHostSameDirectory, out.refusals.secondProcessSameDirectory]) {
    assert.match(attempt, /^Error: seller state directory is in use by another live operator process/, 'one live host owns the state');
  }
  assert.deepEqual(out.restart, { stateSameContribution: true, repeatSameContribution: true });
  assert.deepEqual(out.reached, [], 'negotiation reached no operator capability but the Vet context');
  assert.deepEqual(out.vetContextJobs, ['vetted', 'unvetted', 'fabricated'], 'every admitted proposal takes its Agreement input from the Vet context');
  assert.deepEqual(out.admittedJobs, ['vetted', 'unvetted', 'fabricated'], 'every context request over an issued challenge asks the session admission; the replayed job has none, so the seller refuses its proposal before asking');
}

test('packed and installed outside the checkout, the kit contains src/dacs/authority-reader.mjs and every helper it imports, ships no enrollment fixture or test loader, and its installed host composition runs the installed reader against a bounded offline transport', { timeout: INSTALLED_TEST_TIMEOUT_MS }, () => {
  const packed = sellerPackFiles();
  // The reader, the stages that compose it and every module either reaches, followed through relative imports.
  const reached = new Set(), pending = ['src/dacs/authority-reader.mjs', 'src/dacs/host-stages.mjs'];
  while (pending.length > 0) {
    const file = pending.pop();
    if (reached.has(file)) continue;
    reached.add(file);
    pending.push(...relativeImports(file));
  }
  for (const file of ['src/dacs/authority-reader.mjs', 'src/dacs/bootstrap-scope.mjs', 'src/dacs/host-stages.mjs']) assert.ok(reached.has(file), `${file} is reached`);
  for (const file of reached) assert.ok(packed.includes(file), `${file} ships`);
  assert.deepEqual(packed.filter((path) => /kit-wallet-session|authority-fixture|kit-guard-fixture|(?:^|\/)test\//.test(path)), [], 'no enrollment fixture, authority fixture or test loader ships');
  const { app, out } = packedHostRun();
  const installed = join(app, 'node_modules', '@kynesyslabs', 'dacs-seller');
  for (const file of reached) assert.ok(existsSync(join(installed, file)), `${file} is installed`);
  assert.equal(out.hostError, undefined, JSON.stringify(out.hostError));
  assert.deepEqual(out.authority, { readBuyer: true, withdrawn: { status: 500, body: { error: 'tp1_participant_profile_mismatch', message: 'tp1_participant_profile_mismatch' } } },
    'the installed host read the buyer\'s enrollment, and refuses its signed request once that enrollment is withdrawn');
});

test('the installed seller entry owns delegated keys without exposing seed bytes', { timeout: INSTALLED_TEST_TIMEOUT_MS }, () => {
  const { refused, out } = packedHostRun();
  assert.deepEqual(refused.guardOff.start, { name: 'KitOperationGuardError', code: 'kit_operation_guard_off', entry: 'startSellerHost' }, 'with the guard off the installed entry still refuses');
  assert.equal(out.hostError, undefined, JSON.stringify(out.hostError));
  assert.deepEqual(out.delegated, {
    resultKeys: ['close', 'drain', 'idle', 'listingPin', 'phase', 'publicOrigin', 'seller', 'sessions', 'timeouts', 'url'],
    sessionKeys: ['begin', 'reports', 'retireNow', 'state', 'sweep'],
    claim: true, sameClaim: true, sweep: { scanned: 1, reported: 1 }, codes: ['seller_session_retirement_proof_unavailable'], keyPrinted: false,
  });
});

test('the packed seller ships capability-authority.mjs, connection-authority.mjs, doctor-node.mjs, createNodeAuthorityReader, openDoctorNode, readSellerBalance and SELLER_TRANSPORT_AUTHORITY; its installed consumer gets the frozen node authority reader and the real held composition with TP1 publication declarations through the documented test seam, and the archive holds no seam', { timeout: INSTALLED_TEST_TIMEOUT_MS }, (t) => {
  const packed = sellerPackFiles();
  for (const file of ['src/dacs/capability-authority.mjs', 'src/devnet-demo/connection-authority.mjs', 'src/devnet-demo/doctor-node.mjs']) assert.ok(packed.includes(file), `${file} ships`);
  assert.deepEqual(packed.filter((path) => /kit-guard-fixture|(?:^|\/)test\//.test(path)), [], 'the archive holds no test seam');
  const app = preparedConsumer();
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'dacs-seller-authority-')));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const script = `
    import { createHash } from 'node:crypto';
    import { canonicalize } from '@kynesyslabs/dacs';
    import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
    import { createNodeTransportOwner, tp1AuthorityLabel } from '@kynesyslabs/dacs-client/node-wallet';
    const { createNodeAuthorityReader, createSellerWalletSession } = await import(${JSON.stringify(installedSellerFile(app, 'src/devnet-demo/seller-wallet-session.mjs'))});
    const { openDoctorNode, readSellerBalance } = await import(${JSON.stringify(installedSellerFile(app, 'src/devnet-demo/doctor-node.mjs'))});
    const { SELLER_TRANSPORT_AUTHORITY } = await import(${JSON.stringify(installedSellerFile(app, 'src/devnet-demo/connection-authority.mjs'))});
    const { admitKitCapabilityAuthority } = await import(${JSON.stringify(installedSellerFile(app, 'src/dacs/capability-authority.mjs'))});
    const fetchImpl = async () => { throw new Error('TEST-offline'); };
    const owner = createNodeTransportOwner({ endpoint: 'https://rpc.example.invalid/', transportAuthority: SELLER_TRANSPORT_AUTHORITY, fetchImpl });
    const pair = createNodeAuthorityReader({ owner, claim: () => 'TEST-claim' });
    const doctor = openDoctorNode({ rpcUrl: 'http://rpc.example.invalid/', sellerClaim: 'TEST-claim', fetchImpl });
    const label = tp1AuthorityLabel({ recordDigest: createHash('sha256').update(canonicalize(TP1_APPROVED_IDENTITY_RECORD)).digest('hex') });
    const publication = { authority: label, policy: 'TEST-policy', artifactKinds: [] };
    const port = createSellerWalletSession({ endpoint: 'https://rpc.example.invalid/', transportAuthority: SELLER_TRANSPORT_AUTHORITY, fetchImpl,
      signer: { claim: 'TEST-claim', sign: () => new Uint8Array(64) }, loadKeyRecord: async () => new Uint8Array(1), approve: async () => true, approvalMode: 'policy',
      journalMode: 'create', publications: { demoArtifactPublication: publication }, readDeploymentEvidence: async () => { throw new Error('TEST-offline'); } });
    const unbound = await (async () => { try { admitKitCapabilityAuthority(label, { binding: undefined, refuse: () => { throw new TypeError('refused'); } }); return null; } catch (error) { return error.code; } })();
    doctor.close();
    const closed = await (async () => { try { await readSellerBalance({ owner: doctor.owner, address: '0x' + 'ab'.repeat(32) }); return null; } catch (error) { return error.code; } })();
    await port.close();
    owner.close();
    process.stdout.write(JSON.stringify({ pair: Object.keys(pair).sort(), pairFrozen: Object.isFrozen(pair), doctor: Object.keys(doctor).sort(),
      transportAuthority: SELLER_TRANSPORT_AUTHORITY, anchorAuthority: port.artifactAnchor.authority === label, unbound, closed }) + '\\n');`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: app, encoding: 'utf8', timeout: INSTALLED_RUN_TIMEOUT_MS,
    env: { PATH: process.env.PATH, TMPDIR: work, NODE_OPTIONS: kitGuardLoaderOptions(app, work) } });
  assert.equal(child.status, 0, `the installed authority run failed\n${child.stdout}\n${child.stderr}`);
  assert.deepEqual(JSON.parse(child.stdout.trim().split('\n').at(-1)), { pair: ['authority', 'connectionAuthority', 'observePayment', 'readCommitmentReceipt', 'sessionAdmission'], pairFrozen: true,
    doctor: ['close', 'observer', 'owner', 'readAuthority'], transportAuthority: 'dacs-seller-tp1-node', anchorAuthority: true, unbound: 'authority_unbound', closed: 'transport_closed' });
});

test('the packed seller ships the signed testnet deployment record, and from the installed package its loader reads the three record files against the module pins and its verified reader answers the eight-key evidence under the 30-day bound', { timeout: INSTALLED_TEST_TIMEOUT_MS }, (t) => {
  const records = ['deployment-record.json', 'deployment.sha256', 'deployer-public-key.json'].map((name) => `vectors/testnet-records/${name}`);
  for (const file of records) assert.ok(sellerPackFiles().includes(file), `${file} ships`);
  const app = preparedConsumer();
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'dacs-seller-deployment-record-')));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const installed = realpathSync(join(app, 'node_modules', '@kynesyslabs', 'dacs-seller'));
  for (const file of records) {
    assert.deepEqual(readFileSync(join(installed, file)), readFileSync(new URL(`../${file}`, import.meta.url)), `${file} is installed byte for byte`);
  }
  const script = `
    const { createVerifiedDeploymentEvidenceReader, readPackagedDeploymentRecord } = await import(${JSON.stringify(installedSellerFile(app, 'src/devnet-demo/deployment-qualification.mjs'))});
    const recordBytes = await readPackagedDeploymentRecord();
    const { payload } = JSON.parse(new TextDecoder().decode(recordBytes));
    const read = createVerifiedDeploymentEvidenceReader({ recordBytes, evidenceMaxAgeMs: 2592000000, clock: { now: () => payload.observedAt } });
    const evidence = await read({});
    process.stdout.write(JSON.stringify({ bytes: recordBytes.byteLength, keys: Object.keys(evidence).sort(), same: JSON.stringify(evidence) === JSON.stringify(payload) }) + '\\n');`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: app, encoding: 'utf8', timeout: INSTALLED_RUN_TIMEOUT_MS,
    env: { PATH: process.env.PATH, TMPDIR: work, NODE_OPTIONS: kitGuardLoaderOptions(app, work) } });
  assert.equal(child.status, 0, `the installed deployment record run failed\n${child.stdout}\n${child.stderr}`);
  assert.deepEqual(JSON.parse(child.stdout.trim().split('\n').at(-1)), { bytes: readFileSync(new URL('../vectors/testnet-records/deployment-record.json', import.meta.url)).byteLength,
    keys: ['artifactSha256', 'chainIdentity', 'commit', 'dirty', 'endpoint', 'observedAt', 'qualifiedOperations', 'reportedVersion'], same: true });
});

const TESTNET_RECORDS = 'vectors/testnet-records';
const RAIL_FILES = ['rail-record.json', 'rail.sha256', 'steward-public-key.json'];
// The testnet-only key the deployment record is signed with, as 64 lowercase hex.
const TESTNET_DEPLOYER_ED25519_HEX = '99937d163c9aa5e723e76860cc2e991c0ad17260ce96f0fa70ca9270a25ba1bc';
const DEPLOYMENT_EVIDENCE_MAX_AGE_MS = 2_592_000_000;
const PINNED_CLOCK_URL = new URL('./helpers/pinned-deployment-clock.mjs', import.meta.url).href;
const installedComposition = (app) => installedSellerFile(app, 'src/cli/seller-composition.mjs');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
// `text` with its character at `index` changed; 'a' and 'b' are in both the hex and the base64url alphabet.
const changedAt = (text, index) => text.slice(0, index) + (text[index] === 'a' ? 'b' : 'a') + text.slice(index + 1);

// Replaces the one occurrence of `from` in the file at `path` with `to`.
function replaceOnce(path, from, to) {
  const text = readFileSync(path, 'utf8');
  assert.equal(text.split(from).length, 2, `${path} holds ${from} once`);
  writeFileSync(path, text.replace(from, to));
}

// Runs `script` as a module in a child in `app` with Date.now() pinned to `nowMs` by the test-only clock and no other hook;
// returns the JSON of its last stdout line.
function pinnedClockRun(app, work, nowMs, script, args) {
  const child = spawnSync(process.execPath, [`--import=${PINNED_CLOCK_URL}`, '--input-type=module', '-e', script, ...args], { cwd: app, encoding: 'utf8',
    timeout: INSTALLED_RUN_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, env: { PATH: process.env.PATH, TMPDIR: work, DACS_SELLER_TEST_NOW_MS: String(nowMs) } });
  assert.equal(child.status, 0, `the pinned-clock child failed\n${child.stdout}\n${child.stderr}`);
  return JSON.parse(child.stdout.trim().split('\n').at(-1));
}

// The four pins as named exports of the installed modules, and both records verified through the installed byte seam on the child's clock.
const pinsScript = (app) => `
  import { readFileSync } from 'node:fs';
  const { PINNED_RAIL_SHA256, PINNED_STEWARD_PUBLIC_KEY, verifyPackagedListingEvidence } = await import(${JSON.stringify(installedComposition(app))});
  const { PINNED_DEPLOYMENT_SHA256, PINNED_DEPLOYER_PUBLIC_KEY, readPackagedDeploymentRecord } = await import(${JSON.stringify(installedSellerFile(app, 'src/devnet-demo/deployment-qualification.mjs'))});
  const [railBytes, digestBytes, keyBytes] = JSON.parse(process.argv[1]).map((path) => readFileSync(path));
  const verified = await verifyPackagedListingEvidence({ railBytes, digestBytes, keyBytes, pinnedRailSha256: PINNED_RAIL_SHA256, pinnedStewardPublicKey: PINNED_STEWARD_PUBLIC_KEY,
    readDeploymentRecord: readPackagedDeploymentRecord, clock: { now: () => Date.now() } });
  process.stdout.write(JSON.stringify({ pins: { rail: PINNED_RAIL_SHA256, steward: PINNED_STEWARD_PUBLIC_KEY, deployment: PINNED_DEPLOYMENT_SHA256, deployer: PINNED_DEPLOYER_PUBLIC_KEY },
    railAuthority: verified.railAuthority, evidence: await verified.readDeploymentEvidence({}) }) + '\\n');`;

// For each [label, specifier] given, the packaged evidence loader's answer, then the returned reader's, or the first refusal.
const LOADER_SCRIPT = `
  const results = {};
  for (const [label, specifier] of JSON.parse(process.argv[1])) {
    const { readPackagedListingEvidence } = await import(specifier);
    const { signal } = new AbortController();
    try {
      const { railAuthority, readDeploymentEvidence } = await readPackagedListingEvidence({ signal });
      results[label] = { railAuthority, evidence: await readDeploymentEvidence({ signal }) };
    } catch (error) { results[label] = error.code === 'deployment_unqualified' ? { code: error.code, details: error.details } : { code: error.code }; }
  }
  process.stdout.write(JSON.stringify(results) + '\\n');`;

test('from the packed install under a test-only child clock near signed observedAt, the checked-in rail and deployment records match their digest files and all four reviewed module pins, each signature verifies against its pinned signer key, and the installed packaged evidence loader loads them; one changed byte, key or pin refuses; with the operation guard off the shipped listing publish bin refuses before reading any record', { timeout: INSTALLED_TEST_TIMEOUT_MS }, (t) => {
  const app = preparedConsumer();
  const installed = realpathSync(join(app, 'node_modules', '@kynesyslabs', 'dacs-seller'));
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'dacs-seller-testnet-records-')));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const recordPath = (kit, name) => join(kit, TESTNET_RECORDS, name), read = (name) => readFileSync(recordPath(installed, name));
  for (const name of RAIL_FILES) assert.deepEqual(read(name), readFileSync(new URL(`../${TESTNET_RECORDS}/${name}`, import.meta.url)), `${name} is installed byte for byte`);
  const railBytes = read('rail-record.json'), rail = JSON.parse(railBytes), railDigest = sha256(railBytes), steward = JSON.parse(read('steward-public-key.json'));
  const deploymentBytes = read('deployment-record.json'), deployment = JSON.parse(deploymentBytes), deploymentDigest = sha256(deploymentBytes);
  assert.equal(read('rail.sha256').toString('latin1'), `${railDigest}\n`);
  assert.deepEqual(steward, { stewardClaim: rail.stewardClaim, stewardPublicKey: rail.stewardPublicKey });
  assert.equal(read('deployment.sha256').toString('latin1'), deploymentDigest);
  assert.equal(read('deployer-public-key.json').toString('latin1'), JSON.stringify(TESTNET_DEPLOYER_ED25519_HEX));
  const { observedAt } = deployment.payload;
  assert.deepEqual(pinnedClockRun(app, work, observedAt, pinsScript(app), [JSON.stringify(RAIL_FILES.map((name) => recordPath(installed, name)))]), {
    pins: { rail: railDigest, steward: steward.stewardPublicKey, deployment: deploymentDigest, deployer: TESTNET_DEPLOYER_ED25519_HEX }, railAuthority: rail, evidence: deployment.payload });

  // Isolated copies of the installed package, each with one change. A changed signature character alone is caught by the digest;
  // with its digest file and digest pin following it, only the signature check can refuse.
  const composition = (kit) => join(kit, 'src', 'cli', 'seller-composition.mjs'), qualification = (kit) => join(kit, 'src', 'devnet-demo', 'deployment-qualification.mjs');
  const railSignature = rail.rail.signature.value, deploymentSignature = deployment.signature.value;
  const changeRailSignature = (kit) => { replaceOnce(recordPath(kit, 'rail-record.json'), railSignature, changedAt(railSignature, 10)); return sha256(readFileSync(recordPath(kit, 'rail-record.json'))); };
  const changeDeploymentSignature = (kit) => {
    replaceOnce(recordPath(kit, 'deployment-record.json'), deploymentSignature, changedAt(deploymentSignature, 10));
    return sha256(readFileSync(recordPath(kit, 'deployment-record.json')));
  };
  const changes = {
    'rail-byte': changeRailSignature,
    'rail-digest': (kit) => writeFileSync(recordPath(kit, 'rail.sha256'), `${changedAt(railDigest, 0)}\n`),
    'steward-key': (kit) => replaceOnce(recordPath(kit, 'steward-public-key.json'), steward.stewardPublicKey, changedAt(steward.stewardPublicKey, 10)),
    'rail-digest-pin': (kit) => replaceOnce(composition(kit), `'${railDigest}'`, `'${changedAt(railDigest, 0)}'`),
    'steward-key-pin': (kit) => replaceOnce(composition(kit), `'${steward.stewardPublicKey}'`, `'${changedAt(steward.stewardPublicKey, 10)}'`),
    'rail-signature': (kit) => {
      const digest = changeRailSignature(kit);
      writeFileSync(recordPath(kit, 'rail.sha256'), `${digest}\n`);
      replaceOnce(composition(kit), `'${railDigest}'`, `'${digest}'`);
    },
    'rail-pins-unset': (kit) => { replaceOnce(composition(kit), `'${railDigest}'`, 'null'); replaceOnce(composition(kit), `'${steward.stewardPublicKey}'`, 'null'); },
    'deployment-byte': changeDeploymentSignature,
    'deployment-digest': (kit) => writeFileSync(recordPath(kit, 'deployment.sha256'), changedAt(deploymentDigest, 0)),
    'deployer-key': (kit) => writeFileSync(recordPath(kit, 'deployer-public-key.json'), JSON.stringify(changedAt(TESTNET_DEPLOYER_ED25519_HEX, 0))),
    'deployment-digest-pin': (kit) => replaceOnce(qualification(kit), `'${deploymentDigest}'`, `'${changedAt(deploymentDigest, 0)}'`),
    'deployer-key-pin': (kit) => replaceOnce(qualification(kit), `'${TESTNET_DEPLOYER_ED25519_HEX}'`, `'${changedAt(TESTNET_DEPLOYER_ED25519_HEX, 0)}'`),
    'deployment-signature': (kit) => {
      const digest = changeDeploymentSignature(kit);
      writeFileSync(recordPath(kit, 'deployment.sha256'), digest);
      replaceOnce(qualification(kit), `'${deploymentDigest}'`, `'${digest}'`);
    },
  };
  const copies = Object.entries(changes).map(([label, change]) => {
    const kit = join(work, label, 'kit');
    cpSync(installed, kit, { recursive: true });
    symlinkSync(join(app, 'node_modules'), join(work, label, 'node_modules'));
    change(kit);
    return [label, pathToFileURL(composition(kit)).href];
  });

  const invalid = { code: 'listing_evidence_invalid' }, unverified = { code: 'deployment_unqualified', details: 'node_build_unverified' };
  assert.deepEqual(pinnedClockRun(app, work, observedAt + 1, LOADER_SCRIPT, [JSON.stringify([['installed', installedComposition(app)], ...copies])]), {
    installed: { railAuthority: rail, evidence: deployment.payload },
    'rail-byte': invalid, 'rail-digest': invalid, 'steward-key': invalid, 'rail-digest-pin': invalid, 'steward-key-pin': invalid, 'rail-signature': invalid,
    'rail-pins-unset': { code: 'listing_evidence_unavailable' },
    'deployment-byte': unverified, 'deployment-digest': unverified, 'deployer-key': unverified, 'deployment-digest-pin': unverified, 'deployer-key-pin': unverified,
    'deployment-signature': unverified });
  assert.deepEqual(pinnedClockRun(app, work, observedAt + DEPLOYMENT_EVIDENCE_MAX_AGE_MS + 1, LOADER_SCRIPT, [JSON.stringify([['installed', installedComposition(app)]])]),
    { installed: unverified }, 'one millisecond past its 30-day bound the deployment record refuses');

  // Re-held by the held register preload, the shipped bin refuses at the operation guard. The copy whose rail pins are unset
  // refuses with the same line, which it could not do had it read its rail record first. Node's warning about its experimental
  // SQLite module is silenced so that stderr is the refusal line alone.
  const dataDirectory = realpathSync(mkdtempSync(join(work, 'seller-')));
  const heldOptions = kitGuardLoaderOptions(app, work, { initial: 'off', extraKits: [join(work, 'rail-pins-unset', 'kit')] });
  const publishWith = (bin) => {
    const child = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', bin, 'listing', 'publish', '--data-dir', dataDirectory], { cwd: app, encoding: 'utf8', timeout: INSTALLED_RUN_TIMEOUT_MS,
      env: { PATH: process.env.PATH, TMPDIR: work, NODE_OPTIONS: heldOptions } });
    return { status: child.status, stdout: child.stdout, stderr: child.stderr };
  };
  const guardOff = { status: 1, stdout: '', stderr: '{"code":"kit_operation_guard_off"}\n' };
  assert.deepEqual(publishWith(join(app, 'node_modules', '.bin', 'dacs-seller')), guardOff);
  assert.deepEqual(publishWith(join(work, 'rail-pins-unset', 'kit', 'bin', 'dacs-seller.mjs')), guardOff);
  assert.deepEqual(readdirSync(dataDirectory), [], 'the refused runs left the data directory empty');
});

const CLI_START_HOOKS_URL = new URL('./helpers/cli-start-hooks.mjs', import.meta.url).href;
const EVIDENCE_CODES = ['listing_evidence_unavailable', 'listing_evidence_invalid', 'deployment_unqualified'];
// The modules of an installed kit that load the packaged evidence: start, and main for listing publish.
const EVIDENCE_CALLERS = ['src/cli/start.mjs', 'src/cli/main.mjs'];

// A preload for children running the kit at `kit` (the installed package or a copy): it admits that kit's guard, and records each
// packaged evidence load its start and listing publish make in `recordFile` as `{ outcome: 'loaded', rail, evidence }` or
// `{ outcome: <code>, details }`. Returns the --import option.
function evidenceRecorderOptions(work, kit, label, recordFile) {
  const composition = JSON.stringify(pathToFileURL(join(kit, 'src', 'cli', 'seller-composition.mjs')).href);
  const standIn = `import * as real from ${composition};\nexport * from ${composition};\nimport { appendFileSync } from 'node:fs';\n`
    + `const record = (entry) => appendFileSync(${JSON.stringify(recordFile)}, JSON.stringify(entry) + '\\n');\n`
    + 'export async function readPackagedListingEvidence(options) {\n'
    + '  try { const loaded = await real.readPackagedListingEvidence(options); record({ outcome: \'loaded\', rail: loaded.railAuthority, evidence: await loaded.readDeploymentEvidence({}) }); return loaded; }\n'
    + '  catch (error) { record({ outcome: error.code, details: error.details ?? null }); throw error; }\n}\n';
  const redirects = EVIDENCE_CALLERS.map((from) => `redirectImport(${JSON.stringify({ target: '/src/cli/seller-composition.mjs', from: `${kit}/${from}`,
    replacement: `data:text/javascript,${encodeURIComponent(standIn)}` })});`);
  const preload = join(work, `register-${label}.mjs`);
  writeFileSync(preload, `import { registerKitGuardFixture } from ${JSON.stringify(KIT_GUARD_FIXTURE_URL)};\nimport { redirectImport } from ${JSON.stringify(CLI_START_HOOKS_URL)};\n`
    + `registerKitGuardFixture([${JSON.stringify(pathToFileURL(join(kit, 'src', 'kit-operation-guard.mjs')).href)}]);\n${redirects.join('\n')}\n`);
  return `--import=${pathToFileURL(preload).href}`;
}

test('from one packed install outside the checkout under a test-only child clock near signed observedAt, listing publish and start load the same packaged rail and deployment bytes through the one packaged evidence loader with its reviewed pins; missing or changed installed bytes, or a changed pin, refuse both commands before any key, lock or Listing confirmation; it runs under the unshipped guard fixture loader (`installed-package.test.mjs:68-73`) and owns the installed positive `listing publish` path', { timeout: INSTALLED_TEST_TIMEOUT_MS }, async (t) => {
  const app = preparedConsumer();
  const installed = realpathSync(join(app, 'node_modules', '@kynesyslabs', 'dacs-seller'));
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'dacs-seller-evidence-commands-')));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  // A data directory outside the checkout holding an earlier attempt's stage 1: listing publish loads the evidence before any node
  // read, and start, finding no stage 5, refuses after its evidence load without one.
  const { commandWorld, storeIntent } = await import('./helpers/listing-publish-command-world.mjs');
  const { TEST_ENROLLMENT_KEY, FIXTURE_RECEIPT_FEE_CEILINGS } = await import('./helpers/cli-start-world.mjs');
  const world = await commandWorld(t);
  writeFileSync(join(world.dataDirectory, 'seller.json'), `${JSON.stringify({ ...world.config, enrollmentAttestationKey: TEST_ENROLLMENT_KEY.trustedNode.publicKey,
    receiptFeeCeilings: { ...FIXTURE_RECEIPT_FEE_CEILINGS } }, null, 2)}\n`);
  const deployment = JSON.parse(readFileSync(join(installed, TESTNET_RECORDS, 'deployment-record.json')));
  await storeIntent(world, { presentedAt: deployment.payload.observedAt });
  const listingStages = () => readdirSync(world.dataDirectory, { recursive: true }).filter((name) => name.startsWith('listing')).sort();
  const stages = listingStages();

  // Each command from `kit`'s bin under the pinned clock: its exit, its printed refusal and its recorded evidence loads.
  const run = (label, kit, command) => {
    const recordFile = join(work, `${label}-${command.join('-')}.jsonl`);
    const child = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(kit, SELLER_BIN), ...command, '--data-dir', world.dataDirectory], { cwd: app,
      encoding: 'utf8', timeout: INSTALLED_RUN_TIMEOUT_MS, env: { PATH: process.env.PATH, TMPDIR: work, DACS_SELLER_TEST_NOW_MS: String(deployment.payload.observedAt + 1),
        NODE_OPTIONS: `--import=${PINNED_CLOCK_URL} ${evidenceRecorderOptions(work, kit, label, recordFile)}` } });
    const printed = JSON.parse(child.stderr.split('\n').filter((line) => line.startsWith('{')).at(-1) ?? 'null');
    const loads = existsSync(recordFile) ? readFileSync(recordFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
    return { status: child.status, printed, loads, lockLeft: existsSync(join(world.dataDirectory, 'seller-state.lock')) };
  };
  const commands = [['listing', 'publish'], ['start']];

  // Isolated copies of the installed package, each with one change; every one refuses both commands with the loader's own code.
  const changes = {
    'rail-missing': [(kit) => rmSync(join(kit, TESTNET_RECORDS, 'rail-record.json')), { outcome: 'listing_evidence_unavailable', details: null }],
    'deployment-byte': [(kit) => replaceOnce(join(kit, TESTNET_RECORDS, 'deployment-record.json'), deployment.signature.value, changedAt(deployment.signature.value, 10)),
      { outcome: 'deployment_unqualified', details: 'node_build_unverified' }],
    'deployer-key': [(kit) => writeFileSync(join(kit, TESTNET_RECORDS, 'deployer-public-key.json'), JSON.stringify(changedAt(TESTNET_DEPLOYER_ED25519_HEX, 0))),
      { outcome: 'deployment_unqualified', details: 'node_build_unverified' }],
    'rail-pin': [(kit) => { const pin = readFileSync(join(kit, TESTNET_RECORDS, 'rail.sha256'), 'latin1').trim(); replaceOnce(join(kit, 'src', 'cli', 'seller-composition.mjs'), `'${pin}'`, `'${changedAt(pin, 0)}'`); },
      { outcome: 'listing_evidence_invalid', details: null }],
  };
  for (const [label, [change, refusal]] of Object.entries(changes)) {
    const kit = join(work, label, 'kit');
    cpSync(installed, kit, { recursive: true });
    symlinkSync(join(app, 'node_modules'), join(work, label, 'node_modules'));
    change(kit);
    for (const command of commands) {
      const refused = run(label, kit, command);
      assert.deepEqual({ status: refused.status, code: refused.printed?.code, loads: refused.loads }, { status: 1, code: refusal.outcome, loads: [refusal] }, `${label}: ${command.join(' ')}`);
      assert.equal(refused.lockLeft, false, `${label}: ${command.join(' ')} holds no lock`);
      assert.deepEqual(listingStages(), stages, `${label}: ${command.join(' ')} confirmed and wrote no Listing stage`);
    }
  }

  // The unchanged install: both commands load the same checked-in rail record and deployment evidence, then refuse for a reason
  // that is not the evidence's.
  const rail = JSON.parse(readFileSync(join(installed, TESTNET_RECORDS, 'rail-record.json')));
  for (const command of commands) {
    const passed = run('installed', installed, command);
    assert.deepEqual(passed.loads, [{ outcome: 'loaded', rail, evidence: deployment.payload }], `${command.join(' ')} loaded the packaged records`);
    assert.equal(passed.status, 1, `${command.join(' ')} refuses later, at the unreachable test node or the missing stage 5`);
    assert.equal(EVIDENCE_CODES.includes(passed.printed?.code), false, `${command.join(' ')} got past the evidence: ${JSON.stringify(passed.printed)}`);
  }
});

test('the packed seller also ships node-chain-readers.mjs and the installed port exposes the three chain readers and options', { timeout: INSTALLED_TEST_TIMEOUT_MS }, (t) => {
  assert.ok(sellerPackFiles().includes('src/devnet-demo/node-chain-readers.mjs'), 'node-chain-readers.mjs ships');
  const app = preparedConsumer();
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'dacs-seller-chain-readers-')));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const script = `
    const { createSellerWalletSession } = await import(${JSON.stringify(installedSellerFile(app, 'src/devnet-demo/seller-wallet-session.mjs'))});
    const fetchImpl = async () => { throw new Error('TEST-offline'); };
    const options = { endpoint: 'https://rpc.example.invalid/', transportAuthority: 'TEST-node', fetchImpl,
      signer: { claim: 'TEST-claim', sign: () => new Uint8Array(64) }, loadKeyRecord: async () => new Uint8Array(1), approve: async () => true, approvalMode: 'policy',
      journalMode: 'create', publications: { demoArtifactPublication: { authority: 'TEST-authority', policy: 'TEST-policy', artifactKinds: [] } },
      participantImplementations: { entriesFor: () => [] }, sessionOf: () => null, readDeploymentEvidence: async () => { throw new Error('TEST-offline'); } };
    const port = createSellerWalletSession(options);
    const codeOf = (work) => work.then(() => null, (error) => error.code);
    const refusals = [await codeOf(port.readCommitmentReceipt({ record: {}, anchorReceipt: {} })), await codeOf(port.sessionAdmission.admit({}, {})), await codeOf(port.observePayment({}, {}))];
    let malformed = null;
    try { createSellerWalletSession({ ...options, sessionOf: 1 }); } catch (error) { malformed = error.message.includes('sessionOf') ? error.name : error.message; }
    await port.close();
    process.stdout.write(JSON.stringify({ members: Object.keys(port).filter((name) => ['sessionAdmission', 'readCommitmentReceipt', 'observePayment'].includes(name)),
      admission: Object.keys(port.sessionAdmission).length, chainIdentity: Object.hasOwn(port.readCommitmentReceipt, 'chainIdentity'), refusals, malformed }) + '\\n');`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: app, encoding: 'utf8', timeout: INSTALLED_RUN_TIMEOUT_MS,
    env: { PATH: process.env.PATH, TMPDIR: work, NODE_OPTIONS: kitGuardLoaderOptions(app, work) } });
  assert.equal(child.status, 0, `the installed chain-reader run failed\n${child.stdout}\n${child.stderr}`);
  assert.deepEqual(JSON.parse(child.stdout.trim().split('\n').at(-1)), { members: ['sessionAdmission', 'readCommitmentReceipt', 'observePayment'], admission: 6, chainIdentity: true,
    refusals: ['wallet_session_not_finalized', 'wallet_session_not_finalized', 'wallet_session_not_finalized'], malformed: 'TypeError' });
});

test('from the packed archive re-held, a key opened while off yields its claim, and its returned sign refuses kit_operation_guard_off with zero cryptographic signer calls. Its read-only role, given no current binding, signs nothing', { timeout: INSTALLED_TEST_TIMEOUT_MS }, (t) => {
  const preparedPath = process.env.DACS_SELLER_SMOKE_DIR;
  assert.ok(preparedPath, 'set DACS_SELLER_SMOKE_DIR to a directory made by npm run seller:prepare -- <dir>');
  const app = realpathSync(preparedPath);
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'dacs-seller-key-')));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const script = `
    import crypto from 'node:crypto';
    import { writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    import { syncBuiltinESMExports } from 'node:module';
    // Custody refuses Node outside ^22.22.2 || ^24.15.0; on another Node, report a supported version.
    const [major, minor, patch] = process.version.slice(1).split('.').map(Number);
    if (!((major === 22 && (minor > 22 || (minor === 22 && patch >= 2))) || (major === 24 && minor >= 15))) Object.defineProperty(process, 'version', { value: 'v22.22.2', configurable: true });
    let signs = 0;
    const realSign = crypto.sign;
    crypto.sign = (...args) => { signs += 1; return realSign(...args); };
    syncBuiltinESMExports();
    const { openSellerKey } = await import(${JSON.stringify(installedSellerFile(app, 'src/seller-key.mjs'))});
    const { KIT_OPERATION_GUARD } = await import(${JSON.stringify(installedSellerFile(app, 'src/kit-operation-guard.mjs'))});
    const seed = Buffer.alloc(32, 2);
    const privateKey = crypto.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' });
    const publicKey = crypto.createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32);
    const claim = 'did:demos:agent:' + publicKey.toString('hex');
    const dataDirectory = process.argv[1];
    const filePath = join(dataDirectory, 'seller.key');
    writeFileSync(filePath, JSON.stringify({ format: 'dacs-seller-key/v1', algorithm: 'ed25519', mnemonic: 'TEST mnemonic' }), { mode: 0o600 });
    const key = await openSellerKey({ filePath, dataDirectory, keyFormat: 'dacs-seller-key/v1', listingSeller: claim, validateMnemonic: (value) => value === 'TEST mnemonic',
      derive: async () => ({ claim, ed25519PrivateKey: new Uint8Array(Buffer.concat([seed, publicKey])), cleanup() {} }) });
    const codeOf = async (run) => { try { await run(); return null; } catch (error) { return error.code; } };
    const effect = await codeOf(() => key.sign(Buffer.from('bytes')));
    const readOnly = await codeOf(() => key.readOnlyAnswerSigner({ purpose: 'discovery', binding: undefined, local: undefined }));
    key.close();
    process.stdout.write(JSON.stringify({ claim: key.claim === claim, effect, readOnly, signs, guard: KIT_OPERATION_GUARD, nodeOptions: process.env.NODE_OPTIONS ?? null }) + '\\n');`;
  const heldOptions = kitGuardLoaderOptions(app, work, { initial: 'off' });
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, work], { cwd: app, env: { PATH: process.env.PATH, TMPDIR: work, NODE_OPTIONS: heldOptions }, encoding: 'utf8',
    timeout: INSTALLED_RUN_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 });
  assert.equal(child.status, 0, `the packed key custody run failed\n${child.stdout}\n${child.stderr}`);
  assert.deepEqual(JSON.parse(child.stdout.trim().split('\n').at(-1)), { claim: true, effect: 'kit_operation_guard_off', readOnly: 'seller_key_role_refused', signs: 0, guard: 'off', nodeOptions: heldOptions });
});

// The packed seller's src/*.mjs files, package-relative, from the prepared consumer's record of the packed archive.
function packedSourceModules(app) {
  const { sellerPack } = JSON.parse(readFileSync(join(app, 'prepared.json'), 'utf8'));
  return sellerPack.files.map((entry) => entry.path).filter((path) => path.startsWith('src/') && path.endsWith('.mjs')).sort();
}

test('every packed ./src/* package specifier of the installed seller is refused with ERR_PACKAGE_PATH_NOT_EXPORTED, while the root, package.json and PROFILE.json resolve', { timeout: INSTALLED_TEST_TIMEOUT_MS }, (t) => {
  const app = preparedConsumer();
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'dacs-seller-exports-')));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const files = packedSourceModules(app);
  assert.ok(files.includes('src/index.mjs') && files.includes('src/kit-operation-guard.mjs'), 'the packed list holds the source files');
  const answer = runInConsumer(app, work, `
    const refusals = {};
    for (const file of ${JSON.stringify(files)}) {
      refusals[file] = await import('@kynesyslabs/dacs-seller/' + file).then(() => 'imported', error => error.code);
    }
    const resolved = ['@kynesyslabs/dacs-seller', '@kynesyslabs/dacs-seller/package.json', '@kynesyslabs/dacs-seller/PROFILE.json']
      .map(specifier => import.meta.resolve(specifier).startsWith('file:'));
    console.log(JSON.stringify({ refusals, resolved }));`);
  assert.deepEqual(answer, { refusals: Object.fromEntries(files.map((file) => [file, 'ERR_PACKAGE_PATH_NOT_EXPORTED'])), resolved: [true, true, true] });
});

test('importing every packed src file of the installed seller by file URL yields no guard bypass', { timeout: INSTALLED_TEST_TIMEOUT_MS }, (t) => {
  const app = preparedConsumer();
  const { sellerPack } = JSON.parse(readFileSync(join(app, 'prepared.json'), 'utf8'));
  const packed = sellerPack.files.map((entry) => entry.path).sort();
  assert.ok(packed.includes('src/kit-operation-guard.mjs'), 'the guard ships');
  assert.deepEqual(packed.filter((path) => /fixture|loader|hook/i.test(path) && path.startsWith('test')), [], 'no loader ships');
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'dacs-seller-guard-')));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const modules = packedSourceModules(app).map((file) => [file, installedSellerFile(app, file)]);
  const script = `
    const bypasses = [];
    for (const [file, url] of ${JSON.stringify(modules)}) {
      const namespace = await import(url);
      for (const name of Object.keys(namespace)) if (/kitoperation|operationguard|fortest|bypass/i.test(name) && !file.endsWith('kit-operation-guard.mjs')) bypasses.push(file + ':' + name);
    }
    const guard = await import(${JSON.stringify(installedSellerFile(app, 'src/kit-operation-guard.mjs'))});
    process.stdout.write(JSON.stringify({ bypasses, exports: Object.keys(guard).sort(), guard: guard.KIT_OPERATION_GUARD, admitted: guard.kitOperationAdmitted(), nodeOptions: process.env.NODE_OPTIONS ?? null }) + '\\n');`;
  const env = { PATH: process.env.PATH, TMPDIR: work };
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: app, env, encoding: 'utf8', timeout: INSTALLED_RUN_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 });
  assert.equal(child.status, 0, `importing the packed modules failed\n${child.stdout}\n${child.stderr}`);
  const answer = JSON.parse(child.stdout.trim().split('\n').at(-1));
  assert.deepEqual(answer, { bypasses: [], exports: ['KIT_OPERATION_GUARD', 'KitOperationGuardError', 'assertKitOperationAdmitted', 'kitOperationAdmitted'], guard: 'testnet-tp1', admitted: true, nodeOptions: null });
});

// The start of a consumer child's script: the client's documented hold seam (its hook and double, copied beside the child) lifts
// the hold, the client is imported where the installed seller resolves it, and the client fixture's own scripted node (its source
// copied in) answers an owner bound through the installed wire.
function consumerWalletPrelude(app, endpoint = 'https://rpc.example.invalid/') {
  for (const name of ['purchase-admission-hook.mjs', 'purchase-admission-double.mjs', 'payment-evidence-approval-double.mjs']) {
    cpSync(new URL(`../../dacs-client/test/helpers/${name}`, import.meta.url), join(app, name));
  }
  cpSync(new URL('../../../test/helpers/node-transaction-answer.mjs', import.meta.url), join(app, 'node-transaction-answer.mjs'));
  const fixture = readFileSync(new URL('../../dacs-client/test/helpers/tp1-node-fixture.mjs', import.meta.url), 'utf8');
  // Two functions by name: the scripted node and the getNetworkInfo answer it calls.
  const scriptedNode = [['export function networkInfo(', '/** One answer of the public testnet node'], ['export function scriptedNode(', 'export async function world']]
    .map(([from, to]) => fixture.slice(fixture.indexOf(from), fixture.indexOf(to)).replace('export ', '')).join('\n');
  const recordedReads = readFileSync(new URL('../../dacs-client/test/helpers/tp1-node-recorded-reads.json', import.meta.url), 'utf8');
  return `import assert from 'node:assert/strict';
    import { createRequire } from 'node:module';
    import { realpathSync } from 'node:fs';
    import { pathToFileURL } from 'node:url';
    import { installPurchaseAdmissionHook, loadAdmissionDouble } from './purchase-admission-hook.mjs';
    import { nodeHistoryPage, nodeStorageAnswer, nodeTransactionAnswer } from './node-transaction-answer.mjs';
    installPurchaseAdmissionHook(); (await loadAdmissionDouble()).setPurchaseAdmission('testnet-tp1');
    const fromSeller = createRequire(realpathSync('node_modules/@kynesyslabs/dacs-seller/package.json'));
    const clientEntry = realpathSync(fromSeller.resolve('@kynesyslabs/dacs-client/node-wallet'));
    const client = await import(pathToFileURL(clientEntry).href);
    const { bindTp1Profile, TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');
    const T0 = 1793102400000, ok = response => ({ result: 200, response, require_reply: false, extra: null });
    const recordedReads = ${recordedReads};
    ${scriptedNode}
    const node = scriptedNode(), owner = client.createNodeTransportOwner({ endpoint: ${JSON.stringify(endpoint)}, transportAuthority: 'vector-authority', fetchImpl: node.fetch });
    const binding = await bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local: owner.currentLocal(), readAuthority: async scope => ({ local: scope.local,
      chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, provenance: 'TEST-installed-authority', sessionId: scope.sessionId, participants: [] }) });
    const admission = { binding, currentLocal: owner.currentLocal };
  `;
}

test('the packed seller, client and dacs-node install outside the repository and import the Node composition without test hooks', { timeout: INSTALLED_TEST_TIMEOUT_MS }, (t) => {
  const app = preparedConsumer(), work = realpathSync(mkdtempSync(join(tmpdir(), 'dacs-seller-wallet-import-')));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const { clientPack } = JSON.parse(readFileSync(join(app, 'prepared.json'), 'utf8'));
  assert.ok(clientPack.files.some((entry) => entry.path === 'src/wallet/node-wallet-session.mjs'), 'the packed client holds the Node composition');
  for (const name of ['dacs-seller', 'dacs-client', 'dacs-node']) {
    assert.ok(realpathSync(join(app, 'node_modules', '@kynesyslabs', name)).startsWith(join(app, 'node_modules') + '/'), `${name} is installed in the consumer, not linked to the repository`);
  }
  const answer = runInConsumer(app, work, `import { createRequire } from 'node:module';
    import { realpathSync } from 'node:fs';
    import { pathToFileURL } from 'node:url';
    const wallet = await import(${JSON.stringify(installedSellerFile(app, 'src/devnet-demo/seller-node-wallet.mjs'))});
    const clientEntry = realpathSync(createRequire(realpathSync('node_modules/@kynesyslabs/dacs-seller/package.json')).resolve('@kynesyslabs/dacs-client/node-wallet'));
    const client = await import(pathToFileURL(clientEntry).href);
    console.log(JSON.stringify({ factory: typeof wallet.createSellerNodeWallet, composition: typeof client.createNodeSellerComposition, clientEntry,
      hooks: process.execArgv.filter(arg => /^--(?:import|loader|experimental-loader|require)\\b/.test(arg)), nodeOptions: process.env.NODE_OPTIONS ?? null }));`);
  assert.deepEqual({ ...answer, clientEntry: relative(app, answer.clientEntry) }, { factory: 'function', composition: 'function',
    clientEntry: join('node_modules', '@kynesyslabs', 'dacs-client', 'src', 'wallet', 'node-wallet-session.mjs'), hooks: [], nodeOptions: null });
});

test('in a fresh child in the seller consumer, the client entry resolved through the kit\'s dependency graph completes the offline control, and the kit factory refuses kit_operation_guard_off before importing demosdk', { timeout: INSTALLED_TEST_TIMEOUT_MS }, (t) => {
  const app = preparedConsumer(), work = realpathSync(mkdtempSync(join(tmpdir(), 'dacs-seller-wallet-control-')));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const answer = runInConsumer(app, work, `import { registerHooks } from 'node:module';
    const loaded = [];
    registerHooks({ load(url, context, next) { loaded.push(url); return next(url, context); } });
    const demosdkModules = () => loaded.filter(url => url.includes('/@kynesyslabs/demosdk/')).length;
    ${consumerWalletPrelude(app)}
    const { createSellerNodeWallet } = await import(${JSON.stringify(installedSellerFile(app, 'src/devnet-demo/seller-node-wallet.mjs'))});
    const factory = await createSellerNodeWallet({}).then(() => 'built', error => error.code);
    const demosdkAtRefusal = demosdkModules();
    // The offline native-send control of the client's own packed test, through the client the seller resolves.
    const { generateWalletMnemonic } = await import(${JSON.stringify(installedSellerFile(app, 'src/cli/node-identity.mjs'))});
    // The durable journal commits the intent and its wallet lane together before dispatch.
    const { openDurableWalletJournal } = await import(pathToFileURL(fromSeller.resolve('@kynesyslabs/dacs-client/wallet/durable-journal')).href);
    const journal = openDurableWalletJournal({ path: process.argv[1], mode: 'create' });
    const session = await client.createNodeWalletSession({ admission, owner, journal, key: new TextEncoder().encode(await generateWalletMnemonic()), approve: async () => true,
      clock: { now: () => T0 }, stopped: async () => false, feeCeilingOs: '50000000000' });
    const from = session.wallet.getPublicAccount().address, to = '0x' + '2'.repeat(64), amount = '2500000000';
    const content = { type: 'native', from, to, amount, data: ['native', { nativeOperation: 'send', args: [to, amount] }], nonce: 1, timestamp: T0,
      transaction_fee: { network_fee: '0', rpc_fee: '0', additional_fee: '0', rpc_address: null } };
    const sent = await session.wallet.request({ method: 'sendTransaction', params: [{ content, signature: null, hash: '', status: '', blockNumber: null }] });
    await session.close(); journal.close(); owner.close();
    console.log(JSON.stringify({ factory, demosdkAtRefusal, demosdkAfterControl: demosdkModules() > 0, sent: sent.success, broadcasts: node.broadcasts.length,
      clientEntry: clientEntry.startsWith(realpathSync('node_modules') + '/') }));`, { nodeOptions: kitGuardLoaderOptions(app, work, { initial: 'off' }), args: [join(work, 'wallet.sqlite')] });
  assert.deepEqual(answer, { factory: 'kit_operation_guard_off', demosdkAtRefusal: 0, demosdkAfterControl: true, sent: true, broadcasts: 1, clientEntry: true });
});

const DEPLOYMENT_SEAM_URL = new URL('./helpers/fixture-deployment-seam.mjs', import.meta.url).href;

// Set up one installed wallet and its payment journal over a scripted node.
function paymentWalletPrelude(app, endpoint, setup = 'const readDeploymentEvidence = shippedEvidenceReader({ endpoint: admission.binding.local.endpoint, clock: { now: () => T0 } });') {
  cpSync(new URL('./helpers/shipped-build-evidence.mjs', import.meta.url), join(app, 'shipped-build-evidence.mjs'));
  return `${consumerWalletPrelude(app, endpoint)}
    const { createSellerNodeWallet } = await import(${JSON.stringify(installedSellerFile(app, 'src/devnet-demo/seller-node-wallet.mjs'))});
    const { acquireSellerStateLock } = await import(${JSON.stringify(installedSellerFile(app, 'src/devnet-demo/seller-state-lock.mjs'))});
    const { generateWalletMnemonic, deriveWalletIdentity } = await import(${JSON.stringify(installedSellerFile(app, 'src/cli/node-identity.mjs'))});
    const { createPaymentEvidenceWalletJournal } = await import('@kynesyslabs/dacs-seller');
    const { recordingApproval } = await import('./payment-evidence-approval-double.mjs');
    const { RECORDED_REVIEWED_BUILD, shippedEvidenceReader } = await import('./shipped-build-evidence.mjs');
    ${setup}
    // The serving node's signed answer to a valid confirmTx, a broadcast it applies, and its build version.
    const reply = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
    node.intercept = async row => {
      const call = row.body?.params[0];
      if (call?.message === 'getNetworkInfo') return reply(ok({ forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } }, chainId: 1,
        nodeVersion: { version: RECORDED_REVIEWED_BUILD.reportedVersion } }));
      if (call?.extra === 'confirmTx') { node.confirms.push(structuredClone(call.data)); return reply(ok({ data: { valid: true, reference_block: 1, message: 'TEST-valid', gas_operation: null,
        transaction: call.data }, signature: { type: 'ed25519', data: '0x' + '5'.repeat(128) }, rpc_public_key: { type: 'ed25519', data: '0x' + '6'.repeat(64) } })); }
      if (call?.extra === 'broadcastTx') { const tx = call.data.response.data.transaction; node.broadcasts.push(structuredClone(tx)); node.applied.set(tx.hash, structuredClone(tx)); return reply({ result: 200, response: null, require_reply: false, extra: { confirmationBlock: 2, lastBlockNumber: 1, published: true, hash: tx.hash, disposition: 'mempool' } }); }
      return undefined;
    };
    const dataDirectory = process.argv[1], mnemonic = await generateWalletMnemonic(), identity = await deriveWalletIdentity(mnemonic);
    identity.privateKey.fill(0);
    const stateLock = await acquireSellerStateLock(dataDirectory);
    const approve = Object.assign(async () => true, { confirm: async () => true, retained: recordingApproval() });
    const publications = {
      settlementPublication: { artifactKind: 'SettlementEvidence', authority: 'TEST-seller-settlement', phase: 'pay-dem', phaseIndex: 2, policy: client.DEVNET_SETTLEMENT_POLICY, railId: 'demos-native:DEM' },
      deliveryPublication: { artifactKind: 'Deliverable', authority: 'TEST-seller-delivery', phase: 'deliver-storage-program', phaseIndex: 3, policy: client.DEVNET_DELIVERY_POLICY },
      demoArtifactPublication: { authority: 'TEST-RUN-installed-wallet-0001', policy: client.DEVNET_DEMO_ARTIFACT_POLICY, artifactKinds: [...client.DEVNET_DEMO_ARTIFACT_TYPES] } };
    const wallet = await createSellerNodeWallet({ admission, owner, dataDirectory, journalMode: 'create', stateLock, signer: { claim: identity.claim },
      keyRecord: new TextEncoder().encode(JSON.stringify({ format: 'dacs-seller-key/v1', algorithm: 'ed25519', mnemonic })), approve, approvalMode: 'policy',
      clock: { now: () => T0 }, publications, stopped: async () => false, feeCeilingOs: '50000000000',
      readDeploymentEvidence });
    // The journal over the adapter's one-call members, which run inside the caller's own pass.
    const { signCreate, broadcast, readAccountNonce, readTransactionState } = wallet.paymentEvidenceAdapter;
    const journal = createPaymentEvidenceWalletJournal({ path: dataDirectory + '/seller-payment-evidence.sqlite', signCreate, broadcast, readAccountNonce, readTransactionState, now: () => T0 });
    const steps = [], codes = error => { const found = []; for (let link = error; link instanceof Error; link = link.cause) found.push(link.code); return found; };
    const evidence = label => ({ logicalAddress: 'dacs4:payment:TEST-job-' + label + ':demos-native:DEM:2', artifact: { TEST: label }, writer: 'did:demos:agent:' + wallet.address.slice(2),
      artifactKind: 'SettlementEvidence', jobId: 'TEST-job-' + label, receiptContentHash: 'e1'.repeat(32) });
    async function inPass(work, stop = false) {
      const fence = await owner.acquireConnectionFence();
      try {
        const pass = wallet.effectPass({ fence, deadline: T0 + 10000, feeCeilingOs: '50000000000',
          refreshAuthority: ({ phase }) => { steps.push('authority:' + phase); },
          finalStop: ({ phase }) => { steps.push('stop:' + phase); if (stop) throw Object.assign(new Error('TEST-stopped'), { code: 'TEST-stopped' }); },
          synchronousChecks: [({ phase }) => { steps.push('check-1:' + phase); }, ({ phase }) => { steps.push('check-2:' + phase); }],
          context: client.passContext({ operationClass: 'payment-evidence', currentAuthorization: () => true }) });
        return await wallet.runInEffectPass(pass, work);
      } finally { fence.release(); }
    }
  `;
}

function installedFixtureWrite(t, engaged) {
  const app = preparedConsumer(), work = realpathSync(mkdtempSync(join(tmpdir(), 'seller-deployment-')));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const directory = join(work, 'seller');
  mkdirSync(directory, { mode: 0o700 });
  const nodeOptions = kitGuardLoaderOptions(app, work, { deploymentSeam: engaged });
  const digest = label => createHash('sha256').update('TEST-' + label).digest('hex');
  const endpoint = 'https://127.0.0.1:8443/';
  const launch = { endpoint, authority: 'fixture', runId: digest('run').slice(0, 32), nodePublicKey: digest('node'), tlsCertificateSha256: digest('certificate') };
  const setup = `
    const expected = { ...${JSON.stringify(launch)}, chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity };
    const plain = () => expected;
    const lease = ${engaged} ? (await import(${JSON.stringify(DEPLOYMENT_SEAM_URL)})).openFixtureDeploymentAdmission({ expected, readDeploymentEvidence: plain }) : null;
    const readDeploymentEvidence = lease?.readDeploymentEvidence ?? plain;
  `;
  return runInConsumer(app, work, `${paymentWalletPrelude(app, endpoint, setup)}
    const reason = error => {
      for (let link = error; link; link = link.cause) {
        if (link.code === 'deployment_unqualified' && link.details) return { code: link.code, details: link.details };
      }
      throw error;
    };
    try {
      const { assertQualifiedDeployment } = await import(${JSON.stringify(installedSellerFile(app, 'src/devnet-demo/deployment-qualification.mjs'))});
      const direct = lease && await assertQualifiedDeployment({ ...admission, phase: 'sign', readDeploymentEvidence,
        observer: wallet.observer, source: wallet.sourceCapability, clock: { now: () => T0 } }).catch(reason);
      const write = await inPass(() => journal.anchorEvidence(evidence('fixture'))).then(result => ({ sent: result.status }), reason);
      console.log(JSON.stringify({ direct, write, confirms: node.confirms.length, broadcasts: node.broadcasts.length }));
    } finally {
      await lease?.close();
      journal.close(); await wallet.close(); owner.close(); stateLock.release();
    }`, { nodeOptions, args: [directory] });
}

// Both assertions observe the same open admission in the same child.
let engagedResult;
const engagedWrite = t => engagedResult ??= installedFixtureWrite(t, true);
const unverifiedBuild = { code: 'deployment_unqualified', details: 'node_build_unverified' };

test("in the installed consumer under the guard fixture loader with the fixture deployment seam engaged, a wallet given an admitted six-key fixture reader qualifies the node and one payment-evidence write is confirmed and broadcast once", { timeout: INSTALLED_TEST_TIMEOUT_MS }, (t) => {
  const { write, confirms, broadcasts } = engagedWrite(t);
  assert.deepEqual({ write, confirms, broadcasts }, { write: { sent: 'submitted' }, confirms: 1, broadcasts: 1 });
});

test("in the installed consumer under the guard fixture loader alone, the same six-key fixture evidence is refused deployment_unqualified node_build_unverified at the first write, with nothing confirmed or broadcast", { timeout: INSTALLED_TEST_TIMEOUT_MS }, (t) => {
  const { write, confirms, broadcasts } = installedFixtureWrite(t, false);
  assert.deepEqual({ write, confirms, broadcasts }, { write: unverifiedBuild, confirms: 0, broadcasts: 0 });
});

test("in the installed consumer with the fixture deployment seam engaged and an admission open, the installed assertQualifiedDeployment called directly refuses the admitted six-key evidence node_build_unverified", { timeout: INSTALLED_TEST_TIMEOUT_MS }, (t) => {
  assert.deepEqual(engagedWrite(t).direct, unverifiedBuild);
});

test('in the installed consumer, through the documented test seams, a payment-evidence signCreate inside a pass made with composition.effectPass reaches the inner gate through public entries only: the pass\'s fresh authority callback, stop check and each synchronous check run in order and the inner signature once; a stopped pass signs 0; no pass refuses effect_pass_required', { timeout: INSTALLED_TEST_TIMEOUT_MS }, (t) => {
  const app = preparedConsumer(), work = realpathSync(mkdtempSync(join(tmpdir(), 'dacs-seller-wallet-pass-')));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const dataDirectory = join(work, 'seller'), loaderOptions = kitGuardLoaderOptions(app, work);
  mkdirSync(dataDirectory);
  chmodSync(dataDirectory, 0o700);
  const answer = runInConsumer(app, work, `${paymentWalletPrelude(app)}
    const sent = await inPass(() => journal.anchorEvidence(evidence('a')));
    const passed = steps.splice(0);
    const stopped = await inPass(() => journal.anchorEvidence(evidence('b')), true).then(() => [], codes);
    const stoppedSteps = steps.splice(0);
    const unpassed = await journal.anchorEvidence(evidence('c')).then(() => [], codes);
    const kept = await Promise.all(['a', 'b', 'c'].map(label => journal.readSignedProjection({ logicalAddress: evidence(label).logicalAddress })));
    journal.close(); await wallet.close(); owner.close(); stateLock.release();
    console.log(JSON.stringify({ sent: sent.status, signPhase: passed.filter(step => step.endsWith(':sign')), stopped: stopped.includes('TEST-stopped'), stoppedSteps,
      unpassed: unpassed.includes('effect_pass_required'), kept: kept.map(row => row !== null), confirms: node.confirms.length, broadcasts: node.broadcasts.length,
      nodeOptions: process.env.NODE_OPTIONS ?? null }));`, { nodeOptions: loaderOptions, args: [dataDirectory] });
  // The key-call journal write separates two synchronous checks of the same signing pass.
  const checks = ['check-1:sign', 'check-2:sign'];
  assert.deepEqual(answer, { sent: 'submitted', signPhase: ['authority:sign', 'stop:sign', ...checks, ...checks], stopped: true, stoppedSteps: ['authority:sign', 'stop:sign'],
    unpassed: true, kept: [true, false, false], confirms: 1, broadcasts: 1, nodeOptions: loaderOptions });
});
