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
    assert.equal(lines.length, 18, 'sixteen checks, the verdict and the final newline');
    assert.equal(lines[6], runtimeLine);
    assert.equal(lines[13], 'wallet-journals: NOT-RUN config_unavailable');
    assert.equal(lines[16], 'doctor: failed');
    assert.deepEqual(readdirSync(work).sort(), ['node-20-19.mjs'], 'no data directory, store or lock was created');
  }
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

// The packed seller's src/*.mjs files, package-relative, from the prepared consumer's record of the packed archive.
function packedSourceModules(app) {
  const { sellerPack } = JSON.parse(readFileSync(join(app, 'prepared.json'), 'utf8'));
  return sellerPack.files.map((entry) => entry.path).filter((path) => path.startsWith('src/') && path.endsWith('.mjs')).sort();
}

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
