import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { register } from 'node:module';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DACS_STANDARD_PIN } from '@kynesyslabs/dacs';
import { MODULE_NAMES, PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';
import {
  TESTNET_PROFILE_TP1,
  TP1_APPROVED_IDENTITY_RECORD,
  TP1_BASE_REVISION,
  TP1_PROFILE_ID,
  TP1_PROFILE_REVISION,
  TP1_REFUSED_FIXTURE_CHAIN_IDENTITIES,
} from '@kynesyslabs/dacs/wire';
// The profile doctor assertions run under the two-sided seller mode; the ordinary TP-1 check runs in a clean child process.
register('../../../test/kit-client/whole-purchase-mode.mjs', import.meta.url);
const { SELLER_PROFILE } = await import('../src/dacs/session-admission.mjs');
const {
  SELLER_CONFIG_FILE,
  SELLER_KEY_FILE,
  SellerConfigError,
  parseSellerConfig,
  readBoundSellerConfig,
  verifyPackagedProfile,
} = await import('../src/cli/config.mjs');
const { doctorExitCode, runDoctor } = await import('../src/cli/doctor.mjs');
const { runInit } = await import('../src/cli/init.mjs');
const { main } = await import('../src/cli/main.mjs');
const { doctorNode, doctorWorld, runDoctorWith } = await import('./helpers/doctor-world.mjs');
const { identityDouble } = await import('./helpers/init-identity-fixture.mjs');
const { SELLER_SEED } = await import('./helpers/listing-publish-world.mjs');
const { PACKAGE_PARTS } = await import('./helpers/package-under-test.mjs');
const { examples } = await import('../../../test/ingress/cases/v2/stand-in.mjs');

const BIN = fileURLToPath(new URL('../bin/dacs-seller.mjs', import.meta.url));
const GUARD_FIXTURE = new URL('./helpers/kit-guard-fixture.mjs', import.meta.url).href;
const PROFILE_PATH = fileURLToPath(new URL('../PROFILE.json', import.meta.url));
const IDENTITY = identityDouble(SELLER_SEED);
const ENCODER = new TextEncoder();
const PREFLIGHT = [
  'config', 'profile', 'data-directory', 'seller-key', 'operation-guard', 'kill', 'runtime',
  'node-pin', 'node-qualification', 'balance', 'tls', 'listing', 'readiness', 'wallet-journals',
  'served-certificate', 'signed-discovery',
];

const toBytes = (value) => Buffer.from(JSON.stringify(value));
const matchingProfile = () => ({
  id: TP1_PROFILE_ID,
  revision: PHASE1_PROFILE_REVISION,
  standardRevision: DACS_STANDARD_PIN,
  documentVersions: { ...PHASE1_MODULE_VERSIONS },
  chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity,
  policyDigest: '1'.repeat(64),
  enabled: false,
});
const baseConfig = () => ({
  format: 'dacs-seller-config/v1',
  dataDirectory: '/TEST-seller',
  keyPath: '/TEST-seller/seller-key.json',
  rpcUrl: 'https://rpc.example.invalid/',
  publicOrigin: 'https://seller.example.invalid',
  listener: { mode: 'proxy', host: '127.0.0.1', port: 8080 },
  directoryOrigin: null,
  listing: {
    listingId: 'TEST-listing',
    displayName: 'TEST seller',
    title: 'TEST text',
    description: 'TEST description',
    category: 'test.text',
    tags: ['test'],
    priceDem: '1.00',
    deadlineSecAfterCommit: 3600,
  },
  service: { kind: 'fixed-text', text: 'TEST response' },
  sellerApproval: { mode: 'policy' },
});
const captureIo = () => {
  const output = { stdout: '', stderr: '' };
  const io = {
    stdout: { write: (chunk) => { output.stdout += chunk; } },
    stderr: { write: (chunk) => { output.stderr += chunk; } },
  };
  return { output, io };
};
const makeTempDir = (t, prefix = 'TEST-ingress-cli-') => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const makeTrapIdentity = () => {
  let calls = 0;
  const fail = (name) => () => { calls += 1; throw new Error(`unexpected identity.${name}`); };
  return {
    get calls() { return calls; },
    identity: {
      generateWalletMnemonic: fail('generateWalletMnemonic'),
      validateMnemonic: fail('validateMnemonic'),
      deriveWalletIdentity: fail('deriveWalletIdentity'),
    },
  };
};
const runCliChild = (args, { guard = false, twoSidedImport = null, env = {} } = {}) => spawnSync(
  process.execPath,
  [BIN, ...args],
  {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      // `start` loads Node's own SQLite, whose notice is not part of the command's answer.
      NODE_NO_WARNINGS: '1',
      ...((guard || twoSidedImport) ? { NODE_OPTIONS: [guard && `--import=${GUARD_FIXTURE}`, twoSidedImport && `--import=${twoSidedImport}`].filter(Boolean).join(' ') } : {}),
      ...env,
    },
  },
);
const runCapturedDoctor = async (options) => {
  let output = '';
  const res = await runDoctor({ ...options, stdout: { write: (chunk) => { output += chunk; } } }, options.testDependencies);
  return { ...res, output };
};

test('seller config accepts an exact optional profile block and refuses every mismatch in order', async (t) => {
  const parsed = parseSellerConfig(toBytes({ ...baseConfig(), profile: matchingProfile() }));
  assert.deepEqual(parsed.profile, matchingProfile());

  const mismatches = [
    ['id', { ...matchingProfile(), id: 'other-id' }, 'profile_id_mismatch', 'profile.id'],
    ['revision', { ...matchingProfile(), revision: 'other-rev' }, 'profile_revision_mismatch', 'profile.revision'],
    ['standardRevision', { ...matchingProfile(), standardRevision: '0'.repeat(40) }, 'profile_standard_revision_mismatch', 'profile.standardRevision'],
    ['documentVersions', { ...matchingProfile(), documentVersions: { ...PHASE1_MODULE_VERSIONS, CORE: '0.9' } }, 'profile_versions_mismatch', 'profile.documentVersions'],
    ['chainIdentity other', { ...matchingProfile(), chainIdentity: 'a'.repeat(64) }, 'profile_chain_mismatch', 'profile.chainIdentity'],
    ['chainIdentity fixture', { ...matchingProfile(), chainIdentity: TP1_REFUSED_FIXTURE_CHAIN_IDENTITIES[0] }, 'profile_chain_mismatch', 'profile.chainIdentity'],
    ['chainIdentity refused', { ...matchingProfile(), chainIdentity: '834375ad6381d9eedbaea18bfe841416fe680e00fa74b09ab711fde45d08e8e2' }, 'profile_chain_mismatch', 'profile.chainIdentity'],
    ['enabled', { ...matchingProfile(), enabled: true }, 'profile_candidate_not_enabled', 'profile.enabled'],
    // Earlier field mismatch wins when multiple fields disagree.
    ['id before revision', { ...matchingProfile(), id: 'other-id', revision: 'other-rev' }, 'profile_id_mismatch', 'profile.id'],
    ['revision before standardRevision', { ...matchingProfile(), revision: 'other-rev', standardRevision: '0'.repeat(40) }, 'profile_revision_mismatch', 'profile.revision'],
    ['standardRevision before versions', { ...matchingProfile(), standardRevision: '0'.repeat(40), documentVersions: { ...PHASE1_MODULE_VERSIONS, CORE: '0.9' } }, 'profile_standard_revision_mismatch', 'profile.standardRevision'],
    ['versions before chainIdentity', { ...matchingProfile(), documentVersions: { ...PHASE1_MODULE_VERSIONS, CORE: '0.9' }, chainIdentity: 'a'.repeat(64) }, 'profile_versions_mismatch', 'profile.documentVersions'],
    ['chainIdentity before enabled', { ...matchingProfile(), chainIdentity: 'a'.repeat(64), enabled: true }, 'profile_chain_mismatch', 'profile.chainIdentity'],
  ];

  for (const [label, profile, code, field] of mismatches) {
    assert.throws(
      () => parseSellerConfig(toBytes({ ...baseConfig(), profile })),
      (error) => error instanceof SellerConfigError && error.code === code && error.field === field,
      label,
    );
  }

  const world = await doctorWorld(t, { clockUncertaintyMs: 0, maxFutureSkewMs: 1 });
  writeFileSync(join(world.dataDirectory, SELLER_CONFIG_FILE), JSON.stringify({
    ...world.config,
    profile: { ...matchingProfile(), policyDigest: '2'.repeat(64) },
  }));
  const trap = makeTrapIdentity();
  const run = await runCapturedDoctor({
    dataDirectory: world.dataDirectory,
    identity: trap.identity,
    testDependencies: { localPolicyDigests: ['1'.repeat(64)] },
  });
  assert.equal(run.passed, false);
  assert.equal(doctorExitCode(run.passed), 1);
  assert.equal(trap.calls, 0);
  assert.equal(run.context.sellerClaim, null);
  assert.equal(run.context.checks[1].name, 'profile');
  assert.equal(run.context.checks[1].status, 'FAIL');
  assert.equal(run.context.checks[1].code, 'profile_policy_mismatch');
  assert.equal(run.context.checks[1].detail, 'profile.policyDigest');
  assert.match(run.output, /\nprofile: FAIL profile_policy_mismatch\{profile\.policyDigest\} [^\n]*cause=conflict effect=none next=operator\n/);
  assert.deepEqual(run.context.checks.slice(2).map((c) => `${c.status} ${c.code}`), PREFLIGHT.slice(2).map(() => 'NOT-RUN profile_refused'));
});

test('seller config refuses unknown keys at every level and malformed profile shapes; only the profile block hides the key', async (t) => {
  const marker = 'f00dfeed';
  const unknownKeyCases = [
    [`extra_${marker}`, (cfg) => { cfg[`extra_${marker}`] = 1; }],
    [`listener.extra_${marker}`, (cfg) => { cfg.listener[`extra_${marker}`] = 1; }],
    [`listing.extra_${marker}`, (cfg) => { cfg.listing[`extra_${marker}`] = 1; }],
    [`service.extra_${marker}`, (cfg) => { cfg.service[`extra_${marker}`] = 1; }],
    [`sellerApproval.extra_${marker}`, (cfg) => { cfg.sellerApproval[`extra_${marker}`] = 1; }],
    [`delegatedSessions.extra_${marker}`, (cfg) => { cfg.delegatedSessions = { encryptionKeyPath: '/TEST-seller/seller-session-key.json', [`extra_${marker}`]: 1 }; }],
    ['profile', (cfg) => { cfg.profile = { ...matchingProfile(), [`extra_${marker}`]: 1 }; }],
    ['profile.documentVersions', (cfg) => { cfg.profile = { ...matchingProfile(), documentVersions: { ...PHASE1_MODULE_VERSIONS, [`extra_${marker}`]: '0.1' } }; }],
  ];
  for (const [expectedField, mutate] of unknownKeyCases) {
    const cfg = baseConfig();
    mutate(cfg);
    assert.throws(
      () => parseSellerConfig(toBytes(cfg)),
      (error) => {
        assert.equal(error.code, 'seller_config_invalid');
        assert.equal(error.field, expectedField);
        assert.equal(error.message.includes(marker), !expectedField.startsWith('profile'), expectedField);
        return true;
      },
      expectedField,
    );
  }

  assert.throws(
    () => parseSellerConfig(Buffer.from(`{"secret_num_${marker}":1e999}`)),
    (error) => {
      assert.equal(error.code, 'seller_config_invalid');
      assert.equal(error.field, `secret_num_${marker}`);
      return true;
    },
  );

  const malformedProfiles = [
    ['profile', null],
    ['profile', []],
    ['profile', 'bad'],
    ['profile.id', { id: '' }],
    ['profile.id', { id: `bad ${marker}` }],
    ['profile.revision', { revision: 42 }],
    ['profile.standardRevision', { standardRevision: 'not-hex' }],
    ['profile.standardRevision', { standardRevision: 'A'.repeat(40) }],
    ['profile.documentVersions', { documentVersions: { CORE: '0.3' } }],
    ['profile.documentVersions', { documentVersions: { ...PHASE1_MODULE_VERSIONS, CORE: 0.3 } }],
    ['profile.chainIdentity', { chainIdentity: 'bad-hex' }],
    ['profile.policyDigest', { policyDigest: 'Z'.repeat(64) }],
    ['profile.enabled', { enabled: 'true' }],
  ];
  for (const [expectedField, profile] of malformedProfiles) {
    assert.throws(
      () => parseSellerConfig(toBytes({ ...baseConfig(), profile })),
      (error) => {
        assert.equal(error.code, 'seller_config_invalid');
        assert.equal(error.field, expectedField);
        assert.ok(!error.message.includes(marker));
        return true;
      },
      `${expectedField}: ${JSON.stringify(profile)}`,
    );
  }

  const world = await doctorWorld(t);
  writeFileSync(join(world.dataDirectory, SELLER_CONFIG_FILE), JSON.stringify({ ...world.config, [`extra_${marker}`]: 1 }));
  // An ordinary doctor names the refused key, as Phase 0 does; its value stays out.
  const ordinaryConfigChild = spawnSync(process.execPath, [...process.execArgv, '--input-type=module', '-e', `
    import { runDoctor } from ${JSON.stringify(new URL('../src/cli/doctor.mjs', import.meta.url).href)};
    import { identityDouble } from ${JSON.stringify(new URL('./helpers/init-identity-fixture.mjs', import.meta.url).href)};
    import { SELLER_SEED } from ${JSON.stringify(new URL('./helpers/listing-publish-world.mjs', import.meta.url).href)};
    let output = '';
    await runDoctor({ dataDirectory: ${JSON.stringify(world.dataDirectory)}, stdout: { write: (c) => { output += c; } }, identity: identityDouble(SELLER_SEED) });
    process.stdout.write(output);
  `], { encoding: 'utf8' });
  assert.equal(ordinaryConfigChild.status, 0, ordinaryConfigChild.stderr);
  assert.ok(ordinaryConfigChild.stdout.includes(`config: FAIL seller_config_invalid{extra_${marker}}`));
  const { output, io } = captureIo();
  const status = await main(['status', '--data-dir', world.dataDirectory], io);
  assert.equal(status, 1);
  assert.deepEqual(JSON.parse(output.stderr), { code: 'seller_config_invalid', field: `extra_${marker}` });
});

test('packaged PROFILE.json check refuses missing, symlink, oversized, BOM, malformed and drifted copies', async (t) => {
  assert.ok(PACKAGE_PARTS.includes('PROFILE.json'));
  const dir = makeTempDir(t);
  const validText = readFileSync(PROFILE_PATH, 'utf8');
  const valid = JSON.parse(validText);

  const missingPath = join(dir, 'missing.json');
  assert.deepEqual(await verifyPackagedProfile(missingPath), {
    code: 'profile_file_unavailable', cause: 'unavailable', effect: 'none', next: 'operator', field: 'PROFILE.json',
  });

  const targetPath = join(dir, 'target.json');
  const linkPath = join(dir, 'link.json');
  writeFileSync(targetPath, validText);
  symlinkSync(targetPath, linkPath);
  assert.deepEqual(await verifyPackagedProfile(linkPath), {
    code: 'profile_file_unavailable', cause: 'unavailable', effect: 'none', next: 'operator', field: 'PROFILE.json',
  });

  const dirPath = join(dir, 'folder.json');
  mkdirSync(dirPath);
  assert.deepEqual(await verifyPackagedProfile(dirPath), {
    code: 'profile_file_unavailable', cause: 'unavailable', effect: 'none', next: 'operator', field: 'PROFILE.json',
  });

  const oversizedPath = join(dir, 'oversized.json');
  writeFileSync(oversizedPath, validText + ' '.repeat(65_537 - validText.length));
  assert.deepEqual(await verifyPackagedProfile(oversizedPath), {
    code: 'profile_file_invalid', cause: 'invalid', effect: 'none', next: 'operator', field: 'PROFILE.json',
  });

  const bomPath = join(dir, 'bom.json');
  writeFileSync(bomPath, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(validText)]));
  assert.deepEqual(await verifyPackagedProfile(bomPath), {
    code: 'profile_file_invalid', cause: 'invalid', effect: 'none', next: 'operator', field: 'PROFILE.json',
  });

  const malformedPath = join(dir, 'malformed.json');
  writeFileSync(malformedPath, '{');
  assert.deepEqual(await verifyPackagedProfile(malformedPath), {
    code: 'profile_file_invalid', cause: 'invalid', effect: 'none', next: 'operator', field: 'PROFILE.json',
  });

  const wrongRevPath = join(dir, 'wrong-rev.json');
  writeFileSync(wrongRevPath, JSON.stringify({ ...valid, standardRevision: '0'.repeat(40) }));
  assert.deepEqual(await verifyPackagedProfile(wrongRevPath), {
    code: 'profile_standard_revision_mismatch', cause: 'conflict', effect: 'none', next: 'operator', field: 'PROFILE.json',
  });

  const wrongVersionPath = join(dir, 'wrong-version.json');
  writeFileSync(wrongVersionPath, JSON.stringify({ ...valid, documentVersions: { ...valid.documentVersions, CORE: '0.9' } }));
  assert.deepEqual(await verifyPackagedProfile(wrongVersionPath), {
    code: 'profile_versions_mismatch', cause: 'conflict', effect: 'none', next: 'operator', field: 'PROFILE.json',
  });

  assert.equal(await verifyPackagedProfile(PROFILE_PATH), null);
});

test('seller doctor checks the profile at index 1 before seller-key and opens no key, store, lock or network on profile refusal', async (t) => {
  const healthyWorld = await doctorWorld(t);
  // An ordinary TP-1 doctor (without the two-sided mode hook) has no profile row; two-sided doctor includes it at index 1.
  const packaged = { profilePath: fileURLToPath(new URL('../PROFILE.json', import.meta.url)) };
  const withProfile = (input) => runDoctor(input, packaged);
  const ordinaryChild = spawnSync(process.execPath, [...process.execArgv, '--input-type=module', '-e', `
    import { runDoctor } from ${JSON.stringify(new URL('../src/cli/doctor.mjs', import.meta.url).href)};
    import { identityDouble } from ${JSON.stringify(new URL('./helpers/init-identity-fixture.mjs', import.meta.url).href)};
    import { SELLER_SEED } from ${JSON.stringify(new URL('./helpers/listing-publish-world.mjs', import.meta.url).href)};
    import { runDoctorWith } from ${JSON.stringify(new URL('./helpers/doctor-world.mjs', import.meta.url).href)};
    const res = await runDoctorWith({ dataDirectory: ${JSON.stringify(healthyWorld.dataDirectory)}, runDoctor, identity: identityDouble(SELLER_SEED) });
    process.stdout.write(JSON.stringify(res.context.checks.map((c) => c.name)));
  `], { encoding: 'utf8' });
  assert.equal(ordinaryChild.status, 0, ordinaryChild.stderr);
  assert.deepEqual(JSON.parse(ordinaryChild.stdout), PREFLIGHT.filter((name) => name !== 'profile'));
  const healthyRun = await runDoctorWith({ dataDirectory: healthyWorld.dataDirectory, identity: IDENTITY, runDoctor: withProfile });
  assert.deepEqual(healthyRun.context.checks.map((c) => c.name), PREFLIGHT);
  assert.equal(healthyRun.context.checks[1].name, 'profile');
  assert.equal(healthyRun.context.checks[1].status, 'PASS');
  assert.equal(healthyRun.context.checks[1].code, 'profile_candidate');
  assert.match(
    healthyRun.output,
    new RegExp(`\nprofile: PASS profile_candidate id=${TP1_PROFILE_ID} revision=${TP1_PROFILE_REVISION} standard=${DACS_STANDARD_PIN} versions=CORE:0\\.3,DACS-1:0\\.7,DACS-2:0\\.6,DACS-3:0\\.5,DACS-4:0\\.8,DACS-5:0\\.5 state=candidate enabled=false\n`),
  );

  // Directory mismatch short-circuits using CHECK_ORDER, keeping 'profile' at index 1.
  const mismatchWorld = await doctorWorld(t);
  const otherDir = join(mismatchWorld.parent, 'other');
  writeFileSync(join(mismatchWorld.dataDirectory, SELLER_CONFIG_FILE), JSON.stringify({
    ...mismatchWorld.config,
    dataDirectory: otherDir,
    keyPath: join(otherDir, SELLER_KEY_FILE),
  }));
  const mismatchRun = await runDoctorWith({ dataDirectory: mismatchWorld.dataDirectory, identity: makeTrapIdentity().identity, runDoctor: withProfile });
  assert.deepEqual(mismatchRun.context.checks.map((c) => c.name), PREFLIGHT);
  assert.deepEqual(mismatchRun.context.checks.slice(1).map((c) => `${c.status} ${c.code}`), PREFLIGHT.slice(1).map(() => 'NOT-RUN config_directory_mismatch'));

  const dir = makeTempDir(t);
  const tamperedProfile = join(dir, 'PROFILE.json');
  writeFileSync(tamperedProfile, JSON.stringify({ standardRevision: '0'.repeat(40), documentVersions: PHASE1_MODULE_VERSIONS }));

  const cases = [
    ['tampered PROFILE.json', () => {}, { testDependencies: { profilePath: tamperedProfile } }, 'FAIL', 'profile_standard_revision_mismatch', 'conflict', 'operator', 'PROFILE.json'],
    ['seller.json#profile enabled true', (w) => writeFileSync(join(w.dataDirectory, SELLER_CONFIG_FILE), JSON.stringify({ ...w.config, profile: { ...matchingProfile(), enabled: true } })), {}, 'FAIL', 'profile_candidate_not_enabled', 'denied', 'stop', 'profile.enabled'],
    ['malformed seller.json#profile', (w) => writeFileSync(join(w.dataDirectory, SELLER_CONFIG_FILE), JSON.stringify({ ...w.config, profile: 'bad' })), {}, 'FAIL', 'seller_config_invalid', 'invalid', 'stop', 'profile'],
    ['enable true on candidate', () => {}, { enable: true }, 'FAIL', 'PROFILE-CANDIDATE-NOT-ENABLED', 'denied', 'stop', undefined],
    ['disagreeing localPolicyDigests', () => {}, { testDependencies: { localPolicyDigests: ['1'.repeat(64), '2'.repeat(64)] } }, 'FAIL', 'profile_policy_mismatch', 'conflict', 'operator', undefined],
    ['unsupported profileKind', () => {}, { testDependencies: { profileKind: 'other' } }, 'UNSUPPORTED', 'unsupported-kind', 'unsupported', 'stop', undefined],
  ];

  for (const [label, mutate, extraOptions, expectedStatus, expectedCode, expectedCause, expectedNext, expectedDetail] of cases) {
    await t.test(label, async (t) => {
      const world = await doctorWorld(t);
      mutate(world);
      const trap = makeTrapIdentity();
      const node = doctorNode();
      const run = await runDoctorWith({
        dataDirectory: world.dataDirectory,
        identity: trap.identity,
        node,
        runDoctor: (input) => runDoctor({ ...input, ...extraOptions }, extraOptions.testDependencies),
      });
      assert.equal(run.passed, false);
      assert.equal(doctorExitCode(run.passed), 1);
      assert.equal(trap.calls, 0);
      assert.equal(run.context.sellerClaim, null);
      assert.deepEqual(node.calls, []);
      assert.equal(run.context.checks[1].name, 'profile');
      assert.equal(run.context.checks[1].status, expectedStatus);
      assert.equal(run.context.checks[1].code, expectedCode);
      assert.equal(run.context.checks[1].detail, expectedDetail);
      assert.equal(run.context.checks[1].evidence.cause, expectedCause);
      assert.equal(run.context.checks[1].evidence.effect, 'none');
      assert.equal(run.context.checks[1].evidence.next, expectedNext);
      assert.deepEqual(
        run.context.checks.slice(2).map((c) => `${c.status} ${c.code}`),
        PREFLIGHT.slice(2).map(() => 'NOT-RUN profile_refused'),
      );
    });
  }
});

test('every seller command including init refuses a mismatched local profile or drifted PROFILE.json with five-field stderr JSON before creating or opening directories, keys, stores or locks', async (t) => {
  const dir = makeTempDir(t);
  const tamperedProfile = join(dir, 'PROFILE.json');
  writeFileSync(tamperedProfile, JSON.stringify({ standardRevision: '0'.repeat(40), documentVersions: PHASE1_MODULE_VERSIONS }));

  // 1. runInit with absent dataDirectory and tampered PROFILE.json creates no directory and makes 0 identity calls.
  const absentDir = join(dir, 'absent-seller');
  const trapAbsent = makeTrapIdentity();
  await assert.rejects(
    runInit({ dataDirectory: absentDir, identity: trapAbsent.identity, stdout: { write() {} } }, { profilePath: tamperedProfile }),
    (error) => error instanceof SellerConfigError && error.code === 'profile_standard_revision_mismatch' && error.field === 'PROFILE.json',
  );
  assert.equal(trapAbsent.calls, 0);
  assert.ok(!readdirSync(dir).includes('absent-seller'));

  // 2. runInit rerun with existing mismatched seller.json and no seller-key.json publishes no key and makes 0 identity calls.
  const rerunDir = join(dir, 'rerun-seller');
  mkdirSync(rerunDir, { mode: 0o700 });
  const badConfigText = JSON.stringify({
    ...baseConfig(),
    dataDirectory: rerunDir,
    keyPath: join(rerunDir, SELLER_KEY_FILE),
    profile: { ...matchingProfile(), revision: 'other-rev' },
  });
  writeFileSync(join(rerunDir, SELLER_CONFIG_FILE), badConfigText, { mode: 0o600 });
  const trapRerun = makeTrapIdentity();
  await assert.rejects(
    runInit({ dataDirectory: rerunDir, identity: trapRerun.identity, stdout: { write() {} } }),
    (error) => error instanceof SellerConfigError && error.code === 'profile_revision_mismatch' && error.field === 'profile.revision',
  );
  assert.equal(trapRerun.calls, 0);
  assert.deepEqual(readdirSync(rerunDir), [SELLER_CONFIG_FILE]);
  assert.equal(readFileSync(join(rerunDir, SELLER_CONFIG_FILE), 'utf8'), badConfigText);

  // 3. readBoundSellerConfig refuses tampered PROFILE.json before reading seller.json.
  await assert.rejects(
    readBoundSellerConfig(absentDir, tamperedProfile),
    (error) => error instanceof SellerConfigError && error.code === 'profile_standard_revision_mismatch' && error.field === 'PROFILE.json',
  );

  // 4. All post-init commands refuse mismatched seller.json#profile with 5-field stderr JSON and leave directory untouched.
  const backupOut = join(dir, 'backup-out');
  const directCommands = [
    ['status', '--data-dir', rerunDir],
    ['backup', '--data-dir', rerunDir, '--output', backupOut],
    ['session-key', '--data-dir', rerunDir],
    ['approvals', 'list', '--data-dir', rerunDir],
  ];
  for (const args of directCommands) {
    const { output, io } = captureIo();
    const status = await main(args, io);
    assert.equal(status, 1, args.join(' '));
    assert.deepEqual(JSON.parse(output.stderr), {
      code: 'profile_revision_mismatch',
      field: 'profile.revision',
      cause: 'conflict',
      effect: 'none',
      next: 'stop',
    }, args.join(' '));
  }
  for (const args of [['start', '--data-dir', rerunDir], ['listing', 'publish', '--data-dir', rerunDir]]) {
    const child = runCliChild(args, { guard: true });
    assert.equal(child.status, 1, `${args.join(' ')}: ${child.stderr}`);
    assert.deepEqual(JSON.parse(child.stderr), {
      code: 'profile_revision_mismatch',
      field: 'profile.revision',
      cause: 'conflict',
      effect: 'none',
      next: 'stop',
    }, args.join(' '));
  }
  assert.deepEqual(readdirSync(rerunDir), [SELLER_CONFIG_FILE]);

  // 5. Synthetic SellerConfigError serialization rules in main.mjs.
  const runSynthetic = async (error) => {
    const { output, io } = captureIo();
    const status = await main(['syn', '--data-dir', rerunDir], {
      ...io,
      commands: { syn: { run: async () => { throw error; }, effect: false } },
    });
    assert.equal(status, 1);
    return JSON.parse(output.stderr);
  };

  assert.deepEqual(
    await runSynthetic(new SellerConfigError('seller_config_invalid', 'unknown-field-f00dfeed')),
    { code: 'seller_config_invalid', field: 'unknown-field-f00dfeed' },
  );
  assert.deepEqual(
    await runSynthetic(new SellerConfigError('PROFILE-PEER-REVISION-OLD', '$')),
    { code: 'PROFILE-PEER-REVISION-OLD', field: '$', cause: 'unsupported', effect: 'none', next: 'stop' },
  );
  assert.deepEqual(
    await runSynthetic(new SellerConfigError('PROFILE-PARTIES-INVALID', '$')),
    { code: 'PROFILE-PARTIES-INVALID', field: '$', cause: 'invalid', effect: 'none', next: 'stop' },
  );
  assert.deepEqual(
    await runSynthetic(new SellerConfigError('PROFILE-UNKNOWN-CODE', '$')),
    { code: 'seller_config_invalid', field: '$' },
  );
  assert.deepEqual(
    await runSynthetic(new SellerConfigError('profile_standard_revision_mismatch', 'PROFILE.json')),
    { code: 'profile_standard_revision_mismatch', field: 'PROFILE.json', cause: 'conflict', effect: 'none', next: 'operator',
      hint: 'This installation is damaged. Reinstall the same version of the package and keep the data folder. Orders that are already paid go on after that.' },
  );
  assert.deepEqual(
    await runSynthetic(new SellerConfigError('profile_standard_revision_mismatch', 'profile.standardRevision')),
    { code: 'profile_standard_revision_mismatch', field: 'profile.standardRevision', cause: 'conflict', effect: 'none', next: 'stop' },
  );
  assert.deepEqual(
    await runSynthetic(new SellerConfigError(
      'seller_config_incomplete',
      'rpcUrl,publicOrigin,listener,listing,service,enrollmentAttestationKey,receiptFeeCeilings.payFeeCeilingOs,receiptFeeCeilings.anchorFeeCeilingOs',
    )),
    {
      code: 'seller_config_incomplete',
      field: 'rpcUrl,publicOrigin,listener,listing,service,enrollmentAttestationKey,receiptFeeCeilings.payFeeCeilingOs,receiptFeeCeilings.anchorFeeCeilingOs'.slice(0, 128),
    },
  );
  assert.deepEqual(
    await runSynthetic(new SellerConfigError('seller_config_incomplete', 'listing,secret_f00dfeed')),
    { code: 'seller_config_incomplete', field: 'listing,secret_f00dfeed' },
  );
  assert.deepEqual(
    await runSynthetic(new SellerConfigError('seller_config_listing_mismatch', 'listing.title,listing.priceDem')),
    { code: 'seller_config_listing_mismatch', field: 'listing.title,listing.priceDem' },
  );
  assert.deepEqual(
    await runSynthetic(new SellerConfigError('seller_config_listing_mismatch', 'listing.title,secret_f00dfeed')),
    { code: 'seller_config_listing_mismatch', field: 'listing.title,secret_f00dfeed' },
  );
  assert.deepEqual(
    await runSynthetic(new SellerConfigError('seller_config_invalid', 'listing,service')),
    { code: 'seller_config_invalid', field: 'listing,service' },
  );
});

test('no seller CLI flag or environment variable overrides a profile refusal', async (t) => {
  const world = await doctorWorld(t);
  writeFileSync(join(world.dataDirectory, SELLER_CONFIG_FILE), JSON.stringify({
    ...world.config,
    profile: { ...matchingProfile(), enabled: true },
  }));

  for (const flag of ['--skip-profile', '--force', '--allow-candidate', '--profile']) {
    const { io } = captureIo();
    assert.equal(await main(['doctor', '--data-dir', world.dataDirectory, flag], io), 2, flag);
  }

  const modeLoader = join(makeTempDir(t), 'two-sided-mode.mjs');
  writeFileSync(modeLoader, `import { register } from 'node:module';\nregister(${JSON.stringify(new URL('../../../test/kit-client/whole-purchase-mode.mjs', import.meta.url).href)});\n`);
  const child = runCliChild(['doctor', '--data-dir', world.dataDirectory], {
    guard: true,
    twoSidedImport: new URL(`file://${modeLoader}`).href,
    env: { DACS_SKIP_PROFILE: '1', DACS_ALLOW_CANDIDATE: '1', DACS_PROFILE_OVERRIDE: '1' },
  });
  assert.equal(child.status, 1, child.stderr);
  assert.match(child.stdout, /\nprofile: FAIL profile_candidate_not_enabled\{profile\.enabled\}/);
});

test('seller doctor and stderr refusals never print refused values, private keys or session codes', async (t) => {
  const marker = 'f00dfeed';
  const fakeKeyHex = 'ab'.repeat(32);
  const fakeSession = `session-secret-${marker}`;
  const world = await doctorWorld(t);
  writeFileSync(join(world.dataDirectory, SELLER_CONFIG_FILE), JSON.stringify({
    ...world.config,
    unknown_member: fakeKeyHex,
    profile: { ...matchingProfile(), id: `${fakeSession}-${fakeKeyHex}` },
  }));

  const doctorRun = await runCapturedDoctor({ dataDirectory: world.dataDirectory, identity: IDENTITY });
  assert.equal(doctorRun.passed, false);
  for (const secret of [marker, fakeKeyHex, fakeSession]) {
    assert.ok(!doctorRun.output.includes(secret), `doctor output leaked ${secret}`);
  }

  const { output, io } = captureIo();
  assert.equal(await main(['status', '--data-dir', world.dataDirectory], io), 1);
  for (const secret of [marker, fakeKeyHex, fakeSession]) {
    assert.ok(!output.stderr.includes(secret), `stderr leaked ${secret}`);
  }

  assert.throws(
    () => parseSellerConfig(toBytes({
      ...baseConfig(),
      profile: { ...matchingProfile(), id: `${fakeSession}-${fakeKeyHex}` },
    })),
    (error) => {
      for (const secret of [marker, fakeKeyHex, fakeSession]) {
        assert.ok(!error.message.includes(secret), `error.message leaked ${secret}`);
      }
      return true;
    },
  );
});

test('packaged PROFILE.json equals core SDK pin, wire tuple and seller session profile', () => {
  const profileJson = JSON.parse(readFileSync(PROFILE_PATH, 'utf8'));
  assert.equal(profileJson.standardRevision, DACS_STANDARD_PIN);
  assert.equal(TP1_BASE_REVISION, DACS_STANDARD_PIN);
  assert.equal(SELLER_PROFILE.standardRevision, DACS_STANDARD_PIN);
  assert.deepEqual(profileJson.documentVersions, TESTNET_PROFILE_TP1.tuple);
  assert.deepEqual(profileJson.documentVersions, PHASE1_MODULE_VERSIONS);
  assert.deepEqual(profileJson.documentVersions, SELLER_PROFILE.documentVersions);
  assert.equal(Object.keys(profileJson.documentVersions).length, MODULE_NAMES.length);
});

test('seller CLI shared profile examples match every recorded answer', async (t) => {
  const peerExamples = examples('profile.peer');
  assert.equal(peerExamples.length, 9);
  const world = await doctorWorld(t);
  const answeredIds = [];

  for (const ex of peerExamples) {
    const rawText = ex.input.peer?.rawUtf8Text;
    assert.equal(typeof rawText, 'string', ex.id);
    const trap = makeTrapIdentity();
    const run = await runDoctorWith({
      dataDirectory: world.dataDirectory,
      identity: trap.identity,
      runDoctor: (input) => runDoctor(input, { peerProfile: ENCODER.encode(rawText) }),
    });
    answeredIds.push(ex.id);
    const profileCheck = run.context.checks[1];
    assert.equal(profileCheck.name, 'profile', ex.id);
    if (ex.expected === 'accepted') {
      assert.equal(profileCheck.status, 'PASS', ex.id);
      assert.equal(profileCheck.code, 'profile_candidate', ex.id);
    } else {
      assert.equal(profileCheck.status, 'FAIL', ex.id);
      assert.equal(profileCheck.code, ex.word, ex.id);
      assert.equal(profileCheck.evidence.cause, ex.cause, ex.id);
      assert.equal(profileCheck.evidence.effect, 'none', ex.id);
      assert.equal(profileCheck.evidence.next, ex.next, ex.id);
      assert.equal(trap.calls, 0, ex.id);
      assert.equal(run.context.sellerClaim, null, ex.id);
    }
  }

  assert.deepEqual(answeredIds, peerExamples.map((ex) => ex.id));
});
