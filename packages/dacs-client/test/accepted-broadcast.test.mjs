// Accepted broadcast classification in the embedded wallet provider: only a
// result-200 reply naming the exact sent transaction hash in extra.hash with
// extra.disposition === 'mempool', naming no other hash and reporting no
// failure (or carrying a verified transport writeProof) counts as
// broadcast_accepted. Every other non-4xx reply returns outcome_unknown with
// hash and nonce, no second send, leaving the chain to decide.
import { BOUND_PIN_VERSION, writingBoundary } from './helpers/transport-boundary.mjs';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { canonicalize, contentHash, logicalToStorageProgramName, sha256Hex } from '@kynesyslabs/dacs';
import { nodeTransactionAnswer } from '../../../test/helpers/node-transaction-answer.mjs';
import { createDevnetAgreementTransport } from '../src/wallet/devnet-native-transport.mjs';
import { openDurableWalletJournal } from '../src/wallet/durable-journal.mjs';
import { isDacsProof } from '../src/wallet/node-signing-inputs.mjs';
import { buildNativeTransferPayload, deriveStorageAddress } from '../src/dacs/wallet-transactions.mjs';
import { createDevnetAgreementWalletTransport, createSdkWalletSession, DEVNET_AGREEMENT_STORAGE_KIND } from '../src/public/portal/embedded-wallet/sdk-provider.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';

const OWNER = 'TEST-broadcast-owner';
const ORIGIN = 'https://wallet.test';
const PAYEE = `0x${'7'.repeat(64)}`;
const OTHER_HASH = 'f'.repeat(64);
const PINS = { network: 'testnet', chainIdentity: 'c'.repeat(64), pinVersion: BOUND_PIN_VERSION, endpoint: 'https://rpc.invalid/', transportAuthority: OWNER };
const CONTEXT = { network: PINS.network, endpoint: PINS.endpoint, transportAuthority: OWNER, connectionId: 'TEST-connection' };
const sha = (v) => createHash('sha256').update(v).digest('hex');
const ok = (response, extra = null) => ({ result: 200, response, require_reply: false, extra });
const genuineMempool = (hash) => ({
  result: 200,
  response: null,
  require_reply: false,
  extra: { confirmationBlock: 2, lastBlockNumber: 1, published: true, hash, disposition: 'mempool' },
});
const NETWORK_INFO = { forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } }, chainId: 1 };

function agreementArtifact(buyerClaim, signBuyerB64, seller) {
  const jobId = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
  const unsigned = {
    payeeBoundAgreementVersion: '1',
    derivedFromPattern: 'fixed-price',
    jobId,
    listingRef: { listingId: 'listing', version: 1, contentHash: 'a'.repeat(64) },
    parties: [{ role: 'buyer', primaryClaim: buyerClaim }, { role: 'seller', primaryClaim: seller.claim }],
    terms: {
      price: { amount: '1', currency: 'DEM' },
      rail: { railId: 'demos-native:DEM', railVersion: 1 },
      payoutBindings: [{ payeeAddress: seller.address, phaseIndex: 2, railId: 'demos-native:DEM' }],
      deadline: 1790003600000,
    },
  };
  const msg = `dacs-payee-bound-agreement:v1:${sha256Hex(canonicalize(unsigned))}`;
  return {
    ...unsigned,
    signatures: [
      { party: buyerClaim, algorithm: 'ed25519', value: signBuyerB64(msg) },
      { party: seller.claim, algorithm: 'ed25519', value: seller.signBytes(Buffer.from(msg, 'utf8')).toString('base64url') },
    ],
  };
}

async function broadcastWorld(t, broadcastReply, { inclusionWaitMs = 0 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'accepted-broadcast-'));
  const path = join(dir, 'journal.sqlite');
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const address = `0x${Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex')}`;
  const claim = `did:demos:agent:${address.slice(2)}`;
  const signText = (m) => sign(null, Buffer.from(m, 'utf8'), privateKey).toString('hex');
  const signBuyerB64 = (m) => sign(null, Buffer.from(m, 'utf8'), privateKey).toString('base64url');
  let stamp = Date.now() + 60_000;
  const sdkAuth = () => {
    const identity = `ed25519:${address}`, timestamp = String(stamp++);
    return { identity, timestamp, signature: signText(sha(`${identity}:${timestamp}`)) };
  };
  const broadcasts = [];
  const applied = new Map();
  let nonce = 0;
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body), call = body.params[0];
    let answer;
    if (body.method === 'nodeCall') {
      const { message, data } = call;
      if (message === 'getBlockByNumber') {
        answer = ok(data.blockNumber === 0
          ? { number: 0, status: 'confirmed', hash: PINS.chainIdentity, content: {} }
          : { number: data.blockNumber, status: 'confirmed', hash: 'b'.repeat(64), content: { ordered_transactions: [...applied.keys()] } });
      } else if (message === 'getAddressNonce') answer = ok(nonce);
      else if (message === 'getNetworkInfo') answer = ok(NETWORK_INFO);
      else if (message === 'getNetworkParameters') answer = ok({ networkFee: 1, rpcFee: 1, additionalFee: 0 });
      else if (message === 'getLastBlockNumber') answer = ok(1);
      else if (message === 'getTransactionStatus') answer = ok(applied.has(data.hash) ? { state: 'included', blockNumber: 2 } : { state: 'unknown' });
      else if (message === 'getTxByHash') answer = applied.has(data.hash) ? ok(nodeTransactionAnswer(applied.get(data.hash), { blockNumber: 2 })) : { result: 400, response: 'error', require_reply: false, extra: null };
      else throw new Error(`unexpected node read ${message}`);
    } else if (call.extra === 'confirmTx') {
      const tx = call.data;
      const isCreate = tx?.content?.type === 'storageProgram';
      answer = ok({
        data: { valid: true, reference_block: 1, message: 'ok', gas_operation: null, transaction: tx },
        ...(isCreate ? { signature: { type: 'ed25519', data: `0x${'ab'.repeat(64)}` }, rpc_public_key: { type: 'ed25519', data: `0x${'cd'.repeat(32)}` } } : {}),
      });
    } else {
      const tx = call.data.response.data.transaction;
      broadcasts.push(tx.hash);
      applied.set(tx.hash, structuredClone(tx));
      nonce = tx.content.nonce;
      answer = broadcastReply(tx.hash);
    }
    return new Response(JSON.stringify(answer), { headers: { 'content-type': 'application/json' } });
  };
  const journal = openDurableWalletJournal({ path, mode: 'create' });
  const transportOwner = { getContext: () => ({ ...CONTEXT }), acquireConnectionFence: () => ({ context: { ...CONTEXT }, release() {} }) };
  const transport = createDevnetAgreementTransport({
    expected: PINS, journal, fetchImpl, inclusionWaitMs, inclusionPollMs: 1, sleep: async () => {},
    boundary: writingBoundary({ owner: transportOwner, journal }), transportOwner,
  });
  const bindingRelay = async (body, headers) => {
    try { return new Response(JSON.stringify(await transport.walletBinding(body, headers))); }
    catch (error) { return Object.assign(new Response(JSON.stringify({ error: error.code ?? 'network_binding_unavailable' }), { status: 409 }), { cause: error }); }
  };
  t.after(async () => { await transport.close(); journal.close(); rmSync(dir, { recursive: true, force: true }); });

  class TestDemos {
    rpc_url = null;
    newMnemonic() { return 'TEST stand-in'; }
    async connectWallet() {}
    getAddress() { return address; }
    disconnect() {}
    async signMessage(message) { return { type: 'ed25519', data: signText(message) }; }
    async connect(url) { this.rpc_url = url; }
    async nodeCall(message, data) {
      const answer = await transport.rpc({ method: 'nodeCall', params: [{ message, data }] }, {});
      return answer?.result === 200 ? answer.response : null;
    }
    async sign(tx, { nonce: txNonce, finalContent }) {
      const c = structuredClone(tx.content);
      const edit = (type, operation, account, amount) => ({ type, operation, isRollback: false, account, txhash: '', amount });
      if (c.type === 'native') {
        Object.assign(c, {
          from: address, from_ed25519_address: address, nonce: txNonce,
          transaction_fee: { network_fee: '1000000000', rpc_fee: '1000000000', additional_fee: '0', rpc_address: null },
          gcr_edits: [edit('balance', 'remove', address, c.amount), edit('balance', 'add', c.to, c.amount), edit('balance', 'remove', address, '1000000000'), edit('nonce', 'add', address, 1)],
        });
      } else {
        const op = c.data[1];
        Object.assign(c, {
          from: address, from_ed25519_address: address, amount: '0', nonce: txNonce, reference_block: 1,
          transaction_fee: { network_fee: '1000000000', rpc_fee: '1000000000', additional_fee: '0', rpc_address: null },
          gcr_edits: [
            edit('balance', 'remove', address, '1000000000'),
            { type: 'storageProgram', target: op.storageAddress, isRollback: false, txhash: '', context: { operation: 'CREATE_STORAGE_PROGRAM', sender: address, data: { variables: op, metadata: op.metadata } } },
            edit('balance', 'remove', address, '1000000000'),
            edit('nonce', 'add', address, 1),
          ],
        });
      }
      finalContent?.(c);
      const hash = sha(JSON.stringify(c));
      return { content: c, signature: { type: 'ed25519', data: signText(hash) }, hash, status: '', blockNumber: null };
    }
    async confirm(signed) { return transport.rpc({ method: 'execute', params: [{ extra: 'confirmTx', data: signed }] }, sdkAuth()); }
    async broadcast(confirmed) { return transport.rpc({ method: 'execute', params: [{ extra: 'broadcastTx', data: confirmed }] }, sdkAuth()); }
  }

  const profile = transport.profile(ORIGIN);
  const wallet = createSdkWalletSession({
    DemosCtor: TestDemos, isDacsProof, bindingRelay, relayOrigin: ORIGIN, anchorJournal: journal,
    transactionTransport: createDevnetAgreementWalletTransport(profile, { relayOrigin: ORIGIN }),
    approve: async () => true,
  });
  await wallet.create();
  const sendNative = () => wallet.request({
    method: 'sendTransaction',
    params: [buildNativeTransferPayload({ from: address, to: PAYEE, amountOs: '1000000000', nonce: 1, timestamp: 1790000000000, encoding: 'os-string' })],
  });
  const sendCreate = () => {
    const seller = createEphemeralWallet();
    const artifact = agreementArtifact(claim, signBuyerB64, seller);
    const logicalAddress = `dacs3:agreement:${artifact.jobId}`;
    const programName = logicalToStorageProgramName(logicalAddress);
    const storageAddress = deriveStorageAddress(address, programName, 1, '');
    const envelopeHash = sha256Hex(canonicalize(artifact));
    const scopeHash = contentHash(artifact);
    const tx = {
      content: {
        type: 'storageProgram', from: address, to: storageAddress, amount: 0,
        data: ['storageProgram', {
          operation: 'CREATE_STORAGE_PROGRAM', storageAddress, programName, encoding: 'json', data: artifact,
          metadata: { logicalAddress, artifactKind: 'Agreement', contentHash: scopeHash, envelopeHash, networkBinding: transport.transportBinding },
          acl: { mode: 'public' }, salt: '', storageLocation: 'onchain',
        }],
        nonce: 1, timestamp: 1790000000000, network: PINS.network, chainIdentity: PINS.chainIdentity,
        transaction_fee: { network_fee: 0, rpc_fee: 0, additional_fee: 0, rpc_address: null },
      },
      signature: null, hash: '', status: '', blockNumber: null,
    };
    return wallet.request({
      method: 'sendTransaction',
      params: [{
        kind: DEVNET_AGREEMENT_STORAGE_KIND, profile: 'devnet-agreement', network: PINS.network, owner: claim,
        artifactKind: 'Agreement', jobId: artifact.jobId, logicalAddress, contentHash: scopeHash, envelopeHash,
        transaction: tx,
      }],
    });
  };
  const laneKey = JSON.stringify([PINS.network, PINS.chainIdentity, address]);
  return { wallet, journal, laneKey, broadcasts, sendNative, sendCreate };
}

for (const [label, reply] of [
  ['genuine mempool disposition with exact extra.hash', (hash) => genuineMempool(hash)],
  ['genuine mempool disposition with matching response.hash', (hash) => ({ ...genuineMempool(hash), response: { hash } })],
  ['genuine mempool disposition with published false', (hash) => ({ ...genuineMempool(hash), extra: { ...genuineMempool(hash).extra, published: false } })],
  ['genuine mempool disposition with confirmationBlock null', (hash) => ({ ...genuineMempool(hash), extra: { ...genuineMempool(hash).extra, confirmationBlock: null } })],
  ['genuine mempool disposition with applied waiting confirmation response message', (hash) => ({ ...genuineMempool(hash), response: { message: 'Transaction applied, waiting for confirmation' } })],
  ['genuine mempool disposition with published false, confirmationBlock null and waiting confirmation message', (hash) => ({
    result: 200,
    response: { message: 'Transaction applied, waiting for confirmation' },
    require_reply: false,
    extra: { confirmationBlock: null, lastBlockNumber: 1, published: false, hash, disposition: 'mempool' },
  })],
]) {
  test(`sdk-provider accepts broadcast reply: ${label}`, async (t) => {
    const w = await broadcastWorld(t, reply);
    const res = await w.sendNative();
    assert.equal(res.success, true, JSON.stringify(res));
    assert.equal(res.data.status, 'broadcast_accepted');
    assert.equal(res.data.hash, w.broadcasts[0]);
    assert.equal(res.data.nonce, 1);
    assert.equal(w.broadcasts.length, 1);
  });
}

for (const [label, reply] of [
  ['result 200 with response.hash only and no extra mempool fields', (hash) => ok({ hash })],
  ['result 200 with response.txHash only and no extra mempool fields', (hash) => ok({ txHash: hash })],
  ['result 200 with message only and no hash', () => ok({ message: 'accepted' })],
  ['result 200 with null response and null extra', () => ok(null)],
  ['result 200 with extra.hash naming another hash', () => genuineMempool(OTHER_HASH)],
  ['result 200 with extra.hash and non-mempool disposition', (hash) => ({ result: 200, response: null, require_reply: false, extra: { confirmationBlock: 2, lastBlockNumber: 1, published: true, hash, disposition: 'relay' } })],
  ['result 200 with extra.hash and missing disposition', (hash) => ({ result: 200, response: null, require_reply: false, extra: { confirmationBlock: 2, lastBlockNumber: 1, published: true, hash } })],
  ['result 200 with mempool extra.hash and conflicting response.hash', (hash) => ({ ...genuineMempool(hash), response: { hash: OTHER_HASH } })],
  ['result 200 with mempool extra.hash and conflicting response.txHash', (hash) => ({ ...genuineMempool(hash), response: { txHash: OTHER_HASH } })],
  ['result 200 with mempool extra.hash and conflicting extra.txHash', (hash) => ({ ...genuineMempool(hash), extra: { ...genuineMempool(hash).extra, txHash: OTHER_HASH } })],
  ['result 200 with conflicting response.hash and response.txHash', (hash) => ok({ hash, txHash: OTHER_HASH })],
  ['result 200 with response.error alongside matching hash', (hash) => ok({ hash, error: 'node rejected' })],
  ['result 200 with response.success false alongside matching hash', (hash) => ok({ hash, success: false })],
  ['result 200 with extra.error alongside mempool hash', (hash) => ({ ...genuineMempool(hash), extra: { ...genuineMempool(hash).extra, error: 'mempool full' } })],
  ['result 200 with extra.success false alongside mempool hash', (hash) => ({ ...genuineMempool(hash), extra: { ...genuineMempool(hash).extra, success: false } })],
  ['result 200 with top-level error alongside mempool hash', (hash) => ({ ...genuineMempool(hash), error: 'failed' })],
  ['result 200 with response.hash and non-mempool extra disposition', (hash) => ({ result: 200, response: { hash }, require_reply: false, extra: { disposition: 'dropped' } })],
]) {
  test(`sdk-provider treats ambiguous result-200 broadcast reply as outcome_unknown: ${label}`, async (t) => {
    const w = await broadcastWorld(t, reply);
    const res = await w.sendNative();
    assert.equal(res.success, false, JSON.stringify(res));
    assert.equal(res.error.code, 'outcome_unknown');
    assert.deepEqual(res.data, { hash: w.broadcasts[0], nonce: 1 });
    assert.equal(w.broadcasts.length, 1, 'never resends on ambiguous broadcast answer');
  });
}

for (const [label, reply] of [
  ['mempool broadcast reply with verified inclusion', (hash) => genuineMempool(hash)],
  ['result-200 reply without extra mempool fields when transport proves inclusion', () => ok(null)],
]) {
  test(`sdk-provider preserves transport writeProof on proven inclusion: ${label}`, async (t) => {
    const w = await broadcastWorld(t, reply, { inclusionWaitMs: 500 });
    const res = await w.sendNative();
    assert.equal(res.success, true, JSON.stringify(res));
    assert.equal(res.data.status, 'broadcast_accepted');
    assert.equal(res.data.hash, w.broadcasts[0]);
    assert.equal(res.data.writeProof?.disposition, 'included');
    assert.equal(res.data.writeProof?.receipt?.hash, w.broadcasts[0]);
    assert.equal(w.broadcasts.length, 1);
  });
}

test('sdk-provider storage anchor CREATE keeps broadcast-started in journal on ambiguous result-200 and blocks any second send', async (t) => {
  const w = await broadcastWorld(t, () => ok({ message: 'accepted without hash' }));
  const first = await w.sendCreate();
  assert.equal(first.success, false, JSON.stringify(first));
  assert.equal(first.error.code, 'outcome_unknown');
  assert.deepEqual(first.data, { hash: w.broadcasts[0], nonce: 1 });
  assert.equal(w.broadcasts.length, 1);

  const kept = await w.journal.get(w.laneKey);
  assert.equal(kept.stage, 'broadcast-started');
  assert.equal(kept.hash, w.broadcasts[0]);

  const second = await w.sendCreate();
  assert.equal(second.success, false);
  assert.equal(second.error.code, 'outcome_unknown');
  assert.equal(w.broadcasts.length, 1, 'lane remains held without any second broadcast');
});

for (const [label, send, rowKey] of [
  ['a payment', (w) => w.sendNative(), (w) => `devnet/native-wallet/${w.laneKey}`],
  ['a storage CREATE', (w) => w.sendCreate(), (w) => w.laneKey],
]) {
  test(`sdk-provider holds the wallet lane after a result-200 broadcast reply with response.hash only, and sends nothing again: ${label}`, async (t) => {
    const w = await broadcastWorld(t, (hash) => ok({ hash }));
    const first = await send(w);
    assert.equal(first.success, false, JSON.stringify(first));
    assert.equal(first.error.code, 'outcome_unknown');
    assert.deepEqual(first.data, { hash: w.broadcasts[0], nonce: 1 });

    const kept = await w.journal.get(rowKey(w));
    assert.equal(['observed', 'failed'].includes(kept.stage), false, 'the write is not finished');
    assert.equal(kept.hash, w.broadcasts[0]);

    for (const again of [w.sendNative, w.sendCreate]) {
      const second = await again();
      assert.equal(second.success, false, JSON.stringify(second));
      assert.equal(second.error.code, 'outcome_unknown');
    }
    assert.deepEqual(w.broadcasts, [kept.hash], 'one broadcast');
    assert.deepEqual(await w.journal.get(rowKey(w)), kept, 'the kept row is unchanged');
  });
}
