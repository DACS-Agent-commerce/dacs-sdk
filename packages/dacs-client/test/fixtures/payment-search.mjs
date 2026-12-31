import { JOB, setPurchaseAdmission } from '../helpers/wire-client-fixture.mjs';
import { fileURLToPath } from 'node:url';
import { contentHash } from '@kynesyslabs/dacs';
import { savePaymentApproval } from '../helpers/payment-approval.mjs';
import { payOrder } from '../helpers/pay-order.mjs';
import { withTransaction } from '../../src/dacs/transfer-record.mjs';
import { bindFixture } from './tp1-authority-reader.mjs';

const child = process.argv[1] === fileURLToPath(import.meta.url);
const { openDatabase } = await import('../helpers/purchase-integrity-database.mjs');
const { createProvenUnpaid, NO_PAYMENT_REQUEST } = await import('../../src/dacs/unpaid-closing.mjs');
const { transferClaimsKey } = await import('../../src/wallet/devnet-native-transport.mjs');
const { createOperationStore } = await import('../helpers/purchase-integrity-operations.mjs');
const { bindHostStop } = await import('../../src/host-stop.mjs');
const { buildNativeTransferPayload } = await import('../../src/dacs/wallet-transactions.mjs');
const { OFFLINE_AGREEMENT_PROFILE } = await import('../../src/dacs/protocol-purchases.mjs');
const { SELLER_SR2_PUBLIC_PROJECTION } = await import('../../src/dacs/seller-sr2-agreement-consumer.mjs');
const { NATIVE_AGREEMENT_PAYMENT } = await import('../../src/dacs/native-agreement-payment-consumer.mjs');
const client = await import('../../src/index.mjs');

export const txHash = 'ab'.repeat(32), blockNumber = 22, at = Date.UTC(2035, 0, 1) + 456;
const accountId = 'TEST-owner', payer = '0x' + '11'.repeat(32), payee = '0x' + '22'.repeat(32);
const listingHash = 'cc'.repeat(32), amountOs = '1000000000', network = 'testnet', rail = 'demos-native:DEM';
const mode = 'public-chain-read', iso = time => new Date(time).toISOString();
const protocolTerms = { profile: OFFLINE_AGREEMENT_PROFILE, nativePayment: NATIVE_AGREEMENT_PAYMENT, sellerAgreementProjection: SELLER_SR2_PUBLIC_PROJECTION };

export async function searchWorld({ file = ':memory:', status = 'payment_handoff', native = true, paired = true, cut } = {}) {
  setPurchaseAdmission('testnet-tp1');
  const db = openDatabase(file, { twoSided: paired }), store = client.createSqlitePurchaseStore(), { binding, currentLocal } = await bindFixture();
  const w = { db, now: at, reads: 0, requests: 0, journal: 0, stopped: false, timestamp: at, includedAt: at };
  const now = () => w.now, stopped = () => w.stopped;
  const ops = createOperationStore({ db, handoffSecret: 'TEST-search-'.repeat(3), now });
  const coordinates = client.createCoordinateStore({ db, now });
  const existing = db.prepare('SELECT id FROM operations').get();
  const identity = binding.profile.chainIdentity;
  const terms = { buyer: { accountId, wallet: payer }, seller: { payee, claim: 'did:demos:agent:' + payee.slice(2) }, price: { amountOs }, network, rail,
    listing: { listingId: 'TEST-listing', version: 1, contentHash: listingHash }, domain: { network, rail, mode, chainIdentity: identity },
    protocol: { jobId: JOB, wireProfile: binding.profile, ...(native ? protocolTerms : {}) } };
  if (!existing) db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run(accountId, 'TEST', accountId, iso(at));
  const state = { protocol: { ...(status === 'awaiting_approval' ? { paymentRequest: NO_PAYMENT_REQUEST } : {}),
    stage: 'seller-committed', revision: 5, progressGeneration: 3 } };
  terms.approvalExpiresAt = iso(at + 60000);
  if (!existing && paired) payOrder(db, accountId).seed(terms, state, at);
  const operationId = existing?.id ?? ops.createIdempotent({ accountId, kind: 'purchase', request: {}, idempotencyKey: 'TEST-order',
    status, jobId: JOB, terms, termsHash: contentHash(terms), expiresAt: terms.approvalExpiresAt, state }).operation.id;
  const payload = buildNativeTransferPayload({ from: payer, to: payee, amountOs, nonce: 7, timestamp: at, encoding: 'os-string' });
  if (!existing && ['approved', 'payment_handoff'].includes(status)) savePaymentApproval(db, ops.get(accountId, operationId), at);
  if (!existing && status === 'payment_handoff') {
    const { payloadHash } = coordinates.save({ operationId, kind: 'dem-transfer', network, from: payer, nonceFence: 6, expectedNonce: 7, target: payee, amountOs, payload });
    ops.record(operationId, 'payment_handoff', { payloadHash, nonceFence: 6, expectedNonce: 7 });
  }
  const owner = { operationId, accountId }, link = { operationId, token: ops.handoffTokenFor(operationId) };
  const get = () => ops.get(accountId, operationId), coords = () => coordinates.get(operationId), history = () => ops.history(operationId);
  const rows = () => JSON.stringify(['operations', 'operation_events', 'write_coordinates', 'wallet_nonce_consumptions', 'approvals']
    .map(name => db.prepare('SELECT * FROM ' + name + ' ORDER BY rowid').all()));
  const protocol = bindHostStop({ available: true, assertBuyerAccess() { if (w.closed) throw w.closed; },
    readIssued: () => true,
    async readIssuedPaymentForHandoff(operation, { expectedHash } = {}) {
      w.journal++;
      if (expectedHash === undefined) w.onJournal?.();
      if (w.empty || operation.id !== operationId || (expectedHash !== undefined && expectedHash !== txHash)) return { status: 'none' };
      return { status: 'issued', hash: txHash, signedTransaction: { hash: txHash, content: payload.content } };
    },
    async recheck(operation) { w.requests++; return operation; },
  }, stopped);
  const body = hash => ({ status: 'confirmed', hash, blockNumber,
    content: { ...payload.content, from_ed25519_address: payer, nonce: '7', timestamp: String(w.timestamp) } });
  const chain = { network, pinnedIdentity: identity, evidenceMode: mode,
    async getTransactionFees() { throw new Error('unexpected fee read'); },
    async networkIdentity() { w.reads++; return { identity, mode }; },
    async observeTransfer(hash) {
      w.reads++;
      return withTransaction({ status: 'included', execution: 'executed', nonce: 7, txHash: hash,
        payer, payee, amountOs, blockNumber, ...(w.includedAt === undefined ? {} : { includedAt: w.includedAt }) }, body(hash));
    },
    async getTransaction(hash) {
      w.reads++;
      await w.onBody?.();
      return body(hash);
    },
  };
  const provenUnpaid = createProvenUnpaid({ db, now, journal: { entriesSync: () => [] }, claimsKey: address => transferClaimsKey(terms.domain, address) });
  const service = client.createPurchaseService({ db, paymentInclusionMarginMs: 180_000, purchaseChecks: { provenUnpaid, finalResultFrom: 'not-active' }, admission: { binding, currentLocal }, stopped, now, chain, protocol, config: {}, coordinates, ops, store,
    purposes: { APPROVE_PURCHASE: 'TEST-approve' }, feeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS });
  if (cut) {
    const exec = db.exec.bind(db), report = coordinates.reportHash;
    coordinates.reportHash = (...args) => {
      const result = report(...args);
      if (cut === 'pointer') process.kill(process.pid, 'SIGKILL');
      return result;
    };
    db.exec = sql => {
      exec(sql);
      if (sql !== 'COMMIT') return;
      const step = { broadcast_reported: coords().observation ? 'observed' : 'reported',
        payment_uncertain: 'rejected', settled_verified: 'settled' }[get().status];
      if (cut === 'repair' && get().state.protocol.stage === 'payment-observed') process.kill(process.pid, 'SIGKILL');
      if (step === cut) process.kill(process.pid, 'SIGKILL');
    };
  }
  const look = () => service.protocolRecheck(owner);
  return Object.assign(w, { ops, coordinates, service, owner, link, get, coords, history, rows, look });
}

if (child) {
  const [, , file, cut] = process.argv;
  const w = await searchWorld({ file, cut });
  if (cut === 'rejected' || cut === 'observed') w.timestamp = at + 1;
  if (cut === 'rejected') w.includedAt = at - 1000;
  if (cut === 'observed') w.includedAt = undefined;
  await w.look();
  if (cut === 'uncertain') process.kill(process.pid, 'SIGKILL');
  w.db.close();
}
