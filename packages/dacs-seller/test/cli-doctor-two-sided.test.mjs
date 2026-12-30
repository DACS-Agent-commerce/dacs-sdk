// `dacs-seller doctor`, the read-only preflight: each check's own result, the order of checks, which checks stop which, and
// that doctor signs, writes, locks and creates nothing. The node is a scripted TP-1 node answering the process fetch behind
// the no-network trap; certificates and keys are made at test time.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { DACS_SELLER_HTTP_PATHS as PATHS, TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { identityDouble, mnemonicFor } from './helpers/init-identity-fixture.mjs';
import { CEILING_OS, RECORD_ENDPOINT, RECORD_NOW_MS, countingSignatures, doctorNode, doctorWorld, makeCertificate, makePrivateKey, nodeAnswer, runDoctorWith } from './helpers/doctor-world.mjs';
import { openLiveStore, storeJob } from './helpers/doctor-store-world.mjs';
import { LISTING_ID, RPC_URL, SELLER_SEED, scriptedNode, signedListing, writeConfig } from './helpers/listing-publish-world.mjs';
import { privateModule } from './helpers/private-module.mjs';
import { DEPLOYMENT_OBSERVED_AT } from './helpers/recorded-testnet-node.mjs';
import { buyer, seller } from './helpers/protocol-fixture.mjs';

const { CERT_RENEWAL_MARGIN_DAYS, doctorExitCode, keyFailure, renderDoctorReport, runDoctor } = await import('../src/cli/doctor.mjs');
const { readAdmissionCleanupReport, readSellerCapacityReport } = await import('../src/cli/doctor-reports.mjs');
const { createOperationSuspensions } = await import('../src/dacs/operation-suspension.mjs');
const { SellerKeyError } = await import('../src/seller-key.mjs');
const { runtimeSupported } = await import('../src/seller-runtime.mjs');
const { contentHash } = await import('@kynesyslabs/dacs');
const { publishListingStage } = await import('../src/cli/listing-publication-record.mjs');
const { resolveServiceReportSize } = await import('../src/cli/service-producer.mjs');
const { signedListingValid } = await import('../src/devnet-demo/listing.mjs');
const { logicalListingAddress } = await import('../src/dacs/listing.mjs');
const { createPassiveListingReader } = await import('../src/devnet-demo/passive-listing-reader.mjs');
const { runRunner, runnerWorld } = await import('./helpers/doctor-runner-world.mjs');
const DOCTOR_SOURCE = new URL('../src/cli/doctor.mjs', import.meta.url);
const SUSPENSION_IMPORT = "import { suspensionState } from '../dacs/operation-suspension.mjs';";
// runDoctor from a copy of doctor.mjs whose suspension read answers globalThis.TEST_SUSPENSION_ITEMS, the producer's items as given.
const { runDoctor: runDoctorOverItems } = await privateModule(DOCTOR_SOURCE, [], (source) => {
  assert.ok(source.includes(SUSPENSION_IMPORT), 'doctor reads suspensions through the one producer');
  return source.replace(SUSPENSION_IMPORT, 'const suspensionState = async () => globalThis.TEST_SUSPENSION_ITEMS;');
});

const PACKAGE_DIRECTORY = fileURLToPath(new URL('../', import.meta.url));
const BIN = join(PACKAGE_DIRECTORY, 'bin', 'dacs-seller.mjs');
const NODE_PRELOAD = new URL('./helpers/doctor-node-preload.mjs', import.meta.url).href;
const GUARD_FIXTURE = new URL('./helpers/kit-guard-fixture.mjs', import.meta.url).href;
const GUARD_HELD_FIXTURE = new URL('./helpers/kit-guard-fixture-held.mjs', import.meta.url).href;
const REFUSED_LOADER = new URL('./helpers/doctor-refused-approval-loader.mjs', import.meta.url).href;
const CHAIN = TP1_APPROVED_IDENTITY_RECORD.chainIdentity;
const DAY_MS = 86_400_000;
const AUTHORITY_REPLY_MAX_BYTES = 4 * 1024 * 1024;
const BALANCE_REPLY_MAX_BYTES = 65_536;
const TLS_FILE_MAX_BYTES = 65_536;
const PREFLIGHT = ['config', 'profile', 'data-directory', 'seller-key', 'operation-guard', 'kill', 'runtime', 'node-pin', 'node-qualification', 'balance', 'tls',
  'listing', 'readiness', 'wallet-journals', 'served-certificate', 'signed-discovery'];
const NODE_CHECKS = ['node-pin', 'node-qualification', 'balance'];
const IDENTITY = identityDouble(SELLER_SEED);
const SECRET_TEXT = /PRIVATE KEY|BEGIN CERTIFICATE|mnemonic|TEST mnemonic seed/;

// A check as one comparable string: `STATUS`, `STATUS code` or `STATUS code{detail}`.
const shown = (check) => [check.status, check.code].filter(Boolean).join(' ') + (check.detail === undefined ? '' : `{${check.detail}}`);
const doctor = (world, options = {}) => runDoctorWith({ dataDirectory: world.dataDirectory, identity: IDENTITY, runDoctor, ...options });
const reply = (text) => new Response(text, { headers: { 'content-type': 'application/json' } });
// A wrong chain: block zero and block one name another genesis.
const otherChain = ({ call }) => nodeAnswer(call.data.blockNumber === 0 ? { number: 0, status: 'confirmed', hash: 'e'.repeat(64), content: {} }
  : { number: call.data.blockNumber, status: 'confirmed', hash: 'b'.repeat(64), content: { previousHash: 'e'.repeat(64) } });
// The genuine identity block with an extra list of `entries` items in its content.
const longList = (entries) => ({ call }) => nodeAnswer(call.data.blockNumber === 0 ? { number: 0, status: 'confirmed', hash: CHAIN, content: { list: Array.from({ length: entries }, (_, i) => i) } }
  : { number: call.data.blockNumber, status: 'confirmed', hash: 'b'.repeat(64), content: { previousHash: CHAIN, list: Array.from({ length: entries }, (_, i) => i) } });
const timedOut = () => { throw new DOMException('TEST read timed out', 'TimeoutError'); };
// Answers `fault` for getBlockByNumber reads after the first `after` ones, which the pin's observation makes.
const afterReads = (after, fault) => {
  let seen = 0;
  return (input) => (seen++ < after ? undefined : fault(input));
};
// The identity reads the pin's first observation makes before the binding reads.
const OBSERVATION_READS = 1;

// The sorted entries under `root` with type, mode, size, mtime and content digest of each; used to prove nothing changed.
function treeState(root) {
  const entries = [];
  const visit = (path) => {
    let stats;
    try { stats = lstatSync(path); } catch { entries.push(`${path} absent`); return; }
    const content = stats.isFile() ? crypto.createHash('sha256').update(readFileSync(path)).digest('hex') : '';
    entries.push(`${path} ${stats.mode} ${stats.size} ${stats.mtimeMs} ${content}`);
    if (stats.isDirectory()) for (const name of readdirSync(path).sort()) visit(join(path, name));
  };
  visit(root);
  return entries;
}

// Runs the packed-layout bin in a child: `doctor --data-dir <dataDirectory>`, with the scripted node preloaded and, when
// `guard` is true, the guard fixture too.
function runCli(dataDirectory, { guard = false, held = false } = {}) {
  const imports = [...(guard ? [GUARD_FIXTURE] : []), ...(held ? [GUARD_HELD_FIXTURE] : []), NODE_PRELOAD].map((url) => `--import=${url}`).join(' ');
  return spawnSync(process.execPath, [BIN, 'doctor', '--data-dir', dataDirectory], { encoding: 'utf8', env: { PATH: process.env.PATH, NODE_OPTIONS: imports } });
}

// A tls-mode world: a certificate for the public origin's host and its key, in a private directory beside the data directory.
async function tlsWorld(t, certificate = {}) {
  const world = await doctorWorld(t);
  const tlsDirectory = join(world.parent, 'tls');
  mkdirSync(tlsDirectory, { mode: 0o700 });
  const files = makeCertificate(tlsDirectory, certificate);
  const config = { ...world.config, listener: { mode: 'tls', host: '0.0.0.0', port: 8443, ...files } };
  writeFileSync(join(world.dataDirectory, 'seller.json'), JSON.stringify(config));
  return { ...world, config, tlsDirectory, ...files, validTo: Date.parse(new crypto.X509Certificate(readFileSync(files.certificatePath)).validTo) };
}

test('doctor refuses the r2 fixture endpoint against reviewed signed evidence as node_build_unverified and exits 1', async (t) => {
  const world = await doctorWorld(t);
  const run = await doctor(world, { nowMs: RECORD_NOW_MS });
  assert.deepEqual(run.context.checks.map((check) => check.name), PREFLIGHT);
  const runtime = runtimeSupported(process.version) ? 'PASS' : 'FAIL runtime_unsupported';
  assert.deepEqual(run.context.checks.map(shown), ['PASS', 'PASS profile_candidate', 'PASS', 'PASS', 'PASS', 'PASS', runtime, 'PASS tp1_pin_ok', 'FAIL node_build_unverified', 'PASS',
    'NOT-APPLICABLE-YET served certificate checked by doctor --running', 'NOT-APPLICABLE-YET listing_unpublished', 'NOT-APPLICABLE-YET store_not_initialized',
    runtimeSupported(process.version) ? 'NOT-APPLICABLE-YET journals_not_initialized' : 'NOT-RUN runtime_unsupported',
    'NOT-APPLICABLE-YET running_check', 'NOT-APPLICABLE-YET running_check']);
  assert.equal(run.passed, false);
  assert.equal(doctorExitCode(run.passed), 1);
  assert.equal(run.context.sellerClaim, (await IDENTITY.deriveWalletIdentity(mnemonicFor(SELLER_SEED))).claim);
  assert.equal(run.context.binding.profile.chainIdentity, CHAIN);
  assert.deepEqual(run.trapped, [], 'no connection left the scripted node');
  assert.match(run.output, /^config: PASS\n/);
  assert.match(run.output, /\nnode-qualification: FAIL node_build_unverified\n/);
  assert.match(run.output, /\ndoctor: failed\n$/);
});

test('doctor projects unverified, drift and timeout qualification failures distinctly, and refuses missing, tampered and oversized packaged records', async (t) => {
  const cases = {
    'another endpoint than the evidence': [{}, {}, 'FAIL node_build_unverified'],
    'another node version': [{ rpcUrl: RECORD_ENDPOINT }, { version: '0.0.0-other' }, 'FAIL node_build_drift'],
    'node build read timeout': [{ rpcUrl: RECORD_ENDPOINT }, { faults: { getNetworkInfo: timedOut } }, 'FAIL node_build_timeout'],
    'node build read unavailable': [{ rpcUrl: RECORD_ENDPOINT }, { faults: { getNetworkInfo: () => { throw new TypeError('TEST fetch failed'); } } }, 'FAIL node_build_unavailable'],
    'the reviewed endpoint and build': [{ rpcUrl: RECORD_ENDPOINT }, {}, 'PASS'],
  };
  for (const [name, [patch, answers, expected]] of Object.entries(cases)) {
    await t.test(name, async (t) => {
      const world = await doctorWorld(t, patch);
      const run = await doctor(world, { node: doctorNode(answers), nowMs: RECORD_NOW_MS });
      assert.equal(shown(run.check('node-qualification')), expected);
    });
  }
  for (const [name, daysLeft, expected, evidence] of [['eight days before the record ends', 8, 'PASS', undefined],
    ['seven days before the record ends', 7, 'PASS deployment_record_near_expiry', { daysLeft: 7 }], ['on the record\'s last day', 0, 'PASS deployment_record_near_expiry', { daysLeft: 0 }]]) {
    await t.test(name, async (t) => {
      const run = await doctor(await doctorWorld(t, { rpcUrl: RECORD_ENDPOINT }), { nowMs: DEPLOYMENT_OBSERVED_AT + (30 - daysLeft) * 86_400_000 });
      const check = run.check('node-qualification');
      assert.deepEqual([shown(check), check.evidence], [expected, evidence]);
    });
  }
  // A copy of the package's source and records whose node_modules links every dependency the checkout resolves (the package's
  // own first, then the workspace's), so only the packaged record files the case changes differ.
  const copied = (t) => {
    const copy = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-doctor-package-')));
    t.after(() => rmSync(copy, { recursive: true, force: true }));
    for (const name of ['src', 'vectors', 'package.json', 'PROFILE.json']) cpSync(join(PACKAGE_DIRECTORY, name), join(copy, name), { recursive: true });
    const linked = new Set();
    const local = join(PACKAGE_DIRECTORY, 'node_modules');
    const workspace = join(PACKAGE_DIRECTORY, '..', '..', 'node_modules');
    for (const modules of existsSync(local) ? [local, workspace] : [workspace]) {
      for (const scope of readdirSync(modules)) {
        const names = scope.startsWith('@') ? readdirSync(join(modules, scope)).map((name) => join(scope, name)) : [scope];
        for (const name of names.filter((entry) => !linked.has(entry) && !entry.startsWith('.'))) {
          mkdirSync(dirname(join(copy, 'node_modules', name)), { recursive: true });
          symlinkSync(join(modules, name), join(copy, 'node_modules', name));
          linked.add(name);
        }
      }
    }
    return { copy, record: join(copy, 'vectors', 'testnet-records', 'deployment-record.json') };
  };
  const records = {
    'missing record': [({ record }) => unlinkSync(record), 'FAIL node_build_unavailable'],
    'tampered record': [({ record }) => writeFileSync(record, readFileSync(record, 'utf8').replace('"dirty":true', '"dirty":false')), 'FAIL node_build_unverified'],
    'oversized record': [({ record }) => writeFileSync(record, ' '.repeat(AUTHORITY_REPLY_MAX_BYTES + 1)), 'FAIL node_build_unverified'],
  };
  for (const [name, [change, expected]] of Object.entries(records)) {
    await t.test(name, async (t) => {
      const packageCopy = copied(t);
      change(packageCopy);
      const copiedDoctor = await import(join(packageCopy.copy, 'src', 'cli', 'doctor.mjs'));
      const world = await doctorWorld(t, { rpcUrl: RECORD_ENDPOINT });
      const run = await runDoctorWith({ dataDirectory: world.dataDirectory, identity: IDENTITY, runDoctor: copiedDoctor.runDoctor, nowMs: RECORD_NOW_MS });
      assert.equal(shown(run.check('node-qualification')), expected);
    });
  }
});

test('doctor shows a refused seller.json key only as visible text, so the key cannot add a line to the report', async (t) => {
  const world = await doctorWorld(t);
  writeFileSync(join(world.dataDirectory, 'seller.json'), JSON.stringify({ ...world.config, 'extra\nseller-key: PASS': 1 }));
  const run = await doctor(world, { identity: undefined });
  assert.equal(shown(run.check('config')), 'FAIL seller_config_invalid{$}');
  assert.doesNotMatch(run.output, /extra/);
  assert.equal(run.output.split('\n').filter((line) => line.startsWith('seller-key: ')).length, 1);
  assert.match(run.output, /\nseller-key: FAIL seller_identity_unavailable\n/);
});

const withoutKeys = (config, keys) => Object.fromEntries(Object.entries(config).filter(([key]) => !keys.includes(key)));

// The store tests run at RECORD_NOW_MS; rows are admitted ADMISSION_AGE_MS before it.
const ADMISSION_AGE_MS = 5_000;
const DEFAULT_MAX_RECORDS = 10_000;
const MAX_REPORT_BYTES = 65_536;
const REAL_NOW = Date.now;
const storeClock = () => ({ now: RECORD_NOW_MS - ADMISSION_AGE_MS });
const STORED_TEXT = /TEST stored|seller_stopped/;

// A doctor world whose transport store a first start made; `build(live)` writes its rows before the store closes.
async function storeWorld(t, build = () => {}, { patch = {}, reconciled = true } = {}) {
  const world = await doctorWorld(t, patch);
  const live = openLiveStore(world.dataDirectory, { clock: storeClock(), maxRecords: patch.maxRecords ?? DEFAULT_MAX_RECORDS, reconciled });
  try { build(live); } finally { live.close(); }
  return { ...world, store: join(world.dataDirectory, 'transport', 'transport.sqlite') };
}

// A live allocation of job `index`, admitted ADMISSION_AGE_MS before the doctor's clock; returns its snapshot.
const admittedAllocation = (live, index) => { live.admit(storeJob(index)); return live.allocate(storeJob(index)); };
const readinessAt = (world, options = {}) => doctor(world, { nowMs: RECORD_NOW_MS, ...options });
const itemLines = (output, kind) => output.split('\n').filter((line) => line.startsWith(`  item: kind=${kind}`));
// A suspension item as the producer gives it; `patch` replaces members.
const suspensionItem = (patch = {}) => ({ operationId: 'TEST-operation', state: 'suspended', cause: 'seller_stopped', boundary: 'EB1', observedAt: 1, acknowledged: true, problem: null, ...patch });

// Runs the copied doctor with the suspension producer answering `items`.
async function doctorOverItems(world, items) {
  globalThis.TEST_SUSPENSION_ITEMS = items;
  try { return await runDoctorWith({ dataDirectory: world.dataDirectory, identity: IDENTITY, runDoctor: runDoctorOverItems, nowMs: RECORD_NOW_MS }); } finally {
    delete globalThis.TEST_SUSPENSION_ITEMS;
  }
}

test('doctor and live capacityReport agree on used and allotted at one clock across retention and open-slot changes, and source assertions pin shared retention, cleanup and slot wiring', async (t) => {
  const world = await doctorWorld(t);
  const clock = { now: RECORD_NOW_MS };
  const live = openLiveStore(world.dataDirectory, { clock, maxRecords: DEFAULT_MAX_RECORDS });
  t.after(() => live.close());
  live.admit(storeJob(1));
  const held = live.allocate(storeJob(1));
  live.charge(storeJob(1), PATHS.proposals, 3, { allocationId: held.allocationId });
  live.charge(storeJob(2), PATHS.proposals, 2, { state: 'refused' });
  const agreed = () => {
    const { used, allotted } = live.capacity.capacityReport();
    Date.now = () => clock.now;
    let report;
    try { report = readSellerCapacityReport(world.dataDirectory, { maxRecords: DEFAULT_MAX_RECORDS }); } finally { Date.now = REAL_NOW; }
    assert.deepEqual({ used: report.used, allotted: report.allotted }, { used, allotted });
    return { used, allotted };
  };
  const first = agreed();
  assert.deepEqual(first, { used: 5, allotted: 68 - 3 });
  clock.now += 60_001;
  const expired = agreed();
  assert.ok(expired.used < first.used, 'the expired refused and repeat rows stopped counting');
  live.admit(storeJob(3));
  live.allocate(storeJob(3));
  const opened = agreed();
  assert.equal(opened.allotted, expired.allotted + 68, 'the new allocation opened its slots');

  for (const [maxRecords, expected] of [[opened.used + opened.allotted, 'PASS'], [opened.used + opened.allotted - 1, 'FAIL capacity_accounting_mismatch']]) {
    writeFileSync(join(world.dataDirectory, 'seller.json'), JSON.stringify({ ...world.config, maxRecords }));
    const run = await doctor(world, { nowMs: clock.now });
    assert.equal(shown(run.check('readiness')), expected, `parsed maxRecords ${maxRecords}`);
    assert.deepEqual({ used: run.check('readiness').evidence.used, allotted: run.check('readiness').evidence.allotted }, opened);
  }

  const cleanupCases = { 'plain intent': [{ state: 'intent', cleanup: { holdCall: 'none' } }, false], compensating: [{ state: 'compensating' }, true],
    'pending release': [{ state: 'settled', cleanup: { releasePending: true } }, true], 'pending policy call': [{ state: 'intent', cleanup: { holdCall: 'pending' } }, true],
    'recorded cause': [{ cleanup: { cause: { code: 'TEST-code' } } }, true] };
  for (const [name, [row, pending]] of Object.entries(cleanupCases)) {
    live.admit(storeJob(9), row);
    assert.equal(live.admission.cleanupPending(), pending, name);
    assert.equal(readAdmissionCleanupReport(world.dataDirectory).cleanupPending, pending, name);
    live.db.prepare('DELETE FROM kit_context_admissions WHERE jobId = ?').run(storeJob(9));
  }

  const source = (file) => readFileSync(join(PACKAGE_DIRECTORY, 'src', file), 'utf8');
  const auth = source('dacs/seller-transport-auth.mjs');
  assert.match(auth, /\nexport function retainedReservationRead\(\{ nonceWindowMs, nowMs \}\)/);
  assert.match(auth, /const retainedReservationCount = \(time\) => \{\n\s+const \{ where, cutoff \} = retainedReservationRead\(\{ nonceWindowMs, nowMs: time \}\);/);
  const schema = source('dacs/seller-transport-schema.mjs');
  assert.match(auth, /import \{[^}]*\bRETIRABLE_RESERVATION\b[^}]*\} from '\.\/seller-transport-schema\.mjs';/);
  assert.ok(auth.includes('NOT (${RETIRABLE_RESERVATION})'));
  assert.equal((auth + schema).split('w.key < kit_reservations.key').length, 2, 'one copy of the retention rule');
  const admission = source('dacs/seller-admission-transaction.mjs');
  assert.match(admission, /\nexport const admissionCleanupRead = \(\) => /);
  assert.match(admission, /function cleanupPending\(\) \{\n\s+return db\.prepare\(`[^`]*WHERE \$\{admissionCleanupRead\(\)\}`\)/);
  assert.equal(admission.split("state = 'compensating' OR").length, 2, 'one copy of the cleanup rule');
  const capacity = source('dacs/seller-purchase-capacity.mjs');
  assert.match(capacity, /\nexport const SLOT_UNITS = 17;/);
  assert.match(capacity, /\nexport const unspent = \(slot\) => /);
  assert.match(capacity, /function totals\(\) \{\n[^\n]*\n[^\n]*unspent\(slot\)/);
  assert.equal(capacity.split('SLOT_UNITS = ').length, 2, 'one slot size');
  const host = source('host.mjs');
  assert.match(host, /\nimport \{ JOURNAL_ACCOUNTING_FILE \} from '\.\/dacs\/journal-accounting-file\.mjs';/);
  assert.match(host, /JOURNAL_ACCOUNTING_FILE\.test\(entry\.name\)/);
  assert.equal(host.includes('/^[ko]-/'), false, 'no second copy of the journal name rule');
  const reports = source('cli/doctor-reports.mjs');
  for (const name of ['retainedReservationRead', 'admissionCleanupRead', 'SLOT_UNITS', 'unspent', 'JOURNAL_ACCOUNTING_FILE']) assert.match(reports, new RegExp(`\\b${name}\\b[^\\n]*\\n[\\s\\S]*\\b${name}\\(?`), `doctor reports use ${name}`);
});

// Runs doctor without its running checks over `world` (a runner world), check 11 reading the world's scripted Listing node.
const listingRun = (world) => runRunner(world, { running: false, dependencies: { listingFetchImpl: world.listingNode.fetch } });
const listingShown = async (world) => shown((await listingRun(world)).check('listing'));
// A Listing whose component signature is missing, malformed, by another signer or invalid, each a change of a signed copy.
const UNSIGNED_VARIANTS = {
  missing: (listing) => { delete listing.signature; },
  malformed: (listing) => { listing.signature = { algorithm: 'ed25519', signer: seller.claim, value: 'TEST-not-a-signature' }; },
  'another signer': (listing) => {
    const { signature, ...draft } = listing;
    listing.signature = { ...signature, signer: buyer.claim, value: buyer.signBytes(Buffer.from(`dacs-listing:v1:${contentHash(draft)}`)).toString('base64url') };
  },
  invalid: (listing) => { listing.signature = { ...listing.signature, value: seller.signBytes(Buffer.from('TEST other bytes')).toString('base64url') }; },
};

test('doctor sizes a text module that writes the seller\'s identity into its report by the identity of the published Listing, with and without a session nonce', async (t) => {
  const { parent, config } = await runnerWorld(t), modulePath = join(parent, 'doctor-identity.mjs'), service = { kind: 'text-module', modulePath };
  writeFileSync(modulePath, 'export default ({ listing }) => JSON.stringify(listing.seller.identity);\n');
  for (const sessionNonce of [undefined, 'ab'.repeat(32)]) {
    const { identity } = signedListing(config, { sessionNonce }).listing.seller;
    const expectedSizeBytes = await resolveServiceReportSize({ ...config, service }, seller.claim, 1, { identity });
    const world = await runnerWorld(t, { listing: { sessionNonce, alter(draft) { draft.offering.deliverable.expectedSizeBytes = expectedSizeBytes; } } });
    writeConfig(world.dataDirectory, { ...world.config, service });
    assert.equal(await listingShown(world), 'PASS', `session nonce: ${sessionNonce}`);
  }
});
