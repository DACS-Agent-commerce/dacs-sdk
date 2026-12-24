import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs/canonical';
import { makeProfile } from '../../scripts/rig/make-profile.mjs';

// One trusted operator for concurrent profiles in the same test process.
const configured = new WeakSet();
const operator = generateKeyPairSync('ed25519');
export const operatorPin = operator.publicKey.export({ format: 'jwk' }).x;

export function signProfile(file) {
  const profile = { ...file };
  delete profile.signature;
  const input = Buffer.from(`dacs-rig-profile:v${profile.version}\n` + canonicalize(profile));
  const value = sign(null, input, operator.privateKey).toString('base64url');
  return Buffer.from(canonicalize({ ...profile, signature: { algorithm: 'ed25519', value } }));
}

export async function fakeNode(t, origins = {}, { replies, enrollmentKey, generate = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dacs-rig-'));
  const chain = { chainId: 7, genesisHash: sha256Hex('rig genesis'), genesisDataHash: sha256Hex('rig data') };
  const nodeVersion = { version: 'test build', commit: sha256Hex('commit').slice(0, 40), dirty: false };
  const info = { chainId: 7, nodeVersion, forks: { signatureDomain: { activated: true, activationHeight: 0 } } };
  const block = (number, previousHash) => ({
    number, id: number + 1, status: 'confirmed', hash: sha256Hex('block ' + number), proposer: null, next_proposer: null,
    validation_data: {}, attrs: {}, content: {
      previousHash, ordered_transactions: [], encrypted_transactions_hashes: [], per_address_transactions: {},
      web2data: {}, timestamp: 1, peerlist: [], l2ps_partecipating_nodes: [], l2ps_banned_nodes: [], native_tables_hashes: {},
    },
  });
  const first = block(1, chain.genesisHash);
  const second = block(2, first.hash);
  let customHandler = null;
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    const { message, data } = JSON.parse(Buffer.concat(parts).toString('utf8')).params[0];
    if (customHandler && await customHandler(message, data, res)) return;
    if (replies) {
      const row = replies.find(item => item.message === message && item.data.blockNumber === data?.blockNumber);
      res.writeHead(row?.status ?? 404, { 'content-type': 'application/json' }).end(row?.raw);
      return;
    }
    const response = {
      getChainIdentity: chain,
      getNetworkInfo: info,
      getAddressInfo: { balance: '1000000000000' },
      getNetworkParameters: { networkFee: 1, rpcFee: 1 },
      getAddressNonce: 0,
      getBlockByNumber: data?.blockNumber === '0' ? { number: 0, hash: chain.genesisHash } : [null, first, second][data?.blockNumber],
    }[message];
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(
      response !== undefined && response !== null
        ? { result: 200, response, require_reply: false, extra: '' }
        : { result: 400, response: 'error', require_reply: false, extra: 'Block number not provided' },
    ));
  });
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await rm(dir, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const rpc = 'http://127.0.0.1:' + server.address().port;
  const options = {
    rpc,
    sellerOrigins: ['http://127.0.0.1:8787'],
    directoryOrigins: ['http://127.0.0.1:8788'],
    policyOrigins: ['http://127.0.0.1:8789'],
    ...origins,
    keys: join(dir, 'keys'),
    out: join(dir, 'profile.json'),
    enrollment: join(dir, 'stamp'),
    artifact: join(dir, 'artifact'),
  };
  await writeFile(options.artifact, 'test executable');
  await writeFile(options.enrollment, enrollmentKey ?? generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x);
  await mkdir(options.keys, { mode: 0o700 });
  await writeFile(join(options.keys, 'operator.pem'), operator.privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600, flag: 'wx' });
  if (!configured.has(t)) {
    configured.add(t);
    const previous = process.env.DACS_RIG_OPERATOR_PUBLIC_KEY;
    process.env.DACS_RIG_OPERATOR_PUBLIC_KEY = operatorPin;
    t.after(() => {
      if (previous === undefined) delete process.env.DACS_RIG_OPERATOR_PUBLIC_KEY;
      else process.env.DACS_RIG_OPERATOR_PUBLIC_KEY = previous;
    });
  }
  const hash = generate ? await makeProfile(options) : null;
  return {
    dir, chain, info, first, second, options, hash, endpoint: rpc + '/',
    setHandler(fn) { customHandler = fn; },
  };
}
