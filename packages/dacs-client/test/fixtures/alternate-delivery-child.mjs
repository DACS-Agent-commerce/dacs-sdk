// Opens a file-backed purchase store in a second process, runs readAlternateDeliveryRecords
// once against verified stand-in records, and kills itself with SIGKILL after the commit.
import { DatabaseSync } from 'node:sqlite';
import { paymentEvidenceAddress, sha256Hex } from '@kynesyslabs/dacs';
import { deliverableAddress, deliveryEvidenceAddress } from '../../src/dacs/purchase-protocol.mjs';
import { createPurchaseOperations } from '../../src/host/purchase-ops.mjs';
import { createSqlitePurchaseStore } from '../../src/index.mjs';
import { readAlternateDeliveryRecords } from '../../src/dacs/alternate-payment.mjs';

const args = JSON.parse(process.argv[2]);
const db = new DatabaseSync(args.dbPath);
db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
const store = createSqlitePurchaseStore();
const ops = createPurchaseOperations({ db, store, handoffSecret: 'TEST-'.repeat(8), handoffTtlMs: 86_400_000, now: () => args.now });
const operation = ops.get(args.accountId, args.operationId);

await readAlternateDeliveryRecords({
  db,
  ops,
  transaction: store.transaction,
  operation,
  alternate: operation.state.alternatePayment,
  sourceCapability: { pins: { network: args.network, chainIdentity: args.chainId } },
  nativeEvidence: {
    readEvidence: async () => ({
      disposition: 'present',
      artifact: { jobId: args.jobId, paymentTxRefs: [{ kind: 'demos', txHash: args.txHash, blockNumber: 9 }] },
      ref: { anchor: { kind: 'storage-program', locator: args.evidenceAddress }, contentHash: sha256Hex('TEST-pay-ev') },
      receipt: { writer: args.seller, logicalAddress: args.evidenceAddress, blockRef: { height: '9', timestamp: args.now } },
    }),
  },
  nativeDemDelivery: { source: 'TEST-delivery' },
  chainReadback: { source: 'TEST-chain-readback' },
  anchors: {},
  sellerFor: () => ({
    submitPayment: async () => ({
      status: 'payment-evidenced',
      jobId: args.jobId,
      settlementId: args.settlementId,
      evidenceAddress: args.evidenceAddress,
      signedProjection: { hash: sha256Hex('TEST-pay-ev-create'), content: { from: 'TEST-seller' } },
      delivery: { status: 'delivered', logicalAddress: deliverableAddress(args.jobId), contentHash: args.deliverableHash, evidenceHash: args.evidenceHash, fulfilmentId: 'TEST-fulfil-1' },
    }),
  }),
  buyerClaim: () => args.buyer,
  verifyAgreement: async () => {},
  agreementTerms: () => ({ rail: args.rail, paymentPhaseIndex: args.phase }),
  paymentEvidenceAddress,
  nativeEvidenceSource: 'TEST-native-evidence',
  readDemDeliveryReady: async () => ({
    disposition: 'present',
    delivery: {
      status: 'delivered',
      fulfilmentId: 'TEST-fulfil-1',
      deliverableRef: { anchor: { kind: 'storage-program', locator: deliverableAddress(args.jobId) }, contentHash: args.deliverableHash },
      anchorReceipt: { writer: args.seller, contentHash: args.deliverableHash },
      evidenceRef: { anchor: { kind: 'storage-program', locator: deliveryEvidenceAddress(args.jobId) }, contentHash: args.evidenceHash },
      evidenceReceipt: { writer: args.seller, contentHash: args.evidenceHash },
      evidenceHash: args.evidenceHash,
      payloadHash: args.deliverableHash,
      deliveredAt: args.now,
      substrate: 'source-native-one-node-delivery',
      report: { jobId: args.jobId, settlementId: args.settlementId, body: 'TEST-goods' },
    },
  }),
  signedCreateFor: () => undefined,
  plainJson: (v) => JSON.parse(JSON.stringify(v)),
});
process.kill(process.pid, 'SIGKILL');
