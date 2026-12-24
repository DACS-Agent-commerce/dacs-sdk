// Transaction signature domain verification in the embedded wallet provider,
// commit-on-signature, seller-session-lifecycle and the shared domain module.
// Runs in-process against scripted TEST doubles with real Ed25519 keys. No network or funds.
import { BOUND_PIN_VERSION, writingBoundary } from './helpers/transport-boundary.mjs';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { canonicalize, contentHash, demosSignedTransactionProofHash, logicalToStorageProgramName, sha256Hex } from '@kynesyslabs/dacs';
import { createDevnetAgreementTransport } from '../src/wallet/devnet-native-transport.mjs';
import { openDurableWalletJournal } from '../src/wallet/durable-journal.mjs';
import { isDacsProof } from '../src/wallet/node-signing-inputs.mjs';
import { buildNativeTransferPayload, deriveStorageAddress } from '../src/dacs/wallet-transactions.mjs';
import { createDevnetAgreementWalletTransport, createSdkWalletSession, DEVNET_AGREEMENT_STORAGE_KIND } from '../src/public/portal/embedded-wallet/sdk-provider.mjs';
import { verifyAgreementCreateAuthorization } from '../src/dacs/commit-on-signature.mjs';
import { retainedAnswerProblem, replacementAnswerProblem } from '../src/dacs/seller-session-lifecycle.mjs';
import { SUPPORTED_PIPELINE } from '../src/dacs/purchase-protocol.mjs';
import * as sigDomain from '../src/dacs/transaction-signature-domain.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';
import { boundTerms, FIXTURE_LISTING, retainedAnswerFixture } from './helpers/retained-answer-fixture.mjs';

const OWNER = 'TEST-sig-domain-owner';
const ORIGIN = 'https://wallet.test';
const PAYEE = `0x${'7'.repeat(64)}`;
const PINS = { network: 'testnet', chainIdentity: 'c'.repeat(64), pinVersion: BOUND_PIN_VERSION, endpoint: 'https://rpc.invalid/', transportAuthority: OWNER };
const CONTEXT = { network: PINS.network, endpoint: PINS.endpoint, transportAuthority: OWNER, connectionId: 'TEST-connection' };
const sha = (v) => createHash('sha256').update(v).digest('hex');
const ok = (response, extra = null) => ({ result: 200, response, require_reply: false, extra });
const mempoolAccepted = (hash) => ({ result: 200, response: null, require_reply: false, extra: { confirmationBlock: 2, lastBlockNumber: 1, published: true, hash, disposition: 'mempool' } });
const domainMessage = (chainId, hash) => (chainId === null ? hash : `demos-tx:v1:${chainId}:${hash}`);
const activeInfo = (chainId = 7) => ({ forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight: 0 } }, chainId });
const inactiveInfo = () => ({ forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } } });

function createAgreementArtifact(buyerClaim, signBuyerB64, seller) {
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
  const sellerSig = seller.signBytes(Buffer.from(msg, 'utf8')).toString('base64url');
  return {
    ...unsigned,
    signatures: [
      { party: buyerClaim, algorithm: 'ed25519', value: signBuyerB64(msg) },
      { party: seller.claim, algorithm: 'ed25519', value: sellerSig },
    ],
  };
}

// Scripted wallet world over the real Agreement transport and embedded wallet session.
// `networkInfoFn` returns the getNetworkInfo response payload for each nodeCall.
// `signWithChainId` controls what message TestDemos signs: null -> bare hash, number -> demos-tx:v1:<id>:<hash>.
async function walletWorld(t, { networkInfoFn = () => inactiveInfo(), signWithChainId = () => null, onApprove = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sig-form-'));
  const path = join(dir, 'journal.sqlite');
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const address = `0x${Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex')}`;
  const claim = `did:demos:agent:${address.slice(2)}`;
  const signText = (m) => sign(null, Buffer.from(m, 'utf8'), privateKey).toString('hex');
  let stamp = Date.now() + 60_000;
  const sdkAuth = () => {
    const identity = `ed25519:${address}`, timestamp = String(stamp++);
    return { identity, timestamp, signature: signText(sha(`${identity}:${timestamp}`)) };
  };
  const counts = { sign: 0, confirm: 0, broadcast: 0, getNetworkInfo: 0 };
  let nonce = 0;
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body), call = body.params[0];
    let answer;
    if (body.method === 'nodeCall') {
      const { message } = call;
      if (message === 'getBlockByNumber') answer = ok({ number: 0, status: 'confirmed', hash: PINS.chainIdentity, content: {} });
      else if (message === 'getAddressNonce') answer = ok(nonce);
      else if (message === 'getNetworkInfo') { counts.getNetworkInfo++; answer = ok(networkInfoFn(counts)); }
      else if (message === 'getNetworkParameters') answer = ok({ networkFee: 1, rpcFee: 1, additionalFee: 0 });
      else if (message === 'getLastBlockNumber') answer = ok(1);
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
      nonce = tx.content.nonce;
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
      return answer?.result === 200 ? answer.response : null;
    }
    async sign(tx, { nonce: txNonce, finalContent }) {
      counts.sign++;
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
      const msg = domainMessage(signWithChainId(), hash);
      return { content: c, signature: { type: 'ed25519', data: signText(msg) }, hash, status: '', blockNumber: null };
    }
    async confirm(signed) { return transport.rpc({ method: 'execute', params: [{ extra: 'confirmTx', data: signed }] }, sdkAuth()); }
    async broadcast(confirmed) { return transport.rpc({ method: 'execute', params: [{ extra: 'broadcastTx', data: confirmed }] }, sdkAuth()); }
  }

  const profile = transport.profile(ORIGIN);
  const wallet = createSdkWalletSession({
    DemosCtor: TestDemos, isDacsProof, bindingRelay, relayOrigin: ORIGIN, anchorJournal: journal,
    transactionTransport: createDevnetAgreementWalletTransport(profile, { relayOrigin: ORIGIN }),
    approve: async (request) => (await onApprove?.(request)) !== false,
  });
  await wallet.create();
  const sendNative = (txNonce = nonce + 1) => wallet.request({
    method: 'sendTransaction',
    params: [buildNativeTransferPayload({ from: address, to: PAYEE, amountOs: '1000000000', nonce: txNonce, timestamp: 1790000000000, encoding: 'os-string' })],
  });
  const signBuyerB64 = (m) => sign(null, Buffer.from(m, 'utf8'), privateKey).toString('base64url');
  const sendCreate = (txNonce = nonce + 1) => {
    const seller = createEphemeralWallet();
    const artifact = createAgreementArtifact(claim, signBuyerB64, seller);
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
    return wallet.request({
      method: 'sendTransaction',
      params: [{
        kind: DEVNET_AGREEMENT_STORAGE_KIND, profile: 'devnet-agreement', network: PINS.network, owner: claim,
        artifactKind: 'Agreement', jobId: artifact.jobId, logicalAddress, contentHash: scopeHash, envelopeHash,
        transaction: tx,
      }],
    });
  };
  return { wallet, transport, journal, address, claim, counts, sendNative, sendCreate };
}

test('sdk-provider native send succeeds on active signature-domain network with chain-bound signature and refuses bare hash', async (t) => {
  const active = await walletWorld(t, { networkInfoFn: () => activeInfo(7), signWithChainId: () => 7 });
  const okRes = await active.sendNative();
  assert.equal(okRes.success, true, JSON.stringify(okRes));
  assert.equal(active.counts.broadcast, 1);

  const bare = await walletWorld(t, { networkInfoFn: () => activeInfo(7), signWithChainId: () => null });
  const badRes = await bare.sendNative();
  assert.equal(badRes.success, false);
  assert.equal(badRes.error.code, 'payload_mismatch');
  assert.equal(bare.counts.broadcast, 0);
});

test('sdk-provider native send succeeds on inactive signature-domain network without chainId and refuses chain-bound signature', async (t) => {
  const inactive = await walletWorld(t, { networkInfoFn: () => inactiveInfo(), signWithChainId: () => null });
  const okRes = await inactive.sendNative();
  assert.equal(okRes.success, true, JSON.stringify(okRes));
  assert.equal(inactive.counts.broadcast, 1);

  const bound = await walletWorld(t, { networkInfoFn: () => inactiveInfo(), signWithChainId: () => 7 });
  const badRes = await bound.sendNative();
  assert.equal(badRes.success, false);
  assert.equal(badRes.error.code, 'payload_mismatch');
  assert.equal(bound.counts.broadcast, 0);
});

test('sdk-provider native send refuses when signature domain changes between approval and signing', async (t) => {
  let info = inactiveInfo();
  const w = await walletWorld(t, { networkInfoFn: () => info, signWithChainId: () => null, onApprove: () => { info = activeInfo(7); } });
  const res = await w.sendNative();
  assert.equal(res.success, false, JSON.stringify(res));
  assert.equal(res.error.code, 'payload_mismatch');
  assert.equal(w.counts.sign, 0, 'nothing signed when signature domain changed during approval');
  assert.equal(w.counts.broadcast, 0);
});

test('sdk-provider native send refuses when signature domain changes between confirmation and sending', async (t) => {
  let info = inactiveInfo();
  const w = await walletWorld(t, {
    networkInfoFn: (counts) => (counts.confirm > 0 ? activeInfo(7) : info),
    signWithChainId: () => null,
  });
  const res = await w.sendNative();
  assert.equal(res.success, false, JSON.stringify(res));
  assert.equal(w.counts.broadcast, 0, 'nothing broadcast when signature domain changed before sending');
});

// The transport reads the inactive answer at the first confirmation and keeps it; the domain becomes active right after it.
for (const [label, send] of [['native payment', 'sendNative'], ['storage anchor CREATE', 'sendCreate']]) {
  test(`a ${label} signed in the active form within a minute of the transport's inactive answer is signed once and its bytes are sent once`, async (t) => {
    let info = inactiveInfo();
    const w = await walletWorld(t, { networkInfoFn: (counts) => { if (counts.confirm > 0) info = activeInfo(7); return info; }, signWithChainId: () => (info.forks.signatureDomain.activated ? 7 : null) });
    assert.equal((await w[send]()).success, false, 'the first write is not broadcast');
    assert.deepEqual([w.counts.sign, w.counts.confirm, w.counts.broadcast], [1, 1, 0]);
    const sent = await w[send]();
    assert.equal(sent.success, true, JSON.stringify(sent));
    assert.deepEqual([w.counts.sign, w.counts.confirm, w.counts.broadcast], [2, 2, 1], 'one signature, one confirmation and one broadcast for the second write');
  });

  test(`a ${label} whose network read fails after its signature says that the signed transaction was not broadcast`, async (t) => {
    const w = await walletWorld(t, { networkInfoFn: (counts) => (counts.confirm > 0 ? null : inactiveInfo()) });
    const res = await w[send]();
    assert.equal(res.success, false, JSON.stringify(res));
    assert.equal(res.error.code, 'upstream_unavailable');
    assert.match(res.error.message, /did not answer getNetworkInfo; the signed transaction was not broadcast$/);
    assert.deepEqual([w.counts.sign, w.counts.confirm, w.counts.broadcast], [1, 1, 0]);
  });
}

for (const [label, badInfo] of [
  ['missing chainId', { forks: { osDenomination: { activated: true }, signatureDomain: { activated: true } } }],
  ['text chainId', activeInfo('7')],
  ['negative chainId', activeInfo(-1)],
  ['missing signatureDomain', { forks: { osDenomination: { activated: true } }, chainId: 7 }],
  ['non-boolean signatureDomain.activated', { forks: { osDenomination: { activated: true }, signatureDomain: { activated: 'true' } }, chainId: 7 }],
]) {
  test(`sdk-provider native send refuses active or malformed signature domain: ${label}`, async (t) => {
    const w = await walletWorld(t, { networkInfoFn: () => badInfo, signWithChainId: () => 7 });
    const res = await w.sendNative();
    assert.equal(res.success, false, JSON.stringify(res));
    assert.equal(w.counts.sign, 0);
    assert.equal(w.counts.broadcast, 0);
  });
}

test('sdk-provider never reverts from active signature domain back to bare hash while the session lives', async (t) => {
  let info = activeInfo(7), approve = false, asked = 0;
  const w = await walletWorld(t, { networkInfoFn: () => info, signWithChainId: () => (info.forks.signatureDomain.activated ? 7 : null), onApprove: () => { asked++; return approve; } });
  // A declined write leaves nothing pending, so only the active form this session has seen can refuse the next one.
  for (const send of ['sendNative', 'sendCreate']) {
    info = activeInfo(7);
    approve = false;
    assert.equal((await w[send](1)).error.code, 'user_rejected');
    info = inactiveInfo();
    approve = true;
    const before = asked, reverted = await w[send](1);
    assert.equal(reverted.success, false, JSON.stringify(reverted));
    assert.equal(reverted.error.code, 'upstream_unavailable');
    assert.match(reverted.error.message, /did not report a usable signature domain; nothing was signed/);
    assert.deepEqual([asked - before, w.counts.sign, w.counts.broadcast], [0, 0, 0], `${send}: no approval, signature or broadcast`);
  }
  info = activeInfo(7);
  const first = await w.sendNative(1);
  assert.equal(first.success, true, JSON.stringify(first));
  // Flip the node answer back to inactive and try a second transaction on the same transport/session.
  info = inactiveInfo();
  const second = await w.sendNative(2);
  assert.equal(second.success, false, JSON.stringify(second));
  assert.equal(w.counts.sign, 1, 'no second signature after active domain regressed to inactive');
  assert.equal(w.counts.broadcast, 1);
});

test('sdk-provider storage anchor CREATE succeeds on active signature-domain network with chain-bound signature and refuses bare hash', async (t) => {
  const active = await walletWorld(t, { networkInfoFn: () => activeInfo(7), signWithChainId: () => 7 });
  const okRes = await active.sendCreate();
  assert.equal(okRes.success, true, JSON.stringify(okRes));
  assert.equal(active.counts.broadcast, 1);

  const bare = await walletWorld(t, { networkInfoFn: () => activeInfo(7), signWithChainId: () => null });
  const badRes = await bare.sendCreate();
  assert.equal(badRes.success, false);
  assert.equal(badRes.error.code, 'payload_mismatch');
  assert.equal(bare.counts.broadcast, 0);
});

test('sdk-provider storage anchor CREATE refuses when signature domain changes between approval and signing or before sending', async (t) => {
  let info = inactiveInfo();
  const w1 = await walletWorld(t, { networkInfoFn: () => info, signWithChainId: () => null, onApprove: () => { info = activeInfo(7); } });
  const r1 = await w1.sendCreate();
  assert.equal(r1.success, false, JSON.stringify(r1));
  assert.equal(r1.error.code, 'payload_mismatch');
  assert.equal(w1.counts.sign, 0);
  assert.equal(w1.counts.broadcast, 0);

  const w2 = await walletWorld(t, {
    networkInfoFn: (counts) => (counts.confirm > 0 ? activeInfo(7) : inactiveInfo()),
    signWithChainId: () => null,
  });
  const r2 = await w2.sendCreate();
  assert.equal(r2.success, false, JSON.stringify(r2));
  assert.equal(w2.counts.broadcast, 0);
});

test('sdk-provider storage anchor CREATE refuses missing, text or negative chainId when active', async (t) => {
  for (const badInfo of [
    { forks: { osDenomination: { activated: true }, signatureDomain: { activated: true } } },
    activeInfo('7'),
    activeInfo(-1),
  ]) {
    const w = await walletWorld(t, { networkInfoFn: () => badInfo, signWithChainId: () => 7 });
    const res = await w.sendCreate();
    assert.equal(res.success, false, JSON.stringify(res));
    assert.equal(w.counts.sign, 0);
    assert.equal(w.counts.broadcast, 0);
  }
});

test('shared transaction-signature-domain enforces fork flags, chainId bounds and monotonic latch', () => {
  assert.equal(typeof sigDomain.signatureDomainFromNetworkInfo, 'function', 'exports signatureDomainFromNetworkInfo');
  const active = sigDomain.signatureDomainFromNetworkInfo(activeInfo(7));
  const inactive = sigDomain.signatureDomainFromNetworkInfo(inactiveInfo());
  const hash = 'a'.repeat(64);
  assert.equal(sigDomain.transactionSignatureMessage(active, hash), `demos-tx:v1:7:${hash}`);
  assert.equal(sigDomain.transactionSignatureMessage(inactive, hash), hash);
  assert.equal(sigDomain.transactionSignatureMessage(sigDomain.signatureDomainFromNetworkInfo(activeInfo(0)), hash), `demos-tx:v1:0:${hash}`);
  for (const bad of [
    null, {}, { forks: {} },
    { forks: { osDenomination: { activated: 'true' }, signatureDomain: { activated: false } } },
    { forks: { osDenomination: { activated: true } } },
    { forks: { osDenomination: { activated: true }, signatureDomain: { activated: true } } },
    activeInfo('7'), activeInfo(-1), activeInfo(1.5), activeInfo(2 ** 53),
  ]) {
    assert.throws(() => sigDomain.signatureDomainFromNetworkInfo(bad), { code: 'signature_domain_malformed' }, JSON.stringify(bad));
  }
  const latch = sigDomain.createSignatureDomainLatch();
  assert.equal(latch.observe(inactiveInfo()).activated, false);
  assert.equal(latch.observe(activeInfo(7)).chainId, 7);
  assert.throws(() => latch.observe(inactiveInfo()), { code: 'signature_domain_malformed' });
  assert.throws(() => latch.observe(activeInfo(8)), { code: 'signature_domain_malformed' });
});

test('client commit-on-signature verifies active chain-bound and inactive bare-hash authorizations exclusively', () => {
  const buyer = createEphemeralWallet(), seller = createEphemeralWallet();
  const agreement = createAgreementArtifact(buyer.claim, (m) => Buffer.from(buyer.signHex(m), 'hex').toString('base64url'), seller);
  const logicalAddress = `dacs3:agreement:${agreement.jobId}`;
  const programName = logicalToStorageProgramName(logicalAddress);
  const storageAddress = deriveStorageAddress(buyer.address, programName, 1, '');
  const content = {
    type: 'storageProgram', from: buyer.address, from_ed25519_address: buyer.address, to: storageAddress, nonce: 1, amount: '0',
    data: ['storageProgram', {
      operation: 'CREATE_STORAGE_PROGRAM', programName, storageAddress, salt: '', encoding: 'json', storageLocation: 'onchain',
      acl: { mode: 'public' }, data: agreement,
      metadata: { logicalAddress, artifactKind: 'Agreement', contentHash: contentHash(agreement), envelopeHash: sha256Hex(canonicalize(agreement)) },
    }],
  };
  const hash = sha256Hex(JSON.stringify(content));
  const bareSigned = { hash, content, signature: { type: 'ed25519', data: buyer.signHex(hash) } };
  const activeSigned = { hash, content, signature: { type: 'ed25519', data: buyer.signHex(`demos-tx:v1:7:${hash}`) } };

  const active = sigDomain.signatureDomainFromNetworkInfo(activeInfo(7));
  const inactive = sigDomain.signatureDomainFromNetworkInfo(inactiveInfo());
  assert.doesNotThrow(() => verifyAgreementCreateAuthorization(activeSigned, agreement, logicalAddress, buyer.claim, { domain: active }));
  assert.throws(() => verifyAgreementCreateAuthorization(bareSigned, agreement, logicalAddress, buyer.claim, { domain: active }));
  assert.doesNotThrow(() => verifyAgreementCreateAuthorization(bareSigned, agreement, logicalAddress, buyer.claim, { domain: inactive }));
  assert.throws(() => verifyAgreementCreateAuthorization(activeSigned, agreement, logicalAddress, buyer.claim, { domain: inactive }));
  assert.throws(() => verifyAgreementCreateAuthorization(activeSigned, agreement, logicalAddress, buyer.claim, { domain: { activated: true, chainId: 7 } }));
  assert.throws(() => verifyAgreementCreateAuthorization(activeSigned, agreement, logicalAddress, buyer.claim, { signatureChainId: 7 }), TypeError);
});

test('seller-session-lifecycle retainedAnswerProblem verifies active chain-bound and inactive bare-hash projections exclusively', () => {
  const buyer = createEphemeralWallet(), seller = createEphemeralWallet(), jobId = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
  const baseFields = retainedAnswerFixture({ buyer, seller, jobId });
  const listing = {
    listingId: 'listing', listingVersion: 1, offering: { deliverable: { kind: 'storage-program' } },
    pricing: { kind: 'fixed', price: { amount: '1', currency: 'DEM' } },
    pipeline: SUPPORTED_PIPELINE.map((kind) => (kind === 'pay-dem' ? { kind, parameters: { rail: 'demos-native:DEM' } } : { kind })),
  };
  const opFor = (signedProjection) => {
    const fields = { ...structuredClone(baseFields), listing };
    fields.sellerAnswer.signedProjection = signedProjection;
    // Re-bind the receipt proof hash to the signed projection.
    const proof = JSON.parse(Buffer.from(fields.paymentEvidence.anchorReceipt.evidence.value, 'base64url').toString('utf8'));
    proof.signedTransactionHash = demosSignedTransactionProofHash(signedProjection);
    fields.paymentEvidence.anchorReceipt.evidence.value = Buffer.from(canonicalize(proof), 'utf8').toString('base64url');
    return {
      status: 'settled_verified',
      terms: { ...boundTerms({ seller }), listing: FIXTURE_LISTING, buyer: { wallet: buyer.address }, protocol: { jobId } },
      state: { protocol: fields },
    };
  };

  const bareProjection = baseFields.sellerAnswer.signedProjection;
  const activeProjection = { ...structuredClone(bareProjection), signature: { type: 'ed25519', data: seller.signHex(`demos-tx:v1:7:${bareProjection.hash}`) } };
  const bareOp = opFor(bareProjection);
  const activeOp = opFor(activeProjection);

  const active = sigDomain.signatureDomainFromNetworkInfo(activeInfo(7));
  const inactive = sigDomain.signatureDomainFromNetworkInfo(inactiveInfo());
  assert.equal(retainedAnswerProblem(activeOp, { domain: active }), null);
  assert.match(retainedAnswerProblem(bareOp, { domain: active }) ?? '', /lacks the seller's authorization/);
  assert.equal(retainedAnswerProblem(bareOp, { domain: inactive }), null);
  assert.match(retainedAnswerProblem(activeOp, { domain: inactive }) ?? '', /lacks the seller's authorization/);
  assert.equal(replacementAnswerProblem(activeOp, activeOp.state.protocol, { domain: active }), null);
  assert.throws(() => retainedAnswerProblem(activeOp, { signatureChainId: 7 }), TypeError);
});
