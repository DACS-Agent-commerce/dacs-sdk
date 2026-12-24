#!/usr/bin/env node
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { lstat, mkdir, open, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { canonicalize, contentHash } from '@kynesyslabs/dacs/canonical';
import { assertPrivateChain, parseRigProfile, privateRpcOrigin, rigRail, rigSignatureDomain, RigProfileError } from '@kynesyslabs/dacs/rig';

const MAX_ORIGINS = 16;
const MAX_KEY_FILE_BYTES = 4096;
const MAX_NODE_RESPONSE_BYTES = 4 * 1024 * 1024;
const NODE_TIMEOUT_MS = 10_000;

const bytes = value => Buffer.from(canonicalize(value));
const refuse = () => { throw new Error('rig_input_invalid'); };

async function signer(directory, name) {
  const path = join(directory, name + '.pem');
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const { privateKey } = generateKeyPairSync('ed25519');
    await writeFile(path, privateKey.export({ type: 'pkcs8', format: 'pem' }), { flag: 'wx', mode: 0o600 });
    return privateKey;
  }
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600 || stat.size > MAX_KEY_FILE_BYTES) refuse();
    const key = createPrivateKey(await file.readFile());
    if (key.asymmetricKeyType !== 'ed25519') refuse();
    return key;
  } finally { await file.close(); }
}

async function observe(endpoint, message, data = {}) {
  const response = await fetch(endpoint, {
    method: 'POST', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(NODE_TIMEOUT_MS),
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ method: 'nodeCall', params: [{ message, data }] }),
  });
  if (!response.ok || !response.body) refuse();
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > MAX_NODE_RESPONSE_BYTES) refuse();
    chunks.push(chunk);
  }
  const reply = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const validExtra = reply?.extra === '' || (message === 'getNetworkInfo' && reply?.extra === null);
  if (!validExtra || reply.result !== 200 || reply.require_reply !== false ||
      !Object.hasOwn(reply, 'response') || Object.keys(reply).length !== 4) refuse();
  return reply.response;
}

/** Observe a private node, generate or load 0600/0700 Ed25519 signer keys, and write a canonical signed v4 rig profile. Returns its SHA-256 hex digest. */
export async function makeProfile({ rpc, sellerOrigins, directoryOrigins, policyOrigins, keys, artifact, enrollment, out }) {
  if (!privateRpcOrigin(rpc)) refuse();
  for (const origins of [sellerOrigins, directoryOrigins, policyOrigins]) {
    if (!Array.isArray(origins) || !origins.length || origins.length > MAX_ORIGINS ||
        new Set(origins).size !== origins.length || !origins.every(privateRpcOrigin)) refuse();
  }
  const endpoint = rpc + '/';
  const chain = await observe(endpoint, 'getChainIdentity');
  assertPrivateChain(chain?.genesisHash, chain?.chainId);
  const info = await observe(endpoint, 'getNetworkInfo');
  const domain = rigSignatureDomain(info);
  const nodeVersion = info?.nodeVersion;
  if (!nodeVersion || typeof nodeVersion !== 'object') refuse();
  const first = await observe(endpoint, 'getBlockByNumber', { blockNumber: 1 });
  const second = await observe(endpoint, 'getBlockByNumber', { blockNumber: 2 });
  if (first?.number !== 1 || second?.number !== 2 || first.status !== 'confirmed' || second.status !== 'confirmed' ||
      first.content?.previousHash !== chain.genesisHash || !/^[0-9a-f]{64}$/.test(first.hash) || second.content?.previousHash !== first.hash) refuse();
  // getNetworkInfo does not normally attest the executable. Hash the operator's deployed artifact.
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(artifact)) hash.update(chunk);
  const artifactSha256 = hash.digest('hex');
  if (nodeVersion.artifactSha256 !== undefined && nodeVersion.artifactSha256 !== artifactSha256) refuse();
  const enrollmentAttestationKey = (await readFile(enrollment, 'utf8')).trim();
  const directory = resolve(keys);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const dirStat = await lstat(directory);
  if (!dirStat.isDirectory() || dirStat.uid !== process.getuid() || (dirStat.mode & 0o777) !== 0o700 || await realpath(directory) !== directory) refuse();
  const deployer = await signer(directory, 'deployment');
  const steward = await signer(directory, 'steward');
  const operator = await signer(directory, 'operator');
  const raw = key => createPublicKey(key).export({ format: 'jwk' }).x;
  const operatorPublicKey = raw(operator);
  // Only for provisioning. Selectors never discover a key next to a profile.
  const publicFile = join(directory, 'operator.pub');
  try {
    await writeFile(publicFile, operatorPublicKey, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const file = await open(publicFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const pubStat = await file.stat();
      if (!pubStat.isFile() || pubStat.size !== 43 || await file.readFile('utf8') !== operatorPublicKey) refuse();
    } finally { await file.close(); }
  }
  const deployerPublicKey = Buffer.from(raw(deployer), 'base64url').toString('hex');
  const stewardPublicKey = raw(steward);
  const stewardClaim = 'did:demos:agent:' + Buffer.from(stewardPublicKey, 'base64url').toString('hex');
  const observedAt = Date.now();
  const payload = { artifactSha256, chainIdentity: chain.genesisHash, commit: nodeVersion.commit, dirty: nodeVersion.dirty,
    reportedVersion: nodeVersion.version, endpoint, observedAt, qualifiedOperations: ['fee', 'nonce', 'broadcast', 'confirmation'] };
  const signed = (key, text) => ({ algorithm: 'ed25519', value: sign(null, Buffer.from(text), key).toString('base64url') });
  const deployment = { schema: 'dacs-testnet-deployment/v1', payload, signature: signed(deployer, 'dacs-testnet-deployment:v1\n' + canonicalize(payload)) };
  const unsigned = rigRail(stewardClaim, Math.floor(observedAt / 1000));
  const rail = { ...unsigned, signature: { signer: stewardClaim, ...signed(steward, 'dacs-rail:v1:' + contentHash(unsigned)) } };
  const profile = { kind: 'rig', version: 4, chain, ...domain, blockTwoHash: second.hash, rpcOrigins: [rpc],
    sellerOrigins, directoryOrigins, policyOrigins, enrollmentAttestationKey, deployment, deployerPublicKey, railRecord: { stewardPublicKey, stewardClaim, railRegistryVersion: 1, production: false, rail } };
  const signature = signed(operator, 'dacs-rig-profile:v4\n' + canonicalize(profile));
  const document = bytes({ ...profile, signature });
  const { hash: digest } = parseRigProfile(document, Date.now(), operatorPublicKey);
  await writeFile(out, document, { flag: 'wx', mode: 0o600 });
  return digest;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const options = Object.fromEntries(['rpc', 'keys', 'artifact', 'enrollment', 'out'].map(name => [name, { type: 'string' }]));
    for (const role of ['seller', 'directory', 'policy']) options[role + '-origin'] = { type: 'string', multiple: true };
    const { values } = parseArgs({ options });
    if (Object.keys(values).length !== Object.keys(options).length) throw new Error('rig_usage');
    const hash = await makeProfile({ ...values, sellerOrigins: values['seller-origin'],
      directoryOrigins: values['directory-origin'], policyOrigins: values['policy-origin'] });
    process.stderr.write(`WARNING rig mode profile sha256=${hash} — not testnet evidence\n`);
  } catch (error) {
    if (error instanceof RigProfileError) process.stderr.write(error.message + '\n');
    else if (error?.code === 'EEXIST') process.stderr.write('Rig profile creation refused (EEXIST).\n');
    else if (error?.message === 'rig_chain_refused' || error?.message === 'rig_input_invalid') process.stderr.write(error.message + '\n');
    else process.stderr.write('Rig profile creation refused. Expected --rpc <private origin> --seller-origin <origin> --directory-origin <origin> --policy-origin <origin> --keys <0700 dir> --artifact <file> --enrollment <public key file> --out <new file>\n');
    process.exitCode = 1;
  }
}
