// Replays what a private test node answered, byte for byte: a scripted reply of our own could agree with a wrong reading of the node.
import assert from 'node:assert/strict';
import test from 'node:test';
import { withRigProfile } from '@kynesyslabs/dacs/rig';
import { createDemosChainReader } from '../../packages/dacs-client/src/dacs/chain.mjs';
import { signatureDomainFromNetworkInfo, transactionSignatureMessage } from '../../packages/dacs-client/src/dacs/transaction-signature-domain.mjs';
import { createNodeTransportOwner } from '@kynesyslabs/dacs-client/node-wallet';
import { createNodeObserver } from '../../packages/dacs-client/src/wallet/node-observer.mjs';
import { readNodeAddressBalance } from '../../packages/dacs-client/src/wallet/node-address-balance.mjs';
import { makeProfile } from '../../scripts/rig/make-profile.mjs';
import { fakeNode } from './fake-node.mjs';
import replies from './node-replies-b4f11ef.json' with { type: 'json' };

const quiet = { write() {} };
const recorded = (message) => JSON.parse(replies.find((row) => row.message === message).raw);
const { address } = replies.find((row) => row.message === 'getAddressInfo').data;

// The recorded node, with `change(message, edit)` editing one reply and `change()` restoring the recording.
async function recordedNode(t) {
  const node = await fakeNode(t, {}, { replies });
  let changed = null;
  node.setHandler((message, data, res) => {
    if (message !== changed?.message) return false;
    const reply = JSON.parse(replies.find((row) => row.message === message && String(row.data.blockNumber) === String(data?.blockNumber)).raw);
    changed.edit(reply);
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply));
    return true;
  });
  return { ...node, endpoint: `${node.options.rpc}/`, change: (message, edit) => { changed = message === undefined ? null : { message, edit }; } };
}

test('the recorded replies of a private node make a profile, and the client reads its identity, fees, nonce, balance and signature domain', async (t) => {
  const { options, endpoint } = await recordedNode(t);
  await withRigProfile(options.out, async (rig) => {
    const { chainId, genesisHash } = recorded('getChainIdentity').response;
    assert.deepEqual([rig.chain.genesisHash, rig.signatureChainId], [genesisHash, chainId]);
    const owner = createNodeTransportOwner({ endpoint, transportAuthority: 'TEST-buyer' });
    t.after(() => owner.close());
    assert.equal((await createNodeObserver({ owner }).observe()).chainIdentity, genesisHash);
    const chain = createDemosChainReader({ rpcUrl: endpoint, network: rig.record.network, pinnedIdentity: genesisHash });
    assert.equal((await chain.networkIdentity()).identity, genesisHash);
    assert.equal(await chain.getTransactionFees(), 3_000_000_000n);
    assert.equal(await chain.getAddressNonce(address), 0);
    assert.equal(await chain.getAddressBalance(address), 1_000_000_000_000_000n);
    assert.equal((await readNodeAddressBalance({ owner, address })).balanceOs, '1000000000000000');
    const hash = 'a'.repeat(64);
    assert.equal(transactionSignatureMessage(signatureDomainFromNetworkInfo(recorded('getNetworkInfo').response), hash, 2), `demos-tx:v1:${chainId}:${hash}`);
  }, quiet);
});

test('a recorded reply with other metadata is refused when the profile is made and by the client reads', async (t) => {
  const { options, endpoint, change } = await recordedNode(t);
  await withRigProfile(options.out, async (rig) => {
    const chain = createDemosChainReader({ rpcUrl: endpoint, network: rig.record.network, pinnedIdentity: rig.chain.genesisHash });
    const reads = { getNetworkParameters: () => chain.getTransactionFees(), getAddressNonce: () => chain.getAddressNonce(address), getAddressInfo: () => chain.getAddressBalance(address) };
    for (const [message, read] of Object.entries(reads)) {
      await assert.doesNotReject(read());
      change(message, (reply) => { reply.extra = 'x'; });
      await assert.rejects(read(), message);
      change();
    }
    for (const message of ['getChainIdentity', 'getNetworkInfo', 'getBlockByNumber']) {
      change(message, (reply) => { reply.unknown = true; });
      await assert.rejects(makeProfile({ ...options, out: `${options.out}.other` }), { message: 'rig_input_invalid' }, message);
    }
  }, quiet);
});
