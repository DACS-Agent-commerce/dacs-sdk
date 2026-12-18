import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { networkIdentityRecord, withRigProfile } from '@kynesyslabs/dacs/rig';
import { bindTp1Profile } from '@kynesyslabs/dacs/wire';
import { createAuthorityReader } from '@kynesyslabs/dacs-client';
import { openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import { createKeylessSignedRelayTransport, createNodeAuthorityCapability, createNodeTransportOwner, createQualificationObserverSource, readNodeAddressBalance } from '@kynesyslabs/dacs-client/node-wallet';
import { createDemosChainReader } from '../../packages/dacs-client/src/dacs/chain.mjs';
import { rigReadReply } from '../../packages/dacs-client/src/util/node-read-envelope.mjs';
import { sourceBlockReader } from '../../packages/dacs-client/src/wallet/devnet-native-transport.mjs';
import { createNodeObserver } from '../../packages/dacs-client/src/wallet/node-observer.mjs';
import { openDoctorNode } from '../../packages/dacs-seller/src/devnet-demo/doctor-node.mjs';
import { readPackagedListingEvidence } from '../../packages/dacs-seller/src/cli/seller-composition.mjs';
import { readQualificationObservation } from '../../packages/dacs-seller/src/devnet-demo/deployment-qualification.mjs';
import { makeProfile } from '../../scripts/rig/make-profile.mjs';
import replies from './node-replies-b4f11ef.json' with { type: 'json' };

const address = replies.find(row => row.message === 'getAddressInfo').data.address;
const quiet = { write() {} };

async function replay(t) {
  const dir = await mkdtemp(join(tmpdir(), 'rig-replay-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const misses = [];
  let override;
  const server = createServer(async (req, res) => {
    let json = '';
    for await (const chunk of req) json += chunk;
    const { method, params } = JSON.parse(json);
    const call = params?.[0];
    const hit = req.method === 'POST' && req.url === '/' && method === 'nodeCall' && params.length === 1 &&
      replies.find(row => isDeepStrictEqual(call, { message: row.message, data: row.data }));
    if (!hit) {
      misses.push(call?.message);
      res.writeHead(404).end();
      return;
    }
    res.writeHead(hit.status, { 'content-type': 'application/json' });
    res.end(override?.(hit) ?? hit.raw);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
    assert.deepEqual(misses, []);
  });
  const rpc = 'http://127.0.0.1:' + server.address().port;
  const options = { rpc, sellerOrigins: ['http://127.0.0.1:8787'], directoryOrigins: ['http://127.0.0.1:8788'],
    policyOrigins: ['http://127.0.0.1:8789'], keys: join(dir, 'keys'), out: join(dir, 'profile.json'),
    enrollment: join(dir, 'stamp'), artifact: join(dir, 'artifact') };
  await mkdir(options.keys, { mode: 0o700 });
  await writeFile(options.artifact, 'test executable');
  await writeFile(options.enrollment, generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x);
  const hash = await makeProfile(options);
  const previous = process.env.DACS_RIG_OPERATOR_PUBLIC_KEY;
  process.env.DACS_RIG_OPERATOR_PUBLIC_KEY = await readFile(join(options.keys, 'operator.pub'), 'utf8');
  t.after(() => {
    if (previous === undefined) delete process.env.DACS_RIG_OPERATOR_PUBLIC_KEY;
    else process.env.DACS_RIG_OPERATOR_PUBLIC_KEY = previous;
  });
  return { dir, options, hash, endpoint: rpc + '/', change(message, mutate) {
    override = row => {
      if (row.message !== message) return;
      const reply = JSON.parse(row.raw);
      mutate(reply);
      return JSON.stringify(reply);
    };
  } };
}

test('b4f11efe raw replies support rig generation, authority, observer and pre-signing reads', async t => {
  const { dir, options, hash, endpoint, change } = await replay(t);
  await withRigProfile(options.out, async rig => {
    assert.equal(rig.hash, hash);
    const owner = createNodeTransportOwner({ endpoint, transportAuthority: 'buyer' });
    t.after(() => owner.close());
    const observer = createNodeObserver({ owner });
    assert.equal((await observer.observe()).chainIdentity, rig.chain.genesisHash);
    assert.equal((await observer.readNodeInfo('getNetworkInfo')).chainId, rig.signatureChainId);
    assert.equal((await observer.readNodeInfo('getNetworkParameters')).networkFee, 1);
    const authority = createNodeAuthorityCapability({ owner, claim: () => 'did:demos:agent:' + address.slice(2) });
    const readAuthority = createAuthorityReader({ authority, identityRecord: networkIdentityRecord(), claim: authority.claim,
      listings: { isRegistered: () => false }, purchases: { findByJobId: () => null }, participantImplementations: { entriesFor: () => [] } });
    const binding = await bindTp1Profile({ record: networkIdentityRecord(), local: owner.currentLocal(), readAuthority });
    assert.equal(binding.profile.pinVersion, 'rig/' + hash);
    const chain = createDemosChainReader({ rpcUrl: endpoint, network: rig.record.network, pinnedIdentity: rig.chain.genesisHash });
    assert.equal((await chain.networkIdentity()).identity, rig.chain.genesisHash);
    assert.equal(await chain.getTransactionFees(), 3000000000n);
    assert.equal(await chain.getAddressNonce(address), 0);
    assert.equal(await chain.getAddressBalance(address), 1000000000000000n);
    assert.equal((await readNodeAddressBalance({ owner, address })).balanceOs, '1000000000000000');

    const journal = openDurableWalletJournal({ path: join(dir, 'wallet.sqlite'), mode: 'create' });
    const { nativeTransport } = await createKeylessSignedRelayTransport({ admission: { binding, currentLocal: owner.currentLocal },
      owner, journal, stopped: () => false, feeCeilingOs: '50000000000' });
    try {
      for (const { message, data, raw } of replies.filter(row => ['getNetworkInfo', 'getNetworkParameters', 'getAddressNonce'].includes(row.message))) {
        const read = () => nativeTransport.rpc({ method: 'nodeCall', params: [{ message, data }] }, {});
        assert.deepEqual(await read(), JSON.parse(raw));
        for (const extra of [{}, 'x']) {
          change(message, reply => { reply.extra = extra; });
          await assert.rejects(read());
        }
        change();
      }
    } finally {
      await nativeTransport.close();
      journal.close();
    }

    const node = openDoctorNode({ rpcUrl: endpoint, sellerClaim: 'did:demos:agent:' + '1'.repeat(64) });
    t.after(() => node.close());
    const seller = await bindTp1Profile({ record: networkIdentityRecord(), local: node.owner.currentLocal(), readAuthority: node.readAuthority });
    const { readDeploymentEvidence } = await readPackagedListingEvidence();
    const clock = { now: Date.now };
    const source = await createQualificationObserverSource({ owner: node.owner, binding: seller, clock });
    const qualify = () => readQualificationObservation({ ...source, binding: seller, readDeploymentEvidence, clock });
    assert.equal((await qualify()).authorityClass, 'live');
    change('getNetworkInfo', reply => { reply.response.tooMany = Array(64).fill(0); });
    await assert.rejects(qualify(), { code: 'deployment_unqualified' });
  }, quiet);
});

test('the generator admits null only for network info and rejects malformed successes', async t => {
  const { options, change } = await replay(t);
  for (const message of ['getNetworkInfo', 'getChainIdentity', 'getBlockByNumber']) {
    for (const extra of [{}, 'x', undefined, ...(message === 'getNetworkInfo' ? [] : [null])]) {
      change(message, reply => { reply.extra = extra; });
      await assert.rejects(makeProfile({ ...options, out: options.out + '.unexpected' }), /rig_input_invalid/);
    }
    for (const mutate of [reply => { reply.require_reply = true; }, reply => { reply.unknown = true; }]) {
      change(message, mutate);
      await assert.rejects(makeProfile({ ...options, out: options.out + '.unexpected' }), /rig_input_invalid/);
    }
  }
});

test('selection, observer and wallet reject unexpected metadata before unwrapping a success', async t => {
  const { options, endpoint, change } = await replay(t);
  await withRigProfile(options.out, async rig => {
    const owner = createNodeTransportOwner({ endpoint, transportAuthority: 'buyer' });
    t.after(() => owner.close());
    const observer = createNodeObserver({ owner });
    const chain = createDemosChainReader({ rpcUrl: endpoint, network: rig.record.network });
    for (const extra of [{}, 'x']) {
      const bad = reply => { reply.extra = extra; };
      change('getNetworkInfo', bad);
      await assert.rejects(observer.observe());
      await assert.rejects(observer.readNodeInfo('getNetworkInfo'));
      change('getNetworkParameters', bad);
      await assert.rejects(observer.readNodeInfo('getNetworkParameters'));
      await assert.rejects(chain.getTransactionFees());
      change('getAddressNonce', bad);
      await assert.rejects(chain.getAddressNonce(address));
      change('getAddressInfo', bad);
      await assert.rejects(chain.getAddressBalance(address));
      await assert.rejects(readNodeAddressBalance({ owner, address }));
    }
    for (const message of ['getBlockByNumber', 'getChainIdentity']) {
      for (const extra of [null, {}, 'x']) {
        change(message, reply => { reply.extra = extra; });
        await assert.rejects(observer.observe());
      }
    }
    for (const mutate of [
      reply => { reply.require_reply = true; },
      reply => { reply.other = 1; },
      reply => { reply.response.other = 1; },
      reply => { reply.response.number = '0'; },
      reply => { reply.response.hash = 'f'.repeat(64); },
    ]) {
      change('getBlockByNumber', mutate);
      await assert.rejects(observer.observe());
    }
  }, quiet);
});

test('the strict recovery reader checks rig build metadata and the numeric genesis projection', async t => {
  const { options } = await replay(t);
  await withRigProfile(options.out, async rig => {
    const policy = { cache: 'no-store', redirect: 'error' };
    const read = message => JSON.parse(replies.find(row => row.message === message).raw);
    const info = read('getNetworkInfo');
    const zero = read('getBlockByNumber');
    const reader = sourceBlockReader({ strictEnvelope: true, context: () => ({}), now: Date.now,
      post: async body => ({ getNetworkInfo: info, getBlockByNumber: zero, getChainIdentity: read('getChainIdentity') })[body.params[0].message] });
    for (const extra of [null, '']) {
      info.extra = extra;
      assert.equal((await reader.getChainIdentity(policy)).value.response.genesisHash, rig.chain.genesisHash);
    }
    for (const extra of [{}, 'x', undefined]) {
      info.extra = extra;
      await assert.rejects(reader.getChainIdentity(policy), { code: 'identity_mismatch' });
    }
    assert.deepEqual((await reader.getBlockByNumber(0, policy)).value, zero);
    for (const extra of [null, {}, 'x']) {
      zero.extra = extra;
      await assert.rejects(reader.getBlockByNumber(0, policy), { code: 'malformed_observation' });
    }
    zero.extra = '';
    zero.response.unknown = 1;
    await assert.rejects(reader.getBlockByNumber(0, policy), { code: 'malformed_observation' });
    const last = read('getLastBlockNumber');
    assert.equal(rigReadReply('getLastBlockNumber', last).response, 646);
    for (const extra of [{}, 'x']) assert.throws(() => rigReadReply('getLastBlockNumber', { ...last, extra }));
  }, quiet);
});
