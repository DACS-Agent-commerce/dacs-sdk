// Exercise the private wire fixture with the shipped checks, SQLite and purchase service.
// The seller exchange and the wallet boundary are local. Only temporary test wallets sign.
import { strict as assert } from 'node:assert';
import { DatabaseSync } from 'node:sqlite';
import { registerHooks } from 'node:module';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installPurchaseAdmissionHook, loadAdmissionDouble } from '../../packages/dacs-client/test/helpers/purchase-admission-hook.mjs';
import { resolveWalletFlow } from '../../packages/dacs-client/test/helpers/wallet-flow-loader.mjs';
import { createEphemeralWallet } from '../../packages/dacs-client/test/fixtures/wallet.mjs';

await import('../wire/privateProfile.mjs');
installPurchaseAdmissionHook();
registerHooks({ resolve: (name, context, next) => resolveWalletFlow(name, context) ?? next(name, context) });
const { setPurchaseAdmission } = await loadAdmissionDouble();
const dacs = await import('@kynesyslabs/dacs');
const wire = await import('@kynesyslabs/dacs/wire');
const { fixtureListing } = await import('../../packages/dacs-seller/test/fixtures/listings.mjs');
const { LOCAL, bindFixture } = await import('../../packages/dacs-client/test/fixtures/tp1-authority-reader.mjs');
const { readOnlyBoundary } = await import('../../packages/dacs-client/test/helpers/read-only-boundary.mjs');
const client = path => import('../../packages/dacs-client/src/' + path);
const { TWO_SIDED_PURCHASE_SCHEMA: PURCHASE_STATE_SCHEMA } = await client('purchase-state-schema.mjs');
const { createSqlitePurchaseStore } = await client('seams/purchase-store-not-wired.mjs');
const { createPurchaseOperations } = await client('host/purchase-ops.mjs');
const { composePurchaseChecks } = await client('host/purchase-checks.mjs');
const { createCoordinateStore } = await client('dacs/wallet-transactions.mjs');
const { createDevnetAgreementTransport, transferClaimsKey } = await client('wallet/devnet-native-transport.mjs');
const { createSourceDemoSellerTransport } = await client('dacs/source-demo-seller-transport.mjs');
const { createDemDeliveryContext, resolveDemDeliveryBuyerContext, DEM_DELIVERY_CONTEXT_SOURCE } = await client('dacs/dem-delivery-context-consumer.mjs');
const { registerCreatePath } = await client('dacs/demos-sr2-wallet-bridge.mjs');
const { sendRequest, agreementRequestHash } = await client('dacs/agreement-create-delivery.mjs');
const { DEVNET_AGREEMENT_KIND } = await client('wallet/devnet-native-transport.mjs');
const { buildUnsignedIdentityBundle, attachIdentityPresentation } = await client('dacs/listing.mjs');
const { listingPin, agreementInput } = await client('dacs/purchase-protocol.mjs');
const { createTwoSidedVet, joinTwoSidedVet } = await client('dacs/two-sided-vet.mjs');
const { createProtocolPurchases, OFFLINE_AGREEMENT_PROFILE } = await client('dacs/protocol-purchases.mjs?wallet-flow');
const { createPurchaseService } = await client('purchases.mjs?wallet-flow');
const { contentHash, sha256Hex } = dacs;
const defaultJob = '01J8N4YV7YVYQ4DB7M8T4C7W0A', at = 2000000000000;
const sign = (wallet, message) => wallet.signBytes(Buffer.from(message)).toString('base64url');
function receipt(record) {
  return { receiptVersion: '1', substrate: 'demos', finalityProfile: 'test',
    logicalAddress: dacs.compositeVerificationAddress(record.jobId, record.evaluatedParty), nativeAddress: 'stor-' + '0'.repeat(40),
    writer: record.signature.signer, contentHash: contentHash(record), transactionRef: { kind: 'transaction-hash', value: 'a'.repeat(64) },
    state: 'finalized', observationDisposition: 'established', observedAt: at + 100, blockRef: { id: 'block' },
    evidence: { kind: 'local-only', value: 'b'.repeat(64) } };
}
const ref = record => ({ anchor: { kind: 'storage-program', locator: receipt(record).logicalAddress },
  contentHash: contentHash(record), signer: record.signature.signer });

async function registry(seller, jobId) {
  const signature = { algorithm: 'ed25519', signer: seller.claim, value: 'A'.repeat(86) };
  const recipe = { recipeVersion: 1, scheme: 'did', defaultMethod: { kind: 'self-signed' }, defaultMaxAgeSec: 3600,
    parserRules: { format: 'raw', matcher: 'present' }, retryClass: 'permanent', availability: 'live',
    governance: { proposedBy: seller.claim, acceptedAt: 1, anchoring: 'in-code' }, signature };
  const inCode = await dacs.authenticateInCodeRecipeSnapshot({ list: { entries: [recipe], signature: { ...signature } },
    signerKey: { signer: seller.claim, publicKey: Uint8Array.from(seller.publicKeyRaw) }, verify: () => true });
  const store = dacs.createInMemoryFencedSessionStore();
  await store.create({ jobId, now: at });
  const granted = await store.acquireLease({ jobId, owner: 'buyer', ttlMs: 2000000, now: at });
  return { store, leaseToken: granted.lease, inCode };
}

export async function world(t, { jobId = defaultJob, lostRecord = false, sellerFails = false, pending = false, ordinary = false, identityOnly = false, protocolFactory = createProtocolPurchases, sellerClockOffsetMs = 0, sellerClaims, receiptFor = receipt } = {}) {
  setPurchaseAdmission('testnet-tp1');
  const path = mkdtempSync(join(tmpdir(), 'buyer-step-')), file = join(path, 'buyer.sqlite');
  const buyer = createEphemeralWallet(), seller = createEphemeralWallet(), accountId = 'local:' + buyer.address;
  const w = { buyer, seller, file, at, reads: 0, claims: 0, writes: 0, resumes: 0, exchanges: 0, signatures: 0 };
  const now = () => w.at;
  const record = wire.TP1_APPROVED_IDENTITY_RECORD;
  const admission = await bindFixture({ readAuthority: async ({ local, sessionId, participants }) => ({
    local, sessionId, chainIdentity: record.chainIdentity, provenance: 'TEST-authority-1',
    participants: participants.map(claim => ({ claim, profile: admission.binding.profile, modules: wire.TESTNET_PROFILE_TP1.tuple })),
  }) });
  const currentProfile = admission.binding.profile;
  const journal = { entriesSync: () => w.unknown ? null : [], entries: async () => [], get: async () => null,
    put: assert.fail, withWalletLock: async (_, work) => work() };
  const expected = { network: record.network, chainIdentity: record.chainIdentity, pinVersion: record.pinVersion,
    endpoint: LOCAL.endpoint, transportAuthority: LOCAL.transportAuthority };
  const sourceCapability = createDevnetAgreementTransport({ expected, boundary: readOnlyBoundary, journal, fetchImpl: assert.fail,
    transportOwner: { getContext: () => ({ ...LOCAL, network: record.network }), acquireConnectionFence: assert.fail } });
  const claimsKey = wallet => transferClaimsKey(sourceCapability.pins, wallet);
  const chain = { network: record.network, pinnedIdentity: record.chainIdentity, networkIdentity: async () => ({ identity: record.chainIdentity, mode: 'public-chain-read' }),
    getAddressBalance: async () => 1000000000000n, getTransactionFees: async () => 1n, getIdentities: async () => [] };
  const store = createSqlitePurchaseStore(), pin = await registry(seller, jobId);
  const signature = (wallet, body) => ({ algorithm: 'ed25519', signer: wallet.claim, value: sign(wallet, 'dacs-composite:v1:' + contentHash(body)) });
  const listing = fixtureListing(seller, { now: at, price: '1' });
  delete listing.signature;
  listing.buyerRequirement = structuredClone(dacs.BASE_REQUIREMENT);
  if (sellerFails) listing.buyerRequirement.required.push({ scheme: 'domain', verificationRequired: false });
  listing.signature = { algorithm: 'ed25519', signer: seller.claim, value: sign(seller, 'dacs-listing:v1:' + contentHash(listing)) };
  const sellerTransport = createSourceDemoSellerTransport({ authority: 'TEST-step', sessionPolicyFor: assert.fail, endpointProofFor: assert.fail,
    effectBoundary: readOnlyBoundary, delegatedCommandsFor: () => ({ endpoint: listing.seller.publicEndpoint, approval: { read: assert.fail, readBeginState: assert.fail } }) });
  const demDeliveryContext = createDemDeliveryContext({ authority: 'TEST-step', readBack: assert.fail, resolveSeller: assert.fail, resolveBuyer: ({ scope, buyerIdentityBundle }) => {
    const input = agreementInput({ jobId, listing, buyerBundle: buyerIdentityBundle, generatedAt: at });
    if (ordinary) {
      for (const role of ['seller', 'buyer']) input[role].vetRecordRef.signer = seller.claim;
    } else {
      input.seller.vetRecordRef = ref(w.local);
      input.buyer.vetRecordRef = ref(w.remote);
    }
    return { disposition: 'present', value: { scope, input } };
  } });
  const bridge = registerCreatePath({ keepsFeeLimit: () => true, resume: async () => { w.resumes++; return { status: 'pending' }; } }, {
    async anchor(intent, claim) {
      w.writes++;
      assert.equal(w.db.isTransaction, false);
      const db = new DatabaseSync(file, { readOnly: true });
      const stored = JSON.parse(db.prepare('SELECT state FROM operations WHERE id=?').get(w.id).state).protocol;
      db.close();
      assert.deepEqual(stored.walletAnchor, intent);
      w.beforeClaim?.();
      const envelopeHash = sha256Hex(dacs.canonicalize(intent.artifact));
      const request = sendRequest(record.network, intent, DEVNET_AGREEMENT_KIND, {
        contentHash: intent.receiptContentHash, envelopeHash,
        unsignedTransaction: { content: { nonce: 1, chainIdentity: record.chainIdentity } },
      });
      claim({ planId: 'test-plan', nonce: 1, nativeAddress: 'stor-' + '0'.repeat(40), request, requestHash: agreementRequestHash(request.params[0]),
        scope: { jobId, writer: buyer.claim, logicalAddress: intent.logicalAddress, agreementHash: intent.receiptContentHash,
          envelopeHash, network: record.network, chainIdentity: record.chainIdentity } });
      assert.equal(w.db.isTransaction, false);
      assert.equal(w.get().state.protocol.walletAnchorClaimed, true);
      w.claims++;
      return { status: 'pending' };
    },
    observe: async () => { w.resumes++; return { status: 'pending' }; },
  });
  const walletAgreement = { journal, sourceCapability, network: record.network, rpcUrl: expected.endpoint, bridgeFor: () => bridge };
  globalThis[Symbol.for('TEST-wallet-protocol-flow')] = { payment: null, evidence: null, answer: assert.fail,
    exchange: async ({ plan, draft, agreementSignature, anchorAdapter }) => {
      w.exchanges++;
      const signatures = [{ party: buyer.claim, algorithm: 'ed25519', value: agreementSignature },
        { party: seller.claim, algorithm: 'ed25519', value: sign(seller, dacs.fixedPriceAgreementSignedBytes(plan)) }];
      const artifact = { ...draft, signatures };
      assert.equal(contentHash(artifact), plan.agreementHash);
      const input = { artifact, agreementHash: plan.agreementHash, logicalAddress: dacs.fixedPriceAgreementLogicalAddress(jobId) };
      const seen = await anchorAdapter.reconcileAgreementAnchor(input);
      const result = seen.disposition === 'absent' ? await anchorAdapter.anchorAgreement(input) : seen;
      return { ...result, stage: 'anchor' };
    } };
  t.after(() => { setPurchaseAdmission('held'); sourceCapability.close(); w.db?.close(); rmSync(path, { recursive: true, force: true }); });
  const connect = () => {
    const db = w.db = new DatabaseSync(file);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
    db.exec(PURCHASE_STATE_SCHEMA);
    db.prepare('INSERT OR IGNORE INTO accounts(id, auth_issuer, auth_subject, created_at) VALUES (?, ?, ?, ?)').run(accountId, 'test', accountId, new Date(at).toISOString());
    const ops = w.ops = createPurchaseOperations({ db, store, now, handoffSecret: 'test'.repeat(10), handoffTtlMs: 86400000 });
    const coordinates = createCoordinateStore({ db, now });
    const common = { db, store, ops, coordinates, chain, now, stopped: () => w.stopped === true, feeCeilingOs: '50000000000' };
    const { twoSidedPorts, purchaseChecks } = composePurchaseChecks({ ...common, journal, claimsKey, accountId, currentProfile, networkName: record.network,
      finalResultFrom: 'not-active', credentialAges: () => undefined });
    w.list = twoSidedPorts.ownList;
    const twoSidedVet = createTwoSidedVet({ ...twoSidedPorts, registry: async () => pin, clock: () => ({ now: now(), uncertainty: w.uncertainty ?? 0 }),
      signatures: { resolvePublicKey: ({ signer }) => dacs.publicKeyFromRaw(Buffer.from(signer.split(':').at(-1), 'hex')),
        verify: ({ signedBytes, signature, publicKey }) => dacs.ed25519Verify(signedBytes, Buffer.from(signature.value, 'base64url'), publicKey) },
      write: async ({ record, lastCheck }) => { lastCheck(); w.localWrites = (w.localWrites ?? 0) + 1; w.local = record; return lostRecord ? null : receiptFor(record, w); },
      records: { gone: async (...asked) => w.gone ? w.gone(...asked) : false, fetch: async (job, pendingRecord) => {
        if (w.fetchRecords) return w.fetchRecords(job, pendingRecord);
        if (pendingRecord) w.recovering = pendingRecord;
        w.reads++; w.onRead?.(w.reads);
        if (w.unreadable) throw Error('unreadable');
        return { ended: w.ended, copies: w.arrivals ?? [], receiptOf: async record => {
          w.onReceipt?.();
          return w.missingReceipt || lostRecord && !w.included ? null : { from: w.receiptSource ?? 'chain', receipt: await receiptFor(w.receiptRecord ?? record, w) };
        } };
      } },
      replies: async ({ presentation, operation, signedRecord }) => {
        const request = body => ({ connection: 'test', sender: () => seller.claim, bytes: Buffer.from(JSON.stringify({ jobId, ...body })) });
        const { challenge } = await presentation.issue(request({ buyer: buyer.claim, seller: seller.claim, idempotencyKey: operation.state.protocol.contextAcceptance.requestId }));
        const identity = buildUnsignedIdentityBundle({ address: seller.address, presentedAt: now() + sellerClockOffsetMs, sessionNonce: challenge.sessionNonce, claims: sellerClaims });
        const identityBundle = attachIdentityPresentation(identity, seller.signHex(identity.message));
        const answer = await presentation.receive(request({ identityBundle }));
        assert.equal(answer.refusal, null);
        return signedRecord();
      } });
    w.get = () => ops.get(accountId, w.id);
    w.patch = patch => ops.transition(w.id, 'agreement_pending', 'agreement_pending', { event: 'test', state: { protocol: { ...w.get().state.protocol, ...patch } } });
    w.openService = () => {
      const options = { ...common, admission, listingVerifier: { verify: assert.fail }, service: { kind: 'fixed-text' },
        dacsProtocol: { twoSidedVet, walletAgreement, sellerTransport, demDeliveryContext } };
      w.protocol = protocolFactory(options);
      w.passive = () => protocolFactory({ ...options, passiveOnly: true });
      w.service = createPurchaseService({ ...common, protocol: w.protocol, accounts: { listWallets: () => [{ address: buyer.address }] },
        purchaseChecks: { ...purchaseChecks, proofStart: assert.fail, provePayment: assert.fail },
        verifier: { verify: assert.fail }, challenges: {}, config: { demAmountEncoding: 'os-string', publicOrigin: 'https://portal.invalid' },
        purposes: { APPROVE_PURCHASE: 'test' }, paymentInclusionMarginMs: 180000 });
      const portal = { operationId: w.id, token: ops.handoffTokenFor(w.id) };
      // An ordinary buyer hands in the identity signature with the plan request, as in Phase 0. A two-sided order uses the saved one.
      w.plan = () => w.service.agreementPlan({ ...portal, ...(ordinary && { signature: buyer.signHex(identity.message) }) });
      w.submit = agreementSignature => w.service.agreementSubmit({ ...portal, agreementSignature });
      w.text = () => w.protocol.signRequest(w.get());
      w.step = (save, options) => w.protocol.twoSidedStep(w.get(), save, options);
    };
    return joinTwoSidedVet(twoSidedVet, { ...common, binding: admission.binding, journal, claimsKey, transaction: store.transaction, freeEndedPlans: async () => [] });
  };
  w.restartVet = async () => {
    w.db.close();
    connect();
    w.openService();
    try { await w.protocol.refreshCredentials(w.get()); }
    catch (error) {
      assert.equal(error.code, 'purchase_not_open');
      assert.equal(w.get().status, 'cancelled');
    }
  };
  w.reopen = async () => {
    w.db.close();
    connect();
    w.openService();
    assert.equal(await w.protocol.refreshCredentials(w.get()), true);
  };
  const joined = connect();
  w.endContext = () => joined.endContext(w.get(), 'answer-refused');
  w.list.add(seller.claim, at);
  assert.deepEqual(await joined.usePaymentClock(now), []);
  const prepared = ordinary ? null : await joined.prepareTerms(accountId, seller.claim);
  const expiresAt = at + 1800000, approvalExpiresAt = new Date(expiresAt).toISOString();
  const terms = { approvalExpiresAt, buyer: { accountId, wallet: buyer.address }, seller: { claim: seller.claim, payee: seller.address },
    listing: listingPin(listing), network: record.network, rail: 'demos-native:DEM', price: { amount: '1', amountOs: '1000000000' },
    domain: { network: record.network, chainIdentity: record.chainIdentity, rail: 'demos-native:DEM', mode: 'public-chain-read' },
    protocol: { ...prepared?.terms, jobId, profile: OFFLINE_AGREEMENT_PROFILE, wireProfile: currentProfile, sellerAgent: new URL(listing.seller.publicEndpoint).origin,
      transportBinding: sourceCapability.transportBinding, sellerTransport: sellerTransport.declaration, agreementContext: DEM_DELIVERY_CONTEXT_SOURCE } };
  const challenge = { sessionNonce: sha256Hex('buyer'), expiresAt: at + 600000 };
  const identity = buildUnsignedIdentityBundle({ address: buyer.address, presentedAt: at, sessionNonce: challenge.sessionNonce });
  const buyerBundle = identityOnly ? undefined : attachIdentityPresentation(identity, buyer.signHex(identity.message));
  const payload = { version: '1', kind: 'seller-session-delegation', buyer: buyer.claim, seller: seller.claim, sessionPublicKey: createEphemeralWallet().address.slice(2),
    listingPin: terms.listing, jobId, notBefore: at - 1000, expiresAt, profile: currentProfile };
  const sessionDelegation = await wire.signSellerSessionDelegation(payload, { claim: buyer.claim, sign: buyer.signBytes }, admission.binding, LOCAL);
  const protocol = { ...prepared?.forJob(jobId), session: 'vet-pending', stage: 'identity', paymentRequest: 'no payment request yet', attempts: [], listing,
    challengeScope: { generatedAt: at }, sessionDelegation,
    ...(identityOnly ? {} : { challenge, identity, buyerBundle, sessionCommandCapability: { token: 'test', expiresAt } }),
    sessionBegin: { scope: { expiresAt } }, contextAcceptance: { requestId: randomUUID() } };
  w.id = w.ops.createIdempotent({ accountId, kind: 'purchase', idempotencyKey: jobId, request: {}, status: 'agreement_pending',
    terms, termsHash: contentHash(terms), jobId, state: { protocol }, expiresAt: approvalExpiresAt }).operation.id;
  if (identityOnly) {
    w.challenge = challenge;
    w.identityStep = save => joined.identityStep(w.get(), save);
    return w;
  }
  if (!ordinary) {
    await assert.rejects(joined.context(w.get(), () => new Promise(() => {})), { code: 'vet_signature_required' });
    if (pending) {
      w.openService();
      return w;
    }
    const body = { recordVersion: '1', jobId, evaluatedParty: buyer.claim, bundleHash: dacs.identityBundleHash(buyerBundle),
      requirementHash: dacs.requirementHash(listing.buyerRequirement), freshness: [], supplementary: [], dealSpecific: [], overallDecision: sellerFails ? 'fail' : 'pass', generatedAt: at };
    w.remote = { ...body, signature: signature(seller, body) };
    const remote = [{ from: 'chain', record: w.remote }];
    w.arrivals = sellerFails ? [] : remote;
    const { message } = await joined.signature(w.get());
    await joined.signature(w.get(), sign(buyer, message));
    w.arrivals = sellerFails ? remote : [];
  }
  const resolved = await resolveDemDeliveryBuyerContext(demDeliveryContext, { db: w.db, operation: w.get(), listing, buyerBundle, generatedAt: at });
  assert.equal(resolved.disposition, 'present', resolved.reason);
  w.patch({ contextAcceptance: { ...protocol.contextAcceptance, resolved } });
  w.sign = text => { w.signatures++; return sign(buyer, text.agreementMessage); };
  w.openService();
  if (lostRecord) await w.protocol.refreshCredentials(w.get());
  return w;
}
