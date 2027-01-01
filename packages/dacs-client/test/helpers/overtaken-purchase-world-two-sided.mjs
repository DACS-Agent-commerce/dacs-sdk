import { includedBlock } from './two-sided-order.mjs';
import { nativeSendEdits, signedTransaction } from '../../../../test/helpers/node-transaction-answer.mjs';
import { checkpoint } from './payment-proof-world.mjs';
import { setPaymentTime } from '../../src/wallet/payment-time.mjs';
// Purchases of one buyer wallet that meet at one transaction number, read by one or more processes. Each process has its own
// handles on the lane world's files and the real Agreement transport, protocol and purchase service; they share one TEST node.
import { BOUND_PIN_VERSION, writingBoundary } from './transport-boundary.mjs'; // first: it installs the purchase-admission hook
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join } from 'node:path';
import { HANDED_TO_WALLET, issuedTransfer } from './unpaid-world.mjs';
import * as client from '../../src/index.mjs';
import { createDevnetNativeCommitmentCapability } from '../../src/devnet-demo/commitment-consumer.mjs';
import { nativePayloadDigest } from '../../src/public/portal/embedded-wallet/sdk-provider.mjs';
import { withTransaction } from '../../src/dacs/transfer-record.mjs';
import { buildNativeTransferPayload } from '../../src/dacs/wallet-transactions.mjs';
import { createDevnetAgreementTransport, nativeWalletLaneKey } from '../../src/wallet/devnet-native-transport.mjs';
import { openDurableWalletJournal } from '../../src/wallet/durable-journal.mjs';
import { bindFixture } from '../fixtures/tp1-authority-reader.mjs';

import { releaseNetworkInfo } from './network-info.mjs';
import { DAY_MS, IDENTITY, NOW, retainedLaneWorld, transferContent } from './retained-native-lane-world-two-sided.mjs';
import { bindPaymentReader, paymentReading, paymentRelease } from '../../src/dacs/payment-inclusion.mjs';
import { purchaseCommitment, sellerCommitmentWitness } from '../../src/dacs/retained-native-lane-proof.mjs';
import { FIXTURE_RECEIPT_LIMITS } from './wire-client-fixture.mjs';
export const NUMBER = 2; // the transaction number the purchases meet at
export const intentKey = (hash) => `devnet/native-transfer/${hash}`;
// The block that lists every transaction, which is also the reference block the payments are signed at, and the last block that can run them.
const BLOCK = 7, FEE = { network_fee: '1000000000', rpc_fee: '1000000000', additional_fee: '0', rpc_address: null };
export const LAST_RUN = BLOCK + 11, PROVEN = LAST_RUN + 16;
const sha = (value) => createHash('sha256').update(value).digest('hex');
// `lands(hash, content, state)` puts a transaction on the node, which `signHex` signed, `nonce` is the wallet's used number, `head` the last
// confirmed block, and `down` fails its reads.
export function createNode(signHex) {
  const known = new Map(), stateOf = (hash) => known.get(hash)?.state;
  // Each world has a node of its own, so its confirmed blocks are read over a connection of its own.
  const node = { connectionId: `TEST-connection-${randomUUID()}`, nonce: NUMBER - 1, head: BLOCK, down: false, before: async () => {}, calls: [], broadcasts: [], lands: (hash, content, state = 'included') => known.set(hash, { content, state }) };
  const blockHash = number => number === 0 ? IDENTITY : number === BLOCK ? 'd'.repeat(64) : sha(`TEST-block-${number}`);
  const answers = {
    getBlockByNumber: ({ data: { blockNumber } }) => (blockNumber === 0 ? { number: 0, status: 'confirmed', hash: IDENTITY } : blockNumber > node.head ? null
      : { number: blockNumber, status: 'confirmed', hash: blockHash(blockNumber), content: { previousHash: blockHash(blockNumber - 1), ordered_transactions: blockNumber === BLOCK ? [...known.keys()] : [], timestamp: NOW / 1000 } }),
    getAddressNonce: () => node.nonce,
    getLastBlockNumber: () => node.head,
    getNetworkInfo: () => releaseNetworkInfo(),
    getTransactionStatus: ({ data }) => ({ state: stateOf(data.hash) ?? 'unknown', ...(stateOf(data.hash) === 'included' ? { blockNumber: BLOCK } : {}) }),
    getTxByHash: ({ data }) => node.transaction(data.hash),
    confirmTx: ({ data }) => ({ data: { valid: true, gas_operation: null, transaction: data } }),
    broadcastTx: ({ data }) => { node.broadcasts.push(data.response.data.transaction.hash); return {}; },
  };
  node.transaction = (hash) => (known.has(hash) ? { hash, content: known.get(hash).content, signature: { type: 'ed25519', data: signHex(hash) }, status: 'confirmed', blockNumber: BLOCK } : null);
  node.observe = async (hash) => {
    const { content, state } = known.get(hash) ?? { state: 'not-found' };
    if (state !== 'included') return { status: state };
    return withTransaction({ status: state, execution: 'executed', nonce: content.nonce, txHash: hash,
      payer: content.from_ed25519_address, payee: content.to, amountOs: content.amount, ...includedBlock(BLOCK, NOW) }, node.transaction(hash));
  };
  node.defaultObserve = node.observe;
  // What a look through the signed blocks answers for a transaction.
  node.listed = (txHash, height) => (stateOf(txHash) === 'included' && height === BLOCK ? { state: 'listed', txHash, block: { height, hash: blockHash(height) } } : { state: 'not-checked', reason: 'evidence-unavailable' });
  node.fetch = async (_url, init) => {
    const call = JSON.parse(init.body).params[0], message = call.message ?? call.extra;
    node.calls.push(message);
    await node.before(message);
    if (node.down) throw new Error('TEST the node is down');
    if (node.notFoundMode === '404' && !known.has(call.data?.hash)) {
      const checkedThroughBlock = node.head;
      if (message === 'getTransactionStatus') return Response.json({ result: 404, response: { state: 'unknown', checkedThroughBlock }, require_reply: false, extra: { reason: 'not_found' } });
      if (message === 'getTxByHash') return Response.json({ result: 404, response: null, require_reply: false, extra: { reason: 'not_found', checkedThroughBlock } });
    }
    if (message === 'getTxByHash' && !known.has(call.data.hash)) return Response.json({ result: 400, response: 'error', require_reply: false, extra: null });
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
  const makeOwner = () => {
    let tail = Promise.resolve();
    return { getContext: () => ({ ...context }), acquireConnectionFence: () => new Promise((granted) => {
      tail = tail.then(() => new Promise((release) => { granted({ context: { ...context }, release }); }));
    }) };
  };
  const owner = makeOwner(), readOwner = makeOwner();
  let closing = null;
  // The real boundary's approved binding has its own pin version, while the world's source is pinned under a TEST one.
  const real = writingBoundary({ owner, journal }), bound = (operation) => ({ ...operation, pinVersion: BOUND_PIN_VERSION });
  const boundary = { ...real, holdFence: (operation) => real.holdFence(bound(operation)), signPass: (operation, ...rest) => real.signPass(bound(operation), ...rest),
    dispatchPass: (operation, ...rest) => real.dispatchPass(bound(operation), ...rest) };
  const source = createDevnetAgreementTransport({ expected: pins, transportOwner: owner, journal, fetchImpl: node.fetch, now: () => clock.ms, inclusionWaitMs: 0, boundary });
  const readSource = createDevnetAgreementTransport({ expected: pins, transportOwner: readOwner, journal, fetchImpl: node.fetch, now: () => clock.ms, inclusionWaitMs: 0, boundary });
  const reader = readSource.chainReader();
  const store = client.createSqlitePurchaseStore(), purpose = 'approve-purchase', origin = 'https://portal.example.invalid', { binding, currentLocal } = await bindFixture();
  const ops = client.createPurchaseOperations({ db, store, handoffSecret: 'TEST-'.repeat(8), handoffTtlMs: DAY_MS, now }), coordinates = client.createCoordinateStore({ db, now });
  const observePurchase = (hash, options) => (node.observe === node.defaultObserve ? reader.observePassiveTransfer(hash, { ...options, allowUnretained: true }) : node.observe(hash, options));
  const observe = (hash, options) => (node.observe === node.defaultObserve ? reader.observePassiveTransfer(hash, { ...options, allowUnretained: true }) : node.observe(hash, options));
  const chain = { network: 'testnet', evidenceMode: 'public-chain-read', pinnedIdentity: IDENTITY, networkIdentity: async () => ({ identity: IDENTITY, mode: 'public-chain-read' }), getAddressBalance: async () => 10n ** 20n,
    getTransactionFees: async () => 1n, getAddressNonce: async () => node.nonce, observePurchaseTransfer: observePurchase, observeTransfer: observe, observePassiveTransfer: reader.observePassiveTransfer,
    getTransaction: async (hash, options) => (node.observe === node.defaultObserve ? reader.getTransaction(hash, options) : node.transaction(hash)), findTransferAtNonce: async () => ({ status: 'unknown' }) };
  const shared = { db, ops, coordinates, store, admission: { binding, currentLocal }, now, chain, feeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS };
  const protocol = client.createProtocolPurchases({ ...shared, ...FIXTURE_RECEIPT_LIMITS, buyerAccess: { assertWallet() {} }, listingVerifier: w.verifier, service: { kind: 'fixed-text' },
    dacsProtocol: { walletAgreement: { sourceCapability: source, network: 'testnet', rpcUrl: pins.endpoint, journal, bridgeFor: () => ({}) },
      nativeSellerCommitment: createDevnetNativeCommitmentCapability({ authority: 'TEST-RUN-retained-lane0' }), nativeAgreementPayment: source } });
  // This network has no height from which a two-sided payment needs a signed block. The settled payment is still looked for in one.
  bindPaymentReader(chain, async ({ payment, history }) => {
    const { blockNumber, status } = await chain.getTransaction(payment.txHash), executedTx = { ...payment, blockNumber, status };
    return paymentReading({ payment, history, executedTx }, ({ inclusion }) => paymentRelease(payment, executedTx, status === 'confirmed', inclusion));
  });
  const purchaseChecks = { finalResultFrom: 'not-active', provePayment: ({ txHash, blockNumber }) => node.listed(txHash, blockNumber) };
  const service = client.createPurchaseService({ paymentInclusionMarginMs: 180_000, purchaseChecks, ...shared, protocol, verifier: w.verifier, accounts: client.createLocalPurchaseAccount({ db, store, wallet: address, now }),
    challenges: client.createPurchaseChallenges({ db, store, origin, purpose, ttlMs: 300_000, now }), purposes: { APPROVE_PURCHASE: purpose }, config: { demAmountEncoding: 'os-string', publicOrigin: origin } });
  const close = () => (closing ??= Promise.all([source.close(), readSource.close()]).then(() => { durable.close(); db.close(); }));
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
      setPaymentTime(source.journal, address, await nativePayloadDigest(content), () => 30_000);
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
 * (`hash`, `content`, `signature`), `retain` keeps a sent transfer's rows, and `sent` also the wallet's history of sending it once.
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
    // Only the refused order is two-sided by itself; a test names every other one. A cancelled twin, an earlier and a next order are ordinary
    // neighbours. A two-sided order has the saved rows of its approval, its handoff with the block its payment proof starts from, and its one-time
    // wallet guard, as the service writes them: without them the wallet's source gives it no time to sign.
    async reserve(key, { status = 'payment_handoff', amountOs = '2500000000', nonce = NUMBER, twoSided = key === 'TEST-refused' } = {}) {
      // This process starts with the purchase approval and no local transfer lane.
      const { purchase: { operationId, token, txHash: createHash, createNonce } } = await w.seedApproval(key, { status: 'approved', createNonce: NUMBER - 1, amountOs, twoSided });
      const from = w.wallet.address, target = w.seller.address, payload = buildNativeTransferPayload({ from, to: target, amountOs, nonce, timestamp: NOW, encoding: 'os-string' });
      const { payloadHash } = w.coordinates.save({ operationId, kind: 'dem-transfer', network: 'testnet', from, nonceFence: nonce - 1, expectedNonce: nonce, target, amountOs, payload });
      const operation = w.ops.get(w.accountId, operationId), protocol = { ...operation.state.protocol, paymentRequest: HANDED_TO_WALLET };
      const signed = twoSided && { recheck: operation.state.preparedVerification.evidence.chainMode, commitment: purchaseCommitment(operation),
        sellerCommitmentWitness: sellerCommitmentWitness(protocol.commitment), proofStart: checkpoint(0) };
      if (twoSided) w.ops.record(operationId, 'approved', { signer: from, challengeId: operationId });
      w.ops.transition(operationId, 'approved', 'payment_handoff', { state: { protocol }, data: { nonceFence: nonce - 1, expectedNonce: nonce, payloadHash, ...signed } });
      if (twoSided) w.ops.transition(operationId, 'payment_handoff', 'payment_handoff', { state: { protocol: { ...protocol, nativePaymentLaneIssued: true } }, event: 'protocol_native_wallet_guard_issued', data: { createHash, createNonce } });
      if (status !== 'payment_handoff') w.ops.transition(operationId, 'payment_handoff', status);
      // The content as the wallet signs it. The source reads a two-sided payment back only from a complete one.
      const content = { ...transferContent({ from, target, amountOs, expectedNonce: nonce }), transaction_fee: FEE,
        gcr_edits: nativeSendEdits({ payer: from, payee: target, amount: amountOs }), reference_block: BLOCK };
      return { operationId, token, payload, ...signedTransaction(content, w.wallet.signHex) };
    },
    // The signed transfer's own row, and the wallet's lane row unless `lane` is null.
    async retain(hash, content, { stage = 'broadcast-accepted', lane = stage, chainIdentity, failure } = {}) {
      const networkBinding = { ...await w.native.source.observeBinding(), ...(chainIdentity ? { chainIdentity } : {}) };
      const signed = { hash, content, signature: { type: 'ed25519', data: w.wallet.signHex(hash) }, status: '', blockNumber: null };
      const own = issuedTransfer(stage, signed, networkBinding);
      if (failure) own.failure = failure;
      await w.durable.put(intentKey(hash), own);
      if (lane) await w.durable.put(nativeWalletLaneKey(w.native.source.pins, content.from), lane === stage ? own : issuedTransfer(lane, signed, networkBinding));
    },
    async sent({ hash, content, signature }, options = {}) {
      const transaction = { hash, content, signature }, confirmation = { result: 200, response: { data: { valid: true, transaction } } };
      await w.recordPasses(transaction, [['p1', 'signed'], ['p1', 'confirm-started'], ['p1', 'confirm-acknowledged', confirmation], ['p2', 'signed'], ['p2', 'dispatch-started'], ['p2', 'dispatch-acknowledged']]);
      await this.retain(hash, content, options);
    },
    sign(payload) {
      const content = { ...structuredClone(payload.content), from_ed25519_address: w.wallet.address, transaction_fee: FEE, reference_block: BLOCK }, hash = sha(JSON.stringify(content));
      return { content, signature: { type: 'ed25519', data: w.wallet.signHex(hash) }, hash, status: '', blockNumber: null };
    } };
}
