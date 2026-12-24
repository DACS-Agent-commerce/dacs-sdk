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
import { nodeBroadcastAnswer, nodeTransactionAnswer } from '../../../test/helpers/node-transaction-answer.mjs';
import { classifyStorageWriteSubmission } from '../src/devnet-demo/storage-write-recovery.mjs';
import { createDevnetAgreementTransport } from '../src/wallet/devnet-native-transport.mjs';
import { openDurableWalletJournal } from '../src/wallet/durable-journal.mjs';
import { isDacsProof } from '../src/wallet/node-signing-inputs.mjs';
import { broadcastTaken } from '../src/wallet/payload-helpers.mjs';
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
  // The transport's lane and intent rows of the write that was sent first.
  const transportRows = async () => [await journal.get(`devnet/native-wallet/${laneKey}`), await journal.get(`devnet/native-transfer/${broadcasts[0]}`)];
  return { wallet, journal, laneKey, broadcasts, transportRows, sendNative, sendCreate };
}

// Answers of real nodes. RECORDED: a node gave it. SOURCE: src/libs/network/endpointExecution.ts of node builds e6af8f4, 7b2059527 and
// b4f11efe2. Each is [name, answer to a broadcast of `hash`, what the wallet reports, what the storage submission is saved as].
const TAKEN = ['broadcast_accepted', 'accepted'], UNKNOWN = ['outcome_unknown', 'unknown'];
const NODE_ANSWERS = [
  ['a taken write that was published (SOURCE)', nodeBroadcastAnswer, ...TAKEN],
  ['a taken write that was not published (RECORDED: published, hash and disposition)', (hash) => ({ ...nodeBroadcastAnswer(hash), extra: { ...nodeBroadcastAnswer(hash).extra, published: false } }), ...TAKEN],
  ['a taken write without a confirmation block (SOURCE)', (hash) => ({ ...nodeBroadcastAnswer(hash), extra: { ...nodeBroadcastAnswer(hash).extra, confirmationBlock: null } }), ...TAKEN],
  ['a taken write whose handler put its own result into the response (SOURCE)', (hash) => ({ ...nodeBroadcastAnswer(hash), response: { message: 'Transaction applied, waiting for confirmation' } }), ...TAKEN],
  // TEST: the same answer with one part that contradicts it.
  ['another hash in the response (TEST)', (hash) => ({ ...nodeBroadcastAnswer(hash), response: { hash: OTHER_HASH } }), ...UNKNOWN],
  ['an error in the response (TEST)', (hash) => ({ ...nodeBroadcastAnswer(hash), response: { hash, error: 'TEST' } }), ...UNKNOWN],
  ['a response without success (TEST)', (hash) => ({ ...nodeBroadcastAnswer(hash), response: { hash, success: false } }), ...UNKNOWN],
  ['no disposition (TEST)', (hash) => ({ ...nodeBroadcastAnswer(hash), extra: { confirmationBlock: 102, lastBlockNumber: 100, published: true, hash } }), ...UNKNOWN],
  ['another disposition (TEST)', (hash) => ({ ...nodeBroadcastAnswer(hash), extra: { ...nodeBroadcastAnswer(hash).extra, disposition: 'relay' } }), ...UNKNOWN],
  ['no hash in extra (TEST)', (hash) => ({ ...nodeBroadcastAnswer(hash), response: { hash }, extra: { confirmationBlock: 102, lastBlockNumber: 100, published: true, disposition: 'mempool' } }), ...UNKNOWN],
  // test/substrate/fixtures/demos-node-replies/write-lifecycle/pending.json
  ['an applied write without a hash, of an older build (RECORDED)', () => ({ result: 200, response: { message: 'Transaction applied, waiting for confirmation' } }), ...UNKNOWN],
  ['an applied write without a hash, of an older build, in a full envelope', () => ok({ message: 'Transaction applied, waiting for confirmation' }), ...UNKNOWN],
  ['a refusal by the pool (SOURCE)', () => ok({ message: 'Failed to add transaction to mempool' }, { error: 'TEST pool refusal' }), ...UNKNOWN],
  ['the refusal of a node that is no validator (SOURCE)', () => ({ result: 400, require_reply: false, extra: { error: 'NOT_A_VALIDATOR' },
    response: { message: 'This node is not a staked validator and does not accept transactions; submit to a validator RPC' } }), 'broadcast_rejected', 'refused-not-validator'],
  // The answers to a status, a transaction and a network read name no taken write either.
  ['an inclusion status of an older build (RECORDED)', () => ok({ state: 'included', blockNumber: 7 }, ''), ...UNKNOWN],
  ['an inclusion status (RECORDED)', () => ok({ state: 'included', blockNumber: 17216, resultCommittedInBlock: 17217, checkedThroughBlock: 23009 }, ''), ...UNKNOWN],
  ['an inclusion status before the next block (RECORDED)', () => ok({ state: 'included', blockNumber: 17216, resultCommittedInBlock: null, checkedThroughBlock: 17216 }, ''), ...UNKNOWN],
  ['a pending status (SOURCE)', () => ok({ state: 'pending' }, ''), ...UNKNOWN],
  ['an unknown status of an older build (RECORDED)', () => ok({ state: 'unknown' }, ''), ...UNKNOWN],
  ['an unknown status (RECORDED)', () => ({ result: 404, response: { state: 'unknown', checkedThroughBlock: 23009 }, require_reply: false, extra: { reason: 'not_found' } }), 'broadcast_rejected', 'unknown'],
  ['an included transaction (RECORDED)', (hash) => ok({ content: {}, signature: {}, ed25519_signature: null, hash, status: 'confirmed', blockNumber: 17216, attrs: {} }), ...UNKNOWN],
  ['the network information (RECORDED)', () => ok({ forks: { osDenomination: { activationHeight: 0, activated: true, currentHeight: 23009 }, signatureDomain: { activationHeight: 0, activated: true, currentHeight: 23009 } }, chainId: 1337 }), ...UNKNOWN],
];
for (const [label, answer, status, submission] of NODE_ANSWERS) {
  test(`the wallet, the transport and the storage submission read a node's answer the same way: ${label}`, async (t) => {
    for (const send of ['sendNative', 'sendCreate']) {
      const w = await broadcastWorld(t, answer), sent = await w[send](), [hash] = w.broadcasts;
      assert.deepEqual([sent.data.hash, sent.success ? sent.data.status : sent.error.code], [hash, status], send);
      const saved = [status === 'broadcast_accepted' ? 'broadcast-accepted' : 'broadcast-answered', send === 'sendCreate' ? submission : undefined];
      for (const row of await w.transportRows()) assert.deepEqual([row.stage, row.storageWriteSubmission], saved, send);
      assert.equal(classifyStorageWriteSubmission(answer(hash), hash), submission);
      assert.equal(broadcastTaken(answer(hash), hash), status === 'broadcast_accepted');
      assert.equal((await w[send]()).success, false, 'the next write is refused');
      assert.deepEqual(w.broadcasts, [hash], 'one broadcast');
    }
  });
}

test('a taken write is a result-200 answer that names the sent hash as taken into the pool, no other hash and no failure', () => {
  const hash = 'a'.repeat(64), taken = nodeBroadcastAnswer(hash), extra = (changes) => ({ ...taken, extra: { ...taken.extra, ...changes } });
  const without = (part, key) => Object.fromEntries(Object.entries(part).filter(([name]) => name !== key));
  assert.equal(broadcastTaken(taken, hash), true);
  assert.equal(broadcastTaken(extra({ confirmationBlock: 0, lastBlockNumber: 0, published: false }), hash), true);
  // Nothing else is required: neither the other members nor their values decide.
  for (const [label, answer] of [
    ...['response', 'require_reply'].map((key) => [`no ${key}`, without(taken, key)]),
    ...['confirmationBlock', 'lastBlockNumber', 'published'].map((key) => [`no extra.${key}`, { ...taken, extra: without(taken.extra, key) }]),
    ...[null, '2', -1, 1.5].flatMap((value) => [[`confirmationBlock ${value}`, extra({ confirmationBlock: value })], [`lastBlockNumber ${value}`, extra({ lastBlockNumber: value })]]),
    ...[null, 1, 'true'].map((value) => [`published ${value}`, extra({ published: value })]),
    ['a reply asked for', { ...taken, require_reply: true }], ['the members of the transport', { ...taken, referenceBlock: 1, writeProof: { disposition: 'pending' } }],
    ['the sent hash in every hash field', { ...extra({ txHash: hash }), response: { hash, txHash: hash } }], ['a message in the response', { ...taken, response: { message: 'TEST' } }],
    ['a text as the response', { ...taken, response: 'TEST' }], ['a response with success', { ...taken, response: { success: true } }],
  ]) assert.equal(broadcastTaken(answer, hash), true, label);
  for (const [label, answer] of [
    ...['result', 'extra'].map((key) => [`no ${key}`, without(taken, key)]),
    ...['hash', 'disposition'].map((key) => [`no extra.${key}`, { ...taken, extra: without(taken.extra, key) }]),
    ['another hash', extra({ hash: OTHER_HASH })], ['the hash in capitals', extra({ hash: hash.toUpperCase() })], ['a txHash beside the hash', extra({ txHash: OTHER_HASH })],
    ['another disposition', extra({ disposition: 'relay' })], ['an error beside the hash', extra({ error: 'TEST' })],
    ['another result', { ...taken, result: 202 }], ['a text as the result', { ...taken, result: '200' }], ['an error beside the envelope', { ...taken, error: 'TEST' }],
    ['a response with another hash', { ...taken, response: { hash: OTHER_HASH } }], ['a response with another txHash', { ...taken, response: { hash, txHash: OTHER_HASH } }],
    ['an error in the response', { ...taken, response: { hash, error: 'TEST' } }],
    ['a response without success', { ...taken, response: { success: false } }], ['the hash in the response alone', ok({ hash })],
    ['a relay without a hash', ok({ message: 'Transaction relayed to validators' }, { confirmationBlock: 1 })],
    ['no answer', null], ['a text', 'accepted'], ['a list', [taken]],
  ]) assert.equal(broadcastTaken(answer, hash), false, label);
  for (const other of [undefined, null, '', OTHER_HASH]) assert.equal(broadcastTaken(taken, other), false, String(other));
  assert.equal(broadcastTaken(extra({ hash: undefined }), undefined), false, 'no hash on either side');
});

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

for (const [label, send, rowKey, submission] of [
  ['a payment', (w) => w.sendNative(), (w) => `devnet/native-wallet/${w.laneKey}`, undefined],
  ['a storage CREATE', (w) => w.sendCreate(), (w) => w.laneKey, 'unknown'],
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
    for (const row of await w.transportRows()) assert.deepEqual([row.stage, row.storageWriteSubmission], ['broadcast-answered', submission]);

    for (const again of [w.sendNative, w.sendCreate]) {
      const second = await again();
      assert.equal(second.success, false, JSON.stringify(second));
      assert.equal(second.error.code, 'outcome_unknown');
    }
    assert.deepEqual(w.broadcasts, [kept.hash], 'one broadcast');
    assert.deepEqual(await w.journal.get(rowKey(w)), kept, 'the kept row is unchanged');
  });
}
