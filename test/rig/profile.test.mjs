import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD as tp1, canonicalNodeEndpoint } from '@kynesyslabs/dacs/wire';
import { activeRig, assertPrivateChain, loadRigProfile, networkIdentityRecord, parseRigProfile, privateRpcOrigin, withRigProfile } from '@kynesyslabs/dacs/rig';
import { makeProfile } from '../../scripts/rig/make-profile.mjs';
import { fakeNode } from './fake-node.mjs';

test('literal private origins only, with exact canonical spelling', () => {
  for (const host of ['127.0.0.1', '[::1]', '10.0.1.1', '172.16.0.1', '172.31.0.1', '192.168.3.4']) assert.ok(privateRpcOrigin('https://' + host));
  for (const value of ['http://localhost', 'https://8.8.8.8', 'http://172.32.0.1', 'http://10.1.1.1.example', 'https://127.1',
    'http://10.0.0.1/', 'https://u@127.0.0.1', 'ftp://127.0.0.1', 'http://127.0.0.1?', 'http://[::ffff:7f00:1]']) assert.equal(privateRpcOrigin(value), false);
});

test('generator signs canonical files and reuses only private signer files', async t => {
  const { options, hash } = await fakeNode(t);
  const profile = loadRigProfile(options.out);
  assert.equal(sha256Hex(await readFile(options.out)), hash);
  assert.ok(Object.isFrozen(profile.deployment.payload));
  const other = { ...options, out: options.out + '.other' };
  await makeProfile(other);
  assert.ok(loadRigProfile(other.out).deployerPublicKey === profile.deployerPublicKey);
  for (const name of ['deployment.pem', 'steward.pem']) assert.equal((await stat(join(options.keys, name))).mode & 0o777, 0o600);
  await chmod(join(options.keys, 'deployment.pem'), 0o644);
  await assert.rejects(makeProfile({ ...other, out: other.out + '.third' }), /rig_input_invalid/);
});

test('closed, canonical, signed profile with a private chain and valid age', async t => {
  const { options } = await fakeNode(t);
  const bytes = await readFile(options.out);
  for (const mutate of [
    p => { p.extra = true; }, p => { p.chain.other = 0; }, p => { p.deployment.payload.dirty = true; },
    p => { p.railRecord.rail.signature.bad = ''; }, p => { p.railRecord.rail.network.kind = 'other'; },
    p => { p.railRecord.rail.signature.value = p.deployment.signature.value; },
    p => { p.chain.chainId = 'demos-MAINNET'; }, p => { p.chain.genesisHash = tp1.chainIdentity; },
    p => { p.rpcOrigins.push('https://example.org'); }, p => { p.enrollmentAttestationKey = 'wrong'; },
  ]) {
    const p = JSON.parse(bytes);
    mutate(p);
    assert.throws(() => parseRigProfile(Buffer.from(canonicalize(p))), /rig_profile_invalid/);
  }
  assert.throws(() => parseRigProfile(Buffer.concat([bytes, Buffer.from('\n')])));
  assert.throws(() => parseRigProfile(Buffer.from('{"kind":"rig",' + bytes.toString().slice(1))));
  assert.throws(() => parseRigProfile(bytes, Date.now() + 31 * 86400000));
});

test('TP-1 constants and HTTP rules remain unchanged outside the concurrent rig scope', async t => {
  const { options, hash, endpoint } = await fakeNode(t);
  const warnings = [];
  const work = withRigProfile(options.out, async rig => {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(activeRig(), rig);
    assert.equal(networkIdentityRecord().pinVersion, 'rig/' + hash);
    assert.equal(canonicalNodeEndpoint(endpoint), endpoint);
    assert.equal(canonicalNodeEndpoint('https://example.org/'), null);
    assert.equal(canonicalNodeEndpoint('http://127.0.0.1:99/'), null);
  }, { write: v => warnings.push(v) });
  assert.equal(networkIdentityRecord(), tp1);
  assert.equal(canonicalNodeEndpoint(endpoint), null);
  assert.equal(canonicalNodeEndpoint(endpoint, { chainIdentity: tp1.chainIdentity }), endpoint);
  await work;
  assert.equal(activeRig(), undefined);
  assert.deepEqual(warnings, [`WARNING rig mode profile sha256=${hash} — not testnet evidence\n`]);
});

test('each origin list is canonical, mandatory, bounded, unique and included in the rig digest', async t => {
  const { options, hash } = await fakeNode(t);
  const bytes = await readFile(options.out);
  for (const role of ['sellerOrigins', 'directoryOrigins', 'policyOrigins']) {
    const original = JSON.parse(bytes);
    assert.deepEqual(original[role], options[role]);
    const parse = origins => parseRigProfile(Buffer.from(canonicalize({ ...original, [role]: origins })));
    for (const invalid of [null, [], options[role][0], [...options[role], ...options[role]],
      Array.from({ length: 17 }, (_, i) => 'http://10.0.0.' + i), ['https://seller.example.com'], ['http://127.1'],
      ['https://8.8.8.8'], ['http://user@10.0.0.1'], ['http://10.0.0.1/'], ['http://10.0.0.1?'], ['http://10.0.0.1#']]) {
      assert.throws(() => parse(invalid), /rig_profile_invalid/);
    }
    const valid = parse(['https://172.16.0.1', 'http://[::1]:8000']);
    assert.notEqual(valid.hash, hash);
    assert.ok(Object.isFrozen(valid[role]));
    delete original[role];
    assert.throws(() => parseRigProfile(Buffer.from(canonicalize(original))), /rig_profile_invalid/);
  }
});

test('profile CLI accepts repeated role flags and rejects a missing or non-private declaration', async t => {
  const { options } = await fakeNode(t);
  const script = fileURLToPath(new URL('../../scripts/rig/make-profile.mjs', import.meta.url));
  const out = options.out + '.cli';
  const args = ['--rpc', options.rpc, '--keys', options.keys, '--artifact', options.artifact, '--enrollment', options.enrollment, '--out', out,
    '--seller-origin', options.sellerOrigins[0], '--seller-origin', 'https://10.1.2.3', '--directory-origin', options.directoryOrigins[0]];
  const run = (...extra) => promisify(execFile)(process.execPath, [script, ...args, ...extra]);
  await assert.rejects(run(), { code: 1 });
  await assert.rejects(run('--policy-origin', 'https://buyer.example.com'), { code: 1 });
  await run('--policy-origin', options.policyOrigins[0]);
  const profile = loadRigProfile(out);
  assert.deepEqual(profile.sellerOrigins, [...options.sellerOrigins, 'https://10.1.2.3']);
  assert.deepEqual(profile.directoryOrigins, options.directoryOrigins);
  assert.deepEqual(profile.policyOrigins, options.policyOrigins);
});

test('identity triples round-trip and numeric ids must agree with the signature domain', async t => {
  const { chain, info, options } = await fakeNode(t);
  let index = 0;
  for (const chainId of [null, 'private-test', '7', 7, 0, 1337, Number.MAX_SAFE_INTEGER]) {
    chain.chainId = chainId;
    info.chainId = typeof chainId === 'number' ? chainId : 7;
    const out = options.out + ++index;
    await makeProfile({ ...options, out });
    const profile = loadRigProfile(out);
    assert.deepEqual(profile.chain, chain);
    assert.equal(profile.signatureChainId, info.chainId);
  }
  info.chainId = 7;
  for (const bad of ['', ' ', -1, 0.1, 2 ** 53, true, false, {}, [], 'production', 'main-net', tp1.chainIdentity]) {
    assert.throws(() => assertPrivateChain(chain.genesisHash, bad), /rig_chain_refused/);
  }
  assert.throws(() => assertPrivateChain(tp1.chainIdentity, 7), /rig_chain_refused/);
  for (const id of [8, '8', '07', '7.0', '7e0', '0x7', -1, 1.5, 2 ** 53, false, {}, []]) {
    chain.chainId = id;
    await assert.rejects(makeProfile({ ...options, out: options.out + ++index }), /rig_(chain_refused|profile_invalid)/);
  }
});
