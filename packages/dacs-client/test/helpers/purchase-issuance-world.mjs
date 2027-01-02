// Offline snapshots only. No wallet journal is opened. The node serves one fixed signed CREATE.
import { randomUUID } from 'node:crypto';
import { finalityCommitmentAddress, contentHash, createFixedPriceAgreementSigningPlan, fixedPriceAgreementSignedBytes, sha256Hex } from '@kynesyslabs/dacs';
import * as client from '@kynesyslabs/dacs-client';
import { createEphemeralWallet } from '../fixtures/wallet.mjs';
import { bindFixture } from '../fixtures/tp1-authority-reader.mjs';
import { BLOCK_SECONDS, IDENTITY, scriptedNode } from './agreement-create-node.mjs';
import { openDatabase, transaction, isUniqueViolation } from './purchase-integrity-database.mjs';
import { readOnlyBoundary } from './read-only-boundary.mjs';
import { agreementTerms } from '../../src/dacs/purchase-protocol.mjs';
import { OFFLINE_AGREEMENT_PROFILE } from '../../src/dacs/protocol-purchases.mjs';
import { NATIVE_AGREEMENT_PAYMENT } from '../../src/dacs/native-agreement-payment-consumer.mjs';
import { createDevnetNativeCommitmentCapability, DEVNET_NATIVE_COMMITMENT_MARKER } from '../../src/devnet-demo/commitment-consumer.mjs';
import { createDemosSr2Adapter, createInMemoryDemosSr2Journal } from '../../src/dacs/demos-sr2-adapter.mjs';
import { planRequestHash, sendRequest } from '../../src/dacs/agreement-create-delivery.mjs';
import { BARE_HASH_DOMAIN } from '../../src/dacs/transaction-signature-domain.mjs';
import { createDevnetAgreementTransport, DEVNET_AGREEMENT_KIND, nativeWalletLaneKey } from '../../src/wallet/devnet-native-transport.mjs';
import { keyCallLane, walletLane, walletLaneKey } from '../../src/wallet/wallet-lane.mjs';
import { createKeylessPurchaseSource } from '../../src/wallet/keyless-purchase-source.mjs';
import { approvedPins } from '../../src/wallet/approved-record-pins.mjs';
import { storageFeeOs } from '../../src/wallet/signed-write-fees.mjs';

const rail = 'demos-native:DEM', feeCeilingOs = '50000000000', price = { amount: '1', amountOs: '1000000000' };
const { binding, currentLocal } = await bindFixture();
const admission = { binding, currentLocal };

function order(buyer, seller, jobId) {
  const party = (role, wallet) => ({ role, primaryClaim: wallet.claim, bundleHash: 'e'.repeat(64),
    vetRecordRef: { anchor: { kind: 'https', locator: 'https://example.invalid/vet' }, contentHash: 'f'.repeat(64) } });
  const draft = { payeeBoundAgreementVersion: '1', derivedFromPattern: 'fixed-price', jobId,
    listingRef: { listingId: 'TEST-listing', version: 1, contentHash: 'c'.repeat(64) }, generatedAt: BLOCK_SECONDS * 1000,
    parties: [party('buyer', buyer), party('seller', seller)], terms: { price: { currency: 'DEM', amount: price.amount }, rail: { railId: rail, railVersion: 1 },
      payoutBindings: [{ payeeAddress: seller.address, phaseIndex: 2, railId: rail }], deliverable: { deliverableType: 'storage-program', hash: 'd'.repeat(64) }, deadline: Date.now() + 7200000 } };
  const bytes = fixedPriceAgreementSignedBytes(createFixedPriceAgreementSigningPlan(draft));
  return { ...draft, signatures: [buyer, seller].map(w => ({ party: w.claim, algorithm: 'ed25519', value: w.signBytes(bytes).toString('base64url') })) };
}

function signedCreate(buyer, unsigned) {
  const account = buyer.address, create = unsigned.data[1];
  const edit = (type, operation, amount) => ({ type, operation, isRollback: false, account, txhash: '', amount });
  const content = { ...unsigned, reference_block: 6, from_ed25519_address: account,
    transaction_fee: { network_fee: '1000000000', rpc_fee: '0', additional_fee: '0', rpc_address: null },
    gcr_edits: [edit('balance', 'remove', price.amountOs),
      { type: 'storageProgram', target: unsigned.to, isRollback: false, txhash: '', context: { operation: 'CREATE_STORAGE_PROGRAM', sender: account, data: { variables: create, metadata: create.metadata } } },
      edit('balance', 'remove', price.amountOs), edit('nonce', 'add', 1)] };
  const hash = sha256Hex(JSON.stringify(content));
  return { hash, content, signature: { type: 'ed25519', data: buyer.signHex(hash) } };
}

// storageProgramAnchor saves its storage plan and approved debit alongside the original request.
function walletApproval(request) {
  const c = request.transaction.content, op = c.data[1], exactStorageBytes = JSON.stringify(op.data);
  const fee = storageFeeOs(op.data);
  return { ...request, storageAddress: c.to, programName: op.programName, nonce: c.nonce, storageBytes: Buffer.byteLength(exactStorageBytes),
    storageFeeOs: String(fee), exactCreate: JSON.stringify(op), exactStorageBytes, data: JSON.stringify(c.data),
    debit: { storageFeeOs: String(fee), gasOs: '1000000000', networkFeeOs: '1000000000', rpcFeeOs: '0', additionalFeeOs: '0', totalOs: String(fee + 2000000000n) } };
}

export async function issuanceWorld(t, { keyless = false, restored = false, called = !restored, shared, jobId = '01M5YKPJG0248H248H248H248H' } = {}) {
  const buyer = createEphemeralWallet(), seller = createEphemeralWallet(), node = scriptedNode(buyer);
  const wallet = buyer.address, accountId = 'local:' + wallet, operationId = randomUUID();
  const expected = keyless ? approvedPins(binding) : { network: 'testnet', chainIdentity: IDENTITY, pinVersion: 'TEST-pin', endpoint: 'https://rpc.invalid/', transportAuthority: 'TEST-owner' };
  const { network, endpoint: rpcUrl, chainIdentity } = expected;
  const context = keyless ? { network, ...currentLocal() } : { network, endpoint: rpcUrl, transportAuthority: expected.transportAuthority, connectionId: randomUUID() };
  node.chainIdentity = chainIdentity;
  const rows = shared?.rows ?? new Map(), writes = shared?.writes ?? [], world = { rows, writes, node, coords: null, relay: 'unsigned' };
  const journal = shared?.journal ?? { get: async key => structuredClone(rows.get(key)), entries: async () => { world.onRead?.(); return structuredClone([...rows]); },
    put: async key => { writes.push(key); throw Error('unexpected write'); }, withWalletLock: async (key, fn) => fn() };
  journal.appendUnderLock = journal.put;
  journal.withOwnedOrAcquiredLane = journal.withWalletLock;
  const owner = { currentLocal, fetchImpl: node.fetch, getContext: () => ({ ...context }),
    acquireConnectionFence: async () => ({ context: { ...context }, release() {} }) };
  const source = keyless ? (await createKeylessPurchaseSource({ admission, owner, journal, stopped: () => false, feeCeilingOs })).sourceCapability
    : createDevnetAgreementTransport({ boundary: readOnlyBoundary, expected, journal, fetchImpl: node.fetch, transportOwner: owner });
  t.after(() => source.close());
  const plans = createInMemoryDemosSr2Journal(), adapter = createDemosSr2Adapter({ rpcUrl, journal: plans, sourceCapability: source });
  const artifact = order(buyer, seller, jobId), agreementHash = contentHash(artifact), logicalAddress = 'dacs3:agreement:' + jobId;
  const intent = { artifact, artifactKind: 'Agreement', jobId, logicalAddress, writer: buyer.claim, receiptContentHash: agreementHash };
  const { planId } = await adapter.planWrite(intent);
  const handoff = await adapter.takeStorageAnchorHandoff({ planId, walletAddress: wallet, network });
  const approved = sendRequest(network, intent, DEVNET_AGREEMENT_KIND, handoff).params[0];
  const signedTransaction = signedCreate(buyer, approved.transaction.content), { hash, content: { nonce, to } } = signedTransaction;
  const lane = walletLane({ network, chainIdentity, address: wallet });
  const record = { hash, nonce, signedTransaction, networkBinding: await source.observeBinding() };
  const walletRecord = { hash, nonce, signedTransaction, stage: 'broadcast-started', lane,
    approved: restored ? approved : walletApproval(approved), signatureDomain: BARE_HASH_DOMAIN };
  node.created.push(signedTransaction);
  node.nonce = nonce;
  await adapter.adoptWalletAuthorization({ planId, walletRecord, domain: BARE_HASH_DOMAIN });
  const anchorReceipt = await adapter.write({ ...intent, transactionHash: hash });
  const observed = await adapter.read(logicalAddress, { expectedWriter: buyer.claim, expectedArtifactKind: 'Agreement' });
  const plan = plans.get(planId), nativeKey = nativeWalletLaneKey(expected, wallet), intentKey = 'devnet/native-transfer/' + hash;
  function remember(tx, requestHash, withCall) {
    const bytes = Buffer.from(JSON.stringify(tx)), artifactHash = sha256Hex(bytes), passId = randomUUID();
    const historyKey = ['eb', encodeURIComponent(nativeKey), artifactHash, passId, 'signed'].join('/');
    rows.set(historyKey, { lane: nativeKey, artifactHash, passId, state: 'signed', kind: 'create', paidWrite: true,
      debitOs: '0', operationId: randomUUID(), pinVersion: expected.pinVersion, bytes: bytes.toString('base64') });
    const callKey = walletLaneKey(keyCallLane({ ...expected, address: wallet, nativeAddress: tx.content.to }));
    if (withCall) rows.set(callKey, { stage: 'key-called', requestHash, nonce: tx.content.nonce, requestId: randomUUID(),
      hash: tx.hash, contentJson: JSON.stringify(tx.content), referenceBlock: tx.content.reference_block });
    return { callKey, historyKey };
  }
  const { callKey } = remember(signedTransaction, planRequestHash(network, plan), called);
  rows.set('sr2/adapter/' + planId, plan);
  rows.set(walletLaneKey(lane), { ...walletRecord, stage: 'broadcast-accepted', anchorReceipt: observed.receipt, observation: 'native-read-visible' });
  const receipt = { hash, nonce, blockNumber: Number(anchorReceipt.blockRef.height), blockHash: anchorReceipt.blockRef.id, payer: wallet, payee: to,
    amount: signedTransaction.content.amount, network, chainIdentity, attribution: 'tuple-only', finality: 'not-established', commitmentOnChain: false };
  for (const key of [nativeKey, intentKey]) rows.set(key, structuredClone({ ...record, stage: 'observed', receipt }));
  const expiresAt = new Date(Date.now() + 3600000).toISOString();
  const terms = { network, rail, approvalExpiresAt: expiresAt, buyer: { accountId, wallet }, seller: { claim: seller.claim, payee: seller.address },
    listing: artifact.listingRef, price, domain: { network, rail, mode: 'public-chain-read', chainIdentity },
    protocol: { profile: OFFLINE_AGREEMENT_PROFILE, jobId, transportBinding: source.transportBinding, sellerCommitment: DEVNET_NATIVE_COMMITMENT_MARKER,
      sellerAgreementProjection: 'public-signed-create', nativePayment: NATIVE_AGREEMENT_PAYMENT } };
  const agreement = { artifact, terms: agreementTerms(artifact), hash: agreementHash, anchorReceipt, signedProjection: signedTransaction,
    ref: { anchor: { kind: 'storage-program', locator: logicalAddress }, contentHash: agreementHash } };
  const address = finalityCommitmentAddress(jobId);
  const state = { protocol: { stage: 'seller-committed', agreement, walletAnchor: intent, walletAnchorClaimed: true,
    planned: { plan: { agreementHash }, draft: artifact, anchorAddress: logicalAddress },
    commitment: { address, ref: { anchor: { kind: 'storage-program', locator: address }, signer: seller.claim, contentHash: 'a'.repeat(64) },
      signer: seller.claim, contentHash: 'a'.repeat(64), committedAt: Date.now(), verifiedAt: new Date().toISOString() },
    sellerReceipt: { agreementHash, reservedMaximumOs: '1000003000' } } };
  world.operation = structuredClone({ kind: 'purchase', accountId, id: operationId, terms, termsHash: contentHash(terms), expiresAt, state, status: 'awaiting_approval' });
  const claim = { planId, logicalAddress, agreementHash, nonce, nativeAddress: to, requestHash: planRequestHash(network, plan), feeCeilingOs };
  world.events = [['created', { status: 'agreement_pending' }], ['protocol_wallet_anchor_intent', { logicalAddress, agreementHash }],
    ['protocol_wallet_anchor_claimed', claim], ['protocol_agreement', { outcome: 'anchored' }], ['protocol_agreement_public_projection_retained', {}],
    ['protocol_commitment', { outcome: 'verified' }]].map(([type, data], seq) => ({ type, data, seq: seq + 1, at: new Date().toISOString() }));
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const config = { now: () => world.now ?? Date.now(), db: { prepare: sql => /FROM approvals\b/i.test(sql) ? { get: () => world.approval } : db.prepare(sql) }, store: { transaction, isUniqueViolation }, admission, feeCeilingOs, chain: { getTransactionFees: async () => 1n },
    ops: { get: (owner, id) => owner === accountId && id === operationId ? structuredClone(world.operation) : null, history: () => structuredClone(world.events) },
    coordinates: { get: () => structuredClone(world.coords) }, buyerAccess: { assertWallet(address) { if (address !== wallet || world.denied) throw Error('closed'); } },
    receiptFeeCeilings: { payFeeCeilingOs: '1000', anchorFeeCeilingOs: '2000' }, buyerMandateCapOs: '100000000000',
    dacsProtocol: { walletAgreement: { rpcUrl, network, journal, sourceCapability: source, bridgeFor: () => { throw Error('unexpected wallet'); } },
      nativeSellerCommitment: createDevnetNativeCommitmentCapability({ authority: 'TEST-RUN-create000000' }),
      nativeAgreementPayment: source, signedLane: () => world.relay } };
  const protocol = client.createProtocolPurchases(config);
  const read = (overrides = {}) => client.readPurchaseIssuance({ protocol, accountId, operationId, ...overrides });
  const pay = (op = structuredClone(world.operation)) => protocol.readIssued(op, { forPayment: true });
  // Rebuild both readers over the saved journal without staging another order.
  async function readFrom(journal, walletJournal = journal) {
    const sourceCapability = createDevnetAgreementTransport({ boundary: readOnlyBoundary, expected, journal, fetchImpl: node.fetch, transportOwner: owner });
    try {
      const walletAgreement = { ...config.dacsProtocol.walletAgreement, journal: walletJournal, sourceCapability };
      const dacsProtocol = { ...config.dacsProtocol, walletAgreement, nativeAgreementPayment: sourceCapability };
      const reader = client.createProtocolPurchases({ ...config, dacsProtocol });
      return [await read({ protocol: reader }), await reader.readIssued(structuredClone(world.operation), { forPayment: true })];
    } finally { sourceCapability.close(); }
  }
  const proof = { agreementCreate: { status: 'on-chain', txHash: hash, nonce }, payment: { status: 'never-issued' } };
  const gate = { status: 'readback-only', noResend: true, records: [{ status: 'finalized', observation: 'native-read-visible',
    hash, nonce, agreementHash, wallet, jobId, operationId, purchaseId: operationId }] };
  async function earlier({ used = false, withCall = false } = {}) {
    const priorJob = '01M5YKPJG0248H248H248H248G', artifact = order(buyer, seller, priorJob);
    const prior = { ...intent, artifact, jobId: priorJob, logicalAddress: 'dacs3:agreement:' + priorJob, receiptContentHash: contentHash(artifact) };
    const priorPlans = createInMemoryDemosSr2Journal();
    const planner = createDemosSr2Adapter({ rpcUrl, journal: priorPlans, sourceCapability: source });
    node.nonce = nonce - (used ? 2 : 1);
    const { planId } = await planner.planWrite(prior);
    const handoff = await planner.takeStorageAnchorHandoff({ planId, walletAddress: wallet, network });
    node.nonce = nonce;
    const tx = signedCreate(buyer, handoff.unsignedTransaction.content);
    const keys = remember(tx, planRequestHash(network, priorPlans.get(planId)), withCall);
    const block = { number: 20, hash: node.blockHash(20) }, oldNonce = tx.content.nonce;
    const old = { ...record, nonce: oldNonce, hash: tx.hash, signedTransaction: tx, stage: 'failed',
      closing: { build: '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a', forks: { l2psSettlement: 0, referenceBlockRoom10: true }, block: used ? null : block },
      failure: used ? { blockNumber: 6, blockHash: node.blockHash(6), nonceFence: oldNonce - 1, usedByFailure: true }
        : { blockNumber: block.number, nonceFence: oldNonce - 1 } };
    const key = 'devnet/native-transfer/' + tx.hash;
    rows.set(key, old);
    return { ...keys, key, old };
  }
  return Object.assign(world, { journal, read, pay, readFrom, proof, gate, protocol, config, nativeKey, intentKey, walletKey: walletLaneKey(lane), planId, callKey, earlier });
}
