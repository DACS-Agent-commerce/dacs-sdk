// A buyer whose saved files can be copied and put back. It runs the real purchase service, protocol, stores, durable wallet journal and
// Node wallet session over files that are closed and opened again. The node, the Listing and the two fresh readbacks of the Agreement and
// the seller's commitment are stand-ins; every key is made at test time.
import './wire-client-fixture.mjs'; // first: it installs the purchase-admission hook
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { entropyToMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { canonicalize, finalityCommitmentAddress, generateCanonicalJobId, logicalToStorageProgramName, sha256Hex } from '@kynesyslabs/dacs';
import { bindTp1Profile, TESTNET_PROFILE_TP1, TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { installRetainedReadbackStandIns } from './retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { api, finalization, ok, scriptedNode, setPurchaseAdmission, T0 } = await import('./tp1-node-fixture.mjs');
const { createAuthorityFixture } = await import('../fixtures/tp1-authority-reader.mjs');
const { FIXTURE_RECEIPT_LIMITS } = await import('./wire-client-fixture.mjs');
const client = await import('../../src/index.mjs');
const { NATIVE_AGREEMENT_PAYMENT } = await import('../../src/dacs/native-agreement-payment-consumer.mjs');
const { OFFLINE_AGREEMENT_MODE } = await import('../../src/dacs/protocol-purchases.mjs');
const { SELLER_SR2_PUBLIC_PROJECTION } = await import('../../src/dacs/seller-sr2-agreement-consumer.mjs');
const { deriveStorageAddress } = await import('../../src/dacs/wallet-transactions.mjs');
const { createDevnetNativeCommitmentCapability } = await import('../../src/devnet-demo/commitment-consumer.mjs');
const { openDurableWalletJournal } = await import('../../src/wallet/durable-journal.mjs');
const { loadNodeDemos } = await import('../../src/wallet/node-demos-loading.mjs');
const { createWalletLaneView, walletLane, walletLaneKey } = await import('../../src/wallet/wallet-lane.mjs');

// Approvals and links end on the later of the purchase clock and the computer's own, so the computer's runs a day behind the world's.
const computerNow = Date.now, loadedAt = computerNow();
Date.now = () => T0 - 86_400_000 + computerNow() - loadedAt;

const IDENTITY = TP1_APPROVED_IDENTITY_RECORD.chainIdentity, LISTING_HASH = 'e'.repeat(64), HOUR_MS = 3_600_000;
const PRICE = { amount: '2.5', amountOs: '2500000000' }, OTHER_PRICE = { amount: '3', amountOs: '3000000000' };
const iso = (ms) => new Date(ms).toISOString();

export async function world(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-older-database-'))), live = join(root, 'live');
  mkdirSync(live, { mode: 0o700 });
  const databasePath = join(live, 'purchases.sqlite'), journalPath = join(live, 'wallet', 'journal.sqlite');
  mkdirSync(join(live, 'wallet'), { mode: 0o700 });
  const seed = randomBytes(32), node = scriptedNode(), authority = createAuthorityFixture(), clock = { now: () => T0 };
  const w = { node, root, live, journalPath, onApprove: null, signatures: [], mempool: new Map(), pending: false, crashAfterSigning: false, nonceDown: false, orders: 0 };
  // A node build whose blocks bound how long signed bytes can run, so that the shared proof can end a payment that was never sent.
  Object.assign(node, { version: '1.0.0-rc.33', room10: true });
  const payments = (list) => list.filter((tx) => tx.content.type === 'native').map((tx) => tx.hash);
  const { Demos } = await loadNodeDemos(), connectWallet = Demos.prototype.connectWallet;
  let instance, innerSigns = 0, spied = false, open = null, copies = 0;
  t.mock.method(Demos.prototype, 'connectWallet', function spyConnectWallet(...args) { instance = this; return Reflect.apply(connectWallet, this, args); });

  // A pending payment is in the node's mempool: no block has it and the wallet's number is not used yet.
  node.intercept = ({ body }) => {
    const call = body?.params?.[0], tx = call?.data?.response?.data?.transaction;
    if (call?.extra === 'broadcastTx' && w.pending && tx.content.type === 'native') {
      node.broadcasts.push(structuredClone(tx));
      w.mempool.set(tx.hash, tx);
      return Response.json({ result: 200, response: null, require_reply: false, extra: { confirmationBlock: 2, lastBlockNumber: 1, published: true, hash: tx.hash, disposition: 'mempool' } });
    }
    if (call?.message === 'getTransactionStatus' && w.mempool.has(call.data.hash)) {
      if (w.pending) throw new Error('TEST the node does not answer'); // ends the wallet's own wait for a block
      return Response.json(ok({ state: 'pending' }));
    }
    if (['getTransactionStatus', 'getTxByHash'].includes(call?.message) && !node.applied.has(call.data.hash)) {
      const checkedThroughBlock = node.head, status = call.message === 'getTransactionStatus';
      return Response.json({ result: 404, response: status ? { state: 'unknown', checkedThroughBlock } : null, require_reply: false, extra: { reason: 'not_found', ...(status ? {} : { checkedThroughBlock }) } });
    }
    return null;
  };

  async function start(mode) {
    const journal = openDurableWalletJournal({ path: journalPath, mode }), db = new DatabaseSync(databasePath), store = client.createSqlitePurchaseStore(), now = () => clock.now();
    db.exec('PRAGMA synchronous = EXTRA');
    db.exec(client.PURCHASE_STATE_SCHEMA);
    const owner = api.createNodeTransportOwner({ endpoint: 'https://rpc.example.invalid/', transportAuthority: 'vector-authority', fetchImpl: node.fetch });
    const binding = await bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local: owner.currentLocal(), readAuthority: async (scope) => {
      const answer = await authority.read(scope);
      return scope.participants.length ? { ...answer, participants: scope.participants.map((claim) => ({ claim, profile: TESTNET_PROFILE_TP1, modules: TESTNET_PROFILE_TP1.tuple })) } : answer;
    } });
    const admission = { binding, currentLocal: owner.currentLocal };
    const ops = client.createPurchaseOperations({ db, store, handoffSecret: 'TEST-'.repeat(8), handoffTtlMs: 24 * HOUR_MS, now }), coordinates = client.createCoordinateStore({ db, now });
    const byJob = db.prepare('SELECT id, account_id AS accountId FROM operations WHERE job_id = ?');
    const purchases = { findByJobId: (jobId) => { const row = byJob.get(jobId); return row ? ops.get(row.accountId, row.id) : null; } };
    const session = await api.createNodeWalletSession({ admission, owner, journal, key: new TextEncoder().encode(entropyToMnemonic(seed, wordlist)), approve: async () => { await w.onApprove?.(); return true; }, clock, purchases, ...finalization });
    // Counts each signature the wallet's key makes for a payment.
    const crypto = Object.getPrototypeOf(instance.crypto), prototype = Object.getPrototypeOf(instance), { sign } = prototype;
    if (!spied) { const inner = crypto.sign; t.mock.method(crypto, 'sign', function spySign(...args) { innerSigns += 1; return Reflect.apply(inner, this, args); }); spied = true; }
    prototype.sign = async function countedSign(...args) {
      const before = innerSigns, payment = args[0].content.type === 'native';
      try {
        const signed = await Reflect.apply(sign, this, args);
        if (payment && w.crashAfterSigning) throw new Error('TEST the wallet stopped after signing');
        return signed;
      } finally { if (payment && innerSigns > before) w.signatures.push(args[0].hash); }
    };
    const address = session.wallet.getPublicAccount().address, source = session.transport, reader = source.chainReader();
    const accounts = client.createLocalPurchaseAccount({ db, store, wallet: address, now });
    const { network } = source.pins, chain = { network, pinnedIdentity: IDENTITY, networkIdentity: async () => ({ identity: IDENTITY, mode: 'public-chain-read' }), getAddressBalance: async () => 10n ** 20n, getTransactionFees: async () => 1n,
      getAddressNonce: async () => { if (w.nonceDown) throw new Error('TEST the node is down'); return node.nonce; }, observePurchaseTransfer: reader.observePurchaseTransfer, observeTransfer: reader.observeTransfer, getTransaction: reader.getTransaction,
      observePassiveTransfer: reader.observePassiveTransfer, observeRetainedTransfer: reader.observeRetainedTransfer, findTransferAtNonce: reader.findTransferAtNonce };
    const verifier = { verify: async ({ seller, listingId, purchaseId }) => {
      if (!purchaseId) throw Object.assign(new Error('TEST the start guards passed'), { code: 'TEST-started' }); // prepare asks after its guards
      return ({ transactable: true, payee: `0x${seller.slice('did:demos:agent:'.length)}`, price: listingId === 'TEST-other-listing' ? OTHER_PRICE : PRICE, contentHash: LISTING_HASH,
      anchor: { kind: 'storage-program', locator: 'TEST-locator' }, checks: [], evidence: { chainMode: 'public-chain-read' } }); } };
    const common = { db, ops, coordinates, store, admission, now, chain, feeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS }, purpose = 'approve-purchase', origin = 'https://portal.example.invalid';
    const protocol = client.createProtocolPurchases({ ...common, ...FIXTURE_RECEIPT_LIMITS, buyerAccess: { assertWallet() {} }, listingVerifier: verifier, service: { kind: 'fixed-text' },
      dacsProtocol: { walletAgreement: { sourceCapability: source, network, rpcUrl: source.pins.endpoint, journal, bridgeFor: () => ({}) },
        nativeSellerCommitment: createDevnetNativeCommitmentCapability({ authority: 'TEST-RUN-older-database' }), nativeAgreementPayment: source } });
    const service = client.createPurchaseService({ ...common, protocol, verifier, accounts, challenges: client.createPurchaseChallenges({ db, store, origin, purpose, ttlMs: 300_000, now }),
      purposes: { APPROVE_PURCHASE: purpose }, config: { demAmountEncoding: 'os-string', publicOrigin: origin } });
    open = { journal, db, owner, session, ops, coordinates, service, source, address, accountId: accounts.accountId, network, wallet: session.walletFactory({ anchorJournal: createWalletLaneView({ journal }) }), lane: walletLane({ network, chainIdentity: IDENTITY, address }) };
  }
  const close = async () => { if (!open) return; const was = open; open = null; await was.session.close(); await was.owner.close(); was.journal.close(); was.db.close(); };
  setPurchaseAdmission('testnet-tp1');
  await start('create');
  t.after(async () => { setPurchaseAdmission('held'); await close(); seed.fill(0); rmSync(root, { recursive: true, force: true }); });

  const sign = async (message) => { const { success, data } = await open.session.wallet.request({ method: 'sign', params: [message] }); assert.equal(success, true); return data.signature; };
  const hex = (signature) => (signature.startsWith('0x') ? signature : `0x${signature}`);

  // The wallet itself signs and sends the order's Agreement CREATE. Resolves the wallet's refusal, or the included CREATE.
  async function createAgreement({ seller, listingId, price, jobId }) {
    const claim = `did:demos:agent:${open.address.slice(2)}`, logicalAddress = `dacs3:agreement:${jobId}`, deadline = T0 + HOUR_MS;
    const party = (role, primaryClaim) => ({ role, primaryClaim, bundleHash: 'e'.repeat(64), vetRecordRef: { anchor: { kind: 'https', locator: 'https://example.invalid/vet' }, contentHash: 'f'.repeat(64) } });
    const draft = { payeeBoundAgreementVersion: '1', derivedFromPattern: 'fixed-price', jobId, listingRef: { listingId, version: 1, contentHash: LISTING_HASH }, generatedAt: T0, parties: [party('buyer', claim), party('seller', seller.claim)],
      terms: { price: { currency: 'DEM', amount: price.amount }, rail: { railId: 'demos-native:DEM', railVersion: 1 }, payoutBindings: [{ payeeAddress: seller.address, phaseIndex: 2, railId: 'demos-native:DEM' }],
        deliverable: { deliverableType: 'storage-program', hash: 'd'.repeat(64) }, deadline } };
    const contentHash = sha256Hex(canonicalize(draft)), message = `dacs-payee-bound-agreement:v1:${contentHash}`;
    const artifact = { ...draft, signatures: [{ party: claim, algorithm: 'ed25519', value: Buffer.from(hex(await sign(message)).slice(2), 'hex').toString('base64url') },
      { party: seller.claim, algorithm: 'ed25519', value: seller.signBytes(Buffer.from(message)).toString('base64url') }] };
    const envelopeHash = sha256Hex(canonicalize(artifact)), networkBinding = open.session.wallet.getWriteProfile().transportBinding, nonce = node.nonce + 1, programName = logicalToStorageProgramName(logicalAddress);
    const storageAddress = deriveStorageAddress(open.address, programName, nonce, '');
    const create = { operation: 'CREATE_STORAGE_PROGRAM', programName, storageAddress, salt: '', encoding: 'json', storageLocation: 'onchain', acl: { mode: 'public' }, data: artifact, metadata: { logicalAddress, contentHash, envelopeHash, artifactKind: 'Agreement', networkBinding } };
    const transaction = { content: { type: 'storageProgram', from: open.address, to: storageAddress, amount: 0, data: ['storageProgram', create], nonce, timestamp: T0, transaction_fee: { network_fee: 0, rpc_fee: 0, additional_fee: 0, rpc_address: null },
      network: networkBinding.network, chainIdentity: networkBinding.chainIdentity }, signature: null, hash: '', status: '', blockNumber: null };
    const answer = await open.wallet.request({ method: 'sendTransaction', params: [{ kind: 'devnet-agreement-storage-create', profile: 'devnet-agreement', network: networkBinding.network, owner: claim, artifactKind: 'Agreement', jobId, logicalAddress, contentHash, envelopeHash, transaction }] });
    if (!answer.success) return { refused: answer.error };
    const tx = node.broadcasts.at(-1);
    await open.source.binding({ phase: 'readback', address: open.address, hash: tx.hash });
    return { tx, artifact, contentHash, logicalAddress, nonce, deadline };
  }

  // A purchase whose Agreement CREATE the wallet sent and whose seller has committed, as the commitment readback leaves it.
  w.order = async ({ seller, listingId = 'TEST-listing', price = PRICE }) => {
    const jobId = generateCanonicalJobId(), key = `TEST-order-${w.orders += 1}`;
    const start = await step(() => open.service.prepare({ accountId: open.accountId, listingId, version: 1, seller: seller.claim, idempotencyKey: key, protocol: OFFLINE_AGREEMENT_MODE }));
    if (start.code !== 'TEST-started') return { refused: { by: 'prepare', code: start.code, message: start.message } };
    const created = await createAgreement({ seller, listingId, price, jobId });
    if (created.refused) return { refused: { by: 'wallet', ...created.refused } };
    const { tx, artifact, contentHash, logicalAddress, nonce, deadline } = created, { hash } = tx, { address, accountId, ops } = open, claim = `did:demos:agent:${address.slice(2)}`;
    const lane = walletLaneKey(open.lane), row = await open.journal.get(lane);
    assert.deepEqual([row.stage, row.hash], ['sr2-readback-pending', hash]);
    await open.journal.put(lane, { ...row, stage: 'broadcast-accepted' }); // what the wallet bridge saves once it has read the receipt back
    const proof = { proofVersion: '1', chainIdentity: IDENTITY, writer: claim, operation: 'create', signedTransactionHash: sha256Hex(`TEST-signed:${hash}`), finalityProofHash: sha256Hex(`TEST-final:${hash}`),
      nativeRead: { programName: logicalToStorageProgramName(logicalAddress), valueHash: sha256Hex(`TEST-value:${hash}`), observedAt: T0 - 120_000 } };
    const anchorReceipt = { receiptVersion: '1', substrate: 'demos', finalityProfile: 'demos-bft-confirmed-native-read', state: 'finalized', observationDisposition: 'established', logicalAddress, nativeAddress: tx.content.to,
      contentHash, transactionRef: { kind: 'demos-storage-program', value: hash }, writer: claim, nonce: String(nonce), observedAt: T0 - 120_000, blockRef: { id: sha256Hex(`TEST-block:${hash}`), height: '5', timestamp: T0 - 120_000 },
      evidence: { kind: 'demos-bft-write-proof-v1', value: Buffer.from(canonicalize(proof)).toString('base64url') } };
    const expiresAt = iso(T0 + HOUR_MS / 2), commitmentAddress = finalityCommitmentAddress(jobId);
    const commitment = { address: commitmentAddress, contentHash: sha256Hex(`TEST-commitment:${key}`), signer: seller.claim, committedAt: iso(T0 - 90_000), verifiedAt: iso(T0 - 60_000), substrate: 'source-native-one-node' };
    const terms = { approvalExpiresAt: expiresAt, buyer: { accountId, wallet: address }, seller: { claim: seller.claim, payee: seller.address }, price, network: open.network, rail: 'demos-native:DEM', listing: { listingId, version: 1, contentHash: LISTING_HASH },
      domain: { network: open.network, rail: 'demos-native:DEM', mode: 'public-chain-read', chainIdentity: IDENTITY },
      protocol: { profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1', nativePayment: NATIVE_AGREEMENT_PAYMENT, sellerAgreementProjection: SELLER_SR2_PUBLIC_PROJECTION, jobId, transportBinding: open.source.transportBinding } };
    const { payFeeCeilingOs, anchorFeeCeilingOs } = FIXTURE_RECEIPT_LIMITS.receiptFeeCeilings;
    const state = { preparedVerification: { evidence: { chainMode: 'public-chain-read' } }, protocol: { stage: 'seller-committed', commitment, chainReadback: { [commitmentAddress]: { hash: sha256Hex(`TEST-commit-create:${key}`) } },
      agreement: { artifact, hash: contentHash, ref: { anchor: { kind: 'storage-program', locator: logicalAddress }, contentHash }, anchorReceipt, signedProjection: { hash, content: tx.content }, terms: { payee: seller.address, price: { amountOs: price.amountOs }, deadline } },
      sellerReceipt: { agreementHash: contentHash, reservedMaximumOs: String(BigInt(price.amountOs) + BigInt(payFeeCeilingOs) + BigInt(anchorFeeCeilingOs)) } } };
    const { operation } = ops.createIdempotent({ accountId, kind: 'purchase', idempotencyKey: key, request: { key }, status: 'awaiting_approval', terms, termsHash: sha256Hex(`TEST-terms:${key}`), state, expiresAt, jobId });
    standIns.agreements.set(logicalAddress, anchorReceipt);
    standIns.commitments.set(jobId, { contentHash: commitment.contentHash, signer: commitment.signer, committedAt: commitment.committedAt });
    return { operationId: operation.id, token: ops.handoffTokenFor(operation.id) };
  };
  w.approve = async (order) => {
    const { challengeId, message } = await open.service.issueApprovalChallenge({ ...order, address: open.address });
    return open.service.approve({ ...order, challengeId, signature: hex(await sign(message)) });
  };
  w.send = (payload) => open.session.wallet.request({ method: 'sendTransaction', params: [payload] });
  w.copy = async (all = false) => { await close(); const to = join(root, `copy-${copies += 1}`); mkdirSync(to, { mode: 0o700 }); if (all) cpSync(live, to, { recursive: true }); else copyFileSync(databasePath, join(to, 'purchases.sqlite')); await start('open'); return to; };
  // `change(db)` alters the closed database file before it is opened again.
  w.putBack = async (copy, { all = false, change } = {}) => {
    await close();
    assert.equal(existsSync(`${databasePath}-wal`), false, 'the closed database is one file');
    if (all) { rmSync(live, { recursive: true }); cpSync(copy, live, { recursive: true }); } else if (copy) copyFileSync(join(copy, 'purchases.sqlite'), databasePath);
    if (change) { const db = new DatabaseSync(databasePath); try { change(db); } finally { db.close(); } }
    await start('open');
  };
  // The pending payment gets into a block.
  w.land = () => { for (const tx of w.mempool.values()) { node.applied.set(tx.hash, structuredClone(tx)); node.nonce = tx.content.nonce; } w.mempool.clear(); };
  Object.defineProperty(w, 'open', { get: () => open });
  return Object.assign(w, { sends: () => payments(node.broadcasts), stored: ({ operationId }) => open.ops.get(open.accountId, operationId) });
}

export const step = (work) => Promise.resolve().then(work).then((value) => ({ value }), (error) => ({ code: error.code ?? 'no code', message: error.message }));
