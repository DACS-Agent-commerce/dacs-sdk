// The approved fixture, a scripted node and an in-memory journal double. No files or external calls.
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { bindTp1Profile, TP1_APPROVED_IDENTITY_RECORD as record } from '@kynesyslabs/dacs/wire';
import { api, scriptedNode, setPurchaseAdmission, T0 } from './tp1-node-fixture.mjs';
import { paymentPairWriter } from './payment-pair-writer.mjs';
import { createAuthorityFixture } from '../fixtures/tp1-authority-reader.mjs';
const { buildNativeTransferPayload } = await import('../../src/dacs/wallet-transactions.mjs');
const { nativePayloadDigest } = await import('../../src/wallet/payload-helpers.mjs');
const { nativeWalletLaneKey } = await import('../../src/wallet/devnet-native-transport.mjs');

export const sha = value => createHash('sha256').update(value).digest('hex');
export async function relayFixture(t, { releaseFence } = {}) {
  setPurchaseAdmission('testnet-tp1');
  const node = scriptedNode();
  const actualOwner = api.createNodeTransportOwner({ endpoint:'https://rpc.example.invalid/', transportAuthority:'vector-authority', fetchImpl:node.fetch });
  const owner = releaseFence ? { ...actualOwner, async acquireConnectionFence(...args) {
    const fence = await actualOwner.acquireConnectionFence(...args);
    return { ...fence, release: () => releaseFence(() => fence.release()) };
  } } : actualOwner;
  const binding = await bindTp1Profile({ record, local:owner.currentLocal(), readAuthority:createAuthorityFixture().read });
  const rows = new Map(), locks = new Set();
  const journal = {
    putPaymentPair: paymentPairWriter(rows, nativeWalletLaneKey, undefined, locks),
    async get(key) { return structuredClone(rows.get(key)); },
    async put(key, value) {
      // The durable journal writes the broadcast-started intent and its lane together.
      if (key.startsWith('devnet/native-transfer/') && value.stage === 'broadcast-started') {
        rows.set(nativeWalletLaneKey({ network:record.network, chainIdentity:binding.profile.chainIdentity },
          value.signedTransaction.content.from), structuredClone(value));
      }
      rows.set(key, structuredClone(value));
    },
    async entries() { return structuredClone([...rows]); },
    async appendUnderLock(lane, key, value) { await journal.put(key, value); },
    async withWalletLock(key, work) {
      if (locks.has(key)) throw Object.assign(new Error('held'), { code:'journal-busy' });
      locks.add(key);
      try { return await work({}); } finally { locks.delete(key); }
    },
    async withOwnedOrAcquiredLane(key, work) { return locks.has(key) ? work({}) : journal.withWalletLock(key, work); },
  };
  const options = { owner, admission:{ binding, currentLocal:owner.currentLocal }, journal, stopped:() => false, feeCeilingOs:'50000000000' };
  const { nativeTransport:relay } = await api.createKeylessSignedRelayTransport(options);
  t.after(async () => { await relay.close(); await owner.close(); setPurchaseAdmission('held'); });

  function wallet() {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const address = '0x' + Buffer.from(publicKey.export({ format:'jwk' }).x, 'base64url').toString('hex');
    const lane = nativeWalletLaneKey({ network:record.network, chainIdentity:binding.profile.chainIdentity }, address);
    const signature = message => sign(null, Buffer.from(message), privateKey).toString('hex');
    let stamp = Date.now();
    const headers = () => {
      const identity = 'ed25519:' + address, timestamp = String(stamp++);
      return { identity, timestamp, signature:signature(sha(identity + ':' + timestamp)) };
    };
    const bind = options => relay.walletBinding({ phase:'bind', address }, headers(), options);
    const lease = async (transfer, options, binding) => relay.walletBinding({ phase:'signature', address,
      binding:binding ?? (await bind()).binding, ...(transfer ? { transfer } : {}) }, headers(), options);
    const rpc = (extra, data) => relay.rpc({ method:'execute', params:[{ extra, data }] }, headers(), { currentAuthorization:() => true });
    const payment = async () => {
      const to = '0x' + '7'.repeat(64), nonce = 1, amountOs = '2500000000';
      const { content } = buildNativeTransferPayload({ from:address, to, nonce, amountOs, timestamp:T0, encoding:'os-string' });
      Object.assign(content, { from_ed25519_address:address,
        transaction_fee:{ network_fee:'1000000000', rpc_fee:'1000000000', additional_fee:'300000000', rpc_address:null } });
      const hash = sha(JSON.stringify(content));
      return { transfer:{ to, nonce, amountOs, payloadDigest:await nativePayloadDigest(content) },
        tx:{ content, hash, signature:{ type:'ed25519', data:signature(hash) }, status:'', blockNumber:null } };
    };
    return { address, lane, bind, lease, payment, confirm:tx => rpc('confirmTx', tx), broadcast:answer => rpc('broadcastTx', answer),
      claim:(leaseId, hash) => relay.walletBinding({ phase:'broadcast', address, leaseId, hash }, headers()),
      give:leaseId => relay.giveBackLease({ address, leaseHash:sha(leaseId) }) };
  }
  return { wallet, node, owner, journal, rows, relay, options };
}
