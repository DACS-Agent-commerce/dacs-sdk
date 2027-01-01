// Native purchases taken through the real public purchase and protocol factories, the shipped operations, approval
// challenge and coordinate stores, and a durable wallet journal: the buyer approves, the active handoff saves its
// coordinates and event, and the active lane read issues the one-time wallet guard. Only the verifier, the service's
// chain reads, the seller endpoint and the two fresh chain readbacks (retained-native-readback-stand-ins.mjs) are
// stand-ins. The service's chain reads transfers through the native source's own chain reader over the passive node.
// Import it after installing those stand-ins.
import { savePaymentApproval } from './payment-approval.mjs';

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize, contentHash, finalityCommitmentAddress, fixedPriceAgreementLogicalAddress, generateCanonicalJobId, logicalToStorageProgramName, sha256Hex } from '@kynesyslabs/dacs';
import { TESTNET_PROFILE_TP1 } from '@kynesyslabs/dacs/wire';
import { buildNativeTransferPayload } from '../../src/dacs/wallet-transactions.mjs';
import { HANDED_TO_WALLET, intentFor, laneFor, NO_PAYMENT_REQUEST, transfer } from './unpaid-world.mjs';
import { nodeInclusionAnswer, nodeTransactionAnswer, signedTransaction } from '../../../../test/helpers/node-transaction-answer.mjs';
import * as client from '../../src/index.mjs';
import { createDevnetNativeCommitmentCapability } from '../../src/devnet-demo/commitment-consumer.mjs';
import { NATIVE_AGREEMENT_PAYMENT } from '../../src/dacs/native-agreement-payment-consumer.mjs';
import { SELLER_SR2_PUBLIC_PROJECTION } from '../../src/dacs/seller-sr2-agreement-consumer.mjs';
import { openDurableWalletJournal } from '../../src/wallet/durable-journal.mjs';
import { nativeWalletLaneKey, registerHeldTransportFacade } from '../../src/wallet/devnet-native-transport.mjs';
import { createEffectHistory } from '../../src/wallet/effect-history.mjs';
import { walletLane, walletLaneKey } from '../../src/wallet/wallet-lane.mjs';
import { walletPaymentContent } from './signed-transfer.mjs';
import { releaseNetworkInfo } from './network-info.mjs';
import { passiveNativeWorld, IDENTITY, NOW } from './passive-native-world.mjs';
import { FIXTURE_RECEIPT_LIMITS as RECEIPT_LIMITS, setPurchaseAdmission } from './wire-client-fixture.mjs';
import { createEphemeralWallet } from '../fixtures/wallet.mjs';
import { bindFixture, createAuthorityFixture } from '../fixtures/tp1-authority-reader.mjs';

export { IDENTITY, NOW };
const HANDOFF_SECRET = 'TEST-'.repeat(8);
const APPROVAL_ORIGIN = 'https://portal.example.invalid';
const APPROVAL_PURPOSE = 'approve-purchase';
const AUTHORITY = 'TEST-RUN-retained-lane0';
const LISTING_HASH = 'e'.repeat(64);
const PRICE = { amount: '2.5', amountOs: '2500000000' };
const NODE_BLOCK = 7;
// The node answers of `world.node.set(purchase, { hash, mode })`.
const NODE_MODES = Object.freeze({ executed: { state: 'included', status: 'confirmed' }, pending: { state: 'pending', status: 'confirmed' },
  'not-found': { state: 'unknown', status: 'confirmed' }, failed: { state: 'failed', status: 'failed' } });
export const DAY_MS = 24 * 60 * 60 * 1000;
const iso = (ms) => new Date(ms).toISOString();

// A retained Agreement CREATE receipt that decodeDemosAnchorReceiptProof accepts, at a decimal-string nonce.
function anchorReceipt({ logicalAddress, nativeAddress, writer, txHash, nonce }) {
  const proof = { proofVersion: '1', chainIdentity: IDENTITY, writer, operation: 'create', signedTransactionHash: sha256Hex(`TEST-signed:${txHash}`), finalityProofHash: sha256Hex(`TEST-final:${txHash}`),
    nativeRead: { programName: logicalToStorageProgramName(logicalAddress), valueHash: sha256Hex(`TEST-value:${txHash}`), observedAt: NOW - 120_000 } };
  return { receiptVersion: '1', substrate: 'demos', finalityProfile: 'demos-bft-confirmed-native-read', state: 'finalized', observationDisposition: 'established',
    logicalAddress, nativeAddress, contentHash: sha256Hex(`TEST-agreement:${txHash}`), transactionRef: { kind: 'demos-storage-program', value: txHash },
    writer, nonce: String(nonce), observedAt: NOW - 120_000, blockRef: { id: sha256Hex(`TEST-block:${txHash}`), height: '5', timestamp: NOW - 120_000 },
    evidence: { kind: 'demos-bft-write-proof-v1', value: Buffer.from(canonicalize(proof)).toString('base64url') } };
}

// The native transfer content of a handoff's saved tuple, as the wallet signs it and the node returns it.
export const transferContent = ({ from, target, amountOs, expectedNonce }) => ({ type: 'native', from, from_ed25519_address: from, to: target, amount: amountOs,
  nonce: expectedNonce, timestamp: NOW, data: ['native', { nativeOperation: 'send', args: [target, amountOs] }] });

// A one-shot hold: `take()` signals `reached` and waits for `release()`.
function createHold() {
  let entered, release;
  const released = new Promise((resolve) => { release = resolve; });
  const reached = new Promise((resolve) => { entered = resolve; });
  return { reached, release, take: async () => { entered(); await released; } };
}

// The source as a purchase flow gets it when another process sends: every member but `rpc`, registered as the source is.
function withoutRpc(inner, members) {
  const source = Object.freeze({ ...Object.fromEntries(Object.entries(inner).filter(([name]) => name !== 'rpc')), ...members?.(inner) });
  registerHeldTransportFacade(source, inner);
  return source;
}

// Each close runs once; a later call resolves with the first one's outcome.
const closeOnce = (close) => { let closing = null; return () => (closing ??= Promise.resolve().then(close)); };

/**
 * Builds the world. `handoffTtlMs` is the operations store's handoff lifetime; with `fileBacked` the purchase database is a
 * file beside the journal, so `restart()` reopens both. `pinVersion` is the source's pin label, `ownRpc: false` gives the purchase
 * flow a source without `rpc`, with the members `sourceMembers(source)` replaced, and `signedLane` and `closePayment` are the protocol's relay
 * reader and close, `nonceSlotProof` the service's config member. `existing`, `{ directory, wallet: { address } }`, opens the files of another process's file-backed world instead of
 * making new ones, and leaves them. Returns the stores, `verifier`, both public factories, counters (stop reads,
 * buyer access, seller lookups, identity reads, journal gets, source journal `entries()` calls, broadcasts), the authority
 * fixture, `seedCommitted`, `handOff` (approval and handoff) and `issue(key, {createNonce})` (also the one-time guard),
 * `compose(options)` and `serviceWith(protocol)` for other compositions over the same stores, `holdJournalGet()`,
 * `holdEntries()`, `holdNodeRead()`, `failEntries()`, `node` (`set`, `answer`), `sendRecorded`, `recordPasses`, `claimRow`, `reportPortal`,
 * `reportWalletError`, `restart()`, `rows()` and `effects()`. `stop`, `twoSidedVet` (the two-sided check the next `restart()` composes with), `observedIdentity`, `chainNonce`, `networkInfo`, `head` (the node's last block) and `sourceNonce` (what the
 * source's node answers when it differs from the service's chain) are read live, and so is `clock`, the time the stores and both
 * factories read. `binding` is their admission binding. `deadline` of `seedCommitted`, `handOff` and `issue` is the deadline of the purchase's signed Agreement.
 */
export async function retainedLaneWorld(t, standIns, { handoffTtlMs = DAY_MS, fileBacked = false, pinVersion, ownRpc = true, sourceMembers, signedLane, closePayment, nonceSlotProof, existing = null, buyerWallet, seller: existingSeller } = {}) {
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  const authority = createAuthorityFixture();
  const { binding, currentLocal } = await bindFixture({ readAuthority: async (scope) => ({ ...await authority.read(scope),
    participants: scope.participants.map((claim) => ({ claim, profile: binding.profile, modules: TESTNET_PROFILE_TP1.tuple })) }) });
  const admission = { binding, currentLocal };
  const wallet = existing?.wallet ?? buyerWallet ?? createEphemeralWallet(), seller = existingSeller ?? createEphemeralWallet();
  const directory = existing?.directory ?? mkdtempSync(join(tmpdir(), 'retained-native-lane-')), journalPath = join(directory, 'journal.sqlite');
  const databasePath = fileBacked ? join(directory, 'purchases.sqlite') : ':memory:';
  const counters = { stopReads: 0, buyerAccess: 0, sellerLookups: 0, identityReads: 0, journalGets: 0, entries: 0, broadcasts: 0 };
  const holds = { journalGet: null, entries: null, nodeRead: null, failEntries: false };
  const answers = new Map();
  let applyNode = () => {}, handles = [];
  const world = { price: PRICE, accountId: null, wallet, seller, verifier: null, directory, journalPath, counters, standIns, stop: false, observedIdentity: IDENTITY, chainNonce: 0, networkInfo: releaseNetworkInfo(), clock: NOW, authority, binding };
  const closeHandles = async () => { for (const close of handles) await close(); };
  t.after(async () => {
    for (const hold of [holds.journalGet, holds.entries, holds.nodeRead]) hold?.release();
    try { await closeHandles(); } finally { if (!existing) rmSync(directory, { recursive: true, force: true }); }
  });
  const stopped = () => { counters.stopReads++; return world.stop; };
  // The host's one Listing verifier, for prepare and the protocol's eligibility reads. A seller is reached only after a fresh
  // eligibility read and its discovery read, so `sellerLookups` counts the fresh reads.
  const verifier = { verify: async (query) => {
    if (query.fresh) counters.sellerLookups++;
    return { transactable: true, payee: seller.address, price: world.price, contentHash: LISTING_HASH, anchor: { kind: 'storage-program', locator: 'TEST-locator' }, checks: [], evidence: { chainMode: 'public-chain-read' } };
  } };
  world.verifier = verifier;
  const commitment = createDevnetNativeCommitmentCapability({ authority: AUTHORITY });

  // Opens the journal (`mode`) and the purchase database, closing the journal again when the database cannot open.
  function openFiles(mode) {
    const durable = openDurableWalletJournal({ path: journalPath, mode });
    try {
      const db = new DatabaseSync(databasePath);
      // A purchase file database needs the durability the purchase store requires of it.
      if (fileBacked) db.exec('PRAGMA synchronous = EXTRA');
      db.exec(client.TWO_SIDED_PURCHASE_SCHEMA);
      return { durable, db };
    } catch (error) { durable.close(); throw error; }
  }

  // Composes the source, stores, chain and both public factories over the open files and puts them on `world`.
  function compose({ durable, db }) {
    // The journal the source and the lookup read: `entries()` is counted, and can be held or failed once.
    const sourceJournal = { ...durable, async entries() {
      counters.entries++;
      if (holds.entries) { const hold = holds.entries; holds.entries = null; await hold.take(); }
      if (holds.failEntries) { holds.failEntries = false; throw new Error('TEST-entries-failed'); }
      return durable.entries();
    } };
    const native = passiveNativeWorld({ journal: sourceJournal, pinVersion, onFetch: async (message, signal, data) => {
      if (world.readNode) return world.readNode(message, data, signal);
      if (message === 'getTransactionStatus' && holds.nodeRead) { const hold = holds.nodeRead; holds.nodeRead = null; await hold.take(); }
      if (message === 'getNetworkInfo') return Response.json({ result: 200, response: world.networkInfo });
      // The source's node reports the same payer nonce as the service's chain, unless `sourceNonce` is set.
      if (message === 'getLastBlockNumber' && world.head !== undefined) return Response.json({ result: 200, response: world.head });
      return message === 'getAddressNonce' ? Response.json({ result: 200, response: world.sourceNonce ?? world.chainNonce }) : undefined;
    } });
    const source = ownRpc ? native.source : withoutRpc(native.source, sourceMembers);
    applyNode(native);
    handles = [closeOnce(() => native.source.close()), closeOnce(() => durable.close()), closeOnce(() => db.close())];
    let relay;
    world.relayDb = () => {
      if (!relay) {
        relay = new DatabaseSync(join(directory, 'relay.sqlite'));
        handles.push(closeOnce(() => relay.close()));
        relay.exec('PRAGMA synchronous = EXTRA; PRAGMA busy_timeout = 10000');
      }
      return relay;
    };
    const store = client.createSqlitePurchaseStore(), now = () => world.clock;
    const accounts = client.createLocalPurchaseAccount({ db, store, wallet: wallet.address, now });
    const ops = client.createPurchaseOperations({ db, store, handoffSecret: HANDOFF_SECRET, handoffTtlMs, now });
    const challenges = client.createPurchaseChallenges({ db, store, origin: APPROVAL_ORIGIN, purpose: APPROVAL_PURPOSE, ttlMs: 300_000, now });
    const coordinates = client.createCoordinateStore({ db, now });
    const journal = { ...native.journal, async get(key) {
      counters.journalGets++;
      if (holds.journalGet) { const hold = holds.journalGet; holds.journalGet = null; await hold.take(); }
      return native.journal.get(key);
    } };
    // The source's own transfer reader, with a canned observation and body for a hash `node.answer` names.
    const reader = native.source.chainReader();
    const chain = { network: 'testnet', evidenceMode: 'public-chain-read', pinnedIdentity: IDENTITY, getAddressBalance: async () => 10n ** 20n, getTransactionFees: async () => 1n,
      networkIdentity: async () => { counters.identityReads++; return { identity: world.observedIdentity, mode: 'public-chain-read' }; },
      getAddressNonce: async () => world.chainNonce, broadcastTransaction: async () => { counters.broadcasts++; },
      observePurchaseTransfer: async (hash, options) => answers.get(hash)?.observation ?? reader.observePurchaseTransfer(hash, options),
      observeTransfer: async (hash, options) => answers.get(hash)?.observation ?? reader.observeTransfer(hash, options),
      getTransaction: async (hash, options) => answers.get(hash)?.body ?? reader.getTransaction(hash, options),
      observePassiveTransfer: reader.observePassiveTransfer, observeRetainedTransfer: reader.observeRetainedTransfer,
      findTransferAtNonce: (address, nonce, options) => reader.findTransferAtNonce(address, nonce, options) };
    const factoryOptions = ({ passiveOnly, withStop }) => ({ db, ops, coordinates, store, admission, now, ...(withStop ? { stopped } : {}),
      ...(passiveOnly ? { passiveOnly } : { feeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS }) });
    // The public purchase service over these stores with `protocol`, which may be any object or null.
    const serviceWith = (protocol, { passiveOnly = false, withStop = true, paymentInclusionMarginMs = 180_000, purchaseChecks } = {}) => client.createPurchaseService({ paymentInclusionMarginMs, ...(purchaseChecks && { purchaseChecks }), ...factoryOptions({ passiveOnly, withStop }), accounts, verifier, chain, protocol,
      challenges, purposes: { APPROVE_PURCHASE: APPROVAL_PURPOSE }, config: { demAmountEncoding: 'os-string', publicOrigin: APPROVAL_ORIGIN, nonceSlotProof } });
    // Both public factories over these stores; `passiveOnly` omits the fee ceiling and the protocol's chain.
    const composeFactories = ({ passiveOnly = false, withStop = true } = {}) => {
      const protocol = client.createProtocolPurchases({ ...factoryOptions({ passiveOnly, withStop }), ...(passiveOnly ? {} : { chain }), ...RECEIPT_LIMITS, buyerAccess: { assertWallet() { counters.buyerAccess++; } },
        listingVerifier: verifier, service: { kind: 'fixed-text' },
        dacsProtocol: { ...(world.twoSidedVet && { twoSidedVet: world.twoSidedVet }), walletAgreement: { sourceCapability: source, network: 'testnet', rpcUrl: source.pins.endpoint, journal, bridgeFor: () => ({}) },
          nativeSellerCommitment: commitment, nativeAgreementPayment: source, ...(signedLane === undefined ? {} : { signedLane }), ...(closePayment === undefined ? {} : { closePayment }) } });
      return { protocol, service: serviceWith(protocol, { passiveOnly, withStop }) };
    };
    Object.assign(world, { db, ops, coordinates, accountId: accounts.accountId, native, journal, durable, chain, serviceWith, compose: composeFactories }, composeFactories());
  }
  compose(openFiles(existing ? 'open' : 'create'));

  // Closes the source, the journal and the database, reopens both files and composes everything again over them; the
  // wallet and seller identities stay. Only with `fileBacked`.
  world.restart = async () => {
    if (!fileBacked) throw new Error('TEST restart needs a file-backed world');
    await closeHandles();
    handles = [];
    compose(openFiles('open'));
    return world;
  };

  // A native purchase in `status` with its retained Agreement and seller commitment, as commitment readback leaves it,
  // and its CREATE's broadcast-accepted wallet lane at `createNonce`.
  world.seedApproval = async (key, { status = 'awaiting_approval', createNonce = 1, expiresAt = iso(NOW + 1_800_000), deadline, amountOs, twoSided = false, seedOrder } = {}) => {
    const jobId = generateCanonicalJobId(), logicalAddress = fixedPriceAgreementLogicalAddress(jobId);
    const nativeAddress = 'stor-' + sha256Hex(logicalAddress).slice(0, 40);
    const artifact = { jobId, terms: { deadline: deadline === undefined ? Date.parse(expiresAt) : deadline } };
    const row = transfer('observed', 'storageProgram', wallet.address, 'Agreement', {
      nonce: createNonce, timestamp: NOW - 120_000, to: nativeAddress, sign: signHex, data: artifact, submissionStage: 'broadcast-accepted',
      programName: logicalToStorageProgramName(logicalAddress), binding: await world.native.source.observeBinding(),
      transportBinding: world.native.source.transportBinding,
    });
    const { hash: txHash, signedTransaction: { content } } = row;
    const receipt = anchorReceipt({ logicalAddress, nativeAddress, writer: wallet.claim, txHash, nonce: createNonce });
    const price = amountOs === undefined ? world.price : { ...world.price, amountOs };
    const wireProfile = { ...world.binding.profile, chainIdentity: IDENTITY };
    const terms = { approvalExpiresAt: expiresAt, buyer: { accountId: world.accountId, wallet: wallet.address }, seller: { claim: seller.claim, payee: seller.address }, price, network: 'testnet', rail: 'demos-native:DEM',
      listing: { listingId: 'TEST-listing', version: 1, contentHash: LISTING_HASH }, domain: { network: 'testnet', rail: 'demos-native:DEM', mode: 'public-chain-read', chainIdentity: IDENTITY },
      protocol: { ...(twoSided ? { partyCheck: 'two-sided' } : {}), profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1', nativePayment: NATIVE_AGREEMENT_PAYMENT, sellerAgreementProjection: SELLER_SR2_PUBLIC_PROJECTION, jobId, wireProfile, transportBinding: world.native.source.transportBinding } };
    const commitmentAddress = finalityCommitmentAddress(jobId);
    const sellerCommitment = { address: commitmentAddress, contentHash: sha256Hex(`TEST-commitment:${key}`), signer: seller.claim, committedAt: iso(NOW - 90_000), verifiedAt: iso(NOW - 60_000), substrate: 'source-native-one-node' };
    const agreement = { artifact, hash: receipt.contentHash, ref: { anchor: { kind: 'storage-program', locator: logicalAddress }, contentHash: receipt.contentHash },
      anchorReceipt: receipt, signedProjection: { hash: txHash, content }, terms: { payee: seller.address, price: { amountOs: price.amountOs } } };
    const state = { preparedVerification: { evidence: { chainMode: 'public-chain-read' } },
      protocol: { stage: 'seller-committed', paymentRequest: NO_PAYMENT_REQUEST, agreement, commitment: sellerCommitment, chainReadback: { [commitmentAddress]: { hash: sha256Hex(`TEST-commit-create:${key}`) } },
      sellerReceipt: { agreementHash: receipt.contentHash, reservedMaximumOs: String(BigInt(price.amountOs) + BigInt(RECEIPT_LIMITS.receiptFeeCeilings.payFeeCeilingOs) + BigInt(RECEIPT_LIMITS.receiptFeeCeilings.anchorFeeCeilingOs)) } } };
    seedOrder?.(terms, state, world.clock);
    const { operation } = world.ops.createIdempotent({ accountId: world.accountId, kind: 'purchase', idempotencyKey: key, request: { key }, status, terms, termsHash: contentHash(terms), state, expiresAt, jobId });
    if (status === 'approved') savePaymentApproval(world.db, operation, world.clock);
    standIns.agreements.set(logicalAddress, receipt);
    standIns.commitments.set(jobId, { contentHash: sellerCommitment.contentHash, signer: sellerCommitment.signer, committedAt: sellerCommitment.committedAt });
    const lane = walletLane({ network: 'testnet', chainIdentity: IDENTITY, address: wallet.address });
    await world.journal.put(walletLaneKey(lane), { lane, stage: 'broadcast-accepted', nonce: createNonce, hash: txHash, signedTransaction: row.signedTransaction });
    world.chainNonce = createNonce;
    return { row, purchase: { operationId: operation.id, token: world.ops.handoffTokenFor(operation.id), key: lane, txHash, createNonce } };
  };
  world.seedCommitted = async (key, options) => {
    const { row, purchase } = await world.seedApproval(key, options);
    // Seeding an earlier approval does not issue another write at a number the wallet already used.
    const lane = laneFor(row);
    if ((await world.durable.get(lane))?.nonce >= row.nonce) return purchase;
    await world.durable.withOwnedOrAcquiredLane(lane, async () => {
      const latest = await world.durable.get(lane);
      if (!latest || latest.nonce < row.nonce) {
        await world.journal.put(lane, row);
        await world.journal.put(intentFor(row), row);
      }
    });
    return purchase;
  };
  // The buyer approves and the active handoff runs, as the portal calls it; the guard is not yet issued.
  // Read a historical handoff at the same nonce without requesting another payment.
  world.parallelHandoff = async (purchase, amount, amountOs) => {
    const { network, from, target, nonceFence, expectedNonce } = world.coordinates.get(purchase.operationId);
    world.price = { amount, amountOs };
    const next = await world.seedCommitted('TEST-replacement', { status: 'approved', createNonce: nonceFence });
    const { operationId } = next, { protocol } = world.ops.get(world.accountId, operationId).state;
    const payload = buildNativeTransferPayload({ from, to: target, amountOs, nonce: expectedNonce, timestamp: NOW, encoding: 'os-string' });
    const { payloadHash } = world.coordinates.save({ operationId, kind: 'dem-transfer', network, from, nonceFence, expectedNonce, target, amountOs, payload });
    world.ops.transition(operationId, 'approved', 'payment_handoff', { state: { protocol: { ...protocol, paymentRequest: HANDED_TO_WALLET } }, data: { nonceFence, expectedNonce, payloadHash } });
    return { ...next, expectedNonce };
  };

  // The buyer approves and the active handoff runs, as the portal calls it; the guard is not yet issued.
  world.handOff = async (key, options, earlier) => {
    const purchase = await world.seedCommitted(key, options);
    return world.approve(purchase, earlier);
  };
  world.approve = async (purchase, earlier) => {
    const request = { operationId: purchase.operationId, token: purchase.token };
    if (earlier) {
      let reviewedOrders;
      await assert.rejects(world.service.issueApprovalChallenge({ ...request, address: wallet.address }), error => {
        assert.equal(error.code, 'open_paid_order');
        assert.deepEqual(error.details.openPaidOrders.map(order => order.operationId), [earlier.operationId]);
        reviewedOrders = error.details.openPaidOrders;
        return true;
      });
      await world.service.acknowledgePaidOrders({ ...request, operationIds: [earlier.operationId] }, reviewedOrders);
    }
    const challenge = await world.service.issueApprovalChallenge({ ...request, address: wallet.address });
    const handoff = await world.service.approve({ ...request, challengeId: challenge.challengeId, signature: wallet.signHex(challenge.message) });
    if (!handoff.payload) throw new Error(`TEST handoff refused: ${handoff.refused ?? handoff.operation.status}`);
    const stored = world.ops.get(world.accountId, purchase.operationId);
    const handoffEvent = world.ops.history(purchase.operationId).findLast((event) => event.type === 'payment_handoff');
    if (handoffEvent?.data.sellerCommitmentWitness !== sha256Hex(canonicalize(stored.state.protocol.commitment))) throw new Error('TEST handoff event has no seller commitment witness');
    return purchase;
  };

  // After the handoff, the active lane read issues the one-time wallet guard once.
  world.issue = async (key, options, earlier) => {
    const purchase = await world.handOff(key, options, earlier);
    const request = { operationId: purchase.operationId, token: purchase.token };
    const guard = await world.service.nativePaymentLane({ ...request, key: purchase.key });
    const issued = world.ops.get(world.accountId, purchase.operationId);
    const issuance = world.ops.history(purchase.operationId).findLast((event) => event.type === 'protocol_native_wallet_guard_issued');
    if (issued.state.protocol.nativePaymentLaneIssued !== true || issuance?.data.createHash !== purchase.txHash || guard.record.hash !== purchase.txHash || guard.record.nonce !== purchase.createNonce) {
      throw new Error('TEST the one-time wallet guard was not issued');
    }
    return { ...purchase, guard: guard.record, expectedNonce: world.coordinates.get(purchase.operationId).expectedNonce };
  };

  // The purchase's transfer as the wallet signs it: `{ hash, content, signature }` with its true hash. `change` replaces members of the
  // content, as another transfer of the same purchase has them. A test that counts the wallet's own signatures does not see these.
  const { signHex } = wallet;
  const payment = (purchase) => walletPaymentContent(world.coordinates.get(purchase.operationId).payload.content);
  world.signedTransfer = (purchase, change = {}) => {
    const tx = signedTransaction({ ...payment(purchase), ...change }, signHex);
    if (tx.content.from === wallet.address) return tx;
    // With another signing key the account owner's signature is beside the primary one.
    return { ...tx, signature: { type: 'falcon', data: '01' }, ed25519_signature: tx.signature.data };
  };
  const signatureOf = (hash) => ({ type: 'ed25519', data: signHex(hash) });

  // The node answers one transfer under `hash`: executed, pending, not-found or failed, as version 1.0.0-rc.33 does. Its `content` is the purchase's saved tuple
  // unless a test gives another, and its signature is the wallet's over `hash` unless a test gives the one that was sent.
  const node = {
    set(purchase, { hash, mode = 'executed', content = payment(purchase), signature = signatureOf(hash), ed25519_signature }) {
      const answer = NODE_MODES[mode];
      if (!answer) throw new Error(`TEST unknown node mode ${mode}`);
      applyNode = (native) => {
        const record = { status: answer.status, blockNumber: NODE_BLOCK };
        native.transaction = mode === 'failed'
          ? nodeTransactionAnswer({ hash, content, signature }, { ...record, ed25519_signature: ed25519_signature ?? null })
          : { hash, content: structuredClone(content), signature: { ...signature }, ed25519_signature, ...record };
        native.block.content.ordered_transactions = [hash];
        native.statusAnswer = mode === 'failed' ? nodeInclusionAnswer(native.transaction, { state: answer.state })
          : answer.state === 'included' ? { state: answer.state, blockNumber: NODE_BLOCK } : { state: answer.state };
      };
      // A payment that failed in a block used its number.
      if (mode === 'failed') world.chainNonce = Math.max(world.chainNonce, content.nonce);
      applyNode(world.native);
    },
    // The service chain's observation and body for `hash`, in place of the source reader's.
    answer(hash, { observation, body }) { answers.set(hash, { observation, body }); },
  };
  world.node = node;

  // The rows the native transport leaves when the wallet sends the purchase's payment: the lane row, then the intent row.
  world.sendRecorded = async (purchase, { stage = 'broadcast-accepted', hash = world.signedTransfer(purchase).hash, nonce, laneOnly = false, content = payment(purchase), signature = signatureOf(hash) } = {}) => {
    const coords = world.coordinates.get(purchase.operationId);
    if (nonce !== undefined) content = { ...content, nonce };
    const row = { stage, hash, nonce: content.nonce, signedTransaction: { hash, content, signature, status: '', blockNumber: null }, networkBinding: await world.native.source.observeBinding() };
    await world.durable.put(nativeWalletLaneKey(world.native.source.pins, coords.from), row);
    if (!laneOnly) await world.durable.put(`devnet/native-transfer/${hash}`, row);
    return row;
  };
  // Appends `[passId, state, confirmation]` records of one signed transaction to the payer lane's dispatch history, as the effect boundary does.
  world.recordPasses = async (transaction, passes, { operationId = 'TEST-lease', signedUnder = world.native.source.pins.pinVersion } = {}) => {
    const history = createEffectHistory({ journal: world.durable }), text = JSON.stringify(transaction);
    for (const [passId, state, confirmation] of passes) {
      await history.append({ lane: nativeWalletLaneKey(world.native.source.pins, wallet.address), artifactHash: sha256Hex(text), passId, state, operationId, pinVersion: signedUnder,
        ...(state === 'signed' ? { bytes: Buffer.from(text).toString('base64') } : {}), ...(confirmation ? { confirmation } : {}) });
    }
  };
  // A live signature-lease claim on the purchase's transfer, as the transport keeps it for a lease.
  world.claimRow = async (purchase, { expiresInMs = 60_000 } = {}) => {
    const { from, expectedNonce, target, amountOs } = world.coordinates.get(purchase.operationId);
    const { network, chainIdentity } = world.native.source.pins;
    await world.durable.put(`devnet/transfer-claims/${JSON.stringify([network, chainIdentity, from])}`, { transferClaims: 'dacs-chatgpt-plugin/native-transfer-claims/v1',
      claims: [{ leaseId: 'TEST-lease', nonce: expectedNonce, to: target, amountOs, payloadDigest: 'd'.repeat(64), expiresAt: iso(NOW + expiresInMs) }] });
  };
  // The portal's reports of the wallet's answer through the public reportWalletResult.
  world.reportPortal = (purchase, txHash) => world.service.reportWalletResult({ operationId: purchase.operationId, token: purchase.token, txHash });
  world.reportWalletError = (purchase, txHash) => world.service.reportWalletResult({ operationId: purchase.operationId, token: purchase.token, walletError: 'TEST wallet error', ...(txHash ? { txHash } : {}) });

  // The next journal get, source journal `entries()` call or node transaction-status read signals `reached` and waits for `release()`.
  const holdNext = (name) => { const hold = createHold(); holds[name] = hold; return { reached: hold.reached, release: hold.release }; };
  world.holdJournalGet = () => holdNext('journalGet');
  world.holdEntries = () => holdNext('entries');
  world.holdNodeRead = () => holdNext('nodeRead');
  // The next source journal `entries()` call rejects with a TEST error.
  world.failEntries = () => { holds.failEntries = true; };
  // Reads of one purchase: protocolRecheck through `service`, the stored row and history, and the public status's protocol view.
  world.recheck = (purchase, service = world.service) => service.protocolRecheck({ operationId: purchase.operationId, token: purchase.token });
  world.operation = (purchase) => world.ops.get(world.accountId, purchase.operationId);
  world.history = (purchase) => world.ops.history(purchase.operationId);
  world.protocolStatus = (purchase) => world.service.status(world.accountId, purchase.operationId, purchase.token).protocol;
  // The two receipts the public status shows for the purchase's verified `hash` first attached from `source`.
  world.receiptsFor = (purchase, hash, source) => {
    const { expectedNonce: nonce, from, target, amountOs } = world.coordinates.get(purchase.operationId);
    return { payment: { txHash: hash, nonce, payer: from, payee: target, amount: amountOs, blockNumber: NODE_BLOCK }, paymentRecovery: { txHash: hash, nonce, source } };
  };
  // The sends this world saw: service chain broadcasts and confirm or broadcast messages to the node.
  world.sends = () => counters.broadcasts + world.native.calls.filter((message) => message === 'confirmTx' || message === 'broadcastTx').length;
  world.table = (name) => JSON.stringify((name === 'TEST_relay' && !world.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='TEST_relay'").get() ? world.relayDb() : world.db).prepare(`SELECT * FROM ${name} ORDER BY rowid`).all());
  world.rows = () => JSON.stringify(['operations', 'operation_events', 'write_coordinates', 'approvals', 'challenges', 'wallet_nonce_consumptions']
    .map((name) => [name, world.db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()]));
  world.effects = () => ({ stopReads: counters.stopReads, sellerLookups: counters.sellerLookups, broadcasts: counters.broadcasts, journalWrites: world.native.writes.length, nodeCalls: world.native.calls.length,
    agreementReads: standIns.reads.agreement, commitmentReads: standIns.reads.commitment });
  return world;
}
