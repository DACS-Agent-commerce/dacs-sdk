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
import { createSqlitePurchaseStore } from '../../packages/dacs-client/src/seams/purchase-store-not-wired.mjs';
import { checkSqlitePurchaseDatabase, checkSqlitePurchaseInput } from '../../packages/dacs-client/src/util/sqlite-purchase-admission.mjs';
import { signsTransactionHash } from '../../packages/dacs-client/src/wallet/node-signing-inputs.mjs';
import { createSignerReservations } from '../../packages/dacs-client/src/wallet/signer-reservation.mjs';
import { agreementProfileFor } from '../../packages/dacs-client/src/wallet/devnet-native-transport.mjs';
import { createSdkWalletSession } from '../../packages/dacs-client/src/public/portal/embedded-wallet/sdk-provider.mjs';
import { nodeBroadcastAnswer } from '../helpers/node-transaction-answer.mjs';
import { fakeNode } from './fake-node.mjs';
import { acceptedMarks, refusedMarks } from './network-marks.mjs';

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
      ['accounts', 'approvals', 'challenges', 'operation_events', 'operations', 'wallet_nonce_consumptions', 'write_coordinates'],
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

test('rig profile refuses chain id 1 and public genesis from node, caller, and saved pins', async (t) => {
  const node = await fakeNode(t);
  await withRigProfile(node.options.out, async (rig) => {
    // Transport owner accepts listed HTTP rig RPC and refuses public genesis or unlisted endpoint.
    const owner = createNodeTransportOwner({ endpoint: node.options.rpc + '/', transportAuthority: 'rig-node', chainIdentity: rig.chain.genesisHash });
    t.after(() => owner.close());
    assert.throws(() => createNodeTransportOwner({
      endpoint: node.options.rpc + '/', transportAuthority: 'rig-node', chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity,
    }), { code: 'transport_mismatch' });

    // Authority capability reads getChainIdentity under rig using the rig identity record.
    const authority = createNodeAuthorityCapability({ owner, claim: () => 'did:demos:agent:' + '22'.repeat(32) });
    const identityReply = await authority.authorityRpc({ method: 'nodeCall', params: [{ message: 'getChainIdentity', data: {} }] });
    assert.equal(identityReply.response.genesisHash, rig.chain.genesisHash);
    await assert.rejects(authority.authorityRpc({ method: 'nodeCall', params: [{ message: 'getPeerlist', data: {} }] }), { code: 'readonly_only' });

    // Signature prefix refuses chainId 1, inactive fork, and mismatched chainId under rig.
    assert.equal(await readTransactionSignaturePrefix(async () => ({
      chainId: 1, forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight: 0 } },
    }), 5), null);
    assert.equal(await readTransactionSignaturePrefix(async () => ({
      chainId: rig.signatureChainId, forks: { osDenomination: { activated: true }, signatureDomain: { activated: false, activationHeight: 0 } },
    }), 5), null);
    assert.equal(await readTransactionSignaturePrefix(async () => ({
      chainId: rig.signatureChainId + 1, forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight: 0 } },
    }), 5), null);
    assert.equal(await readTransactionSignaturePrefix(async () => ({
      chainId: rig.signatureChainId, forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight: 0 } },
    }), 5), `demos-tx:v1:${rig.signatureChainId}:`);

    // Signer reservations refuse public genesis pin under rig.
    assert.throws(() => createSignerReservations({
      journal: memJournal(),
      pins: { network: 'demos-testnet', chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, pinVersion: rig.record.pinVersion },
    }), { code: 'signer_reservation_invalid' });
  }, quiet);
});

test('rig signing enforces profile signature domain and refuses bare hash, wrong chain id, or inactive fork before calling the key', async (t) => {
  const node = await fakeNode(t);
  const { createRigAgreementWalletTransport } = await import('../../packages/dacs-client/src/public/portal/embedded-wallet/sdk-provider.mjs');

  await withRigProfile(node.options.out, async (rig) => {
    const txHash = sha256Hex('rig-tx-content');
    const signatureDomain = signatureDomainFromNetworkInfo(ownInfo(rig));
    assert.equal(signsTransactionHash(Buffer.from(`demos-tx:v1:${rig.signatureChainId}:${txHash}`), txHash, signatureDomain), true);
    assert.equal(signsTransactionHash(Buffer.from(txHash), txHash, signatureDomain), false);
    assert.equal(signsTransactionHash(Buffer.from(`demos-tx:v1:1:${txHash}`), txHash, signatureDomain), false);
    assert.equal(signsTransactionHash(Buffer.from(`demos-tx:v1:${rig.signatureChainId + 1}:${txHash}`), txHash, signatureDomain), false);
    // The profile supplies no form: without a node answer, or with the bare-hash form, neither message counts.
    for (const domain of [undefined, BARE_HASH_DOMAIN]) {
      for (const message of [txHash, `demos-tx:v1:${rig.signatureChainId}:${txHash}`]) assert.equal(signsTransactionHash(Buffer.from(message), txHash, domain), false);
    }

    // Signer reservation bindSigned accepts a signature in the form the profile's node named and refuses bare-hash or chain-1 signature.
    const key = edKey();
    const journal = memJournal();
    const reservations = createSignerReservations({
      journal,
      pins: { network: 'demos-testnet', chainIdentity: rig.chain.genesisHash, pinVersion: rig.record.pinVersion },
      openApproval: async () => null,
      settleApproval: async () => {},
    });
    const { reservation, nonce } = await reservations.reserve({
      signer: key.address, operation: 'payment-evidence', operationKey: 'dacs3:ev:1', readChainNonce: async () => 0,
    });
    const reqText = JSON.stringify({ content: { test: true } });
    const withIntent = await reservations.bindApprovalIntent(reservation, reqText);
    const withApproval = await reservations.bindApproval(withIntent, { ledgerId: 'ap-1', requestText: reqText });
    const content = { from: key.address, nonce, type: 'storageProgram' };
    const hash = sha256Hex(JSON.stringify(content));
    const bareProj = JSON.stringify({ hash, content, signature: { type: 'ed25519', data: key.signHex(hash) } });
    const chain1Proj = JSON.stringify({ hash, content, signature: { type: 'ed25519', data: key.signHex(`demos-tx:v1:1:${hash}`) } });
    const rigProj = JSON.stringify({ hash, content, signature: { type: 'ed25519', data: key.signHex(`demos-tx:v1:${rig.signatureChainId}:${hash}`) } });
    await assert.rejects(reservations.bindSigned(withApproval, { txHash: hash, projectionText: bareProj, inputDigest: sha256Hex('in'), signatureDomain }), { code: 'signer_reservation_invalid' });
    await assert.rejects(reservations.bindSigned(withApproval, { txHash: hash, projectionText: chain1Proj, inputDigest: sha256Hex('in'), signatureDomain }), { code: 'signer_reservation_invalid' });
    // Signed bytes without the form their node named are read as bare hash, which this profile refuses.
    for (const projectionText of [rigProj, bareProj]) {
      await assert.rejects(reservations.bindSigned(withApproval, { txHash: hash, projectionText, inputDigest: sha256Hex('in') }), { code: 'signer_reservation_invalid' });
    }
    const bound = await reservations.bindSigned(withApproval, { txHash: hash, projectionText: rigProj, inputDigest: sha256Hex('in'), signatureDomain });
    assert.equal(bound.active.signed.txHash, hash);
    assert.deepEqual(bound.active.signed.signatureDomain, { activated: true, chainId: rig.signatureChainId });

    // The reservation keeps that form: read again it is the same, and a record with another or no form is refused.
    const [[rowKey, row]] = await journal.entries();
    assert.deepEqual((await reservations.current(key.address)).active.signed, bound.active.signed);
    for (const saved of [undefined, { activated: false, chainId: null }, { activated: true, chainId: 1 }, { activated: true, chainId: rig.signatureChainId + 1 }, { activated: true }, null]) {
      const altered = structuredClone(row);
      if (saved === undefined) delete altered.active.signed.signatureDomain;
      else altered.active.signed.signatureDomain = saved;
      await journal.put(rowKey, altered);
      await assert.rejects(reservations.current(key.address), { code: 'signer_reservation_invalid' }, JSON.stringify(saved));
    }
    await journal.put(rowKey, row);
    assert.equal((await reservations.current(key.address)).active.signed.txHash, hash);

    // Rig agreement wallet transport accepts listed HTTP rig origin and refuses public genesis or unlisted origin.
    const pins = { network: 'demos-testnet', chainIdentity: rig.chain.genesisHash, pinVersion: rig.record.pinVersion, endpoint: node.options.rpc + '/', transportAuthority: 'rig-node' };
    const profile = agreementProfileFor(pins, RELAY_ORIGIN);
    const transport = await createRigAgreementWalletTransport(profile, { relayOrigin: RELAY_ORIGIN });
    assert.equal(transport.transportBinding.endpoint, node.options.rpc + '/');
    await assert.rejects(createRigAgreementWalletTransport(agreementProfileFor({ ...pins, chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity }, RELAY_ORIGIN), { relayOrigin: RELAY_ORIGIN }));
    await assert.rejects(createRigAgreementWalletTransport(agreementProfileFor({ ...pins, endpoint: 'http://127.0.0.1:1/' }, RELAY_ORIGIN), { relayOrigin: RELAY_ORIGIN }));

    // Node reporting inactive signatureDomain or chainId 1, or not saying whether it is active, refuses before the wallet key is asked.
    for (const badInfo of [
      { chainId: rig.signatureChainId, forks: { osDenomination: { activated: true }, signatureDomain: { activated: false, activationHeight: 0 } } },
      { chainId: 1, forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight: 0 } } },
      { chainId: rig.signatureChainId + 1, forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight: 0 } } },
      ...undecidedInfos(rig.signatureChainId),
    ]) {
      let keyCalls = 0;
      const to = '0x' + 'bb'.repeat(32);
      const binding = {
        bindingVersion: 'dacs-demos-network-binding/v1',
        bindingId: transport.transportBinding.bindingId,
        network: 'demos-testnet',
        chainIdentity: rig.chain.genesisHash,
        pinVersion: rig.record.pinVersion,
        endpoint: node.options.rpc + '/',
        transportAuthority: 'rig-node',
        connectionId: 'conn-1',
      };
      class FakeDemos {
        rpc_url = null;
        async connect(url) { this.rpc_url = url; }
        async connectWallet() { return key.address; }
        getAddress() { return key.address; }
        async disconnect() {}
        async signMessage(msg) { return { type: 'ed25519', data: key.signHex(msg) }; }
        async nodeCall(message) {
          if (message === 'getAddressNonce') return 0;
          if (message === 'getNetworkParameters') return { networkFee: 1, rpcFee: 1 };
          if (message === 'getNetworkInfo') return badInfo;
          throw new Error('unexpected nodeCall: ' + message);
        }
        async sign() { keyCalls += 1; throw new Error('key must not be called'); }
      }
      const session = createSdkWalletSession({
        DemosCtor: FakeDemos,
        approve: async () => true,
        transactionTransport: transport,
        validateMnemonic: () => true,
        relayOrigin: RELAY_ORIGIN,
        bindingRelay: async (body) => new Response(JSON.stringify(body.phase === 'signature' ? { binding, leaseId: 'lease-1' } : { binding, pending: null })),
      });
      await session.importMnemonic('test mnemonic');
      const tx = {
        content: {
          type: 'native', from: key.address, to, amount: '1000000000', nonce: 1, timestamp: 1750000000000,
          data: ['native', { nativeOperation: 'send', args: [to, '1000000000'] }],
        },
        signature: null, hash: '', status: '', blockNumber: null,
      };
      const answer = await session.request({ method: 'sendTransaction', params: [tx] });
      assert.equal(answer.success, false);
      assert.equal(keyCalls, 0);
    }
  }, quiet);

  // Outside a rig scope, createRigAgreementWalletTransport refuses.
  assert.equal(activeRig(), undefined);
  await assert.rejects(createRigAgreementWalletTransport({ transportBinding: {} }, { relayOrigin: RELAY_ORIGIN }));
});

test('a node answer that does not say whether the signature domain is active is refused, with a rig profile and without one', async (t) => {
  const node = await fakeNode(t);
  const refusesUndecided = async (chainId) => {
    for (const info of undecidedInfos(chainId)) {
      assert.throws(() => signatureDomainFromNetworkInfo(info), { code: 'signature_domain_malformed' }, JSON.stringify(info));
      assert.equal(await readTransactionSignaturePrefix(async () => info, 5), null, JSON.stringify(info));
    }
  };
  await refusesUndecided(1);
  const modules = await Promise.all([import('../../packages/dacs-client/src/dacs/transaction-signature-domain.mjs'), import('../../packages/dacs-client/src/util/network-selection.mjs')]);
  assert.deepEqual(modules.map((names) => Object.keys(names).filter((name) => name.endsWith('Message'))), [['transactionSignatureMessage'], []], 'one function names the signed message');
  await withRigProfile(node.options.out, async (rig) => {
    await refusesUndecided(rig.signatureChainId);
    // The profile's own answer is taken, and one that differs from it in one member is refused.
    assert.deepEqual(signatureDomainFromNetworkInfo(ownInfo(rig)), { activated: true, chainId: rig.signatureChainId });
    const { signatureChainId: chainId, signatureDomainActivationHeight: start } = rig;
    for (const info of [activeInfo(chainId + 1, start), activeInfo(chainId, start + 1), activeInfo(1, start)]) {
      assert.throws(() => signatureDomainFromNetworkInfo(info), { code: 'signature_domain_malformed' }, JSON.stringify(info));
    }
  }, quiet);
});

async function makeRigTransportHarness(t, rig, node, { onSign = () => {}, onBroadcast = () => {} } = {}) {
  const { createDevnetAgreementTransport, DEVNET_NODE2_BLOCK_LAYOUT, DEVNET_NODE2_BLOCK_ZERO_ERROR_ENVELOPE } =
    await import('../../packages/dacs-client/src/wallet/devnet-native-transport.mjs');
  const { finalizeEffectBoundary } = await import('../../packages/dacs-client/src/wallet/shared-wallet-effect-boundary.mjs');
  const { createRigAgreementWalletTransport } = await import('../../packages/dacs-client/src/public/portal/embedded-wallet/sdk-provider.mjs');
  const { bindTp1Profile } = await import('@kynesyslabs/dacs/wire');

  const key = edKey();
  const journal = memJournal();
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

test('pre-signature checks refuse ended scope, switched profile, and node identity or domain drift without calling the key', async (t) => {
  const nodeA = await fakeNode(t);
  const nodeB = await fakeNode(t);

  // 1. Scope ends between approval and signature.
  let heldSession, heldTx, heldCounts;
  await withRigProfile(nodeA.options.out, async (rigA) => {
    const h = await makeRigTransportHarness(t, rigA, nodeA);
    heldCounts = h.counts;
    heldTx = h.makeTx(1);
    const { createPaidApproval } = await import('../../packages/dacs-client/src/wallet/paid-approval.mjs');
    const { projectPaidWrite, EmbeddedWalletError } = await import('../../packages/dacs-client/src/public/portal/embedded-wallet/sdk-provider.mjs');
    let paid;
    const session = createSdkWalletSession({
      DemosCtor: h.FakeRigDemos,
      approve: async () => true,
      paidApprovalCheck: (cb) => paid.approvalCheck(cb),
      transactionTransport: h.walletTransport,
      validateMnemonic: () => true,
      relayOrigin: RELAY_ORIGIN,
      bindingRelay: async (body, headers) => {
        try { return new Response(JSON.stringify(await h.transport.walletBinding(body, headers))); }
        catch (err) { return Object.assign(new Response(JSON.stringify({ error: err.code ?? 'network_binding_unavailable' }), { status: 409 }), { cause: err }); }
      },
      stamp: h.nextStamp,
    });
    await session.importMnemonic('test mnemonic');
    paid = createPaidApproval({
      session, transport: h.transport, transactionTransport: h.walletTransport,
      relayOrigin: RELAY_ORIGIN, feeCeilingOs: '50000000000', projectPaidWrite, EmbeddedWalletError,
    });
    const view = paid.viewFor(h.journal, (req) => session.request(req));
    const req = { method: 'sendTransaction', params: [heldTx] };
    const prepared = await view.preparePaidWrite(req, { feeCeilingOs: '50000000000' });
    const permit = await view.authorizePaidWrite(prepared.prepared, prepared.content);
    heldSession = { view, req, permit };
  }, quiet);

  // Scope ended: request must refuse before calling key.
  const endedRes = await heldSession.view.request(heldSession.req, { paidApproval: heldSession.permit });
  assert.equal(endedRes.success, false);
  assert.equal(heldCounts().keyCalls, 0);

  // 2. Switched profile between approval and signature.
  await withRigProfile(nodeB.options.out, async () => {
    const switchedRes = await heldSession.view.request(heldSession.req, { paidApproval: heldSession.permit });
    assert.equal(switchedRes.success, false);
    assert.equal(heldCounts().keyCalls, 0);
  }, quiet);

  // 3. Node changes its identity/domain between approval and signature: key must not be called.
  await withRigProfile(nodeA.options.out, async (rigA) => {
    const h = await makeRigTransportHarness(t, rigA, nodeA);
    const session = createSdkWalletSession({
      DemosCtor: h.FakeRigDemos,
      approve: async () => {
        // Flip the node to report chainId 1 after approval, before signature.
        nodeA.setHandler(async (message, data, res) => {
          if (message === 'getBlockByNumber' && data?.blockNumber === '0') {
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({ result: 200, response: { number: 0, hash: rigA.chain.genesisHash }, require_reply: false, extra: '' }));
            return true;
          }
          if (message === 'getNetworkInfo') {
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({ result: 200, response: { ...h.baseInfo, chainId: 1 }, require_reply: false, extra: '' }));
            return true;
          }
          if (message === 'getAddressNonce') {
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({ result: 200, response: 0, require_reply: false, extra: '' }));
            return true;
          }
          return false;
        });
        return true;
      },
      transactionTransport: h.walletTransport,
      validateMnemonic: () => true,
      relayOrigin: RELAY_ORIGIN,
      bindingRelay: async (body, headers) => {
        try { return new Response(JSON.stringify(await h.transport.walletBinding(body, headers))); }
        catch (err) { return Object.assign(new Response(JSON.stringify({ error: err.code ?? 'network_binding_unavailable' }), { status: 409 }), { cause: err }); }
      },
      stamp: h.nextStamp,
    });
    await session.importMnemonic('test mnemonic');
    const answer = await session.request({ method: 'sendTransaction', params: [h.makeTx(1)] });
    assert.equal(answer.success, false);
    assert.equal(h.counts().keyCalls, 0);
  }, quiet);
});

test('pre-broadcast checks refuse ended scope, switched profile, and node drift without sending', async (t) => {
  const nodeA = await fakeNode(t);
  const nodeB = await fakeNode(t);

  // 1. Scope ends or switches before broadcastTx on transport.
  let savedBroadcast;
  let savedRelease;
  let transportCounts;
  await withRigProfile(nodeA.options.out, async (rigA) => {
    const h = await makeRigTransportHarness(t, rigA, nodeA);
    transportCounts = h.counts;
    const { binding } = await h.transport.binding({ phase: 'bind', address: h.key.address });
    const { leaseId } = await h.transport.binding({ phase: 'signature', address: h.key.address, binding });
    const demos = new h.FakeRigDemos();
    const signed = await demos.sign(h.makeTx(1), { finalContent: () => {} });
    const confirmAuth = () => {
      const identity = `ed25519:${h.key.address}`, timestamp = String(h.nextStamp());
      return { identity, timestamp, signature: h.key.signHex(sha256Hex(`${identity}:${timestamp}`)) };
    };
    const confirmed = await h.transport.rpc({ method: 'execute', params: [{ extra: 'confirmTx', data: signed }] }, confirmAuth());
    await h.transport.binding({ phase: 'broadcast', address: h.key.address, leaseId, hash: signed.hash });
    savedRelease = () => h.transport.binding({ phase: 'release', address: h.key.address, leaseId });
    savedBroadcast = () => h.transport.rpc({ method: 'execute', params: [{ extra: 'broadcastTx', data: confirmed }] }, confirmAuth());
  }, quiet);

  // Ended scope: broadcast refuses and sends nothing.
  await assert.rejects(savedBroadcast, { code: 'network_profile_mismatch' });
  assert.equal(transportCounts().broadcasts, 0);

  // Switched profile: broadcast refuses and sends nothing.
  await withRigProfile(nodeB.options.out, async () => {
    await assert.rejects(savedBroadcast, { code: 'network_profile_mismatch' });
    assert.equal(transportCounts().broadcasts, 0);
  }, quiet);

  // The lease can still be released, so the connection is not kept; nothing is sent.
  assert.deepEqual(await savedRelease(), { released: true });
  assert.equal(transportCounts().broadcasts, 0);

  // 2. Node changes its signature domain between confirmTx and broadcastTx: broadcast refuses and sends nothing.
  await withRigProfile(nodeA.options.out, async (rigA) => {
    const h = await makeRigTransportHarness(t, rigA, nodeA);
    const { binding } = await h.transport.binding({ phase: 'bind', address: h.key.address });
    const { leaseId } = await h.transport.binding({ phase: 'signature', address: h.key.address, binding });
    const demos = new h.FakeRigDemos();
    const signed = await demos.sign(h.makeTx(1), { finalContent: () => {} });
    const auth = () => {
      const identity = `ed25519:${h.key.address}`, timestamp = String(h.nextStamp());
      return { identity, timestamp, signature: h.key.signHex(sha256Hex(`${identity}:${timestamp}`)) };
    };
    const confirmed = await h.transport.rpc({ method: 'execute', params: [{ extra: 'confirmTx', data: signed }] }, auth());
    await h.transport.binding({ phase: 'broadcast', address: h.key.address, leaseId, hash: signed.hash });
    // Now drift node's signatureDomain to inactive before broadcastTx!
    nodeA.setHandler(async (message, data, res) => {
      if (message === 'getBlockByNumber' && data?.blockNumber === '0') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ result: 200, response: { number: 0, hash: rigA.chain.genesisHash }, require_reply: false, extra: '' }));
        return true;
      }
      if (message === 'getNetworkInfo') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({
          result: 200,
          response: { ...h.baseInfo, forks: { osDenomination: { activated: true }, signatureDomain: { activated: false, activationHeight: 0 } } },
          require_reply: false,
          extra: '',
        }));
        return true;
      }
      return false;
    });
    await assert.rejects(
      h.transport.rpc({ method: 'execute', params: [{ extra: 'broadcastTx', data: confirmed }] }, auth()),
    );
    assert.equal(h.counts().broadcasts, 0);
  }, quiet);
});

test('unawaited write or send either settles before withRigProfile returns or is refused', async (t) => {
  const node = await fakeNode(t);
  let scopeSettled = false;
  let completedAfterScope = false;
  let unawaitedOutcome = null;
  let lateTask;
  let lateBroadcasts = 0;

  await withRigProfile(node.options.out, async (rig) => {
    const h = await makeRigTransportHarness(t, rig, node, {
      onBroadcast: async () => {
        await new Promise((r) => setTimeout(r, 25));
        if (scopeSettled) completedAfterScope = true;
        return null;
      },
    });
    const { binding } = await h.transport.binding({ phase: 'bind', address: h.key.address });
    const { leaseId } = await h.transport.binding({ phase: 'signature', address: h.key.address, binding });
    const demos = new h.FakeRigDemos();
    const signed = await demos.sign(h.makeTx(1), { finalContent: () => {} });
    const auth = () => {
      const identity = `ed25519:${h.key.address}`, timestamp = String(h.nextStamp());
      return { identity, timestamp, signature: h.key.signHex(sha256Hex(`${identity}:${timestamp}`)) };
    };
    const confirmed = await h.transport.rpc({ method: 'execute', params: [{ extra: 'confirmTx', data: signed }] }, auth());
    await h.transport.binding({ phase: 'broadcast', address: h.key.address, leaseId, hash: signed.hash });

    // Start broadcast WITHOUT awaiting it: it must either finish before withRigProfile settles or be refused.
    unawaitedOutcome = h.transport.rpc({ method: 'execute', params: [{ extra: 'broadcastTx', data: confirmed }] }, auth())
      .then(() => (scopeSettled ? 'leaked' : 'settled-in-scope'), () => 'refused');

    // Schedule a callback after scope ends: it must be refused and send nothing.
    lateTask = new Promise((resolve, reject) => {
      setTimeout(() => {
        h.transport.binding({ phase: 'bind', address: h.key.address })
          .then(() => { lateBroadcasts += 1; resolve('sent'); }, reject);
      }, 40);
    });
  }, quiet);
  scopeSettled = true;

  const outcome = await unawaitedOutcome;
  assert.ok(outcome === 'settled-in-scope' || outcome === 'refused', `unexpected outcome: ${outcome}`);
  assert.equal(completedAfterScope, false);
  await assert.rejects(lateTask);
  assert.equal(lateBroadcasts, 0);
});

test('unknown broadcast outcome under a profile is readback-only and never resent', async (t) => {
  const node = await fakeNode(t);
  await withRigProfile(node.options.out, async (rig) => {
    const h = await makeRigTransportHarness(t, rig, node, {
      onBroadcast: async () => { throw new Error('simulated drop after send'); },
    });
    const { binding } = await h.transport.binding({ phase: 'bind', address: h.key.address });
    const { leaseId } = await h.transport.binding({ phase: 'signature', address: h.key.address, binding });
    const demos = new h.FakeRigDemos();
    const signed = await demos.sign(h.makeTx(1), { finalContent: () => {} });
    const auth = () => {
      const identity = `ed25519:${h.key.address}`, timestamp = String(h.nextStamp());
      return { identity, timestamp, signature: h.key.signHex(sha256Hex(`${identity}:${timestamp}`)) };
    };
    const confirmed = await h.transport.rpc({ method: 'execute', params: [{ extra: 'confirmTx', data: signed }] }, auth());
    await h.transport.binding({ phase: 'broadcast', address: h.key.address, leaseId, hash: signed.hash });

    await assert.rejects(h.transport.rpc({ method: 'execute', params: [{ extra: 'broadcastTx', data: confirmed }] }, auth()));
    assert.equal(h.counts().broadcasts, 1);

    // Attempting a second signature lease or broadcast on the same lane must be refused without resending.
    await assert.rejects(
      h.transport.binding({ phase: 'signature', address: h.key.address, binding }),
      { code: 'outcome_unknown' },
    );
    assert.equal(h.counts().broadcasts, 1);
  }, quiet);
});

test('sessions, transports, authority capability, and reservations refuse calls under another network', async (t) => {
  const nodeA = await fakeNode(t);
  const nodeB = await fakeNode(t);

  let ownerA, authorityA, reservationsA, keyA;
  await withRigProfile(nodeA.options.out, async (rigA) => {
    keyA = edKey();
    ownerA = createNodeTransportOwner({ endpoint: nodeA.options.rpc + '/', transportAuthority: 'rig-node', chainIdentity: rigA.chain.genesisHash });
    t.after(() => ownerA.close());
    authorityA = createNodeAuthorityCapability({ owner: ownerA, claim: () => 'did:demos:agent:' + '22'.repeat(32) });
    reservationsA = createSignerReservations({
      journal: memJournal(),
      pins: { network: 'demos-testnet', chainIdentity: rigA.chain.genesisHash, pinVersion: rigA.record.pinVersion },
      openApproval: async () => null,
      settleApproval: async () => {},
    });
  }, quiet);

  // Outside rigA: every object refuses with network_profile_mismatch.
  assert.throws(() => ownerA.currentLocal(), { code: 'network_profile_mismatch' });
  await assert.rejects(authorityA.authorityRpc({ method: 'nodeCall', params: [{ message: 'getNetworkInfo', data: {} }] }), { code: 'network_profile_mismatch' });
  await assert.rejects(reservationsA.current(keyA.address), { code: 'network_profile_mismatch' });

  // Under rigB: every object created under rigA refuses with network_profile_mismatch.
  await withRigProfile(nodeB.options.out, async () => {
    assert.throws(() => ownerA.currentLocal(), { code: 'network_profile_mismatch' });
    await assert.rejects(authorityA.authorityRpc({ method: 'nodeCall', params: [{ message: 'getNetworkInfo', data: {} }] }), { code: 'network_profile_mismatch' });
    await assert.rejects(reservationsA.current(keyA.address), { code: 'network_profile_mismatch' });
  }, quiet);
});

function snapshotFolder(dir) {
  return readdirSync(dir, { recursive: true }).sort().map((name) => {
    const full = join(dir, name);
    const st = statSync(full);
    return { name, isDir: st.isDirectory(), size: st.isDirectory() ? 0 : st.size, sha: st.isDirectory() ? null : sha256Hex(readFileSync(full)) };
  });
}

test('saved journal, purchase store, and operator approval records isolate networks in both directions without mutating mismatched files', async (t) => {
  const nodeA = await fakeNode(t);
  const nodeB = await fakeNode(t);
  const { stampSqlitePurchaseDatabase } = await import('../../packages/dacs-client/src/util/sqlite-purchase-admission.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'dacs-rig-records-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 1. Create public (unselected) records: journal, purchase DB, approval ledger.
  const pubJournalPath = join(dir, 'pub-journal.sqlite');
  const pubJournal = openDurableWalletJournal({ path: pubJournalPath, mode: 'create' });
  await pubJournal.put('k/1', { v: 1 });
  pubJournal.close();
  const pubJournalBefore = sha256Hex(readFileSync(pubJournalPath));

  const pubPurchasePath = join(dir, 'pub-purchase.sqlite');
  const pubDb = new DatabaseSync(pubPurchasePath);
  pubDb.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
  pubDb.exec(PURCHASE_STATE_SCHEMA);
  stampSqlitePurchaseDatabase(pubDb); // no-op when unselected
  checkSqlitePurchaseDatabase(pubDb);
  pubDb.close();
  const pubPurchaseBefore = sha256Hex(readFileSync(pubPurchasePath));

  const pubEvPath = join(dir, 'pub-approval.jsonl');
  const pubApprove = createExactOperatorApproval({ maxTotalOs: '5000000000', evidencePath: pubEvPath, authorize: async () => true, now: () => 1750000000000 });
  assert.equal(await pubApprove({ method: 'sendTransaction', address: '0x' + '11'.repeat(32), content: { debit: { totalOs: '1000000000' } } }), true);
  const pubEvText = readFileSync(pubEvPath, 'utf8');

  // 2. Create rigA records: journal, purchase DB, approval ledger.
  const rigJournalPath = join(dir, 'rig-a-journal.sqlite');
  const rigPurchasePath = join(dir, 'rig-a-purchase.sqlite');
  const rigEvPath = join(dir, 'rig-a-approval.jsonl');
  let rigAHash;
  await withRigProfile(nodeA.options.out, async (rigA) => {
    rigAHash = rigA.hash;
    // Public records refused under rigA without mutating them.
    assert.throws(() => openDurableWalletJournal({ path: pubJournalPath, mode: 'open' }), { code: 'journal-integrity' });
    assert.throws(() => readDurableWalletJournalUsage({ path: pubJournalPath, describe: () => null }), { code: 'journal-integrity' });
    const roPubDb = new DatabaseSync(`${pathToFileURL(pubPurchasePath).href}?immutable=1`, { readOnly: true });
    try { assert.throws(() => checkSqlitePurchaseDatabase(roPubDb), { code: 'purchase_store_profile_mismatch' }); }
    finally { roPubDb.close(); }
    assert.throws(() => parsePolicyLedger(pubEvText), { message: 'network_profile_mismatch' });

    // Create rigA journal, purchase DB, and approval ledger.
    const j = openDurableWalletJournal({ path: rigJournalPath, mode: 'create' });
    await j.put('k/rig', { network: 'rigA' });
    j.close();

    const db = new DatabaseSync(rigPurchasePath);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
    db.exec(PURCHASE_STATE_SCHEMA);
    stampSqlitePurchaseDatabase(db);
    checkSqlitePurchaseDatabase(db);
    db.close();

    const rigApprove = createExactOperatorApproval({ maxTotalOs: '5000000000', evidencePath: rigEvPath, authorize: async () => true, now: () => 1750000000000 });
    assert.equal(await rigApprove({ method: 'sendTransaction', address: '0x' + '11'.repeat(32), content: { debit: { totalOs: '1000000000' } } }), true);
    const parsed = parsePolicyLedger(readFileSync(rigEvPath, 'utf8'));
    assert.equal(parsed.length, 1);
    assert.deepEqual(JSON.parse(readFileSync(rigEvPath, 'utf8')).networkProfile, { kind: 'rig', hash: rigAHash });

    // Operator approval created outside rig refuses inside rigA.
    await assert.rejects(pubApprove({ method: 'sendTransaction', address: '0x' + '11'.repeat(32), content: { debit: { totalOs: '1000000000' } } }), { code: 'network_profile_mismatch' });
  }, quiet);

  assert.equal(sha256Hex(readFileSync(pubJournalPath)), pubJournalBefore);
  assert.equal(sha256Hex(readFileSync(pubPurchasePath)), pubPurchaseBefore);
  const rigJournalBefore = sha256Hex(readFileSync(rigJournalPath));
  const rigPurchaseBefore = sha256Hex(readFileSync(rigPurchasePath));
  const rigEvText = readFileSync(rigEvPath, 'utf8');

  // 3. Unselected (public) refuses rigA records without mutating them.
  assert.throws(() => openDurableWalletJournal({ path: rigJournalPath, mode: 'open' }), { code: 'journal-integrity' });
  assert.throws(() => readDurableWalletJournalUsage({ path: rigJournalPath, describe: () => null }), { code: 'journal-integrity' });
  const roRigDb = new DatabaseSync(`${pathToFileURL(rigPurchasePath).href}?immutable=1`, { readOnly: true });
  try { assert.throws(() => checkSqlitePurchaseDatabase(roRigDb), { code: 'purchase_store_profile_mismatch' }); }
  finally { roRigDb.close(); }
  assert.throws(() => parsePolicyLedger(rigEvText), { message: 'network_profile_mismatch' });

  // 4. rigB refuses rigA records without mutating them.
  await withRigProfile(nodeB.options.out, async () => {
    assert.throws(() => openDurableWalletJournal({ path: rigJournalPath, mode: 'open' }), { code: 'journal-integrity' });
    const roRigDbB = new DatabaseSync(`${pathToFileURL(rigPurchasePath).href}?immutable=1`, { readOnly: true });
    try { assert.throws(() => checkSqlitePurchaseDatabase(roRigDbB), { code: 'purchase_store_profile_mismatch' }); }
    finally { roRigDbB.close(); }
    assert.throws(() => parsePolicyLedger(rigEvText), { message: 'network_profile_mismatch' });
  }, quiet);

  assert.equal(sha256Hex(readFileSync(rigJournalPath)), rigJournalBefore);
  assert.equal(sha256Hex(readFileSync(rigPurchasePath)), rigPurchaseBefore);
});

test('the purchase stamp leaves a host table named meta alone and never relabels a public store with purchases', async (t) => {
  const node = await fakeNode(t);
  const { stampSqlitePurchaseDatabase } = await import('../../packages/dacs-client/src/util/sqlite-purchase-admission.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'dacs-rig-purchase-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const open = (name) => {
    const db = new DatabaseSync(join(dir, name));
    t.after(() => db.close());
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; CREATE TABLE meta (id INTEGER, body BLOB); INSERT INTO meta VALUES (7, NULL);');
    return db;
  };
  const publicDb = open('public.sqlite'), rigDb = open('rig.sqlite');
  checkSqlitePurchaseDatabase(publicDb);
  publicDb.exec('CREATE TABLE operations (id TEXT); INSERT INTO operations VALUES (1)');
  await withRigProfile(node.options.out, async () => {
    stampSqlitePurchaseDatabase(rigDb);
    stampSqlitePurchaseDatabase(rigDb);
    checkSqlitePurchaseDatabase(rigDb);
    assert.throws(() => stampSqlitePurchaseDatabase(publicDb), { code: 'purchase_store_profile_mismatch' });
    assert.throws(() => checkSqlitePurchaseDatabase(publicDb), { code: 'purchase_store_profile_mismatch' });
  }, quiet);
  checkSqlitePurchaseDatabase(publicDb);
  assert.throws(() => checkSqlitePurchaseDatabase(rigDb), { code: 'purchase_store_profile_mismatch' });
  for (const db of [publicDb, rigDb]) assert.deepEqual({ ...db.prepare('SELECT * FROM meta').get() }, { id: 7, body: null });
});

test('a wallet journal works with its network mark in either member order, keeps that text, and refuses any other mark', async (t) => {
  const node = await fakeNode(t);
  const dir = mkdtempSync(join(tmpdir(), 'dacs-rig-journal-mark-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'journal.sqlite'), integrity = { code: 'journal-integrity' };
  const rows = () => readDurableWalletJournalUsage({ path, describe: () => null }).rows.length;
  const open = () => openDurableWalletJournal({ path, mode: 'open' });
  const withFile = (work) => { const db = new DatabaseSync(path); try { return work(db); } finally { db.close(); } };
  const mark = () => withFile((db) => db.prepare("SELECT value FROM meta WHERE key = 'network_profile'").get()?.value);
  const setMark = (text) => withFile((db) => db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('network_profile', ?)").run(text));

  await withRigProfile(node.options.out, async (rig) => {
    const [first, second] = acceptedMarks(rig.hash);
    const created = openDurableWalletJournal({ path, mode: 'create' });
    await created.put('k/0', { v: 0 });
    created.close();
    assert.equal(mark(), first);

    for (const [index, text] of [first, second].entries()) {
      setMark(text);
      const journal = open(), key = `k/${index + 1}`;
      try {
        assert.deepEqual(await journal.get('k/0'), { v: 0 });
        await journal.put(key, { v: index });
        assert.equal(await journal.withWalletLock('lane', async () => 'held'), 'held');
        assert.deepEqual((await journal.entries()).at(-1), [key, { v: index }]);
        assert.equal(journal.usage(() => null).rows.length, index + 2);
      } finally { journal.close(); }
      assert.equal(rows(), index + 2);
      assert.equal(mark(), text);
    }

    // An open journal reads the mark again at each use.
    const journal = open();
    try {
      for (const [what, text] of refusedMarks(rig.hash)) {
        setMark(text);
        assert.throws(open, integrity, what);
        assert.throws(rows, integrity, what);
        await assert.rejects(journal.get('k/0'), integrity, what);
        await assert.rejects(journal.put('k/0', { v: 9 }), integrity, what);
        assert.throws(() => journal.usage(() => null), integrity, what);
        assert.equal(mark(), text, what);
      }
      withFile((db) => db.exec("DELETE FROM meta WHERE key = 'network_profile'"));
      assert.throws(open, integrity);
      assert.throws(rows, integrity);
      await assert.rejects(journal.get('k/0'), integrity);
      setMark(second);
      assert.deepEqual(await journal.get('k/0'), { v: 0 });
    } finally { journal.close(); }
  }, quiet);

  // A journal opened with the second text stays with its own network when another one, or none, is selected.
  const other = await fakeNode(t), elsewhere = { code: 'network_profile_mismatch' };
  const held = await withRigProfile(node.options.out, async () => open(), quiet);
  try {
    const use = async () => {
      await assert.rejects(held.get('k/0'), elsewhere);
      await assert.rejects(held.put('k/0', { v: 9 }), elsewhere);
      assert.throws(() => held.usage(() => null), elsewhere);
    };
    await withRigProfile(other.options.out, use, quiet);
    await use();
    await withRigProfile(node.options.out, async () => assert.deepEqual(await held.get('k/0'), { v: 0 }), quiet);
  } finally { held.close(); }

  // Without a profile either text is refused, and a journal without a mark opens.
  assert.throws(open, integrity);
  assert.throws(rows, integrity);
  withFile((db) => db.exec("DELETE FROM meta WHERE key = 'network_profile'"));
  open().close();
  assert.equal(rows(), 3);
});

test('a purchase store works with its network mark in either member order, keeps that text, and refuses any other mark', async (t) => {
  const node = await fakeNode(t);
  const { stampSqlitePurchaseDatabase } = await import('../../packages/dacs-client/src/util/sqlite-purchase-admission.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'dacs-rig-purchase-mark-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'purchases.sqlite'), mismatch = { code: 'purchase_store_profile_mismatch' };
  const store = createSqlitePurchaseStore();
  const open = () => { const db = new DatabaseSync(path); db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;'); return db; };
  const mark = (db) => db.prepare('SELECT stamp FROM dacs_purchase_network').get()?.stamp;
  const setMark = (db, value) => db.prepare('UPDATE dacs_purchase_network SET stamp = ?').run(value);

  await withRigProfile(node.options.out, async (rig) => {
    const [first, second] = acceptedMarks(rig.hash);
    let db = open();
    t.after(() => db.close());
    db.exec(PURCHASE_STATE_SCHEMA);
    db.exec('CREATE TABLE notes (text TEXT)');
    assert.throws(() => checkSqlitePurchaseDatabase(db), mismatch);
    stampSqlitePurchaseDatabase(db);
    assert.equal(mark(db), first);

    for (const text of [first, second]) {
      setMark(db, text);
      db.close();
      db = open();
      stampSqlitePurchaseDatabase(db);
      store.transaction(db, () => { db.prepare('INSERT INTO notes VALUES (?)').run(text); });
      assert.equal(db.prepare('SELECT text FROM notes ORDER BY rowid DESC').get().text, text);
      assert.equal(mark(db), text);
    }

    const noText = [null, 7, Buffer.from(first)].map((value) => ['a value that is no text', value]);
    for (const [what, value] of [...refusedMarks(rig.hash), ...noText]) {
      setMark(db, value);
      const before = mark(db);
      assert.throws(() => checkSqlitePurchaseDatabase(db), mismatch, what);
      assert.throws(() => stampSqlitePurchaseDatabase(db), mismatch, what);
      assert.throws(() => store.transaction(db, () => assert.fail('the callback ran')), mismatch, what);
      assert.deepEqual(mark(db), before, what);
    }
    setMark(db, second);
  }, quiet);

  // Without a profile either text and an empty mark are refused, and a store without a mark works.
  const db = open();
  t.after(() => db.close());
  for (const change of ['SELECT 1', 'UPDATE dacs_purchase_network SET stamp = NULL', 'DELETE FROM dacs_purchase_network']) {
    db.exec(change);
    assert.throws(() => checkSqlitePurchaseDatabase(db), mismatch, change);
  }
  db.exec('DROP TABLE dacs_purchase_network');
  checkSqlitePurchaseDatabase(db);
  assert.equal(db.prepare('SELECT count(*) AS n FROM notes').get().n, 2);
});

test('withRigRecovery reads journal, purchase store, and approval ledger without creating files or allowing writes, signs, or sends', async (t) => {
  const node = await fakeNode(t);
  const { stampSqlitePurchaseDatabase } = await import('../../packages/dacs-client/src/util/sqlite-purchase-admission.mjs');
  const root = mkdtempSync(join(tmpdir(), 'dacs-rig-recovery-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const journalDir = mkdtempSync(join(root, 'journal-'));
  const purchaseDir = mkdtempSync(join(root, 'purchase-'));
  const approvalDir = mkdtempSync(join(root, 'approval-'));
  const journalPath = join(journalDir, 'wallet.sqlite');
  const purchasePath = join(purchaseDir, 'purchases.sqlite');
  const approvalPath = join(approvalDir, 'approval.jsonl');

  await withRigProfile(node.options.out, async () => {
    const j = openDurableWalletJournal({ path: journalPath, mode: 'create' });
    await j.put('lane/rec', { stage: 'broadcast-started', hash: 'bb'.repeat(32), nonce: 1 });
    j.close();
    // Remove holders directory so we prove withRigRecovery never creates it.
    rmSync(join(journalDir, 'holders'), { recursive: true, force: true });

    const db = new DatabaseSync(purchasePath);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
    db.exec(PURCHASE_STATE_SCHEMA);
    stampSqlitePurchaseDatabase(db);
    db.close();

    const approve = createExactOperatorApproval({ maxTotalOs: '5000000000', evidencePath: approvalPath, authorize: async () => true, now: () => 1750000000000 });
    await approve({ method: 'sendTransaction', address: '0x' + '11'.repeat(32), content: { debit: { totalOs: '1000000000' } } });
  }, quiet);

  const journalBefore = snapshotFolder(journalDir);
  const purchaseBefore = snapshotFolder(purchaseDir);
  const approvalBefore = snapshotFolder(approvalDir);

  await withRigRecovery(node.options.out, async (rig) => {
    // Creating a new journal is refused without touching disk.
    assert.throws(
      () => openDurableWalletJournal({ path: join(journalDir, 'new.sqlite'), mode: 'create' }),
      (err) => err instanceof RigProfileError && err.reason === 'read_only',
    );

    // Opening and reading existing journal works read-only; writes and locks refuse.
    const j = openDurableWalletJournal({ path: journalPath, mode: 'open' });
    try {
      assert.deepEqual(await j.get('lane/rec'), { stage: 'broadcast-started', hash: 'bb'.repeat(32), nonce: 1 });
      assert.equal((await j.entries()).length, 1);
      assert.equal(j.usage(() => null).rows.length, 1);
      await assert.rejects(j.put('lane/new', { v: 2 }), (err) => err instanceof RigProfileError && err.reason === 'read_only');
      await assert.rejects(j.withWalletLock('lane/rec', async () => {}), (err) => err instanceof RigProfileError && err.reason === 'read_only');
    } finally {
      j.close();
    }

    // Purchase DB opens read-only and passes checkSqlitePurchaseDatabase; write transaction admission refuses.
    const db = new DatabaseSync(`${pathToFileURL(purchasePath).href}?immutable=1`, { readOnly: true });
    try {
      checkSqlitePurchaseDatabase(db);
      assert.throws(() => checkSqlitePurchaseInput(db, () => {}), (err) => err instanceof RigProfileError && err.reason === 'read_only');
      assert.throws(() => stampSqlitePurchaseDatabase(db), (err) => err instanceof RigProfileError && err.reason === 'read_only');
    } finally {
      db.close();
    }

    // Approval ledger reads read-only; appending a new decision refuses.
    assert.equal(parsePolicyLedger(readFileSync(approvalPath, 'utf8')).length, 1);
    const roApprove = createExactOperatorApproval({ maxTotalOs: '5000000000', evidencePath: approvalPath, authorize: async () => true, now: () => 1750000000000 });
    await assert.rejects(
      roApprove({ method: 'sendTransaction', address: '0x' + '11'.repeat(32), content: { debit: { totalOs: '1000000000' } } }),
      (err) => err instanceof RigProfileError && err.reason === 'read_only',
    );

    // A chain read works in recovery mode, without the journal lock; write/sign/send refuse.
    const h = await makeRigTransportHarness(t, rig, node);
    h.journal.withWalletLock = async () => { throw new Error('recovery took the journal lock'); };
    assert.equal((await h.transport.observeBinding()).chainIdentity, rig.chain.genesisHash);
    await assert.rejects(
      h.transport.binding({ phase: 'bind', address: h.key.address }),
      (err) => err instanceof RigProfileError && err.reason === 'read_only',
    );
  }, quiet);

  assert.deepEqual(snapshotFolder(journalDir), journalBefore);
  assert.deepEqual(snapshotFolder(purchaseDir), purchaseBefore);
  assert.deepEqual(snapshotFolder(approvalDir), approvalBefore);
});

test('confirmationTransaction accepts bounded attrs only under a rig profile and refuses malformed, oversized, or mutated confirmations', async (t) => {
  const node = await fakeNode(t);
  const { confirmationTransaction } = await import('@kynesyslabs/dacs-client/node-wallet');
  assert.equal(typeof confirmationTransaction, 'function');

  const reference_block = 4694;
  const content = {
    type: 'native',
    from: '0x' + '11'.repeat(32),
    to: '0x' + '22'.repeat(32),
    amount: '1000000000',
    nonce: 1,
    reference_block,
    transaction_fee: { network_fee: '1000000000', rpc_fee: '1000000000', additional_fee: '0', rpc_address: null },
  };
  const signed = { content, signature: { type: 'ed25519', data: '0x' + '33'.repeat(64) }, hash: '44'.repeat(32), status: '', blockNumber: null };
  const attrs = { reference_block, total_fee: '2000000000' };
  const withAttrs = { reference_block, transaction: { ...signed, attrs } };

  // Without a profile: transaction without attrs comes back unchanged; with attrs returns null.
  assert.equal(confirmationTransaction({ transaction: signed }), signed);
  assert.equal(confirmationTransaction(withAttrs), null);

  await withRigProfile(node.options.out, async (rig) => {
    // Under a profile: valid attrs is stripped and original bytes are preserved; input is not mutated.
    const snapshot = JSON.stringify(withAttrs);
    const stripped = confirmationTransaction(withAttrs);
    assert.equal(JSON.stringify(stripped), JSON.stringify(signed));
    assert.equal(Object.hasOwn(stripped, 'attrs'), false);
    assert.equal(JSON.stringify(withAttrs), snapshot);

    // Any other extra field on transaction is refused when compared with signed bytes.
    const extraField = confirmationTransaction({ reference_block, transaction: { ...signed, attrs, extra: 1 } });
    assert.notEqual(JSON.stringify(extraField), JSON.stringify(signed));

    // Mutated amount, recipient, nonce, fee, or signature produces non-equal bytes.
    for (const mutated of [
      { ...signed, content: { ...content, amount: '2000000000' } },
      { ...signed, content: { ...content, to: '0x' + '99'.repeat(32) } },
      { ...signed, content: { ...content, nonce: 2 } },
      { ...signed, content: { ...content, transaction_fee: { ...content.transaction_fee, network_fee: '3000000000' } } },
      { ...signed, signature: { type: 'ed25519', data: '0x' + '55'.repeat(64) } },
    ]) {
      assert.notEqual(JSON.stringify(confirmationTransaction({ reference_block, transaction: { ...mutated, attrs } })), JSON.stringify(signed));
    }

    // Wrong reference_block, malformed attrs shape, fee exceeding approved fees, or oversized attrs returns null.
    assert.equal(confirmationTransaction({ reference_block: reference_block + 1, transaction: { ...signed, attrs } }), null);
    for (const badAttrs of [
      null,
      [],
      {},
      { reference_block },
      { ...attrs, extra: 'x' },
      { ...attrs, reference_block: String(reference_block) },
      { ...attrs, total_fee: 2000000000 },
      { ...attrs, total_fee: '01' },
      { ...attrs, total_fee: '-1' },
      { ...attrs, total_fee: '2000000001' },
      { ...attrs, total_fee: '9'.repeat(300) },
    ]) {
      assert.equal(confirmationTransaction({ reference_block, transaction: { ...signed, attrs: badAttrs } }), null);
    }

    // End-to-end transport confirm + broadcast accepts valid attrs under rig and never saves attrs into signedTransaction.
    const h = await makeRigTransportHarness(t, rig, node);
    const { binding } = await h.transport.binding({ phase: 'bind', address: h.key.address });
    const { leaseId } = await h.transport.binding({ phase: 'signature', address: h.key.address, binding });
    const demos = new h.FakeRigDemos();
    const signedTx = await demos.sign(h.makeTx(1), { finalContent: () => {} });
    const auth = () => {
      const identity = `ed25519:${h.key.address}`, timestamp = String(h.nextStamp());
      return { identity, timestamp, signature: h.key.signHex(sha256Hex(`${identity}:${timestamp}`)) };
    };
    const confirmed = await h.transport.rpc({ method: 'execute', params: [{ extra: 'confirmTx', data: signedTx }] }, auth());
    await h.transport.binding({ phase: 'broadcast', address: h.key.address, leaseId, hash: signedTx.hash });
    const broadcastAns = await h.transport.rpc({ method: 'execute', params: [{ extra: 'broadcastTx', data: confirmed }] }, auth());
    assert.equal(broadcastAns.result, 200);
    const saved = await h.journal.get(`devnet/native-transfer/${signedTx.hash}`);
    assert.equal(Object.hasOwn(saved.signedTransaction, 'attrs'), false);
  }, quiet);
});

test('nonce envelope accepts null and empty string extra on client write and recovery paths and refuses other extra values', async () => {
  const { rpcEnvelope, emptyOrNull } = await import('../../packages/dacs-client/src/util/node-read-envelope.mjs');
  assert.equal(rpcEnvelope({ result: 200, response: 5, require_reply: false, extra: null }, 200, emptyOrNull), true);
  assert.equal(rpcEnvelope({ result: 200, response: 5, require_reply: false, extra: '' }, 200, emptyOrNull), true);
  assert.equal(rpcEnvelope({ result: 200, response: 5, require_reply: false, extra: 'unexpected' }, 200, emptyOrNull), false);
  assert.equal(rpcEnvelope({ result: 200, response: 5, require_reply: false, extra: {} }, 200, emptyOrNull), false);
});

test('public-network owner, approval, reservation, and journal refuse use inside a rig scope', async (t) => {
  const node = await fakeNode(t);
  const { confirmationTransaction } = await import('@kynesyslabs/dacs-client/node-wallet');
  const dir = mkdtempSync(join(tmpdir(), 'dacs-cross-dir-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const pubOwner = createNodeTransportOwner({ endpoint: 'https://public-node.invalid/', transportAuthority: 'pub-node' });
  t.after(() => pubOwner.close());
  const pubAuthority = createNodeAuthorityCapability({ owner: pubOwner, claim: () => 'did:demos:agent:' + '22'.repeat(32) });
  const pubJournal = openDurableWalletJournal({ path: join(dir, 'pub.sqlite'), mode: 'create' });
  t.after(() => pubJournal.close());
  const pubKey = edKey();
  const pubReservations = createSignerReservations({
    journal: memJournal(),
    pins: { network: 'demos-testnet', chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, pinVersion: TP1_APPROVED_IDENTITY_RECORD.pinVersion },
    openApproval: async () => null,
    settleApproval: async () => {},
  });

  // Without a profile the authority capability refuses the chain-identity read before anything is sent.
  await assert.rejects(pubAuthority.authorityRpc({ method: 'nodeCall', params: [{ message: 'getChainIdentity', data: {} }] }), { code: 'readonly_only' });

  await withRigProfile(node.options.out, async () => {
    assert.throws(() => pubOwner.currentLocal(), { code: 'network_profile_mismatch' });
    await assert.rejects(pubAuthority.authorityRpc({ method: 'nodeCall', params: [{ message: 'getNetworkInfo', data: {} }] }), { code: 'network_profile_mismatch' });
    await assert.rejects(pubJournal.get('k'), { code: 'network_profile_mismatch' });
    await assert.rejects(pubJournal.put('k', { v: 1 }), { code: 'network_profile_mismatch' });
    await assert.rejects(pubReservations.current(pubKey.address), { code: 'network_profile_mismatch' });
    // Negative zero reference_block is refused by confirmationTransaction under rig.
    const tx0 = {
      content: { type: 'native', reference_block: 0, transaction_fee: { network_fee: '0', rpc_fee: '0', additional_fee: '0' } },
      signature: { type: 'ed25519', data: '0x' + '11'.repeat(64) }, hash: '22'.repeat(32), status: '', blockNumber: null,
    };
    assert.equal(confirmationTransaction({ reference_block: -0, transaction: { ...tx0, attrs: { reference_block: 0, total_fee: '0' } } }), null);
    assert.equal(confirmationTransaction({ reference_block: 0, transaction: { ...tx0, attrs: { reference_block: -0, total_fee: '0' } } }), null);
  }, quiet);
});



