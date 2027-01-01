import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, link, mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs/canonical';
import { RigProfileError, loadRigProfile } from '@kynesyslabs/dacs/rig';
import { TESTNET_PROFILE_TP1, TP1_APPROVED_IDENTITY_RECORD as tp1, TP1_BASE_REVISION, TP1_PROFILE_ID, TP1_PROFILE_REVISION } from '@kynesyslabs/dacs/wire';
import { makeProfile } from '../../scripts/rig/make-profile.mjs';
import { makeEnrollment } from '../../scripts/rig/make-enrollment.mjs';
import { fakeNode, operatorPin } from './fake-node.mjs';

// Without Node's own warnings (its proxy notice, for example), stderr holds only what the script says.
const execFileAsync = (file, args, options = {}) => promisify(execFile)(file, args, { ...options, env: { ...(options.env ?? process.env), NODE_NO_WARNINGS: '1' } });
const makeProfileScript = fileURLToPath(new URL('../../scripts/rig/make-profile.mjs', import.meta.url));
const makeEnrollmentScript = fileURLToPath(new URL('../../scripts/rig/make-enrollment.mjs', import.meta.url));

function keyFragments(pem) {
  const lines = pem.trim().split('\n').filter(line => !line.startsWith('-----'));
  return ['PRIVATE KEY', lines.join('')];
}

test('make-profile creates 0700 keys dir, 0600 files, reuses valid keys, and refuses overwrite or weak permissions', async t => {
  const { dir, options, hash } = await fakeNode(t, {}, { generate: false });
  const freshKeys = join(dir, 'fresh-keys');
  const out = join(dir, 'fresh-profile.json');
  const digest = await makeProfile({ ...options, keys: freshKeys, out });

  assert.equal(hash, null);
  assert.equal((await stat(freshKeys)).mode & 0o777, 0o700);
  assert.equal((await stat(out)).mode & 0o777, 0o600);
  for (const name of ['operator.pem', 'deployment.pem', 'steward.pem', 'operator.pub']) {
    assert.equal((await stat(join(freshKeys, name))).mode & 0o777, 0o600, name);
  }
  const opPub = await readFile(join(freshKeys, 'operator.pub'), 'utf8');
  assert.equal(opPub.length, 43);

  // Refuses to overwrite existing output file
  await assert.rejects(makeProfile({ ...options, keys: freshKeys, out }), { code: 'EEXIST' });

  // Reuses existing private keys on a new output path
  const prevEnv = process.env.DACS_RIG_OPERATOR_PUBLIC_KEY;
  process.env.DACS_RIG_OPERATOR_PUBLIC_KEY = opPub;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.DACS_RIG_OPERATOR_PUBLIC_KEY;
    else process.env.DACS_RIG_OPERATOR_PUBLIC_KEY = prevEnv;
  });
  const firstProfile = loadRigProfile(out);
  assert.equal(firstProfile.hash, digest);
  assert.equal(sha256Hex(await readFile(out)), digest);

  const out2 = join(dir, 'fresh-profile-2.json');
  await makeProfile({ ...options, keys: freshKeys, out: out2 });
  assert.equal(loadRigProfile(out2).deployerPublicKey, firstProfile.deployerPublicKey);

  // Refuses key file with loose permissions
  await chmod(join(freshKeys, 'deployment.pem'), 0o644);
  await assert.rejects(makeProfile({ ...options, keys: freshKeys, out: join(dir, 'bad-mode.json') }), /rig_input_invalid/);
  await chmod(join(freshKeys, 'deployment.pem'), 0o600);

  // Refuses key file with hard link (nlink > 1)
  await link(join(freshKeys, 'steward.pem'), join(dir, 'steward-link.pem'));
  await assert.rejects(makeProfile({ ...options, keys: freshKeys, out: join(dir, 'bad-nlink.json') }), /rig_input_invalid/);

  // Refuses key directory with loose permissions (0755)
  const looseDir = join(dir, 'loose-keys');
  await mkdir(looseDir, { mode: 0o755 });
  await chmod(looseDir, 0o755);
  await assert.rejects(makeProfile({ ...options, keys: looseDir, out: join(dir, 'bad-dir.json') }), /rig_input_invalid/);

  // Refuses symlinked key directory
  const linkDir = join(dir, 'symlink-keys');
  await symlink(freshKeys, linkDir);
  await assert.rejects(makeProfile({ ...options, keys: linkDir, out: join(dir, 'symlink-dir.json') }), /rig_input_invalid/);

  // Refuses real 0700 key directory reached through a symlinked parent (realpath check)
  const realParent = join(dir, 'real-parent');
  const nestedKeys = join(realParent, 'keys');
  await mkdir(nestedKeys, { recursive: true, mode: 0o700 });
  await chmod(nestedKeys, 0o700);
  const linkParent = join(dir, 'link-parent');
  await symlink(realParent, linkParent);
  await assert.rejects(makeProfile({ ...options, keys: join(linkParent, 'keys'), out: join(dir, 'symlink-parent.json') }), /rig_input_invalid/);

  // Refuses tampered operator.pub content
  const wrongPubKeys = join(dir, 'wrong-pub-keys');
  await makeProfile({ ...options, keys: wrongPubKeys, out: join(dir, 'good-pub.json') });
  await writeFile(join(wrongPubKeys, 'operator.pub'), 'A'.repeat(43), { mode: 0o600 });
  await assert.rejects(makeProfile({ ...options, keys: wrongPubKeys, out: join(dir, 'bad-pub.json') }), /rig_input_invalid/);
});

test('make-profile CLI accepts repeated role flags, refuses invalid inputs, and leaks no private keys', async t => {
  const { dir, options } = await fakeNode(t);
  const out = join(dir, 'cli-profile.json');
  const args = [
    '--rpc', options.rpc,
    '--keys', options.keys,
    '--artifact', options.artifact,
    '--enrollment', options.enrollment,
    '--out', out,
    '--seller-origin', options.sellerOrigins[0],
    '--seller-origin', 'https://10.1.2.3',
    '--directory-origin', options.directoryOrigins[0],
  ];
  const run = (...extra) => execFileAsync(process.execPath, [makeProfileScript, ...args, ...extra]);

  await assert.rejects(run(), error => error.code === 1 && /Expected --rpc/.test(error.stderr));
  await assert.rejects(run('--policy-origin', 'https://buyer.example.com'), error => error.code === 1 && /rig_profile_invalid \(policy_origins_invalid\)/.test(error.stderr));
  await assert.rejects(execFileAsync(process.execPath, [
    makeProfileScript, '--rpc', 'https://buyer.example.com', '--keys', options.keys, '--artifact', options.artifact,
    '--enrollment', options.enrollment, '--out', join(dir, 'bad-rpc.json'),
    '--seller-origin', options.sellerOrigins[0], '--directory-origin', options.directoryOrigins[0], '--policy-origin', options.policyOrigins[0],
  ]), error => error.code === 1 && /rig_input_invalid/.test(error.stderr));

  const { stdout, stderr } = await run('--policy-origin', options.policyOrigins[0]);
  assert.equal(stdout, '');
  const profile = loadRigProfile(out);
  assert.equal(stderr, `WARNING rig mode profile sha256=${profile.hash} — not testnet evidence\n`);
  assert.deepEqual(profile.sellerOrigins, [...options.sellerOrigins, 'https://10.1.2.3']);
  assert.deepEqual(profile.directoryOrigins, options.directoryOrigins);
  assert.deepEqual(profile.policyOrigins, options.policyOrigins);

  // Refuses to overwrite via CLI and surfaces EEXIST
  await assert.rejects(run('--policy-origin', options.policyOrigins[0]), error => error.code === 1 && /EEXIST/.test(error.stderr));

  // Refuses public TP-1 genesis via CLI and surfaces rig_chain_refused
  const tp1Node = await fakeNode(t, {}, { generate: false });
  tp1Node.chain.genesisHash = tp1.chainIdentity;
  await assert.rejects(execFileAsync(process.execPath, [
    makeProfileScript, '--rpc', tp1Node.options.rpc, '--keys', tp1Node.options.keys, '--artifact', tp1Node.options.artifact,
    '--enrollment', tp1Node.options.enrollment, '--out', join(dir, 'tp1-cli.json'),
    '--seller-origin', tp1Node.options.sellerOrigins[0], '--directory-origin', tp1Node.options.directoryOrigins[0],
    '--policy-origin', tp1Node.options.policyOrigins[0],
  ]), error => error.code === 1 && /rig_chain_refused/.test(error.stderr));

  // Verify no private key material appears in stdout, stderr, operator.pub, or profile JSON
  const outputText = stdout + stderr + (await readFile(out, 'utf8')) + (await readFile(join(options.keys, 'operator.pub'), 'utf8'));
  for (const name of ['operator.pem', 'deployment.pem', 'steward.pem']) {
    const pem = await readFile(join(options.keys, name), 'utf8');
    for (const secret of keyFragments(pem)) {
      assert.equal(outputText.includes(secret), false, `${name} leaked`);
    }
  }
});

test('make-profile enforces active signature domain fork, chain rules, and bounded node replies', async t => {
  const { dir, chain, info, options, setHandler } = await fakeNode(t);

  // Active fork height > 0 round-trips with pins
  info.forks.signatureDomain.activationHeight = 17;
  const forkOut = join(dir, 'fork.json');
  const forkHash = await makeProfile({ ...options, out: forkOut });
  assert.equal(loadRigProfile(forkOut, { hash: forkHash, networkInfo: info }).signatureDomainActivationHeight, 17);

  // Inactive or malformed fork is refused with RigProfileError
  for (const [activated, activationHeight, reason] of [
    [false, 0, 'network_fork_inactive'],
    ['true', 0, 'network_fork_invalid'],
    [true, -1, 'network_height_invalid'],
    [true, '17', 'network_height_invalid'],
  ]) {
    Object.assign(info.forks.signatureDomain, { activated, activationHeight });
    await assert.rejects(makeProfile({ ...options, out: join(dir, `bad-${reason}-${String(activationHeight)}.json`) }), error =>
      error instanceof RigProfileError && error.reason === reason);
  }
  Object.assign(info.forks.signatureDomain, { activated: true, activationHeight: 0 });

  // Public TP-1 genesis is refused
  const origGenesis = chain.genesisHash;
  chain.genesisHash = tp1.chainIdentity;
  await assert.rejects(makeProfile({ ...options, out: join(dir, 'tp1.json') }), /rig_chain_refused/);
  chain.genesisHash = origGenesis;

  // Artifact hash mismatch reported by node is refused
  info.nodeVersion.artifactSha256 = '0'.repeat(64);
  await assert.rejects(makeProfile({ ...options, out: join(dir, 'bad-artifact.json') }), /rig_input_invalid/);
  delete info.nodeVersion.artifactSha256;

  // Broken block 1 and block 2 previousHash links are refused
  for (const brokenBlock of [1, 2]) {
    setHandler((message, data, res) => {
      if (message !== 'getBlockByNumber' || data?.blockNumber !== brokenBlock) return false;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        result: 200, require_reply: false, extra: '',
        response: { number: brokenBlock, status: 'confirmed', hash: sha256Hex('block ' + brokenBlock), content: { previousHash: '0'.repeat(64) } },
      }));
      return true;
    });
    await assert.rejects(makeProfile({ ...options, out: join(dir, `bad-block-${brokenBlock}.json`) }), /rig_input_invalid/);
  }

  // HTTP redirects are refused (redirect: 'error')
  let redirected = false;
  setHandler((message, _data, res) => {
    if (message !== 'getChainIdentity' || redirected) return false;
    redirected = true;
    res.writeHead(307, { location: '/' }).end();
    return true;
  });
  await assert.rejects(makeProfile({ ...options, out: join(dir, 'redirect.json') }));

  // Stalled node responses time out via AbortSignal.timeout
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  const timeoutMock = t.mock.method(AbortSignal, 'timeout', () => realTimeout(50));
  const openRes = [];
  setHandler((message, _data, res) => {
    if (message !== 'getChainIdentity') return false;
    openRes.push(res);
    return true;
  });
  try {
    await assert.rejects(makeProfile({ ...options, out: join(dir, 'timeout.json') }), error => error.name === 'TimeoutError');
  } finally {
    timeoutMock.mock.restore();
    for (const res of openRes) res.destroy();
  }

  // Oversized node response (> 4 MiB) is refused
  setHandler((message, _data, res) => {
    if (message !== 'getChainIdentity') return false;
    res.setHeader('content-type', 'application/json');
    res.end('{"result":200,"extra":"","require_reply":false,"response":"' + 'a'.repeat(4_200_000) + '"}');
    return true;
  });
  await assert.rejects(makeProfile({ ...options, out: join(dir, 'oversized.json') }), /rig_input_invalid/);
});

test('make-enrollment writes 0600 canonical enrollment, refuses overwrite, and leaks no keys', async t => {
  const { dir, options, hash } = await fakeNode(t);
  const claim = 'did:demos:agent:' + '3'.repeat(64);
  const out = join(dir, 'enrollment.json');

  const { stdout, stderr } = await execFileAsync(process.execPath, [
    makeEnrollmentScript,
    '--network-profile', options.out,
    '--seller-claim', claim,
    '--out', out,
  ], { env: { ...process.env, DACS_RIG_OPERATOR_PUBLIC_KEY: operatorPin } });

  assert.equal(stdout, '');
  assert.equal(stderr, `WARNING rig mode profile sha256=${hash} — not testnet evidence\n`);
  assert.equal((await stat(out)).mode & 0o777, 0o600);

  const raw = await readFile(out, 'utf8');
  const parsed = JSON.parse(raw);
  assert.equal(canonicalize(parsed), raw);
  assert.deepEqual(parsed, {
    entries: [{
      claim,
      profile: {
        id: TP1_PROFILE_ID,
        revision: TP1_PROFILE_REVISION,
        base: TP1_BASE_REVISION,
        chainIdentity: loadRigProfile(options.out).record.chainIdentity,
        pinVersion: 'rig/' + hash,
        // The enrollment readers require this field with the new profile and refuse it with the ordinary one.
        ...(TP1_PROFILE_REVISION === 'TP-1' ? {} : { recordWrites: 'before-agreement/v1' }),
      },
      modules: TESTNET_PROFILE_TP1.tuple,
      evidence: 'rig/' + hash,
      revoked: false,
    }],
  });

  // Refuses to overwrite existing enrollment file (API and CLI)
  await assert.rejects(makeEnrollment({ file: options.out, claim, out }, { write() {} }), { code: 'EEXIST' });
  await assert.rejects(execFileAsync(process.execPath, [
    makeEnrollmentScript,
    '--network-profile', options.out,
    '--seller-claim', claim,
    '--out', out,
  ], { env: { ...process.env, DACS_RIG_OPERATOR_PUBLIC_KEY: operatorPin } }), error => error.code === 1 && /EEXIST/.test(error.stderr));

  // Refuses invalid claim
  await assert.rejects(makeEnrollment({ file: options.out, claim: 'not-a-claim', out: join(dir, 'bad-claim.json') }, { write() {} }), /invalid seller/);

  // Refuses missing operator key in CLI
  const envWithoutKey = { ...process.env };
  delete envWithoutKey.DACS_RIG_OPERATOR_PUBLIC_KEY;
  await assert.rejects(execFileAsync(process.execPath, [
    makeEnrollmentScript,
    '--network-profile', options.out,
    '--seller-claim', claim,
    '--out', join(dir, 'no-key.json'),
  ], { env: envWithoutKey }), error => error.code === 1 && /rig_profile_invalid \(operator_key_missing\)/.test(error.stderr));

  // Verify no private key material appears in enrollment output or stderr
  const outputText = stdout + stderr + raw;
  for (const name of ['operator.pem', 'deployment.pem', 'steward.pem']) {
    const pem = await readFile(join(options.keys, name), 'utf8');
    for (const secret of keyFragments(pem)) {
      assert.equal(outputText.includes(secret), false, `${name} leaked`);
    }
  }
});
