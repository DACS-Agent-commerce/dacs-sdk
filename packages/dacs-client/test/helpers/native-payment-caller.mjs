// The paid purchase the native payment-evidence caller re-reads: a real protocol
// service over a durable purchase store, with one retained payment CREATE, one
// verified delivery and one retained seller answer. The caller's own Agreement
// readback is supplied by the test cache so each case reaches only the payment
// evidence read under test.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contentHash, paymentEvidenceAddress } from '@kynesyslabs/dacs';
import { createDevnetNativeCommitmentCapability, DEVNET_NATIVE_COMMITMENT_MARKER } from '../../src/devnet-demo/commitment-consumer.mjs';
import { NATIVE_AGREEMENT_PAYMENT } from '../../src/dacs/native-agreement-payment-consumer.mjs';
import { NATIVE_PAYMENT_EVIDENCE } from '../../src/dacs/native-payment-evidence-consumer.mjs';
import { createProtocolPurchases } from '../../src/dacs/protocol-purchases.mjs';
import { deliverableAddress, fixedPriceAgreementLogicalAddress } from '../../src/dacs/purchase-protocol.mjs';
import { SELLER_SR2_PUBLIC_PROJECTION } from '../../src/dacs/seller-sr2-agreement-consumer.mjs';
import { createSourceDemoSellerTransport } from '../../src/dacs/source-demo-seller-transport.mjs';
import { openDatabase, transaction, isUniqueViolation } from './purchase-integrity-database.mjs';
import { createOperationStore } from './purchase-integrity-operations.mjs';
import { readOnlyBoundary } from './read-only-boundary.mjs';

const AUTHORITY = 'TEST-RUN-native-payment-caller';

/**
 * Builds a settled, delivered purchase whose retained payment projection is
 * `paymentProjection`, and returns the protocol service, its operation store and
 * the operation. `asked` counts every seller capability the caller reaches, so a
 * test can prove no second payment is offered.
 */
export function designateCaller(t, { node, consumer, agreement, sellerWriter, paymentProjection, tx, observedAt }) {
  const directory = mkdtempSync(join(tmpdir(), 'native-payment-caller-'));
  const db = openDatabase(join(directory, 'state.sqlite'));
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
  const ops = createOperationStore({ db, handoffSecret: 'TEST-native-payment-caller-secret-000001' });
  db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run('TEST-buyer', 'TEST', 'TEST-buyer', new Date().toISOString());
  const seller = sellerWriter.claim, jobId = agreement.jobId;
  const payout = agreement.terms.payoutBindings[0], evidenceAddress = paymentEvidenceAddress(jobId, payout.railId, payout.phaseIndex);
  const agreementAddress = fixedPriceAgreementLogicalAddress(jobId), agreementHash = contentHash(agreement);
  const agreementReceipt = { receiptVersion: '1', substrate: 'TEST', finalityProfile: 'TEST', logicalAddress: agreementAddress,
    contentHash: agreementHash, nativeAddress: 'stor-agreement', transactionRef: { kind: 'demos-storage-program', value: 'a'.repeat(64) },
    writer: seller, nonce: '1', state: 'finalized', observationDisposition: 'established', observedAt,
    blockRef: { id: 'b'.repeat(64), height: '1', timestamp: observedAt }, evidence: { kind: 'demos-bft-write-proof-v1', value: 'TEST' } };
  const chainReadback = { [evidenceAddress]: structuredClone(paymentProjection), [deliverableAddress(jobId)]: { TEST: 'retained deliverable' } };
  const asked = { sessionSigner: 0, sessionPolicy: 0, endpointProof: 0 };
  const sellerTransport = createSourceDemoSellerTransport({ authority: 'TEST-caller',
    sessionSignerFor: () => { asked.sessionSigner += 1; return {}; }, sessionPolicyFor: () => { asked.sessionPolicy += 1; return {}; },
    endpointProofFor: () => { asked.endpointProof += 1; return {}; }, effectBoundary: readOnlyBoundary });
  const commitment = createDevnetNativeCommitmentCapability({ authority: AUTHORITY,
    anchor: { authority: AUTHORITY, readRetained() { throw new Error('TEST not used'); }, verifyReceipt() { throw new Error('TEST not used'); } } });
  const terms = { buyer: { wallet: `0x${'b'.repeat(64)}` }, seller: { payee: seller, claim: seller },
    price: { amountOs: '2500000000' }, listing: { listingId: 'TEST-caller', version: 1, contentHash: '1'.repeat(64) },
    network: 'testnet', rail: payout.railId, domain: { mode: 'public-chain-read', chainIdentity: node.sourceCapability.pins.chainIdentity },
    protocol: { transportBinding: node.sourceCapability.transportBinding, jobId, profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1',
      sellerAgent: 'https://seller.invalid', sellerCommitment: DEVNET_NATIVE_COMMITMENT_MARKER, sellerAgreementProjection: SELLER_SR2_PUBLIC_PROJECTION,
      nativePayment: NATIVE_AGREEMENT_PAYMENT, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE, sellerTransport: sellerTransport.declaration } };
  const protocol = { stage: 'delivered', signatures: { agreement: 'TEST-signature' },
    planned: { plan: { agreementHash }, anchorAddress: agreementAddress }, listing: { listingId: 'TEST-caller', listingVersion: 1 },
    agreement: { artifact: agreement, hash: agreementHash, ref: { anchor: { locator: agreementAddress } }, anchorReceipt: agreementReceipt, signedProjection: { hash: 'a'.repeat(64) } },
    delivery: { status: 'delivered', deliverableRef: { anchor: { kind: 'storage-program', locator: deliverableAddress(jobId) }, contentHash: 'd'.repeat(64) },
      payloadHash: 'd'.repeat(64), evidenceHash: 'e'.repeat(64), fulfilmentId: 'TEST', report: { settlementId: 'TEST-settlement' }, anchorReceipt: { TEST: 'receipt' } },
    nativeEvidence: { status: 'verified' },
    paymentEvidence: { ref: { anchor: { kind: 'storage-program', locator: evidenceAddress }, contentHash: 'c'.repeat(64) }, anchorReceipt: { TEST: 'payment-receipt' },
      txHash: tx.txHash, blockNumber: tx.blockNumber },
    sellerAnswer: { status: 'delivered', delivery: { status: 'delivered' }, signedProjection: structuredClone(paymentProjection) },
    sessionDelegation: { payload: { expiresAt: observedAt + 3_600_000 } }, commitment: { committedAt: observedAt - 1000 }, chainReadback };
  const operation = ops.createIdempotent({ accountId: 'TEST-buyer', kind: 'purchase', idempotencyKey: 'TEST-native-payment-caller', request: {},
    status: 'settled_verified', terms, termsHash: 'f'.repeat(64), state: { protocol }, expiresAt: new Date(observedAt + 3_600_000).toISOString() }).operation;
  const readbackCache = { read: async () => ({ disposition: 'present',
    native: { receipt: agreementReceipt, nativeAddress: agreementReceipt.nativeAddress, txRef: { writeTxHash: agreementReceipt.transactionRef.value } } }) };
  const service = createProtocolPurchases({ db, ops, coordinates: { unresolvedForSender: () => [] },
    dacsProtocol: { walletAgreement: { sourceCapability: node.sourceCapability, rpcUrl: node.sourceCapability.pins.endpoint,
      journal: { get: async () => null, put: async () => { throw new Error('TEST read-only journal'); }, entries: async () => [], withWalletLock: (_key, work) => work() },
      bridgeFor: () => ({}) }, nativeSellerCommitment: commitment, nativeAgreementPayment: node.sourceCapability,
      nativePaymentEvidence: consumer, sellerTransport }, readbackCache, listingVerifier: { verify: async () => { throw new Error('TEST no Listing read'); } },
    service: { kind: 'fixed-text' }, store: { transaction, isUniqueViolation }, buyerAccess: { assertWallet() {} }, feeCeilingOs: '50000000000',
    chain: { getTransactionFees: async () => 1n }, receiptFeeCeilings: { payFeeCeilingOs: '1000', anchorFeeCeilingOs: '2000' }, buyerMandateCapOs: '100000000000' });
  return { service, ops, operation, asked };
}
