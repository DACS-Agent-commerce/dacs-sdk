import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs/canonical';
import * as wire from '@kynesyslabs/dacs/wire';
import { canonicalNodeEndpoint, TP1_APPROVED_CHAIN_IDENTITY } from '@kynesyslabs/dacs/wire/node-endpoint';
import {
  RigProfileError,
  activeRig,
  assertPrivateChain,
  assertRigWrite,
  loadRigProfile,
  matchesNetworkStamp,
  matchesRigProfile,
  networkIdentityDigests,
  networkIdentityRecord,
  networkStamp,
  parseRigProfile,
  privateRpcOrigin,
  readEvidence,
  rigRail,
  rigSignatureDomain,
  stampEvidence,
  withRigProfile,
  withRigRecovery,
} from '@kynesyslabs/dacs/rig';
import { acceptedMarks, refusedMarks } from './network-marks.mjs';

const { TP1_APPROVED_IDENTITY_RECORD: tp1, TP1_APPROVED_IDENTITY_RECORD_DIGESTS: tp1Digests, TP1_REFUSED_FIXTURE_CHAIN_IDENTITIES: fixtureChains } = wire;
const DAY_MS = 86_400_000;
const quiet = { write() {} };

function keyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const b64 = publicKey.export({ format: 'jwk' }).x;
  const hex = Buffer.from(b64, 'base64url').toString('hex');
  return { privateKey, b64, hex };
}

function edSign(privateKey, text) {
  return { algorithm: 'ed25519', value: sign(null, Buffer.from(text), privateKey).toString('base64url') };
}

function buildProfile(overrides = {}) {
  const operator = overrides.operator ?? keyPair();
  const deployer = overrides.deployer ?? keyPair();
  const steward = overrides.steward ?? keyPair();
  const enrollment = overrides.enrollment ?? keyPair();
  const observedAt = overrides.observedAt ?? 1_750_000_000_000;
  const genesisHash = overrides.genesisHash ?? sha256Hex('rig-genesis-' + operator.b64);
  const rpc = overrides.rpc ?? 'http://127.0.0.1:53550';
  const chain = overrides.chain ?? { chainId: 7, genesisHash, genesisDataHash: sha256Hex('rig-data-' + operator.b64) };
  const signatureChainId = overrides.signatureChainId ?? 7;
  const signatureDomainActivationHeight = overrides.signatureDomainActivationHeight ?? 0;
  const payload = {
    artifactSha256: sha256Hex('artifact-binary'),
    chainIdentity: chain.genesisHash,
    commit: sha256Hex('node-commit').slice(0, 40),
    dirty: false,
    reportedVersion: '0.1.0-rig',
    endpoint: rpc + '/',
    observedAt,
    qualifiedOperations: ['fee', 'nonce', 'broadcast', 'confirmation'],
    ...(overrides.payload ?? {}),
  };
  const deployment = overrides.deployment ?? {
    schema: 'dacs-testnet-deployment/v1',
    payload,
    signature: edSign(deployer.privateKey, 'dacs-testnet-deployment:v1\n' + canonicalize(payload)),
  };
  const stewardClaim = overrides.stewardClaim ?? ('did:demos:agent:' + steward.hex);
  const unsignedRail = overrides.railBody ?? rigRail(stewardClaim, Math.floor(observedAt / 1000));
  const rail = overrides.rail ?? {
    ...unsignedRail,
    signature: { signer: stewardClaim, ...edSign(steward.privateKey, 'dacs-rail:v1:' + contentHash(unsignedRail)) },
  };
  const railRecord = overrides.railRecord ?? {
    stewardPublicKey: steward.b64,
    stewardClaim,
    railRegistryVersion: 1,
    production: false,
    rail,
  };
  const body = {
    kind: 'rig',
    version: 4,
    chain,
    signatureChainId,
    signatureDomainActivationHeight,
    blockTwoHash: sha256Hex('block-two-' + operator.b64),
    rpcOrigins: [rpc],
    sellerOrigins: ['http://127.0.0.1:8787'],
    directoryOrigins: ['http://127.0.0.1:8788'],
    policyOrigins: ['http://127.0.0.1:8789'],
    enrollmentAttestationKey: enrollment.b64,
    deployerPublicKey: deployer.hex,
    deployment,
    railRecord,
    ...(overrides.body ?? {}),
  };
  const signDoc = (doc, version = doc.version, signer = operator.privateKey) => {
    const unsigned = { ...doc };
    delete unsigned.signature;
    const signature = edSign(signer, `dacs-rig-profile:v${version}\n` + canonicalize(unsigned));
    return Buffer.from(canonicalize({ ...unsigned, signature }));
  };
  const bytes = signDoc(body);
  const networkInfo = {
    chainId: signatureChainId,
    forks: { signatureDomain: { activated: true, activationHeight: signatureDomainActivationHeight } },
  };
  return { operator, deployer, steward, enrollment, observedAt, body, bytes, hash: sha256Hex(bytes), networkInfo, signDoc };
}

function setOperatorEnv(t, value) {
  const previous = process.env.DACS_RIG_OPERATOR_PUBLIC_KEY;
  if (value === undefined) delete process.env.DACS_RIG_OPERATOR_PUBLIC_KEY;
  else process.env.DACS_RIG_OPERATOR_PUBLIC_KEY = value;
  t.after(() => {
    if (previous === undefined) delete process.env.DACS_RIG_OPERATOR_PUBLIC_KEY;
    else process.env.DACS_RIG_OPERATOR_PUBLIC_KEY = previous;
  });
}

function refusal(reason) {
  return error => {
    assert.ok(error instanceof RigProfileError);
    assert.equal(error.code, 'rig_profile_invalid');
    assert.equal(error.reason, reason);
    assert.equal('cause' in error, false);
    assert.deepEqual(Object.keys(error).sort(), ['code', 'reason']);
    assert.equal(error.message, `rig_profile_invalid (${reason})`);
    return true;
  };
}

test('TP-1 constants, vectors, endpoints, and signing refusals hold when no rig profile is selected', async () => {
  assert.equal(activeRig(), undefined);
  assert.equal(wire.selectedRig(), undefined);
  assert.equal(networkIdentityRecord(), tp1);
  assert.equal(networkIdentityDigests(), tp1Digests);
  assert.equal(networkStamp(), undefined);

  assert.equal(sha256Hex(canonicalize(wire.TP1_APPROVED_IDENTITY_RECORD)), '4118a9181f5d6e475c446d44eebeb9fde703eba3fe4fde37ddfee40369f48066');
  assert.deepEqual([...wire.TP1_APPROVED_IDENTITY_RECORD_DIGESTS], ['4118a9181f5d6e475c446d44eebeb9fde703eba3fe4fde37ddfee40369f48066']);
  assert.deepEqual([...wire.TP1_REFUSED_CHAIN_IDENTITIES], []);
  assert.deepEqual([...wire.TP1_REFUSED_FIXTURE_CHAIN_IDENTITIES], ['834375ad6381d9eedbaea18bfe841416fe680e00fa74b09ab711fde45d08e8e2']);
  assert.equal(sha256Hex(canonicalize(wire.TESTNET_PROFILE_TP1)), '3b6d138ded9fdf44e68df66da4f9875403b25ced6eea80caf1074f70e6eb8b2e');
  assert.equal(sha256Hex(canonicalize(wire.TP1_CAPABILITIES)), 'f85778562f9f4d9621099f18de6b951769be0e725c639f0c9be9d968a880d0fd');
  assert.equal(sha256Hex(canonicalize(wire.DACS_SELLER_HTTP_ROUTES)), '0c2ca9f309381bbb73fe589041c7878e458dc11e18bafffe1f714a214ac61fb9');
  assert.equal(sha256Hex(canonicalize(wire.DACS_SELLER_HTTP_DOMAINS)), 'adfaf08bf6b8e53a0ba2ba3097fe7cd56aa0c1162660b6343a6149690f623732');
  assert.equal(sha256Hex(canonicalize(wire.DACS_SELLER_HTTP_LIMITS)), '69801e12323d7c522c4626ba4a7faab930c697cfb50de50d8a8a7a2ae757a4c7');
  assert.equal(TP1_APPROVED_CHAIN_IDENTITY, 'd59b54c2f70305e03d3a7e4d469f38295ffe4e4a62cb59b9f887057d0e5ca4bc');

  assert.equal(canonicalNodeEndpoint('https://node2.demos.sh/'), 'https://node2.demos.sh/');
  assert.equal(canonicalNodeEndpoint('http://127.0.0.1:53550/'), null);
  assert.equal(canonicalNodeEndpoint('http://10.0.0.1/'), null);
  assert.equal(canonicalNodeEndpoint('http://10.0.0.1/', { chainIdentity: '1'.repeat(64) }), null);
  assert.equal(canonicalNodeEndpoint('http://10.0.0.1/', { chainIdentity: TP1_APPROVED_CHAIN_IDENTITY }), 'http://10.0.0.1/');
  assert.equal(canonicalNodeEndpoint('http://127.0.0.1:53550/', { chainIdentity: TP1_APPROVED_CHAIN_IDENTITY }), 'http://127.0.0.1:53550/');
  assert.equal(canonicalNodeEndpoint('http://127.0.0.1:53550/', { chainIdentity: '1'.repeat(64) }), null);

  const vecFile = JSON.parse(readFileSync(new URL('../../vectors/dacs-seller-http-v1.json', import.meta.url), 'utf8'));
  const vec = Object.fromEntries(vecFile.vectors.map(v => [v.id, v.input]));
  const reqPayload = JSON.parse(Buffer.from(vec['request/valid-direct'].header, 'base64url').toString('utf8')).payload;
  const discDoc = JSON.parse(Buffer.from(vec['discovery/valid'].document, 'base64url').toString('utf8'));
  const delPayload = vec['delegation/valid'].delegation.payload;
  assert.equal(sha256Hex(wire.wireEnvelopeSigningBytes(reqPayload)), 'b955bdd1d1ed909d876e2e97e2365f81aa661ed25f5961b911c7582d2687b288');
  assert.equal(wire.wireRequestHash(reqPayload), 'd1091332e385efdfba2d1a8ef0f8b8f4072e879ca0b4f6e35c431973dd50f82b');
  assert.equal(sha256Hex(wire.discoverySigningBytes(discDoc.payload)), 'ce3345c84733dd052a4d957cbf8ad597fd1f9cc4d30d3eebb91c1d3157d940d4');

  const local = { endpoint: 'https://node2.demos.sh/', transportAuthority: 'tls', connectionId: 'c1' };
  const readAuthority = scope => ({
    local: scope.local, chainIdentity: tp1.chainIdentity, provenance: 'baseline-auth', sessionId: scope.sessionId,
    participants: scope.participants.map(claim => ({
      claim,
      profile: { id: wire.TP1_PROFILE_ID, revision: wire.TP1_PROFILE_REVISION, base: wire.TP1_BASE_REVISION, chainIdentity: tp1.chainIdentity, pinVersion: tp1.pinVersion },
      modules: wire.TESTNET_PROFILE_TP1.tuple,
    })),
  });
  await assert.rejects(wire.bindTp1Profile({
    record: { ...tp1, chainIdentity: '0'.repeat(64) },
    local: { endpoint: 'https://node2.demos.sh/', connectionId: 'c1', observedChainIdentity: '0'.repeat(64) },
    readAuthority: () => { throw new Error('should not call'); },
  }), { code: 'tp1_identity_unapproved' });
  await assert.rejects(wire.bindTp1Profile({
    record: { ...tp1, chainIdentity: fixtureChains[0] },
    local,
    readAuthority: () => { throw new Error('should not call'); },
  }), { code: 'tp1_identity_fixture' });

  const binding = await wire.bindTp1Profile({ record: tp1, local, readAuthority });
  const makeWireSigner = () => {
    const kp = keyPair();
    return { claim: 'did:demos:agent:' + kp.hex, sign: bytes => new Uint8Array(sign(null, Buffer.from(bytes), kp.privateKey)) };
  };
  const buyerSigner = makeWireSigner();
  const sellerSigner = makeWireSigner();

  // signWireResponse signs a valid response and refuses maxLifetimeMs
  const tp1Req = { ...reqPayload, buyer: buyerSigner.claim, seller: sellerSigner.claim, profile: binding.profile };
  const signedResp = await wire.signWireResponse(tp1Req, 200, '{"ok":true}', {
    signer: sellerSigner, binding, local, purchaseProfile: binding.profile, now: vecFile.now,
  });
  await wire.verifyWireResponse(tp1Req, {
    header: signedResp, status: 200, body: Buffer.from('{"ok":true}'), now: vecFile.now, binding, local,
  });
  await assert.rejects(wire.signWireResponse(tp1Req, 200, '{"ok":true}', {
    signer: sellerSigner, binding, local, purchaseProfile: binding.profile, now: vecFile.now, maxLifetimeMs: 1000,
  }), { code: 'seller_configuration_invalid' });

  // signSellerSessionDelegation signs for the named buyer and refuses a mismatched signer
  const tp1Del = { ...delPayload, buyer: buyerSigner.claim, seller: sellerSigner.claim, profile: binding.profile };
  const signedDel = await wire.signSellerSessionDelegation(tp1Del, buyerSigner, binding, local);
  await wire.verifySellerSessionDelegation(Buffer.from(JSON.stringify(signedDel)), {
    binding, local, buyer: buyerSigner.claim, seller: sellerSigner.claim,
    listingPin: tp1Del.listingPin, jobId: tp1Del.jobId, time: vecFile.now,
  });
  await assert.rejects(wire.signSellerSessionDelegation(tp1Del, sellerSigner, binding, local), { code: 'peer_delegation_invalid' });

  // Replay every vector in vectors/dacs-seller-http-v1.json against the unmocked TP-1 wire surface
  const capture = async fn => {
    try { return { ok: true, value: await fn() }; }
    catch (error) { return { ok: false, code: error instanceof wire.WireError ? error.code : error.message }; }
  };
  const vectorOutcomes = [];
  for (const v of vecFile.vectors) {
    const { kind, input } = v;
    let outcome;
    if (kind === 'request') {
      let payload = null;
      try { payload = JSON.parse(Buffer.from(input.header, 'base64url').toString('utf8'))?.payload; } catch {}
      const signBytes = payload ? await capture(() => sha256Hex(wire.wireEnvelopeSigningBytes(payload))) : null;
      const reqHash = payload?.kind === 'request' ? await capture(() => wire.wireRequestHash(payload)) : null;
      const opened = await capture(async () => {
        await wire.openWireEnvelope(input.header, 'request', { binding, local, purchaseProfile: binding.profile, requireDelegation: input.requireDelegation });
        return 'opened';
      });
      outcome = { signBytes, reqHash, opened };
    } else if (kind === 'response') {
      let payload = null;
      try { payload = JSON.parse(Buffer.from(input.header, 'base64url').toString('utf8'))?.payload; } catch {}
      const signBytes = payload ? await capture(() => sha256Hex(wire.wireEnvelopeSigningBytes(payload))) : null;
      const reqHash = input.request ? await capture(() => wire.wireRequestHash(input.request)) : null;
      const opened = await capture(async () => {
        await wire.openWireEnvelope(input.header, 'response', {
          binding, local, purchaseProfile: binding.profile, principal: vecFile.parties.seller, requireDelegation: Boolean(input.requireDelegation),
        });
        return 'opened';
      });
      outcome = { signBytes, reqHash, opened };
    } else if (kind === 'discovery') {
      let payload = null;
      try { payload = JSON.parse(Buffer.from(input.document, 'base64url').toString('utf8'))?.payload; } catch {}
      const signBytes = payload ? await capture(() => sha256Hex(wire.discoverySigningBytes(payload))) : null;
      const proof = await capture(async () => {
        await wire.verifyEndpointProof(Buffer.from(input.document, 'base64url'), {
          listing: input.listing, binding, local, now: vecFile.now, readListingEligibility: () => ({ eligible: true }),
        });
        return 'verified';
      });
      outcome = { signBytes, proof };
    } else if (kind === 'delegation') {
      const verify = await capture(async () => {
        await wire.verifySellerSessionDelegation(Buffer.from(JSON.stringify(input.delegation)), {
          binding, local, buyer: vecFile.parties.buyer, seller: vecFile.parties.seller,
          listingPin: vecFile.job.listingPin, jobId: vecFile.job.jobId, time: vecFile.now, ...input.scope,
        });
        return 'verified';
      });
      outcome = { hash: sha256Hex(canonicalize(input.delegation.payload)), verify };
    } else if (kind === 'binding') {
      const { approvedRecordDigests, local: vLocal = vecFile.localBindings.buyer, ...opts } = input;
      delete opts.gate;
      delete opts.view;
      outcome = await capture(async () => {
        await wire.bindTp1Profile({ ...opts, ...(approvedRecordDigests ? { approvedRecordDigests } : {}), local: vLocal, readAuthority });
        return 'bound';
      });
    } else if (kind === 'signing') {
      if (input.producer === 'discovery') {
        outcome = await capture(() => sha256Hex(wire.discoverySigningBytes(input.payload)));
      } else if (input.producer === 'envelope') {
        outcome = await capture(() => sha256Hex(wire.wireEnvelopeSigningBytes(input.payload)));
      } else if (input.producer === 'response') {
        const body = input.body === undefined ? '' : Buffer.from(input.body, 'base64url').toString('utf8');
        const pp = Object.hasOwn(input, 'purchaseProfile')
          ? (input.purchaseProfile === 'omitted' ? {} : { purchaseProfile: input.purchaseProfile })
          : { purchaseProfile: binding.profile };
        outcome = await capture(async () => {
          await wire.signWireResponse({ ...input.request, seller: sellerSigner.claim }, 200, body, {
            signer: sellerSigner, binding, local, now: vecFile.now, ...pp,
          });
          return 'signed';
        });
      } else if (input.producer === 'delegation') {
        outcome = await capture(async () => {
          await wire.signSellerSessionDelegation({ ...input.payload, buyer: buyerSigner.claim }, buyerSigner, binding, local);
          return 'signed';
        });
      } else {
        const body = input.body === undefined ? '' : Buffer.from(input.body, 'base64url').toString('utf8');
        outcome = await capture(async () => {
          await wire.signWireResponse({ ...tp1Req, path: input.path, bodyHash: sha256Hex(body) }, 200, body, {
            signer: sellerSigner, binding, local, now: vecFile.now, purchaseProfile: binding.profile,
          });
          return 'signed';
        });
      }
    }
    vectorOutcomes.push([v.id, outcome]);
  }
  assert.equal(vectorOutcomes.length, vecFile.vectors.length);
  assert.equal(vectorOutcomes.length, 206);
  assert.equal(sha256Hex(canonicalize(vectorOutcomes)), '51cbc1584b7a3da4502382cce617dd9618189a7e8f3c850444455401030f5065');
});

test('ordinary wire entry exposes only read-only selectedRig and cannot select a profile', () => {
  assert.equal(typeof wire.selectedRig, 'function');
  assert.equal(wire.selectedRig(), undefined);
  for (const forbidden of ['rigScope', 'withRigProfile', 'withRigRecovery', 'loadRigProfile', 'parseRigProfile', 'activeRig']) {
    assert.equal(forbidden in wire, false, `@kynesyslabs/dacs/wire must not export ${forbidden}`);
  }
});

test('operator env var, parsing, and loading never activate rig mode by themselves', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dacs-rig-nosilent-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sample = buildProfile({ observedAt: Date.now() - 1000 });
  const file = join(dir, 'network.json');
  await writeFile(file, sample.bytes, { mode: 0o600 });

  setOperatorEnv(t, sample.operator.b64);
  assert.equal(activeRig(), undefined);
  assert.equal(wire.selectedRig(), undefined);
  assert.equal(networkIdentityRecord(), tp1);
  assert.equal(networkIdentityDigests(), tp1Digests);
  assert.equal(networkStamp(), undefined);

  const parsed = parseRigProfile(sample.bytes, Date.now(), sample.operator.b64);
  assert.throws(() => parseRigProfile(sample.bytes, Date.now(), undefined), refusal('operator_key_missing'));
  assert.throws(() => parseRigProfile(sample.bytes, Date.now()), refusal('operator_key_missing'));
  const loaded = loadRigProfile(file);
  assert.equal(parsed.hash, sample.hash);
  assert.equal(loaded.hash, sample.hash);
  assert.equal(activeRig(), undefined);
  assert.equal(wire.selectedRig(), undefined);
  assert.equal(networkIdentityRecord(), tp1);
});

test('valid v4 profile parses, freezes deeply, and computes canonical digest', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dacs-rig-valid-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sample = buildProfile({ observedAt: Date.now() - 5000, signatureDomainActivationHeight: 17 });
  const file = join(dir, 'profile.json');
  await writeFile(file, sample.bytes, { mode: 0o600 });
  setOperatorEnv(t, sample.operator.b64);

  const profile = loadRigProfile(file, { hash: sample.hash, networkInfo: sample.networkInfo });
  assert.equal(profile.version, 4);
  assert.equal(profile.hash, sample.hash);
  assert.equal(profile.readOnly, false);
  assert.equal(profile.signatureDomainActivationHeight, 17);
  assert.equal(profile.record.recordId, 'rig/' + sample.hash);
  assert.equal(profile.record.pinVersion, 'rig/' + sample.hash);
  assert.equal(profile.record.chainIdentity, sample.body.chain.genesisHash);
  assert.equal(profile.recordDigest, sha256Hex(canonicalize(profile.record)));
  assert.deepEqual(profile.stamp, { kind: 'rig', hash: sample.hash });
  assert.ok(Object.isFrozen(profile));
  assert.ok(Object.isFrozen(profile.deployment.payload));
  assert.ok(Object.isFrozen(profile.rpcOrigins));
  assert.ok(Object.isFrozen(profile.record.provenance));

  for (const chainId of [null, 'private-test', '7', 7, 0, 1337, Number.MAX_SAFE_INTEGER]) {
    const sigChain = typeof chainId === 'number' ? chainId : 7;
    const variant = buildProfile({
      observedAt: sample.observedAt,
      chain: { chainId, genesisHash: sha256Hex('g-' + String(chainId)), genesisDataHash: sha256Hex('d-' + String(chainId)) },
      signatureChainId: sigChain,
    });
    const parsed = parseRigProfile(variant.bytes, sample.observedAt, variant.operator.b64);
    assert.deepEqual(parsed.chain.chainId, chainId);
    assert.equal(parsed.signatureChainId, sigChain);
  }
});

test('literal private origins only, with exact canonical spelling', () => {
  for (const host of ['127.0.0.1', '127.255.0.1:53550', '[::1]', '[::1]:8000', '10.0.1.1', '172.16.0.1', '172.31.0.1', '192.168.3.4']) {
    assert.equal(privateRpcOrigin('http://' + host), true, host);
    assert.equal(privateRpcOrigin('https://' + host), true, host);
  }
  for (const value of [
    null, undefined, 42, '', 'http://localhost', 'https://example.org', 'https://192.0.2.1',
    'http://172.15.0.1', 'http://172.32.0.1', 'http://10.1.1.1.example', 'https://127.1',
    'http://0177.0.0.1', 'http://127.0.0.1:80', 'https://127.0.0.1:443',
    'http://10.0.0.1/', 'https://u@127.0.0.1', 'ftp://127.0.0.1', 'http://127.0.0.1?',
    'http://127.0.0.1#', 'http://[::ffff:7f00:1]', 'http://[0:0:0:0:0:0:0:1]',
  ]) {
    assert.equal(privateRpcOrigin(value), false, String(value));
  }
});

test('each origin list is canonical, mandatory, bounded, unique and included in the rig digest', () => {
  const sample = buildProfile();
  const original = JSON.parse(sample.bytes.toString('utf8'));
  for (const role of ['sellerOrigins', 'directoryOrigins', 'policyOrigins']) {
    const parse = origins => parseRigProfile(sample.signDoc({ ...original, [role]: origins }), sample.observedAt, sample.operator.b64);
    for (const invalid of [
      null, [], original[role][0], [...original[role], ...original[role]],
      Array.from({ length: 17 }, (_, i) => 'http://10.0.0.' + i),
      ['https://seller.example.com'], ['http://127.1'], ['https://192.0.2.1'],
      ['http://user@10.0.0.1'], ['http://10.0.0.1/'], ['http://10.0.0.1?'], ['http://10.0.0.1#'],
    ]) {
      assert.throws(() => parse(invalid), refusal(role.replace('Origins', '_origins_invalid')));
    }
    const valid = parse(['https://172.16.0.1', 'http://[::1]:8000']);
    assert.notEqual(valid.hash, sample.hash);
    assert.ok(Object.isFrozen(valid[role]));
    const omitted = { ...original };
    delete omitted[role];
    assert.throws(() => parseRigProfile(sample.signDoc(omitted), sample.observedAt, sample.operator.b64), refusal('profile_shape_invalid'));
  }
});

test('assertPrivateChain and profile validation refuse public, mainnet, fixture, and malformed chains', () => {
  const sample = buildProfile();
  const validGenesis = sample.body.chain.genesisHash;
  assert.throws(() => assertPrivateChain(tp1.chainIdentity, 7), /rig_chain_refused/);
  assert.throws(() => assertPrivateChain(TP1_APPROVED_CHAIN_IDENTITY, null), /rig_chain_refused/);
  for (const badGenesis of ['', 'not-hex', 'A'.repeat(64), '0'.repeat(63), '0'.repeat(65), null, 7]) {
    assert.throws(() => assertPrivateChain(badGenesis, 7), /rig_chain_refused/);
  }
  for (const badId of ['', ' ', -0, -1, 0.1, 2 ** 53, true, false, {}, [], 'production', 'PRODUCTION', 'main', 'main-net', 'demos-MAINNET', 'main_net', tp1.chainIdentity, 'bad space', 'a'.repeat(129)]) {
    assert.throws(() => assertPrivateChain(validGenesis, badId), /rig_chain_refused/);
  }
  for (const fixtureGenesis of fixtureChains) {
    const withFixture = buildProfile({
      observedAt: sample.observedAt,
      chain: { chainId: 7, genesisHash: fixtureGenesis, genesisDataHash: sha256Hex('d') },
    });
    assert.throws(() => parseRigProfile(withFixture.bytes, sample.observedAt, withFixture.operator.b64), refusal('chain_invalid'));
  }

  // Public testnet signature chain id (1) is refused as number, numeric text, or signatureChainId with null/named chainId
  for (const deniedId of [1, '1', '01', '1.0', '1e0', '0x1']) {
    assert.throws(() => assertPrivateChain(validGenesis, deniedId), /rig_chain_refused/, String(deniedId));
  }
  for (const [chainId, signatureChainId, reason] of [
    [1, 1, 'chain_invalid'],
    ['1', 1, 'chain_invalid'],
    ['01', 1, 'chain_invalid'],
    [null, 1, 'public_signature_chain_id'],
    ['private-test', 1, 'public_signature_chain_id'],
  ]) {
    const denied = buildProfile({
      observedAt: sample.observedAt,
      chain: { chainId, genesisHash: sha256Hex('denied-' + String(chainId)), genesisDataHash: sha256Hex('denied-d-' + String(chainId)) },
      signatureChainId,
    });
    assert.throws(() => parseRigProfile(denied.bytes, sample.observedAt, denied.operator.b64), refusal(reason));
  }
  assert.throws(() => rigSignatureDomain({ chainId: 1, forks: { signatureDomain: { activated: true, activationHeight: 0 } } }), refusal('public_signature_chain_id'));

  // Other private chain ids such as 1337 stay accepted
  for (const [chainId, signatureChainId] of [[1337, 1337], ['1337', 1337], [null, 1337]]) {
    const allowed = buildProfile({
      observedAt: sample.observedAt,
      chain: { chainId, genesisHash: sha256Hex('ok-1337-' + String(chainId)), genesisDataHash: sha256Hex('ok-d-' + String(chainId)) },
      signatureChainId,
    });
    assert.equal(parseRigProfile(allowed.bytes, sample.observedAt, allowed.operator.b64).signatureChainId, 1337);
  }
});

test('versions other than 4 are refused with profile_version_unsupported in both modes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dacs-rig-ver-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sample = buildProfile({ observedAt: Date.now() - 1000 });
  setOperatorEnv(t, sample.operator.b64);

  for (const badVersion of [1, 2, 3, 5, '4', undefined]) {
    const doc = JSON.parse(sample.bytes.toString('utf8'));
    delete doc.signatureDomainActivationHeight;
    if (badVersion === undefined) delete doc.version;
    else doc.version = badVersion;
    const file = join(dir, `profile-v${String(badVersion)}.json`);
    await writeFile(file, sample.signDoc(doc, badVersion ?? 4), { mode: 0o600 });
    let calls = 0;
    for (const select of [withRigProfile, withRigRecovery]) {
      assert.throws(() => select(file, () => { calls++; }, { write: () => { calls++; } }), refusal('profile_version_unsupported'));
    }
    assert.equal(calls, 0);
  }
});

test('only the independent operator key authorizes scope entry with no fallback', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dacs-rig-op-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const a = buildProfile({ observedAt: Date.now() - 1000 });
  const b = buildProfile({ observedAt: Date.now() - 1000 });
  const fileA = join(dir, 'a.json');
  const fileB = join(dir, 'b.json');
  await writeFile(fileA, a.bytes, { mode: 0o600 });
  await writeFile(fileB, b.bytes, { mode: 0o600 });

  let entered = 0;
  setOperatorEnv(t, undefined);
  assert.throws(() => withRigProfile(fileA, () => { entered++; }, quiet), refusal('operator_key_missing'));
  assert.throws(() => withRigRecovery(fileA, () => { entered++; }, quiet), refusal('operator_key_missing'));

  process.env.DACS_RIG_OPERATOR_PUBLIC_KEY = 'not-a-valid-key';
  assert.throws(() => withRigProfile(fileA, () => { entered++; }, quiet), refusal('operator_key_invalid'));

  process.env.DACS_RIG_OPERATOR_PUBLIC_KEY = b.operator.b64;
  assert.throws(() => withRigProfile(fileA, () => { entered++; }, quiet), refusal('operator_signature_invalid'));
  assert.throws(() => withRigRecovery(fileA, () => { entered++; }, quiet), refusal('operator_signature_invalid'));
  assert.equal(entered, 0);
  assert.equal(activeRig(), undefined);

  await withRigProfile(fileB, rig => {
    entered++;
    assert.equal(rig.hash, b.hash);
  }, quiet);
  assert.equal(entered, 1);
  assert.equal(activeRig(), undefined);
});

test('freshness boundaries enforce future and 30-day limits while recovery stays read-only', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dacs-rig-age-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const now = Date.now();
  const stale = buildProfile({ observedAt: now - 31 * DAY_MS });
  const future = buildProfile({ observedAt: now + 60_000 });
  const staleFile = join(dir, 'stale.json');
  const futureFile = join(dir, 'future.json');
  await writeFile(staleFile, stale.bytes, { mode: 0o600 });
  await writeFile(futureFile, future.bytes, { mode: 0o600 });

  assert.equal(parseRigProfile(stale.bytes, stale.observedAt + 30 * DAY_MS, stale.operator.b64).hash, stale.hash);
  assert.throws(() => parseRigProfile(stale.bytes, stale.observedAt + 30 * DAY_MS + 1, stale.operator.b64), refusal('deployment_stale'));
  assert.throws(() => parseRigProfile(stale.bytes, stale.observedAt - 1, stale.operator.b64), refusal('deployment_future'));

  setOperatorEnv(t, stale.operator.b64);
  assert.throws(() => withRigProfile(staleFile, () => {}, quiet), refusal('deployment_stale'));
  await withRigRecovery(staleFile, rig => {
    assert.equal(rig.readOnly, true);
    assert.equal(matchesRigProfile(staleFile), true);
    assert.throws(() => assertRigWrite(), refusal('read_only'));
    assert.throws(() => withRigProfile(staleFile, () => {}, quiet), refusal('read_only'));
  }, quiet);

  process.env.DACS_RIG_OPERATOR_PUBLIC_KEY = future.operator.b64;
  assert.throws(() => withRigProfile(futureFile, () => {}, quiet), refusal('deployment_future'));
  assert.throws(() => withRigRecovery(futureFile, () => {}, quiet), refusal('deployment_future'));

  // assertRigWrite re-checks freshness inside an already-open write scope
  const fresh = buildProfile({ observedAt: now - 1000 });
  const freshFile = join(dir, 'fresh.json');
  await writeFile(freshFile, fresh.bytes, { mode: 0o600 });
  process.env.DACS_RIG_OPERATOR_PUBLIC_KEY = fresh.operator.b64;
  await withRigProfile(freshFile, () => {
    assert.doesNotThrow(() => assertRigWrite());
    const clock = t.mock.method(Date, 'now', () => fresh.observedAt + 30 * DAY_MS + 1);
    try {
      assert.throws(() => assertRigWrite(), refusal('deployment_stale'));
    } finally {
      clock.mock.restore();
    }
  }, quiet);
});

test('changed bytes, noncanonical JSON, BOM, and file-size/file-change faults are refused', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dacs-rig-bytes-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sample = buildProfile({ observedAt: Date.now() - 1000 });
  setOperatorEnv(t, sample.operator.b64);

  assert.throws(() => parseRigProfile(Buffer.concat([sample.bytes, Buffer.from('\n')]), sample.observedAt, sample.operator.b64), refusal('noncanonical'));
  assert.throws(() => parseRigProfile(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), sample.bytes]), sample.observedAt, sample.operator.b64), refusal('noncanonical'));
  assert.throws(() => parseRigProfile(Buffer.from('{"kind":"rig",' + sample.bytes.toString('utf8').slice(1)), sample.observedAt, sample.operator.b64), refusal('noncanonical'));
  assert.throws(() => parseRigProfile(Buffer.from(sample.bytes.toString('utf8').replace('"signatureDomainActivationHeight":0', '"signatureDomainActivationHeight":9007199254740992')), sample.observedAt, sample.operator.b64), refusal('noncanonical'));

  // Single-byte tamper in signed body fails operator signature
  const tampered = Buffer.from(sample.bytes);
  const idx = tampered.indexOf('0.1.0-rig');
  tampered[idx] = '9'.charCodeAt(0);
  assert.throws(() => parseRigProfile(tampered, sample.observedAt, sample.operator.b64), refusal('operator_signature_invalid'));

  // Empty, oversized, directory, and symlink files are refused
  const emptyFile = join(dir, 'empty.json');
  const bigFile = join(dir, 'big.json');
  const realFile = join(dir, 'real.json');
  const linkFile = join(dir, 'link.json');
  await writeFile(emptyFile, Buffer.alloc(0));
  await writeFile(bigFile, Buffer.alloc(65537, 0x20));
  await writeFile(realFile, sample.bytes);
  await symlink(realFile, linkFile);

  assert.throws(() => loadRigProfile(emptyFile), refusal('file_size_invalid'));
  assert.throws(() => loadRigProfile(bigFile), refusal('file_size_invalid'));
  assert.throws(() => loadRigProfile(dir), refusal('file_unreadable'));
  assert.throws(() => loadRigProfile(linkFile), refusal('file_unreadable'));

  // File whose size changes between fstatSync and readSync is refused with file_changed
  const execFileAsync = promisify(execFile);
  const rigUrl = new URL('../../dist/wire/rig.js', import.meta.url).href;
  const probe = `
    import { register } from 'node:module';
    const hook = \`export async function load(url, context, nextLoad) {
      if (url === 'node:fs') return { format: 'module', shortCircuit: true, source: \\\`
        import { createRequire } from 'node:module';
        const real = createRequire(process.cwd() + '/package.json')('node:fs');
        export const { constants, closeSync, fstatSync, openSync } = real;
        export function readSync(fd, buf, ...rest) { const n = real.readSync(fd, buf, ...rest); return n > 0 ? n - 1 : n; }
      \\\` };
      return nextLoad(url, context);
    }\`;
    register('data:text/javascript,' + encodeURIComponent(hook));
    const { loadRigProfile, RigProfileError } = await import(${JSON.stringify(rigUrl)});
    try { loadRigProfile(${JSON.stringify(realFile)}); process.exit(2); }
    catch (e) { if (!(e instanceof RigProfileError) || e.reason !== 'file_changed') process.exit(3); }
  `;
  await execFileAsync(process.execPath, ['--input-type=module', '-e', probe], {
    env: { ...process.env, DACS_RIG_OPERATOR_PUBLIC_KEY: sample.operator.b64 },
  });
});

test('every RigProfileFailure reason is exercised without leaking paths, keys, or parser details', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dacs-rig-reasons-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sample = buildProfile({ observedAt: Date.now() - 1000, signatureDomainActivationHeight: 5 });
  const filePath = join(dir, 'profile.json');
  await writeFile(filePath, sample.bytes, { mode: 0o600 });
  setOperatorEnv(t, sample.operator.b64);

  const marker = 'secret-marker-must-never-appear';
  const file = JSON.parse(sample.bytes.toString('utf8'));
  const observed = sample.observedAt;
  const parse = (doc, now = observed, op = sample.operator.b64) => parseRigProfile(sample.signDoc(doc), now, op);

  const cases = [
    ['path_invalid', () => loadRigProfile(marker)],
    ['file_unreadable', () => loadRigProfile(filePath + marker)],
    ['file_size_invalid', () => parseRigProfile(Buffer.alloc(65537), observed, sample.operator.b64)],
    ['utf8_invalid', () => parseRigProfile(Buffer.from([0xff, 0xfe]), observed, sample.operator.b64)],
    ['json_invalid', () => parseRigProfile(Buffer.from('{"' + marker), observed, sample.operator.b64)],
    ['noncanonical', () => parseRigProfile(Buffer.concat([sample.bytes, Buffer.from(' ')]), observed, sample.operator.b64)],
    ['profile_shape_invalid', () => parse({ ...file, extraField: true })],
    ['profile_version_unsupported', () => parseRigProfile(sample.signDoc({ ...file, version: 3 }, 3), observed, sample.operator.b64)],
    ['operator_key_missing', () => parseRigProfile(sample.bytes, observed, '')],
    ['operator_key_invalid', () => parseRigProfile(sample.bytes, observed, marker)],
    ['operator_signature_invalid', () => parseRigProfile(sample.bytes, observed, file.enrollmentAttestationKey)],
    ['digest_invalid', () => loadRigProfile(filePath, { hash: marker, networkInfo: sample.networkInfo })],
    ['digest_mismatch', () => loadRigProfile(filePath, { hash: '0'.repeat(64), networkInfo: sample.networkInfo })],
    ['chain_invalid', () => parse({ ...file, chain: { ...file.chain, genesisHash: tp1.chainIdentity } })],
    ['chain_invalid', () => parse({ ...file, chain: { ...file.chain, genesisDataHash: 'not-a-hash' } })],
    ['signature_chain_invalid', () => parse({ ...file, signatureChainId: -1 })],
    ['signature_chain_mismatch', () => parse({ ...file, signatureChainId: file.signatureChainId + 1 })],
    ['block_two_hash_invalid', () => parse({ ...file, blockTwoHash: marker })],
    ['profile_shape_invalid', () => { const d = structuredClone(file); delete d.signatureDomainActivationHeight; return parse(d); }],
    ['activation_height_invalid', () => parse({ ...file, signatureDomainActivationHeight: -1 })],
    ['activation_height_mismatch', () => loadRigProfile(filePath, { hash: sample.hash, networkInfo: { chainId: 7, forks: { signatureDomain: { activated: true, activationHeight: 6 } } } })],
    ['network_chain_invalid', () => rigSignatureDomain({ chainId: 'bad', forks: {} })],
    ['network_chain_mismatch', () => loadRigProfile(filePath, { hash: sample.hash, networkInfo: { chainId: 8, forks: { signatureDomain: { activated: true, activationHeight: 5 } } } })],
    ['network_fork_invalid', () => rigSignatureDomain({ chainId: 7, forks: { signatureDomain: { activated: 'yes', activationHeight: 5 } } })],
    ['network_fork_inactive', () => rigSignatureDomain({ chainId: 7, forks: { signatureDomain: { activated: false, activationHeight: 5 } } })],
    ['network_height_invalid', () => rigSignatureDomain({ chainId: 7, forks: { signatureDomain: { activated: true, activationHeight: '5' } } })],
    ['rpc_origins_invalid', () => parse({ ...file, rpcOrigins: ['https://example.org'] })],
    ['seller_origins_invalid', () => parse({ ...file, sellerOrigins: ['https://example.org'] })],
    ['directory_origins_invalid', () => parse({ ...file, directoryOrigins: ['https://example.org'] })],
    ['policy_origins_invalid', () => parse({ ...file, policyOrigins: ['https://example.org'] })],
    ['enrollment_key_invalid', () => parse({ ...file, enrollmentAttestationKey: marker })],
    ['deployer_key_invalid', () => parse({ ...file, deployerPublicKey: marker })],
    ['deployment_invalid', () => parse({ ...file, deployment: null })],
    ['deployment_invalid', () => parse({ ...file, deployment: { ...file.deployment, schema: 'other/v1' } })],
    ['deployment_chain_mismatch', () => parse({ ...file, deployment: { ...file.deployment, payload: { ...file.deployment.payload, chainIdentity: '1'.repeat(64) } } })],
    ['deployment_build_invalid', () => parse({ ...file, deployment: { ...file.deployment, payload: { ...file.deployment.payload, commit: 'short' } } })],
    ['deployment_operations_invalid', () => parse({ ...file, deployment: { ...file.deployment, payload: { ...file.deployment.payload, qualifiedOperations: ['fee'] } } })],
    ['deployment_endpoint_invalid', () => parse({ ...file, deployment: { ...file.deployment, payload: { ...file.deployment.payload, endpoint: marker } } })],
    ['deployment_signature_invalid', () => parse({ ...file, deployment: { ...file.deployment, signature: { algorithm: 'ed25519', value: marker } } })],
    ['clock_invalid', () => parseRigProfile(sample.bytes, -1, sample.operator.b64)],
    ['deployment_time_invalid', () => parse({ ...file, deployment: { ...file.deployment, payload: { ...file.deployment.payload, observedAt: -1 } } })],
    ['deployment_future', () => parseRigProfile(sample.bytes, observed - 1, sample.operator.b64)],
    ['deployment_stale', () => parseRigProfile(sample.bytes, observed + 30 * DAY_MS + 1, sample.operator.b64)],
    ['key_reuse', () => parse({ ...file, enrollmentAttestationKey: sample.operator.b64 })],
    ['rail_record_invalid', () => parse({ ...file, railRecord: null })],
    ['rail_record_invalid', () => parse({ ...file, railRecord: { ...file.railRecord, railRegistryVersion: 2 } })],
    ['rail_record_invalid', () => parse({ ...file, railRecord: { ...file.railRecord, production: true } })],
    ['steward_key_invalid', () => parse({ ...file, railRecord: { ...file.railRecord, stewardPublicKey: marker } })],
    ['steward_claim_mismatch', () => parse({ ...file, railRecord: { ...file.railRecord, stewardClaim: 'did:demos:agent:' + '0'.repeat(64) } })],
    ['rail_invalid', () => parse({ ...file, railRecord: { ...file.railRecord, rail: { ...file.railRecord.rail, railVersion: 2 } } })],
    ['rail_signature_invalid', () => parse({ ...file, railRecord: { ...file.railRecord, rail: { ...file.railRecord.rail, signature: { ...file.railRecord.rail.signature, value: marker } } } })],
  ];

  for (const [reason, fn] of cases) {
    assert.throws(fn, error => {
      assert.equal(String(error).includes(marker), false, `${reason} leaked marker`);
      return refusal(reason)(error);
    }, `expected ${reason}`);
  }

  // Also test read_only and profile_mismatch
  const other = buildProfile({ operator: sample.operator, observedAt: sample.observedAt });
  const otherPath = join(dir, 'other.json');
  await writeFile(otherPath, other.bytes, { mode: 0o600 });
  await withRigProfile(filePath, () => {
    assert.throws(() => withRigProfile(otherPath, () => {}, quiet), refusal('profile_mismatch'));
    assert.throws(() => withRigRecovery(otherPath, () => {}, quiet), refusal('profile_mismatch'));
    assert.equal(matchesRigProfile(filePath), true);
    assert.equal(matchesRigProfile(otherPath), false);
  }, quiet);
  await withRigRecovery(filePath, () => {
    assert.throws(() => assertRigWrite(), refusal('read_only'));
    assert.throws(() => withRigProfile(filePath, () => {}, quiet), refusal('read_only'));
  }, quiet);

  // Numeric string chainId must be canonical decimal matching signatureChainId
  for (const badTextId of ['8', '07', '7.0', '7e0', '0x7']) {
    assert.throws(() => parse({ ...file, chain: { ...file.chain, chainId: badTextId } }), refusal('signature_chain_mismatch'));
  }
});

test('concurrent async scopes stay isolated, descendants inherit their scope, and leaving ends it', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dacs-rig-scope-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sharedOperator = keyPair();
  const a = buildProfile({ operator: sharedOperator, observedAt: Date.now() - 1000, rpc: 'http://127.0.0.1:53551' });
  const b = buildProfile({ operator: sharedOperator, observedAt: Date.now() - 1000, rpc: 'http://127.0.0.1:53552' });
  const fileA = join(dir, 'a.json');
  const fileB = join(dir, 'b.json');
  await writeFile(fileA, a.bytes, { mode: 0o600 });
  await writeFile(fileB, b.bytes, { mode: 0o600 });
  setOperatorEnv(t, sharedOperator.b64);

  const warnings = [];
  const capture = { write: text => warnings.push(text) };

  let releaseA;
  let releaseB;
  const gateA = new Promise(r => { releaseA = r; });
  const gateB = new Promise(r => { releaseB = r; });
  const seen = [];
  let detachedChild;

  const taskA = withRigProfile(fileA, async rig => {
    seen.push(['a-enter', activeRig()?.hash, wire.selectedRig()?.profile.hash]);
    detachedChild = new Promise(resolve => {
      setTimeout(() => {
        resolve(activeRig()?.hash);
      }, 20);
    });
    await gateA;
    seen.push(['a-after', activeRig()?.hash, networkIdentityRecord().pinVersion]);
    return rig.hash;
  }, capture);

  // Outside any scope while taskA is active
  assert.equal(activeRig(), undefined);
  assert.equal(wire.selectedRig(), undefined);
  assert.equal(networkIdentityRecord(), tp1);

  const taskB = withRigProfile(fileB, async rig => {
    seen.push(['b-enter', activeRig()?.hash, wire.selectedRig()?.profile.hash]);
    await gateB;
    seen.push(['b-after', activeRig()?.hash, networkIdentityRecord().pinVersion]);
    return rig.hash;
  }, capture);

  await new Promise(r => setImmediate(r));
  assert.equal(activeRig(), undefined);
  releaseB();
  await taskB;
  assert.equal(activeRig(), undefined);
  releaseA();
  const [resA, resB] = await Promise.all([taskA, taskB]);

  assert.equal(resA, a.hash);
  assert.equal(resB, b.hash);
  assert.equal(activeRig(), undefined);
  assert.equal(wire.selectedRig(), undefined);
  assert.equal(await detachedChild, a.hash);
  assert.deepEqual(seen, [
    ['a-enter', a.hash, a.hash],
    ['b-enter', b.hash, b.hash],
    ['b-after', b.hash, 'rig/' + b.hash],
    ['a-after', a.hash, 'rig/' + a.hash],
  ]);
  assert.deepEqual(warnings, [
    `WARNING rig mode profile sha256=${a.hash} — not testnet evidence\n`,
    `WARNING rig mode profile sha256=${b.hash} — not testnet evidence\n`,
  ]);

  // Scope also unwinds cleanly on thrown error
  await assert.rejects(withRigProfile(fileA, async () => {
    assert.equal(activeRig()?.hash, a.hash);
    throw new Error('boom');
  }, quiet), /boom/);
  assert.equal(activeRig(), undefined);
});

test('evidence stamping and reading keep TP-1 and distinct rig profiles strictly separated', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dacs-rig-evidence-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sharedOperator = keyPair();
  const a = buildProfile({ operator: sharedOperator, observedAt: Date.now() - 1000 });
  const b = buildProfile({ operator: sharedOperator, observedAt: Date.now() - 1000 });
  const fileA = join(dir, 'a.json');
  const fileB = join(dir, 'b.json');
  await writeFile(fileA, a.bytes, { mode: 0o600 });
  await writeFile(fileB, b.bytes, { mode: 0o600 });
  setOperatorEnv(t, sharedOperator.b64);

  const plain = { jobId: 'job-1', value: 'exact' };
  assert.equal(stampEvidence(plain), plain);
  assert.deepEqual(readEvidence(plain), plain);
  assert.throws(() => stampEvidence({ ...plain, networkProfile: { kind: 'rig', hash: a.hash } }), /network_profile_conflict/);

  let stampedA;
  await withRigProfile(fileA, () => {
    assert.equal(networkStamp(), `{"kind":"rig","hash":"${a.hash}"}`);
    stampedA = stampEvidence(plain);
    assert.deepEqual(stampedA, { ...plain, networkProfile: { kind: 'rig', hash: a.hash } });
    assert.deepEqual(readEvidence(stampedA), plain);
    assert.throws(() => readEvidence(plain), /network_profile_mismatch/);
    assert.throws(() => stampEvidence(stampedA), /network_profile_conflict/);
    assert.throws(() => readEvidence({ ...plain, networkProfile: { kind: 'rig', hash: a.hash, extra: 1 } }), /network_profile_mismatch/);
    assert.throws(() => readEvidence({ ...plain, networkProfile: { kind: 'other', hash: a.hash } }), /network_profile_mismatch/);
    assert.throws(() => readEvidence({ ...plain, networkProfile: null }), /network_profile_mismatch/);
    const protoForged = Object.assign(Object.create({ kind: 'rig', hash: a.hash }), { a: 1, b: 2 });
    assert.throws(() => readEvidence({ ...plain, networkProfile: protoForged }), /network_profile_mismatch/);
  }, quiet);

  // Stamped rig evidence is rejected outside rig scope and inside another rig scope
  assert.throws(() => readEvidence(stampedA), /network_profile_mismatch/);
  await withRigProfile(fileB, () => {
    assert.throws(() => readEvidence(stampedA), /network_profile_mismatch/);
  }, quiet);
});

test('a stored mark is accepted in either member order under its own profile, and only a missing one without a profile', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dacs-rig-mark-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const operator = keyPair(), files = [join(dir, 'a.json'), join(dir, 'b.json')];
  const [a, b] = files.map(() => buildProfile({ operator, observedAt: Date.now() - 1000 }));
  await writeFile(files[0], a.bytes, { mode: 0o600 });
  await writeFile(files[1], b.bytes, { mode: 0o600 });
  setOperatorEnv(t, operator.b64);
  const [first, second] = acceptedMarks(a.hash);

  assert.equal(matchesNetworkStamp(undefined), true);
  for (const stored of [null, '', first, second]) assert.equal(matchesNetworkStamp(stored), false, `without a profile: ${stored}`);

  const rigA = await withRigProfile(files[0], rig => {
    assert.deepEqual([matchesNetworkStamp(first), matchesNetworkStamp(second)], [true, true]);
    for (const [what, stored] of refusedMarks(a.hash)) assert.equal(matchesNetworkStamp(stored), false, what);
    for (const stored of [undefined, null, 1, true, [first], Buffer.from(first), new String(first), { kind: 'rig', hash: a.hash }]) {
      assert.equal(matchesNetworkStamp(stored), false, `no string: ${typeof stored}`);
    }
    return rig;
  }, quiet);

  // A profile the caller kept decides instead of the active one.
  await withRigProfile(files[1], () => {
    assert.deepEqual([first, second].map(stored => matchesNetworkStamp(stored)), [false, false]);
    assert.deepEqual([first, second].map(stored => matchesNetworkStamp(stored, rigA)), [true, true]);
    assert.equal(matchesNetworkStamp(networkStamp(), rigA), false);
  }, quiet);
});

test('a retained selection refuses every method after its scope ends or inside another scope', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dacs-rig-selection-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sharedOperator = keyPair();
  const a = buildProfile({ operator: sharedOperator, observedAt: Date.now() - 1000 });
  const b = buildProfile({ operator: sharedOperator, observedAt: Date.now() - 1000 });
  const fileA = join(dir, 'a.json');
  const fileB = join(dir, 'b.json');
  await writeFile(fileA, a.bytes, { mode: 0o600 });
  await writeFile(fileB, b.bytes, { mode: 0o600 });
  setOperatorEnv(t, sharedOperator.b64);

  const plain = { jobId: 'job-1' };
  const status = { state: 'included', blockNumber: 1, resultCommittedInBlock: 2, checkedThroughBlock: 2 };
  const reply = { result: 200, response: {}, extra: '', require_reply: false };
  const stampedA = await withRigProfile(fileA, () => stampEvidence(plain), quiet);
  const stampedB = await withRigProfile(fileB, () => stampEvidence(plain), quiet);

  let readOnlySel;
  await withRigRecovery(fileA, () => {
    readOnlySel = wire.selectedRig();
    assert.equal(readOnlySel.profile.readOnly, true);
    assert.throws(() => readOnlySel.assertWrite(), refusal('read_only'));
    // Readers stamp a record to compare it with the stored text; only a write needs `assertWrite`.
    assert.deepEqual(readOnlySel.stampEvidence(plain), stampedA);
    assert.deepEqual(readOnlySel.readEvidence(stampedA), plain);
    assert.doesNotThrow(() => readOnlySel.assertNetwork(a.networkInfo));
    assert.equal(readOnlySel.committedInclusion(status, 1), true);
    assert.equal(readOnlySel.validStatusReply(reply), true);
    assert.doesNotThrow(() => readOnlySel.assertPrivateChain(a.body.chain.genesisHash, 7));
  }, quiet);

  const assertAllRefused = evidence => {
    assert.throws(() => readOnlySel.assertWrite(), refusal('profile_mismatch'));
    assert.throws(() => readOnlySel.stampEvidence(plain), refusal('profile_mismatch'));
    assert.throws(() => readOnlySel.readEvidence(evidence), refusal('profile_mismatch'));
    assert.throws(() => readOnlySel.readEvidence(stampedA), refusal('profile_mismatch'));
    assert.throws(() => readOnlySel.assertNetwork(a.networkInfo), refusal('profile_mismatch'));
    assert.throws(() => readOnlySel.committedInclusion(status, 1), refusal('profile_mismatch'));
    assert.throws(() => readOnlySel.validStatusReply(reply), refusal('profile_mismatch'));
    assert.throws(() => readOnlySel.assertPrivateChain(a.body.chain.genesisHash, 7), refusal('profile_mismatch'));
  };

  // After its scope ends (TP-1 context)
  assertAllRefused(plain);

  // Inside another profile's write scope
  await withRigProfile(fileB, () => {
    assertAllRefused(stampedB);
  }, quiet);

  // Inside the same profile's write scope (different access mode)
  let writeSel;
  await withRigProfile(fileA, () => {
    writeSel = wire.selectedRig();
    assert.deepEqual(writeSel.stampEvidence(plain), stampedA);
    assertAllRefused(stampedA);
  }, quiet);
  assert.throws(() => writeSel.stampEvidence(plain), refusal('profile_mismatch'));
  assert.throws(() => writeSel.assertWrite(), refusal('profile_mismatch'));
});
