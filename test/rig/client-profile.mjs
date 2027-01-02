import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs/canonical';
import { rigRail } from '@kynesyslabs/dacs/rig';

export function keyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const b64 = publicKey.export({ format: 'jwk' }).x;
  const hex = Buffer.from(b64, 'base64url').toString('hex');
  return { privateKey, b64, hex };
}

function edSign(privateKey, text) {
  return { algorithm: 'ed25519', value: sign(null, Buffer.from(text), privateKey).toString('base64url') };
}

export async function makeRigFixture(t, overrides = {}) {
  const operator = keyPair();
  const deployer = keyPair();
  const steward = keyPair();
  const enrollment = keyPair();
  const observedAt = overrides.observedAt ?? Date.now() - 60_000;
  const rpc = overrides.rpc ?? 'http://127.0.0.1:53570';
  const seller = overrides.seller ?? 'http://127.0.0.1:8797';
  const directory = overrides.directory ?? 'http://127.0.0.1:8798';
  const policy = overrides.policy ?? 'http://127.0.0.1:8799';
  const genesisHash = overrides.genesisHash ?? sha256Hex('rig-client-genesis-' + operator.b64);
  const genesisDataHash = sha256Hex('rig-client-data-' + operator.b64);
  const signatureChainId = overrides.signatureChainId ?? 17;
  const signatureDomainActivationHeight = overrides.signatureDomainActivationHeight ?? 2;
  const commit = overrides.commit ?? sha256Hex('commit-' + operator.b64).slice(0, 40);
  const artifactSha256 = sha256Hex('artifact-' + operator.b64);
  const blockTwoHash = sha256Hex('block-two-' + operator.b64);
  const payload = {
    artifactSha256,
    chainIdentity: genesisHash,
    commit,
    dirty: false,
    reportedVersion: overrides.reportedVersion ?? '0.2.0-rig',
    endpoint: rpc + '/',
    observedAt,
    qualifiedOperations: ['fee', 'nonce', 'broadcast', 'confirmation'],
  };
  const stewardClaim = 'did:demos:agent:' + steward.hex;
  const unsignedRail = rigRail(stewardClaim, Math.floor(observedAt / 1000));
  const body = {
    kind: 'rig',
    version: 4,
    chain: { chainId: signatureChainId, genesisHash, genesisDataHash },
    signatureChainId,
    signatureDomainActivationHeight,
    blockTwoHash,
    rpcOrigins: overrides.rpcOrigins ?? [rpc],
    sellerOrigins: [seller],
    directoryOrigins: [directory],
    policyOrigins: [policy],
    enrollmentAttestationKey: enrollment.b64,
    deployerPublicKey: deployer.hex,
    deployment: {
      schema: 'dacs-testnet-deployment/v1',
      payload,
      signature: edSign(deployer.privateKey, 'dacs-testnet-deployment:v1\n' + canonicalize(payload)),
    },
    railRecord: {
      stewardPublicKey: steward.b64,
      stewardClaim,
      railRegistryVersion: 1,
      production: false,
      rail: {
        ...unsignedRail,
        signature: { signer: stewardClaim, ...edSign(steward.privateKey, 'dacs-rail:v1:' + contentHash(unsignedRail)) },
      },
    },
  };
  const signature = edSign(operator.privateKey, 'dacs-rig-profile:v4\n' + canonicalize(body));
  const bytes = Buffer.from(canonicalize({ ...body, signature }));
  const dir = await mkdtemp(join(tmpdir(), 'dacs-rig-client-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'profile.json');
  await writeFile(path, bytes, { mode: 0o600 });
  const alternate = join(dir, 'alternate.json');
  if (overrides.alternate) {
    const other = { ...body, rpcOrigins: [...body.rpcOrigins, 'https://127.0.0.1:53571'] };
    const signature = edSign(operator.privateKey, 'dacs-rig-profile:v4\n' + canonicalize(other));
    await writeFile(alternate, canonicalize({ ...other, signature }), { mode: 0o600 });
  }
  return {
    path,
    alternate,
    operatorKey: operator.b64,
    enrollmentKey: enrollment.b64,
    enrollmentPrivateKey: enrollment.privateKey,
    hash: sha256Hex(bytes),
    rpc,
    seller,
    directory,
    genesisHash,
    genesisDataHash,
    signatureChainId,
    signatureDomainActivationHeight,
    commit,
    artifactSha256,
    reportedVersion: overrides.reportedVersion ?? '0.2.0-rig',
    blockTwoHash,
  };
}

export async function withOperator(key, fn) {
  const previous = process.env.DACS_RIG_OPERATOR_PUBLIC_KEY;
  process.env.DACS_RIG_OPERATOR_PUBLIC_KEY = key;
  try { return await fn(); }
  finally {
    if (previous === undefined) delete process.env.DACS_RIG_OPERATOR_PUBLIC_KEY;
    else process.env.DACS_RIG_OPERATOR_PUBLIC_KEY = previous;
  }
}

// Two verified profiles share the entire deployment, including the build and endpoint.
export async function windowProfiles(t, genesisHash, build = {}) {
  const { withRigProfile } = await import('@kynesyslabs/dacs/rig');
  const fixture = await makeRigFixture(t, { rpc: 'https://127.0.0.1:53570', genesisHash, alternate: true, reportedVersion: '1.0.0-rc.33', ...build });
  return (run, alternate = false) => withOperator(fixture.operatorKey,
    () => withRigProfile(alternate ? fixture.alternate : fixture.path, run, { write() {} }));
}
