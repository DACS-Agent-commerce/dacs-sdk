// The public protocol factory composed into the public purchase service, both
// admitted through a real binding. Only the verifier, chain reads, seller
// endpoint, the seller transport's resolvers, native source and operator context
// are stand-ins; no protocol stand-in is used. Self-contained so a packed consumer can run it: it reaches
// the package only through ../../src (a symlink to the installed package there).
import { savePaymentApproval } from './payment-approval.mjs';
import { DatabaseSync } from 'node:sqlite';
import { compositeVerificationAddress, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { TESTNET_PROFILE_TP1 } from '@kynesyslabs/dacs/wire';
import { createCoordinateStore, createSqlitePurchaseStore, createProtocolPurchases, createPurchaseService, PURCHASE_STATE_SCHEMA, TWO_SIDED_PURCHASE_SCHEMA,
  createPurchaseOperations, createPurchaseChallenges, createLocalPurchaseAccount, createNativePaymentEvidenceConsumer, createSourceDemoSellerTransport, PAID_WRITE_FEE_CEILING_OS } from '../../src/index.mjs';
import { buildNativeTransferPayload } from '../../src/dacs/wallet-transactions.mjs';
import { createDevnetNativeCommitmentCapability } from '../../src/devnet-demo/commitment-consumer.mjs';
import { NO_PAYMENT_REQUEST } from '../../src/dacs/unpaid-closing.mjs';
import { OFFLINE_AGREEMENT_MODE, OFFLINE_AGREEMENT_PROFILE } from '../../src/dacs/protocol-purchases.mjs';
import { NATIVE_AGREEMENT_PAYMENT } from '../../src/dacs/native-agreement-payment-consumer.mjs';
import { SELLER_SR2_PUBLIC_PROJECTION } from '../../src/dacs/seller-sr2-agreement-consumer.mjs';
import { buildUnsignedIdentityBundle } from '../../src/dacs/listing.mjs';
import { agreementChallengeScope } from '../../src/dacs/agreement-context-consumer.mjs';
import { createDevnetSettlementTransport, DEVNET_SETTLEMENT_POLICY } from '../../src/wallet/devnet-native-transport.mjs';
import { readOnlyBoundary } from './read-only-boundary.mjs';
import { openDatabase } from './purchase-integrity-database.mjs';
import { createOperationStore } from './purchase-integrity-operations.mjs';
import { passiveNativeWorld, IDENTITY, NOW } from './passive-native-world.mjs';
import { fixtureListing } from '../fixtures/listings.mjs';
import { createEphemeralWallet } from '../fixtures/wallet.mjs';
import { bindFixture, createAuthorityFixture } from '../fixtures/tp1-authority-reader.mjs';
import { answerDiscovery } from './discovery-connector-loader.mjs';

export { OFFLINE_AGREEMENT_MODE, NOW };
export const ACCOUNT_ID = 'TEST-buyer';
// The seller client accepts only a public https origin; nothing here connects to it.
export const SELLER_ENDPOINT = 'https://seller.example.test';
const AUTHORITY = 'TEST-RUN-composition0';
const OPERATOR_CONTEXT_AUTHORITY = 'test:composition-operator';
const THIRD_PARTY_SIGNER = 'did:demos:agent:' + 'd'.repeat(64);
const HANDOFF_NONCE_FENCE = 6;
const SELLER_NONCE = 'e'.repeat(64);
const HANDOFF_SECRET = 'TEST-'.repeat(8);
export const HANDOFF_TTL_MS = 24 * 60 * 60 * 1000;
const APPROVAL_ORIGIN = 'https://portal.example.invalid';
const APPROVAL_PURPOSE = 'approve-purchase';
const CHALLENGE_TTL_MS = 300_000;
// The explicit seller receipt inputs the native composition needs; no test here reaches a payment gate with a receipt.
const RECEIPT_LIMITS = { receiptFeeCeilings: { payFeeCeilingOs: '1000', anchorFeeCeilingOs: '2000' }, buyerMandateCapOs: '100000000000' };

// A fresh database with only the package schema.
function freshDatabase(twoSided) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(twoSided ? TWO_SIDED_PURCHASE_SCHEMA : PURCHASE_STATE_SCHEMA);
  return db;
}
// The three host objects the package ships, on one database and store.
function shippedHostAdapters({ db, store, wallet, now }) {
  return {
    accounts: createLocalPurchaseAccount({ db, store, wallet: wallet.address, now }),
    ops: createPurchaseOperations({ db, store, handoffSecret: HANDOFF_SECRET, handoffTtlMs: HANDOFF_TTL_MS, now }),
    challenges: createPurchaseChallenges({ db, store, origin: APPROVAL_ORIGIN, purpose: APPROVAL_PURPOSE, ttlMs: CHALLENGE_TTL_MS, now }),
  };
}

const vetRef = (jobId, party) => ({ anchor: { kind: 'storage-program', locator: compositeVerificationAddress(jobId, party) }, contentHash: 'c'.repeat(64), signer: THIRD_PARTY_SIGNER });

/** The operator's present answer for exactly the scope it was asked about, with Vet refs signed by a third party. */
export function presentAnswer({ scope, buyerIdentityBundle }, listing) {
  return { disposition: 'present', value: { scope, input: { jobId: scope.jobId, generatedAt: scope.generatedAt, selectedRail: scope.rail,
    verifiedListing: { disposition: 'verified', listing, pin: scope.listingPin },
    buyer: { identityBundle: buyerIdentityBundle, vetRecordRef: vetRef(scope.jobId, scope.buyer) },
    seller: { identityBundle: listing.seller.identity, vetRecordRef: vetRef(scope.jobId, scope.seller) },
    payoutBindings: [{ railId: scope.rail.railId, phaseIndex: 2, payeeAddress: scope.payee }] } } };
}

/**
 * Builds the composed world. `publicEndpoint` is the chain Listing's seller endpoint, whose discovery reads the seller answers
 * (`ready()` is the readiness it signs) and which `counters.sellerLookups` counts; `contextGate` (a Promise) holds the
 * operator's context read; `demDeliveryContext` (a capability) replaces the operator context, and `withoutContext` leaves out both. `unpaid` composes the default
 * configuration instead: no native payment, no payment evidence and no seller transport. `passiveOnly` builds both factories
 * read-only; `native` replaces the native source world (a `passiveNativeWorld` over another journal, say). With `shippedAdapters`,
 * the world runs on a fresh schema with the package's own operations, accounts and challenges adapters under the local account,
 * and `rebuild({ now })` builds new adapters and both factories on the same database, as after a restart. `feeCeilingOs` is the
 * host's per-write fee ceiling (the exported testnet value by default); the chain double's fee is 1 OS. `native` may also be a
 * function of the world's `{ payer, payee }` returning the native world. `accountsFor(accounts)` replaces the service's accounts
 * provider, `buyerAccess` the protocol's counting buyer-access capability, and `nonceSlotProof` sets that service setting.
 * `openState` opens the database of the shipped adapters instead of a fresh one.
 * `twoSidedFor` constructs both checks from the same database, keys and binding as the purchase.
 * `twoSidedVet` is a two-sided check capability for the protocol; without it the composition has no such check. A service that can act needs `purchaseChecks` with it.
 */
export async function compositionWorld(t, { publicEndpoint = SELLER_ENDPOINT, ready = () => true, contextGate = Promise.resolve(), demDeliveryContext = null, withoutContext = false, unpaid = false, stopped,
  passiveOnly = false, native: nativeOption = passiveNativeWorld(), shippedAdapters = false, feeCeilingOs = PAID_WRITE_FEE_CEILING_OS, accountsFor = (accounts) => accounts,
  buyerAccess, nonceSlotProof, twoSidedVet, purchaseChecks, twoSidedFor, buyerRequirement, operatorContext, openState = () => freshDatabase(Boolean(twoSidedVet || twoSidedFor)), clock = () => NOW } = {}) {
  // The fixture authority's answer, with every participant it was asked about (the buyer and seller of the session
  // delegation) on the bound profile; its gate, failure and call count still apply.
  const authority = createAuthorityFixture();
  const { binding, currentLocal, current } = await bindFixture({ readAuthority: async (scope) => ({ ...await authority.read(scope),
    participants: scope.participants.map((claim) => ({ claim, profile: binding.profile, modules: TESTNET_PROFILE_TP1.tuple })) }) });
  const admission = { binding, currentLocal };
  const wallet = createEphemeralWallet(), seller = createEphemeralWallet();
  const native = typeof nativeOption === 'function' ? nativeOption({ signer: wallet, payer: wallet.address, payee: seller.address }) : nativeOption;
  const db = shippedAdapters ? openState() : openDatabase(':memory:', { twoSided: Boolean(twoSidedVet || twoSidedFor) }), store = createSqlitePurchaseStore();
  t.after(() => db.close());
  // Every protocol call that reaches a seller (its discovery reads, the first seller contact) or the buyer-access seam is counted.
  let discovery;
  const counters = { get sellerLookups() { return discovery.reads.length; }, buyerAccess: 0, challengesIssued: 0 };
  const stubAdapters = () => {
    db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run(ACCOUNT_ID, 'TEST', ACCOUNT_ID, new Date(NOW).toISOString());
    return { ops: createOperationStore({ db, handoffSecret: HANDOFF_SECRET, now: () => NOW }), accounts: { listWallets: () => [{ address: wallet.address }] },
      challenges: { issue: () => { counters.challengesIssued++; return { challengeId: 'TEST-challenge' }; } } };
  };
  const adapters = shippedAdapters ? shippedHostAdapters({ db, store, wallet, now: () => NOW }) : stubAdapters();
  const { ops } = adapters;
  const accountId = shippedAdapters ? adapters.accounts.accountId : ACCOUNT_ID;
  const purposes = { APPROVE_PURCHASE: shippedAdapters ? APPROVAL_PURPOSE : 'TEST-approve' };
  const coordinates = createCoordinateStore({ db, now: () => NOW });
  const commitment = createDevnetNativeCommitmentCapability({ authority: AUTHORITY });
  // `observation` answers the passive transfer read; broadcast and signer counts stay at 0 in held tests.
  const chain = { network: 'testnet', pinnedIdentity: IDENTITY, networkIdentity: async () => ({ identity: IDENTITY, mode: 'public-chain-read' }),
    getAddressBalance: async () => 10n ** 20n, getTransactionFees: async () => 1n, getAddressNonce: async () => HANDOFF_NONCE_FENCE, broadcasts: 0,
    observePassiveTransfer: async () => ({ status: 'not-found' }), broadcastTransaction: async () => { chain.broadcasts++; } };
  const listing = fixtureListing(seller, { listingId: 'TEST-listing', now: NOW, publicEndpoint, buyerRequirement });
  if (twoSidedFor) {
    ({ twoSidedVet, purchaseChecks } = await twoSidedFor({ db, store, ops, accountId, wallet, seller, chain, now: clock,
      journal: native.journal, currentProfile: binding.profile }));
  }
  const verifier = { verify: async () => ({ transactable: true, payee: seller.address, price: { amount: '2.5', amountOs: '2500000000' }, contentHash: contentHash(listing),
    anchor: { kind: 'storage-program', locator: 'TEST-locator' }, listing, checks: [], evidence: {} }) };
  discovery = answerDiscovery(t, { binding, local: currentLocal(), signer: { claim: seller.claim, sign: seller.signBytes }, publicEndpoint, now: () => NOW, ready,
    listingPin: { listingId: listing.listingId, version: listing.listingVersion, contentHash: contentHash(listing) } });
  const contextReads = { count: 0 };
  const agreementContext = operatorContext ?? { authority: OPERATOR_CONTEXT_AUTHORITY, resolve: async (request) => { contextReads.count++; await contextGate; return presentAnswer(request, listing); } };
  // Prepare admits only terms that declare a seller transport, which needs native payment and its evidence. The buyer's
  // identity step uses the saved begin claim and expiry; no test here reaches a seller or reads payment evidence.
  const unused = (what) => () => { throw new Error(`TEST ${what} not in scope`); };
  const session = createEphemeralWallet();
  const sellerTransport = createSourceDemoSellerTransport({ authority: AUTHORITY,
    sessionPolicyFor: () => ({ expiresAt: NOW + 1_800_000 }), endpointProofFor: unused('endpoint proof'), effectBoundary: readOnlyBoundary });
  const evidenceSource = createDevnetSettlementTransport({ boundary: readOnlyBoundary, journal: native.journal,
    settlementPublication: { policy: DEVNET_SETTLEMENT_POLICY, artifactKind: 'SettlementEvidence', phase: 'pay-dem', railId: 'demos-native:DEM', phaseIndex: 2, authority: AUTHORITY },
    expected: { network: 'testnet', chainIdentity: IDENTITY, pinVersion: 'TEST-pin', endpoint: native.source.pins.endpoint, transportAuthority: 'TEST-owner' },
    transportOwner: { getContext: unused('evidence context'), acquireConnectionFence: unused('evidence fence') } });
  const compose = ({ ops, accounts, challenges }, now) => {
    const protocol = createProtocolPurchases({ db, ops, coordinates, store, admission, stopped, chain, feeCeilingOs, ...(passiveOnly ? { passiveOnly } : {}), now, buyerAccess: buyerAccess ?? { assertWallet() { counters.buyerAccess++; } }, ...RECEIPT_LIMITS,
      listingVerifier: verifier, service: { kind: 'fixed-text' },
      // The stand-in bridge sends nothing, so no write of it can cost more than the limit.
      dacsProtocol: { walletAgreement: { sourceCapability: native.source, network: 'testnet', rpcUrl: native.source.pins.endpoint, journal: native.journal, bridgeFor: () => ({ keepsFeeLimit: () => true }) },
        nativeSellerCommitment: commitment, ...(twoSidedVet ? { twoSidedVet } : {}),
        ...(unpaid ? {} : { nativeAgreementPayment: native.source, sellerTransport,
          nativePaymentEvidence: createNativePaymentEvidenceConsumer({ rpcUrl: native.source.pins.endpoint, sourceCapability: evidenceSource }) }),
        ...(withoutContext ? {} : demDeliveryContext ? { demDeliveryContext } : { agreementContext }) } });
    const service = createPurchaseService({ paymentInclusionMarginMs: 180_000, db, ops, coordinates, store, accounts: accountsFor(accounts), verifier, chain, protocol,
      challenges, config: { demAmountEncoding: 'os-string', publicOrigin: APPROVAL_ORIGIN, ...(nonceSlotProof ? { nonceSlotProof } : {}) }, now, purposes, admission, stopped, feeCeilingOs,
      ...(purchaseChecks ? { purchaseChecks } : {}), ...(passiveOnly ? { passiveOnly } : {}) });
    return { protocol, service };
  };
  const { protocol, service } = compose(adapters, clock);
  const rebuild = ({ now = () => NOW } = {}) => {
    if (!shippedAdapters) throw new Error('rebuild needs a world built with shippedAdapters');
    const rebuilt = shippedHostAdapters({ db, store, wallet, now });
    return { ops: rebuilt.ops, ...compose(rebuilt, now) };
  };
  const prepare = (idempotencyKey = 'TEST-key') => service.prepare({ accountId, listingId: 'TEST-listing', version: 1, seller: seller.claim,
    idempotencyKey, walletAddress: wallet.address, protocol: OFFLINE_AGREEMENT_MODE });
  // Prepares a purchase, has the buyer sign the seller session delegation, and saves the accepted delegation and the presentation
  // request the bootstrap leaves over a seller challenge (no test here reaches a seller, so none is asked); returns what
  // agreementPlan needs, with the buyer's presentation signature.
  const saveBegin = (operation) => {
    const protocol = operation.state.protocol;
    return ops.transition(operation.id, operation.status, operation.status, { state: { ...operation.state, protocol: { ...protocol,
      sessionBegin: { claim: session.claim, scope: { expiresAt: NOW + 1_800_000 } }, revision: (protocol.revision ?? 0) + 1,
      progressGeneration: (protocol.progressGeneration ?? protocol.revision ?? 0) + 1 } }, event: 'TEST-begin-saved', data: {} });
  };
  const preparedWithIdentity = async () => {
    const { operation: prepared } = await prepare();
    const operation = saveBegin(prepared);
    const token = ops.handoffTokenFor(operation.id);
    const { operation: requested, delegation } = await service.agreementIdentity({ operationId: operation.id, token, address: wallet.address });
    const sessionDelegation = { payload: delegation.payload, signature: wallet.signBytes(Buffer.from(delegation.message, 'utf8')).toString('base64url') };
    const identity = buildUnsignedIdentityBundle({ address: wallet.address, presentedAt: NOW, sessionNonce: SELLER_NONCE });
    // The challenge scope the delegation step saves with the accepted delegation.
    const challengeScope = agreementChallengeScope({ operation: requested, buyer: identity.bundle.presentedBy, generatedAt: NOW });
    const protocol = requested.state.protocol;
    ops.transition(requested.id, requested.status, requested.status, { state: { ...requested.state, protocol: { ...protocol, sessionDelegation, challengeScope, identity, revision: (protocol.revision ?? 0) + 1,
      progressGeneration: (protocol.progressGeneration ?? protocol.revision ?? 0) + 1 } }, event: 'TEST-identity-requested', data: {} });
    return { operationId: operation.id, token, signature: wallet.signHex(identity.message) };
  };
  const tableCounts = () => Object.fromEntries(['operations', 'operation_events', 'write_coordinates'].map((name) => [name, db.prepare(`SELECT count(*) n FROM ${name}`).get().n]));
  // Seeds a saved purchase row directly, as a host database would hold it after earlier work.
  // `currentListing` makes the saved listing hash equal what the verifier answers; `handoff` saves unreported coordinates at the chain's nonce fence.
  const seed = ({ status, key, expiresAt = new Date(NOW + 3_600_000).toISOString(), protocolTerms, state = { protocol: {} }, reportedTxHash, events = 0, eventData = {}, currentListing = false, handoff = false }) => {
    const terms = { approvalExpiresAt: expiresAt, buyer: { accountId, wallet: wallet.address }, seller: { claim: seller.claim, payee: seller.address }, price: { amount: '2.5', amountOs: '2500000000' },
      network: 'testnet', rail: 'demos-native:DEM', listing: { listingId: 'TEST-listing', version: 1, contentHash: currentListing ? contentHash(listing) : IDENTITY },
      domain: { network: 'testnet', rail: 'demos-native:DEM', mode: 'public-chain-read', chainIdentity: IDENTITY }, ...(protocolTerms ? { protocol: protocolTerms } : {}) };
    if (!reportedTxHash && !handoff && ['agreement_pending', 'awaiting_approval', 'approved'].includes(status)) {
      state = { ...state, protocol: { paymentRequest: NO_PAYMENT_REQUEST, ...state.protocol } };
    }
    const { operation } = ops.createIdempotent({ accountId, kind: 'purchase', idempotencyKey: key, request: {}, status, terms, termsHash: protocolTerms?.partyCheck === 'two-sided' ? contentHash(terms) : IDENTITY, state, expiresAt });
    if (status === 'approved') savePaymentApproval(db, operation, NOW);
    if (reportedTxHash || handoff) {
      const payload = protocolTerms?.nativePayment
        ? buildNativeTransferPayload({ from: wallet.address, to: seller.address, amountOs: '2500000000', nonce: 7, timestamp: NOW, encoding: 'os-string' })
        : {};
      coordinates.save({ operationId: operation.id, kind: 'native-dem-transfer', network: 'testnet', from: wallet.address, nonceFence: HANDOFF_NONCE_FENCE, expectedNonce: 7, target: seller.address, amountOs: '2500000000', payload });
      if (reportedTxHash) coordinates.reportHash(operation.id, reportedTxHash);
    }
    for (let index = 0; index < events; index++) ops.record(operation.id, 'TEST-seeded-event', { index, ...eventData });
    return { operation, token: ops.handoffTokenFor(operation.id) };
  };
  // The `protocolTerms` that make a seeded row a native Agreement purchase bound to this world's own source.
  const nativeTerms = { profile: OFFLINE_AGREEMENT_PROFILE, nativePayment: NATIVE_AGREEMENT_PAYMENT, sellerAgreementProjection: SELLER_SR2_PUBLIC_PROJECTION, transportBinding: native.source.transportBinding };
  // The wallet has taken the transfer for signing. A handoff alone leaves it
  // unclaimed, so the source can still cancel it without offering a release.
  const issuedPayment = async key => {
    const { nativePayloadDigest } = await import('../../src/wallet/payload-helpers.mjs');
    const { transferClaimsKey } = await import('../../src/wallet/devnet-native-transport.mjs');
    const purchase = seed({ status: 'payment_handoff', key, handoff: true,
      protocolTerms: { ...nativeTerms, partyCheck: 'two-sided' },
      state: { protocol: { paymentRequest: 'handed to the wallet', nativePaymentLaneIssued: true } } });
    const { expectedNonce: nonce, target: to, amountOs, payload } = coordinates.get(purchase.operation.id);
    const claim = { leaseId: key, nonce, to, amountOs, payloadDigest: await nativePayloadDigest(payload.content),
      expiresAt: new Date(NOW + 60_000).toISOString() };
    await native.journal.put(transferClaimsKey(native.source.pins, wallet.address), { transferClaims: 'dacs-chatgpt-plugin/native-transfer-claims/v1', claims: [claim] });
    return purchase;
  };
  // The saved state of a seeded native purchase whose signed Agreement CREATE cost can be read; the payment's fee limit needs it.
  const debit = { type: 'balance', operation: 'remove', account: wallet.address, amount: 1 };
  const createContent = { from: wallet.address, transaction_fee: { network_fee: 1, rpc_fee: 1, additional_fee: 0 }, gcr_edits: [debit, debit] };
  const createHash = sha256Hex(JSON.stringify(createContent));
  const createdState = { protocol: { agreement: { artifact: { terms: { deadline: NOW + 3_600_000 } }, signedProjection: { hash: createHash, content: createContent }, anchorReceipt: { transactionRef: { value: createHash } } } } };
  const rows = () => JSON.stringify(['operations', 'operation_events', 'write_coordinates', 'wallet_nonce_consumptions', 'approvals']
    .map((name) => [name, db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()]));
  return { db, ops, coordinates, store, service, protocol, admission, authority, current, native, chain, counters, prepare, saveBegin, preparedWithIdentity, seed, nativeTerms, issuedPayment, createdState, rows, tableCounts, contextReads, wallet,
    accountId, rebuild };
}

/** Throws unless no object member, at any depth, is undefined. */
export function assertComplete(value, path = 'value') {
  if (value === undefined) throw new Error(`${path} is undefined`);
  if (value !== null && typeof value === 'object') for (const [key, member] of Object.entries(value)) assertComplete(member, `${path}.${key}`);
}
