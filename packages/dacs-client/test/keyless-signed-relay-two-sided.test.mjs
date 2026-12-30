import { setPaymentTime } from '../src/wallet/payment-time.mjs';
// The keyless signed relay: a held SDK transport that confirms and broadcasts a buyer wallet's own signed TP-1 payment
// or claimed Agreement CREATE with no buyer key on the server. The real relay, transport, effect boundary and durable
// journal run in this process against a scripted TEST node, and the buyer wallet is a test key pair. No network, chain or funds.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { bindTp1Profile, TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { api, ok, world, setPurchaseAdmission, T0 } from './helpers/tp1-node-fixture.mjs';
import { createAuthorityFixture } from './fixtures/tp1-authority-reader.mjs';
const { JOURNAL_METHODS } = await import('../src/wallet/keystore-wallet-opener.mjs');
const { nativePayloadDigest } = await import('../src/wallet/payload-helpers.mjs');
const { buildNativeTransferPayload, deriveStorageAddress } = await import('../src/dacs/wallet-transactions.mjs');
const { createEffectHistory } = await import('../src/wallet/effect-history.mjs');
const { nativeWalletLaneKey } = await import('../src/wallet/devnet-native-transport.mjs');
const { passContext, runInPassContext } = await import('../src/wallet/pass-context.mjs');

const CEILING = '50000000000';
const AMOUNT_OS = '2500000000';
// Three signed fees summing to 2.3 DEM.
const SIGNED_FEE = Object.freeze({ network_fee: '1000000000', rpc_fee: '1000000000', additional_fee: '300000000', rpc_address: null });
const FEE_SUM_OS = '2300000000';
const PAYEE = '0x' + '7'.repeat(64);
const REFUSED = 'keyless_relay_write_refused';
const OWNER_MEMBERS = ['currentLocal', 'getContext', 'acquireConnectionFence', 'fetchImpl'];
const RELAY_MEMBERS = ['binding', 'close', 'rpc', 'walletBinding'];
const JSON_TYPE = { 'content-type': 'application/json' };

const sha = value => createHash('sha256').update(value).digest('hex');
const isCode = code => error => error.code === code;
const isTypeError = code => error => error instanceof TypeError && error.message === code;
const allow = () => ({ currentAuthorization: () => true });
const execute = (extra, data) => ({ method: 'execute', params: [{ extra, data }] });
const nodeCall = (message, data = {}) => ({ method: 'nodeCall', params: [{ message, data }] });
const settles = promise => Promise.race([promise.then(() => true, () => true), new Promise(resolve => setImmediate(() => resolve(false)))]);
const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
// The confirm and broadcast requests the node received.
const posted = (w, extra) => w.node.calls.filter(row => row.body?.params?.[0]?.extra === extra).length;
const posts = w => [posted(w, 'confirmTx'), posted(w, 'broadcastTx')];
const journalRows = async w => JSON.stringify(await w.journal().entries());

// A buyer wallet outside the server: its own ed25519 key signs its transactions and its RPC authentication.
function buyerWallet() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const address = '0x' + Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex');
  const signText = message => sign(null, Buffer.from(message, 'utf8'), privateKey).toString('hex');
  let stamp = Date.now();
  return {
    address,
    headers() { const identity = `ed25519:${address}`, timestamp = String(stamp++); return { identity, timestamp, signature: signText(sha(`${identity}:${timestamp}`)) }; },
    // The wallet's signature over the content's hash, or over `signedOver(hash)` for a test that signs other text.
    signed(content, { signedOver = hash => hash } = {}) {
      const hash = sha(JSON.stringify(content));
      return { content, signature: { type: 'ed25519', data: signText(signedOver(hash)) }, hash, status: '', blockNumber: null };
    },
    transferContent(nonce, { amountOs = AMOUNT_OS, fee = SIGNED_FEE, from = address } = {}) {
      const { content } = buildNativeTransferPayload({ from, to: PAYEE, amountOs, nonce, timestamp: T0, encoding: 'os-string' });
      return { ...content, from_ed25519_address: from, transaction_fee: structuredClone(fee) };
    },
  };
}

// The transfer a wallet names in its signature-phase request for `content`.
const declared = async content => ({ nonce: content.nonce, to: content.to, amountOs: content.data[1].args[1], payloadDigest: await nativePayloadDigest(content) });

// An Agreement CREATE of `wallet` at `nonce`, on the pins of the keyed session's transport (the relay's own pins).
function agreementCreate(w, wallet, nonce, { artifactKind = 'Agreement', network, networkBinding = w.session.wallet.getWriteProfile().transportBinding } = {}) {
  const jobId = '01M5YKPJG0248H248H248H248H', logicalAddress = 'dacs3:agreement:' + jobId, programName = logicalAddress.replace(/:/g, '%3A');
  const storageAddress = deriveStorageAddress(wallet.address, programName, nonce, ''), contentHash = sha(`TEST-agreement-${nonce}`);
  const operation = { operation: 'CREATE_STORAGE_PROGRAM', programName, storageAddress, salt: '', encoding: 'json', storageLocation: 'onchain', acl: { mode: 'public' },
    data: { jobId, terms: { price: { currency: 'DEM', amount: '1' } } }, metadata: { logicalAddress, contentHash, envelopeHash: contentHash, artifactKind, networkBinding } };
  return { type: 'storageProgram', from: wallet.address, to: storageAddress, amount: 0, data: ['storageProgram', operation], nonce, timestamp: T0,
    transaction_fee: { ...SIGNED_FEE }, network: network ?? networkBinding.network, chainIdentity: networkBinding.chainIdentity };
}

// A journal that forwards each of its six methods, with `hooks[name]` (when set) run first.
function hookedJournal(w, hooks = {}) {
  return Object.fromEntries(JOURNAL_METHODS.map(name => [name, async (...args) => { await hooks[name]?.(...args); return w.journal()[name](...args); }]));
}

// The owner's and journal's members, each logging its name before it runs, so a test can assert none was called.
function watched(w) {
  const calls = { owner: [], journal: [] };
  const spy = (target, names, log) => Object.fromEntries(names.map(name => [name, (...args) => { log.push(name); return target()[name](...args); }]));
  return { calls, owner: spy(() => w.owner, OWNER_MEMBERS, calls.owner), journal: spy(() => w.journal(), JOURNAL_METHODS, calls.journal) };
}

// A gate a hook awaits once armed: `reached` resolves when the hook runs, `release()` lets it go on.
function oneShotGate() {
  let release, reached;
  const gate = { armed: false, reached: new Promise(resolve => { reached = resolve; }), held: new Promise(resolve => { release = resolve; }) };
  gate.release = () => release();
  gate.pass = async () => { if (!gate.armed) return; gate.armed = false; reached(); await gate.held; };
  return gate;
}

async function relayWorld(t) {
  const w = await world(t);
  const wallet = buyerWallet(), state = { stop: () => false };
  const options = (extra = {}) => ({ admission: w.admission, owner: w.owner, journal: w.journal(), stopped: () => state.stop(), feeCeilingOs: CEILING, ...extra });
  const open = async (extra) => {
    const { nativeTransport } = await api.createKeylessSignedRelayTransport(options(extra));
    t.after(() => nativeTransport.close());
    return nativeTransport;
  };
  // A nonce no earlier transfer of this test used and the scripted node has not consumed, so each transfer has bytes of its own.
  let used = 0;
  const nonce = () => { used = Math.max(used, w.node.nonce) + 1; return used; };
  return { w, wallet, state, options, open, nonce };
}

// The buyer wallet's requests through one relay, as the plugin relays them.
function walletFlow(relay, wallet) {
  const { address } = wallet;
  const flow = {
    bind: async () => (await relay.walletBinding({ phase: 'bind', address }, wallet.headers())).binding,
    lease: async (transfer) => relay.walletBinding({ phase: 'signature', address, binding: await flow.bind(), ...(transfer ? { transfer } : {}) }, wallet.headers()),
    confirm: (tx, relayAuth = allow()) => relay.rpc(execute('confirmTx', tx), wallet.headers(), relayAuth),
    claim: (leaseId, hash) => relay.walletBinding({ phase: 'broadcast', address, leaseId, hash }, wallet.headers()),
    broadcast: (confirmation, relayAuth = allow()) => relay.rpc(execute('broadcastTx', confirmation), wallet.headers(), relayAuth),
    release: leaseId => relay.walletBinding({ phase: 'release', address, leaseId }, wallet.headers()),
    readback: hash => relay.binding({ phase: 'readback', address, hash }),
    // The wallet's whole send: lease, confirmation, broadcast claim, broadcast, then the readback that finishes the lane.
    async send(tx, transfer) {
      const lease = await flow.lease(transfer), confirmation = await flow.confirm(tx);
      await flow.claim(lease.leaseId, tx.hash);
      const answer = await flow.broadcast(confirmation);
      await flow.release(lease.leaseId);
      const read = await flow.readback(tx.hash);
      return { lease, confirmation, answer, read };
    },
  };
  return flow;
}

const laneOf = (w, address) => nativeWalletLaneKey({ network: TP1_APPROVED_IDENTITY_RECORD.network, chainIdentity: w.admission.binding.profile.chainIdentity }, address);
const historyStates = async (w, wallet, tx) => (await createEffectHistory({ journal: w.journal() }).read({ lane: laneOf(w, wallet.address), artifactHash: sha(JSON.stringify(tx)) })).map(record => record.state);

test("a keyless relay accepts only the buyer wallet's signed payment and claimed Agreement CREATE", async t => {
  const { w, wallet, open, nonce } = await relayWorld(t);
  const relay = await open(), flow = walletFlow(relay, wallet);
  const content = wallet.transferContent(nonce()), transfer = await declared(content);
  setPaymentTime(w.journal(), wallet.address, transfer.payloadDigest, () => 30_000);
  const payment = await flow.send(wallet.signed(content), transfer);
  assert.equal(payment.answer.result, 200);
  assert.deepEqual(posts(w), [1, 1]);
  const create = await flow.send(wallet.signed(agreementCreate(w, wallet, nonce())));
  assert.equal(create.answer.result, 200);
  assert.deepEqual(posts(w), [2, 2]);

  // Each row alters one signed input of a transaction the wallet would otherwise send; the inner refuses it before its confirmation.
  const other = buyerWallet(), otherFlow = walletFlow(relay, other);
  const rows = [
    ['sender', otherFlow, () => wallet.signed(other.transferContent(nonce()))],
    ['hash', flow, () => ({ ...wallet.signed(wallet.transferContent(nonce())), hash: sha('TEST-other-content') })],
    ['signature', flow, () => wallet.signed(wallet.transferContent(nonce()), { signedOver: () => 'TEST-other-text' })],
    ['network', flow, () => wallet.signed(agreementCreate(w, wallet, nonce(), { network: 'TEST-other-network' }))],
    ['seller artifact', flow, () => wallet.signed(agreementCreate(w, wallet, nonce(), { artifactKind: 'Listing' }))],
    ['create claim', flow, () => wallet.signed(agreementCreate(w, wallet, nonce(), { networkBinding: { ...w.session.wallet.getWriteProfile().transportBinding, bindingId: 'TEST-other-binding' } }))],
  ];
  for (const [name, rowFlow, build] of rows) {
    const lease = await rowFlow.lease();
    await assert.rejects(rowFlow.confirm(build()), isCode('native_only'), name);
    assert.deepEqual(posts(w), [2, 2], `${name}: no confirmation and no broadcast`);
    await rowFlow.release(lease.leaseId);
  }

  // Altered confirmation bytes, and a node fee view other than the signed fees, arise after the one confirmation: no broadcast.
  const altered = wallet.signed(wallet.transferContent(nonce())), lease = await flow.lease(), confirmation = await flow.confirm(altered);
  await flow.claim(lease.leaseId, altered.hash);
  await assert.rejects(flow.broadcast({ ...confirmation, extra: 'TEST-altered' }), isCode('native_confirmation_required'));
  assert.deepEqual(posts(w), [3, 2]);
  await flow.release(lease.leaseId);
  w.node.intercept = row => row.body?.params?.[0]?.extra !== 'confirmTx' ? undefined
    : new Response(JSON.stringify(ok({ data: { valid: true, gas_operation: { fees: { network_fee: '0', rpc_fee: '0', additional_fee: '0' } }, transaction: row.body.params[0].data } })), { headers: JSON_TYPE });
  const viewed = wallet.signed(wallet.transferContent(nonce())), viewLease = await flow.lease(), viewedConfirmation = await flow.confirm(viewed);
  w.node.intercept = null;
  await flow.claim(viewLease.leaseId, viewed.hash);
  await assert.rejects(flow.broadcast(viewedConfirmation), isCode('fee_view_mismatch'));
  assert.deepEqual(posts(w), [4, 2]);
});

test('a keyless relay fee ceiling bounds the signed network fee only and the price stays bound to the approved amount', async t => {
  const { w, wallet, open, nonce } = await relayWorld(t);
  // One relay per ceiling; each sends or refuses one transfer and is closed before the next takes the owner's fence.
  async function underCeiling(feeCeilingOs, run, journal = w.journal()) {
    const relay = await open({ feeCeilingOs, journal });
    try { return await run(walletFlow(relay, wallet)); } finally { await relay.close(); }
  }
  const refusedAtSigning = async (feeCeilingOs, fee) => underCeiling(feeCeilingOs, async flow => {
    const tx = wallet.signed(wallet.transferContent(nonce(), { fee })), before = posts(w);
    await flow.lease();
    await assert.rejects(flow.confirm(tx), isCode('write-fee-cap'), feeCeilingOs);
    assert.deepEqual(posts(w), before, `${feeCeilingOs}: nothing sent`);
    assert.equal((await historyStates(w, wallet, tx)).includes('signed'), false, `${feeCeilingOs}: no signed record`);
  });
  // (a) The ceiling equal to the fee sum sends; one unit under it refuses at signing.
  await underCeiling(FEE_SUM_OS, async flow => { assert.equal((await flow.send(wallet.signed(wallet.transferContent(nonce())))).answer.result, 200); });
  assert.deepEqual(posts(w), [1, 1]);
  await refusedAtSigning(String(BigInt(FEE_SUM_OS) - 1n), SIGNED_FEE);
  // (b) An amount far above the ceiling passes the hold, a takeover's re-hold, signing, confirmation and broadcast.
  await underCeiling(FEE_SUM_OS, async flow => {
    const tx = wallet.signed(wallet.transferContent(nonce(), { amountOs: '90000000000' }));
    const withheld = await flow.lease();
    await assert.rejects(flow.confirm(tx, { currentAuthorization: () => false }), isCode('context_authorization_refused'));
    await flow.release(withheld.leaseId);
    const lease = await flow.lease(), confirmation = await flow.confirm(tx);
    await flow.claim(lease.leaseId, tx.hash);
    assert.equal((await flow.broadcast(confirmation)).result, 200);
    await flow.release(lease.leaseId);
    assert.equal((await flow.readback(tx.hash)).disposition, 'included');
  });
  assert.deepEqual(posts(w), [2, 2]);
  // (c) A signed transfer one unit above the transfer the wallet declared is refused.
  // Its clock survives relay close, so keep it off the ordinary fee cases' journal.
  const mismatchJournal = (await world(t)).journal();
  await underCeiling(CEILING, async flow => {
    const at = nonce(), declaredContent = wallet.transferContent(at), signedContent = wallet.transferContent(at, { amountOs: String(BigInt(AMOUNT_OS) + 1n) });
    const transfer = await declared(declaredContent);
    setPaymentTime(mismatchJournal, wallet.address, transfer.payloadDigest, () => 30_000);
    assert.equal((await flow.lease(transfer)).timedPayment, true);
    await assert.rejects(flow.confirm(wallet.signed(signedContent)), isCode('transfer_mismatch'));
  }, mismatchJournal);
  assert.deepEqual(posts(w), [2, 2]);
  // (d) The amount plus the fees over the ceiling, each within it, sends: the price is not added to the fee.
  await underCeiling(AMOUNT_OS, async flow => { assert.equal((await flow.send(wallet.signed(wallet.transferContent(nonce())))).answer.result, 200); });
  assert.deepEqual(posts(w), [3, 3]);
  // (e) Each fee under the ceiling but their sum over it refuses: the sum is bounded, not each fee.
  await refusedAtSigning('1500000000', SIGNED_FEE);
  assert.deepEqual(posts(w), [3, 3]);
});
