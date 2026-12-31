import { fixtureApproval, seedApproval } from './approval-reader.mjs';
// C0 keys and real wire verification; no network or wall-clock dependency.
import { createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize, contentHash, generateCanonicalJobId, sha256Hex } from '@kynesyslabs/dacs';
import * as wire from '@kynesyslabs/dacs/wire';
import { installPurchaseAdmissionHook, loadAdmissionDouble } from './purchase-admission-hook.mjs';
import { LOCAL } from '../fixtures/tp1-authority-reader.mjs';
import { fixtureListing } from '../fixtures/listings.mjs';
import { readOnlyBoundary } from './read-only-boundary.mjs';
import { withSeller } from './seller-stand-in.mjs';
import { answerDiscovery } from './discovery-connector-loader.mjs';
installPurchaseAdmissionHook();
export const { setPurchaseAdmission } = await loadAdmissionDouble();
const { requestBoundary } = await import('./request-boundary.mjs');
const { openDatabase } = await import('./purchase-integrity-database.mjs');
const { createOperationStore } = await import('./purchase-integrity-operations.mjs');
const { NO_PAYMENT_REQUEST } = await import('../../src/dacs/unpaid-closing.mjs');
const { createSqlitePurchaseStore } = await import('../../src/seams/purchase-store-not-wired.mjs');
export const T0 = 1793102400000;
export const JOB = generateCanonicalJobId({ timestamp: T0, entropy: Buffer.alloc(10, 0x11) });
export const OLD_REQUEST = 'dacs-chatgpt-plugin:loopback-seller-peer:v1:';
export const OLD_DELEGATION = 'dacs-chatgpt-plugin:seller-session-delegation:v1:';
export function party(seed) {
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, seed)]), format: 'der', type: 'pkcs8' });
  const raw = createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  return { claim: `did:demos:agent:${raw}`, address: `0x${raw}`, raw, sign: (bytes) => sign(null, bytes, key), signBytes: (bytes) => sign(null, bytes, key) };
}
export const encode = (payload, signer, domain) => Buffer.from(canonicalize({ payload, signature: signer.sign(Buffer.from(domain + canonicalize(payload))).toString('base64url') })).toString('base64url');
export const code = (expected) => (error) => error.code === expected;
export const PUBLIC_ENDPOINT = 'https://seller.example.test';
/** The explicit receipt fee ceilings and mandate cap a native protocol factory needs; a test that reaches no payment gate uses these. */
export const FIXTURE_RECEIPT_LIMITS = Object.freeze({ receiptFeeCeilings: Object.freeze({ payFeeCeilingOs: '1000', anchorFeeCeilingOs: '2000' }), buyerMandateCapOs: '100000000000' });
export const validReceipt =Object.assign(async () => 'valid', { chainIdentity: wire.TP1_APPROVED_IDENTITY_RECORD.chainIdentity });
/** A transport that reaches no seller: every request fails before an answer. */
export const unreachableSeller = async () => { throw new TypeError('TEST no seller is reachable'); };
/** A transport where `w`'s seller answers every challenge with a fixed nonce, signed by the wire over the request it received. */
export const challengeSeller = (w) => async (_url, init) => {
  const { payload } = JSON.parse(Buffer.from(init.headers[wire.DACS_SELLER_HTTP_HEADER], 'base64url'));
  const text = JSON.stringify({ sessionNonce: 'c'.repeat(64), expiresAt: w.state.time + 600000 });
  const header = await wire.signWireResponse(payload, 200, text, { signer: w.seller, binding: w.binding, local: w.local, purchaseProfile: w.binding.profile, now: w.state.time });
  return new Response(text, { status: 200, headers: { 'content-type': 'application/json', [wire.DACS_SELLER_HTTP_HEADER]: header } });
};
// pin, agreementHash, ready and readCommitmentReceipt (null: a proof without a receipt reader) let a test commit a real purchase.
// publicEndpoint is the seller origin the discovery proof and the signed requests name; effectClock, when given, is the effect boundary's clock.
export async function world(t, { pin: committedPin, agreementHash = sha256Hex('agreement'), ready = true, readCommitmentReceipt = validReceipt, publicEndpoint = PUBLIC_ENDPOINT, effectClock } = {}) {
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  const buyer = party(1), seller = party(2), session = party(3), other = party(4), local = { ...LOCAL };
  const state = { time: T0, gate: null, failure: null, signs: [], listingReaderFailure: null, listingExpiresAt: Number.MAX_SAFE_INTEGER };
  const authorityAnswer = (scope, profileOf) => ({
    local: { ...scope.local }, chainIdentity: wire.TP1_APPROVED_IDENTITY_RECORD.chainIdentity, provenance: 'TEST-C0', sessionId: scope.sessionId,
    participants: scope.participants.map(claim => ({ claim, profile: profileOf(), modules: wire.TESTNET_PROFILE_TP1.tuple }))
  });
  const binding = await wire.bindTp1Profile({
    record: wire.TP1_APPROVED_IDENTITY_RECORD, local, readAuthority: async (scope) => {
      if (state.gate)
        await state.gate(scope);
      if (state.failure)
        throw state.failure;
      return authorityAnswer(scope, () => binding.profile);
    }
  });
  // The stand-in seller's own authority reads are not the buyer's: a test's hold or failure on the buyer's reads never reaches them.
  const sellerBinding = await wire.bindTp1Profile({ record: wire.TP1_APPROVED_IDENTITY_RECORD, local, readAuthority: async (scope) => authorityAnswer(scope, () => sellerBinding.profile) });
  const requests = requestBoundary(t, { binding, currentLocal: () => ({ ...local }), clock: effectClock,
    owner: (await import('../../src/wallet/node-wallet-session.mjs')).createNodeTransportOwner({ endpoint: local.endpoint, transportAuthority: local.transportAuthority, fetchImpl: globalThis.fetch }) });
  t.after(() => requests.owner?.close());
  const admission = { binding, currentLocal: () => ({ ...local }) }, pin =committedPin ?? { listingId: 'tp1-vector-listing', version: 1, contentHash: sha256Hex('contracts-vector-listing') };
  const document = await wire.signDiscoveryDocument({
    format: 'dacs-seller-discovery/v1', profile: binding.profile, seller: seller.claim, publicEndpoint,
    transport: ['dacs-seller-http/v1'], listings: [pin], capabilities: wire.TP1_CAPABILITIES, ready, issuedAt: T0, expiresAt: T0 + 120000
  }, seller, binding, local);
  const endpointProof = await wire.verifyEndpointProof(document, {
    binding, local, now: T0, listing: { seller: seller.claim, publicEndpoint, listingPin: pin }, ...(readCommitmentReceipt ? { readCommitmentReceipt } : {}),
    readListingEligibility: async (scope) => {
      if (state.listingReaderFailure)
        throw state.listingReaderFailure;
      return {
        seller: scope.seller, publicEndpoint: scope.publicEndpoint, listingPin: scope.listingPin, pricingKind: 'fixed', negotiation: 'negotiate-fixed-price', commitPhase: 'commit-payee-bound-agreement', rail: 'pay-dem', delivery: { channel: 'demos-storage', address: 'dacs4:deliverable:{jobId}' }, service: { kind: 'fixed-text' }, output: { envelope: 'dacs-chatgpt-plugin/devnet-purchased-report', reportVersion: '1', mediaType: 'text/plain; charset=utf-8', maxCharacters: 16384, synchronous: true }, buyerRequestInput: false, notBefore: 0, expiresAt: state.listingExpiresAt
      };
    }
  });
  const payload = {
    version: '1', kind: 'seller-session-delegation', buyer: buyer.claim, sessionPublicKey: session.raw, seller: seller.claim, listingPin: pin, jobId: JOB, notBefore: T0 - 30000, expiresAt: T0 + 1800000, profile: binding.profile
  };
  const delegation = { payload, signature: buyer.sign(await wire.sellerSessionDelegationSigningBytes(payload, binding, local)).toString('base64url') };
  const job = { jobId: JOB, listingPin: pin, agreementHash, deadline: T0 + 3600000, profile: binding.profile };
  const sessionSigner = { claim: session.claim, sign(bytes) {
      state.signs.push(Buffer.from(bytes));
      return session.sign(bytes);
    } };
  const { signedPeerAuthentication } = await import('./signed-peer-authentication.mjs');
  const options = { admission, sessionSigner, delegation, seller: seller.claim, publicEndpoint, endpointProof, job, now: () => state.time, effectBoundary: requests.boundary };
  const auth = signedPeerAuthentication(options);
  return { requests, buyer, seller, session, other, local, state, binding, sellerBinding, admission, pin, endpointProof, publicEndpoint, payload, delegation, job, options, auth, signedPeerAuthentication };
}
/** A world whose endpoint proof names the fixture purchase's own Listing, so the purchase's seller requests can be signed. */
export const sellerWorld = (t) => {
  const listing = fixtureListing(party(2), { now: T0 });
  return world(t, { pin: { listingId: listing.listingId, version: listing.listingVersion, contentHash: contentHash(listing) } });
};
const BOOTSTRAP_PATHS = new Set([wire.DACS_SELLER_HTTP_PATHS.contextChallenge, wire.DACS_SELLER_HTTP_PATHS.context]);
export const request = (w, path = wire.DACS_SELLER_HTTP_PATHS.state) => {
  const body = BOOTSTRAP_PATHS.has(path) ? { scope: { jobId: JOB } } : { transportIdentity: { jobId: JOB } };
  return w.auth.request(path, body, JSON.stringify(body));
};
/**
 * A new purchase at its Start over the real protocol service, whose chain Listing is `fixtureListing(w.seller, listing)`: `start()`
 * asks for the delegation message, and `accept(message)` has the buyer sign it and runs the delegation step, whose challenge
 * request `w`'s seller answers. `posts` are the seller POSTs received (the discovery reads are `p.discovery.reads`).
 * `effectClock`, when given, is the effect boundary's clock.
 */
export async function startWorld(t, { listing = {}, effectClock } = {}) {
  const w = await world(t, { effectClock }), posts = [], answer = challengeSeller(w);
  const p = await delegatedPurchase(t, w, { signedListing: fixtureListing(w.seller, { now: T0, ...listing }), seller: async (url, init) => { posts.push(init); return answer(url, init); } });
  return { w, p, posts,
    start: (operation = p.get()) => p.service.identityRequest(operation, w.buyer.address),
    accept: (message, operation = p.get()) => p.service.agreementDelegation(operation, w.buyer.sign(Buffer.from(message, 'utf8')).toString('base64url')) };
}
// seller: answers the service's seller requests as `seller(url, init)` (default: no seller is reachable).
// delegatedCommandsFor, when given, is the transport's delegated resolver: the purchase then sends seller commands through it.
// walletJournal: the paid purchase's wallet journal (default: an empty one that refuses every write).
export async function purchase(t, w, { twoSided = false, policy = () => ({ expiresAt: T0 + 1800000 }), declaration, protocolPatch = {}, status = 'agreement_pending', paid = false, signedListing, configureTerms = () => {}, seller = unreachableSeller, delegatedCommandsFor, walletJournal, resume } = {}) {
  const { createSourceDemoSellerTransport } = await import('../../src/dacs/source-demo-seller-transport.mjs');
  const { createProtocolPurchases } = await import('../../src/index.mjs');
  let policies = 0;
  const transport = createSourceDemoSellerTransport({
    authority: 'TEST-wire', ...(delegatedCommandsFor === undefined ? {} : { delegatedCommandsFor: operation => delegatedCommandsFor(operation, reader) }), sessionPolicyFor: (op) => {
      policies++;
      return policy(op);
    }, endpointProofFor: () => w.endpointProof, effectBoundary: w.options.effectBoundary
  });
  const listing = signedListing ?? fixtureListing(w.seller, { now: T0 });
  const terms = { approvalExpiresAt: new Date(T0 + 3600000).toISOString(),
    buyer: { accountId: 'TEST-buyer', wallet: w.buyer.address }, seller: { claim: w.seller.claim, payee: w.seller.address }, listing: { listingId: listing.listingId, version: listing.listingVersion, contentHash: contentHash(listing) }, price: { amount: '2.5', currency: 'DEM', amountOs: '2500000000' }, rail: 'demos-native:DEM', protocol: {
      jobId: JOB, profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1', sellerAgent: w.publicEndpoint, sellerTransport: declaration ?? transport.declaration, wireProfile: w.binding.profile
    }
  };
  const config = { sellerTransport: transport };
  // The host's trusted Listing verifier answers with the purchase's chain Listing, and its seller signs the discovery reads.
  const listingVerifier = { queries: [], async verify(query) { listingVerifier.queries.push(query); return { transactable: true, checks: [], listing }; } };
  const factory = { listingVerifier, service: { kind: 'fixed-text' } };
  let journalReads = 0;
  if (paid) {
    const { createDevnetSettlementTransport, DEVNET_SETTLEMENT_POLICY } = await import('../../src/wallet/devnet-native-transport.mjs');
    const { createDevnetNativeCommitmentCapability, DEVNET_NATIVE_COMMITMENT_MARKER } = await import('../../src/devnet-demo/commitment-consumer.mjs');
    const { NATIVE_AGREEMENT_PAYMENT } = await import('../../src/dacs/native-agreement-payment-consumer.mjs');
    const { createNativePaymentEvidenceConsumer, NATIVE_PAYMENT_EVIDENCE } = await import('../../src/dacs/native-payment-evidence-consumer.mjs');
    const journal = walletJournal ?? {
      entriesSync: () => [], get: async () => null, put: async () => {
        throw Error('unexpected wallet write');
      }, entries: async () => {
        journalReads++;
        return [];
      }, withWalletLock: (_key, work) => work()
    };
    const sourceCapability = createDevnetSettlementTransport({ boundary: readOnlyBoundary,
      settlementPublication: { policy: DEVNET_SETTLEMENT_POLICY, artifactKind: 'SettlementEvidence', phase: 'pay-dem', railId: 'demos-native:DEM', phaseIndex: 2, authority: 'TEST-wire' },
      expected: {
        network: 'testnet', chainIdentity: w.binding.profile.chainIdentity, pinVersion: w.binding.profile.pinVersion, endpoint: w.local.endpoint, transportAuthority: w.local.transportAuthority
      },
      transportOwner: {
        getContext() {
          throw Error('unexpected wallet context');
        }, acquireConnectionFence() {
          throw Error('unexpected wallet fence');
        }
      }, journal
    });
    const authority = 'TEST-RUN-wire000000';
    config.nativeSellerCommitment = createDevnetNativeCommitmentCapability({ authority });
    // The stand-in bridge sends nothing, so no write of it can cost more than the limit.
    config.walletAgreement = { sourceCapability, rpcUrl: w.local.endpoint, journal, bridgeFor: () => ({ keepsFeeLimit: () => true }), network: 'testnet' };
    config.nativeAgreementPayment = sourceCapability;
    config.nativePaymentEvidence = createNativePaymentEvidenceConsumer({ rpcUrl: w.local.endpoint, sourceCapability });
    Object.assign(terms.protocol, {
      sellerAgreementProjection: 'public-signed-create', nativePayment: NATIVE_AGREEMENT_PAYMENT, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE, sellerCommitment: DEVNET_NATIVE_COMMITMENT_MARKER, transportBinding: sourceCapability.transportBinding
    });
  }
  const dir = resume ? null : mkdtempSync(join(tmpdir(), 'wire-purchase-')), path = resume?.path ?? join(dir, 'state.sqlite');
  const now = () => w.state.time;
  const store = createSqlitePurchaseStore();
  const chain = { getTransactionFees: async () => 1n };
  const check = twoSided && (await import('./two-sided-buyer.mjs')).twoSidedBuyer({
    accountId: 'TEST-buyer', seller: w.seller.claim, profile: w.binding.profile, now });
  const parts = () => ({ db, ops, store, chain, journal: config.walletAgreement?.journal ?? { entriesSync: () => [] },
    claimsKey: () => 'TEST-claims' });
  let db, ops, service, reader;
  const reopen = (file = path) => {
    if (db)
      db.close();
    db = openDatabase(file, { twoSided });
    if (delegatedCommandsFor) reader = fixtureApproval({ db, binding: w.binding, approvedAt: paid ? T0 : null });
    ops = check ? check.orders({ db, store, handoffSecret: 'TEST-wire-fixture-'.repeat(3), handoffTtlMs: 1_800_000 })
      : createOperationStore({ db, handoffSecret: 'TEST-wire-fixture-'.repeat(3), now });
    if (check) config.twoSidedVet = check.join(parts()).twoSidedVet;
    service = withSeller(seller, () => createProtocolPurchases({
      db, ops, admission: w.admission, now: () => w.state.time, store: createSqlitePurchaseStore(), coordinates: { get: () => null, unresolvedForSender: () => [] }, buyerAccess: { assertWallet() {
        } }, dacsProtocol: config, feeCeilingOs: '50000000000', chain: { getTransactionFees: async () => 1n }, ...FIXTURE_RECEIPT_LIMITS, ...factory
    }));
    if (check) Promise.resolve(service.usePaymentClock(now)).catch(() => {}); // As the purchase service calls it.
  };
  reopen();
  t.after(() => {
    db.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
  if (!resume) db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run('TEST-buyer', 'TEST', 'TEST-buyer', new Date(T0).toISOString());
  if (check && !resume) {
    const order = (await check.prepare(parts(), listing))(JOB);
    Object.assign(terms.protocol, order.terms);
    terms.network = 'testnet';
    terms.domain = { network: terms.network, chainIdentity: w.binding.profile.chainIdentity, mode: 'public-chain-read' };
    terms.buyer.accountId = 'TEST-buyer';
    protocolPatch = { ...order.state, ...protocolPatch };
  }
  configureTerms(terms, listing);
  // `w.state.discoveryReady`, `discoveryAge` (how long ago each answer was issued) and `discoveryGate(request)` steer the seller's discovery answers.
  const discovery = answerDiscovery(t, { binding: w.sellerBinding ?? w.binding, local: w.local, signer: w.seller, listingPin: terms.listing, publicEndpoint: listing.seller.publicEndpoint,
    now: () => w.state.time - (w.state.discoveryAge ?? 0), ready: () => w.state.discoveryReady ?? true, gate: async (request) => w.state.discoveryGate?.(request) });
  const op = resume ? ops.get('TEST-buyer', resume.id) : ops.createIdempotent({
    accountId: 'TEST-buyer', kind: 'purchase', ...(check && { jobId: JOB }), idempotencyKey: 'TEST-wire', request: {}, status, terms, termsHash: contentHash(terms), state: { protocol: { stage: 'identity', ...(check && { paymentRequest: NO_PAYMENT_REQUEST }), listing, ...protocolPatch } }, expiresAt: terms.approvalExpiresAt
  }).operation;
  if (!resume && delegatedCommandsFor) seedApproval(db, op, w.binding, paid ? T0 : null);
  return {
    get service() {
      return service;
    }, get ops() {
      return ops;
    }, get db() {
      return db;
    }, op, config, factory, discovery, get: () => ops.get(op.accountId, op.id), reopen, policies: () => policies, transport, journalReads: () => journalReads
  };
}

export const BEGIN_EXPIRES_AT = T0 + 1_800_000;
/**
 * A begin exchange the seller answered for the fixture purchase: its saved scope, challenge scope and the seller's session claim,
 * with the wallet's proof and the body it signed. The body binds the saved scope and its proof payload names that scope's hash.
 */
export function savedBegin(w) {
  const listing = fixtureListing(w.seller, { now: T0 }), listingPin = { listingId: listing.listingId, version: listing.listingVersion, contentHash: contentHash(listing) };
  const challengeScope = { jobId: JOB, buyer: w.buyer.claim, seller: w.seller.claim, listingPin, generatedAt: T0 };
  const scope = { buyer: w.buyer.claim, seller: w.seller.claim, jobId: JOB, listingPin, contextScopeHash: sha256Hex(canonicalize(challengeScope)), agreementHash: null,
    route: wire.DACS_SELLER_SESSION_PATHS.begin, expiresAt: BEGIN_EXPIRES_AT };
  const proofPayload = { requestId: 'TEST-begin', jobId: JOB, buyer: w.buyer.claim, seller: w.seller.claim, listingPin,
    scopeHash: sha256Hex(canonicalize(scope)), expiresAt: BEGIN_EXPIRES_AT };
  const buyerProofMessage = `dacs-session-begin:v1:${canonicalize(proofPayload)}`;
  const buyerProofSignature = w.buyer.sign(Buffer.from(buyerProofMessage, 'utf8')).toString('base64url');
  const body = { requestId: 'TEST-begin', scope, challengeScope, buyerProof: { payload: proofPayload, signature: buyerProofSignature } };
  return { requestId: 'TEST-begin', scope, challengeScope, proofPayload, buyerProofMessage, buyerProofSignature, body, claim: w.session.claim };
}
// A purchase whose transport resolves delegated commands to the fixture's unreachable endpoint; unless `begun` is false, its begin is saved.
export const delegatedPurchase = (t, w, { begun = true, ...options } = {}) => purchase(t, w, { delegatedCommandsFor: (operation, approval) => ({ endpoint: w.publicEndpoint, approval }),
  ...(begun ? { protocolPatch: { sessionBegin: savedBegin(w) } } : {}), ...options });

// A purchase with a payment lane, before the first payment request or journal entry.
export async function waitingPurchase(t, w, seller, { twoSided = false } = {}) {
  return delegatedPurchase(t, w, { twoSided, paid: true, seller });
}
