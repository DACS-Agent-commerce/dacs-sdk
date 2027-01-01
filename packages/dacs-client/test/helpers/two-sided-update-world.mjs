// A two-sided buyer over real files, for an update between two processes. The order gets its mark and both checks from the program's own
// steps, as in test/kit-client/buyer-step-world.mjs. The purchase store and the wallet journal are SQLite files, and the check, the
// purchase service, the wallet bridge and its number are the program's. The node, the wallet's signer and the seller's answers are
// stand-ins, and the buyer's own check record gets a made-up receipt. Select the profile before loading this module.
import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign as signWith } from 'node:crypto';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { installPurchaseAdmissionHook, loadAdmissionDouble } from './purchase-admission-hook.mjs';
import { resolveWalletFlow } from './wallet-flow-loader.mjs';

installPurchaseAdmissionHook();
registerHooks({ resolve: (name, context, next) => resolveWalletFlow(name, context) ?? next(name, context) });
const { setPurchaseAdmission } = await loadAdmissionDouble();
const dacs = await import('@kynesyslabs/dacs');
const wire = await import('@kynesyslabs/dacs/wire');
const { fixtureListing } = await import('../../../dacs-seller/test/fixtures/listings.mjs');
const { LOCAL, bindFixture } = await import('../fixtures/tp1-authority-reader.mjs');
const { scriptedNode } = await import('./agreement-create-node.mjs');
const { readOnlyBoundary } = await import('./read-only-boundary.mjs');
const client = (path) => import('../../src/' + path);
const { TWO_SIDED_PURCHASE_SCHEMA } = await client('purchase-state-schema.mjs');
const { createSqlitePurchaseStore } = await client('seams/purchase-store-not-wired.mjs');
const { createPurchaseOperations } = await client('host/purchase-ops.mjs');
const { composePurchaseChecks } = await client('host/purchase-checks.mjs');
const { createCoordinateStore } = await client('dacs/wallet-transactions.mjs');
const { createDevnetAgreementTransport, DEVNET_AGREEMENT_KIND, DEVNET_AGREEMENT_PROFILE, nativeWalletLaneKey, transferClaimsKey } = await client('wallet/devnet-native-transport.mjs');
const { createSourceDemoSellerTransport } = await client('dacs/source-demo-seller-transport.mjs');
const { createDemDeliveryContext, resolveDemDeliveryBuyerContext, DEM_DELIVERY_CONTEXT_SOURCE } = await client('dacs/dem-delivery-context-consumer.mjs');
const { createPurchaseWalletBridge } = await client('purchase/wallet-bridge.mjs');
const { openDurableWalletJournal } = await client('wallet/durable-journal.mjs');
const { registerWalletBinding } = await client('wallet/journal-identity.mjs');
const { createEffectHistory } = await client('wallet/effect-history.mjs');
const { walletLane } = await client('wallet/wallet-lane.mjs');
const { BARE_HASH_DOMAIN } = await client('dacs/transaction-signature-domain.mjs');
const { buildUnsignedIdentityBundle, attachIdentityPresentation } = await client('dacs/listing.mjs');
const { listingPin, agreementInput } = await client('dacs/purchase-protocol.mjs');
const { createTwoSidedVet, joinTwoSidedVet } = await client('dacs/two-sided-vet.mjs');
const { createProtocolPurchases, OFFLINE_AGREEMENT_PROFILE } = await client('dacs/protocol-purchases.mjs?wallet-flow');
const { createPurchaseService } = await client('purchases.mjs?wallet-flow');
const { contentHash, sha256Hex } = dacs;
const WINDOW_MS = 1_800_000;

/** A new private key for a test wallet, as text that the next process can read. */
export const newKey = () => generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' });

function walletOf(pem) {
  const key = createPrivateKey(pem), raw = createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(12), hex = raw.toString('hex');
  const signBytes = (bytes) => signWith(null, Buffer.from(bytes), key);
  return { address: '0x' + hex, claim: 'did:demos:agent:' + hex, publicKeyRaw: Buffer.from(raw), signBytes, signHex: (message) => '0x' + signBytes(message).toString('hex') };
}

/**
 * Opens the buyer over `directory`. `saved` is what `retain()` gave in an earlier process: the keys, the journal's id and the node.
 * `at(point)` runs at each named point: `exchange` (the signed Agreement is saved, nothing is anchored), `claimed` (the CREATE is
 * claimed, the wallet was not asked), `asked` (the wallet was asked and signed nothing) and `sent` (the node took the CREATE).
 * `skewMs` moves the buyer's clock. `counts` holds what this process did: `signatures` of the buyer, `exchanges` with the seller and `requests` to the wallet.
 */
export async function openBuyer({ directory, saved, skewMs = 0, at = () => {} }) {
  setPurchaseAdmission('testnet-tp1');
  const keys = saved?.keys ?? { buyer: newKey(), seller: newKey() }, buyer = walletOf(keys.buyer), seller = walletOf(keys.seller);
  const now = () => Date.now() + skewMs, counts = { signatures: 0, exchanges: 0, requests: 0 };
  const accountId = 'local:' + buyer.address, record = wire.TP1_APPROVED_IDENTITY_RECORD, { network, chainIdentity } = record;
  const node = Object.assign(scriptedNode(), saved?.node, { chainIdentity });
  const sign = (text) => { counts.signatures++; return buyer.signBytes(Buffer.from(text)).toString('base64url'); };

  const admission = await bindFixture({ readAuthority: async ({ local, sessionId, participants }) => ({ local, sessionId, chainIdentity, provenance: 'TEST-authority-1',
    participants: participants.map((claim) => ({ claim, profile: admission.binding.profile, modules: wire.TESTNET_PROFILE_TP1.tuple })) }) });
  const profile = admission.binding.profile;
  const db = new DatabaseSync(join(directory, 'buyer.sqlite'));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
  db.exec(TWO_SIDED_PURCHASE_SCHEMA);
  db.prepare('INSERT OR IGNORE INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, ?, ?, ?)').run(accountId, 'test', accountId, new Date(now()).toISOString());
  const file = openDurableWalletJournal({ path: join(directory, 'journal.sqlite'), ...(saved ? { mode: 'open', expectedJournalId: saved.journalId } : { mode: 'create' }) });
  const journal = { ...file, async put(key, value) { if (value?.stage === 'handoff-issued') await at('claimed'); return file.put(key, value); } };
  registerWalletBinding(admission.binding, file, buyer.claim);

  // The chain and the wallet's connection to it.
  const pins = { network, chainIdentity, pinVersion: record.pinVersion, endpoint: LOCAL.endpoint, transportAuthority: LOCAL.transportAuthority };
  const context = { ...LOCAL, network, connectionId: 'TEST-connection-' + randomUUID() };
  const source = createDevnetAgreementTransport({ expected: pins, boundary: readOnlyBoundary, journal, now: () => Date.now(), fetchImpl: node.fetch,
    transportOwner: { getContext: () => ({ ...context }), acquireConnectionFence: async () => ({ context: { ...context }, release() {} }) } });
  const claimsKey = (address) => transferClaimsKey(source.pins, address);
  const chain = { network, pinnedIdentity: chainIdentity, networkIdentity: async () => ({ identity: chainIdentity, mode: 'public-chain-read' }),
    getAddressBalance: async () => 10n ** 12n, getTransactionFees: async () => 1n, getAddressNonce: async () => node.nonce, getIdentities: async () => [] };

  // The wallet signs the exact request, keeps the signed bytes and its lane, and hands the CREATE to the node once.
  const signCreate = (approved) => {
    const account = buyer.address, create = approved.data[1], edit = (type, operation, amount) => ({ type, operation, isRollback: false, account, txhash: '', amount });
    const content = JSON.parse(JSON.stringify({ ...approved, transaction_fee: { network_fee: '1', rpc_fee: '0', additional_fee: '0', rpc_address: null }, gcr_edits: [edit('balance', 'remove', '1000000000'),
      { type: 'storageProgram', target: approved.to, isRollback: false, txhash: '', context: { operation: 'CREATE_STORAGE_PROGRAM', sender: account, data: { variables: create, metadata: create.metadata } } },
      edit('balance', 'remove', '1000000000'), edit('nonce', 'add', 1)] }));
    const hash = sha256Hex(JSON.stringify(content));
    return { hash, content, signature: { type: 'ed25519', data: buyer.signHex(hash) }, status: '', blockNumber: null };
  };
  const requestWallet = ({ anchorJournal }) => ({ enforcesFeeCeiling: true, getPublicAccount: () => ({ address: buyer.address }),
    getWriteProfile: () => ({ profile: DEVNET_AGREEMENT_PROFILE, network, transactionKinds: [DEVNET_AGREEMENT_KIND] }),
    async request({ params: [approved] }) {
      counts.requests++;
      await at('asked');
      const signedTransaction = signCreate(approved.transaction.content), { hash, content } = signedTransaction, bytes = Buffer.from(JSON.stringify(signedTransaction));
      const history = createEffectHistory({ journal: file }), nativeLane = nativeWalletLaneKey(source.pins, buyer.address);
      const pass = { operationId: 'TEST-' + hash, lane: nativeLane, kind: 'create', paidWrite: true, debitOs: '0', pinVersion: pins.pinVersion, artifactHash: sha256Hex(bytes), passId: 'p1' };
      await history.append({ ...pass, bytes: bytes.toString('base64'), state: 'signed' });
      await history.append({ ...pass, state: 'confirm-started' });
      const sent = { stage: 'broadcast-started', hash, nonce: content.nonce, signedTransaction, networkBinding: await source.observeBinding() };
      const lane = walletLane({ network, chainIdentity, address: buyer.address });
      await anchorJournal.put(lane, { ...sent, lane, approved: structuredClone(approved), signatureDomain: BARE_HASH_DOMAIN });
      for (const key of [nativeLane, 'devnet/native-transfer/' + hash]) await journal.put(key, { ...sent, storageWriteGas: null, storageWriteReferenceBlock: content.reference_block ?? null });
      node.take(signedTransaction);
      await at('sent');
      return { success: true };
    } });
  const bridge = () => createPurchaseWalletBridge({ walletFactory: () => ({ rpcUrl: pins.endpoint, network, journal, sourceCapability: source, requestWallet, obtainPaidWritePermit: async () => ({}) }) });
  const walletAgreement = { journal, sourceCapability: source, network, rpcUrl: pins.endpoint, bridgeFor: bridge };

  // The seller's side of the exchange: it signs the same Agreement, and the buyer anchors it when the chain has none.
  globalThis[Symbol.for('TEST-wallet-protocol-flow')] = { payment: null, evidence: null, answer: async () => { counts.exchanges++; throw new Error('TEST the seller is offline'); },
    async exchange({ plan, draft, agreementSignature, anchorAdapter }) {
      counts.exchanges++;
      await at('exchange');
      const signatures = [[buyer, agreementSignature], [seller, seller.signBytes(dacs.fixedPriceAgreementSignedBytes(plan)).toString('base64url')]].map(([{ claim }, value]) => ({ party: claim, algorithm: 'ed25519', value }));
      const artifact = { ...draft, signatures }, input = { artifact, agreementHash: plan.agreementHash, logicalAddress: dacs.fixedPriceAgreementLogicalAddress(draft.jobId) };
      assert.equal(contentHash(artifact), plan.agreementHash);
      const back = ({ disposition, reason }, stage) => ({ disposition, stage, reason });
      let seen = await anchorAdapter.reconcileAgreementAnchor(input);
      if (seen.disposition === 'absent') {
        const submitted = await anchorAdapter.anchorAgreement(input);
        if (submitted.disposition !== 'submitted') return back(submitted, 'anchor');
        seen = await anchorAdapter.reconcileAgreementAnchor(input);
      }
      return seen.disposition === 'present' ? { disposition: 'anchored', result: { agreement: artifact, agreementHash: plan.agreementHash, agreementRef: seen.value.ref, anchorReceipt: seen.value.anchorReceipt } } : back(seen, 'reconcile');
    } };

  // The other side of the check, by job: the records both sides signed and the pinned recipes.
  const jobs = new Map(), ofJob = (jobId) => jobs.get(jobId) ?? assert.fail('TEST the check asks about another order');
  const signed = (wallet, body) => ({ ...body, signature: { algorithm: 'ed25519', signer: wallet.claim, value: wallet.signBytes(Buffer.from('dacs-composite:v1:' + contentHash(body))).toString('base64url') } });
  const receiptOf = (vet) => ({ receiptVersion: '1', substrate: 'demos', finalityProfile: 'test', logicalAddress: dacs.compositeVerificationAddress(vet.jobId, vet.evaluatedParty), nativeAddress: 'stor-' + '0'.repeat(40),
    writer: vet.signature.signer, contentHash: contentHash(vet), transactionRef: { kind: 'transaction-hash', value: 'a'.repeat(64) }, state: 'finalized', observationDisposition: 'established', observedAt: now(),
    blockRef: { id: 'block' }, evidence: { kind: 'local-only', value: 'b'.repeat(64) } });
  const vetRef = (vet) => ({ anchor: { kind: 'storage-program', locator: receiptOf(vet).logicalAddress }, contentHash: contentHash(vet), signer: vet.signature.signer });
  async function recipes(jobId) {
    const signature = { algorithm: 'ed25519', signer: seller.claim, value: 'A'.repeat(86) };
    const recipe = { recipeVersion: 1, scheme: 'did', defaultMethod: { kind: 'self-signed' }, defaultMaxAgeSec: 3600, parserRules: { format: 'raw', matcher: 'present' }, retryClass: 'permanent', availability: 'live',
      governance: { proposedBy: seller.claim, acceptedAt: 1, anchoring: 'in-code' }, signature };
    const inCode = await dacs.authenticateInCodeRecipeSnapshot({ list: { entries: [recipe], signature: { ...signature } }, signerKey: { signer: seller.claim, publicKey: Uint8Array.from(seller.publicKeyRaw) }, verify: () => true });
    const store = dacs.createInMemoryFencedSessionStore();
    await store.create({ jobId, now: now() });
    return { store, leaseToken: (await store.acquireLease({ jobId, owner: 'buyer', ttlMs: WINDOW_MS, now: now() })).lease, inCode };
  }

  const store = createSqlitePurchaseStore(), ops = createPurchaseOperations({ db, store, now, handoffSecret: 'test'.repeat(10), handoffTtlMs: 86_400_000 }), coordinates = createCoordinateStore({ db, now });
  const common = { db, store, ops, coordinates, chain, now, stopped: () => false, feeCeilingOs: '50000000000' };
  const { twoSidedPorts, purchaseChecks } = composePurchaseChecks({ ...common, journal, claimsKey, accountId, currentProfile: profile, networkName: network, finalResultFrom: 'not-active', credentialAges: () => undefined });
  const twoSidedVet = createTwoSidedVet({ ...twoSidedPorts, registry: async ({ jobId }) => ofJob(jobId).pin, clock: () => ({ now: now(), uncertainty: 0 }),
    signatures: { resolvePublicKey: ({ signer }) => dacs.publicKeyFromRaw(Buffer.from(signer.split(':').at(-1), 'hex')),
      verify: ({ signedBytes, signature, publicKey }) => dacs.ed25519Verify(signedBytes, Buffer.from(signature.value, 'base64url'), publicKey) },
    write: async ({ record: vet, lastCheck }) => { lastCheck(); ofJob(vet.jobId).local = vet; return receiptOf(vet); },
    records: { fetch: async (jobId) => ({ copies: ofJob(jobId).arrivals, receiptOf: async (vet) => ({ from: 'chain', receipt: receiptOf(vet) }) }),
      // Stands in for the storage proof: the node itself holds the CREATE of the receipt.
      agreementStored: async ({ receipt }) => !node.hidden && node.created.some(({ hash, content }) => hash === receipt.transactionRef.value && content.to === receipt.nativeAddress) },
    replies: async ({ presentation, operation, signedRecord }) => {
      const { jobId } = operation.terms.protocol;
      const request = (body) => ({ connection: 'test', sender: () => seller.claim, bytes: Buffer.from(JSON.stringify({ jobId, ...body })) });
      const { challenge } = await presentation.issue(request({ buyer: buyer.claim, seller: seller.claim, idempotencyKey: operation.state.protocol.contextAcceptance.requestId }));
      const identity = buildUnsignedIdentityBundle({ address: seller.address, presentedAt: now(), sessionNonce: challenge.sessionNonce });
      assert.equal((await presentation.receive(request({ identityBundle: attachIdentityPresentation(identity, seller.signHex(identity.message)) }))).refusal, null);
      return signedRecord();
    } });
  const demDeliveryContext = createDemDeliveryContext({ authority: 'TEST-update', readBack: assert.fail, resolveSeller: assert.fail, resolveBuyer: ({ scope, buyerIdentityBundle }) => {
    const { listing, local, remote, startedAt } = ofJob(scope.jobId), input = agreementInput({ jobId: scope.jobId, listing, buyerBundle: buyerIdentityBundle, generatedAt: startedAt });
    input.seller.vetRecordRef = vetRef(local);
    input.buyer.vetRecordRef = vetRef(remote);
    return { disposition: 'present', value: { scope, input } };
  } });
  const endpoint = fixtureListing(seller, { now: now(), price: '1' }).seller.publicEndpoint;
  const sellerTransport = createSourceDemoSellerTransport({ authority: 'TEST-update', sessionPolicyFor: assert.fail, endpointProofFor: assert.fail, effectBoundary: readOnlyBoundary,
    delegatedCommandsFor: () => ({ endpoint, approval: { read: assert.fail, readBeginState: assert.fail } }) });
  const close = () => { source.close(); file.close(); db.close(); };
  let protocol, service;
  try {
    protocol = createProtocolPurchases({ ...common, admission, listingVerifier: { verify: assert.fail }, service: { kind: 'fixed-text' }, dacsProtocol: { twoSidedVet, walletAgreement, sellerTransport, demDeliveryContext } });
    service = createPurchaseService({ ...common, protocol, accounts: { listWallets: () => [{ address: buyer.address }] }, purchaseChecks: { ...purchaseChecks, proofStart: assert.fail, provePayment: assert.fail },
      verifier: { verify: assert.fail }, challenges: { issue: () => assert.fail('TEST no approval challenge') }, config: { demAmountEncoding: 'os-string', publicOrigin: 'https://portal.invalid' },
      purposes: { APPROVE_PURCHASE: 'test' }, paymentInclusionMarginMs: 180_000 });
  } catch (error) { close(); throw error; }

  const row = (id) => ops.get(accountId, id), stateOf = (id) => row(id).state.protocol;
  const call = (id, method, args = {}) => service[method]({ operationId: id, token: ops.handoffTokenFor(id), ...args });

  /** Saves a two-sided order of `jobId` and takes it through both checks and the seller's context, up to its Agreement text. */
  async function checkedOrder(jobId, listingId = 'TEST-update') {
    const startedAt = now(), signature = (wallet, text) => ({ algorithm: 'ed25519', signer: wallet.claim, value: wallet.signBytes(Buffer.from(text)).toString('base64url') });
    const unsigned = { ...fixtureListing(seller, { listingId, now: startedAt, price: '1' }), buyerRequirement: structuredClone(dacs.BASE_REQUIREMENT) };
    delete unsigned.signature;
    const listing = { ...unsigned, signature: signature(seller, 'dacs-listing:v1:' + contentHash(unsigned)) };
    const job = { listing, startedAt, arrivals: [], pin: await recipes(jobId) };
    jobs.set(jobId, job);
    const vetSide = joinTwoSidedVet(twoSidedVet, { ...common, binding: admission.binding, journal, claimsKey, transaction: store.transaction, freeEndedPlans: async () => [] });
    twoSidedPorts.ownList.add(seller.claim, startedAt);
    assert.deepEqual(await vetSide.usePaymentClock(now), []);
    const prepared = await vetSide.prepareTerms(accountId, seller.claim), expiresAt = startedAt + WINDOW_MS, approvalExpiresAt = new Date(expiresAt).toISOString();
    const terms = { approvalExpiresAt, buyer: { accountId, wallet: buyer.address }, seller: { claim: seller.claim, payee: seller.address }, listing: listingPin(listing), network, rail: 'demos-native:DEM',
      price: { amount: '1', amountOs: '1000000000' }, domain: { network, chainIdentity, rail: 'demos-native:DEM', mode: 'public-chain-read' },
      protocol: { ...prepared.terms, jobId, profile: OFFLINE_AGREEMENT_PROFILE, wireProfile: profile, sellerAgent: new URL(listing.seller.publicEndpoint).origin,
        transportBinding: source.transportBinding, sellerTransport: sellerTransport.declaration, agreementContext: DEM_DELIVERY_CONTEXT_SOURCE } };
    assert.equal(terms.protocol.partyCheck, 'two-sided');
    const challenge = { sessionNonce: sha256Hex(jobId), expiresAt: startedAt + 600_000 }, identity = buildUnsignedIdentityBundle({ address: buyer.address, presentedAt: startedAt, sessionNonce: challenge.sessionNonce });
    const buyerBundle = attachIdentityPresentation(identity, buyer.signHex(identity.message));
    const sessionDelegation = await wire.signSellerSessionDelegation({ version: '1', kind: 'seller-session-delegation', buyer: buyer.claim, seller: seller.claim, sessionPublicKey: walletOf(newKey()).address.slice(2),
      listingPin: terms.listing, jobId, notBefore: startedAt - 1000, expiresAt, profile }, { claim: buyer.claim, sign: buyer.signBytes }, admission.binding, LOCAL);
    const state = { ...prepared.forJob(jobId), session: 'vet-pending', stage: 'identity', paymentRequest: 'no payment request yet', attempts: [], listing, challengeScope: { generatedAt: startedAt }, sessionDelegation,
      challenge, identity, buyerBundle, sessionCommandCapability: { token: 'test', expiresAt }, sessionBegin: { scope: { expiresAt } }, contextAcceptance: { requestId: randomUUID() } };
    const { id } = ops.createIdempotent({ accountId, kind: 'purchase', idempotencyKey: jobId, request: {}, status: 'agreement_pending', terms, termsHash: contentHash(terms), jobId, state: { protocol: state }, expiresAt: approvalExpiresAt }).operation;
    await assert.rejects(vetSide.context(row(id), () => new Promise(() => {})), { code: 'vet_signature_required' });
    job.remote = signed(seller, { recordVersion: '1', jobId, evaluatedParty: buyer.claim, bundleHash: dacs.identityBundleHash(buyerBundle), requirementHash: dacs.requirementHash(listing.buyerRequirement),
      freshness: [], supplementary: [], dealSpecific: [], overallDecision: 'pass', generatedAt: startedAt });
    job.arrivals = [{ from: 'chain', record: job.remote }];
    const { message } = await vetSide.signature(row(id));
    await vetSide.signature(row(id), buyer.signBytes(Buffer.from(message)).toString('base64url'));
    const resolved = await resolveDemDeliveryBuyerContext(demDeliveryContext, { db, operation: row(id), listing, buyerBundle, generatedAt: startedAt });
    assert.equal(resolved.disposition, 'present', resolved.reason);
    ops.transition(id, 'agreement_pending', 'agreement_pending', { event: 'TEST-context', state: { protocol: { ...stateOf(id), contextAcceptance: { ...stateOf(id).contextAcceptance, resolved } } } });
    return id;
  }
  /** The buyer signs the Agreement of `id` and hands it in; the first call plans it. */
  async function signAndSubmit(id) {
    const { request } = await call(id, 'agreementPlan');
    return call(id, 'agreementSubmit', { agreementSignature: sign(request.agreementMessage) });
  }

  return { accountId, node, counts, ops, coordinates, profile, service, row, stateOf, call, checkedOrder, signAndSubmit, close,
    /** The service starts its check on its own. This waits for the end of that start and gives the answer for order `id`. */
    started: (id) => protocol.refreshCredentials(row(id)),
    events: (id, type) => ops.history(id).filter((event) => event.type === type),
    /** The wallet's saved plan of the Agreement CREATE of `id`, which holds its number. */
    planOf: async (id) => (await file.entries()).find(([key, plan]) => key.startsWith('sr2/adapter/') && plan.logicalAddress === 'dacs3:agreement:' + row(id).terms.protocol.jobId)?.[1],
    retain: () => ({ keys, journalId: file.journalId, node: { nonce: node.nonce, head: node.head, created: node.created, broadcasts: node.broadcasts } }) };
}
