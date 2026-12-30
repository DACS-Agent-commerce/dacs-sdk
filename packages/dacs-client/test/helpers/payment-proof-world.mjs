import { nativePaymentContent, nodeInclusionAnswer, nodeTransactionAnswer, signedTransaction } from '../../../../test/helpers/node-transaction-answer.mjs';
import { withTransaction } from '../../src/dacs/transfer-record.mjs';
import { releaseNetworkInfo } from './network-info.mjs';
import { payOrder } from './pay-order.mjs';
import { savePaymentApproval } from './payment-approval.mjs';
import assert from 'node:assert/strict';
import { canonicalize, contentHash, generateCanonicalJobId, observePayDemTransferCore, sha256Hex } from '@kynesyslabs/dacs';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { bindFixture } from '../fixtures/tp1-authority-reader.mjs';
import { installPurchaseAdmissionHook, loadAdmissionDouble } from './purchase-admission-hook.mjs';

installPurchaseAdmissionHook();
(await loadAdmissionDouble()).setPurchaseAdmission('testnet-tp1');
const { openDatabase } = await import('./purchase-integrity-database.mjs');
const { createPurchaseOperations } = await import('../../src/host/purchase-ops.mjs');
const { buildStorageProgramCreatePayload, createCoordinateStore, deriveStorageAddress } = await import('../../src/dacs/wallet-transactions.mjs');
const { createSqlitePurchaseStore } = await import('../../src/seams/purchase-store-not-wired.mjs');
const { createPaymentProofs } = await import('../../src/dacs/payment-proof-lookups.mjs');
const { CANCELLED_FAILED, bindPaymentLane, registerPaymentLane, paymentLaneHeld } = await import('../../src/wallet/payment-proof-lane.mjs');
const { bindPaymentReader, paymentReading, paymentRelease } = await import('../../src/dacs/payment-inclusion.mjs');
const { createPurchaseService, PURCHASE_RAIL } = await import('../../src/purchases.mjs');
const { createProtocolPurchases, registerPlanFlightReader, OFFLINE_AGREEMENT_MODE } = await import('../../src/dacs/protocol-purchases.mjs');
const { NATIVE_AGREEMENT_PAYMENT } = await import('../../src/dacs/native-agreement-payment-consumer.mjs');

const defaultWallet = '1'.repeat(64);
export { defaultWallet as wallet };
export const payee = '2'.repeat(64);
const seller = 'did:demos:agent:' + payee;
export const block = height => ({ hash: 'c'.repeat(64), height });
export function checkpoint(height, hash = block(height).hash, refreshBlocks = []) {
  const genesisHash = 'b'.repeat(64);
  const digest = createHash('sha256').update(JSON.stringify([
    'dacs-saved-start-v1', genesisHash, height, hash, refreshBlocks.map(b => [b.height, b.hash]),
  ])).digest('hex');
  return { height, hash, genesisHash, refreshBlocks, digest };
}
const { createProvenUnpaid, HANDED_TO_WALLET, NO_PAYMENT_REQUEST } = await import('../../src/dacs/unpaid-closing.mjs');
const no = () => false;
const network = 'testnet', accountId = 'account';
const { binding: { profile: wireProfile } } = await bindFixture();
const { chainIdentity } = wireProfile;
const listing = { listingId: 'item', version: 1, contentHash: 'd'.repeat(64) };
const request = (wallet) => ({ listingId: 'item', version: 1, seller, wallet, protocol: OFFLINE_AGREEMENT_MODE });

function agreementFor(from) {
  const content = { from, transaction_fee: { network_fee: '1', rpc_fee: '1', additional_fee: '0', rpc_address: null },
    gcr_edits: [1, 2].map(() => ({ type: 'balance', operation: 'remove', account: from, amount: '1' })) };
  const hash = createHash('sha256').update(JSON.stringify(content)).digest('hex');
  return { signedProjection: { hash, content }, anchorReceipt: { transactionRef: { value: hash } } };
}

export function world(t, path, cut = () => {}, amountOs = '100', failureSigner) {
  const db = openDatabase(join(path, 'orders.sqlite'));
  const journal = new DatabaseSync(join(path, 'lane.sqlite'));
  t?.after(() => { db.close(); journal.close(); });
  db.exec("INSERT OR IGNORE INTO accounts VALUES ('account','issuer','subject',NULL,'now')");
  journal.exec('PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS rows (name TEXT PRIMARY KEY, value TEXT, saves INTEGER)');
  const store = createSqlitePurchaseStore();
  const ops = createPurchaseOperations({ db, store, handoffSecret: 'fixture'.repeat(6), handoffTtlMs: 600_000 });
  const coordinates = createCoordinateStore({ db });
  const get = id => ops.get(accountId, id);
  const event = (id, type) => ops.history(id).filter(e => e.type === type);
  const readRow = name => journal.prepare('SELECT * FROM rows WHERE name=?').get(name);
  const put = (name, value) => journal.prepare('INSERT INTO rows VALUES (?,?,1) ON CONFLICT(name) DO UPDATE SET value=excluded.value,saves=saves+1').run(name, JSON.stringify(value));
  const lane = address => 'lane/' + address, intent = hash => 'intent/' + hash;
  // Only public transaction evidence survives a worker restart.
  const failedBody = () => JSON.parse(readRow('failed-body')?.value ?? 'null');
  const wallet = failureSigner?.address ?? failedBody()?.content.from ?? defaultWallet;
  const admission = payOrder(db, accountId);
  const stats = { reads: 0, proofs: [], nonce: 0, completion: 0, continuation: 0, warnings: [] };
  const source = {};
  const protocol = {
    available: true, vetStep() {}, usePaymentClock() {}, supportsMode: () => true, prepareTerms: () => ({ terms: { wireProfile }, state: { stage: 'identity' } }),
    recheck: op => { stats.continuation++; return op; },
    countersignRequest: () => { stats.completion++; return {}; },
    countersign: op => { stats.completion++; return op; },
    withNativePaymentLane: (_, work) => work(), recheckCommitment() {}, assertSellerReceiptReservation() {}, nativePaymentTermsCancelled: no,
  };
  registerPaymentLane(source, {
    journal: { get: key => JSON.parse(readRow(key)?.value ?? 'null') }, lane, intent, retain: put,
    async laneLock(address, work) {
      journal.exec('BEGIN IMMEDIATE');
      try {
        const result = await work();
        journal.exec('COMMIT');
        cut('lane');
        return result;
      } catch (error) { journal.exec('ROLLBACK'); throw error; }
    },
  });
  function allowFailedCancel() {
    registerPlanFlightReader(protocol, createProtocolPurchases({
      db, ops, store, coordinates, dacsProtocol: { signedLane: no, closePayment: no },
    }));
    bindPaymentLane(protocol, source, db);
    protocol.nativePaymentFailed = () => ({ usedByFailure: false });
  }
  bindPaymentLane(protocol, source, db);

  const state = { height: 103, status: 'confirmed', stopped: false, prove: ({ txHash, blockNumber }) => ({ state: 'listed', txHash, block: block(blockNumber) }) };
  const checks = {
    admission: () => ({ status: 'ok' }), requiredCredentials: () => 'current', provenUnpaid: createProvenUnpaid({ db, journal: { entriesSync: () => [] }, claimsKey: lane, now: Date.now }), walletFactsSync: no, closeUnpaid: no, closingText: no,
    finalResultFrom: 'not-active', proofStart: () => checkpoint(100),
    provePayment(args) { stats.proofs.push(args); return state.prove(args); },
  };
  function read({ payment, history }) {
    stats.reads++;
    cut('read');
    const executedTx = { ...payment, blockNumber: state.height, status: state.status };
    return paymentReading({ payment, history, executedTx }, ({ inclusion }) => paymentRelease(payment, executedTx, state.status === 'confirmed', inclusion));
  }
  const assertOpen = () => { if (state.stopped) throw Object.assign(new Error(), { code: 'writes_stopped' }); };
  const proofs = createPaymentProofs({
    db, ops, coordinates, transaction: store.transaction, protocol, checks, read, hostStop: { assert: assertOpen },
    blockers: (address, except) => coordinates.unresolvedForSender(address, except, ['payment_handoff', 'payment_uncertain']),
    assertPurchaseOpen: assertOpen, logger: { warn: (code, info) => stats.warnings.push([code, info.reason]) },
  });

  function approved(key, address = wallet, two = true, walletAnchor = null) {
    const jobId = walletAnchor?.jobId ?? generateCanonicalJobId();
    const expiresAt = new Date(Date.now() + 600_000).toISOString();
    const terms = {
      approvalExpiresAt: expiresAt, network, rail: PURCHASE_RAIL, listing, domain: { network, rail: PURCHASE_RAIL, chainIdentity, mode: 'public-chain-read' },
      buyer: { accountId, wallet: address }, seller: { payee, claim: seller }, price: { amountOs },
      protocol: { jobId, wireProfile, profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1', nativePayment: NATIVE_AGREEMENT_PAYMENT,
        sellerAgreementProjection: 'public-signed-create', ...(two ? { partyCheck: 'two-sided' } : {}) },
    };
    const state = { protocol: walletAnchor ? { stage: 'agreement-signing', walletAnchor } : { stage: 'seller-committed', paymentRequest: NO_PAYMENT_REQUEST, agreement: { ...agreementFor(address), artifact: { terms: { deadline: Date.parse(expiresAt) } } }, commitment: {} } };
    if (two) admission.seed(terms, state, Date.now());
    const { operation } = ops.createIdempotent({
      accountId, kind: 'purchase', jobId, terms, termsHash: contentHash(terms), idempotencyKey: key, request: request(address), state, status: walletAnchor ? 'agreement_pending' : 'approved',
      expiresAt,
    });
    savePaymentApproval(db, operation, Date.now());
    return operation.id;
  }

  function seed({ handedOff, key = 'paid', address = wallet, txHash = 'a'.repeat(64), height = 100, hint = 9_000_000, transfer = true } = {}) {
    const id = handedOff ?? approved(key, address);
    const row = { hash: txHash, nonce: 6, stage: 'broadcast-accepted', signedTransaction: { hash: txHash, content: { from: address, type: 'native', nonce: 6 } } };
    if (!handedOff) store.transaction(db, () => {
      coordinates.save({ operationId: id, kind: 'dem-transfer', network, from: address, target: payee, amountOs, nonceFence: 5, expectedNonce: 6, payload: {} });
      // The purchase service marks the order in the same step as the handoff.
      ops.transition(id, 'approved', 'payment_handoff', { data: { proofStart: checkpoint(height) },
        state: { protocol: { ...get(id).state.protocol, paymentRequest: HANDED_TO_WALLET } } });
    });
    cut('handoff');
    put(lane(address), row);
    cut('broadcast');
    put(intent(txHash), { ...row, stage: 'observed' });
    cut('intent');
    store.transaction(db, () => {
      coordinates.reportHash(id, txHash);
      coordinates.recordObservation(id, { txHash, chainMode: 'public-chain-read', txNonce: 6, txStatus: 'confirmed', slotConsumed: true, mismatches: [],
        observation: { status: 'included', txHash, blockNumber: hint, payer: address, payee, amountOs } }, true);
      const protocol = { revision: 5, progressGeneration: 3,
        ...(handedOff ? { stage: 'committed' } : { stage: 'delivered', delivery: { report: 'kept' } }),
        ...(transfer ? { transfer: { txHash, blockNumber: hint } } : {}) };
      ops.transition(id, 'payment_handoff', 'settled_verified', { state: { protocol } });
    });
    cut('settled');
    return id;
  }

  function prepareNext() {
    const jobId = '01ARZ3NDEKTSV4RRFFQ69G5FAV', artifact = { jobId };
    return approved('next', wallet, true, { jobId, artifact, logicalAddress: 'dacs3:agreement:' + jobId,
      writer: 'did:demos:agent:' + wallet, receiptContentHash: sha256Hex(canonicalize(artifact)) });
  }

  async function sendNext() {
    const { createAgreementCreateClaim } = await import('../../src/dacs/agreement-create-claim.mjs');
    const { scriptedNode } = await import('./agreement-create-node.mjs');
    const { issuedTransfer } = await import('./unpaid-world.mjs');
    const node = scriptedNode(), pins = { network, chainIdentity };
    const next = ops.findByKey(accountId, 'purchase', 'next');
    const { jobId, artifact, writer, logicalAddress, receiptContentHash } = next.state.protocol.walletAnchor;
    const scope = { ...pins, jobId, writer, logicalAddress, agreementHash: receiptContentHash, envelopeHash: sha256Hex(canonicalize(artifact)) };
    const nonce = node.nonce + 1, programName = 'agreement-' + jobId;
    const nativeAddress = deriveStorageAddress(wallet, programName, nonce);
    const { content } = buildStorageProgramCreatePayload({ from: wallet, storageAddress: nativeAddress, nonce, programName,
      logicalAddress, signedListing: artifact, timestamp: Date.now() });
    content.data[1].metadata.artifactKind = 'Agreement';
    const hash = sha256Hex(JSON.stringify(content));
    const claims = createAgreementCreateClaim({ db, ops, transaction: store.transaction, now: Date.now, pins,
      isStopped: no, sameProgress: (a, b) => canonicalize(a.state) === canonicalize(b.state), nextProgress: () => ({}) });
    assert.equal(JSON.parse(readRow(lane(wallet)).value).stage, 'observed');
    assert.deepEqual(coordinates.unresolvedForSender(wallet, next.id, ['payment_handoff', 'broadcast_reported', 'payment_uncertain', 'publication_handoff']), []);
    claims.claim(next, { planId: next.id, nonce, nativeAddress, requestHash: hash, scope });
    cut('claimed');
    const issued = issuedTransfer('broadcast-started', { hash, content }, pins);
    put(lane(wallet), issued);
    cut('next-lane');
    put(intent(hash), issued);
    cut('next-intent');
    node.take(issued.signedTransaction);
    assert.equal(node.broadcasts, 1);
    cut('sent');
  }

  function allowUnissuedCancel() {
    protocol.nativePaymentClaimed = no;
    protocol.cancelNativePayment = ({ id }, { payloadHash }) => {
      if (!readRow(id)) put(id, { payloadHash });
      cut('refusal');
      return { cancelled: JSON.parse(readRow(id).value).payloadHash === payloadHash };
    };
  }
  const args = operationId => ({ operationId, token: ops.handoffTokenFor(operationId) });
  const chain = { network, pinnedIdentity: chainIdentity, networkIdentity: () => ({ identity: chainIdentity }), getTransactionFees: () => 1n, getAddressBalance: () => 100000000000n,
    getAddressNonce: () => { stats.nonce++; return 5; } };
  bindPaymentReader(chain, read);
  const service = (create = createPurchaseService) => create({
    db, ops, store, coordinates, protocol, paymentInclusionMarginMs: 180_000, purchaseChecks: checks, purposes: { APPROVE_PURCHASE: 'test' }, feeCeilingOs: '10000000000',
    accounts: { listWallets: () => [{ address: wallet }] }, config: { demAmountEncoding: 'os-string' },
    chain,
    verifier: { verify: () => ({ ...listing, anchor: {}, transactable: true, payee, price: { amountOs }, evidence: { chainMode: 'public-chain-read' } }) },
  });
  function failedTransaction(id) {
    const saved = failedBody();
    if (saved) return saved;
    const { expectedNonce: nonce, payload } = coordinates.get(id);
    const content = nativePaymentContent({ from: wallet, to: payee, amount: amountOs, nonce, timestamp: payload.content.timestamp });
    const body = nodeTransactionAnswer(signedTransaction(content, failureSigner.signHex), { blockNumber: 101, status: 'failed' });
    put('failed-body', body);
    return body;
  }
  const prepare = key => ({ ...request(wallet), accountId, idempotencyKey: key });
  const look = id => { proofs.lookForProof(get(id)); return proofs.afterProof({ operation: get(id) }); };
  return { db, ops, store, protocol, coordinates, event, get, stats, proofs, checks, seed, approved, state, look, service, args, prepare,
    failedTransaction, prepareNext, sendNext, journal, allowFailedCancel, allowUnissuedCancel, refusals: id => readRow(id)?.saves,
    writes: () => readRow(lane(wallet))?.saves, held: () => paymentLaneHeld(source, wallet, 6) };
}

export function failureReader(w, id, kind, cut = () => {}) {
  const body = w.failedTransaction(id), txHash = body.hash;
  const client = {
    getNetworkInfo: () => releaseNetworkInfo(),
    getTransactionStatus: () => nodeInclusionAnswer(body, { state: kind === 'body' ? 'included' : 'failed' }),
    getTxByHash: () => body,
    getBlockByNumber: () => ({ number: 101, status: 'confirmed', content: { timestamp: Math.floor(Number(body.content.timestamp) / 1000), ordered_transactions: [txHash] } }),
  };
  w.allowFailedCancel();
  return w.service(options => createPurchaseService({
    ...options,
    chain: { ...options.chain, observeTransfer: async hash => withTransaction(await observePayDemTransferCore(hash, client), body), getTransaction: () => body },
    coordinates: { ...w.coordinates,
      reportHash(...args) { const result = w.coordinates.reportHash(...args); cut('reported'); return result; },
      recordObservation(...args) { const result = w.coordinates.recordObservation(...args); cut('failed'); return result; },
    },
    ops: { ...w.ops, record(...args) {
      w.ops.record(...args);
      if (args[1] === 'wallet_error') cut('error');
      if (args[1] === 'payment_failure_checked') cut('checked');
    } },
  }));
}

export async function failedPayment(w, id, cut, kind) {
  const service = failureReader(w, id, kind, cut), txHash = w.failedTransaction(id).hash;
  const answer = kind === 'error' ? { txHash: '0x' + txHash.toUpperCase(), walletError: 'TEST-result' } : { txHash };
  const reported = await service.reportWalletResult({ ...w.args(id), ...answer });
  assert.equal(reported.verification.outcome, 'execution_failed');
  cut('uncertain');
  assert.equal((await service.cancel({ accountId, operationId: id })).cancelled, false);
  assert.equal(w.held(), true);
  // A checked cancellation can also be present in a store opened for readback.
  const { nonceFence, reportedTxHash, observation } = w.coordinates.get(id);
  assert.deepEqual([reportedTxHash, observation.txHash, observation.txStatus], [txHash, txHash, 'failed']);
  w.store.transaction(w.db, () => {
    w.ops.record(id, 'payment_failure_checked', { txHash, nonceFence });
    cut('checked');
    w.ops.transition(id, 'payment_uncertain', 'cancelled', { data: { reason: CANCELLED_FAILED, txHash, nonceFence } });
  });
  cut('ended');
}

export function deliver(w, id, cut = () => {}) {
  w.state.prove = () => ({ state: 'not-checked', reason: 'evidence-unavailable' });
  w.protocol.recheck = (operation, coords) => {
    const protocol = { ...operation.state.protocol };
    if (protocol.delivery) return operation;
    if (!protocol.claim) {
      protocol.claim = { txHash: coords.reportedTxHash };
      w.ops.transition(id, 'settled_verified', 'settled_verified', { state: { protocol }, event: 'seller_claim', data: protocol.claim });
      cut('claim');
    }
    const saved = w.ops.transition(id, 'settled_verified', 'settled_verified', {
      state: { protocol: { ...protocol, stage: 'delivered', delivery: { report: 'kept' } } }, event: 'seller_delivery',
    });
    cut('delivery');
    return saved;
  };
  return w.service().protocolRecheck(w.args(id));
}
