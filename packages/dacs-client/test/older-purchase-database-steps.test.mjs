// A buyer puts back an older copy of the purchase database while the wallet's own store stays as it is. Each case runs the real purchase
// service, protocol, stores, durable wallet journal and Node wallet session over files that are closed and opened again. The node, the
// Listing and the two fresh readbacks of the Agreement and the seller's commitment are stand-ins; every key is made at test time.
import './helpers/wire-client-fixture.mjs'; // first: it installs the purchase-admission hook
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { entropyToMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { canonicalize, finalityCommitmentAddress, generateCanonicalJobId, logicalToStorageProgramName, sha256Hex } from '@kynesyslabs/dacs';
import { bindTp1Profile, TESTNET_PROFILE_TP1, TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';

const standIns = installRetainedReadbackStandIns();
const { api, finalization, ok, scriptedNode, setPurchaseAdmission, T0 } = await import('./helpers/tp1-node-fixture.mjs');
const { createAuthorityFixture } = await import('./fixtures/tp1-authority-reader.mjs');
const { FIXTURE_RECEIPT_LIMITS } = await import('./helpers/wire-client-fixture.mjs');
const client = await import('../src/index.mjs');
const { NATIVE_AGREEMENT_PAYMENT } = await import('../src/dacs/native-agreement-payment-consumer.mjs');
const { OFFLINE_AGREEMENT_MODE } = await import('../src/dacs/protocol-purchases.mjs');
const { SELLER_SR2_PUBLIC_PROJECTION } = await import('../src/dacs/seller-sr2-agreement-consumer.mjs');
const { deriveStorageAddress } = await import('../src/dacs/wallet-transactions.mjs');
const { createDevnetNativeCommitmentCapability } = await import('../src/devnet-demo/commitment-consumer.mjs');
const { openDurableWalletJournal } = await import('../src/wallet/durable-journal.mjs');
const { loadNodeDemos } = await import('../src/wallet/node-demos-loading.mjs');
const { nativeWalletLaneKey } = await import('../src/wallet/devnet-native-transport.mjs');
const { closeUncalledPayment, readEarlierHandoff } = await import('../src/wallet/payment-key.mjs');
const { createWalletLaneView, walletLane, walletLaneKey } = await import('../src/wallet/wallet-lane.mjs');

// Approvals and links end on the later of the purchase clock and the computer's own, so the computer's runs a day behind the world's.
const computerNow = Date.now, loadedAt = computerNow();
Date.now = () => T0 - 86_400_000 + computerNow() - loadedAt;

const IDENTITY = TP1_APPROVED_IDENTITY_RECORD.chainIdentity, LISTING_HASH = 'e'.repeat(64), HOUR_MS = 3_600_000;
const PRICE = { amount: '2.5', amountOs: '2500000000' }, OTHER_PRICE = { amount: '3', amountOs: '3000000000' };
const iso = (ms) => new Date(ms).toISOString();

async function world(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-older-database-'))), live = join(root, 'live');
  mkdirSync(live, { mode: 0o700 });
  const databasePath = join(live, 'purchases.sqlite'), journalPath = join(live, 'wallet', 'journal.sqlite');
  mkdirSync(join(live, 'wallet'), { mode: 0o700 });
  const seed = randomBytes(32), node = scriptedNode(), authority = createAuthorityFixture(), clock = { now: () => T0 };
  const w = { node, journalPath, onApprove: null, signatures: [], mempool: new Map(), pending: false, crashAfterSigning: false, nonceDown: false, orders: 0 };
  // A node build whose blocks bound how long signed bytes can run, so that the shared proof can end a payment that was never sent.
  Object.assign(node, { version: '1.0.0-rc.35', room10: true });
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

const step = (work) => Promise.resolve().then(work).then((value) => ({ value }), (error) => ({ code: error.code ?? 'no code', message: error.message }));
const HELD = /^Not cancelled: nothing shows that this payment was never sent\./, STARTED = /^Not cancelled: the wallet had already started sending this payment/;
const APPROVED = /^Approved; the portal is preparing the wallet transaction/;
// What going on answers for an order the wallet's own store names: no payload, no new number, no new guard and no signature.
const READ_BACK = { handoff: 'no payload', lane: 'native_payment_already_issued', wallet: 'paid_approval_used' };
// An approved order beside a payment that the wallet's own records name: the purchase file is an older copy.
const OLDER_COPY = { handoff: 'unresolved_payment', lane: 'native_payment_lane_held', wallet: 'paid_approval_used' };
// The Phase 0 answer of an ordinary order whose payment may have been handed out.
const NAMED = /^This payment is still unresolved\. The wallet remains held\.$/;
// The same hold, told for an order whose saved payment details are missing.
const DETAILS_LOST = /^Not cancelled: this payment was already handed to your wallet and its saved details are missing, .* Do not pay again\. The order stays held until it is proven that the payment was never signed\.$/;
// The warning for an order that was handed out and whose saved payment details are missing, with its own purchase ID.
const detailsMissing = (id) => `Do not pay again. The saved details of this payment are missing, so it can't be checked here. It may have been sent. Your wallet stays held for this order. Contact the seller and give them this purchase ID: ${id}.`;

// An approved order whose files are copied with the client closed. It is then handed off and paid as far as `mode` says: `signed` (the wallet
// stops before it sends), `pending`, `included`, or `settled` (included, reported and read back); after `guarded` the wallet is never asked. Last
// the files are put back as `shape` says: `own` (nothing), `older` (the database alone), `unapproved` (the database from before the approval),
// `folder` (database and wallet store), `no event` (case iv) or `no coordinates` (case v).
async function reopened(t, mode, shape) {
  const w = await world(t), seller = createEphemeralWallet(), order = await w.order({ seller }), { operationId } = order;
  const unapproved = shape === 'unapproved' ? await w.copy() : null;
  w.nonceDown = true; // the approval is saved, its handoff is not
  assert.equal((await step(() => w.approve(order))).message, 'TEST the node is down');
  w.nonceDown = false;
  assert.equal(w.stored(order).status, 'approved');
  const older = await w.copy(shape === 'folder'), { payload } = await w.open.service.prepareHandoff(order);
  await w.open.service.nativePaymentLane({ ...order, key: w.open.lane });
  w.pending = mode === 'pending';
  w.crashAfterSigning = mode === 'signed';
  const { success } = mode === 'guarded' ? {} : await w.send(payload), [hash] = w.signatures;
  w.crashAfterSigning = w.pending = false;
  const paid = { guarded: [0, 0], signed: [1, 0] }[mode] ?? [1, 1], counts = () => [w.signatures.length, w.sends().length];
  assert.deepEqual([success, counts()], [mode === 'guarded' ? undefined : mode !== 'signed', paid]);
  if (mode === 'settled') assert.equal((await w.open.service.reportWalletResult({ ...order, txHash: hash })).operation.status, 'settled_verified');
  if (shape === 'older') await w.putBack(older);
  if (unapproved) await w.putBack(unapproved);
  if (shape === 'folder') await w.putBack(older, { all: true });
  if (shape === 'no event') {
    const newer = await w.copy();
    await w.putBack(older, { change: (db) => { db.prepare('ATTACH ? AS newer').run(join(newer, 'purchases.sqlite')); db.exec('INSERT INTO write_coordinates SELECT * FROM newer.write_coordinates'); } });
  }
  if (shape === 'no coordinates') await w.putBack(null, { change: (db) => { db.exec('DELETE FROM write_coordinates'); } });

  let last = payload;
  const accountId = () => w.open.accountId;
  // The rest of an approved order: the wallet's guard for the payment, the wallet's own approval and the send.
  const pay = async (current, given) => {
    const lane = await step(() => w.open.service.nativePaymentLane({ ...current, key: w.open.lane })), sent = await w.send(given);
    return { lane: lane.code ?? 'issued', wallet: sent.error?.code ?? 'sent' };
  };
  const show = () => { const { operation, next } = w.open.service.status(accountId(), operationId, order.token); return { status: operation.status, next }; };
  return { w, order, hash, payload, seller, counts, paid, show,
    status: () => w.stored(order).status,
    restart: () => w.putBack(null),
    goOn: async () => {
      const handoff = await step(() => w.open.service.prepareHandoff(order)), given = handoff.value?.payload;
      last = given ?? last;
      return { handoff: handoff.code ?? (given ? `payload ${given.content.nonce}` : 'no payload'), ...await pay(order, last) };
    },
    cancel: async () => { const { value, code, message } = await step(() => w.open.service.cancel({ accountId: accountId(), operationId })); return { cancelled: value?.cancelled ?? false, code, message: value ? value.message : message }; },
    // The buyer hands in the hash the wallet shows.
    report: () => step(() => w.open.service.reportWalletResult({ ...order, txHash: hash })),
    verify: (txHash) => step(() => w.open.service.verifyDeal({ accountId: accountId(), operationId, ...(txHash ? { txHash } : {}) })),
    // The wallet reads its own sent payment back.
    readBack: async () => assert.equal((await w.open.session.wallet.request({ method: 'readNativeTransfer', params: [{ hash }] })).data.disposition, 'included'),
    // A new purchase of the same buyer up to its payment, or the first refusal.
    buy: async (where, { reviewed = false } = {}) => {
      const next = await w.order(where === 'the same seller' ? { seller } : { seller: createEphemeralWallet(), listingId: 'TEST-other-listing', price: OTHER_PRICE });
      if (next.refused) return `${next.refused.by}: ${next.refused.code}`;
      if (reviewed) { // the buyer is shown the earlier order alone, and confirms it
        const { code, details } = await w.approve(next).catch((error) => error);
        assert.deepEqual([code, details?.openPaidOrders?.map((one) => one.operationId)], ['open_paid_order', [operationId]]);
        await w.open.service.acknowledgePaidOrders({ ...next, operationIds: [operationId] }, details.openPaidOrders);
      }
      const approved = await step(() => w.approve(next));
      return approved.code ? `approve: ${approved.code}` : (await pay(next, approved.value.payload)).wallet;
    } };
}
const SELLERS = ['the same seller', 'another seller'];

for (const where of SELLERS) {
  test(`control: with its own database a paid order is neither paid again nor cancelled, then a new purchase at ${where}`, async (t) => {
    const p = await reopened(t, 'settled', 'own');
    assert.equal(p.show().status, 'settled_verified');
    assert.deepEqual(await p.goOn(), { handoff: 'invalid_state', lane: 'native_payment_lane_held', wallet: 'paid_approval_used' });
    assert.equal((await p.cancel()).code, 'invalid_state');
    assert.deepEqual([p.status(), p.counts()], ['settled_verified', [1, 1]]);
    assert.equal(await p.buy(where), where === 'the same seller' ? 'approve: open_paid_order' : 'sent');
  });
}

for (const [name, mode] of [['(i) signed, not sent', 'signed'], ['(ii) pending', 'pending'], ['(iii) included', 'included']]) {
  test(`${name}, older database: the buyer sees an approved order, and no new purchase starts beside it`, async (t) => {
    const p = await reopened(t, mode, 'older'), { status, next } = p.show();
    assert.equal(status, 'approved');
    assert.match(next, APPROVED);
    for (const where of SELLERS) assert.equal(await p.buy(where), 'prepare: unpaid_purchase_account_limit');
    assert.deepEqual(p.counts(), p.paid);
  });
}

test('(i) signed, not sent, older database: going on is only read back, also after a restart, and the hold ends once the bytes can never run', async (t) => {
  const p = await reopened(t, 'signed', 'older');
  assert.deepEqual(await p.goOn(), OLDER_COPY);
  await p.restart();
  assert.deepEqual(await p.goOn(), OLDER_COPY);
  assert.match((await p.cancel()).message, HELD);
  assert.equal(p.status(), 'payment_uncertain');
  for (const where of SELLERS) assert.equal(await p.buy(where), 'prepare: unresolved_payment');
  p.w.node.head += 60;
  assert.match((await p.cancel()).message, HELD); // saves the closing block
  p.w.node.head += 60;
  assert.equal((await p.cancel()).cancelled, true);
  assert.deepEqual([p.status(), p.counts()], ['cancelled', [1, 0]]);
  // The closing proof is saved with the cancellation, so this order no longer counts as open and paid.
  assert.equal(await p.buy('the same seller'), 'sent');
  assert.deepEqual(p.counts(), [2, 1]);
});

for (const where of SELLERS) {
  test(`(i) signed, not sent, older database: cancel waits for the proof of these bytes, then a new purchase at ${where} is the only payment sent`, async (t) => {
    const p = await reopened(t, 'signed', 'older');
    assert.match((await p.cancel()).message, HELD);
    assert.equal(await p.buy(where), 'prepare: unresolved_payment');
    p.w.node.head += 60;
    assert.match((await p.cancel()).message, HELD); // saves the closing block
    await p.restart();
    p.w.node.head += 60;
    assert.equal((await p.cancel()).cancelled, true);
    assert.deepEqual(p.counts(), [1, 0]);
    assert.equal(await p.buy(where), 'sent');
    assert.deepEqual([p.status(), p.counts()], ['cancelled', [2, 1]]);
  });
}

test('(ii) pending, older database: going on is only read back, also after a restart, and the order settles once its payment is included', async (t) => {
  const p = await reopened(t, 'pending', 'older');
  assert.deepEqual(await p.goOn(), OLDER_COPY);
  await p.restart();
  assert.deepEqual(await p.goOn(), OLDER_COPY);
  assert.match((await p.cancel()).message, STARTED);
  assert.equal(await p.buy('another seller'), 'prepare: unresolved_payment');
  p.w.land();
  assert.equal((await p.report()).value.operation.status, 'settled_verified');
  assert.equal((await p.cancel()).code, 'invalid_state');
  assert.equal(await p.buy('the same seller'), 'approve: open_paid_order');
  assert.deepEqual(p.counts(), [1, 1]);
});

for (const [name, mode] of [['(ii) pending', 'pending'], ['(iii) included', 'included'], ['(iii) included and read back', 'settled']]) {
  for (const where of SELLERS) {
    test(`${name}, older database: cancel holds the paid order, and a new purchase at ${where} is not paid beside it (1 signature, 1 send)`, async (t) => {
      const p = await reopened(t, mode, 'older'), { cancelled } = await p.cancel();
      if (mode === 'pending') { assert.notEqual(await p.buy(where), 'sent'); p.w.land(); }
      if (mode !== 'settled') await p.readBack();
      const bought = await p.buy(where);
      assert.deepEqual({ cancelled, bought: bought === 'sent', counts: p.counts() }, { cancelled: false, bought: false, counts: [1, 1] });
    });
  }
}

for (const [name, mode] of [['included, then read back by the wallet', 'included'], ['included and settled', 'settled']]) {
  test(`(iii) ${name}, older database: going on in the same order does not pay it again (1 signature, 1 send)`, async (t) => {
    const p = await reopened(t, mode, 'older');
    if (mode === 'included') await p.readBack();
    await p.goOn();
    assert.deepEqual(p.counts(), [1, 1]);
  });
}

for (const [name, first] of [['going on', (p) => p.goOn()], ['cancelling', (p) => p.cancel()], ['reporting the hash', null]]) {
  test(`(iii) included, older database, first ${name}: the order settles once, with the number the wallet's row names, and a new order at the same seller and price is its own`, async (t) => {
    const p = await reopened(t, 'included', 'older'), { nonce } = p.payload.content;
    if (first) await first(p);
    await p.restart();
    assert.equal((await p.report()).value.operation.status, 'settled_verified');
    assert.equal((await p.report()).value.operation.status, 'settled_verified'); // a repeat changes nothing
    const { expectedNonce, payload, reportedTxHash } = p.w.open.coordinates.get(p.order.operationId), history = p.w.open.ops.history(p.order.operationId);
    assert.equal(p.w.node.nonce, nonce, 'the older database alone would name the next number');
    assert.deepEqual([expectedNonce, payload, reportedTxHash], [nonce, p.payload, p.hash]);
    for (const type of ['handoff_restored', 'payment_handoff', 'settled_verified']) assert.equal(history.filter((event) => event.type === type).length, 1, type);
    assert.equal((await p.cancel()).code, 'invalid_state');
    assert.deepEqual([p.status(), p.counts()], ['settled_verified', [1, 1]]);
    assert.equal(await p.buy('the same seller', { reviewed: true }), 'sent');
    assert.deepEqual([p.status(), p.counts()], ['settled_verified', [2, 2]]);
  });
}

test('(iii) included, older database: after a refused try and the wallet\'s own readback, cancel holds the paid order (1 signature, 1 send)', async (t) => {
  const p = await reopened(t, 'included', 'older');
  assert.deepEqual(await p.goOn(), OLDER_COPY);
  await p.readBack();
  assert.deepEqual([(await p.cancel()).cancelled, p.counts()], [false, [1, 1]]);
});

test('older database from before the approval: cancel holds the paid order, a new approval hands out nothing, and it settles', async (t) => {
  const p = await reopened(t, 'included', 'unapproved');
  assert.equal(p.status(), 'awaiting_approval');
  assert.match((await p.cancel()).message, DETAILS_LOST);
  assert.equal(p.status(), 'awaiting_approval');
  await assert.rejects(p.w.approve(p.order), { code: 'unresolved_payment' });
  assert.equal((await p.report()).value.operation.status, 'settled_verified');
  assert.deepEqual(p.counts(), [1, 1]);
});

// The wallet's row names the order and shows that its key was never called. The exact payment is not known, but the row can be closed.
const keyRows = async (p) => (await p.w.open.journal.entries()).filter(([key]) => key.startsWith('devnet/payment-key/'));
const CLOSED = { stage: 'key-closed', code: 'payment_refused_before_signature', causeCode: 'buyer_cancelled' };

for (const shape of ['older', 'no coordinates']) {
  for (const where of SELLERS) {
    test(`handed out and never signed, database ${shape}: cancel closes the key row and ends the order, then a new purchase at ${where} is the only payment`, async (t) => {
      const p = await reopened(t, 'guarded', shape), [[key, prepared]] = await keyRows(p);
      assert.equal((await p.goOn()).handoff, shape === 'older' ? 'unresolved_payment' : 'no payload');
      await p.restart();
      assert.equal(await p.buy(where), shape === 'no coordinates' ? 'prepare: unresolved_payment' : 'prepare: unpaid_purchase_account_limit');
      assert.equal((await p.cancel()).cancelled, true);
      const { stage, ...own } = prepared;
      assert.equal(stage, 'prepared');
      assert.deepEqual(await keyRows(p), [[key, { ...own, ...CLOSED }]]);
      assert.deepEqual([p.status(), p.counts()], ['cancelled', [0, 0]]);
      assert.equal((await p.w.send(p.payload)).success, false); // the wallet still has the payload it was given before
      await p.restart();
      assert.equal((await p.w.send(p.payload)).success, false);
      assert.deepEqual(p.counts(), [0, 0]);
      // A handoff event keeps the ended order among those the buyer reviews first.
      assert.equal(await p.buy(where, { reviewed: shape === 'no coordinates' && where === 'the same seller' }), 'sent');
      assert.equal((await p.w.send(p.payload)).success, false);
      assert.deepEqual([p.status(), p.counts()], ['cancelled', [1, 1]]);
    });
  }
}

test('handed out and never signed, older database: a cancel that stopped after the closed row was saved is finished by the next one', async (t) => {
  const p = await reopened(t, 'guarded', 'older'), before = await p.w.copy();
  assert.equal((await p.cancel()).cancelled, true);
  const closed = await keyRows(p);
  await p.w.putBack(before);
  assert.equal(p.status(), 'approved');
  assert.equal((await p.goOn()).handoff, 'unresolved_payment');
  assert.equal((await p.cancel()).cancelled, true);
  assert.deepEqual([await keyRows(p), p.status(), p.counts()], [closed, 'cancelled', [0, 0]]);
});

const without = (row, ...names) => Object.fromEntries(Object.entries(row).filter(([name]) => !names.includes(name)));

for (const [name, change] of [['key-called', (row) => ({ ...row, stage: 'key-called' })], ['unnamed', () => ({ stage: 'key-called' })], ['damaged', () => ({ stage: 'TEST' })],
  ['another CREATE', (row) => ({ ...row, createHash: 'a'.repeat(64) })], ['no request hash', (row) => without(row, 'requestHash')], ['another number', (row) => ({ ...row, nonce: row.nonce + 1 })],
  ['one more member', (row) => ({ ...row, TEST: 1 })], ['another request taken', (row) => ({ operationId: row.operationId, createHash: row.createHash, requestHash: row.requestHash, nonce: row.nonce,
    call: { stage: 'request-taken', requestId: 'TEST', requestHash: 'b'.repeat(64), nonce: row.nonce } })]]) {
  test(`handed out, no coordinates, wallet row ${name}: cancel changes nothing`, async (t) => {
    const p = await reopened(t, 'guarded', 'no coordinates'), [[key, row]] = await keyRows(p);
    await p.w.open.journal.put(key, change(row));
    const rows = await p.w.open.journal.entries();
    assert.equal((await p.cancel()).message, detailsMissing(p.order.operationId));
    assert.deepEqual(await p.w.open.journal.entries(), rows);
    assert.deepEqual([p.status(), p.counts()], ['payment_handoff', [0, 0]]);
  });
}

test('handed out and never signed: another request hash in the order, two rows, a signed transfer at that number, two journals or a source without its own send close nothing', async (t) => {
  const p = await reopened(t, 'guarded', 'older'), { open } = p.w, { journal, source } = open, order = p.w.stored(p.order), [[key, row]] = await keyRows(p);
  const close = (changed = {}, store = journal, handed = undefined) => closeUncalledPayment({ ...source, journal, ...changed }, store, order, handed);
  assert.equal(await close({}, journal, 'b'.repeat(64)), false);
  assert.equal(await close({ rpc: undefined }), false);
  const other = openDurableWalletJournal({ path: join(await p.w.copy(), 'other.sqlite'), mode: 'create' });
  t.after(() => other.close());
  const again = (changed = {}, store = p.w.open.journal) => closeUncalledPayment({ ...p.w.open.source, journal: p.w.open.journal, ...changed }, store, order);
  assert.equal(await again({}, other), false);
  await p.w.open.journal.put('devnet/payment-key/TEST-second', row);
  assert.equal(await again(), false);
  await p.w.open.journal.put('devnet/payment-key/TEST-second', { ...row, operationId: 'TEST-other' });
  const create = (await p.w.open.journal.entries()).find(([name]) => name.startsWith('devnet/native-transfer/'))[1], hash = 'c'.repeat(64);
  await p.w.open.journal.put(`devnet/native-transfer/${hash}`, { ...create, hash, nonce: row.nonce, signedTransaction: { ...create.signedTransaction, hash, content: p.payload.content } });
  assert.equal(await again(), false);
  assert.deepEqual([await p.w.open.journal.get(key), p.counts()], [row, [0, 0]]);
});

// A second process on the same wallet file closes the row as the cancel does. Its source is a stand-in; the locks, the rows and their checks are real.
function closeInAnotherProcess(p) {
  const { open } = p.w, at = (path) => new URL(path, import.meta.url).href;
  const input = { path: p.w.journalPath, order: p.w.stored(p.order), pins: open.source.pins, lane: nativeWalletLaneKey(open.source.pins, open.address) };
  const script = `const { openDurableWalletJournal } = await import(${JSON.stringify(at('../src/wallet/durable-journal.mjs'))});
    const { closeUncalledPayment } = await import(${JSON.stringify(at('../src/wallet/payment-key.mjs'))});
    const { path, order, pins, lane } = JSON.parse(process.env.TEST_INPUT), journal = openDurableWalletJournal({ path, mode: 'open' });
    const source = { journal, pins, rpc() {}, cancelNativeTransfer: ({ unissued }) => journal.withWalletLock(lane, async () => ({ cancelled: await unissued() })) };
    console.log('closed ' + await closeUncalledPayment(source, journal, order));
    journal.close();`;
  return new Promise((resolve, reject) => execFile(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, NODE_TEST_CONTEXT: '', TEST_INPUT: JSON.stringify(input) } },
    (error, stdout) => (error ? reject(error) : resolve(/^closed (true|false)$/m.exec(stdout)?.[1]))));
}

test('two processes, the row closed first: the wallet took the payload before, and its key call is refused', async (t) => {
  const p = await reopened(t, 'guarded', 'own');
  let closed, during;
  p.w.onApprove = async () => { [[, during]] = await keyRows(p); closed = await closeInAnotherProcess(p); };
  const { success } = await p.w.send(p.payload);
  assert.deepEqual([during.call.stage, closed, success, p.counts()], ['request-taken', 'true', false, [0, 0]]);
  p.w.onApprove = null;
  assert.equal((await p.w.send(p.payload)).success, false);
  assert.equal((await keyRows(p))[0][1].stage, 'key-closed');
  assert.deepEqual(p.counts(), [0, 0]);
});

test('two processes, the key called first: the row is not closed, and the cancel holds the order', async (t) => {
  const p = await reopened(t, 'signed', 'older'), rows = await keyRows(p);
  assert.equal(rows[0][1].stage, 'key-called');
  assert.equal(await closeInAnotherProcess(p), 'false');
  assert.deepEqual(await keyRows(p), rows);
  assert.match((await p.cancel()).message, HELD);
  assert.deepEqual(p.counts(), [1, 0]);
});

// Every form the product writes under devnet/native-transfer/ and devnet/payment-key/ for an order that has ended.
test('a wallet with many finished earlier payments, two of them without a named row, still prepares, cancels and pays a new order', async (t) => {
  const p = await reopened(t, 'settled', 'own'), { w, seller } = p, key = () => w.open.lane;
  // The earlier orders began more than an hour ago, so the limit of starts in one hour does not count them.
  const begin = () => { w.open.db.prepare('UPDATE operations SET created_at = ?').run(iso(T0 - 2 * HOUR_MS)); return w.order({ seller }); };
  const approve = async (order) => { // the buyer confirms the earlier orders that are shown
    assert.equal(order.refused, undefined);
    const { code, details } = await w.approve(order).then(() => ({}), (error) => error);
    if (code !== 'open_paid_order') return code;
    await w.open.service.acknowledgePaidOrders({ ...order, operationIds: details.openPaidOrders.map((one) => one.operationId) }, details.openPaidOrders);
    return (await step(() => w.approve(order))).code;
  };
  const payloadOf = (order) => w.open.coordinates.get(order.operationId).payload, cancel = (order) => w.open.service.cancel({ accountId: w.open.accountId, operationId: order.operationId });
  for (const guarded of [false, true, true, false, true, true]) { // without the guard the wallet's row names no order
    const order = await begin();
    assert.equal(await approve(order), undefined);
    if (guarded) await w.open.service.nativePaymentLane({ ...order, key: key() });
    assert.equal((await w.send(payloadOf(order))).success, true);
    assert.equal((await w.open.service.reportWalletResult({ ...order, txHash: w.signatures.at(-1) })).operation.status, 'settled_verified');
  }
  const ended = await begin(); // signed, never sent, ended by the proof for its own bytes
  await approve(ended);
  await w.open.service.nativePaymentLane({ ...ended, key: key() });
  w.crashAfterSigning = true;
  await w.send(payloadOf(ended));
  w.crashAfterSigning = false;
  for (let round = 0; round < 3 && w.stored(ended).status !== 'cancelled'; round += 1) { w.node.head += 60; await cancel(ended); }
  assert.equal(w.stored(ended).status, 'cancelled');
  const rows = await keyRows(p), stages = rows.map(([, row]) => (row.operationId ? row.stage : 'unnamed'));
  assert.deepEqual([stages.filter((stage) => stage === 'unnamed').length, stages.length], [2, 8]);

  const [paid, sent] = [w.signatures.length, w.sends().length], left = await begin();
  w.nonceDown = true;
  assert.equal(await approve(left), 'no code'); // approved, not handed out
  w.nonceDown = false;
  assert.equal(w.stored(left).status, 'approved');
  // The ended forms that this run did not write itself, beside every row it wrote, on a host with key rows and on one with two journals.
  const entries = await w.open.journal.entries(), order = w.stored(left), [, intent] = entries.findLast(([name, row]) => name.startsWith('devnet/native-transfer/') && row.signedTransaction.content.type === 'native');
  const [, named] = rows.find(([, row]) => row.contentJson), { hash } = named, own = without(named, 'stage', 'requestId', 'hash', 'referenceBlock', 'contentJson'), closing = { build: '1.0.0-rc.33', block: { number: 9, hash } };
  const forms = [...[{ failure: { withheld: true } }, { failure: { unsent: true }, closing }, { failure: { blockNumber: 9, nonceFence: 1 }, closing }, { failure: { blockNumber: 9, supersededByHash: hash } }]
    .map((form, at) => [`devnet/native-transfer/TEST-${at}`, { ...intent, receipt: undefined, stage: 'failed', ...form }]),
  ['devnet/payment-key/TEST-closed', { ...own, ...CLOSED }], ['devnet/payment-key/TEST-ended', { ...named, closing: { ...closing, proof: { numberUsedBy: null, sameLogicalAddress: false } } }],
  ['devnet/payment-key/TEST-short', { ...own, stage: 'key-called' }]];
  const journal = { entries: async () => [...entries, ...forms] };
  assert.equal(await readEarlierHandoff({ journal }, {}, order), null);
  assert.equal(await readEarlierHandoff({ journal: w.open.journal }, w.open.journal, order), null);
  assert.equal((await cancel(left)).cancelled, true);

  const next = await begin();
  assert.equal(await approve(next), undefined);
  await w.open.service.nativePaymentLane({ ...next, key: key() });
  assert.equal((await w.send(payloadOf(next))).success, true);
  assert.deepEqual([w.signatures.length, w.sends().length], [paid + 1, sent + 1]);
});

test('a damaged wallet row holds the order: nothing is handed out or cancelled', async (t) => {
  const p = await reopened(t, 'included', 'older');
  await p.w.open.journal.put('devnet/payment-key/TEST-damaged', { stage: 'TEST' });
  assert.equal((await p.goOn()).handoff, 'unresolved_payment');
  assert.match((await p.cancel()).message, NAMED);
  assert.deepEqual([p.status(), p.counts()], ['approved', [1, 1]]);
});

test('the wallet store names only its own order: with key rows, with two journals and their signed transfers alone, and never when unreadable', async (t) => {
  const p = await reopened(t, 'included', 'older'), rows = await p.w.open.journal.entries(), order = p.w.stored(p.order), { journal } = p.w.open;
  const isKey = ([key]) => key.startsWith('devnet/payment-key/'), over = (entries) => ({ journal: { entries: async () => entries } });
  assert.equal(rows.filter(isKey).length, 1);
  const other = structuredClone(order); // the same buyer, seller and price, with its own Agreement
  other.id = 'TEST-other-order';
  other.state.protocol.agreement.anchorReceipt.transactionRef.value = 'a'.repeat(64);
  const read = (entries, operation) => readEarlierHandoff(over(entries), {}, operation), transfers = rows.filter((row) => !isKey(row));
  assert.deepEqual((await readEarlierHandoff({ journal }, journal, order)).payload, p.payload);
  assert.equal(await readEarlierHandoff({ journal }, journal, other), null);
  assert.deepEqual(await read(transfers, order), { payload: p.payload, requestHash: null });
  assert.equal(await read(transfers, other), null);
  assert.equal(await read(transfers.filter(([, row]) => row?.signedTransaction?.content.type !== 'native'), order), null);
  const changed = rows.map(([key, row]) => [key, isKey([key]) ? { ...row, requestHash: 'b'.repeat(64) } : row]);
  assert.deepEqual(await read(changed, order), { payload: null, requestHash: 'b'.repeat(64) });
  await assert.rejects(read([...rows, ['devnet/payment-key/TEST', null]], order), { code: 'paid_approval_used' });
  await assert.rejects(readEarlierHandoff({ journal: { entries: async () => { throw new Error('TEST unreadable'); } } }, {}, order), /TEST unreadable/);
});

for (const mode of ['signed', 'pending', 'included', 'settled']) {
  test(`(iv) coordinates without the handoff event, payment ${mode}: neither a second payment nor a cancelled paid order`, async (t) => {
    const p = await reopened(t, mode, 'no event'), { status, next } = p.show(), refused = { handoff: 'unresolved_payment', lane: 'native_payment_lane_held', wallet: 'paid_approval_used' };
    assert.equal(status, 'approved');
    assert.match(next, APPROVED);
    assert.deepEqual(await p.goOn(), refused);
    await p.restart();
    assert.deepEqual(await p.goOn(), refused);
    assert.equal(await p.buy('the same seller'), 'prepare: unpaid_purchase_account_limit');
    assert.match((await p.cancel()).message, ['pending', 'included'].includes(mode) ? STARTED : HELD);
    for (const where of SELLERS) assert.equal(await p.buy(where), 'prepare: unresolved_payment');
    if (mode === 'signed') { // ends as in case (i)
      p.w.node.head += 60;
      assert.match((await p.cancel()).message, HELD);
      p.w.node.head += 60;
      assert.equal((await p.cancel()).cancelled, true);
    } else {
      p.w.land();
      const { value } = await p.verify(p.hash);
      assert.equal(value.operation.status, 'settled_verified');
      assert.equal((await p.cancel()).code, 'invalid_state');
    }
    // Only the order cancelled with its saved closing proof makes room for a new payment without a separate yes.
    assert.equal(await p.buy('the same seller'), mode === 'signed' ? 'sent' : 'approve: open_paid_order');
    assert.deepEqual(p.counts(), mode === 'signed' ? [2, 1] : p.paid);
  });
}

for (const mode of ['signed', 'pending', 'included']) {
  test(`(v) handoff event without its coordinates, payment ${mode}: no second payment, and once it is included its own hash settles it`, async (t) => {
    const p = await reopened(t, mode, 'no coordinates'), { status, next } = p.show();
    assert.equal(status, 'payment_handoff');
    assert.equal(next, detailsMissing(p.order.operationId));
    assert.deepEqual(await p.goOn(), READ_BACK);
    await p.restart();
    assert.deepEqual(await p.goOn(), READ_BACK);
    for (const where of SELLERS) assert.match(await p.buy(where), /^prepare: /);
    if (mode !== 'signed') {
      p.w.land();
      assert.equal((await p.verify(p.hash)).value.operation.status, 'settled_verified');
      assert.equal((await p.cancel()).code, 'invalid_state');
    } else assert.match((await p.cancel()).message, HELD);
    assert.deepEqual(p.counts(), p.paid);
  });
}

for (const mode of ['pending', 'included']) {
  for (const where of SELLERS) {
    test(`(v) handoff event without its coordinates, payment ${mode}: cancel holds the paid order, and a new purchase at ${where} is not paid (1 signature, 1 send)`, async (t) => {
      const p = await reopened(t, mode, 'no coordinates'), { cancelled } = await p.cancel();
      p.w.land();
      await p.readBack();
      const bought = await p.buy(where);
      assert.deepEqual({ cancelled, bought: bought === 'sent', counts: p.counts() }, { cancelled: false, bought: false, counts: [1, 1] });
    });
  }
}

test('(v) handoff event without its coordinates, settled: the order stays settled and is not cancelled', async (t) => {
  const p = await reopened(t, 'settled', 'no coordinates');
  assert.equal(p.show().status, 'settled_verified');
  assert.equal((await p.goOn()).wallet, 'paid_approval_used');
  assert.equal((await p.cancel()).code, 'invalid_state');
  assert.equal(await p.buy('the same seller'), 'approve: open_paid_order');
  assert.deepEqual(p.counts(), [1, 1]);
});

for (const mode of ['signed', 'pending']) {
  test(`(vi) whole folder put back, payment ${mode}: going on signs again at the same account number, so at most one payment is included`, async (t) => {
    const p = await reopened(t, mode, 'folder');
    assert.equal(p.show().status, 'approved');
    p.w.pending = mode === 'pending';
    assert.deepEqual(await p.goOn(), { handoff: 'payload 2', lane: 'issued', wallet: 'sent' });
    p.w.pending = false;
    assert.deepEqual(p.counts(), mode === 'pending' ? [2, 2] : [2, 1]);
    assert.equal(p.w.node.broadcasts.filter(({ content }) => content.type === 'native').every(({ content }) => content.nonce === p.payload.content.nonce), true);
  });
}
