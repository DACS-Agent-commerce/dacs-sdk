// The readback of a talked price after a stop, through the real
// createProtocolPurchases (recheck -> advanceNativeEvidence), readPendingDelivery,
// readDemDeliveryReady and createPaidOrderCheck paths.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerHooks } from 'node:module';
import {
  ARTIFACT_SEPARATORS,
  canonicalSellerSettlementId,
  canonicalize,
  contentHash,
  demosSignedTransactionProofHash,
  finalityCommitmentAddress,
  logicalToStorageProgramName,
  paymentEvidenceAddress,
  sha256Hex,
  signComponentArtifact,
} from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { openDatabase, transaction, isUniqueViolation } from './helpers/purchase-integrity-database.mjs';
import { createPurchaseOperations } from '../src/host/purchase-ops.mjs';
import { createCoordinateStore } from '../src/dacs/wallet-transactions.mjs';
import { createPaidOrderCheck } from '../src/dacs/open-paid-orders.mjs';
import { createNativeDemDeliveryCapability } from '../src/dacs/native-dem-delivery-consumer.mjs';
import { NATIVE_AGREEMENT_PAYMENT } from '../src/dacs/native-agreement-payment-consumer.mjs';
import { NATIVE_PAYMENT_EVIDENCE } from '../src/dacs/native-payment-evidence-consumer.mjs';
import { NATIVE_DEM_DELIVERY_SOURCE } from '../src/dacs/native-dem-delivery-consumer.mjs';
import { DEM_DELIVERY_CONTEXT_SOURCE } from '../src/dacs/dem-delivery-context-consumer.mjs';
import { SELLER_SR2_PUBLIC_PROJECTION } from '../src/dacs/seller-sr2-agreement-consumer.mjs';
import { DEVNET_PURCHASED_REPORT_KIND } from '../src/devnet-demo/deliverable.mjs';
import { deliverableAddress, deliveryEvidenceAddress, listingPin, purchaseDelivered, SUPPORTED_PIPELINE } from '../src/dacs/purchase-protocol.mjs';
import { agreementChallengeScope } from '../src/dacs/agreement-context-consumer.mjs';
import { valuesDigest } from '../src/dacs/rfq-approval.mjs';
import { answeredHandoffEntry, commandExpectation, delegatedCommandBody, pendingHandoffEntry } from '../src/dacs/delegated-commands.mjs';
import { readPendingDelivery } from '../src/dacs/dem-delivery-consumer.mjs';
import { POINTER_MISSING } from '../src/dacs/buyer-chain-readback.mjs';
import { sessionRequestKey } from '../src/dacs/seller-session-records.mjs';
import { HANDED_TO_WALLET } from '../src/dacs/unpaid-closing.mjs';
import { registerPaymentLane } from '../src/wallet/payment-proof-lane.mjs';
import { PUBLIC_PROFILE, FIXTURE_PROFILE } from '../../dacs-seller/test/helpers/wire-authority-fixture.mjs';

const observed = {
  evidenceInputs: [],
  deliveryInputs: [],
  commitmentInputs: [],
  sellerCalls: 0,
  readEvidence: null,
  readDeliverable: null,
  readDeliveryEvidence: null,
  readCommitment: null,
};

function makeKey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex');
  return { raw, claim: `did:demos:agent:${raw}`, address: `0x${raw}`, privateKey };
}

const sellerKey = makeKey();
const buyerKey = makeKey();
const seller = sellerKey.claim;
const buyer = buyerKey.claim;
const payee = sellerKey.address;
const wallet = buyerKey.address;
const wireProfile = PUBLIC_PROFILE.revision === 'TP-1' ? PUBLIC_PROFILE : FIXTURE_PROFILE;
const chainIdentity = wireProfile.chainIdentity;
const NETWORK = 'testnet';
const RAIL = 'demos-native:DEM';
const ENDPOINT = 'https://seller.example.test';
const RPC_ORIGIN = 'https://rpc.example.invalid';
const RPC_URL = `${RPC_ORIGIN}/`;
const JOB_ID = '01M5YKPJG0248H248H248H248H';
const NEXT_JOB_ID = '01M5YKPJG0248H248H248H248J';
const START = 1_900_000_000_000;
const GENERATED_AT = START + 60_000;
const END = START + 7_200_000;
const COMMITTED_AT = GENERATED_AT + 1_000;
const OBSERVED_AT = COMMITTED_AT + 4_000;
const TX_HASH = sha256Hex('TEST-rfq-transfer');
const BLOCK_NUMBER = 17;
const SETTLEMENT_ID = canonicalSellerSettlementId({ kind: 'demos', txHash: TX_HASH });
const ACCOUNT_ID = 'acct-rfq';
const RECEIPT_FEES = { payFeeCeilingOs: '1000000000', anchorFeeCeilingOs: '1000000000' };
const TALK_LIMITS = { feeCeilingOs: '10000000000', receiptFeeCeilings: RECEIPT_FEES, buyerMandateCapOs: '5000000000' };
const FEE_LIMITS = { feeCeilingOs: null, receiptFeeCeilings: null, buyerMandateCapOs: null };

const hook = registerHooks({
  resolve(specifier, context, next) {
    // The '?talk' copies are the price talk's: the switch is turned on in memory only and every connection to the seller is counted.
    if (context.parentURL?.endsWith('/src/purchases.mjs?talk')) {
      if (specifier === './dacs/protocol-purchases.mjs') return next(specifier + '?talk', context);
      if (specifier === './host/rfq-payment-host.mjs') {
        // paidTalk supplies the payment store and locks. Keep the real payment recovery and order readback.
        const target = JSON.stringify(next(specifier, context).url);
        return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(
          `export { withPaymentApproval } from ${target}; export const openRfqPaymentHost = ({ ports }) => ports;`
        ) };
      }
    }
    if (context.parentURL?.endsWith('/protocol-purchases.mjs?talk')) {
      const stub = { './seller-https-connector.mjs': `export * from ${JSON.stringify(next(specifier, context).url)};
          export const createSellerHttpsConnector = () => globalThis[Symbol.for('TEST-rfq-obs')].connect;`,
        './two-sided-vet.mjs': `export * from ${JSON.stringify(next(specifier, context).url)}; export const isTwoSidedVet = () => true, joinTwoSidedVet = vet => vet;` }[specifier];
      if (stub) return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(stub) };
    }
    if (/\/protocol-purchases\.mjs(\?talk)?$/.test(context.parentURL ?? '')) {
      if (specifier === './buyer-chain-readback.mjs') {
        const target = JSON.stringify(next(specifier, context).url);
        return {
          shortCircuit: true,
          url: 'data:text/javascript,' + encodeURIComponent(
            `export * from ${target};
             export const createBuyerChainReadback = () => ({
               source: 'dacs-chatgpt-plugin/buyer-chain-readback/v1',
               readCommitment: (input) => globalThis[Symbol.for('TEST-rfq-obs')].readCommitment(input),
               readDeliverable: (input) => globalThis[Symbol.for('TEST-rfq-obs')].readDeliverable(input),
               readDeliveryEvidence: (input) => globalThis[Symbol.for('TEST-rfq-obs')].readDeliveryEvidence(input),
             });`
          ),
        };
      }
      if (specifier === './native-payment-evidence-consumer.mjs') {
        const target = JSON.stringify(next(specifier, context).url);
        return {
          shortCircuit: true,
          url: 'data:text/javascript,' + encodeURIComponent(
            `export * from ${target}; export const nativePaymentEvidenceConfig = (v) => v;`
          ),
        };
      }
      if (specifier === './native-dem-delivery-consumer.mjs') {
        const target = JSON.stringify(next(specifier, context).url);
        return {
          shortCircuit: true,
          url: 'data:text/javascript,' + encodeURIComponent(
            `export * from ${target}; export const nativeDemDeliveryConfig = (v) => v;`
          ),
        };
      }
      if (specifier === '../wallet/devnet-native-transport.mjs') {
        const target = JSON.stringify(next(specifier, context).url);
        return {
          shortCircuit: true,
          url: 'data:text/javascript,' + encodeURIComponent(
            `export * from ${target}; export const isDevnetAgreementTransport = () => true;`
          ),
        };
      }
      if (specifier === '../devnet-demo/commitment-consumer.mjs') {
        const target = JSON.stringify(next(specifier, context).url);
        return {
          shortCircuit: true,
          url: 'data:text/javascript,' + encodeURIComponent(
            `export * from ${target}; export const devnetNativeCommitmentConfig = (v) => v;`
          ),
        };
      }
      if (specifier === './native-agreement-payment-consumer.mjs') {
        const target = JSON.stringify(next(specifier, context).url);
        return {
          shortCircuit: true,
          url: 'data:text/javascript,' + encodeURIComponent(
            `export * from ${target}; export const nativeAgreementPaymentConfig = (v) => v;`
          ),
        };
      }
      if (specifier === './source-demo-seller-transport.mjs') {
        return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent('export const sourceDemoSellerTransportConfig = (v) => v;') };
      }
      if (specifier === './dem-delivery-context-consumer.mjs') {
        const target = JSON.stringify(next(specifier, context).url);
        return {
          shortCircuit: true,
          url: 'data:text/javascript,' + encodeURIComponent(
            `export * from ${target}; export const demDeliveryContextConfig = (v) => v; export const demDeliveryContextReadBackSupplied = () => true;`
          ),
        };
      }
      if (specifier === '../wallet/journal-identity.mjs') {
        return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent('export const boundJournalId = () => "local", journalHolders = { get: (j) => j };') };
      }
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    const loaded = next(url, context);
    if (!url.endsWith('/protocol-purchases.mjs?talk')) return loaded;
    const source = Buffer.from(loaded.source).toString('utf8'), off = "import { BUYER_TALKS } from './negotiation-switch.mjs';";
    assert.equal(source.split(off).length, 2);
    return { ...loaded, source: source.replace(off, 'const BUYER_TALKS = true;') };
  },
});

globalThis[Symbol.for('TEST-rfq-obs')] = observed;
const { createProtocolPurchases, OFFLINE_AGREEMENT_PROFILE } = await import('../src/dacs/protocol-purchases.mjs');
const { ACTIONABLE, BLOCKS_PURCHASE } = await import('../src/purchases.mjs');
const talkProtocol = await import('../src/dacs/protocol-purchases.mjs?talk');
const { createPurchaseService } = await import('../src/purchases.mjs?talk');
const { buyerAdmission } = await import('../src/public-admission.mjs');
const { checkpoint } = await import('./helpers/payment-proof-world.mjs');
hook.deregister();
const { checkBuyerStart } = await import('../src/dacs/buyer-start.mjs');

const signArtifact = (unsigned, separator) => signComponentArtifact(unsigned, separator, {
  algorithm: 'ed25519',
  signer: seller,
  sign: (bytes) => new Uint8Array(crypto.sign(null, Buffer.from(bytes), sellerKey.privateKey)),
});

function makeReceipt(logicalAddress, artifact, writeTxHash = sha256Hex(`write:${logicalAddress}`)) {
  const proof = {
    proofVersion: '1',
    chainIdentity,
    writer: payee,
    operation: 'create',
    signedTransactionHash: sha256Hex(`signed:${logicalAddress}`),
    finalityProofHash: sha256Hex(`final:${logicalAddress}`),
    nativeRead: {
      programName: logicalAddress,
      valueHash: sha256Hex(`val:${logicalAddress}`),
      observedAt: OBSERVED_AT,
    },
  };
  return {
    receiptVersion: '1',
    substrate: 'demos',
    finalityProfile: 'demos-bft-confirmed-native-read',
    logicalAddress,
    nativeAddress: 'stor-' + '0'.repeat(40),
    contentHash: contentHash(artifact),
    writer: seller,
    nonce: '1',
    observedAt: OBSERVED_AT,
    state: 'finalized',
    observationDisposition: 'established',
    transactionRef: { kind: 'demos-storage-program', value: writeTxHash },
    blockRef: { id: sha256Hex(`block:${logicalAddress}`), height: String(BLOCK_NUMBER), timestamp: OBSERVED_AT },
    evidence: { kind: 'demos-bft-write-proof-v1', value: Buffer.from(canonicalize(proof)).toString('base64url') },
  };
}

function makeSignedCreate(logicalAddress, artifactKind, artifact) {
  const content = {
    from: payee,
    to: 'stor-' + '0'.repeat(40),
    type: 'storageProgram',
    data: ['storageProgram', { metadata: { logicalAddress, artifactKind }, data: artifact }],
  };
  const hash = sha256Hex(JSON.stringify(content));
  const signature = { type: 'ed25519', data: crypto.sign(null, Buffer.from(hash), sellerKey.privateKey).toString('hex') };
  return { hash, content, signature };
}

function identity(ref) {
  return {
    bundleVersion: '1',
    presentedBy: ref,
    presentedAt: START,
    claims: [{ ref }],
    presentation: { kind: 'per-claim', signatures: [{ ref, signature: 'proof' }] },
  };
}

function rfqListing() {
  return {
    dacsVersion: '1',
    listingId: 'report',
    listingVersion: 1,
    seller: { identity: identity(seller), displayName: 'Report', publicEndpoint: ENDPOINT },
    offering: {
      title: 'Report',
      description: 'Report',
      category: 'data.test',
      tags: ['report'],
      deliverable: { kind: 'storage-program', accessModel: 'public', expectedSizeBytes: 1024 },
    },
    buyerRequirement: { requirementVersion: '1', required: [] },
    pipeline: [
      { kind: 'negotiate-rfq', parameters: { maxTurns: 4, timeoutSec: 300, rfqInitiator: 'buyer' } },
      { kind: 'commit-payee-bound-agreement' },
      { kind: 'pay-dem', parameters: { rail: RAIL } },
      { kind: 'deliver-storage-program' },
    ],
    pricing: { kind: 'negotiable', bandCenter: { amount: '2.1', currency: 'DEM' }, minPct: 20, maxPct: 10 },
    acceptedRails: [{ railId: RAIL, railVersion: 1 }],
    terms: { deadlineSecAfterCommit: 7200 },
    validity: { notBefore: START - 1, notAfter: START + 86_400_000 },
    signature: { algorithm: 'ed25519', signer: seller, value: Buffer.alloc(64, 7).toString('base64url') },
  };
}

function fixedListing() {
  return {
    dacsVersion: '1',
    listingId: 'fixed-report',
    listingVersion: 1,
    seller: { identity: identity(seller), displayName: 'Fixed', publicEndpoint: ENDPOINT },
    offering: {
      title: 'Fixed',
      description: 'Fixed',
      category: 'data.test',
      tags: ['report'],
      deliverable: { kind: 'storage-program', accessModel: 'public', expectedSizeBytes: 1024 },
    },
    buyerRequirement: { requirementVersion: '1', required: [] },
    pipeline: SUPPORTED_PIPELINE.map((kind) => (kind === 'pay-dem' ? { kind, parameters: { rail: RAIL } } : { kind })),
    pricing: { kind: 'fixed', price: { amount: '2.5', currency: 'DEM' } },
    acceptedRails: [{ railId: RAIL, railVersion: 1 }],
    terms: { deadlineSecAfterCommit: 7200 },
    validity: { notBefore: START - 1, notAfter: START + 86_400_000 },
    signature: { algorithm: 'ed25519', signer: seller, value: Buffer.alloc(64, 7).toString('base64url') },
  };
}

async function buildArtifacts({ jobId, agreementHash, pin, price }) {
  const report = {
    reportVersion: '1',
    kind: DEVNET_PURCHASED_REPORT_KIND,
    jobId,
    agreementHash,
    listing: pin,
    producer: seller,
    settlementId: SETTLEMENT_ID,
    title: 'TEST report',
    content: { mediaType: 'text/plain; charset=utf-8', text: 'Ready' },
  };
  const payEvAddress = paymentEvidenceAddress(jobId, RAIL, 2);
  const delAddress = deliverableAddress(jobId);
  const delEvAddress = deliveryEvidenceAddress(jobId);
  const paymentArtifact = await signArtifact({
    evidenceVersion: '1',
    jobId,
    phase: 'pay-dem',
    outcome: 'success',
    observedAt: OBSERVED_AT,
    paymentTxRefs: [{ kind: 'demos', txHash: TX_HASH, blockNumber: BLOCK_NUMBER }],
    paymentAmount: { amount: price.amount, currency: price.currency },
    settlementFinality: { model: 'bft-final', finalityObservedAt: OBSERVED_AT },
  }, ARTIFACT_SEPARATORS.SettlementEvidence);
  const deliveryArtifact = await signArtifact({
    evidenceVersion: '1',
    jobId,
    phase: 'deliver-storage-program',
    outcome: 'success',
    deliverableContentHash: sha256Hex(canonicalize(report)),
    deliverableAnchor: { kind: 'storage-program', locator: delAddress },
    observedAt: OBSERVED_AT,
  }, ARTIFACT_SEPARATORS.SettlementEvidence);
  const payEvReceipt = makeReceipt(payEvAddress, paymentArtifact);
  const delReceipt = makeReceipt(delAddress, report);
  const delEvReceipt = makeReceipt(delEvAddress, deliveryArtifact);
  const payEvCreate = makeSignedCreate(payEvAddress, 'SettlementEvidence', paymentArtifact, payEvReceipt.transactionRef.value);
  const delCreate = makeSignedCreate(delAddress, 'Deliverable', report, delReceipt.transactionRef.value);
  const delEvCreate = makeSignedCreate(delEvAddress, 'SettlementEvidence', deliveryArtifact, delEvReceipt.transactionRef.value);
  const delivery = {
    status: 'delivered',
    fulfilmentId: 'fulfil-1',
    logicalAddress: delAddress,
    contentHash: contentHash(report),
    evidenceHash: contentHash(deliveryArtifact),
    anchorReceipt: delReceipt,
  };
  const answer = {
    status: 'payment-evidenced',
    settlementId: SETTLEMENT_ID,
    evidenceAddress: payEvAddress,
    evidenceHash: contentHash(paymentArtifact),
    signedProjection: payEvCreate,
    delivery,
    publicSignedCreates: {
      [payEvAddress]: payEvCreate,
      [delAddress]: delCreate,
      [delEvAddress]: delEvCreate,
    },
  };
  return {
    report,
    paymentArtifact,
    deliveryArtifact,
    payEvAddress,
    delAddress,
    delEvAddress,
    payEvReceipt,
    delReceipt,
    delEvReceipt,
    payEvCreate,
    delCreate,
    delEvCreate,
    delivery,
    answer,
  };
}

function setupDb(t, dbPath = ':memory:', dbOptions = { twoSided: true }) {
  const db = openDatabase(dbPath, dbOptions);
  const store = { transaction, isUniqueViolation };
  const ops = createPurchaseOperations({ db, store, handoffSecret: 'TEST-'.repeat(8), handoffTtlMs: 86_400_000, now: () => OBSERVED_AT });
  const coordinates = createCoordinateStore({ db, now: () => OBSERVED_AT });
  db.prepare('INSERT OR IGNORE INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, ?, ?, ?)').run(ACCOUNT_ID, 'test', ACCOUNT_ID, new Date(START).toISOString());
  t.after(() => db.close());
  return { db, store, ops, coordinates };
}

function makeProtocol({ db, store, ops, coordinates, artifacts, mode = 'rfq', listing, commitment, create = createProtocolPurchases, more = {},
  binding = { profile: wireProfile, recordDigest: 'TEST-rec', holder: 'TEST-holder' }, feeCeilingOs = 10_000_000_000n }) {
  const nativePayment = {
    verifyAgreement: async () => {},
    withWorkflow: (_operation, work) => work(),
    withPaymentLane: (_operation, work) => work(),
  };
  const nativeEvidence = {
    rpcOrigin: RPC_ORIGIN,
    readEvidence: async (input) => {
      observed.evidenceInputs.push(input);
      if (mode === 'rfq') {
        if (input.agreement !== undefined || !input.purchase) {
          return { disposition: 'indeterminate', reason: 'native-payment-evidence-scope-mismatch' };
        }
      } else {
        if (!input.agreement || input.purchase !== undefined) {
          return { disposition: 'indeterminate', reason: 'unexpected-purchase-on-fixed-order' };
        }
      }
      return {
        disposition: 'present',
        artifact: artifacts.paymentArtifact,
        ref: { anchor: { kind: 'storage-program', locator: artifacts.payEvAddress }, contentHash: contentHash(artifacts.paymentArtifact) },
        receipt: artifacts.payEvReceipt,
        signedProjection: artifacts.payEvCreate,
      };
    },
  };
  const nativeDemDelivery = createNativeDemDeliveryCapability({
    authority: 'TEST-delivery',
    submit: async () => { throw new Error('unused'); },
    reconcile: async () => { throw new Error('unused'); },
    read: async () => { throw new Error('unused'); },
    verifyReceipt: async () => { throw new Error('unused'); },
  });
  observed.readDeliverable = async (input) => {
    observed.deliveryInputs.push({ kind: 'deliverable', input });
    return { status: 'present', artifact: artifacts.report, receipt: artifacts.delReceipt, signedProjection: artifacts.delCreate };
  };
  observed.readDeliveryEvidence = async (input) => {
    observed.deliveryInputs.push({ kind: 'evidence', input });
    return { status: 'present', artifact: artifacts.deliveryArtifact, receipt: artifacts.delEvReceipt, signedProjection: artifacts.delEvCreate };
  };
  observed.readCommitment = async (input) => {
    observed.commitmentInputs.push(input);
    if (input.purchase) {
      return { status: 'verified', ...commitment, anchored: {}, substrate: 'source-native-one-node' };
    }
    return { status: 'indeterminate', reason: 'agreement-artifact-missing' };
  };
  const transportBinding = { network: NETWORK, chainIdentity, pinVersion: 'TEST-1', endpoint: RPC_URL, transportAuthority: 'TEST-owner' };
  const sourceCapability = {
    pins: { network: NETWORK, chainIdentity, endpoint: RPC_URL },
    transportBinding,
    observeBinding: async () => {},
    readRpc: async () => artifacts.domainRead ?? { result: 200, response: { signatureDomain: { activated: false } } },
  };
  const journal = { journalId: 'local' };
  registerPaymentLane(sourceCapability, { journal, laneLock: () => {} });
  const protocol = create({
    db,
    store,
    ops,
    coordinates,
    now: () => OBSERVED_AT,
    admission: { binding, currentLocal: () => ({}) },
    buyerAccess: { assertWallet() {} },
    chain: { getAddressBalance: async () => 10_000_000_000n, getTransactionFees: async () => 1_000n, getAddressNonce: async () => 0 },
    feeCeilingOs,
    receiptFeeCeilings: RECEIPT_FEES,
    buyerMandateCapOs: '5000000000',
    listingVerifier: { verify: () => ({ listing }) },
    service: { kind: 'fixed-text' },
    dacsProtocol: {
      walletAgreement: { rpcUrl: RPC_URL, sourceCapability, network: NETWORK, journal, bridgeFor() {} },
      nativeSellerCommitment: { publicProjection: true },
      nativeAgreementPayment: nativePayment,
      nativePaymentEvidence: nativeEvidence,
      nativeDemDelivery,
      demDeliveryContext: { source: DEM_DELIVERY_CONTEXT_SOURCE },
      sellerTransport: {
        effectBoundary: {},
        declaration: { delegation: true },
        delegatedCommandsFor: () => ({ endpoint: ENDPOINT, approval: { read() {}, readBeginState() {} } }),
      },
      ...more,
    },
  });
  return protocol;
}

// The talk host that the product gives its service. Without it every talked order is held.
function talkHost() {
  observed.connect = { async send() { throw new Error('the seller is not reachable'); } };
  return { create: talkProtocol.createProtocolPurchases, more: { rfqPaymentScreen: () => true, buyerTalk: { accountId: ACCOUNT_ID },
    twoSidedVet: { usePaymentClock() {}, vetStep: () => assert.fail('TEST this order asks for no check step') } } };
}

function seedPaidRfq({ db, ops, coordinates }, listing, artifacts, { corrupt = false, protocolTerms = {} } = {}) {
  const pin = listingPin(listing);
  const price = { amount: '1.9', currency: 'DEM', amountOs: '1900000000' };
  const deadline = END + 60_000;
  const originalTerms = {
    buyer: { accountId: ACCOUNT_ID, wallet },
    seller: { claim: seller, payee },
    preparedAt: new Date(START).toISOString(),
    approvalExpiresAt: new Date(END).toISOString(),
    network: NETWORK,
    rail: RAIL,
    domain: { mode: 'public-chain-read', network: NETWORK, rail: RAIL, chainIdentity },
    listing: pin,
    protocol: {
      jobId: JOB_ID,
      wireProfile,
      profile: OFFLINE_AGREEMENT_PROFILE,
      substrate: 'source-pinned-native-rfq',
      nativePayment: NATIVE_AGREEMENT_PAYMENT,
      nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE,
      nativeDelivery: NATIVE_DEM_DELIVERY_SOURCE,
      sellerAgent: ENDPOINT,
      sellerTransport: { delegation: true },
      transportBinding: { network: NETWORK, chainIdentity, pinVersion: 'TEST-1', endpoint: RPC_URL, transportAuthority: 'TEST-owner' },
      ...protocolTerms,
    },
  };
  const challengeScope = agreementChallengeScope({ operation: { terms: originalTerms }, listing, buyer });
  const contextScopeHash = sha256Hex(canonicalize(challengeScope));
  const agreementTermsObj = { jobId: JOB_ID, buyer, seller, listing: pin, payee, rail: RAIL, paymentPhaseIndex: 2, price, deadline };
  const agreementHash = sha256Hex(canonicalize(agreementTermsObj));
  const terms = { ...originalTerms, agreementHash, price, deadline };
  const termsHash = contentHash(terms);
  const commitAddress = finalityCommitmentAddress(JOB_ID);
  const commitRecord = {
    finalityCommitmentVersion: '1',
    jobId: JOB_ID,
    agreementHash,
    pattern: 'rfq',
    listingRef: pin,
    parties: [buyer, seller],
    createdAt: COMMITTED_AT,
    signature: { algorithm: 'ed25519', signer: seller, value: Buffer.alloc(64, 3).toString('base64url') },
  };
  const commitReceipt = makeReceipt(commitAddress, commitRecord);
  commitReceipt.blockRef.timestamp = COMMITTED_AT;
  const commitNative = commitReceipt.nativeAddress;
  const commitTx = commitReceipt.transactionRef.value;
  const commitment = {
    record: commitRecord,
    nativeAddress: commitNative,
    anchorTxRef: { kind: 'storage-program', address: commitNative, writeTxHash: commitTx },
    anchorReceipt: commitReceipt,
    address: commitAddress,
    contentHash: contentHash(commitRecord),
    signer: seller,
    committedAt: COMMITTED_AT,
    chain: chainIdentity,
    verifiedAt: new Date(COMMITTED_AT).toISOString(),
  };
  const binding = { profile: wireProfile, recordDigest: 'TEST-rec', holder: 'TEST-holder' };
  const sessionBegin = {
    scope: { jobId: JOB_ID, buyer, seller, listingPin: pin, contextScopeHash, agreementHash: null, expiresAt: END },
    challengeScope,
    approvalSnapshot: {
      purchaseId: 'placeholder',
      buyer,
      bindingDigest: sha256Hex(canonicalize(binding)),
      holder: binding.holder,
      termsHash: contentHash(originalTerms),
      valuesDigest: null,
      originalDeadline: END,
      currentDeadline: END,
      expiresAt: END,
      signedRev: 'rev-1',
    },
  };
  const protocolState = {
    listing,
    stage: 'payment-observed',
    challengeScope,
    contextScopeHash,
    sessionBegin,
    sessionDelegation: { payload: { expiresAt: END, profile: wireProfile }, signature: 'fixture' },
    sessionCommandCapability: {
      token: 'cap',
      generation: 1,
      expiresAt: END,
      scope: { jobId: JOB_ID, buyer, seller, listingPin: pin, contextScopeHash, agreementHash: null, expiresAt: END, generation: 1 },
    },
    agreementBinding: { agreementHash, generation: 1 },
    agreement: corrupt ? null : { hash: agreementHash, terms: agreementTermsObj },
    commitment: corrupt ? null : commitment,
    sellerReceipt: { agreementHash, reservedMaximumOs: '2000000000' },
    transfer: { txHash: TX_HASH, blockNumber: BLOCK_NUMBER },
    sellerAnswer: corrupt ? null : artifacts.answer,
    chainReadback: { [commitAddress]: makeSignedCreate(commitAddress, 'FinalityCommitmentRecord', commitRecord, commitTx) },
  };
  const { operation } = ops.createIdempotent({
    accountId: ACCOUNT_ID,
    kind: 'purchase',
    idempotencyKey: `rfq-${corrupt ? 'bad' : 'ok'}`,
    request: {},
    status: 'settled_verified',
    terms,
    termsHash,
    expiresAt: new Date(END).toISOString(),
    jobId: JOB_ID,
    state: { protocol: protocolState },
  });
  if (!corrupt) {
    const fixedSnap = { ...sessionBegin.approvalSnapshot, purchaseId: operation.id };
    fixedSnap.valuesDigest = valuesDigest({ terms, termsHash }, FEE_LIMITS);
    const updated = {
      ...operation,
      state: { protocol: { ...protocolState, sessionBegin: { ...sessionBegin, approvalSnapshot: fixedSnap } } },
    };
    db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(updated.state), operation.id);
  }
  coordinates.save({ operationId: operation.id, kind: 'dem-transfer', network: NETWORK, from: wallet, target: payee, amountOs: price.amountOs, nonceFence: 0, expectedNonce: 1, payload: { content: {} } });
  coordinates.reportHash(operation.id, TX_HASH);
  db.prepare('UPDATE write_coordinates SET verified_at = ?, observation = ? WHERE operation_id = ?').run(
    new Date(OBSERVED_AT).toISOString(),
    JSON.stringify({
      txHash: TX_HASH,
      txStatus: 'confirmed',
      chainMode: 'public-chain-read',
      slotConsumed: true,
      txNonce: 1,
      mismatches: [],
      observation: { status: 'included', txHash: TX_HASH, blockNumber: BLOCK_NUMBER, payer: wallet, payee, amountOs: price.amountOs },
    }),
    operation.id,
  );
  return { operation: ops.get(ACCOUNT_ID, operation.id), agreementHash, price, commitment };
}

test('saved RFQ purchase advances via advanceNativeEvidence, persists chainReadback, frees open-paid-orders, and survives restart', async (t) => {
  observed.evidenceInputs.length = 0;
  observed.deliveryInputs.length = 0;
  observed.commitmentInputs.length = 0;
  const dir = mkdtempSync(join(tmpdir(), 'dacs-rfq-readback-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'purchases.sqlite');
  const listing = rfqListing();
  const pin = listingPin(listing);
  const price = { amount: '1.9', currency: 'DEM', amountOs: '1900000000' };
  const deadline = END + 60_000;
  const agreementTermsObj = { jobId: JOB_ID, buyer, seller, listing: pin, payee, rail: RAIL, paymentPhaseIndex: 2, price, deadline };
  const agreementHash = sha256Hex(canonicalize(agreementTermsObj));
  const artifacts = await buildArtifacts({ jobId: JOB_ID, agreementHash, pin, price });

  const env1 = setupDb(t, dbPath);
  const seeded = seedPaidRfq(env1, listing, artifacts, { protocolTerms: { partyCheck: 'two-sided' } });
  // Simulate a final retained-answer readback through the local recheck -> advanceNativeEvidence functions.
  env1.db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(
    JSON.stringify({
      protocol: {
        ...seeded.operation.state.protocol,
        stage: 'delivery-ready',
        delivery: { ...artifacts.delivery, status: 'delivery-ready', deliverableRef: { anchor: { kind: 'storage-program', locator: artifacts.delAddress }, contentHash: artifacts.delivery.contentHash } },
      },
    }),
    seeded.operation.id,
  );
  const protocol1 = makeProtocol({ ...env1, artifacts, mode: 'rfq', agreementHash, listing, price, commitment: seeded.commitment, ...talkHost() });
  const row1 = env1.ops.get(ACCOUNT_ID, seeded.operation.id);
  const coords1 = env1.coordinates.get(row1.id);

  // Before delivery verification, open-paid-orders holds this purchase (stage payment-observed/delivery-ready check).
  const paidOrders = createPaidOrderCheck({ db: env1.db, ops: env1.ops, chain: {} });
  const nextTerms = { ...row1.terms, protocol: { ...row1.terms.protocol, jobId: NEXT_JOB_ID } };
  // Move stage back to payment-observed so open-paid-orders definitely blocks before readback completes.
  env1.db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(
    JSON.stringify({ protocol: { ...seeded.operation.state.protocol, stage: 'payment-observed', delivery: undefined } }),
    row1.id,
  );
  assert.equal(paidOrders.list({ id: 'next-op', accountId: ACCOUNT_ID, terms: nextTerms }).length, 1);

  // Restore delivery-ready without retained sellerAnswer? No, keep sellerAnswer so readback uses retained pointer or seller-free path.
  // First mark delivery present so advanceNativeEvidence uses retainedSellerAnswer without needing a live HTTPS server.
  const readyRow = env1.ops.get(ACCOUNT_ID, row1.id);
  const holdingState = {
    protocol: {
      ...readyRow.state.protocol,
      stage: 'delivery-ready',
      delivery: {
        status: 'delivery-ready',
        fulfilmentId: 'fulfil-1',
        deliverableRef: { anchor: { kind: 'storage-program', locator: artifacts.delAddress }, contentHash: contentHash(artifacts.report) },
        anchorReceipt: artifacts.delReceipt,
        payloadHash: contentHash(artifacts.report),
        evidenceHash: contentHash(artifacts.deliveryArtifact),
        report: artifacts.report,
      },
    },
  };
  env1.db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(holdingState), row1.id);

  // Run the real createProtocolPurchases.recheck -> advanceNativeEvidence.
  const after = await protocol1.recheck(env1.ops.get(ACCOUNT_ID, row1.id), coords1);
  assert.equal(observed.commitmentInputs.length >= 1, true,'assertPaymentCommitment -> readCurrentCommitment must run');
  assert.equal(observed.commitmentInputs[0].purchase?.id, row1.id);
  assert.equal(observed.commitmentInputs[0].agreement, undefined);
  assert.equal(observed.evidenceInputs.length, 1, 'nativeEvidence.readEvidence must be called');
  assert.equal(observed.evidenceInputs[0].purchase?.id, row1.id, 'must pass purchase instead of agreement.artifact for RFQ');
  assert.equal(observed.evidenceInputs[0].agreement, undefined);
  assert.equal(after.state.protocol.stage, 'delivered');
  assert.equal(after.state.protocol.paymentEvidence.txHash, TX_HASH);
  assert.ok(after.state.protocol.chainReadback[artifacts.payEvAddress]);
  assert.ok(after.state.protocol.chainReadback[artifacts.delAddress]);
  assert.ok(after.state.protocol.chainReadback[artifacts.delEvAddress]);
  assert.equal(observed.deliveryInputs[0].kind, 'deliverable');
  assert.equal(observed.deliveryInputs[0].input.agreementHash, agreementHash);
  assert.equal(observed.deliveryInputs[1].kind, 'evidence');
  assert.equal(observed.deliveryInputs[1].input.purchase?.id, row1.id);
  assert.equal(observed.deliveryInputs[1].input.agreement, undefined);

  // Row 37: unpaid limits exclude settled_verified and open-paid-orders clears once delivered.
  assert.equal(ACTIONABLE.has(after.status), false);
  assert.equal(BLOCKS_PURCHASE.includes(after.status), false);
  assert.equal(paidOrders.list({ id: 'next-op', accountId: ACCOUNT_ID, terms: nextTerms }).length, 0);

  // Row 38: completed bundle exchange remains held by design.
  assert.throws(() => protocol1.countersignRequest(after), { code: 'native_completion_held' });
  await assert.rejects(() => protocol1.countersign(after), { code: 'native_completion_held' });
  await assert.rejects(() => protocol1.checkDelivery(after), { code: 'native_completion_held' });

  // Restart and repeat: re-open SQLite file and verify repeat readback stays delivered.
  const env2 = setupDb(t, dbPath);
  const protocol2 = makeProtocol({ ...env2, artifacts, mode: 'rfq', agreementHash, listing, price, commitment: seeded.commitment, ...talkHost() });
  const reloaded = env2.ops.get(ACCOUNT_ID, row1.id);
  const repeated = await protocol2.recheck(reloaded, env2.coordinates.get(row1.id));
  assert.equal(repeated.state.protocol.stage, 'delivered');
  assert.equal(repeated.state.protocol.paymentEvidence.txHash, TX_HASH);
});

test('readPendingDelivery accepts purchase for RFQ and refuses damaged purchase', async (t) => {
  const env = setupDb(t);
  const listing = rfqListing();
  const pin = listingPin(listing);
  const price = { amount: '1.9', currency: 'DEM', amountOs: '1900000000' };
  const agreementTermsObj = { jobId: JOB_ID, buyer, seller, listing: pin, payee, rail: RAIL, paymentPhaseIndex: 2, price, deadline: END + 60_000 };
  const agreementHash = sha256Hex(canonicalize(agreementTermsObj));
  const artifacts = await buildArtifacts({ jobId: JOB_ID, agreementHash, pin, price });
  const seeded = seedPaidRfq(env, listing, artifacts);
  const nativeDemDelivery = createNativeDemDeliveryCapability({
    authority: 'TEST-delivery',
    submit: async () => { throw new Error('unused'); },
    reconcile: async () => { throw new Error('unused'); },
    read: async () => { throw new Error('unused'); },
    verifyReceipt: async () => { throw new Error('unused'); },
  });
  const chainReadback = {
    readDeliverable: async () => ({ status: 'present', artifact: artifacts.report, receipt: artifacts.delReceipt, signedProjection: artifacts.delCreate }),
    readDeliveryEvidence: async () => ({ status: 'absent' }),
  };
  const answer = {
    status: 'held',
    reason: 'payment_evidence_pending',
    evidenceAddress: artifacts.payEvAddress,
    evidenceHash: contentHash(artifacts.paymentArtifact),
    deliveredEvidencePending: {
      settlementId: SETTLEMENT_ID,
      delivery: { ...artifacts.delivery, status: 'delivery-ready' },
    },
    publicSignedCreates: { [artifacts.delAddress]: artifacts.delCreate },
  };
  const pending = await readPendingDelivery({
    txHash: TX_HASH,
    answer,
    purchase: seeded.operation,
    listing,
    seller,
    nativeDemDelivery,
    chainReadback,
  });
  assert.ok(pending);
  assert.equal(pending.delivery.report.settlementId, SETTLEMENT_ID);
  assert.equal(pending.evidenceAddress, artifacts.payEvAddress);

  const damaged = structuredClone(seeded.operation);
  damaged.state.protocol.commitment = null;
  const refused = await readPendingDelivery({
    txHash: TX_HASH,
    answer,
    purchase: damaged,
    listing,
    seller,
    nativeDemDelivery,
    chainReadback,
  });
  assert.equal(refused, null);
});

test('damaged RFQ row never falls through to agreement.artifact and keeps open-paid-orders held', async (t) => {
  observed.evidenceInputs.length = 0;
  observed.deliveryInputs.length = 0;
  const env = setupDb(t);
  const listing = rfqListing();
  const pin = listingPin(listing);
  const price = { amount: '1.9', currency: 'DEM', amountOs: '1900000000' };
  const agreementHash = sha256Hex('damaged');
  const artifacts = await buildArtifacts({ jobId: JOB_ID, agreementHash, pin, price });
  const seeded = seedPaidRfq(env, listing, artifacts, { corrupt: true, protocolTerms: { partyCheck: 'two-sided' } });
  const protocol = makeProtocol({ ...env, artifacts, mode: 'rfq', agreementHash, listing, price, commitment: {}, ...talkHost() });
  const paidOrders = createPaidOrderCheck({ db: env.db, ops: env.ops, chain: {} });
  const nextTerms = { ...seeded.operation.terms, protocol: { ...seeded.operation.terms.protocol, jobId: NEXT_JOB_ID } };

  // Calling recheck on a damaged RFQ row must not advance or clear open-paid-orders.
  await protocol.recheck(seeded.operation, env.coordinates.get(seeded.operation.id));
  assert.equal(env.ops.get(ACCOUNT_ID, seeded.operation.id).state.protocol.stage, 'payment-observed');
  assert.equal(paidOrders.list({ id: 'next-op', accountId: ACCOUNT_ID, terms: nextTerms }).length, 1);
});

test('ordinary fixed-price order still passes agreement.artifact (never purchase) to readEvidence and readDeliveryEvidence', async (t) => {
  observed.evidenceInputs.length = 0;
  observed.deliveryInputs.length = 0;
  const env = setupDb(t);
  const listing = fixedListing();
  const pin = listingPin(listing);
  const price = { amount: '2.5', currency: 'DEM', amountOs: '2500000000' };
  const deadline = END + 60_000;
  const agreementArtifact = {
    jobId: JOB_ID,
    listingRef: pin,
    parties: [{ role: 'buyer', primaryClaim: buyer }, { role: 'seller', primaryClaim: seller }],
    terms: {
      price: { amount: price.amount, currency: price.currency },
      payoutBindings: [{ railId: RAIL, phaseIndex: 2, payeeAddress: payee }],
      deadline,
    },
  };
  const agreementHash = contentHash(agreementArtifact);
  const artifacts = await buildArtifacts({ jobId: JOB_ID, agreementHash, pin, price });
  const terms = {
    buyer: { accountId: ACCOUNT_ID, wallet },
    seller: { claim: seller, payee },
    price,
    preparedAt: new Date(START).toISOString(),
    approvalExpiresAt: new Date(END).toISOString(),
    network: NETWORK,
    rail: RAIL,
    domain: { mode: 'public-chain-read', network: NETWORK, rail: RAIL, chainIdentity },
    listing: pin,
    protocol: {
      jobId: JOB_ID,
      wireProfile,
      profile: OFFLINE_AGREEMENT_PROFILE,
      substrate: 'source-pinned-native-fixed-price-demo; finality-held',
      nativePayment: NATIVE_AGREEMENT_PAYMENT,
      nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE,
      nativeDelivery: NATIVE_DEM_DELIVERY_SOURCE,
      sellerAgent: ENDPOINT,
      sellerAgreementProjection: SELLER_SR2_PUBLIC_PROJECTION,
      sellerTransport: { delegation: true },
      transportBinding: { network: NETWORK, chainIdentity, pinVersion: 'TEST-1', endpoint: RPC_URL, transportAuthority: 'TEST-owner' },
    },
  };
  const { operation } = env.ops.createIdempotent({
    accountId: ACCOUNT_ID,
    kind: 'purchase',
    idempotencyKey: 'fixed-ok',
    request: {},
    status: 'settled_verified',
    terms,
    termsHash: contentHash(terms),
    expiresAt: new Date(END).toISOString(),
    jobId: JOB_ID,
    state: {
      protocol: {
        listing,
        stage: 'delivery-ready',
        sessionDelegation: { payload: { expiresAt: END, profile: wireProfile }, signature: 'fixture' },
        sessionCommandCapability: { token: 'cap', generation: 1, expiresAt: END, scope: { jobId: JOB_ID, buyer, seller, listingPin: pin, agreementHash, expiresAt: END, generation: 1 } },
        agreement: { artifact: agreementArtifact, hash: agreementHash, terms: { jobId: JOB_ID, buyer, seller, listing: pin, payee, rail: RAIL, paymentPhaseIndex: 2, price, deadline } },
        commitment: { committedAt: COMMITTED_AT, signer: seller, contentHash: sha256Hex('commit') },
        transfer: { txHash: TX_HASH, blockNumber: BLOCK_NUMBER },
        sellerAnswer: artifacts.answer,
        delivery: {
          status: 'delivery-ready',
          fulfilmentId: 'fulfil-1',
          deliverableRef: { anchor: { kind: 'storage-program', locator: artifacts.delAddress }, contentHash: contentHash(artifacts.report) },
          anchorReceipt: artifacts.delReceipt,
          payloadHash: contentHash(artifacts.report),
          evidenceHash: contentHash(artifacts.deliveryArtifact),
          report: artifacts.report,
        },
        chainReadback: {},
      },
    },
  });
  env.coordinates.save({ operationId: operation.id, kind: 'dem-transfer', network: NETWORK, from: wallet, target: payee, amountOs: price.amountOs, nonceFence: 0, expectedNonce: 1, payload: { content: {} } });
  env.coordinates.reportHash(operation.id, TX_HASH);
  env.db.prepare('UPDATE write_coordinates SET verified_at = ?, observation = ? WHERE operation_id = ?').run(
    new Date(OBSERVED_AT).toISOString(),
    JSON.stringify({
      txHash: TX_HASH, txStatus: 'confirmed', chainMode: 'public-chain-read', slotConsumed: true, txNonce: 1, mismatches: [],
      observation: { status: 'included', txHash: TX_HASH, blockNumber: BLOCK_NUMBER, payer: wallet, payee, amountOs: price.amountOs },
    }),
    operation.id,
  );
  const protocol = makeProtocol({ ...env, artifacts, mode: 'fixed', agreementHash, listing, price, commitment: {} });
  const after = await protocol.recheck(env.ops.get(ACCOUNT_ID, operation.id), env.coordinates.get(operation.id));
  assert.equal(observed.evidenceInputs.length, 1, JSON.stringify({ stage: after.state.protocol.stage, ne: after.state.protocol.nativeEvidence, events: env.ops.history(operation.id).map(e => [e.type, e.data]) }));
  assert.deepEqual(observed.evidenceInputs[0].agreement, agreementArtifact);
  assert.equal(observed.evidenceInputs[0].purchase, undefined);
  assert.equal(observed.deliveryInputs[1].kind, 'evidence');
  assert.deepEqual(observed.deliveryInputs[1].input.agreement, agreementArtifact);
  assert.equal(observed.deliveryInputs[1].input.purchase, undefined);
  assert.equal(after.state.protocol.stage, 'delivered');
});

// The paid order of a price talk through the real purchase service, from the payment row on. The node, the seller's answers, the
// payment record's store and the talk's purchase host (other pieces) are simulated.
async function paidTalk(t, { path = ':memory:', reported = true, deferred = false } = {}) {
  for (const name of ['evidenceInputs', 'deliveryInputs', 'commitmentInputs']) observed[name].length = 0;
  observed.sellerCalls = 0;
  observed.connect = { async send() { observed.sellerCalls++; throw new Error('the seller is not reachable'); } };
  const listing = rfqListing(), pin = listingPin(listing), price = { amount: '1.9', currency: 'DEM', amountOs: '1900000000' };
  const agreementHash = sha256Hex(canonicalize({ jobId: JOB_ID, buyer, seller, listing: pin, payee, rail: RAIL, paymentPhaseIndex: 2, price, deadline: END + 60_000 }));
  const artifacts = await buildArtifacts({ jobId: JOB_ID, agreementHash, pin, price });
  const env = setupDb(t, path, { twoSided: true }), { db, coordinates } = env;
  const { delivery, answer, payEvCreate, payEvReceipt, delEvAddress } = artifacts;
  if (deferred) {
    Object.assign(delivery, { status: 'delivery-ready', evidencePublication: 'deferred-to-explicit-sdk-finaliser' });
    delete answer.publicSignedCreates[delEvAddress];
  }
  // Let replacementAnswerProblem check the signed payment CREATE against its receipt on every restart.
  const proof = JSON.parse(Buffer.from(payEvReceipt.evidence.value, 'base64url'));
  proof.nativeRead.programName = logicalToStorageProgramName(payEvReceipt.logicalAddress);
  proof.signedTransactionHash = demosSignedTransactionProofHash(payEvCreate);
  payEvReceipt.transactionRef.value = payEvCreate.hash;
  payEvReceipt.evidence.value = Buffer.from(canonicalize(proof)).toString('base64url');
  artifacts.domainRead = { result: 200, response: { forks: { signatureDomain: { activated: false }, osDenomination: { activated: true } } } };
  const { operation: seeded, commitment } = seedPaidRfq(env, listing, artifacts, { protocolTerms: { partyCheck: 'two-sided' } });
  const { id: operationId } = seeded, observation = coordinates.get(operationId).observation;
  // Back to the handed out payment, before anything after it was saved.
  const p = { ...seeded.state.protocol };
  delete p.transfer;
  delete p.sellerAnswer;
  const command = (requestId, route, payload, answer) => {
    const body = delegatedCommandBody(p, requestId, route, payload), entry = { ...pendingHandoffEntry(p, body), revision: 1 };
    const request = { ...commandExpectation(p, body).request, wireBodyHash: sha256Hex(requestId), nonce: requestId, expiresAt: END };
    return answeredHandoffEntry(entry, request, Buffer.from(JSON.stringify({ request, result: { answer } })), 200);
  };
  const original = { ...seeded.terms }, binding = { profile: wireProfile, recordDigest: 'TEST-rec', holder: 'TEST-holder' };
  delete original.agreementHash;
  delete original.price;
  delete original.deadline;
  const signedDelegation = p.sessionDelegation, rev = sha256Hex(canonicalize(signedDelegation));
  Object.assign(p.sessionBegin, { requestId: 'begin' });
  Object.assign(p.sessionBegin.approvalSnapshot, { signedRev: rev, approved: null, valuesDigest: valuesDigest({ terms: original, termsHash: contentHash(original) }, TALK_LIMITS) });
  Object.assign(p, { valuesDigest: valuesDigest(seeded, TALK_LIMITS), sellerRequests: { [sessionRequestKey('begin')]: { sentAt: START } } });
  const approval = { readBeginState: () => ({ current: true }), read: purchaseId => ({ current: true, purchaseId, buyer, binding, signedDelegation, rev, originalDeadline: END, currentDeadline: END,
    approvedAt: COMMITTED_AT, approvedAmountOs: price.amountOs, terminal: false, withdrawn: false }) };
  const { record, nativeAddress, anchorTxRef, anchorReceipt } = commitment;
  const commitAnswer = { commitment: { record, nativeAddress, anchorTxRef, anchorReceipt }, receipt: anchorReceipt, sellerReceipt: p.sellerReceipt };
  const wired = { ...artifacts.answer, signedProjection: JSON.stringify(artifacts.payEvCreate),
    publicSignedCreates: Object.fromEntries(Object.entries(artifacts.answer.publicSignedCreates).map(([address, create]) => [address, JSON.stringify(create)])) };
  Object.assign(p, { stage: 'seller-committed', paymentRequest: HANDED_TO_WALLET, nativePaymentLaneIssued: true, commitmentRequest: { requestId: 'commit', generation: 1 },
    delegatedCommandHandoffs: { commit: command('commit', DACS_SELLER_HTTP_PATHS.commitments, { jobId: JOB_ID }, commitAnswer),
      ...(reported && { report: command('report', DACS_SELLER_HTTP_PATHS.payments,
        { jobId: JOB_ID, txHash: TX_HASH, payerPayingKey: buyer, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE }, wired) }) } });
  db.prepare("UPDATE operations SET status = 'payment_handoff', state = ? WHERE id = ?").run(JSON.stringify({ ...seeded.state, protocol: p }), operationId);
  db.prepare('UPDATE write_coordinates SET verified_at = NULL, observation = NULL WHERE operation_id = ?').run(operationId);
  const { terms, termsHash } = seeded, target = { chain: chainIdentity, payer: wallet, payee, amountOs: price.amountOs, nonce: 1, feeOs: '1000000000' };
  const w = { env, operationId, artifacts, observation, terms, seen: 'verified', reads: 0, checks: 0,
    payment: { stage: 'issued', handedOffAt: COMMITTED_AT, signed: { bytes: 'signed', txHash: TX_HASH }, target, quote: { ...target, termsHash },
      approvedAmountOs: price.amountOs, holdOs: '2900000000', updatedAt: COMMITTED_AT }, revision: 1 };
  w.row = () => w.env.ops.get(ACCOUNT_ID, operationId);
  w.ports = {
    withPayer: (_a, run) => run(), withJob: (_a, run) => run(), now: () => OBSERVED_AT,
    read: () => structuredClone({ row: w.row(), payment: w.payment, revision: w.revision }),
    // What the payment host saves with the proof: the payment, the observation and the status, in one transaction.
    compareAndSwap(before, updated, next) {
      const { db: store, ops: rows } = w.env;
      transaction(store, () => {
        if (updated.status !== before.row.status) {
          store.prepare('UPDATE write_coordinates SET verified_at = ?, observation = ? WHERE operation_id = ?').run(new Date(OBSERVED_AT).toISOString(), JSON.stringify(observation), operationId);
          rows.transition(operationId, before.row.status, updated.status, { data: { txHash: TX_HASH, blockNumber: BLOCK_NUMBER } });
        }
        Object.assign(w, { payment: structuredClone(next), revision: w.revision + 1 });
      });
      const read = this.read;
      this.read = () => { this.read = read; return { row: structuredClone(updated), payment: structuredClone(next), revision: w.revision }; };
      return true;
    },
    readPayment() { w.reads++; return w.seen === 'verified' ? { status: 'verified', txHash: TX_HASH, transfer: target, feeOs: '1000000000', outcome: 'settled_verified' } : { status: 'absent', used: false }; },
  };
  w.purchase = {
    binding: { profile: { chainIdentity } }, now: () => OBSERVED_AT, reader: Object.assign(() => 'valid', { chainIdentity }), holder: { withOperation() {} },
    withOperation: (_o, run) => run({ holder: { get: w.row } }),
    projectedCommitmentReceiptTime(received) { w.checks++; return JSON.parse(Buffer.from(received.bytes ?? JSON.stringify(received)).toString()).anchorReceipt.blockRef.timestamp; },
    verifyAnswer: (row, _e, entry) => canonicalize(row.state.protocol.delegatedCommandHandoffs.commit) === canonicalize(entry),
  };
  w.open = ({ purchase = w.purchase, fresh } = {}) => {
    if (fresh) w.env = setupDb(t, path, { twoSided: true });
    const talk = { accountId: ACCOUNT_ID, buyer, purchase, payment: w.ports, withJobLock: () => assert.fail('A paid order asks no talk rule') };
    const { store, ops: rows, coordinates: coords } = w.env, unused = () => assert.fail('Unexpected effect');
    const protocol = makeProtocol({ ...w.env, artifacts, agreementHash, listing, price, commitment, create: talkProtocol.createProtocolPurchases,
      binding, feeCeilingOs: TALK_LIMITS.feeCeilingOs, more: { sellerTransport: { effectBoundary: {}, declaration: { delegation: true }, delegatedCommandsFor: () => ({ endpoint: ENDPOINT, approval }) }, rfqPaymentScreen: () => true, twoSidedVet: { usePaymentClock() {}, vetStep: unused }, buyerTalk: talk } });
    const purchaseChecks = { ...Object.fromEntries(['admission', 'requiredCredentials', 'walletFactsSync', 'closeUnpaid', 'closingText', 'provePayment'].map(name => [name, unused])),
      provenUnpaid: talkProtocol.unpaidProofOf(protocol), proofStart: () => checkpoint(0) };
    const chain = { network: NETWORK, pinnedIdentity: chainIdentity, networkIdentity: async () => ({ identity: chainIdentity, mode: 'public-chain-read' }) };
    const service = createPurchaseService({ db: w.env.db, ops: rows, store, coordinates: coords, chain, protocol, now: () => OBSERVED_AT, purchaseChecks, config: {},
      purposes: { APPROVE_PURCHASE: 'approve-purchase' }, accounts: { listWallets: () => [{ address: wallet }] }, verifier: { verify: unused }, challenges: {} },
    () => false, false, buyerAdmission(talkProtocol.buyerTalkOf(protocol)));
    return () => service.talkStep({ operationId, token: rows.handoffTokenFor(operationId), jobId: JOB_ID, action: 'recover' });
  };
  // What another purchase of the same Listing still meets.
  w.openOrders = () => createPaidOrderCheck({ db: w.env.db, ops: w.env.ops, chain: {} })
    .list({ id: 'next-op', accountId: ACCOUNT_ID, terms: { ...terms, protocol: { ...terms.protocol, jobId: NEXT_JOB_ID } } }).map(order => order.payment);
  w.events = type => w.env.ops.history(operationId).filter(event => event.type === type).length;
  return w;
}

const PAID = { stage: 'settled_verified', txHash: TX_HASH };

async function deferredTalk(t, deferred = true) {
  const dir = mkdtempSync(join(tmpdir(), 'dacs-deferred-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const w = await paidTalk(t, { path: join(dir, 'purchases.sqlite'), deferred });
  const { savedPurchase } = await import('../../../scripts/testnet-buy/talk.mjs');
  w.env.ops.appendEvent(w.operationId, 'broadcast_reported', { txHash: TX_HASH, source: 'portal' });
  w.edit = edit => {
    const { state } = w.row();
    edit(state.protocol);
    w.env.db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(state), w.operationId);
  };
  w.poll = async (read = () => ({ status: 'indeterminate', pointer: POINTER_MISSING })) => {
    const recover = w.open({ fresh: true });
    observed.readDeliveryEvidence = read;
    const result = await recover();
    assert.deepEqual(result.value, PAID, JSON.stringify(result));
    const p = w.row().state.protocol;
    assert.deepEqual(p.delivery.report, w.artifacts.report);
    assert.equal(p.paymentEvidence.blockNumber, BLOCK_NUMBER);
    return result.order.value.delivered;
  };
  w.canBuy = expected => {
    assert.equal(savedPurchase(dir) === null, expected);
    const start = () => checkBuyerStart(w.env.db, {}, () => OBSERVED_AT, []);
    if (expected) {
      start();
      assert.deepEqual(w.openOrders(), []);
    } else assert.throws(start, { code: 'previous_purchase_open' });
    assert.equal(w.events('protocol_native_transfer_observed'), 1);
    assert.equal(observed.sellerCalls, 0);
  };
  return w;
}

for (const receipt of [true, false]) {
  for (const missing of ['listing', 'pricing']) {
    test(`buyer start keeps a paid talk open without its ${missing}, ${receipt ? 'with' : 'without'} a receipt`, async t => {
      const w = await deferredTalk(t, !receipt);
      if (receipt) assert.equal((await w.open()()).order.value.delivered, true);
      else assert.equal(await w.poll(), true);
      assert.equal(Boolean(w.row().state.protocol.delivery.evidenceReceipt), receipt);
      w.canBuy(true);
      w.edit(p => {
        if (missing === 'listing') delete p.listing;
        else delete p.listing.pricing;
      });
      assert.equal(w.row().terms.protocol.substrate, 'source-pinned-native-rfq');
      assert.equal(purchaseDelivered(w.row()), false);
      w.canBuy(false);
    });
  }
}

for (const scenario of ['no first answer', 'failed evidence read', 'older delivery']) {
  test('a paid talk can finish after restart with ' + scenario, async t => {
    const w = await deferredTalk(t), { domainRead } = w.artifacts;
    if (scenario === 'no first answer') w.artifacts.domainRead = { result: 503 };
    const first = await w.poll(), p = w.row().state.protocol;
    assert.equal(first, scenario !== 'no first answer', p.nativeEvidence.sellerAnswerNotRetained);
    if (scenario === 'no first answer') {
      assert.equal(p.sellerAnswer, undefined);
      assert.equal(p.delivery.evidenceHold.sellerWritesNone, true);
      w.artifacts.domainRead = domainRead;
    } else if (scenario === 'failed evidence read') {
      assert.equal(await w.poll(() => { throw Error('timeout'); }), true);
      assert.deepEqual(w.row().state.protocol.delivery, p.delivery);
    } else {
      w.edit(saved => {
        delete saved.delivery.evidenceHold.sellerWritesNone;
        delete saved.delivery.evidenceHold.notice;
      });
    }
    w.canBuy(scenario === 'failed evidence read');
    assert.equal(await w.poll(), true);
    w.canBuy(true);
  });
}

for (const restart of [false, true]) {
  test('a pending answer before a deferred delivery releases the paid order' + (restart ? ' after restart' : ''), async t => {
    const w = await deferredTalk(t), recover = w.open();
    let ready;
    w.edit(p => {
      const answer = p.delegatedCommandHandoffs.report.answer.result.answer;
      ready = structuredClone(answer);
      delete answer.delivery;
      delete answer.publicSignedCreates[w.artifacts.delAddress];
      p.sellerAnswer = answer;
    });
    const first = await recover();
    assert.deepEqual(first.value, PAID);
    assert.equal(first.order.value.delivered, false);
    const pending = w.row().state.protocol;
    assert.equal(pending.sellerAnswer.delivery, undefined);
    assert.equal(pending.delivery ?? null, null);
    assert.deepEqual(w.openOrders(), ['paid']);
    w.edit(p => { p.delegatedCommandHandoffs.report.answer.result.answer = ready; });
    const retry = restart ? w.open({ fresh: true }) : recover;
    observed.readDeliveryEvidence = () => ({ status: 'indeterminate', pointer: POINTER_MISSING });
    const result = await retry();
    assert.equal(result.order.value.delivered, true, JSON.stringify(w.row().state.protocol.delivery?.evidenceHold ?? result.order));
    assert.equal(result.order.value.sellerWritesNone, true);
    assert.equal(w.row().state.protocol.delivery.evidenceReceipt, undefined);
    assert.equal(w.payment.holdOs, '0');
    w.canBuy(true);
  });
}

test('a deferred delivery can finish when the report block time becomes readable', async t => {
  const w = await deferredTalk(t);
  delete w.artifacts.delReceipt.blockRef.timestamp;
  w.edit(p => { delete p.delegatedCommandHandoffs.report.answer.result.answer.delivery.anchorReceipt.blockRef.timestamp; });
  const waiting = await w.open()();
  assert.equal(waiting.order.value.delivered, false);
  const hold = w.row().state.protocol.delivery.evidenceHold;
  assert.equal(hold.status, 'pending');
  assert.match(hold.reason, /block time/);
  w.canBuy(false);
  w.artifacts.delReceipt.blockRef.timestamp = OBSERVED_AT;
  w.edit(p => {
    p.delegatedCommandHandoffs.report.answer.result.answer.delivery.anchorReceipt.blockRef.timestamp = OBSERVED_AT;
  });
  assert.equal(await w.poll(), true);
  assert.equal(w.row().state.protocol.delivery.deliveredAt, OBSERVED_AT);
  w.canBuy(true);
});

for (const fact of ['announced', 'rejected', 'different hash', 'saved receipt', 'saved reference']) {
  test('a receipt once ' + fact + ' prevents closure even after later silence', async t => {
    const w = await deferredTalk(t);
    assert.equal(await w.poll(), true);
    if (fact === 'rejected') {
      assert.equal(await w.poll(() => ({ status: 'rejected', authenticated: true })), false);
    } else {
      w.edit(p => {
        if (fact === 'announced') p.sellerAnswer.delivery.evidencePublication = 'held-readback-only';
        else if (fact === 'saved receipt') p.delivery.evidenceReceipt = w.artifacts.delEvReceipt;
        else if (fact === 'saved reference') p.delivery.evidenceRef = {
          anchor: { kind: 'storage-program', locator: w.artifacts.delEvAddress }, contentHash: p.delivery.evidenceHash,
        };
        else p.sellerAnswer.delivery.evidenceHash = sha256Hex('different');
      });
    }
    for (let retry = 0; retry < 2; retry++) {
      assert.equal(await w.poll(), false);
      w.canBuy(false);
    }
  });
}

const DELIVERED = { ok: true, value: PAID, order: { ok: true, value: { stage: 'delivered', delivered: true, sellerWritesNone: false, notice: null } } };

test('A paid price talk order goes from the payment row to report, delivery and its free places once', async t => {
  const w = await paidTalk(t), recover = w.open();
  w.seen = 'absent';
  assert.deepEqual(await recover(), { ok: true, value: { stage: 'checking', txHash: TX_HASH } });
  assert.deepEqual([w.row().status, w.payment.holdOs, w.openOrders(), w.checks], ['payment_handoff', '2900000000', ['unknown'], 0]);

  w.seen = 'verified';
  assert.deepEqual(await recover(), DELIVERED);
  const { status, state: { protocol: p } } = w.row();
  assert.equal(status, 'settled_verified');
  assert.deepEqual(p.transfer, { txHash: TX_HASH, blockNumber: BLOCK_NUMBER });
  assert.equal(p.paymentEvidence.txHash, TX_HASH);
  assert.equal(p.delivery.report.agreementHash, w.terms.agreementHash);
  assert.deepEqual([w.payment.holdOs, w.openOrders(), ACTIONABLE.has(status), BLOCKS_PURCHASE.includes(status)], ['0', [], false, false]);

  // A repeat reads the delivery again. It keeps one transfer and one report, and asks neither the payment nor the seller again.
  assert.deepEqual(await recover(), DELIVERED);
  assert.deepEqual([w.checks, w.reads, w.events('protocol_native_transfer_observed'), observed.sellerCalls], [1, 2, 1, 0]);
  assert.equal(Object.values(w.row().state.protocol.delegatedCommandHandoffs).filter(entry => entry.route === DACS_SELLER_HTTP_PATHS.payments).length, 1);
});

test('A restart after the verified payment goes on with the same transfer and report', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dacs-rfq-paid-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const w = await paidTalk(t, { path: join(dir, 'purchases.sqlite') });
  // First stop: the transfer is saved, nothing was reported.
  const first = w.open(), { projectedCommitmentReceiptTime } = w.purchase;
  w.purchase.projectedCommitmentReceiptTime = () => { throw new Error('the program stops here'); };
  assert.deepEqual(await first(), { ok: true, value: PAID, order: { ok: false, code: 'commitment' } });
  assert.deepEqual([w.row().state.protocol.stage, w.openOrders(), observed.evidenceInputs.length], ['payment-observed', ['paid'], 0]);
  // Second stop: the payment evidence is saved, the delivery is not read back.
  Object.assign(w.purchase, { projectedCommitmentReceiptTime });
  const second = w.open({ fresh: true });
  observed.readDeliverable = async () => ({ status: 'indeterminate', reason: 'the node stops here' });
  assert.deepEqual((await second()).order, { ok: true, value: { stage: 'payment-evidenced', delivered: false, sellerWritesNone: false, notice: null } });
  assert.deepEqual([w.row().state.protocol.paymentEvidence.txHash, w.openOrders()], [TX_HASH, ['paid']]);
  const third = w.open({ fresh: true });
  assert.deepEqual(await third(), DELIVERED);
  assert.deepEqual([w.openOrders(), w.events('protocol_native_transfer_observed'), w.reads, observed.sellerCalls], [[], 1, 1, 0]);
});

test('A missing port or an unproven fact refuses the paid order and keeps its place', async t => {
  const refused = async (change, code, options) => {
    const w = await paidTalk(t), recover = w.open(options);
    change?.(w);
    assert.deepEqual(await recover(), { ok: true, value: PAID, order: { ok: false, code } }, code);
    assert.deepEqual([w.openOrders(), observed.evidenceInputs.length, observed.deliveryInputs.length, observed.sellerCalls], [['paid'], 0, 0, 0], code);
    return w;
  };
  await refused(null, 'runtime', { purchase: null });
  await refused(null, 'runtime', { purchase: {} });
  await refused(w => { w.purchase.verifyAnswer = () => false; }, 'commitment');
  for (const change of [seen => { seen.observation.amountOs = '1'; }, seen => { seen.slotConsumed = false; }, seen => { seen.observation.payee = wallet; }]) {
    const w = await refused(({ observation }) => change(observation), 'payment');
    assert.equal(w.row().state.protocol.transfer, undefined);
  }
});

test('Without the seller answer or the delivery proof the paid order waits, says why and keeps its place', async t => {
  const silent = await paidTalk(t, { reported: false }), first = await silent.open()();
  assert.deepEqual(first.value, PAID);
  assert.equal(first.order.value?.delivered, false, JSON.stringify(first.order));
  assert.deepEqual(silent.openOrders(), ['paid']);
  assert.equal(silent.row().state.protocol.delivery ?? null, null);

  const w = await paidTalk(t), recover = w.open(), { readDeliverable } = observed;
  observed.readDeliverable = async () => ({ status: 'indeterminate', reason: 'not there yet' });
  const waiting = await recover();
  assert.deepEqual(waiting, { ok: true, value: PAID, order: { ok: true, value: { stage: 'payment-evidenced', delivered: false, sellerWritesNone: false, notice: null } } });
  assert.deepEqual(w.openOrders(), ['paid']);
  observed.readDeliverable = readDeliverable;
  assert.deepEqual(await recover(), DELIVERED);
  assert.deepEqual([w.openOrders(), w.checks, w.events('protocol_native_transfer_observed')], [[], 1, 1]);
});
