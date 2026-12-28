// Wallets sign transactions only when the node reports forks.osDenomination.activated === true
// and every signed amount, fee and balance edit is canonical decimal OS text.
// Runs in-process with real Ed25519 keys against scripted TEST doubles. No network or funds.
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
import { createDevnetAgreementWalletTransport, createSdkWalletSession, DEVNET_AGREEMENT_STORAGE_KIND, EmbeddedWalletError, projectPaidWrite } from '../src/public/portal/embedded-wallet/sdk-provider.mjs';
import { createPaidApproval } from '../src/wallet/paid-approval.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';

const OWNER = 'TEST-os-denom-owner';
const ORIGIN = 'https://wallet.test';
const PAYEE = `0x${'7'.repeat(64)}`;
const PINS = { network: 'testnet', chainIdentity: 'c'.repeat(64), pinVersion: BOUND_PIN_VERSION, endpoint: 'https://rpc.invalid/', transportAuthority: OWNER };
const CONTEXT = { network: PINS.network, endpoint: PINS.endpoint, transportAuthority: OWNER, connectionId: 'TEST-connection' };
const sha = (v) => createHash('sha256').update(v).digest('hex');
const ok = (response, extra = null) => ({ result: 200, response, require_reply: false, extra });
const mempoolAccepted = (hash) => ({ result: 200, response: null, require_reply: false, extra: { confirmationBlock: 2, lastBlockNumber: 1, published: true, hash, disposition: 'mempool' } });
const activeInfo = () => ({ forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } }, chainId: 1 });
const preForkInfo = () => ({ forks: { osDenomination: { activated: false }, signatureDomain: { activated: false } }, chainId: 1 });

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

async function denomWorld(t, { networkInfoReply = () => ok(activeInfo()), onApprove = null, mutateSignedContent = null, dropBroadcast = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'os-denom-'));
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
  const counts = { approve: 0, innerSign: 0, confirm: 0, broadcast: 0 };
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
      else if (message === 'getNetworkInfo') {
        const reply = await networkInfoReply();
        if (reply instanceof Error) throw reply;
        answer = reply;
      } else if (message === 'getNetworkParameters') answer = ok({ networkFee: 1, rpcFee: 1, additionalFee: 0 });
      else if (message === 'getLastBlockNumber') answer = ok(1);
      else if (message === 'getTransactionStatus') answer = ok(applied.has(data.hash) ? { state: 'included', blockNumber: 1 } : { state: 'unknown' });
      else if (message === 'getTxByHash') answer = applied.has(data.hash) ? ok(nodeTransactionAnswer(applied.get(data.hash), { blockNumber: 1 })) : { result: 400, response: 'error', require_reply: false, extra: null };
      else throw new Error(`unexpected node read ${message}`);
    } else if (call.extra === 'confirmTx') {
      counts.confirm++;
      const tx = call.data;
      const isCreate = tx?.content?.type === 'storageProgram';
      answer = ok({
        data: { valid: true, reference_block: 1, message: 'ok', gas_operation: null, transaction: tx },
        ...(isCreate ? { signature: { type: 'ed25519', data: `0x${'ab'.repeat(64)}` }, rpc_public_key: { type: 'ed25519', data: `0x${'cd'.repeat(32)}` } } : {}),
      });
    } else {
      counts.broadcast++;
      const tx = call.data.response.data.transaction;
      applied.set(tx.hash, structuredClone(tx));
      nonce = tx.content.nonce;
      if (dropBroadcast) throw new TypeError('TEST broadcast answer dropped');
      answer = mempoolAccepted(tx.hash);
    }
    return new Response(JSON.stringify(answer), { headers: { 'content-type': 'application/json' } });
  };
  const journal = openDurableWalletJournal({ path, mode: 'create' });
  const transportOwner = { getContext: () => ({ ...CONTEXT }), acquireConnectionFence: () => ({ context: { ...CONTEXT }, release() {} }) };
  const transport = createDevnetAgreementTransport({
    expected: PINS, journal, fetchImpl, inclusionWaitMs: 0, inclusionPollMs: 1, sleep: async () => {},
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
      return answer?.result === 200 ? answer.response : answer;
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
      mutateSignedContent?.(c);
      // finalContent runs right before the key signature.
      finalContent?.(c);
      counts.innerSign++;
      const hash = sha(JSON.stringify(c));
      return { content: c, signature: { type: 'ed25519', data: signText(hash) }, hash, status: '', blockNumber: null };
    }
    async confirm(signed) { return transport.rpc({ method: 'execute', params: [{ extra: 'confirmTx', data: signed }] }, sdkAuth()); }
    async broadcast(confirmed) {
      try { return await transport.rpc({ method: 'execute', params: [{ extra: 'broadcastTx', data: confirmed }] }, sdkAuth()); }
      catch (error) { return { result: 500, response: error }; }
    }
  }

  const profile = transport.profile(ORIGIN);
  const transactionTransport = createDevnetAgreementWalletTransport(profile, { relayOrigin: ORIGIN });
  const wallet = createSdkWalletSession({
    DemosCtor: TestDemos, isDacsProof, bindingRelay, relayOrigin: ORIGIN, anchorJournal: journal,
    transactionTransport,
    approve: async (request) => { counts.approve++; await onApprove?.(request); return true; },
  });
  await wallet.create();
  const nativeRequest = (txNonce = nonce + 1) => ({
    method: 'sendTransaction',
    params: [buildNativeTransferPayload({ from: address, to: PAYEE, amountOs: '1000000000', nonce: txNonce, timestamp: 1790000000000, encoding: 'os-string' })],
  });
  const createRequest = (txNonce = nonce + 1) => {
    const seller = createEphemeralWallet();
    const artifact = agreementArtifact(claim, signBuyerB64, seller);
    const logicalAddress = `dacs3:agreement:${artifact.jobId}`;
    const programName = logicalToStorageProgramName(logicalAddress);
    const storageAddress = deriveStorageAddress(address, programName, txNonce, '');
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
        nonce: txNonce, timestamp: 1790000000000, network: PINS.network, chainIdentity: PINS.chainIdentity,
        transaction_fee: { network_fee: 0, rpc_fee: 0, additional_fee: 0, rpc_address: null },
      },
      signature: null, hash: '', status: '', blockNumber: null,
    };
    return {
      method: 'sendTransaction',
      params: [{
        kind: DEVNET_AGREEMENT_STORAGE_KIND, profile: 'devnet-agreement', network: PINS.network, owner: claim,
        artifactKind: 'Agreement', jobId: artifact.jobId, logicalAddress, contentHash: scopeHash, envelopeHash,
        transaction: tx,
      }],
    };
  };
  return {
    wallet, transport, journal, transactionTransport, address, counts,
    nativeRequest, createRequest,
    sendNative: (n) => wallet.request(nativeRequest(n)),
    sendCreate: (n) => wallet.request(createRequest(n)),
    readNative: (hash) => wallet.request({ method: 'readNativeTransfer', params: [{ hash }] }),
  };
}

test('shared os-denomination module enforces active text denomination and canonical OS signed content', async () => {
  const mod = await import('../src/dacs/os-denomination.mjs');
  assert.equal(mod.OS_DENOMINATION_REQUIRED, 'os_denomination_required');
  assert.equal(mod.isOsDenominationActive(activeInfo()), true);
  assert.equal(mod.isOsDenominationActive(preForkInfo()), false);
  for (const bad of [null, undefined, {}, { forks: {} }, { forks: { osDenomination: {} } }, { forks: { osDenomination: { activated: 'true' } } }, preForkInfo()]) {
    assert.throws(() => mod.assertOsDenominationActive(bad), { code: 'os_denomination_required' });
  }
  const cause = new Error('TEST-timeout');
  await assert.rejects(() => mod.requireOsDenominationActive(async () => { throw cause; }), (err) => err.code === 'os_denomination_required' && err.cause === cause);
  const goodContent = {
    amount: '1000000000',
    transaction_fee: { network_fee: '1000000000', rpc_fee: '0', additional_fee: '0', rpc_address: null },
    gcr_edits: [{ type: 'balance', operation: 'remove', amount: '1000000000' }, { type: 'nonce', operation: 'add', amount: 1 }],
  };
  assert.equal(mod.hasCanonicalOsSignedContent(goodContent), true);
  for (const mutated of [
    { ...goodContent, amount: 1 },
    { ...goodContent, amount: '01' },
    { ...goodContent, transaction_fee: { ...goodContent.transaction_fee, network_fee: 1 } },
    { ...goodContent, transaction_fee: { ...goodContent.transaction_fee, rpc_fee: 0 } },
    { ...goodContent, transaction_fee: { ...goodContent.transaction_fee, additional_fee: 0 } },
    { ...goodContent, gcr_edits: [{ type: 'balance', operation: 'remove', amount: 1 }, { type: 'nonce', operation: 'add', amount: 1 }] },
  ]) {
    assert.equal(mod.hasCanonicalOsSignedContent(mutated), false, JSON.stringify(mutated));
    assert.throws(() => mod.assertCanonicalOsSignedContent(mutated), { code: 'os_denomination_required' });
  }
});

const REFUSAL_CASES = [
  ['not active (false)', () => ok(preForkInfo())],
  ['missing osDenomination field', () => ok({ forks: { signatureDomain: { activated: false } }, chainId: 1 })],
  ['malformed osDenomination.activated', () => ok({ forks: { osDenomination: { activated: 'true' }, signatureDomain: { activated: false } }, chainId: 1 })],
  ['node error reply', () => ({ result: 500, response: 'TEST-node-error', require_reply: false, extra: null })],
  ['network error', () => new Error('TEST-network-error')],
  ['timeout error', () => Object.assign(new Error('TEST-timed-out'), { kind: 'timeout' })],
];

for (const [label, reply] of REFUSAL_CASES) {
  test(`sdk-provider native send refuses ${label} with os_denomination_required, 0 signatures and no hold; retry works once active`, async (t) => {
    let mode = reply;
    const w = await denomWorld(t, { networkInfoReply: () => mode() });
    const refused = await w.sendNative(1);
    assert.equal(refused.success, false, JSON.stringify(refused));
    assert.equal(refused.error.code, 'os_denomination_required');
    assert.equal(w.counts.innerSign, 0, '0 signatures on refusal');
    assert.equal(w.counts.approve, 0, 'no approval consumed on early refusal');
    assert.equal(w.counts.broadcast, 0);

    mode = () => ok(activeInfo());
    const retried = await w.sendNative(1);
    assert.equal(retried.success, true, JSON.stringify(retried));
    assert.equal(w.counts.innerSign, 1);
    assert.equal(w.counts.broadcast, 1);
  });

  test(`sdk-provider storage anchor CREATE refuses ${label} with os_denomination_required, 0 signatures and no hold; retry works once active`, async (t) => {
    let mode = reply;
    const w = await denomWorld(t, { networkInfoReply: () => mode() });
    const refused = await w.sendCreate(1);
    assert.equal(refused.success, false, JSON.stringify(refused));
    assert.equal(refused.error.code, 'os_denomination_required');
    assert.equal(w.counts.innerSign, 0, '0 signatures on refusal');
    assert.equal(w.counts.approve, 0, 'no approval consumed on early refusal');
    assert.equal(w.counts.broadcast, 0);

    mode = () => ok(activeInfo());
    const retried = await w.sendCreate(1);
    assert.equal(retried.success, true, JSON.stringify(retried));
    assert.equal(w.counts.innerSign, 1);
    assert.equal(w.counts.broadcast, 1);
  });
}

test('sdk-provider refuses with os_denomination_required and 0 signatures when denomination flips between approval and signing', async (t) => {
  let info = activeInfo(), flipOnce = true;
  const nativeW = await denomWorld(t, { networkInfoReply: () => ok(info), onApprove: () => { if (flipOnce) { flipOnce = false; info = preForkInfo(); } } });
  const rNative = await nativeW.sendNative(1);
  assert.equal(rNative.success, false, JSON.stringify(rNative));
  assert.equal(rNative.error.code, 'os_denomination_required');
  assert.equal(nativeW.counts.innerSign, 0);
  assert.equal(nativeW.counts.broadcast, 0);

  info = activeInfo();
  const retried = await nativeW.sendNative(1);
  assert.equal(retried.success, true, JSON.stringify(retried));
  assert.equal(nativeW.counts.innerSign, 1);

  let createInfo = activeInfo();
  const createW = await denomWorld(t, { networkInfoReply: () => ok(createInfo), onApprove: () => { createInfo = preForkInfo(); } });
  const rCreate = await createW.sendCreate(1);
  assert.equal(rCreate.success, false, JSON.stringify(rCreate));
  assert.equal(rCreate.error.code, 'os_denomination_required');
  assert.equal(createW.counts.innerSign, 0);
  assert.equal(createW.counts.broadcast, 0);
});

for (const [label, mutate] of [
  ['numeric amount', (c) => { c.amount = 1; }],
  ['numeric network_fee', (c) => { c.transaction_fee.network_fee = 1; }],
  ['numeric rpc_fee', (c) => { c.transaction_fee.rpc_fee = 1; }],
  ['numeric additional_fee', (c) => { c.transaction_fee.additional_fee = 0; }],
  ['numeric balance edit', (c) => { c.gcr_edits[0].amount = 1; }],
]) {
  test(`sdk-provider finalContent check right at key signature refuses ${label} with os_denomination_required and 0 signatures`, async (t) => {
    const w = await denomWorld(t, { mutateSignedContent: mutate });
    const res = await w.sendNative(1);
    assert.equal(res.success, false, JSON.stringify(res));
    assert.equal(res.error.code, 'os_denomination_required');
    assert.equal(w.counts.innerSign, 0, 'refused synchronously before the inner key signature');
    assert.equal(w.counts.broadcast, 0);
  });
}

test('paid-approval preparePaidWrite refuses pre-fork, missing, malformed, error and timeout with os_denomination_required', async (t) => {
  for (const [label, reply] of REFUSAL_CASES) {
    const w = await denomWorld(t, { networkInfoReply: reply });
    const approval = createPaidApproval({
      session: w.wallet, transport: w.transport, transactionTransport: w.transactionTransport,
      relayOrigin: ORIGIN, feeCeilingOs: '50000000000', clock: { now: Date.now }, journal: w.journal, projectPaidWrite, EmbeddedWalletError,
    });
    const view = approval.viewFor(w.journal, (req) => w.wallet.request(req));
    await assert.rejects(
      view.preparePaidWrite(w.nativeRequest(1), { feeCeilingOs: '50000000000' }),
      { code: 'os_denomination_required' },
      label,
    );
    assert.equal(w.counts.innerSign, 0);
  }
});

test('already signed and paid transfer is read back when node later reports osDenomination inactive, with 0 new signatures', async (t) => {
  let info = activeInfo();
  const w = await denomWorld(t, { networkInfoReply: () => ok(info) });
  const sent = await w.sendNative(1);
  assert.equal(sent.success, true, JSON.stringify(sent));
  assert.equal(w.counts.innerSign, 1);
  assert.equal(w.counts.broadcast, 1);

  // Node now reports osDenomination inactive: reading back the paid transaction must still work with 0 new signatures.
  info = preForkInfo();
  const readback = await w.readNative(sent.data.hash);
  assert.equal(readback.success, true, JSON.stringify(readback));
  assert.equal(readback.data.disposition, 'included');
  assert.equal(readback.data.receipt.hash, sent.data.hash);
  assert.equal(w.counts.innerSign, 1, '0 new signatures on readback');
  assert.equal(w.counts.broadcast, 1, '0 new broadcasts on readback');
});

test('pending sent transfer stays outcome_unknown rather than os_denomination_required when node later reports inactive, with 0 new signatures', async (t) => {
  let info = activeInfo();
  const w = await denomWorld(t, { networkInfoReply: () => ok(info), dropBroadcast: true });
  const first = await w.sendNative(1);
  assert.equal(first.success, false);
  assert.equal(first.error.code, 'outcome_unknown');
  assert.equal(w.counts.innerSign, 1);
  assert.equal(w.counts.broadcast, 1);

  // Node now reports inactive: another send attempt must report outcome_unknown (lane held), never triggering a new signature.
  info = preForkInfo();
  const second = await w.sendNative(1);
  assert.equal(second.success, false);
  assert.equal(second.error.code, 'outcome_unknown');
  assert.equal(w.counts.innerSign, 1, '0 new signatures');
  assert.equal(w.counts.broadcast, 1, '0 new broadcasts');
});
