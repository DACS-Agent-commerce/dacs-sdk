// One buyer wallet's Agreement CREATEs over real files: the purchase store and the durable wallet journal are SQLite files that
// `reopen()` closes and opens again, as after a restart. The purchase service, protocol, wallet bridge, adapter and payment lane
// checks are the real ones; the node, the wallet's signer and the seller exchange are stand-ins. Every key is made at test time.
import { BARE_HASH_DOMAIN } from '../../src/dacs/transaction-signature-domain.mjs';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { contentHash, createFixedPriceAgreementSigningPlan, fixedPriceAgreementSignedBytes, sha256Hex } from '@kynesyslabs/dacs';
import { BLOCK_SECONDS, IDENTITY, scriptedNode } from './agreement-create-node.mjs';
import { installPurchaseAdmissionHook, loadAdmissionDouble } from './purchase-admission-hook.mjs';
import { resolve } from './stored-request-flow-loader.mjs';
import { createEphemeralWallet } from '../fixtures/wallet.mjs';

installPurchaseAdmissionHook();
registerHooks({ resolve });
const { setPurchaseAdmission } = await loadAdmissionDouble();
const { openDatabase, transaction, isUniqueViolation } = await import('./purchase-integrity-database.mjs');
const { fixtureApproval, offlineBinding, seedApproval } = await import('./approval-reader.mjs');
const { readOnlyBoundary } = await import('./read-only-boundary.mjs');
const { createPurchaseOperations } = await import('../../src/host/purchase-ops.mjs');
const { createCoordinateStore, createLocalPurchaseAccount } = await import('../../src/index.mjs');
const { createPurchaseService } = await import('../../src/purchases.mjs');
const { createPurchaseWalletBridge } = await import('../../src/purchase/wallet-bridge.mjs');
const { createProtocolPurchases, createSellerRequestRecords, OFFLINE_AGREEMENT_PROFILE } = await import('../../src/dacs/protocol-purchases.mjs?wallet-flow');
const { NATIVE_AGREEMENT_PAYMENT, nativeAgreementPaymentConfig } = await import('../../src/dacs/native-agreement-payment-consumer.mjs');
const { createSourceDemoSellerTransport } = await import('../../src/dacs/source-demo-seller-transport.mjs');
const { createDevnetNativeCommitmentCapability, DEVNET_NATIVE_COMMITMENT_MARKER } = await import('../../src/devnet-demo/commitment-consumer.mjs');
const { createDevnetAgreementTransport, DEVNET_AGREEMENT_KIND, DEVNET_AGREEMENT_PROFILE, nativeWalletLaneKey } = await import('../../src/wallet/devnet-native-transport.mjs');
const { openDurableWalletJournal } = await import('../../src/wallet/durable-journal.mjs');
const { walletLane } = await import('../../src/wallet/wallet-lane.mjs');
const { createEffectHistory } = await import('../../src/wallet/effect-history.mjs');
const { formatHolderInstance, OS_IDENTITY } = await import('../../src/wallet/holder-incarnation.mjs');

const NETWORK = 'testnet', ENDPOINT = 'https://rpc.invalid/', SELLER_ENDPOINT = 'https://seller.invalid';
const WINDOW_MS = 3_600_000, PRICE_OS = 1_000_000_000n, SESSION_KEY = 'a'.repeat(64);
const RECEIPT_LIMITS = { receiptFeeCeilings: { payFeeCeilingOs: '1000', anchorFeeCeilingOs: '2000' }, buyerMandateCapOs: '100000000000' };
const JOBS = ['01M5YKPJG0248H248H248H248H', '01M5YKPJG0248H248H248H249A', '01M5YKPJG0248H248H248H249B'];

// The locks held when an image was taken belong to the killed process: its lease is free and its PID names no process or another one.
function leaveLocks(directory) {
  const db = new DatabaseSync(join(directory, 'journal.sqlite'));
  try {
    const locks = db.prepare('SELECT key FROM locks').all();
    if (locks.length === 0) return;
    const { pid } = spawnSync(process.execPath, ['--version']), killed = '00000000-0000-4000-8000-000000000001';
    const instance = formatHolderInstance('0'.repeat(32), { pid, process: killed, namespace: { ...OS_IDENTITY.self, start: '1' } });
    mkdirSync(join(directory, 'holders'), { mode: 0o700 });
    writeFileSync(join(directory, 'holders', `${killed}.sqlite`), '', { mode: 0o600 });
    for (const { key } of locks) db.prepare('UPDATE locks SET instance = ?, pid = ? WHERE key = ?').run(instance, pid, key);
  } finally { db.close(); }
}

function signedAgreement(buyer, seller, jobId) {
  const party = (role, wallet) => ({ role, primaryClaim: wallet.claim, bundleHash: 'e'.repeat(64), vetRecordRef: { anchor: { kind: 'https', locator: 'https://example.invalid/vet' }, contentHash: 'f'.repeat(64) } });
  const draft = { payeeBoundAgreementVersion: '1', derivedFromPattern: 'fixed-price', jobId, listingRef: { listingId: 'TEST-listing', version: 1, contentHash: 'c'.repeat(64) }, generatedAt: BLOCK_SECONDS * 1000,
    parties: [party('buyer', buyer), party('seller', seller)], terms: { price: { currency: 'DEM', amount: '1' }, rail: { railId: 'demos-native:DEM', railVersion: 1 },
      payoutBindings: [{ payeeAddress: seller.address, phaseIndex: 2, railId: 'demos-native:DEM' }], deliverable: { deliverableType: 'storage-program', hash: 'd'.repeat(64) }, deadline: Date.now() + 2 * WINDOW_MS } };
  const bytes = fixedPriceAgreementSignedBytes(createFixedPriceAgreementSigningPlan(draft));
  return { ...draft, signatures: [buyer, seller].map((wallet) => ({ party: wallet.claim, algorithm: 'ed25519', value: wallet.signBytes(bytes).toString('base64url') })) };
}

/**
 * Builds the world. `host.answer(request)` is the host's answer to the CREATE question: `true` gives the permit. `wallet.outcome` is
 * `'answers'`, `'lost'` (the node took the CREATE, the answer never came) or `'refuses'` (over the fee limit, before it signs). `clock.skewMs` moves the service clock alone and
 * `stop.on` stops the host. `bridgeFor` replaces the packaged wallet bridge; with `serviceBridge` the service builds its own, with no host
 * callback. `readAgreementDelivery` is the host's delivery record and `onAgreementCreateClaimed` its request hook; `reopen(from, overrides)` can replace both. `onPut(key, record)` sees each journal write first, and `rows(entries)` replaces what the journal reads back.
 * `at(point)` runs at each named point of a CREATE: handoff, signed, confirm-started, lane-record, broadcast (the node took it) and accepted.
 * `image()` copies both files as a process killed there leaves them, its locks included, and `reopen(image)` starts from that copy.
 * `purchase()` saves a new purchase whose Agreement the buyer signed; `reachGuard(id)` takes it on to its payment offer and guard.
 */
export function agreementCreateWorld(t, { serviceBridge = false, readAgreementDelivery, onAgreementCreateClaimed } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-agreement-create-')));
  const buyer = createEphemeralWallet(), seller = createEphemeralWallet(), node = scriptedNode(buyer), artifacts = new Map(), accountId = `local:${buyer.address}`;
  let directory = join(root, 'live'), images = 0;
  mkdirSync(directory, { mode: 0o700 });
  const world = { buyer, node, host: { questions: 0, answer: () => true }, wallet: { requests: 0, outcome: 'answers' }, clock: { skewMs: 0 }, stop: { on: false }, bridgeFor: undefined, onPut: undefined, onLock: undefined, rows: undefined, at: undefined, locks: [], sellerCalls: 0 };
  const now = () => Date.now() + world.clock.skewMs, stopped = () => world.stop.on;
  const expected = { network: NETWORK, chainIdentity: IDENTITY, pinVersion: 'TEST-pin', endpoint: ENDPOINT, transportAuthority: 'TEST-owner' };
  // Each world has a node of its own, so its confirmed blocks are read over a connection of its own.
  const context = { network: NETWORK, endpoint: ENDPOINT, transportAuthority: expected.transportAuthority, connectionId: `TEST-connection-${randomUUID()}` };
  let journalId, open;

  // An approved CREATE as the SDK signs it: its fees, the four edits it makes and the signature over its content hash. `change(content)`
  // alters it before `by` signs.
  const signCreate = (approved, { change = () => {}, by = buyer } = {}) => {
    const account = buyer.address, create = approved.data[1], edit = (type, operation, amount) => ({ type, operation, isRollback: false, account, txhash: '', amount });
    const content = JSON.parse(JSON.stringify({ ...approved, transaction_fee: { network_fee: '1', rpc_fee: '0', additional_fee: '0', rpc_address: null }, gcr_edits: [edit('balance', 'remove', '1000000000'),
      { type: 'storageProgram', target: approved.to, isRollback: false, txhash: '', context: { operation: 'CREATE_STORAGE_PROGRAM', sender: account, data: { variables: create, metadata: create.metadata } } },
      edit('balance', 'remove', '1000000000'), edit('nonce', 'add', 1)] }));
    change(content);
    const hash = sha256Hex(JSON.stringify(content));
    return { hash, content, signature: { type: 'ed25519', data: by.signHex(hash) } };
  };

  // The packaged wallet: it signs the exact request, keeps the signed bytes in its dispatch history, then its lane and native records, and
  // hands the CREATE to the node once. It says that it enforces the fee limit it is given.
  const requestWallet = ({ anchorJournal }) => ({ enforcesFeeCeiling: true, getPublicAccount: () => ({ address: buyer.address }),
    getWriteProfile: () => ({ profile: DEVNET_AGREEMENT_PROFILE, network: NETWORK, transactionKinds: [DEVNET_AGREEMENT_KIND] }),
    request: async (request) => {
      const [approved] = request.params;
      world.wallet.requests += 1;
      await world.at?.('handoff', request);
      if (world.wallet.outcome === 'refuses') return { success: false, error: { code: 'write-fee-cap' } };
      const signedTransaction = signCreate(approved.transaction.content, {
        change: content => { if (world.wallet.referenceBlock !== undefined) content.reference_block = world.wallet.referenceBlock; },
      });
      const { hash, content } = signedTransaction, bytes = Buffer.from(JSON.stringify(signedTransaction)), history = createEffectHistory({ journal: open.file });
      if (world.wallet.outcome === 'self-refused') return { success: false, error: { code: 'payload_mismatch' } };
      const pass = { operationId: `TEST-${hash}`, lane: nativeWalletLaneKey(expected, buyer.address), kind: 'create', paidWrite: true, debitOs: '0', pinVersion: expected.pinVersion, artifactHash: sha256Hex(bytes), passId: 'p1' };
      for (const [state, extra] of [['signed', { bytes: bytes.toString('base64') }], ['confirm-started', {}]]) { await history.append({ ...pass, ...extra, state }); await world.at?.(state); }
      const record = { stage: 'broadcast-started', hash, nonce: content.nonce, signedTransaction, networkBinding: await open.source.observeBinding() };
      const lane = walletLane({ network: NETWORK, chainIdentity: IDENTITY, address: buyer.address });
      if (world.wallet.keepDomain) {
        await anchorJournal.put(lane, { ...record, lane, approved: structuredClone(approved), signatureDomain: BARE_HASH_DOMAIN });
      } else {
      await anchorJournal.put(lane, { ...record, lane, approved: structuredClone(approved) });
      }
      await world.afterLane?.();
      for (const key of [nativeWalletLaneKey(expected, buyer.address), `devnet/native-transfer/${hash}`]) await open.journal.put(key, record);
      await world.at?.('lane-record');
      node.take(signedTransaction);
      await world.at?.('broadcast');
      return world.wallet.outcome === 'lost' ? { success: false, error: { code: 'outcome_unknown' } } : { success: true };
    } });
  const obtainPaidWritePermit = async (request) => {
    world.host.questions += 1;
    return (await world.host.answer(request)) === true ? world.host.permit ?? {} : null;
  };
  const packagedBridge = ({ permit = true } = {}) => createPurchaseWalletBridge({ walletFactory: () => ({ rpcUrl: ENDPOINT, network: NETWORK, journal: open.journal, sourceCapability: open.source, requestWallet, obtainPaidWritePermit: permit ? obtainPaidWritePermit : undefined }) });

  // The seller exchange: it reads the Agreement CREATE back, anchors when there is none, and reads that back.
  async function exchange({ plan, anchorAdapter }) {
    const artifact = artifacts.get(plan.agreementHash), input = { artifact, agreementHash: plan.agreementHash, logicalAddress: `dacs3:agreement:${artifact.jobId}` };
    const handBack = ({ disposition, reason }, stage) => ({ disposition, stage, reason });
    let seen = await anchorAdapter.reconcileAgreementAnchor(input);
    if (seen.disposition === 'absent') {
      const submitted = await anchorAdapter.anchorAgreement(input);
      if (submitted.disposition !== 'submitted') return handBack(submitted, 'anchor');
      await world.at?.('accepted');
      seen = await anchorAdapter.reconcileAgreementAnchor(input);
    }
    return seen.disposition === 'present' ? { disposition: 'anchored', result: { agreement: artifact, agreementHash: plan.agreementHash, agreementRef: seen.value.ref, anchorReceipt: seen.value.anchorReceipt } } : handBack(seen, 'reconcile');
  }

  function start(overrides = {}) {
    const host = { readAgreementDelivery, onAgreementCreateClaimed, ...overrides };
    const db = openDatabase(join(directory, 'purchases.sqlite')), store = { transaction, isUniqueViolation };
    const file = openDurableWalletJournal({ path: join(directory, 'journal.sqlite'), ...(journalId ? { mode: 'open', expectedJournalId: journalId } : { mode: 'create' }) });
    journalId = file.journalId;
    const entries = async () => { const rows = await file.entries(); return world.rows ? world.rows(rows) : rows; };
    const journal = { ...file, entries, get: async (key) => (world.rows ? (await entries()).find(([name]) => name === key)?.[1] : file.get(key)),
      put: async (key, value) => { await world.onPut?.(key, value); return file.put(key, value); }, withWalletLock: (key, work) => { world.locks.push(key); world.onLock?.(key); return file.withWalletLock(key, work); } };
    const source = createDevnetAgreementTransport({ boundary: readOnlyBoundary, expected, journal, now: () => Date.now(), fetchImpl: node.fetch,
      transportOwner: { getContext: () => ({ ...context, connectionId: world.connectionId ?? context.connectionId }), acquireConnectionFence: async () => ({ context: { ...context }, release() {} }) } });
    const ops = createPurchaseOperations({ db, store, handoffSecret: 'TEST-agreement-create-secret-0000000000', handoffTtlMs: 24 * WINDOW_MS, now }), coordinates = createCoordinateStore({ db, now });
    const accounts = createLocalPurchaseAccount({ db, store, wallet: buyer.address });
    const chain = { network: NETWORK, pinnedIdentity: IDENTITY, networkIdentity: async () => ({ identity: IDENTITY, mode: 'public-chain-read' }), getTransactionFees: async () => 1n, getAddressNonce: async () => node.nonce };
    const walletAgreement = { rpcUrl: ENDPOINT, network: NETWORK, journal, sourceCapability: source, readAgreementDelivery: host.readAgreementDelivery, ...(serviceBridge ? { walletFactory: requestWallet } : { bridgeFor: (operation) => (world.bridgeFor ?? packagedBridge)(operation) }) };
    const payment = nativeAgreementPaymentConfig(source, { walletConfig: walletAgreement, sellerSr2Commitment: { publicProjection: true }, ops, coordinates, fetchImpl: node.fetch, now: () => Date.now() });
    globalThis[Symbol.for('TEST-wallet-protocol-flow')] = { payment, evidence: null, exchange, chain: { readCommitment: async () => ({ status: 'indeterminate', reason: 'TEST-commitment-pending' }) }, answer: async () => { world.sellerCalls += 1; throw new Error('TEST-seller-offline'); } };
    const sellerTransport = createSourceDemoSellerTransport({ authority: 'TEST-agreement-create', delegatedCommandsFor: () => ({ endpoint: SELLER_ENDPOINT, approval: fixtureApproval({ db, binding: offlineBinding, approvedAt: Date.now() }) }),
      sessionPolicyFor: () => ({}), endpointProofFor: () => ({}), effectBoundary: readOnlyBoundary });
    const common = { db, ops, coordinates, store, stopped, chain, feeCeilingOs: '50000000000', now };
    const protocol = createProtocolPurchases({ ...common, ...RECEIPT_LIMITS, onAgreementCreateClaimed: host.onAgreementCreateClaimed, admission: { binding: offlineBinding, currentLocal: () => ({}) }, buyerAccess: { assertWallet() {} }, listingVerifier: { verify: () => { throw new Error('TEST no Listing read'); } }, service: { kind: 'fixed-text' },
      dacsProtocol: { walletAgreement, nativeAgreementPayment: source, nativeSellerCommitment: createDevnetNativeCommitmentCapability({ authority: 'TEST-RUN-create000000' }), sellerTransport } });
    const options = { ...common, protocol, accounts, verifier: { verify: async () => null }, challenges: {}, purposes: { APPROVE_PURCHASE: 'TEST-approve' }, config: { demAmountEncoding: 'os-string', publicOrigin: 'https://portal.invalid' } };
    return { db, file, journal, source, ops, coordinates, protocol, options, service: createPurchaseService(options), sellerTransport };
  }
  const close = () => { open.source.close(); open.file.close(); open.db.close(); };
  setPurchaseAdmission('testnet-tp1');
  open = start();
  t.after(() => { setPurchaseAdmission('held'); close(); rmSync(root, { recursive: true, force: true }); });

  const row = (id) => open.ops.get(accountId, id);
  const planOf = async (id) => (await open.file.entries()).find(([key, plan]) => key.startsWith('sr2/adapter/') && plan.logicalAddress === `dacs3:agreement:${row(id).terms.protocol.jobId}`)?.[1];
  // The getters stay getters: after `reopen()` they answer for the files that are open then.
  return Object.defineProperties(world, Object.getOwnPropertyDescriptors({
    accountId, seller, signCreate, reopen: (from = directory, overrides) => { close(); directory = from; open = start(overrides); },
    image: () => { const copy = join(root, `image-${images += 1}`); cpSync(directory, copy, { recursive: true, filter: (from) => basename(from) !== 'holders' }); leaveLocks(copy); return copy; },
    get directory() { return directory; }, get journalId() { return journalId; }, get service() { return open.service; }, get options() { return open.options; }, get coordinates() { return open.coordinates; }, get source() { return open.source; }, get protocol() { return open.protocol; },
    get journal() { return open.journal; }, get ops() { return open.ops; }, get db() { return open.db; }, packagedBridge, row, planOf,
    events: (id, type) => open.ops.history(id).filter((event) => event.type === type).map(({ data }) => data),
    submit: (id) => open.protocol.submitAgreement(row(id)),
    cancel: (id) => open.service.cancel({ accountId, operationId: id }),
    // The host's own release of an ended purchase's unsent plan.
    retire: (id) => open.service.retireUnsentAgreementPlan({ accountId, operationId: id }),
    recheck: async (id, extra = {}) => (await open.service.protocolRecheck({ operationId: id, token: open.ops.handoffTokenFor(id), ...extra })).operation,
    setAdmission: setPurchaseAdmission,
    suspend: (id, cause = 'seller_stopped') => createSellerRequestRecords({ db: open.db, ops: open.ops, transaction, holder: { get: () => row(id), set() {} }, now }).suspend(cause),
    // The saved window ends one millisecond ago on both clocks; the row still says agreement_pending.
    passWindow: (id) => { open.db.prepare('UPDATE operations SET expires_at = ? WHERE id = ?').run(new Date(Date.now() - 1).toISOString(), id); },
    purchase: () => {
      const jobId = JOBS[artifacts.size], artifact = signedAgreement(buyer, seller, jobId), agreementHash = contentHash(artifact), expiresAt = new Date(now() + WINDOW_MS).toISOString();
      artifacts.set(agreementHash, artifact);
      const terms = { approvalExpiresAt: expiresAt, buyer: { accountId, wallet: buyer.address }, seller: { claim: seller.claim, payee: seller.address }, price: { amount: '1', amountOs: String(PRICE_OS) }, listing: { ...artifact.listingRef }, network: NETWORK, rail: 'demos-native:DEM',
        domain: { network: NETWORK, rail: 'demos-native:DEM', mode: 'public-chain-read', chainIdentity: IDENTITY },
        protocol: { transportBinding: open.source.transportBinding, jobId, profile: OFFLINE_AGREEMENT_PROFILE, wireProfile: 'TEST-wire-profile', sellerAgent: SELLER_ENDPOINT, sellerCommitment: DEVNET_NATIVE_COMMITMENT_MARKER,
          sellerAgreementProjection: 'public-signed-create', nativePayment: NATIVE_AGREEMENT_PAYMENT, sellerTransport: open.sellerTransport.declaration } };
      const scope = { jobId, buyer: buyer.claim, seller: seller.claim, listingPin: { ...artifact.listingRef }, contextScopeHash: 'c'.repeat(64), agreementHash: null, route: '/dacs/v1/sessions/begin', expiresAt: now() + WINDOW_MS };
      const protocol = { stage: 'agreement-signing', signatures: { agreement: 'TEST-retained-signature' }, planned: { plan: { agreementHash }, draft: artifact, anchorAddress: `dacs3:agreement:${jobId}` },
        listing: { seller: { publicEndpoint: SELLER_ENDPOINT } }, sessionDelegation: { payload: { sessionPublicKey: SESSION_KEY, expiresAt: now() + WINDOW_MS }, signature: 'TEST-delegation' },
        sessionCommandCapability: { token: 'TEST-session-capability', scope: {}, generation: 1, expiresAt: now() + WINDOW_MS }, sessionBegin: { scope }, agreementBinding: { agreementHash } };
      const { operation } = open.ops.createIdempotent({ accountId, kind: 'purchase', idempotencyKey: jobId, request: { jobId }, status: 'agreement_pending', terms, termsHash: agreementHash, state: { protocol }, expiresAt, jobId });
      seedApproval(open.db, operation, offlineBinding, Date.now());
      return operation.id;
    },
    // Approves the anchored purchase, then passes the payment offer's lane gate and consumes the wallet guard once.
    async reachGuard(id) {
      const { protocol } = row(id).state, sellerReceipt = { agreementHash: protocol.agreement.hash, reservedMaximumOs: String(PRICE_OS + 3000n) };
      open.ops.transition(id, 'agreement_pending', 'approved', { state: { protocol: { ...protocol, sellerReceipt } }, event: 'TEST-approved' });
      const offered = await open.protocol.withNativePaymentLane(row(id), () => {
        open.ops.transition(id, 'approved', 'payment_handoff');
        return 'offered';
      });
      const guard = await open.protocol.readNativePaymentLane(row(id), walletLane({ network: NETWORK, chainIdentity: IDENTITY, address: buyer.address }));
      return { offered, guard: guard.stage, issued: row(id).state.protocol.nativePaymentLaneIssued };
    },
  }));
}

// This node reports the signature fork inactive and the wallet signs the bare hash.
export function agreementCreateWorldWithDomain(t, options) {
  const w = agreementCreateWorld(t, options);
  w.wallet.keepDomain = true;
  return w;
}

// When run as a child, stop inside the wallet lock with the claim committed and the handoff still in memory.
if (import.meta.main && process.send) {
  const w = agreementCreateWorld({ after: callback => process.once('exit', callback) });
  const operationId = w.purchase();
  w.onPut = async (_key, plan) => {
    if (plan.stage !== 'handoff-issued') return;
    const saved = await w.planOf(operationId);
    process.send({ directory: w.directory, journalId: w.journalId, operationId, buyerClaim: w.buyer.claim, buyerAddress: w.buyer.address,
      state: [saved.stage, w.row(operationId).state.protocol.walletAnchorClaimed, w.wallet.requests, w.node.broadcasts] });
    await new Promise(resolve => process.once('disconnect', resolve));
  };
  await w.submit(operationId);
}
