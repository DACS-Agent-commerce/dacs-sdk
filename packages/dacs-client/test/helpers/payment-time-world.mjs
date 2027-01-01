// Real file store and purchase service, with a local listing, chain answers and a counted challenge.
import { contentHash, generateCanonicalJobId, sha256Hex } from '@kynesyslabs/dacs';
import { TESTNET_PROFILE_TP1, TP1_APPROVED_IDENTITY_RECORD, TP1_BASE_REVISION, TP1_PROFILE_ID, TP1_PROFILE_REVISION } from '@kynesyslabs/dacs/wire';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { timedHost } from './pay-order.mjs';
import { savePaymentApproval } from './payment-approval.mjs';
import { installPurchaseAdmissionHook, loadAdmissionDouble } from './purchase-admission-hook.mjs';

installPurchaseAdmissionHook();
const { setPurchaseAdmission } = await loadAdmissionDouble();
const { createProvenUnpaid } = await import('../../src/dacs/unpaid-closing.mjs');
const { createPurchaseService } = await import('../../src/purchases.mjs');
const { OFFLINE_AGREEMENT_MODE, OFFLINE_AGREEMENT_PROFILE, requirePaymentTime } = await import('../../src/dacs/protocol-purchases.mjs');
const { AGREEMENT_CONTEXT_SOURCE } = await import('../../src/dacs/agreement-context-consumer.mjs');
const { NATIVE_AGREEMENT_PAYMENT } = await import('../../src/dacs/native-agreement-payment-consumer.mjs');
const { SELLER_SR2_PUBLIC_PROJECTION } = await import('../../src/dacs/seller-sr2-agreement-consumer.mjs');
const { createCoordinateStore } = await import('../../src/dacs/wallet-transactions.mjs');
const { createOperationStore } = await import('./purchase-integrity-operations.mjs');
const { openDatabase, transaction, isUniqueViolation } = await import('./purchase-integrity-database.mjs');

export const START = 2_000_000_000_000, WINDOW = 900_000;
const accountId = 'TEST-buyer', wallet = '0x' + 'a'.repeat(64), payee = '0x' + 'b'.repeat(64), hash = 'c'.repeat(64);
const wireProfile = Object.freeze({ modules: TESTNET_PROFILE_TP1.tuple, recordWrites: 'before-agreement/v1', id: TP1_PROFILE_ID, revision: TP1_PROFILE_REVISION, base: TP1_BASE_REVISION,
  chainIdentity: hash, pinVersion: TP1_APPROVED_IDENTITY_RECORD.pinVersion });
const price = { amount: '1', amountOs: '1000000000' }, seller = 'TEST-seller', listingId = 'TEST-listing';
const iso = ms => new Date(ms).toISOString();

export function connect(file, time, paired = false, profile = wireProfile) {
  setPurchaseAdmission('testnet-tp1');
  const db = openDatabase(file, { twoSided: paired });
  const w = { db, file, time, asks: 0, consumed: 0, reads: 0 }, now = () => w.time;
  const ops = createOperationStore({ db, handoffSecret: 'TEST-'.repeat(8), now }), coordinates = createCoordinateStore({ db, now });
  const chain = { network: 'testnet', pinnedIdentity: profile.chainIdentity, networkIdentity: async () => ({ identity: profile.chainIdentity, mode: 'public-chain-read' }),
    getAddressBalance: async () => 10n ** 15n, getTransactionFees: async () => 1n, getAddressNonce: async () => 1 };
  const verifier = { verify: async () => ({ transactable: true, anchor: { kind: 'storage-program', locator: listingId }, checks: [],
    contentHash: hash, price, payee, evidence: { chainMode: 'public-chain-read' }, listing: { seller: {} } }) };
  const protocol = { available: true, supportsMode: () => true, assertSellerAdmission() {},
    prepareTerms: () => ({ terms: { profile: 'TEST-profile' }, state: { stage: 'identity', attempts: [] } }),
    withNativePaymentLane: (_op, work) => work(), recheckCommitment() {},
    assertSellerReceiptReservation(op) { if (op.status === 'approved') requirePaymentTime(op, now()); },
    nativePaymentTermsCancelled: async () => { await w.beforeSave?.(); return false; },
    readNativePaymentLane(_op, _key, left) { w.reads++; w.left = left; return {}; } };
  const challenges = {
    issue() {
      w.asks++;
      db.prepare('INSERT INTO challenges (id,nonce,purpose,binding,message,issued_at,expires_at) VALUES (?,?,?,?,?,?,?)')
        .run('TEST-id', 'TEST-id', 'approve-purchase', '{}', 'TEST', iso(now()), iso(now() + WINDOW));
      return { challengeId: 'TEST-id' };
    },
    verifyAndConsume({ challengeId, consumedBy }) {
      w.consumed++;
      db.prepare('UPDATE challenges SET consumed_at=?, consumed_by=? WHERE id=?').run(iso(now()), consumedBy, challengeId);
      return { address: wallet, challengeId };
    },
  };
  const config = { publicOrigin: 'https://portal.invalid', demAmountEncoding: 'os-string',
    purchaseLimits: { maxUnpaidPerAccount: 1, maxUnpaidPerWallet: 1, maxStartsPerHour: 10 } };
  const purchaseChecks = { provenUnpaid: createProvenUnpaid({ db, journal: { entriesSync: () => w.entries ? w.entries() : [] }, claimsKey: () => 'TEST-claims', now }) };
  const host = paired && timedHost({ db, transaction, accountId, provenUnpaid: purchaseChecks.provenUnpaid, identity: profile.chainIdentity });
  if (host) {
    Object.assign(protocol, host.methods);
    Object.assign(purchaseChecks, host.checks);
  }
  const serviceFor = options => createPurchaseService({ db, ops, coordinates, chain, now, verifier, protocol, challenges, config, purchaseChecks,
    accounts: { listWallets: () => [{ address: wallet }] }, store: { transaction, isUniqueViolation }, purposes: { APPROVE_PURCHASE: 'approve-purchase' },
    feeCeilingOs: '50000000000', ...options });
  const service = serviceFor({ paymentInclusionMarginMs: 180_000 });
  const auth = operationId => ({ operationId, token: ops.handoffTokenFor(operationId) });
  const row = () => ops.get(accountId, w.request.operationId);
  const open = (status, until, key = 'TEST-first') => {
    const expiresAt = iso(until), jobId = generateCanonicalJobId(), terms = { network: 'testnet', rail: 'demos-native:DEM', approvalExpiresAt: expiresAt,
      buyer: { accountId, wallet }, seller: { claim: seller, payee }, price, listing: { listingId, version: 1, contentHash: hash },
      domain: { network: 'testnet', rail: 'demos-native:DEM', mode: 'public-chain-read', chainIdentity: profile.chainIdentity },
      protocol: { jobId, wireProfile: profile, profile: OFFLINE_AGREEMENT_PROFILE, agreementContext: AGREEMENT_CONTEXT_SOURCE, nativePayment: NATIVE_AGREEMENT_PAYMENT, sellerAgreementProjection: SELLER_SR2_PUBLIC_PROJECTION } };
    const debit = { type: 'balance', operation: 'remove', account: wallet, amount: 1 };
    const content = { from: wallet, transaction_fee: { network_fee: 1, rpc_fee: 1, additional_fee: 0 }, gcr_edits: [debit, debit] };
    const createHash = sha256Hex(JSON.stringify(content));
    const agreement = { hash, artifact: { terms: { deadline: until } }, signedProjection: { hash: createHash, content }, anchorReceipt: { transactionRef: { value: createHash } } };
    const state = { protocol: { stage: 'seller-committed', paymentRequest: 'no payment request yet', commitment: { contentHash: hash }, agreement } };
    if (host) {
      terms.seller.claim = 'did:demos:agent:' + payee.slice(2);
      host.seed(terms, state, now());
      // The released profile names no modules; its orders keep it, so that they continue after a restart.
      if (!profile.modules) terms.protocol.wireProfile = profile;
    }
    const { operation } = ops.createIdempotent({ accountId, kind: 'purchase', idempotencyKey: key, request: {}, status, terms, termsHash: contentHash(terms), expiresAt, state, jobId });
    if (status === 'approved') savePaymentApproval(db, operation, now());
    return auth(operation.id);
  };
  const next = () => service.prepare({ accountId, listingId, version: 1, seller, idempotencyKey: 'TEST-next', walletAddress: wallet, protocol: OFFLINE_AGREEMENT_MODE });
  const offer = () => service.prepareHandoff(w.request);
  return Object.assign(w, { ops, service, serviceFor, purchaseChecks, auth, accountId, wallet, row, open, next, offer,
    close: () => service.closeBeforePayment(w.request), status: () => service.status(accountId, w.request.operationId).operation.status,
    events: () => ops.history(w.request.operationId), count: () => db.prepare('SELECT count(*) n FROM write_coordinates').get().n });
}

export function world(t, status = 'approved', until = START + 3_600_000, paired = false, profile) {
  const directory = mkdtempSync(join(tmpdir(), 'payment-time-'));
  const w = connect(join(directory, 'store.sqlite'), START, paired, profile);
  t.after(() => { w.db.close(); rmSync(directory, { recursive: true, force: true }); setPurchaseAdmission('held'); });
  w.db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run(accountId, 'TEST', accountId, iso(START));
  w.request = w.open(status, until);
  return w;
}
