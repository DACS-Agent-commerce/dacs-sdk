// `dacs-seller doctor`, the read-only preflight: each check's own result, the order of checks, which checks stop which, and
// that doctor signs, writes, locks and creates nothing. The node is a scripted TP-1 node answering the process fetch behind
// the no-network trap; certificates and keys are made at test time.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { chmodSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { identityDouble, mnemonicFor } from './helpers/init-identity-fixture.mjs';
import { CEILING_OS, RECORD_ENDPOINT, RECORD_NOW_MS, doctorNode, doctorWorld, makeCertificate, makePrivateKey, nodeAnswer, runDoctorWith } from './helpers/doctor-world.mjs';
import { SELLER_SEED } from './helpers/listing-publish-world.mjs';

const { CERT_RENEWAL_MARGIN_DAYS, doctorExitCode, keyFailure, renderDoctorReport, runDoctor } = await import('../src/cli/doctor.mjs');
const { SellerKeyError } = await import('../src/seller-key.mjs');
const { runtimeSupported } = await import('../src/seller-runtime.mjs');

const PACKAGE_DIRECTORY = fileURLToPath(new URL('../', import.meta.url));
const BIN = join(PACKAGE_DIRECTORY, 'bin', 'dacs-seller.mjs');
const NODE_PRELOAD = new URL('./helpers/doctor-node-preload.mjs', import.meta.url).href;
const GUARD_FIXTURE = new URL('./helpers/kit-guard-fixture.mjs', import.meta.url).href;
const REFUSED_LOADER = new URL('./helpers/doctor-refused-approval-loader.mjs', import.meta.url).href;
const CHAIN = TP1_APPROVED_IDENTITY_RECORD.chainIdentity;
const DAY_MS = 86_400_000;
const AUTHORITY_REPLY_MAX_BYTES = 4 * 1024 * 1024;
const BALANCE_REPLY_MAX_BYTES = 65_536;
const TLS_FILE_MAX_BYTES = 65_536;
const PREFLIGHT = ['config', 'data-directory', 'seller-key', 'operation-guard', 'kill', 'runtime', 'node-pin', 'node-qualification', 'balance', 'tls',
  'served-certificate', 'signed-discovery'];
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

// Counts every node:crypto signature made while `run` runs.
async function countingSignatures(run) {
  const original = { sign: crypto.sign, createSign: crypto.createSign };
  let signatures = 0;
  crypto.sign = (...args) => { signatures += 1; return original.sign(...args); };
  crypto.createSign = (...args) => { signatures += 1; return original.createSign(...args); };
  syncBuiltinESMExports();
  try { return { result: await run(), signatures: () => signatures }; } finally {
    Object.assign(crypto, original);
    syncBuiltinESMExports();
  }
}

// Runs the packed-layout bin in a child: `doctor --data-dir <dataDirectory>`, with the scripted node preloaded and, when
// `guard` is true, the guard fixture too.
function runCli(dataDirectory, { guard = false } = {}) {
  const imports = [...(guard ? [GUARD_FIXTURE] : []), NODE_PRELOAD].map((url) => `--import=${url}`).join(' ');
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
    'NOT-APPLICABLE-YET served certificate checked by doctor --running', 'NOT-APPLICABLE-YET running_check', 'NOT-APPLICABLE-YET running_check']);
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
  assert.ok(run.context.checks.filter((check) => check.status === 'NOT-APPLICABLE-YET').every((check) => ['tls', 'served-certificate', 'signed-discovery'].includes(check.name)));
});

test('doctor reports the operation guard off as a failed check and exits 1', async (t) => {
  const world = await doctorWorld(t);
  const child = runCli(world.dataDirectory);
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
  // A copy of the package's source and records whose node_modules links every dependency the checkout resolves (the package's
  // own first, then the workspace's), so only the packaged record files the case changes differ.
  const copied = (t) => {
    const copy = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-doctor-package-')));
    t.after(() => rmSync(copy, { recursive: true, force: true }));
    for (const name of ['src', 'vectors', 'package.json']) cpSync(join(PACKAGE_DIRECTORY, name), join(copy, name), { recursive: true });
    const linked = new Set();
    for (const modules of [join(PACKAGE_DIRECTORY, 'node_modules'), join(PACKAGE_DIRECTORY, '..', '..', 'node_modules')]) {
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
      assert.deepEqual([...NODE_CHECKS, 'tls'].map((check) => shown(run.check(check))), [...NODE_CHECKS, 'tls'].map(() => 'NOT-RUN config_unavailable'));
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
