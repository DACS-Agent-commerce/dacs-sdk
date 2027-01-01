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
const PREFLIGHT = ['config', 'data-directory', 'seller-key', 'operation-guard', 'kill', 'runtime', 'node-pin', 'node-qualification', 'balance', 'tls',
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
  assert.deepEqual(run.context.checks.map(shown), ['PASS', 'PASS', 'PASS', 'PASS', 'PASS', runtime, 'PASS tp1_pin_ok', 'FAIL node_build_unverified', 'PASS',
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

test('doctor passes every preflight check against the reviewed endpoint and build, reports running-only checks as not yet applicable, and exits 0', async (t) => {
  const world = await doctorWorld(t, { rpcUrl: RECORD_ENDPOINT });
  const run = await doctor(world, { nowMs: RECORD_NOW_MS });
  assert.equal(run.check('node-qualification').status, 'PASS');
  assert.equal(run.check('balance').status, 'PASS');
  assert.equal(run.passed, runtimeSupported(process.version));
  if (run.passed) assert.equal(doctorExitCode(run.passed), 0);
  assert.ok(run.context.checks.filter((check) => check.status === 'NOT-APPLICABLE-YET').every((check) => ['tls', 'listing', 'readiness', 'wallet-journals', 'served-certificate', 'signed-discovery'].includes(check.name)));
});

test('doctor reports the operation guard off as a failed check and exits 1', async (t) => {
  const world = await doctorWorld(t);
  const child = runCli(world.dataDirectory, { held: true });
  assert.equal(child.status, 1, child.stderr);
  assert.match(child.stdout, /\noperation-guard: FAIL kit_operation_guard_off\n/);
  assert.match(child.stdout, /\nkill: PASS\n/, 'the other checks still run');
  assert.match(child.stdout, /\ndoctor: failed\n$/);
  assert.doesNotMatch(child.stderr, /^\{/m, 'no second error line');
  const guarded = runCli(world.dataDirectory, { guard: true });
  assert.match(guarded.stdout, /\noperation-guard: PASS\n/);
});

test('doctor renders all-pass and not-yet-applicable checks as exit zero, and fail or not-run checks as exit one', () => {
  const rendered = (checks) => {
    let output = '';
    const passed = renderDoctorReport(checks, { write: (text) => { output += text; } });
    return { passed, output, exit: doctorExitCode(passed) };
  };
  const good = [{ name: 'config', status: 'PASS' }, { name: 'runtime', status: 'PASS', evidence: { start: true, listingPublish: true } },
    { name: 'tls', status: 'NOT-APPLICABLE-YET', code: 'served_certificate_checked_when_running' }];
  assert.deepEqual(rendered(good), { passed: true, exit: 0,
    output: 'config: PASS\nruntime: PASS start=true listingPublish=true\ntls: NOT-APPLICABLE-YET served_certificate_checked_when_running\ndoctor: passed\n' });
  assert.deepEqual(rendered([...good, { name: 'kill', status: 'FAIL', code: 'kill_present', detail: 'kill-present' }]).exit, 1);
  assert.deepEqual(rendered([...good, { name: 'balance', status: 'NOT-RUN', code: 'pin_failed' }]).exit, 1);
  assert.match(rendered([{ name: 'kill', status: 'FAIL', code: 'kill_present', detail: 'kill-present' }]).output, /^kill: FAIL kill_present\{kill-present\}\n/);
  for (const passed of [false, undefined, 'true', 1]) assert.equal(doctorExitCode(passed), 1, String(passed));
});

test('doctor gives distinct pin results through same-owner observation and production binding: r2, wrong chain, synthetic refused record, unreachable, malformed reply, typed early timeout and oversized reply', async (t) => {
  const cases = {
    'r2': [{}, 'PASS tp1_pin_ok'],
    'wrong chain': [{ getBlockByNumber: otherChain }, 'FAIL tp1_wrong_chain'],
    'unreachable': [{ getBlockByNumber: () => { throw new TypeError('TEST fetch failed'); } }, 'FAIL tp1_node_unreachable'],
    'malformed reply': [{ getBlockByNumber: () => reply('{not json') }, 'FAIL tp1_node_malformed'],
    'typed early timeout': [{ getBlockByNumber: timedOut }, 'FAIL tp1_node_timeout'],
    'oversized reply': [{ getBlockByNumber: () => reply('x'.repeat(AUTHORITY_REPLY_MAX_BYTES + 1)) }, 'FAIL tp1_node_oversized'],
  };
  for (const [name, [faults, expected]] of Object.entries(cases)) {
    await t.test(name, async (t) => {
      const world = await doctorWorld(t);
      const run = await doctor(world, { node: doctorNode({ faults }) });
      assert.equal(shown(run.check('node-pin')), expected);
      assert.equal(run.context.binding === null, expected !== 'PASS tp1_pin_ok');
    });
  }
  await t.test('synthetic refused record', async (t) => {
    const world = await doctorWorld(t);
    const script = `const { runDoctor } = await import(${JSON.stringify(new URL('../src/cli/doctor.mjs', import.meta.url).href)});
      const { identityDouble } = await import(${JSON.stringify(new URL('./helpers/init-identity-fixture.mjs', import.meta.url).href)});
      const { context } = await runDoctor({ dataDirectory: process.argv[1], identity: identityDouble(${SELLER_SEED}), stdout: { write() {} } });
      process.stdout.write(JSON.stringify(context.checks.find((check) => check.name === 'node-pin')));`;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, world.dataDirectory], { encoding: 'utf8',
      env: { PATH: process.env.PATH, DACS_DOCTOR_REFUSED_CHAIN: CHAIN, NODE_OPTIONS: [REFUSED_LOADER, NODE_PRELOAD].map((url) => `--import=${url}`).join(' ') } });
    assert.equal(child.status, 0, child.stderr);
    assert.equal(shown(JSON.parse(child.stdout)), 'FAIL tp1_refused_chain');
  });
});

test('after a failed key or pin doctor makes no later node read and marks dependent checks not run', async (t) => {
  const keyless = await doctorWorld(t);
  unlinkSync(join(keyless.dataDirectory, 'seller-key.json'));
  const node = doctorNode();
  const run = await doctor(keyless, { node });
  assert.deepEqual(NODE_CHECKS.map((name) => shown(run.check(name))), NODE_CHECKS.map(() => 'NOT-RUN seller_key_unavailable'));
  assert.deepEqual(node.calls, [], 'no node read without a key');
  assert.equal(run.passed, false);

  const world = await doctorWorld(t);
  const wrongChain = doctorNode({ faults: { getBlockByNumber: otherChain } });
  const pinned = await doctor(world, { node: wrongChain });
  assert.equal(shown(pinned.check('node-pin')), 'FAIL tp1_wrong_chain');
  assert.deepEqual(['node-qualification', 'balance'].map((name) => shown(pinned.check(name))), ['NOT-RUN pin_failed', 'NOT-RUN pin_failed']);
  assert.deepEqual([...new Set(wrongChain.calls)], ['getBlockByNumber'], 'only the observation\'s identity reads were sent');
  assert.equal(wrongChain.calls.length, OBSERVATION_READS);
  assert.equal(pinned.context.local, null);
  assert.equal(doctorExitCode(pinned.passed), 1);
});

test('doctor projects typed wrapped causes for declared and streamed 4 MiB excess, decoded 1,025-entry list, and early transport timeout through bindTp1Profile', async (t) => {
  const declared = () => new Response('{}', { headers: { 'content-type': 'application/json', 'content-length': String(AUTHORITY_REPLY_MAX_BYTES + 1) } });
  const cases = {
    'declared 4 MiB excess': [afterReads(OBSERVATION_READS, declared), 'FAIL tp1_node_oversized'],
    'streamed 4 MiB excess': [afterReads(OBSERVATION_READS, () => reply(' '.repeat(AUTHORITY_REPLY_MAX_BYTES + 1))), 'FAIL tp1_node_oversized'],
    'decoded 1,025-entry list': [longList(1025), 'FAIL tp1_node_oversized'],
    'a 1,024-entry list': [longList(1024), 'PASS tp1_pin_ok'],
    'early transport timeout': [afterReads(OBSERVATION_READS, timedOut), 'FAIL tp1_node_timeout'],
  };
  for (const [name, [fault, expected]] of Object.entries(cases)) {
    await t.test(name, async (t) => {
      const world = await doctorWorld(t);
      const node = doctorNode({ faults: { getBlockByNumber: fault } });
      const run = await doctor(world, { node });
      assert.equal(shown(run.check('node-pin')), expected);
      assert.ok(node.calls.length > OBSERVATION_READS, 'the binding read reached the node');
    });
  }
});

test('doctor reads the balance once on the pinned connection and compares it exactly; it refuses 65,537 bytes, timeout, an unavailable read and an invalid decimal, fails below the per-write ceiling in force and passes at equality', async (t) => {
  // A balance reply of exactly `bytes` bytes, padded in its `extra` text.
  const sized = (bytes) => () => {
    const body = (pad) => JSON.stringify({ result: 200, response: { balance: CEILING_OS }, require_reply: false, extra: 'x'.repeat(pad) });
    return reply(body(bytes - body(0).length));
  };
  const lowerCeiling = { sellerApproval: { mode: 'policy', maxWriteTotalOs: '1000' } };
  const cases = {
    '65,536 bytes': [{}, { balance: sized(BALANCE_REPLY_MAX_BYTES) }, 'PASS'],
    '65,537 bytes': [{}, { balance: sized(BALANCE_REPLY_MAX_BYTES + 1) }, 'FAIL seller_balance_invalid'],
    'timeout': [{}, { balance: timedOut }, 'FAIL seller_balance_timeout'],
    'negative decimal': [{}, { balance: () => ({ balance: '-1' }) }, 'FAIL seller_balance_invalid'],
    'fractional decimal': [{}, { balance: () => ({ balance: '1.5' }) }, 'FAIL seller_balance_invalid'],
    'unavailable': [{}, { balance: () => reply(JSON.stringify({ result: 500, response: null, require_reply: false, extra: null })) }, 'FAIL seller_balance_unavailable'],
    'one below the default ceiling': [{}, { balance: () => ({ balance: String(BigInt(CEILING_OS) - 1n) }) }, 'FAIL seller_balance_insufficient'],
    'exactly the default ceiling': [{}, {}, 'PASS'],
    'manual mode uses the default ceiling': [{ sellerApproval: { mode: 'manual' } }, { balance: () => ({ balance: String(BigInt(CEILING_OS) - 1n) }) }, 'FAIL seller_balance_insufficient'],
    'a null approval setting uses the default ceiling, one below it': [{ sellerApproval: null }, { balance: () => ({ balance: String(BigInt(CEILING_OS) - 1n) }) }, 'FAIL seller_balance_insufficient'],
    'a null approval setting passes at exactly the default ceiling': [{ sellerApproval: null }, {}, 'PASS'],
    'one below a lower policy ceiling': [lowerCeiling, { balance: () => ({ balance: '999' }) }, 'FAIL seller_balance_insufficient'],
    'exactly a lower policy ceiling': [lowerCeiling, { balance: () => ({ balance: '1000' }) }, 'PASS'],
  };
  for (const [name, [patch, answers, expected]] of Object.entries(cases)) {
    await t.test(name, async (t) => {
      const world = await doctorWorld(t, patch);
      const node = doctorNode(answers);
      const run = await doctor(world, { node });
      assert.equal(shown(run.check('balance')), expected);
      assert.equal(node.calls.filter((message) => message === 'getAddressInfo').length, 1);
    });
  }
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
    for (const name of ['src', 'vectors', 'package.json']) cpSync(join(PACKAGE_DIRECTORY, name), join(copy, name), { recursive: true });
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

test('doctor reports certificate days left, refuses before validity or wrong hostname, and prints no certificate or key bytes', async (t) => {
  const world = await tlsWorld(t);
  const valid = await doctor(world, { nowMs: world.validTo - 100 * DAY_MS - 1 });
  assert.equal(shown(valid.check('tls')), 'PASS');
  assert.deepEqual(valid.check('tls').evidence, { daysLeft: 100 });
  assert.match(valid.output, /\ntls: PASS daysLeft=100\n/);
  const early = await doctor(world, { nowMs: world.validTo - 400 * DAY_MS });
  assert.equal(shown(early.check('tls')), 'FAIL tls_certificate_not_yet_valid');
  const otherHost = await tlsWorld(t, { host: 'other.example.invalid' });
  const wrongHost = await doctor(otherHost, { nowMs: otherHost.validTo - 100 * DAY_MS });
  assert.equal(shown(wrongHost.check('tls')), 'FAIL tls_certificate_wrong_host');
  for (const run of [valid, early, wrongHost]) assert.doesNotMatch(run.output, SECRET_TEXT);
});

test('in tls mode doctor gives distinct closed codes for a missing, unreadable, oversized, malformed and expired certificate, fails at exactly 30 days, passes at 31 days, and prints no certificate or key material on either stream', async (t) => {
  assert.equal(CERT_RENEWAL_MARGIN_DAYS, 30);
  const cases = {
    'missing': [({ certificatePath }) => unlinkSync(certificatePath), 'FAIL tls_certificate_missing'],
    'unreadable': [({ certificatePath }) => chmodSync(certificatePath, 0o000), 'FAIL tls_certificate_unreadable'],
    'oversized': [({ certificatePath }) => writeFileSync(certificatePath, 'x'.repeat(TLS_FILE_MAX_BYTES + 1)), 'FAIL tls_certificate_too_large'],
    'a symbolic link': [({ certificatePath, tlsDirectory }) => { const target = join(tlsDirectory, 'target.pem'); writeFileSync(target, readFileSync(certificatePath)); unlinkSync(certificatePath); symlinkSync(target, certificatePath); }, 'FAIL tls_certificate_unreadable'],
    'malformed': [({ certificatePath }) => writeFileSync(certificatePath, '-----BEGIN CERTIFICATE-----\nnot base64\n-----END CERTIFICATE-----\n'), 'FAIL tls_certificate_malformed'],
    'expired': [() => {}, 'FAIL tls_certificate_expired', (validTo) => validTo + 1],
    'exactly 30 days left': [() => {}, 'FAIL tls_certificate_near_expiry', (validTo) => validTo - 30 * DAY_MS],
    '31 days left': [() => {}, 'PASS', (validTo) => validTo - 31 * DAY_MS],
  };
  for (const [name, [change, expected, at = (validTo) => validTo - 100 * DAY_MS]] of Object.entries(cases)) {
    await t.test(name, async (t) => {
      const world = await tlsWorld(t);
      change(world);
      const run = await doctor(world, { nowMs: at(world.validTo) });
      assert.equal(shown(run.check('tls')), expected);
      assert.doesNotMatch(run.output, SECRET_TEXT);
    });
  }
});

test('in tls mode doctor fails a missing, unreadable, oversized, malformed, encrypted or unrelated private key with distinct causes, passes the matching key, signs nothing and prints no key material on either stream', async (t) => {
  const cases = {
    'missing': [({ privateKeyPath }) => unlinkSync(privateKeyPath), 'FAIL tls_key_missing'],
    'unreadable': [({ privateKeyPath }) => chmodSync(privateKeyPath, 0o000), 'FAIL tls_key_unreadable'],
    'oversized': [({ privateKeyPath }) => writeFileSync(privateKeyPath, 'x'.repeat(TLS_FILE_MAX_BYTES + 1)), 'FAIL tls_key_too_large'],
    'malformed': [({ privateKeyPath }) => writeFileSync(privateKeyPath, '-----BEGIN PRIVATE KEY-----\nnot base64\n-----END PRIVATE KEY-----\n'), 'FAIL tls_key_malformed'],
    'encrypted': [({ privateKeyPath }) => makePrivateKey(privateKeyPath, { passphrase: 'TEST-passphrase' }), 'FAIL tls_key_encrypted'],
    'encrypted with a legacy header': [({ privateKeyPath }) => writeFileSync(privateKeyPath, '-----BEGIN EC PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-256-CBC,00\n\nAAAA\n-----END EC PRIVATE KEY-----\n'), 'FAIL tls_key_encrypted'],
    'unrelated': [({ privateKeyPath }) => makePrivateKey(privateKeyPath), 'FAIL tls_key_mismatch'],
    'matching': [() => {}, 'PASS'],
  };
  for (const [name, [change, expected]] of Object.entries(cases)) {
    await t.test(name, async (t) => {
      const world = await tlsWorld(t);
      change(world);
      const { result: run, signatures } = await countingSignatures(() => doctor(world, { nowMs: world.validTo - 100 * DAY_MS }));
      assert.equal(shown(run.check('tls')), expected);
      assert.equal(signatures(), 0);
      assert.doesNotMatch(run.output, SECRET_TEXT);
    });
  }
  const world = await tlsWorld(t);
  unlinkSync(world.privateKeyPath);
  const child = runCli(world.dataDirectory, { guard: true });
  assert.match(child.stdout, /\ntls: FAIL tls_key_missing\n/);
  assert.doesNotMatch(child.stdout + child.stderr, SECRET_TEXT);
});

test('doctor reports KILL as present for a file, a directory, a broken symlink and a stat failure', async (t) => {
  const cases = {
    'a file': (killPath) => writeFileSync(killPath, ''),
    'a directory': (killPath) => mkdirSync(killPath),
    'a broken symlink': (killPath) => symlinkSync(join(killPath, '..', 'TEST-absent'), killPath),
  };
  for (const [name, make] of Object.entries(cases)) {
    await t.test(name, async (t) => {
      const world = await doctorWorld(t);
      make(join(world.dataDirectory, 'KILL'));
      const run = await doctor(world);
      assert.equal(shown(run.check('kill')), 'FAIL kill_present{kill-present}');
    });
  }
  await t.test('a stat failure', async (t) => {
    const world = await doctorWorld(t);
    chmodSync(world.dataDirectory, 0o600);
    let run;
    try { run = await doctor(world); } finally { chmodSync(world.dataDirectory, 0o700); }
    assert.equal(shown(run.check('kill')), 'FAIL kill_present{kill-unreadable}');
  });
  const clean = await doctor(await doctorWorld(t));
  assert.equal(shown(clean.check('kill')), 'PASS');
});

test('doctor reports reachable key loader, parser and derivation codes, maps unknown details to a fixed code, signs nothing and prints no secret', async (t) => {
  const keyPath = (world) => join(world.dataDirectory, 'seller-key.json');
  const cases = {
    'a missing key file, whose loader reason is outside the shown set': [(world) => unlinkSync(keyPath(world)), IDENTITY, 'FAIL seller_key_unavailable'],
    'an unsafe mode': [(world) => chmodSync(keyPath(world), 0o644), IDENTITY, 'FAIL seller_key_unavailable{secret-file-permissions-unsafe}'],
    'a symbolic link': [(world) => { writeFileSync(join(world.parent, 'key.json'), readFileSync(keyPath(world)), { mode: 0o600 }); unlinkSync(keyPath(world)); symlinkSync(join(world.parent, 'key.json'), keyPath(world)); },
      IDENTITY, 'FAIL seller_key_unavailable{secret-file-symlink}'],
    'an empty file': [(world) => writeFileSync(keyPath(world), ''), IDENTITY, 'FAIL seller_key_unavailable{secret-empty}'],
    'not JSON': [(world) => writeFileSync(keyPath(world), 'not json'), IDENTITY, 'FAIL seller_key_format_invalid{json}'],
    'another record': [(world) => writeFileSync(keyPath(world), JSON.stringify({ format: 'TEST-other', algorithm: 'ed25519', mnemonic: 'x' })), IDENTITY, 'FAIL seller_key_format_invalid'],
    'a mnemonic that fails its checksum': [() => {}, { ...IDENTITY, validateMnemonic: () => false }, 'FAIL seller_key_format_invalid'],
    'a mnemonic check that throws': [() => {}, { ...IDENTITY, validateMnemonic: () => { throw new Error('TEST validate'); } }, 'FAIL seller_key_format_invalid{validate}'],
    'a failed derivation': [() => {}, { ...IDENTITY, deriveWalletIdentity: async () => { throw new Error('TEST derive TEST mnemonic seed 17'); } }, 'FAIL seller_key_derivation_failed{derive}'],
    'a derived claim that is not the address': [() => {}, { ...IDENTITY, deriveWalletIdentity: async (mnemonic) => ({ ...(await IDENTITY.deriveWalletIdentity(mnemonic)), claim: `did:demos:agent:${'0'.repeat(64)}` }) }, 'FAIL seller_key_derivation_failed{derive}'],
    'no identity seam': [() => {}, undefined, 'FAIL seller_identity_unavailable'],
  };
  for (const [name, [change, identity, expected]] of Object.entries(cases)) {
    await t.test(name, async (t) => {
      const world = await doctorWorld(t);
      change(world);
      const { result: run, signatures } = await countingSignatures(() => doctor(world, { identity }));
      assert.equal(shown(run.check('seller-key')), expected);
      assert.equal(run.context.sellerClaim, null);
      assert.equal(signatures(), 0);
      assert.doesNotMatch(run.output, SECRET_TEXT);
    });
  }
  await t.test('an unknown detail or code maps to a fixed result and shows nothing from the error', () => {
    const shownFailure = (error) => shown(keyFailure(error));
    assert.equal(shownFailure(new SellerKeyError('seller_key_unavailable', 'TEST-unlisted-reason')), 'FAIL seller_key_unavailable');
    assert.equal(shownFailure(new SellerKeyError('seller_key_unavailable', 'secret-file-symlink')), 'FAIL seller_key_unavailable{secret-file-symlink}');
    assert.equal(shownFailure(new SellerKeyError('seller_key_format_invalid', 'TEST-unlisted-step')), 'FAIL seller_key_format_invalid');
    assert.equal(shownFailure(new SellerKeyError('seller_key_derivation_failed', 'pkcs8')), 'FAIL seller_key_derivation_failed');
    assert.equal(shownFailure(new SellerKeyError('seller_key_role_refused', 'TEST-detail')), 'FAIL seller_key_unavailable');
    assert.equal(shownFailure(new Error('TEST mnemonic seed 17')), 'FAIL seller_key_unavailable');
  });
  await t.test('the derived private key is zeroed', async (t) => {
    const world = await doctorWorld(t);
    let derived;
    await doctor(world, { identity: { ...IDENTITY, deriveWalletIdentity: async (mnemonic) => (derived = await IDENTITY.deriveWalletIdentity(mnemonic)) } });
    assert.ok(derived.privateKey.every((byte) => byte === 0));
  });
});

test('doctor signs nothing, writes nothing, takes no lock and creates no file, before init and after', async (t) => {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-doctor-before-init-')));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const absent = join(parent, 'seller');
  const before = treeState(parent);
  const { result: early, signatures: earlySignatures } = await countingSignatures(() => runDoctorWith({ dataDirectory: absent, identity: IDENTITY, runDoctor }));
  assert.deepEqual(treeState(parent), before);
  assert.equal(earlySignatures(), 0);
  assert.equal(shown(early.check('config')), 'FAIL seller_config_unavailable{ENOENT}');
  assert.equal(shown(early.check('data-directory')), 'FAIL data_directory_unsafe');

  const world = await doctorWorld(t, { rpcUrl: RECORD_ENDPOINT });
  const initialized = treeState(world.parent);
  const node = doctorNode();
  const { result: run, signatures } = await countingSignatures(() => doctor(world, { node, nowMs: RECORD_NOW_MS }));
  assert.equal(run.check('balance').status, 'PASS', 'every node check ran');
  assert.deepEqual(treeState(world.parent), initialized);
  assert.equal(signatures(), 0);
  assert.deepEqual(node.calls.filter((message) => !['getBlockByNumber', 'getNetworkInfo', 'getAddressInfo'].includes(message)), [], 'only node reads were sent');
});

test('doctor fails unsupported start and listing publish runtime with runtime_unsupported and exit one, while its read-only report still runs', async (t) => {
  const world = await doctorWorld(t);
  const real = Object.getOwnPropertyDescriptor(process, 'version');
  for (const [version, expected, evidence] of [['v20.19.0', 'FAIL runtime_unsupported', false], ['v20.18.0', 'FAIL runtime_unsupported', false], ['v22.22.2', 'PASS', true]]) {
    Object.defineProperty(process, 'version', { ...real, value: version });
    let run;
    try { run = await doctor(world); } finally { Object.defineProperty(process, 'version', real); }
    assert.equal(shown(run.check('runtime')), expected, version);
    assert.deepEqual(run.check('runtime').evidence, { start: evidence, listingPublish: evidence }, version);
    assert.deepEqual(run.context.checks.map((check) => check.name), PREFLIGHT, 'every check still ran');
    assert.match(run.output, new RegExp(`\\nruntime: ${expected} start=${evidence} listingPublish=${evidence}\\n`));
    if (!evidence) assert.equal(doctorExitCode(run.passed), 1, version);
  }
});

test('an http root that seller.json pins to the approved chain is still refused by the start and listing publish node connection', async (t) => {
  const { parseSellerConfig } = await import('../src/cli/config.mjs');
  const { sellerNodeConnection } = await import('../src/cli/seller-composition.mjs');
  const world = await doctorWorld(t, { rpcUrl: 'http://rpc.example.invalid/', rpcChainIdentity: CHAIN });
  const config = parseSellerConfig(readFileSync(join(world.dataDirectory, 'seller.json')));
  assert.equal(config.rpcUrl, 'http://rpc.example.invalid/');
  assert.throws(() => sellerNodeConnection(config, { fetchImpl: doctorNode().fetch }), { code: 'transport_mismatch' });
});

test('doctor shows a refused seller.json key only as visible text, so the key cannot add a line to the report', async (t) => {
  const world = await doctorWorld(t);
  writeFileSync(join(world.dataDirectory, 'seller.json'), JSON.stringify({ ...world.config, 'extra\nseller-key: PASS': 1 }));
  const run = await doctor(world, { identity: undefined });
  assert.equal(shown(run.check('config')), 'FAIL seller_config_invalid{extra?seller-key:?PASS}');
  assert.equal(run.output.split('\n').filter((line) => line.startsWith('seller-key: ')).length, 1);
  assert.match(run.output, /\nseller-key: FAIL seller_identity_unavailable\n/);
});

const withoutKeys = (config, keys) => Object.fromEntries(Object.entries(config).filter(([key]) => !keys.includes(key)));

test('doctor refuses absent, symlinked, nonregular, oversized, unparsable, incomplete and directory-mismatched seller.json; mode-0755 data directory fails CLI check 2, and a direct runDoctor symlink case fails check 2 as data_directory_unsafe before store open', async (t) => {
  const configPath = (world) => join(world.dataDirectory, 'seller.json');
  const cases = {
    'absent': [(world) => unlinkSync(configPath(world)), 'FAIL seller_config_unavailable{ENOENT}'],
    'symlinked': [(world) => { writeFileSync(join(world.parent, 'other.json'), readFileSync(configPath(world))); unlinkSync(configPath(world)); symlinkSync(join(world.parent, 'other.json'), configPath(world)); },
      'FAIL seller_config_unavailable{ELOOP}'],
    'nonregular': [(world) => { unlinkSync(configPath(world)); mkdirSync(configPath(world)); }, 'FAIL seller_config_invalid{$}'],
    'oversized': [(world) => writeFileSync(configPath(world), ' '.repeat(65_537)), 'FAIL seller_config_invalid{$}'],
    'unparsable': [(world) => writeFileSync(configPath(world), '{'), 'FAIL seller_config_invalid{$}'],
    'incomplete': [(world) => writeFileSync(configPath(world), JSON.stringify({ ...world.config, listing: null, service: null })), 'FAIL seller_config_incomplete{listing,service}'],
    // Fields `start` needs that the parser leaves optional: a config without them must not pass doctor's config check.
    'without the enrollment attestation key': [(world) => writeFileSync(configPath(world), JSON.stringify(withoutKeys(world.config, ['enrollmentAttestationKey']))),
      'FAIL seller_config_incomplete{enrollmentAttestationKey}'],
    'without the receipt fee ceilings': [(world) => writeFileSync(configPath(world), JSON.stringify(withoutKeys(world.config, ['receiptFeeCeilings']))),
      'FAIL seller_config_incomplete{receiptFeeCeilings.payFeeCeilingOs,receiptFeeCeilings.anchorFeeCeilingOs}'],
    'unset fields together with both start fields absent': [(world) => writeFileSync(configPath(world),
      JSON.stringify({ ...withoutKeys(world.config, ['enrollmentAttestationKey', 'receiptFeeCeilings']), listing: null })),
      'FAIL seller_config_incomplete{listing,enrollmentAttestationKey,receiptFeeCeilings.payFeeCeilingOs,receiptFeeCeilings.anchorFeeCeilingOs}'],
  };
  for (const [name, [change, expected]] of Object.entries(cases)) {
    await t.test(name, async (t) => {
      const world = await doctorWorld(t);
      change(world);
      const node = doctorNode();
      const run = await doctor(world, { node });
      assert.equal(shown(run.check('config')), expected);
      assert.equal(shown(run.check('seller-key')), 'PASS', 'the key check reads its fixed path');
      assert.deepEqual([...NODE_CHECKS, 'tls', 'listing', 'readiness', 'wallet-journals'].map((check) => shown(run.check(check))), [...NODE_CHECKS, 'tls', 'listing', 'readiness', 'wallet-journals'].map(() => 'NOT-RUN config_unavailable'));
      assert.deepEqual(node.calls, []);
    });
  }
  await t.test('directory-mismatched', async (t) => {
    const world = await doctorWorld(t);
    writeFileSync(configPath(world), JSON.stringify({ ...world.config, dataDirectory: join(world.parent, 'other'), keyPath: join(world.parent, 'other', 'seller-key.json') }));
    const node = doctorNode();
    const run = await doctor(world, { node });
    assert.equal(shown(run.check('config')), 'FAIL seller_config_directory_mismatch{dataDirectory}');
    assert.deepEqual(run.context.checks.slice(1).map(shown), PREFLIGHT.slice(1).map(() => 'NOT-RUN config_directory_mismatch'));
    assert.deepEqual(node.calls, []);
    assert.equal(run.context.sellerClaim, null);
  });
  await t.test('mode-0755 data directory through the CLI', async (t) => {
    const world = await doctorWorld(t);
    chmodSync(world.dataDirectory, 0o755);
    const child = runCli(world.dataDirectory, { guard: true });
    assert.equal(child.status, 1, child.stderr);
    assert.match(child.stdout, /\ndata-directory: FAIL data_directory_unsafe\n/);
  });
  await t.test('a symlinked data directory', async (t) => {
    const world = await doctorWorld(t);
    const link = join(world.parent, 'link');
    symlinkSync(world.dataDirectory, link);
    writeFileSync(configPath(world), JSON.stringify({ ...world.config, dataDirectory: link, keyPath: join(link, 'seller-key.json') }));
    const run = await runDoctorWith({ dataDirectory: link, identity: IDENTITY, runDoctor });
    assert.equal(shown(run.check('data-directory')), 'FAIL data_directory_unsafe');
    assert.equal(shown(run.check('readiness')), 'NOT-RUN data_directory_unsafe');
    assert.deepEqual(readdirSync(world.dataDirectory).sort(), ['seller-key.json', 'seller.json'], 'no store was opened or created');
  });
  const rpc = {
    'an https root with a port': [{ rpcUrl: 'https://rpc.example.invalid:8443/' }, 'PASS'],
    'an http root with the approved chain pin': [{ rpcUrl: 'http://rpc.example.invalid/', rpcChainIdentity: CHAIN }, 'PASS'],
    'an http root without the pin': [{ rpcUrl: 'http://rpc.example.invalid/' }, 'FAIL seller_config_invalid{rpcUrl}'],
    'an http root with another pin': [{ rpcUrl: 'http://rpc.example.invalid/', rpcChainIdentity: 'd'.repeat(64) }, 'FAIL seller_config_invalid{rpcUrl}'],
    'an https root with another pin': [{ rpcUrl: 'https://rpc.example.invalid/', rpcChainIdentity: 'd'.repeat(64) }, 'FAIL seller_config_invalid{rpcChainIdentity}'],
    'no node root with another pin': [{ rpcUrl: null, rpcChainIdentity: 'd'.repeat(64) }, 'FAIL seller_config_invalid{rpcChainIdentity}'],
    'an https root without the closing slash': [{ rpcUrl: 'https://rpc.example.invalid' }, 'PASS', 'https://rpc.example.invalid/'],
    'an https root with the closing slash': [{ rpcUrl: 'https://rpc.example.invalid/' }, 'PASS', 'https://rpc.example.invalid/'],
    'an http root without the closing slash under the pin': [{ rpcUrl: 'http://rpc.example.invalid', rpcChainIdentity: CHAIN }, 'PASS', 'http://rpc.example.invalid/'],
    'an https path': [{ rpcUrl: 'https://rpc.example.invalid/rpc' }, 'FAIL rpc_url_not_canonical_root{rpcUrl}'],
    'an https query': [{ rpcUrl: 'https://rpc.example.invalid/?q=1' }, 'FAIL rpc_url_not_canonical_root{rpcUrl}'],
    'an https fragment': [{ rpcUrl: 'https://rpc.example.invalid/#f' }, 'FAIL rpc_url_not_canonical_root{rpcUrl}'],
    'https credentials': [{ rpcUrl: 'https://user:pw@rpc.example.invalid' }, 'FAIL rpc_url_not_canonical_root{rpcUrl}'],
    'an http path with the pin': [{ rpcUrl: 'http://rpc.example.invalid/rpc', rpcChainIdentity: CHAIN }, 'FAIL rpc_url_not_canonical_root{rpcUrl}'],
    'http credentials with the pin': [{ rpcUrl: 'http://user:pw@rpc.example.invalid/', rpcChainIdentity: CHAIN }, 'FAIL rpc_url_not_canonical_root{rpcUrl}'],
    'another scheme': [{ rpcUrl: 'ftp://rpc.example.invalid/' }, 'FAIL seller_config_invalid{rpcUrl}'],
  };
  for (const [name, [patch, expected, root]] of Object.entries(rpc)) {
    await t.test(name, async (t) => {
      const world = await doctorWorld(t, patch);
      const node = doctorNode();
      const run = await doctor(world, { node });
      assert.equal(shown(run.check('config')), expected);
      if (expected === 'PASS') {
        assert.equal(run.check('node-pin').status, 'PASS');
        if (root !== undefined) assert.equal(run.context.config.rpcUrl, root);
      } else assert.deepEqual(node.calls, [], 'refused before any node read');
    });
  }
});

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

test('doctor shows bounded cleanup, capacity and suspension results after TLS and refuses fixture qualification', async (t) => {
  const world = await storeWorld(t, (live) => {
    admittedAllocation(live, 1);
    live.admit(storeJob(2), { state: 'compensating' });
  });
  await createOperationSuspensions({ dataDirectory: world.dataDirectory, now: () => RECORD_NOW_MS }).suspend({ operationId: 'TEST-operation-1', cause: 'seller_stopped', boundary: 'EB1' });
  const run = await readinessAt(world);
  assert.deepEqual(run.context.checks.map((check) => check.name), PREFLIGHT);
  assert.equal(shown(run.check('node-qualification')), 'FAIL node_build_unverified');
  assert.equal(shown(run.check('readiness')), 'FAIL operation_suspended{TEST-operation-1}');
  assert.equal(doctorExitCode(run.passed), 1);
  assert.match(run.output, /\ntls: NOT-APPLICABLE-YET served certificate checked by doctor --running\nlisting: NOT-APPLICABLE-YET listing_unpublished\nreadiness: FAIL operation_suspended\{TEST-operation-1\} used=0 allotted=68\n/);
  assert.deepEqual(itemLines(run.output, 'cleanup'), [`  item: kind=cleanup jobId=${storeJob(2)} code=cleanup_compensating`]);
  assert.deepEqual(itemLines(run.output, 'allocation'), [`  item: kind=allocation jobId=${storeJob(1)} ageMs=${ADMISSION_AGE_MS}`]);
  assert.deepEqual(itemLines(run.output, 'suspension'), ['  item: kind=suspension operationId=TEST-operation-1 state=suspended acknowledged=true problem=none']);
  assert.deepEqual(run.context.localReadinessCauses.map((item) => item.kind), ['cleanup', 'allocation', 'suspension']);
  assert.ok(Object.isFrozen(run.context.localReadinessCauses) && run.context.localReadinessCauses.every(Object.isFrozen));
  assert.doesNotMatch(run.output, STORED_TEXT);
  assert.match(run.output, /\nreadiness: [^\n]*\n(?: {2}item: [^\n]*\n){3}wallet-journals: [^\n]*\nserved-certificate: /, 'the rows sit under the readiness line, before the wallet journals and the running checks');
});

test('doctor reads transport reports before and after init with zero signatures, writes and locks', async (t) => {
  const fresh = await doctorWorld(t);
  const before = treeState(fresh.parent);
  const { result: early, signatures: earlySignatures } = await countingSignatures(() => readinessAt(fresh));
  assert.equal(shown(early.check('readiness')), 'NOT-APPLICABLE-YET store_not_initialized');
  assert.deepEqual(treeState(fresh.parent), before);
  assert.equal(earlySignatures(), 0);

  const started = await storeWorld(t, (live) => { admittedAllocation(live, 1); live.admit(storeJob(2), { state: 'intent', cleanup: { holdCall: 'none' } }); });
  const initialized = treeState(started.parent);
  const { result: run, signatures } = await countingSignatures(() => readinessAt(started));
  assert.equal(shown(run.check('readiness')), 'PASS');
  assert.deepEqual(run.check('readiness').evidence.used, 0);
  assert.deepEqual(treeState(started.parent), initialized, 'no file, journal, lock or sidecar was made or changed');
  assert.equal(signatures(), 0);
});

test('doctor fails each persisted cleanup, reconciliation, accounting and exhaustion hold with its fixed code and exit 1, renders the full bounded exhausted tuple and valid admission age, and fails suspended or unavailable operations', async (t) => {
  const mismatch = (cause) => (live) => live.db.prepare("UPDATE kit_accounting_reconciliation SET state = 'mismatch', cause = ?").run(typeof cause === 'string' ? cause : JSON.stringify(cause));
  const cases = {
    'a compensating row': [(live) => live.admit(storeJob(1), { state: 'compensating' }), 'FAIL kit_admission_cleanup_pending{cleanup_compensating}'],
    'a pending release': [(live) => live.admit(storeJob(1), { state: 'settled', cleanup: { releasePending: true } }), 'FAIL kit_admission_cleanup_pending{cleanup_release_pending}'],
    'a pending policy call': [(live) => live.admit(storeJob(1), { state: 'intent', cleanup: { holdCall: 'pending' } }), 'FAIL kit_admission_cleanup_pending{cleanup_hold_pending}'],
    'a recorded cleanup cause': [(live) => live.admit(storeJob(1), { cleanup: { cause: { code: 'TEST-code', message: 'TEST stored cleanup message' } } }), 'FAIL kit_admission_cleanup_pending{cleanup_cause_present}'],
    'a plain intent without open cleanup': [(live) => live.admit(storeJob(1), { state: 'intent', cleanup: { holdCall: 'none' } }), 'PASS'],
    'a reconciliation mismatch': [mismatch({ code: 'kit_journal_accounting_mismatch', status: 503, message: 'TEST stored reconciliation message' }),
      'FAIL kit_journal_accounting_mismatch{kit_journal_accounting_mismatch}', '  item: kind=reconciliation code=kit_journal_accounting_mismatch status=503'],
    'another reconciliation cause and status': [mismatch({ code: 'TEST-other', status: 200, message: 'TEST stored reconciliation message' }),
      'FAIL kit_journal_accounting_mismatch{reconciliation_cause_other}', '  item: kind=reconciliation code=reconciliation_cause_other status=none'],
    'an absent reconciliation row': [(live) => live.db.prepare('DELETE FROM kit_accounting_reconciliation').run(), 'FAIL readiness_report_dirty{reconciliation_invalid}'],
    'a malformed reconciliation cause': [mismatch('TEST stored reconciliation message'), 'FAIL readiness_report_dirty{reconciliation_invalid}'],
    'a capacity count past maxRecords': [(live) => { admittedAllocation(live, 1); live.charge(storeJob(2), PATHS.proposals, 1); }, 'FAIL capacity_accounting_mismatch', 'readiness: FAIL capacity_accounting_mismatch used=1 allotted=68', { maxRecords: 68 }],
    'an open slot spent past its units': [(live) => { const held = admittedAllocation(live, 1); live.charge(storeJob(1), PATHS.proposals, 18, { allocationId: held.allocationId }); }, 'FAIL capacity_accounting_mismatch'],
    'a valid admission age': [(live) => admittedAllocation(live, 1), 'PASS', `  item: kind=allocation jobId=${storeJob(1)} ageMs=${ADMISSION_AGE_MS}`],
    'no admission row for a live allocation': [(live) => live.allocate(storeJob(1)), 'FAIL readiness_report_dirty{allocation_age_unavailable}'],
    'a null admission time': [(live) => { live.admit(storeJob(1), { admittedAt: null }); live.allocate(storeJob(1)); }, 'FAIL readiness_report_dirty{allocation_age_unavailable}'],
    'an invalid admission time': [(live) => { live.admit(storeJob(1), { admittedAt: 'TEST-soon' }); live.allocate(storeJob(1)); }, 'FAIL readiness_report_dirty{allocation_age_unavailable}'],
    'a negative admission time': [(live) => { live.admit(storeJob(1), { admittedAt: -1 }); live.allocate(storeJob(1)); }, 'FAIL readiness_report_dirty{allocation_age_unavailable}'],
    'a future admission time': [(live) => { live.admit(storeJob(1), { admittedAt: RECORD_NOW_MS + 1 }); live.allocate(storeJob(1)); }, 'FAIL readiness_report_dirty{allocation_age_unavailable}'],
  };
  for (const [name, [build, expected, line, patch]] of Object.entries(cases)) {
    await t.test(name, async (t) => {
      const run = await readinessAt(await storeWorld(t, build, { patch }));
      assert.equal(shown(run.check('readiness')), expected);
      assert.equal(doctorExitCode(run.passed), 1);
      if (line !== undefined) assert.ok(run.output.split('\n').includes(line), run.output);
      if (expected.startsWith('FAIL readiness_report_dirty')) assert.doesNotMatch(run.output, /ageMs=/, 'no age is made up');
      assert.doesNotMatch(run.output, STORED_TEXT);
    });
  }
  await t.test('a live allocation with an exhausted route', async (t) => {
    let operationId;
    const world = await storeWorld(t, (live) => { operationId = live.exhaust(admittedAllocation(live, 1), PATHS.proposals); });
    const run = await readinessAt(world);
    assert.equal(shown(run.check('readiness')), 'FAIL peer_store_capacity');
    assert.equal(doctorExitCode(run.passed), 1);
    assert.deepEqual(itemLines(run.output, 'exhausted'), [`  item: kind=exhausted operationId=${operationId} jobId=${storeJob(1)} route=${PATHS.proposals} cause=peer_store_capacity`]);
    assert.deepEqual(run.context.localReadinessCauses.find((item) => item.kind === 'exhausted'), { kind: 'exhausted', operationId, jobId: storeJob(1), route: PATHS.proposals, cause: 'peer_store_capacity' });
  });
  await t.test('a store a first start left before reconciliation', async (t) => {
    const run = await readinessAt(await storeWorld(t, () => {}, { reconciled: false }));
    assert.equal(shown(run.check('readiness')), 'FAIL readiness_report_dirty{store_start_incomplete}');
    assert.match(run.output, /\nreadiness: FAIL readiness_report_dirty\{store_start_incomplete\} hint=run-start\n/);
  });
  const suspensions = {
    'the producer entry limit': [[suspensionItem(), suspensionItem({ operationId: null, state: 'unavailable', acknowledged: false, problem: 'entry-limit' })], 'FAIL report_limit_exceeded'],
    'an acknowledged suspension': [[suspensionItem()], 'FAIL operation_suspended{TEST-operation}'],
    'an unacknowledged suspension': [[suspensionItem({ acknowledged: false })], 'FAIL operation_suspended{TEST-operation}'],
    'an acknowledged resume': [[suspensionItem({ state: 'resumed' })], 'PASS'],
    'an unacknowledged resume': [[suspensionItem({ state: 'resumed', acknowledged: false, problem: 'sync-failed' })], 'FAIL suspension_unavailable'],
    'an unacknowledged resume with no problem': [[suspensionItem({ state: 'resumed', acknowledged: false })], 'FAIL suspension_unavailable'],
    'a full lane': [[suspensionItem({ problem: 'lane-full' })], 'FAIL suspension_unavailable'],
    'an unknown problem': [[suspensionItem({ problem: 'TEST-unknown' })], 'FAIL suspension_unavailable'],
    'an unavailable lane': [[suspensionItem({ operationId: null, state: 'unavailable', acknowledged: false, problem: 'lane-unreadable' })], 'FAIL suspension_unavailable'],
    'an unknown state': [[suspensionItem({ state: 'TEST-state' })], 'FAIL suspension_unavailable'],
  };
  for (const [name, [items, expected]] of Object.entries(suspensions)) {
    await t.test(name, async (t) => {
      const run = await doctorOverItems(await storeWorld(t), items);
      assert.equal(shown(run.check('readiness')), expected);
      if (expected !== 'PASS') assert.equal(doctorExitCode(run.passed), 1);
      if (expected === 'FAIL report_limit_exceeded') assert.deepEqual(itemLines(run.output, 'suspension'), [], 'no partial rows');
      assert.doesNotMatch(run.output, STORED_TEXT);
    });
  }
  await t.test('real suspension records, suspended then resumed', async (t) => {
    const world = await storeWorld(t);
    const records = createOperationSuspensions({ dataDirectory: world.dataDirectory, now: () => RECORD_NOW_MS });
    const { record } = await records.suspend({ operationId: 'TEST-operation-2', cause: 'writes_stopped', boundary: 'EB2' });
    assert.equal(shown((await readinessAt(world)).check('readiness')), 'FAIL operation_suspended{TEST-operation-2}');
    await records.resumeIfLatest({ operationId: 'TEST-operation-2', of: record.seq, retainedHash: 'a'.repeat(64) });
    assert.equal(shown((await readinessAt(world)).check('readiness')), 'PASS');
  });
});

test('each readiness helper and the suspension projection refuse a thirty-third rendered row and 65,537 projected bytes with report_limit_exceeded and no partial rows', async (t) => {
  const limited = async (world, kind) => {
    const run = await readinessAt(world);
    assert.equal(shown(run.check('readiness')), 'FAIL report_limit_exceeded');
    assert.equal(doctorExitCode(run.passed), 1);
    assert.deepEqual(itemLines(run.output, kind), [], 'no partial rows');
    assert.deepEqual(run.context.localReadinessCauses.filter((item) => item.kind === kind), []);
  };
  const compensating = (count) => (live) => { for (let index = 1; index <= count; index += 1) live.admit(storeJob(index), { state: 'compensating' }); };
  await t.test('cleanup rows', async (t) => {
    const full = await storeWorld(t, compensating(32));
    assert.equal(readAdmissionCleanupReport(full.dataDirectory).causes.length, 32);
    assert.equal(itemLines((await readinessAt(full)).output, 'cleanup').length, 32);
    const over = await storeWorld(t, compensating(33));
    assert.deepEqual(readAdmissionCleanupReport(over.dataDirectory), { status: 'report-limit', reason: null });
    await limited(over, 'cleanup');
  });
  await t.test('cleanup bytes', async (t) => {
    const fixed = JSON.stringify({ status: 'ok', cleanupPending: true, causes: [{ jobId: '', code: 'cleanup_compensating' }] }).length;
    const report = async (length) => storeWorld(t, (live) => live.admit('x'.repeat(length), { state: 'compensating' }));
    assert.equal(readAdmissionCleanupReport((await report(MAX_REPORT_BYTES - fixed)).dataDirectory).status, 'ok');
    const over = await report(MAX_REPORT_BYTES - fixed + 1);
    assert.equal(readAdmissionCleanupReport(over.dataDirectory).status, 'report-limit');
    await limited(over, 'cleanup');
  });
  const allocations = (count) => (live) => { for (let index = 1; index <= count; index += 1) admittedAllocation(live, index); };
  const readCapacity = (world) => { Date.now = () => RECORD_NOW_MS; try { return readSellerCapacityReport(world.dataDirectory, { maxRecords: DEFAULT_MAX_RECORDS }); } finally { Date.now = REAL_NOW; } };
  await t.test('capacity rows', async (t) => {
    const full = await storeWorld(t, allocations(32));
    assert.equal(readCapacity(full).allocations.length, 32);
    assert.equal(shown((await readinessAt(full)).check('readiness')), 'PASS');
    const over = await storeWorld(t, allocations(33));
    assert.deepEqual(readCapacity(over), { status: 'report-limit', reason: null });
    await limited(over, 'allocation');
  });
  await t.test('capacity bytes', async (t) => {
    const fixed = JSON.stringify({ status: 'ok', used: 0, allotted: 0, accountingMismatch: false, reconciliation: { state: 'consistent', cause: null }, exhausted: [],
      allocations: [{ jobId: '', ageMs: ADMISSION_AGE_MS }] }).length;
    const report = async (length) => storeWorld(t, (live) => {
      const jobId = 'x'.repeat(length);
      live.admit(jobId);
      live.db.prepare("INSERT INTO kit_allocations (jobId, allocationId, state, rev, record) VALUES (?, 'TEST-allocation', 'live', 1, ?)").run(jobId, JSON.stringify({ slots: {} }));
    });
    assert.equal(readCapacity(await report(MAX_REPORT_BYTES - fixed)).status, 'ok');
    const over = await report(MAX_REPORT_BYTES - fixed + 1);
    assert.equal(readCapacity(over).status, 'report-limit');
    await limited(over, 'allocation');
  });
  await t.test('suspension items', async (t) => {
    const world = await storeWorld(t);
    const items = (count) => Array.from({ length: count }, (_, index) => suspensionItem({ operationId: `TEST-operation-${index}` }));
    const full = await doctorOverItems(world, items(32));
    assert.equal(shown(full.check('readiness')), 'FAIL operation_suspended{TEST-operation-0}');
    assert.equal(itemLines(full.output, 'suspension').length, 32);
    const over = await doctorOverItems(world, items(33));
    assert.equal(shown(over.check('readiness')), 'FAIL report_limit_exceeded');
    assert.deepEqual(itemLines(over.output, 'suspension'), [], 'no partial rows');
  });
  await t.test('suspension bytes', async (t) => {
    const world = await storeWorld(t);
    const fixed = JSON.stringify([suspensionItem({ operationId: '' })]).length;
    const at = await doctorOverItems(world, [suspensionItem({ operationId: 'x'.repeat(MAX_REPORT_BYTES - fixed) })]);
    assert.equal(at.check('readiness').code, 'operation_suspended');
    const over = await doctorOverItems(world, [suspensionItem({ operationId: 'x'.repeat(MAX_REPORT_BYTES - fixed + 1) })]);
    assert.equal(shown(over.check('readiness')), 'FAIL report_limit_exceeded');
    assert.deepEqual(itemLines(over.output, 'suspension'), [], 'no partial rows');
  });
});

test('a missing store before start is not applicable; a missing store with a wire-journal accounting file is dirty; a present unreadable hot-journal, busy store or missing native binding fails without creating files or being called missing', async (t) => {
  const unchanged = async (world, expected, run = () => readinessAt(world)) => {
    const before = treeState(world.parent);
    const result = await run();
    assert.equal(shown(result.check('readiness')), expected);
    assert.deepEqual(treeState(world.parent), before, 'nothing was created or changed');
    return result;
  };
  const journal = (world, mode = 0o700) => { const path = join(world.dataDirectory, 'wire-journal'); mkdirSync(path); chmodSync(path, mode); return path; };
  await t.test('a missing store', async (t) => {
    assert.equal(doctorExitCode((await unchanged(await doctorWorld(t), 'NOT-APPLICABLE-YET store_not_initialized')).passed), 1, 'the other checks still decide the exit');
  });
  for (const name of ['k-TEST-nonce', 'o-TEST-operation']) {
    await t.test(`a missing store with ${name} in the wire journal`, async (t) => {
      const world = await doctorWorld(t);
      writeFileSync(join(journal(world), name), '');
      const run = await unchanged(world, 'FAIL readiness_report_dirty{journal_accounting_present}');
      assert.equal(doctorExitCode(run.passed), 1);
      assert.doesNotMatch(run.output, /TEST-nonce|TEST-operation/, 'no entry name is shown');
    });
  }
  for (const [count, expected] of [[4096, 'NOT-APPLICABLE-YET store_not_initialized'], [4097, 'FAIL report_limit_exceeded']]) {
    await t.test(`a missing store with ${count} other journal names`, async (t) => {
      const world = await doctorWorld(t);
      const path = journal(world);
      for (let index = 0; index < count; index += 1) writeFileSync(join(path, `TEST-${index}`), '');
      await unchanged(world, expected);
    });
  }
  await t.test('a missing store with a symlinked wire journal', async (t) => {
    const world = await doctorWorld(t);
    mkdirSync(join(world.parent, 'journal'), { mode: 0o700 });
    symlinkSync(join(world.parent, 'journal'), join(world.dataDirectory, 'wire-journal'));
    await unchanged(world, 'FAIL readiness_report_unavailable');
  });
  await t.test('a missing store with a wire journal that is not private', async (t) => {
    const world = await doctorWorld(t);
    journal(world, 0o755);
    await unchanged(world, 'FAIL readiness_report_unavailable');
  });
  await t.test('a store with a hot journal', async (t) => {
    const world = await storeWorld(t, (live) => admittedAllocation(live, 1));
    writeFileSync(`${world.store}-journal`, Buffer.alloc(4096, 0xd9), { mode: 0o600 });
    const run = await unchanged(world, 'FAIL readiness_report_unavailable');
    assert.equal(doctorExitCode(run.passed), 1);
  });
  await t.test('a store a running writer holds', async (t) => {
    const world = await storeWorld(t, (live) => admittedAllocation(live, 1));
    const writer = new Database(world.store);
    t.after(() => writer.close());
    writer.exec('BEGIN EXCLUSIVE');
    try { await unchanged(world, 'FAIL readiness_report_unavailable'); } finally { writer.exec('ROLLBACK'); }
  });
  await t.test('a store that is not a regular file', async (t) => {
    const world = await doctorWorld(t);
    mkdirSync(join(world.dataDirectory, 'transport', 'transport.sqlite'), { recursive: true, mode: 0o700 });
    chmodSync(join(world.dataDirectory, 'transport'), 0o700);
    await unchanged(world, 'FAIL readiness_report_unavailable');
  });
  await t.test('a store without the native SQLite binding, through the CLI', async (t) => {
    const world = await storeWorld(t, (live) => admittedAllocation(live, 1));
    const imports = [`--require=${fileURLToPath(new URL('./helpers/doctor-no-sqlite-binding.cjs', import.meta.url))}`, `--import=${NODE_PRELOAD}`].join(' ');
    const before = treeState(world.parent);
    const child = spawnSync(process.execPath, [BIN, 'doctor', '--data-dir', world.dataDirectory], { encoding: 'utf8', env: { PATH: process.env.PATH, NODE_OPTIONS: imports } });
    assert.equal(child.status, 1, child.stderr);
    assert.match(child.stdout, /\nreadiness: FAIL readiness_report_unavailable\n/);
    assert.deepEqual(treeState(world.parent), before);
  });
});

test('doctor with a canonical http RPC root and the approved demos-testnet rpcChainIdentity passes the parser and hands the exact canonical endpoint to the doctor node owner', async (t) => {
  const world = await doctorWorld(t, { rpcUrl: 'http://rpc.example.invalid/', rpcChainIdentity: CHAIN });
  const node = doctorNode(), urls = [], answer = node.fetch;
  node.fetch = (url, init) => { urls.push(String(url)); return answer(url, init); };
  const run = await doctor(world, { node });
  assert.equal(shown(run.check('config')), 'PASS');
  assert.equal(shown(run.check('node-pin')), 'PASS tp1_pin_ok');
  assert.deepEqual([...new Set(urls)], ['http://rpc.example.invalid/']);
});

test('doctor with a canonical http RPC root and a missing or other rpcChainIdentity refuses seller_config_invalid{rpcUrl} before any owner or network access', async (t) => {
  for (const patch of [{}, { rpcChainIdentity: 'd'.repeat(64) }]) {
    const expected = 'FAIL seller_config_invalid{rpcUrl}';
    const world = await doctorWorld(t, { rpcUrl: 'http://rpc.example.invalid/', ...patch });
    const node = doctorNode();
    const run = await doctor(world, { node });
    assert.equal(shown(run.check('config')), expected);
    assert.deepEqual(NODE_CHECKS.map((name) => shown(run.check(name))), NODE_CHECKS.map(() => 'NOT-RUN config_unavailable'));
    assert.deepEqual(node.calls, [], 'no node owner read');
    assert.deepEqual(run.trapped, [], 'no connection');
  }
});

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
  const schema = source('dacs/seller-transport-schema.mjs');
  assert.match(auth, /\nexport function retainedReservationRead\(\{ nonceWindowMs, nowMs \}\)/);
  assert.match(auth, /const retainedReservationCount = \(time\) => \{\n\s+const \{ where, cutoff \} = retainedReservationRead\(\{ nonceWindowMs, nowMs: time \}\);/);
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

test('doctor treats an unpublished Listing as not yet applicable, a recorded but unconfirmed Listing as a failure and an attempt in progress as incomplete', async (t) => {
  const unpublished = { ...(await doctorWorld(t)), listingNode: scriptedNode(null) };
  const notYet = await listingRun(unpublished);
  assert.equal(shown(notYet.check('listing')), 'NOT-APPLICABLE-YET listing_unpublished');
  assert.deepEqual(unpublished.listingNode.calls, [], 'nothing is read for an unpublished Listing');

  const unconfirmed = await runnerWorld(t);
  unconfirmed.listingNode.published = null;
  const failed = await listingRun(unconfirmed);
  assert.equal(shown(failed.check('listing')), 'FAIL listing_publication_unconfirmed{read-failed}');
  assert.match(failed.output, /\nlisting: FAIL listing_publication_unconfirmed\{read-failed\} readCause=\S+\n/);
  assert.equal(doctorExitCode(failed.passed), 1);

  const inProgress = { ...(await doctorWorld(t)), listingNode: scriptedNode(null) };
  const built = signedListing(inProgress.config);
  await publishListingStage(inProgress.dataDirectory, LISTING_ID, 1, built.intent);
  await publishListingStage(inProgress.dataDirectory, LISTING_ID, 2, { presentationSignature: built.presentationSignature });
  const incomplete = await listingRun(inProgress);
  assert.equal(shown(incomplete.check('listing')), 'FAIL listing_publication_incomplete');
  assert.deepEqual(inProgress.listingNode.calls, [], 'an attempt in progress is not read back');
  assert.equal(doctorExitCode(incomplete.passed), 1);

  const disagreeing = await runnerWorld(t);
  await publishListingStage(disagreeing.dataDirectory, LISTING_ID, 1, disagreeing.built.intent);
  assert.equal(await listingShown(disagreeing), 'FAIL listing_records_disagree', 'a stage reader refusal keeps its code');
  assert.deepEqual(disagreeing.listingNode.calls, []);
});

test('doctor fails a confirmed Listing with a missing or mismatched report size and checks text-module services the same way as publish', async (t) => {
  // A Listing without a size takes no orders, so the advice is a new listingId; a size that differs says to restore the service first.
  const missingSize = await runnerWorld(t, { listing: { alter(draft) { delete draft.offering.deliverable.expectedSizeBytes; } } });
  const missingRun = await listingRun(missingSize);
  assert.equal(shown(missingRun.check('listing')), 'FAIL listing_expected_size_mismatch{missing-size}');
  assert.match(missingRun.output, /hint=publish-with-new-listing-id/);
  assert.equal(doctorExitCode(missingRun.passed), 1);

  const wrongSize = await runnerWorld(t, { listing: { alter(draft) { draft.offering.deliverable.expectedSizeBytes = 1024; } } });
  const wrongRun = await listingRun(wrongSize);
  assert.equal(shown(wrongRun.check('listing')), 'FAIL listing_expected_size_mismatch');
  assert.match(wrongRun.output, /hint=restore-published-service/);
  assert.equal(doctorExitCode(wrongRun.passed), 1);

  const changedText = await runnerWorld(t, { origin: 'local-stages' });
  changedText.config.service.text += '!';
  writeConfig(changedText.dataDirectory, changedText.config);
  assert.equal(await listingShown(changedText), 'FAIL listing_expected_size_mismatch');

  // Text module: equal samples match without service.expectedSizeBytes; varying samples require and compare it; mismatch names both numbers.
  const modWorld = await runnerWorld(t);
  const equalMod = join(modWorld.parent, 'doctor-equal.mjs');
  writeFileSync(equalMod, `export default () => ${JSON.stringify(modWorld.config.service.text)};\n`);
  writeConfig(modWorld.dataDirectory, { ...modWorld.config, service: { kind: 'text-module', modulePath: equalMod } });
  assert.equal(await listingShown(modWorld), 'PASS');

  const declaredWrong = modWorld.built.listing.offering.deliverable.expectedSizeBytes + 5;
  writeConfig(modWorld.dataDirectory, { ...modWorld.config, service: { kind: 'text-module', modulePath: equalMod, expectedSizeBytes: declaredWrong } });
  const mismatchRun = await listingRun(modWorld);
  assert.equal(shown(mismatchRun.check('listing')), 'FAIL service_report_size_mismatch{service.expectedSizeBytes}');
  assert.match(mismatchRun.output, new RegExp(`declaredBytes=${declaredWrong}`));
  assert.match(mismatchRun.output, /hint=restore-published-service/);
  assert.match(mismatchRun.output, new RegExp(`measuredBytes=${modWorld.built.listing.offering.deliverable.expectedSizeBytes}`));

  const varyingMod = join(modWorld.parent, 'doctor-varying.mjs');
  writeFileSync(varyingMod, `let n = 0; export default () => 'v'.repeat(++n * 5);\n`);
  writeConfig(modWorld.dataDirectory, { ...modWorld.config, service: { kind: 'text-module', modulePath: varyingMod } });
  assert.equal(await listingShown(modWorld), 'FAIL service_report_size_required{service.expectedSizeBytes}');

  writeConfig(modWorld.dataDirectory, { ...modWorld.config, service: { kind: 'text-module', modulePath: varyingMod, expectedSizeBytes: modWorld.built.listing.offering.deliverable.expectedSizeBytes } });
  assert.equal(await listingShown(modWorld), 'PASS');

  const largeMod = join(modWorld.parent, 'doctor-large.mjs');
  writeFileSync(largeMod, "export default () => 'x'.repeat(17_000);\n");
  writeConfig(modWorld.dataDirectory, { ...modWorld.config, service: { kind: 'text-module', modulePath: largeMod, expectedSizeBytes: modWorld.built.listing.offering.deliverable.expectedSizeBytes } });
  assert.equal(await listingShown(modWorld), 'FAIL service_report_invalid{service.modulePath}');
});

test('a configured publicOrigin or represented term that differs from the authenticated published Listing fails doctor with listing_terms_differ naming it', async (t) => {
  const changes = [
    [{ publicOrigin: 'https://other.example.test' }, 'publicEndpoint'],
    [{ listing: { title: 'TEST changed title' } }, 'title'],
    [{ listing: { priceDem: '2.00' } }, 'priceDem'],
    [{ publicOrigin: 'https://other.example.test', listing: { description: 'TEST changed description', tags: ['other'] } }, 'description,publicEndpoint,tags'],
  ];
  for (const [change, named] of changes) {
    const world = await runnerWorld(t);
    writeConfig(world.dataDirectory, { ...world.config, ...change, listing: { ...world.config.listing, ...change.listing } });
    const run = await listingRun(world);
    assert.equal(shown(run.check('listing')), `FAIL listing_terms_differ{${named}}`);
    assert.ok(world.listingNode.calls.includes('getTxByHash'), `${named}: the Listing was read back before its terms were compared`);
    assert.ok(run.output.includes(`\nlisting: FAIL listing_terms_differ{${named}}\n`));
    assert.equal(doctorExitCode(run.passed), 1);
  }
  assert.equal(await listingShown(await runnerWorld(t)), 'PASS', 'the unchanged control passes');
});

test("doctor's Listing check uses stage 5's retained Listing and reference for both origins, re-reads it freshly, and fails on a reference, seller or terms mismatch; an adopted stage 5 without stages 1–4, with every local anchor, source and wallet journal empty, passes and is not reported incomplete", async (t) => {
  for (const origin of ['adopted', 'local-stages']) {
    const world = await runnerWorld(t, { origin });
    for (const round of [1, 2]) {
      world.listingNode.calls.length = 0;
      const run = await listingRun(world);
      assert.equal(shown(run.check('listing')), 'PASS', `${origin}, run ${round}`);
      assert.deepEqual(run.check('listing').evidence, { version: 1, address: world.published.logicalAddress, origin });
      assert.ok(world.listingNode.calls.includes('getTxByHash'), `${origin}, run ${round}: the CREATE is read afresh`);
    }
  }

  const otherReference = await runnerWorld(t, { stage5: (fields) => { fields.reference = { ...fields.reference, transactionRef: { ...fields.reference.transactionRef, value: 'e'.repeat(64) } }; } });
  assert.equal(await listingShown(otherReference), 'FAIL listing_publication_unconfirmed{reference-differs}');

  const otherSeller = await runnerWorld(t, { stage5: (fields, world) => {
    const listing = signedListing(world.config, { signer: buyer }).listing;
    Object.assign(fields, { listing, logicalAddress: logicalListingAddress(listing), contentHash: contentHash(listing) });
  } });
  assert.equal(await listingShown(otherSeller), 'FAIL listing_terms_differ{seller}');
  assert.deepEqual(otherSeller.listingNode.calls, [], "another seller's Listing is not read back");

  const otherTerms = await runnerWorld(t);
  writeConfig(otherTerms.dataDirectory, { ...otherTerms.config, listing: { ...otherTerms.config.listing, title: 'TEST changed title' } });
  assert.equal(await listingShown(otherTerms), 'FAIL listing_terms_differ{title}');

  const adopted = await runnerWorld(t);
  assert.deepEqual(readdirSync(adopted.dataDirectory, { recursive: true }).sort(),
    ['listing', join('listing', LISTING_ID), join('listing', LISTING_ID, '5-published.json'), 'seller-key.json', 'seller.json'], 'stage 5 alone, and no anchor, source or wallet journal');
  const run = await listingRun(adopted);
  assert.equal(shown(run.check('listing')), 'PASS');
  assert.equal(run.check('listing').evidence.origin, 'adopted');
});

test('check 11 fails, never reporting a confirmed Listing, when stage 5 and the chain hold a Listing whose component signature is missing, malformed, by another signer or cryptographically invalid, inside an authentically signed CREATE whose receipt authenticates; the valid control passes', async (t) => {
  for (const [name, change] of Object.entries(UNSIGNED_VARIANTS)) {
    const world = await runnerWorld(t, { change });
    assert.equal(signedListingValid(world.stored, seller.claim), false, name);
    const reader = createPassiveListingReader({ endpoint: RPC_URL, fetchImpl: world.listingNode.fetch });
    const outer = await reader.readPublishedListing({ logicalAddress: world.published.logicalAddress, writer: seller.claim });
    await reader.close();
    assert.deepEqual({ status: outer.status, state: outer.receipt.state, disposition: outer.receipt.observationDisposition },
      { status: 'present', state: 'finalized', disposition: 'established' }, `${name}: the CREATE authenticates`);
    const run = await listingRun(world);
    assert.equal(shown(run.check('listing')), 'FAIL listing_publication_unconfirmed{listing-invalid}', name);
    assert.equal(run.output.includes('listing: PASS'), false, `${name}: no confirmed Listing is reported`);
  }
  assert.equal(await listingShown(await runnerWorld(t)), 'PASS', 'the valid control passes');
});

test('doctor reads the published Listing from the configured HTTPS root or an HTTP root pinned to the approved chain', async (t) => {
  for (const config of [{ rpcUrl: RPC_URL }, { rpcUrl: 'http://rpc.example.invalid/', rpcChainIdentity: CHAIN }]) {
    const world = await runnerWorld(t, { config });
    const urls = [];
    world.listingNode.answer = (_message, { url }) => { urls.push(String(url)); };

    const run = await listingRun(world);
    assert.equal(shown(run.check('node-pin')), 'PASS tp1_pin_ok', config.rpcUrl);
    assert.equal(shown(run.check('listing')), 'PASS', config.rpcUrl);
    assert.ok(world.listingNode.calls.includes('getTxByHash'), `the CREATE is read from ${config.rpcUrl}`);
    assert.ok(urls.length > 0 && urls.every((url) => url.startsWith(config.rpcUrl)), `every Listing read goes to ${config.rpcUrl}`);
  }
});
