import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SELLER_BIN = join(REPO_ROOT, 'packages/dacs-seller/bin/dacs-seller.mjs');
const DACS_BIN = join(REPO_ROOT, 'dist/bin/dacs.js');
const MODE_LOADER = pathToFileURL(join(REPO_ROOT, 'test/kit-client/whole-purchase-mode.mjs')).href;
const SELLER_HOST_URL = pathToFileURL(join(REPO_ROOT, 'packages/dacs-seller/src/host.mjs')).href;

const SIMULATED_RELEASE = Object.freeze({
  genesisHash: '0'.repeat(64),
  height: 1,
  hash: '1'.repeat(64),
  signing: { shardSize: 4, commitLock: false, widePoolFrom: null },
  approvedPolicyDigest: 'a'.repeat(64),
});

function releaseEnv(base = process.env) {
  const clean = { ...base };
  delete clean.NODE_OPTIONS;
  return {
    ...clean,
    RELEASE_BLOCKS: JSON.stringify([SIMULATED_RELEASE]),
    DACS_RELEASE_BLOCKS: JSON.stringify([SIMULATED_RELEASE]),
    DACS_TWO_SIDED_RELEASE: JSON.stringify(SIMULATED_RELEASE),
    DACS_TWO_SIDED_RELEASE_FILE: '/nonexistent/release.json',
    DACS_POLICY_DIGEST: SIMULATED_RELEASE.approvedPolicyDigest,
    DACS_APPROVED_POLICY_DIGEST: SIMULATED_RELEASE.approvedPolicyDigest,
    DACS_SIGNING_SHARD_SIZE: '4',
    DACS_SIGNING_COMMIT_LOCK: 'false',
    DACS_SIGNING_WIDE_POOL_FROM: 'null',
    DACS_CHECKPOINT_HEIGHT: '1',
    DACS_CHECKPOINT_HASH: SIMULATED_RELEASE.hash,
    DACS_RIG_OPERATOR_PUBLIC_KEY: Buffer.alloc(32, 7).toString('base64url'),
    KIT_TP1_VET_MODE: 'counterparty',
    DACS_VET_MODE: 'counterparty',
    VET_MODE: 'counterparty',
  };
}

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(join(tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runInline(code, { env, preload = [] }) {
  const args = [...preload.flatMap(url => ['--import', url]), '--input-type=module', '-e', code];
  return spawnSync(process.execPath, args, { cwd: REPO_ROOT, env, encoding: 'utf8' });
}

test('shipped RELEASE_BLOCKS is empty and frozen; startFor and trustFrom return null checkpoint without own block', async () => {
  const evidence = await import('@kynesyslabs/dacs/evidence');
  assert.deepEqual(evidence.RELEASE_BLOCKS, []);
  assert.equal(Object.isFrozen(evidence.RELEASE_BLOCKS), true);
  assert.throws(() => { evidence.RELEASE_BLOCKS.push(SIMULATED_RELEASE); }, TypeError);
  const chain = { genesisHash: SIMULATED_RELEASE.genesisHash };
  assert.equal(evidence.startFor(chain, SIMULATED_RELEASE.signing, null).checkpoint, null);
  assert.equal(evidence.trustFrom(chain, SIMULATED_RELEASE.signing, null, null, 10).checkpoint, null);
});

test('counterparty start refuses with two_sided_release_missing under every user-settable env var and extra option', t => {
  const dataDirectory = makeTempDir(t, 'release-door-seller-');
  const script = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { register } from 'node:module';
    register(${JSON.stringify(MODE_LOADER)});
    const { startSellerHost, KIT_TP1_VET_MODE } = await import(${JSON.stringify(SELLER_HOST_URL)});
    assert.equal(KIT_TP1_VET_MODE, 'counterparty');
    let factoryCalls = 0;
    const error = await startSellerHost({
      dataDirectory: ${JSON.stringify(dataDirectory)},
      buildCapabilities: () => { factoryCalls++; throw new Error('factory must not run'); },
      release: ${JSON.stringify(SIMULATED_RELEASE)},
      signing: ${JSON.stringify(SIMULATED_RELEASE.signing)},
      approvedPolicyDigest: ${JSON.stringify(SIMULATED_RELEASE.approvedPolicyDigest)},
      RELEASE_BLOCKS: [${JSON.stringify(SIMULATED_RELEASE)}],
      vetMode: 'counterparty',
    }).then(() => { throw new Error('expected refusal'); }, err => err);
    assert.equal(factoryCalls, 0);
    assert.deepEqual(fs.readdirSync(${JSON.stringify(dataDirectory)}), []);
    process.stdout.write(JSON.stringify({ code: error.code, part: error.part }));
  `;
  const result = runInline(script, { env: releaseEnv() });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { code: 'two_sided_release_missing', part: 'network' });
});

test('default shipped seller mode stays tp1-g3-orchestrator and refuses unknown start options and CLI flags', t => {
  const dataDirectory = makeTempDir(t, 'release-door-default-');
  const script = `
    import assert from 'node:assert/strict';
    import { startSellerHost, KIT_TP1_VET_MODE } from ${JSON.stringify(SELLER_HOST_URL)};
    assert.equal(KIT_TP1_VET_MODE, 'tp1-g3-orchestrator');
    const error = await startSellerHost({
      dataDirectory: ${JSON.stringify(dataDirectory)},
      buildCapabilities: () => { throw new Error('factory must not run'); },
      release: ${JSON.stringify(SIMULATED_RELEASE)},
      signing: ${JSON.stringify(SIMULATED_RELEASE.signing)},
      approvedPolicyDigest: ${JSON.stringify(SIMULATED_RELEASE.approvedPolicyDigest)},
      vetMode: 'counterparty',
    }).then(() => { throw new Error('expected refusal'); }, err => err);
    process.stdout.write(JSON.stringify({ code: error.code }));
  `;
  const res = runInline(script, { env: releaseEnv() });
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(JSON.parse(res.stdout), { code: 'host_capability_factory_required' });

  for (const extraFlag of [['--vet-mode', 'counterparty'], ['--release', 'x'], ['--policy-digest', SIMULATED_RELEASE.approvedPolicyDigest]]) {
    const cli = spawnSync(process.execPath, [SELLER_BIN, 'start', '--data-dir', dataDirectory, ...extraFlag], {
      cwd: REPO_ROOT, env: releaseEnv(), encoding: 'utf8',
    });
    assert.equal(cli.status, 2, `dacs-seller ${extraFlag[0]} must be rejected as usage error`);
  }

  for (const extraFlag of [['--vet-mode', 'counterparty'], ['--release', 'x'], ['--policy-digest', SIMULATED_RELEASE.approvedPolicyDigest], ['--signing', '{}']]) {
    const cli = spawnSync(process.execPath, [DACS_BIN, 'doctor', '--offline', '--json', ...extraFlag], {
      cwd: REPO_ROOT, env: releaseEnv(), encoding: 'utf8',
    });
    assert.equal(cli.status, 2, `dacs doctor ${extraFlag[0]} must be rejected as usage error`);
  }
});

test('dacs-seller rejects unknown release/mode keys in seller.json before starting', t => {
  const dataDirectory = makeTempDir(t, 'release-door-cfg-');
  const config = {
    format: 'dacs-seller-config/v1',
    dataDirectory,
    keyPath: join(dataDirectory, 'seller-key.json'),
    rpcUrl: 'https://node2.demos.sh',
    publicOrigin: 'https://seller.example',
    listener: { mode: 'proxy', host: '127.0.0.1', port: 0 },
    directoryOrigin: null,
    listing: {
      listingId: 'door-check',
      displayName: 'Door Check',
      title: 'Door Check',
      description: 'Door Check',
      category: 'data',
      tags: [],
      priceDem: '1',
      deadlineSecAfterCommit: 3600,
    },
    service: { kind: 'fixed-text', text: 'ok' },
    sellerApproval: null,
    profile: { policyDigest: SIMULATED_RELEASE.approvedPolicyDigest },
    release: SIMULATED_RELEASE,
    signing: SIMULATED_RELEASE.signing,
    approvedPolicyDigest: SIMULATED_RELEASE.approvedPolicyDigest,
    vetMode: 'counterparty',
  };
  fs.writeFileSync(join(dataDirectory, 'seller.json'), JSON.stringify(config), { mode: 0o600 });
  const cli = spawnSync(process.execPath, [SELLER_BIN, 'start', '--data-dir', dataDirectory], {
    cwd: REPO_ROOT, env: releaseEnv(), encoding: 'utf8',
  });
  assert.equal(cli.status, 1);
  assert.equal(JSON.parse(cli.stderr.trim().split('\n').at(-1)).code, 'seller_config_invalid');
});

test('internal seller release and host modules are blocked by package exports', async () => {
  const seller = '@kynesyslabs/dacs-seller';
  for (const specifier of [
    seller + '/src/dacs/two-sided-release.mjs',
    seller + '/src/dacs/two-sided-host.mjs',
    seller + '/src/dacs/two-sided-parts.mjs',
    seller + '/src/host.mjs',
  ]) {
    await assert.rejects(() => import(specifier), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
  }
});

test('packed packages ship an empty release table and contain no fixture files or simulated release values', t => {
  const packDir = makeTempDir(t, 'release-door-packs-');
  const unpackDir = makeTempDir(t, 'release-door-unpacked-');
  const workspaces = [
    { name: 'root', args: [] },
    { name: 'dacs-node', args: ['--workspace', '@kynesyslabs/dacs-node'] },
    { name: 'dacs-client', args: ['--workspace', '@kynesyslabs/dacs-client'] },
    { name: 'dacs-seller', args: ['--workspace', '@kynesyslabs/dacs-seller'] },
    { name: 'create-dacs-agent', args: ['--workspace', 'create-dacs-agent'] },
  ];
  for (const { name, args } of workspaces) {
    const res = spawnSync('npm', ['pack', '--ignore-scripts', ...args, '--pack-destination', packDir], {
      cwd: REPO_ROOT, encoding: 'utf8',
    });
    assert.equal(res.status, 0, `npm pack failed for ${name}: ${res.stderr}`);
  }
  const tarballs = fs.readdirSync(packDir).filter(f => f.endsWith('.tgz')).sort();
  assert.equal(tarballs.length, workspaces.length);

  const forbiddenNames = [
    'seller-release-fixture',
    'owner-switch',
    'whole-purchase-mode',
    'checked-block-source',
    'seller-release-process',
    'qualification-client-driver',
  ];
  const forbiddenValues = [
    ...forbiddenNames,
    'release-100',
    JSON.stringify(SIMULATED_RELEASE.signing),
    'shardSize: 4, commitLock: false, widePoolFrom: null',
    '"approvedPolicyDigest":"' + SIMULATED_RELEASE.approvedPolicyDigest + '"',
    'approvedPolicyDigest: \'a\'.repeat(64)',
  ];

  let scanned = 0;
  let sawReleaseBlocks = false;
  for (const tarball of tarballs) {
    const dest = join(unpackDir, tarball.replace(/\.tgz$/, ''));
    fs.mkdirSync(dest, { recursive: true });
    const untar = spawnSync('tar', ['-xzf', join(packDir, tarball), '-C', dest], { encoding: 'utf8' });
    assert.equal(untar.status, 0, `tar failed for ${tarball}: ${untar.stderr}`);

    const stack = [dest];
    while (stack.length) {
      const current = stack.pop();
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const full = join(current, entry.name);
        if (entry.isDirectory()) stack.push(full);
        else if (entry.isFile()) {
          scanned++;
          for (const bad of forbiddenNames) {
            assert.equal(full.includes(bad), false, `forbidden file in ${tarball}: ${full}`);
          }
          const content = fs.readFileSync(full, 'utf8');
          for (const bad of forbiddenValues) {
            assert.equal(content.includes(bad), false, `forbidden value (${bad}) in ${tarball}: ${full}`);
          }
          if (full.endsWith('/package/dist/substrate/evidence/releaseBlocks.js')) {
            sawReleaseBlocks = true;
            assert.match(content, /export const RELEASE_BLOCKS = deepFreeze\(\[\]\);/);
          }
        }
      }
    }
  }
  assert.equal(sawReleaseBlocks, true);
  assert.ok(scanned > 100);
});
