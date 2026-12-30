import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { sha256Hex } from '@kynesyslabs/dacs/canonical';
import { activeRig, RigProfileError, withRigProfile, withRigRecovery } from '@kynesyslabs/dacs/rig';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { createNodeAuthorityCapability, createNodeTransportOwner } from '@kynesyslabs/dacs-client/node-wallet';
import { openDurableWalletJournal, readDurableWalletJournalUsage } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import { createExactOperatorApproval, parsePolicyLedger } from '../../packages/dacs-client/src/devnet-demo/operator-approval.mjs';
import { PURCHASE_STATE_SCHEMA } from '../../packages/dacs-client/src/purchase-state-schema.mjs';
import { BARE_HASH_DOMAIN, readTransactionSignaturePrefix, signatureDomainFromNetworkInfo } from '../../packages/dacs-client/src/dacs/transaction-signature-domain.mjs';
import { checkSqlitePurchaseDatabase, checkSqlitePurchaseInput } from '../../packages/dacs-client/src/util/sqlite-purchase-admission.mjs';
import { signsTransactionHash } from '../../packages/dacs-client/src/wallet/node-signing-inputs.mjs';
import { createSignerReservations } from '../../packages/dacs-client/src/wallet/signer-reservation.mjs';
import { agreementProfileFor, nativeWalletLaneKey } from '../../packages/dacs-client/src/wallet/devnet-native-transport.mjs';
import { createSdkWalletSession } from '../../packages/dacs-client/src/public/portal/embedded-wallet/sdk-provider.mjs';
import { nodeBroadcastAnswer } from '../helpers/node-transaction-answer.mjs';
import { fakeNode } from './fake-node.mjs';

const quiet = { write() {} };
const RELAY_ORIGIN = 'https://node-wallet.invalid';

// A node's getNetworkInfo answer with the fork active for `chainId` from block `activationHeight` on, and the one of a profile's own node.
const activeInfo = (chainId, activationHeight) => ({ chainId, forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight } } });
const ownInfo = (rig) => activeInfo(rig.signatureChainId, rig.signatureDomainActivationHeight);
// Answers for `chainId` that do not say whether the signature domain or the denomination fork is active.
const undecidedInfos = (chainId) => [
  { chainId },
  { chainId, forks: { osDenomination: { activated: true } } },
  { chainId, forks: { osDenomination: { activated: true }, signatureDomain: null } },
  { chainId, forks: { osDenomination: { activated: true }, signatureDomain: { activationHeight: 0 } } },
  { chainId, forks: { osDenomination: { activated: true }, signatureDomain: { activated: 'false', activationHeight: 0 } } },
  { chainId, forks: { osDenomination: { activated: true }, signatureDomain: { activated: null, activationHeight: 0 } } },
  { chainId, forks: { signatureDomain: { activated: true, activationHeight: 0 } } },
];

function edKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
  const address = '0x' + raw.toString('hex');
  return {
    address,
    privateKey,
    signHex: (message) => '0x' + sign(null, Buffer.from(message), privateKey).toString('hex'),
  };
}

function memJournal() {
  const rows = new Map();
  return {
    async get(key) { return rows.get(key); },
    async put(key, value) { rows.set(key, structuredClone(value)); },
    async appendUnderLock(_laneKey, key, value) {
      if (rows.has(key)) throw Object.assign(new Error('journal-key-exists'), { code: 'journal-key-exists' });
      rows.set(key, structuredClone(value));
    },
    async entries() { return [...rows.entries()].map(([k, v]) => [k, structuredClone(v)]); },
    async withWalletLock(_key, work) { return work(); },
    async withOwnedOrAcquiredLane(_key, work) { return work(); },
  };
}

test('unselected public network keeps exact start-3 signed and saved bytes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dacs-public-baseline-'));
  try {
    const jPath = join(dir, 'journal.sqlite');
    const journal = openDurableWalletJournal({ path: jPath, mode: 'create' });
    await journal.put('lane/public', { stage: 'broadcast-started', hash: 'aa'.repeat(32), nonce: 1 });
    journal.close();
    const jdb = new DatabaseSync(jPath, { readOnly: true });
    assert.deepEqual(
      jdb.prepare('SELECT key FROM meta ORDER BY key').all().map(r => r.key),
      ['fence', 'format', 'journal_id', 'next_seq', 'records', 'total_bytes', 'version'],
    );
    const rec = jdb.prepare('SELECT key, value, bytes FROM records WHERE key = ?').get('lane/public');
    assert.equal(rec.value, '{"stage":"broadcast-started","hash":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","nonce":1}');
    assert.equal(rec.bytes, 113);
    jdb.close();

    const evPath = join(dir, 'approval.jsonl');
    const approve = createExactOperatorApproval({
      maxTotalOs: '5000000000',
      evidencePath: evPath,
      authorize: async () => true,
      now: () => 1750000000000,
    });
    const req = { method: 'sendTransaction', address: '0x' + '11'.repeat(32), content: { debit: { totalOs: '2000000000' } } };
    assert.equal(await approve(req), true);
    assert.equal(
      readFileSync(evPath, 'utf8'),
      '{"format":"dacs-node2-operator-approval-evidence/v1","approvalHash":"2184115e6e78d1c33ca93d5a6565d40036499b9d0fc91a4f8058e88024d4adc2","requestBytes":"{\\"method\\":\\"sendTransaction\\",\\"address\\":\\"0x1111111111111111111111111111111111111111111111111111111111111111\\",\\"content\\":{\\"debit\\":{\\"totalOs\\":\\"2000000000\\"}}}","method":"sendTransaction","address":"0x1111111111111111111111111111111111111111111111111111111111111111","totalOs":"2000000000","decision":"approved","recordedAt":1750000000000}\n',
    );

    const pPath = join(dir, 'purchase.sqlite');
    const pdb = new DatabaseSync(pPath);
    pdb.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
    pdb.exec(PURCHASE_STATE_SCHEMA);
    checkSqlitePurchaseDatabase(pdb);
    assert.deepEqual(
      pdb.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all().map(r => r.name),
      ['accounts', 'approvals', 'challenges', 'checked_blocks', 'credential_ages', 'credential_passes', 'credential_reads',
        'directed_vet_rows', 'identity_challenges', 'identity_refusals', 'operation_events', 'operations', 'own_list',
        'wallet_nonce_consumptions', 'write_coordinates'],
    );
    pdb.close();

    const prefixInactive = await readTransactionSignaturePrefix(async () => ({ chainId: 1, forks: { osDenomination: { activated: true }, signatureDomain: { activated: false, activationHeight: 0 } } }), 10);
    const prefixChain1 = await readTransactionSignaturePrefix(async () => ({ chainId: 1, forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight: 5 } } }), 10);
    assert.equal(prefixInactive, '');
    assert.equal(prefixChain1, 'demos-tx:v1:1:');

    const txHash = createHash('sha256').update('public-tx-content').digest('hex');
    assert.equal(txHash, '87c55fddb3197c6bbc34823e6fd272049766ab0c5b27d3189509190a7ffb352c');
    const chainBound = signatureDomainFromNetworkInfo(activeInfo(1, 5));
    assert.equal(signsTransactionHash(Buffer.from(txHash), txHash, BARE_HASH_DOMAIN), true);
    assert.equal(signsTransactionHash(Buffer.from('demos-tx:v1:1:' + txHash), txHash, chainBound), true);
    assert.equal(signsTransactionHash(Buffer.from(txHash), txHash, chainBound), false);
    assert.equal(signsTransactionHash(Buffer.from('demos-tx:v1:1:' + txHash), txHash, BARE_HASH_DOMAIN), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A broadcast commits the transfer and its wallet lane together under the lane lock.
function broadcastJournal(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dacs-rig-broadcast-'));
  const journal = openDurableWalletJournal({ path: join(dir, 'journal.sqlite'), mode: 'create' });
  t.after(() => {
    journal.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return journal;
}

async function makeRigTransportHarness(t, rig, node, { journal = broadcastJournal(t), onSign = () => {}, onBroadcast = () => {} } = {}) {
  const { createDevnetAgreementTransport, DEVNET_NODE2_BLOCK_LAYOUT, DEVNET_NODE2_BLOCK_ZERO_ERROR_ENVELOPE } =
    await import('../../packages/dacs-client/src/wallet/devnet-native-transport.mjs');
  const { finalizeEffectBoundary } = await import('../../packages/dacs-client/src/wallet/shared-wallet-effect-boundary.mjs');
  const { createRigAgreementWalletTransport } = await import('../../packages/dacs-client/src/public/portal/embedded-wallet/sdk-provider.mjs');
  const { bindTp1Profile } = await import('@kynesyslabs/dacs/wire');

  const key = edKey();
  const endpoint = node.options.rpc + '/';
  const owner = createNodeTransportOwner({ endpoint, transportAuthority: 'rig-node', chainIdentity: rig.chain.genesisHash });
  t.after(() => owner.close());
  const local = owner.currentLocal();
  const binding = await bindTp1Profile({
    record: rig.record,
    local,
    readAuthority: async (scope) => ({
      local: scope.local,
      chainIdentity: rig.chain.genesisHash,
      provenance: 'rig-test-authority:1',
      sessionId: scope.sessionId,
      participants: [],
    }),
  });
  const boundary = finalizeEffectBoundary({
    owner,
    journal,
    admission: { binding, currentLocal: owner.currentLocal },
    stopped: () => false,
    feeCeilingOs: '50000000000',
  });
  const pins = {
    network: 'demos-testnet',
    chainIdentity: rig.chain.genesisHash,
    pinVersion: rig.record.pinVersion,
    endpoint,
    transportAuthority: 'rig-node',
  };
  let broadcasts = 0;
  let confirmCalls = 0;
  const transport = createDevnetAgreementTransport({
    expected: pins,
    transportOwner: owner,
    journal,
    boundary,
    authorityBinding: binding,
    fallback: { blockZeroUnavailable: 'literal-error', documentation: rig.record.provenance.documentation },
    blockZeroErrorEnvelope: DEVNET_NODE2_BLOCK_ZERO_ERROR_ENVELOPE,
    blockOneLayout: DEVNET_NODE2_BLOCK_LAYOUT,
    reviewedBlockTwoHash: rig.blockTwoHash,
    fetchImpl: async (url, init) => {
      const body = init?.body ? JSON.parse(init.body) : null;
      const extra = body?.params?.[0]?.extra;
      if (extra === 'confirmTx') {
        confirmCalls += 1;
        const tx = body.params[0].data;
        const refBlock = tx.content.reference_block;
        return new Response(JSON.stringify({
          result: 200,
          response: {
            data: {
              valid: true,
              reference_block: refBlock,
              message: 'ok',
              gas_operation: null,
              transaction: { ...tx, attrs: { reference_block: refBlock, total_fee: '2000000000' } },
            },
            signature: { type: 'ed25519', data: '0x' + '11'.repeat(64) },
            rpc_public_key: { type: 'ed25519', data: '0x' + '22'.repeat(32) },
          },
          require_reply: false,
          extra: null,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (extra === 'broadcastTx') {
        broadcasts += 1;
        const custom = await onBroadcast(body);
        if (custom) return custom;
        const hash = body.params[0].data.response.data.transaction.hash;
        return new Response(JSON.stringify(nodeBroadcastAnswer(hash)), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return owner.fetchImpl(url, init);
    },
    inclusionWaitMs: 0,
  });
  t.after(() => transport.close());
  const walletTransport = await createRigAgreementWalletTransport(transport.profile(RELAY_ORIGIN), { relayOrigin: RELAY_ORIGIN });

  const baseInfo = { ...node.info, forks: { ...node.info.forks, osDenomination: { activated: true } } };
  node.setHandler(async (message, data, res) => {
    if (message === 'getBlockByNumber' && data?.blockNumber === '0') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ result: 200, response: { number: 0, hash: rig.chain.genesisHash }, require_reply: false, extra: '' }));
      return true;
    }
    if (message === 'getNetworkInfo') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ result: 200, response: baseInfo, require_reply: false, extra: '' }));
      return true;
    }
    if (message === 'getNetworkParameters') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ result: 200, response: { networkFee: 1, rpcFee: 1 }, require_reply: false, extra: '' }));
      return true;
    }
    if (message === 'getAddressNonce') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ result: 200, response: 0, require_reply: false, extra: '' }));
      return true;
    }
    if (message === 'getLastBlockNumber') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ result: 200, response: 2, require_reply: false, extra: '' }));
      return true;
    }
    return false;
  });

  let keyCalls = 0;
  let stampSeq = Date.now();
  const nextStamp = () => ++stampSeq;
  class FakeRigDemos {
    rpc_url = null;
    async connect(url) { this.rpc_url = url; }
    async connectWallet() { return key.address; }
    getAddress() { return key.address; }
    async disconnect() {}
    async signMessage(msg) { return { type: 'ed25519', data: key.signHex(msg) }; }
    async nodeCall(message, data) {
      const answer = await transport.rpc({ method: 'nodeCall', params: [{ message, data: data ?? {} }] }, {});
      return answer.response;
    }
    async sign(tx, { finalContent }) {
      await onSign();
      keyCalls += 1;
      const to = tx.content.to;
      const amount = tx.content.amount;
      const finalized = {
        ...tx.content,
        from: key.address,
        from_ed25519_address: key.address,
        gcr_edits: [
          { type: 'balance', operation: 'remove', isRollback: false, account: key.address, txhash: '', amount },
          { type: 'balance', operation: 'add', isRollback: false, account: to, txhash: '', amount },
          { type: 'balance', operation: 'remove', isRollback: false, account: key.address, txhash: '', amount: '1000000000' },
          { type: 'nonce', operation: 'add', isRollback: false, account: key.address, txhash: '', amount: 1 },
        ],
        transaction_fee: { network_fee: '1000000000', rpc_fee: '1000000000', additional_fee: '0', rpc_address: null },
        reference_block: 2,
      };
      finalContent(finalized);
      const hash = sha256Hex(JSON.stringify(finalized));
      const signature = { type: 'ed25519', data: key.signHex(`demos-tx:v1:${rig.signatureChainId}:${hash}`) };
      return { content: finalized, signature, hash, status: '', blockNumber: null };
    }
    async confirm(signed) {
      const identity = `ed25519:${key.address}`, timestamp = String(nextStamp());
      const signature = key.signHex(sha256Hex(`${identity}:${timestamp}`));
      return transport.rpc({ method: 'execute', params: [{ extra: 'confirmTx', data: signed }] }, { identity, timestamp, signature });
    }
    async broadcast(validity) {
      const identity = `ed25519:${key.address}`, timestamp = String(nextStamp());
      const signature = key.signHex(sha256Hex(`${identity}:${timestamp}`));
      return transport.rpc({ method: 'execute', params: [{ extra: 'broadcastTx', data: validity }] }, { identity, timestamp, signature });
    }
  }

  return {
    key, owner, journal, binding, boundary, transport, walletTransport, FakeRigDemos, baseInfo, nextStamp,
    counts: () => ({ keyCalls, confirmCalls, broadcasts }),
    makeTx(nonce = 1) {
      const to = '0x' + 'cc'.repeat(32);
      return {
        content: {
          type: 'native', from: key.address, to, amount: '1000000000', nonce, timestamp: 1750000000000,
          data: ['native', { nativeOperation: 'send', args: [to, '1000000000'] }],
        },
        signature: null, hash: '', status: '', blockNumber: null,
      };
    },
  };
}

function snapshotFolder(dir) {
  return readdirSync(dir, { recursive: true }).sort().map((name) => {
    const full = join(dir, name);
    const st = statSync(full);
    return { name, isDir: st.isDirectory(), size: st.isDirectory() ? 0 : st.size, sha: st.isDirectory() ? null : sha256Hex(readFileSync(full)) };
  });
}
