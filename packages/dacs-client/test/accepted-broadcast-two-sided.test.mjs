// Accepted broadcast classification in the embedded wallet provider: only a
// result-200 reply naming the exact sent transaction hash in extra.hash with
// extra.disposition === 'mempool', naming no other hash and reporting no
// failure (or carrying a verified transport writeProof) counts as
// broadcast_accepted. Every other non-4xx reply returns outcome_unknown with
// hash and nonce, no second send, leaving the chain to decide.
import { timeForPayment } from './helpers/payment-time.mjs';
import { BOUND_PIN_VERSION, writingBoundary } from './helpers/transport-boundary.mjs';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { canonicalize, contentHash, logicalToStorageProgramName, sha256Hex } from '@kynesyslabs/dacs';
import { nodeBroadcastAnswer, nodeTransactionAnswer } from '../../../test/helpers/node-transaction-answer.mjs';

import { signatureCommitmentAnchor } from '../src/dacs/commit-on-signature.mjs';
import { onCreateAuthorized, createDevnetAgreementTransport } from '../src/wallet/devnet-native-transport.mjs';
import { openDurableWalletJournal } from '../src/wallet/durable-journal.mjs';
import { isDacsProof } from '../src/wallet/node-signing-inputs.mjs';

import { buildNativeTransferPayload, deriveStorageAddress } from '../src/dacs/wallet-transactions.mjs';
import { createDevnetAgreementWalletTransport, createSdkWalletSession, DEVNET_AGREEMENT_STORAGE_KIND } from '../src/public/portal/embedded-wallet/sdk-provider.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';

const OWNER = 'TEST-broadcast-owner';
const ORIGIN = 'https://wallet.test';
const PAYEE = `0x${'7'.repeat(64)}`;

const PINS = { network: 'testnet', chainIdentity: 'c'.repeat(64), pinVersion: BOUND_PIN_VERSION, endpoint: 'https://rpc.invalid/', transportAuthority: OWNER };
const CONTEXT = { network: PINS.network, endpoint: PINS.endpoint, transportAuthority: OWNER, connectionId: 'TEST-connection' };
const sha = (v) => createHash('sha256').update(v).digest('hex');
const ok = (response, extra = null) => ({ result: 200, response, require_reply: false, extra });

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

async function broadcastWorld(t, broadcastReply, { inclusionWaitMs = 0, cut = null } = {}) {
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
  const calls = [];
  let nonce = 0;
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body), call = body.params[0];
    calls.push(call.extra ?? call.message);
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
  let journal = openDurableWalletJournal({ path, mode: 'create' });
  const transportOwner = { getContext: () => ({ ...CONTEXT }), acquireConnectionFence: () => ({ context: { ...CONTEXT }, release() {} }) };
  function openTransport(stop) {
    const boundary = writingBoundary({ owner: transportOwner, journal });
    const pause = async () => { throw new Error('TEST stop'); };
    const interrupted = stop === 'before' ? { ...boundary, async signPass(...args) { await boundary.signPass(...args); return pause(); } }
      : stop === 'after' ? { ...boundary, dispatchPass: pause } : boundary;
    return createDevnetAgreementTransport({
      expected: PINS, journal, fetchImpl, inclusionWaitMs, inclusionPollMs: 1, sleep: async () => {},
      boundary: interrupted, transportOwner,
    });
  }
  let transport = openTransport(cut);
  async function restartAndSend() {
    await transport.close();
    journal.close();
    journal = openDurableWalletJournal({ path, mode: 'open' });
    transport = openTransport();
    const rows = (await journal.entries()).filter(([key, row]) => key.startsWith('eb/') && row.state === 'signed');
    assert.equal(rows.length, 1);
    const bytes = Buffer.from(rows[0][1].bytes, 'base64').toString();
    const signed = JSON.parse(bytes);
    const { binding } = await transport.binding({ phase: 'bind', address });
    const { leaseId } = await transport.binding({ phase: 'signature', address, binding });
    try {
      const confirmed = await transport.rpc({ method: 'execute', params: [{ extra: 'confirmTx', data: signed }] }, sdkAuth());
      await transport.binding({ phase: 'broadcast', address, leaseId, hash: signed.hash });
      await transport.rpc({ method: 'execute', params: [{ extra: 'broadcastTx', data: confirmed }] }, sdkAuth());
    } finally { await transport.binding({ phase: 'release', address, leaseId }); }
    return bytes;
  }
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
      calls.push('sign');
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
  const nativeRequest = {
    method: 'sendTransaction',
    params: [buildNativeTransferPayload({ from: address, to: PAYEE, amountOs: '1000000000', nonce: 1, timestamp: 1790000000000, encoding: 'os-string' })],
  };
  await timeForPayment(journal, nativeRequest.params[0]);
  const sendNative = () => wallet.request(nativeRequest);
  const sendCreate = (wrap = anchor => anchor) => {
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
    const anchorAgreement = () => wallet.request({
      method: 'sendTransaction',
      params: [{
        kind: DEVNET_AGREEMENT_STORAGE_KIND, profile: 'devnet-agreement', network: PINS.network, owner: claim,
        artifactKind: 'Agreement', jobId: artifact.jobId, logicalAddress, contentHash: scopeHash, envelopeHash,
        transaction: tx,
      }],
    });
    return wrap({ anchorAgreement }).anchorAgreement({ writer: claim, artifact, agreementHash: scopeHash });
  };
  const laneKey = JSON.stringify([PINS.network, PINS.chainIdentity, address]);
  // The transport's lane and intent rows of the write that was sent first.
  const transportRows = async () => [await journal.get(`devnet/native-wallet/${laneKey}`), await journal.get(`devnet/native-transfer/${broadcasts[0]}`)];
  return { wallet, journal, laneKey, broadcasts, transportRows, sendNative, sendCreate, applied, calls, transport, restartAndSend };
}

// Answers of real nodes. RECORDED: a node gave it. SOURCE: src/libs/network/endpointExecution.ts of node builds e6af8f4, 7b2059527 and
// b4f11efe2. Each is [name, answer to a broadcast of `hash`, what the wallet reports, what the storage submission is saved as].

test('Agreement confirmation and broadcast keep the same signed bytes and order in every notification mode', async t => {
  let baseline;
  for (const mode of ['off', 'refused', 'lost', 'slow', 'answer lost']) await t.test(mode, async child => {
    const w = await broadcastWorld(child, nodeBroadcastAnswer);
    const registered = [], seen = [], authorized = [], slow = Promise.withResolvers();
    const signedRows = async () => (await w.journal.entries()).filter(([key, row]) => key.startsWith('eb/') && row.state === 'signed')
      .map(([, row]) => Buffer.from(row.bytes, 'base64').toString());
    let retained;
    const seller = { commitOnSignature(jobId, agreement, tx) {
      seen.push(JSON.stringify(tx));
      tx.hash = 'changed';
      if (mode === 'slow') return slow.promise;
      if (mode === 'answer lost') return Promise.reject(new Error('TEST answer'));
      throw new Error('TEST refusal');
    } };
    try {
      const result = await w.sendCreate(anchor => signatureCommitmentAnchor({ ...anchor, onCreateAuthorized(input, notify) {
        registered.push(input);
        return onCreateAuthorized(w.transport, input, tx => {
          retained = signedRows();
          authorized.push(JSON.stringify(tx));
          if (mode === 'lost') throw new Error('TEST hook');
          return notify(tx);
        });
      } }, seller, mode !== 'off'));
      assert.equal(result.success, true, JSON.stringify(result));
      assert.deepEqual(w.calls.filter(name => ['sign', 'confirmTx', 'broadcastTx'].includes(name)), ['sign', 'confirmTx', 'broadcastTx']);
      assert.deepEqual(w.broadcasts, [result.data.hash]);
      const exact = [JSON.stringify(w.applied.get(result.data.hash))];
      // Confirmation and broadcast each retain the same signed transaction.
      assert.deepEqual(await signedRows(), [...exact, ...exact]);
      assert.equal(registered.length, mode === 'off' ? 0 : 1);
      assert.deepEqual(authorized, mode === 'off' ? [] : exact);
      assert.deepEqual(seen, ['off', 'lost'].includes(mode) ? [] : exact);
      if (mode !== 'off') assert.deepEqual(await retained, exact);
      else baseline = w.calls;
      assert.deepEqual(w.calls, baseline);
    } finally { slow.resolve(); }
  });
});

for (const cut of ['before', 'after']) test(`a restart ${cut} Agreement notification sends the single retained CREATE`, async t => {
  const w = await broadcastWorld(t, nodeBroadcastAnswer, { cut }), notifications = [];
  const seller = { commitOnSignature(jobId, agreement, tx) { notifications.push(JSON.stringify(tx)); } };
  const stopped = await w.sendCreate(anchor => signatureCommitmentAnchor({ ...anchor,
    onCreateAuthorized: (input, notify) => onCreateAuthorized(w.transport, input, notify) }, seller, true));
  assert.equal(stopped.success, false);
  assert.deepEqual(w.broadcasts, []);
  assert.equal(w.calls.includes('confirmTx'), false);
  assert.equal(notifications.length, cut === 'before' ? 0 : 1);
  const bytes = await w.restartAndSend();
  assert.deepEqual(notifications, cut === 'before' ? [] : [bytes]);
  assert.deepEqual(w.calls.filter(name => ['sign', 'confirmTx', 'broadcastTx'].includes(name)), ['sign', 'confirmTx', 'broadcastTx']);
  assert.deepEqual(w.broadcasts, [JSON.parse(bytes).hash]);
  assert.equal(JSON.stringify(w.applied.get(w.broadcasts[0])), bytes);
});
