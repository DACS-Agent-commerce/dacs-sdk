// Purchases of one buyer wallet that meet at one transaction number, read by one or more processes. Each process has its own
// handles on the lane world's files and the real Agreement transport, protocol and purchase service; they share one TEST node.
import { BOUND_PIN_VERSION, writingBoundary } from './transport-boundary.mjs'; // first: it installs the purchase-admission hook
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join } from 'node:path';
import { signedTransaction } from '../../../../test/helpers/node-transaction-answer.mjs';
import * as client from '../../src/index.mjs';
import { createDevnetNativeCommitmentCapability } from '../../src/devnet-demo/commitment-consumer.mjs';
import { nativePayloadDigest } from '../../src/public/portal/embedded-wallet/sdk-provider.mjs';
import { buildNativeTransferPayload } from '../../src/dacs/wallet-transactions.mjs';
import { createDevnetAgreementTransport, nativeWalletLaneKey } from '../../src/wallet/devnet-native-transport.mjs';
import { openDurableWalletJournal } from '../../src/wallet/durable-journal.mjs';
import { bindFixture } from '../fixtures/tp1-authority-reader.mjs';
import { networkInfo } from './network-info.mjs';
import { DAY_MS, IDENTITY, NOW, retainedLaneWorld, transferContent } from './retained-native-lane-world.mjs';
import { FIXTURE_RECEIPT_LIMITS } from './wire-client-fixture.mjs';
export const NUMBER = 2; // the transaction number the purchases meet at
export const intentKey = (hash) => `devnet/native-transfer/${hash}`;
const BLOCK = 7, FEE = { network_fee: '1000000000', rpc_fee: '1000000000', additional_fee: '0', rpc_address: null };
const sha = (value) => createHash('sha256').update(value).digest('hex');
// `lands(hash, content, state)` puts a transaction on the node, which `signHex` signed, `nonce` is the wallet's used number, and `down`
// fails its reads.
function createNode(signHex) {
  const known = new Map(), stateOf = (hash) => known.get(hash)?.state;
  const node = { nonce: NUMBER - 1, down: false, before: async () => {}, calls: [], broadcasts: [], lands: (hash, content, state = 'included') => known.set(hash, { content, state }) };
  const answers = {
    getBlockByNumber: ({ data }) => (data.blockNumber === 0 ? { number: 0, status: 'confirmed', hash: IDENTITY }
      : { number: BLOCK, status: 'confirmed', hash: 'd'.repeat(64), content: { ordered_transactions: [...known.keys()], timestamp: NOW / 1000 } }),
    getAddressNonce: () => node.nonce,
    getLastBlockNumber: () => BLOCK,
    getNetworkInfo: () => networkInfo(),
    getTransactionStatus: ({ data }) => ({ state: stateOf(data.hash) ?? 'unknown', ...(stateOf(data.hash) === 'included' ? { blockNumber: BLOCK } : {}) }),
    getTxByHash: ({ data }) => node.transaction(data.hash),
    confirmTx: ({ data }) => ({ data: { valid: true, gas_operation: null, transaction: data } }),
    broadcastTx: ({ data }) => { node.broadcasts.push(data.response.data.transaction.hash); return {}; },
  };
  node.transaction = (hash) => (known.has(hash) ? { hash, content: known.get(hash).content, signature: { type: 'ed25519', data: signHex(hash) }, status: 'confirmed', blockNumber: BLOCK } : null);
  node.observe = async (hash) => {
    const { content, state } = known.get(hash) ?? { state: 'not-found' };
    return state === 'included' ? { status: state, txHash: hash, payer: content.from, payee: content.to, amountOs: content.amount, blockNumber: BLOCK } : { status: state };
  };
  node.fetch = async (_url, init) => {
    const call = JSON.parse(init.body).params[0], message = call.message ?? call.extra;
    node.calls.push(message);
    await node.before(message);
    if (node.down) throw new Error('TEST the node is down');
    return Response.json({ result: 200, response: answers[message](call), require_reply: false, extra: null });
  };
  return node;
}
// One process. `clock.ms` is its transport's time, `writes` the journal keys it wrote, and `faults.put(key)` may refuse a write.
async function openProcess(w, node, headers, cleanups) {
  const { pins } = w.native.source, address = w.wallet.address, clock = { ms: NOW }, now = () => NOW, writes = [], faults = { put: () => false };
  const durable = openDurableWalletJournal({ path: w.journalPath, mode: 'open' }), db = new DatabaseSync(join(dirname(w.journalPath), 'purchases.sqlite'));
  db.exec('PRAGMA synchronous = EXTRA');
  const journal = { ...durable, async put(key, value) {
    if (faults.put(key)) throw new Error('TEST the journal write was interrupted');
    writes.push(key);
    return durable.put(key, value);
  } };
  const context = { network: pins.network, endpoint: pins.endpoint, transportAuthority: pins.transportAuthority, connectionId: 'TEST-connection' };
  let tail = Promise.resolve(), closing = null;
  // One holder at a time: the next one waits until the fence is released.
  const owner = { getContext: () => ({ ...context }), acquireConnectionFence: () => new Promise((granted) => {
    tail = tail.then(() => new Promise((release) => { granted({ context: { ...context }, release }); }));
  }) };
  // The real boundary's approved binding has its own pin version, while the world's source is pinned under a TEST one.
  const real = writingBoundary({ owner, journal }), bound = (operation) => ({ ...operation, pinVersion: BOUND_PIN_VERSION });
  const boundary = { ...real, holdFence: (operation) => real.holdFence(bound(operation)), signPass: (operation, ...rest) => real.signPass(bound(operation), ...rest),
    dispatchPass: (operation, ...rest) => real.dispatchPass(bound(operation), ...rest) };
  const source = createDevnetAgreementTransport({ expected: pins, transportOwner: owner, journal, fetchImpl: node.fetch, now: () => clock.ms, inclusionWaitMs: 0, boundary });
  const store = client.createSqlitePurchaseStore(), purpose = 'approve-purchase', origin = 'https://portal.example.invalid', { binding, currentLocal } = await bindFixture();
  const ops = client.createPurchaseOperations({ db, store, handoffSecret: 'TEST-'.repeat(8), handoffTtlMs: DAY_MS, now }), coordinates = client.createCoordinateStore({ db, now });
  const observe = (hash) => node.observe(hash);
  const chain = { network: 'testnet', pinnedIdentity: IDENTITY, networkIdentity: async () => ({ identity: IDENTITY, mode: 'public-chain-read' }), getAddressBalance: async () => 10n ** 20n,
    getTransactionFees: async () => 1n, getAddressNonce: async () => node.nonce, observePurchaseTransfer: observe, observeTransfer: observe,
    getTransaction: async (hash) => node.transaction(hash), findTransferAtNonce: async () => ({ status: 'unknown' }) };
  const shared = { db, ops, coordinates, store, admission: { binding, currentLocal }, now, chain, feeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS };
  const protocol = client.createProtocolPurchases({ ...shared, ...FIXTURE_RECEIPT_LIMITS, buyerAccess: { assertWallet() {} }, listingVerifier: w.verifier, service: { kind: 'fixed-text' },
    dacsProtocol: { walletAgreement: { sourceCapability: source, network: 'testnet', rpcUrl: pins.endpoint, journal, bridgeFor: () => ({}) },
      nativeSellerCommitment: createDevnetNativeCommitmentCapability({ authority: 'TEST-RUN-retained-lane0' }), nativeAgreementPayment: source } });
  const service = client.createPurchaseService({ ...shared, protocol, verifier: w.verifier, accounts: client.createLocalPurchaseAccount({ db, store, wallet: address, now }),
    challenges: client.createPurchaseChallenges({ db, store, origin, purpose, ttlMs: 300_000, now }), purposes: { APPROVE_PURCHASE: purpose }, config: { demAmountEncoding: 'os-string', publicOrigin: origin } });
  const close = () => (closing ??= source.close().then(() => { durable.close(); db.close(); }));
  cleanups.push(close);
  return { clock, writes, faults, journal, source, protocol, ops, coordinates, close,
    verify: (p, txHash, options) => service.verifyDeal({ accountId: w.accountId, operationId: p.operationId, ...(txHash ? { txHash } : {}), ...options }),
    cancel: (p) => service.cancel({ accountId: w.accountId, operationId: p.operationId }),
    reportRefused: (p) => service.reportWalletResult({ operationId: p.operationId, token: p.token, walletError: 'TEST refused', walletErrorCode: 'payment_cancelled' }),
    operation: (p) => ops.get(w.accountId, p.operationId),
    events: (p, type) => ops.history(p.operationId).filter((event) => event.type === type),
    lane: () => journal.get(nativeWalletLaneKey(pins, address)),
    // A signature lease that names `payload`, as the wallet's page asks for it.
    async lease({ content }) {
      const { binding: seen } = await source.binding({ phase: 'bind', address });
      return source.binding({ phase: 'signature', address, binding: seen, transfer: { nonce: content.nonce, to: content.to, amountOs: content.amount, payloadDigest: await nativePayloadDigest(content) } });
    },
    release: ({ leaseId }) => source.binding({ phase: 'release', address, leaseId }),
    rpc: (extra, data) => source.rpc({ method: 'execute', params: [{ extra, data }] }, headers()),
    // The source keeps a cancellation of `p`'s payment, as cancelling that purchase leaves it.
    keepCancelled: (p) => source.cancelNativeTransfer({ address, operationId: p.operationId, payload: p.payload, unissued: async () => true }) };
}
/**
 * The world and its node. `open()` starts a process, `reserve` hands off a purchase at NUMBER and resolves it with its signed transfer
 * (`hash`, `content`, `signature`), and `retain` keeps a sent transfer's rows.
 */
export async function overtakenWorld(t, standIns) {
  const cleanups = [];
  t.after(async () => { for (const cleanup of cleanups.reverse()) await cleanup(); });
  const w = await retainedLaneWorld({ after: (cleanup) => cleanups.push(cleanup) }, standIns, { fileBacked: true }), node = createNode(w.wallet.signHex);
  let stamp = NOW;
  const headers = () => {
    const identity = `ed25519:${w.wallet.address}`, timestamp = String(stamp += 1);
    return { identity, timestamp, signature: w.wallet.signHex(sha(`${identity}:${timestamp}`)) };
  };
  return { w, node,
    open: () => openProcess(w, node, headers, cleanups),
    async reserve(key, { status = 'payment_handoff', amountOs = '2500000000', nonce = NUMBER } = {}) {
      const { operationId, token } = await w.seedCommitted(key, { status: 'approved', createNonce: NUMBER - 1 });
      w.db.prepare("UPDATE operations SET terms = json_set(terms, '$.price.amountOs', ?) WHERE id = ?").run(amountOs, operationId);
      const from = w.wallet.address, target = w.seller.address, payload = buildNativeTransferPayload({ from, to: target, amountOs, nonce, timestamp: NOW, encoding: 'os-string' });
      w.coordinates.save({ operationId, kind: 'dem-transfer', network: 'testnet', from, nonceFence: nonce - 1, expectedNonce: nonce, target, amountOs, payload });
      w.ops.transition(operationId, 'approved', 'payment_handoff', { data: { nonceFence: nonce - 1, expectedNonce: nonce } });
      if (status !== 'payment_handoff') w.ops.transition(operationId, 'payment_handoff', status);
      return { operationId, token, payload, ...signedTransaction(transferContent({ from, target, amountOs, expectedNonce: nonce }), w.wallet.signHex) };
    },
    // The signed transfer's own row, and the wallet's lane row unless `lane` is null.
    async retain(hash, content, { stage = 'broadcast-accepted', lane = stage, chainIdentity, failure } = {}) {
      const networkBinding = { ...await w.native.source.observeBinding(), ...(chainIdentity ? { chainIdentity } : {}) };
      const row = { hash, nonce: content.nonce, signedTransaction: { hash, content, signature: { type: 'ed25519', data: w.wallet.signHex(hash) } }, networkBinding }, own = { stage, ...row, ...(failure ? { failure } : {}) };
      await w.durable.put(intentKey(hash), own);
      if (lane) await w.durable.put(nativeWalletLaneKey(w.native.source.pins, content.from), lane === stage ? own : { stage: lane, ...row });
    },
    sign(payload) {
      const content = { ...structuredClone(payload.content), from_ed25519_address: w.wallet.address, transaction_fee: FEE }, hash = sha(JSON.stringify(content));
      return { content, signature: { type: 'ed25519', data: w.wallet.signHex(hash) }, hash, status: '', blockNumber: null };
    } };
}
