import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { timedHost } from './pay-order.mjs';
import { savePaymentApproval } from './payment-approval.mjs';
import { sealedSessionAnswer, sessionRequestKey } from '../../src/dacs/seller-session-records.mjs';
import { createProvenUnpaid } from '../../src/dacs/unpaid-closing.mjs';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { canonicalize, contentHash, generateCanonicalJobId, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS, TP1_APPROVED_IDENTITY_RECORD, TP1_BASE_REVISION, TP1_PROFILE_ID, TP1_PROFILE_REVISION } from '@kynesyslabs/dacs/wire';
import { openDatabase, createOperationStore, transaction, isUniqueViolation } from './composed-purchase-store.mjs';
import { createCoordinateStore } from '../../src/dacs/wallet-transactions.mjs';
import { memoryAnchorJournal } from './dacs-storage-anchor-wallet-fixture.mjs';
import { openDurableWalletJournal } from '../../src/wallet/durable-journal.mjs';
import { createDevnetAgreementTransport } from '../../src/wallet/devnet-native-transport.mjs';
import { readOnlyBoundary } from './read-only-boundary.mjs';
import { scriptedNode } from './completed-purchase-node.mjs';
import { rc35NetworkInfo } from '../../../../test/helpers/rc35-node-answer.mjs';
import { journalHolders, registerDurableJournal, registerWalletBinding } from '../../src/wallet/journal-identity.mjs';
import { readers, createProtocolPurchases, OFFLINE_AGREEMENT_PROFILE, requirePaymentTime } from './restart-readers.mjs';
import { claimForAddress } from '../../src/signatures.mjs';

const hook = registerHooks({ resolve(name, context, next) {
  if (name === './dacs/protocol-purchases.mjs' && context.parentURL.endsWith('/src/purchases.mjs')) {
    return { shortCircuit: true, url: new URL('./restart-readers.mjs', import.meta.url).href };
  }
  return next(name, context);
} });
const { createPurchaseService } = await import('../../src/purchases.mjs');
hook.deregister();

const digest = value => sha256Hex(canonicalize(value));
const wallet = '0x' + 'a'.repeat(64), buyer = claimForAddress(wallet), payee = '0x' + 'b'.repeat(64);
const accountId = 'local', network = 'testnet', rail = 'demos-native:DEM';
const { chainIdentity } = TP1_APPROVED_IDENTITY_RECORD;
const wireProfile = Object.freeze({ id: TP1_PROFILE_ID, revision: TP1_PROFILE_REVISION, base: TP1_BASE_REVISION,
  chainIdentity, pinVersion: TP1_APPROVED_IDENTITY_RECORD.pinVersion });
const price = { amountOs: '1000000000' }, feeCeilingOs = '5000000000';
const feeLimits = { feeCeilingOs, receiptFeeCeilings: null, buyerMandateCapOs: null };
const local = { endpoint: 'https://test.invalid/', transportAuthority: 'test' };
const base = { profile: 'fixture', recordDigest: chainIdentity };
const inMemoryJournals = new WeakMap();
function restartJournal(path, instance = 'second') {
  if (typeof path === 'string') {
    const file = path + '.journal';
    return openDurableWalletJournal({ path: file, mode: existsSync(file) ? 'open' : 'create' });
  }
  // The in-memory schedule shares its database across simulated restarts.
  const store = inMemoryJournals.get(path) ?? memoryAnchorJournal();
  inMemoryJournals.set(path, store);
  const journal = { ...store, journalId: 'same', instance, entriesSync: store.snapshot, entries: async () => store.snapshot() };
  registerDurableJournal(journal, { maxKeyBytes: 500, walletEntries: (direct, scoped) =>
    store.snapshot().filter(([key]) => key.startsWith(direct) || key.startsWith(scoped)) });
  return journal;
}
// The buyer's node source for the question right before a two-sided payment: a scripted node on the approved chain that names the forks and
// the build of the real 1.0.0-rc.35.
function rc35Source(journal, now) {
  const context = { network, endpoint: local.endpoint, transportAuthority: local.transportAuthority, connectionId: journal.instance };
  const node = scriptedNode({ now });
  node.intercept = ({ body }) => (body?.params[0].message === 'getNetworkInfo'
    ? Response.json({ result: 200, response: rc35NetworkInfo({ currentHeight: node.blockHeight() }), require_reply: false, extra: null }) : null);
  return createDevnetAgreementTransport({ boundary: readOnlyBoundary, journal, now, fetchImpl: node.fetch,
    expected: { network, chainIdentity, pinVersion: TP1_APPROVED_IDENTITY_RECORD.pinVersion, ...local },
    transportOwner: { getContext: () => ({ ...context }), acquireConnectionFence: async () => ({ context: { ...context }, release() {} }) } });
}
export const agreement = () => {
  const remove = { type: 'balance', operation: 'remove', account: wallet, amount: '1' };
  const content = { from: wallet, gcr_edits: [remove, remove], transaction_fee: { network_fee: '1', rpc_fee: '1', additional_fee: '1' } };
  const hash = sha256Hex(JSON.stringify(content));
  return { hash: chainIdentity, signedProjection: { hash, content }, anchorReceipt: { transactionRef: { value: hash } } };
};

export function outstanding() {
  const request = { path: DACS_SELLER_SESSION_PATHS.commands, attemptId: 'once', lastClass: 'unknown', attempts: 1 };
  const entry = { route: DACS_SELLER_HTTP_PATHS.commitments, stage: 'pending' };
  return { sellerRequests: { 'session:one': request }, delegatedCommandHandoffs: { one: entry } };
}

export function world(path, options = {}) {
  const db = typeof path === 'string' ? openDatabase(path, { twoSided: options.twoSided === true }) : path, now = () => Date.now() + (options.start ?? 0) + (options.elapsed ?? 0);
  const ops = createOperationStore({ db, handoffSecret: 'fixture-'.repeat(6), now });
  const coordinates = createCoordinateStore({ db, now });
  const journal = options.journal ?? restartJournal(path, options.instance);
  const holder = journalHolders.get(journal)?.holder ?? { instance: journal.instance, file: 'same', pid: process.pid };
  const binding = { ...base, local: { ...local, connectionId: journal.instance } };
  const fail = name => { if (options.fail === name) throw new Error(name); };
  registerWalletBinding(binding, journal, buyer);
  if (!options.journal) journalHolders.set(journal, { ...journalHolders.get(journal), holder, holderState(saved) {
    fail('holder');
    if (!options.detect) return options.holder ?? 'unproven';
    try { process.kill(saved.pid, 0); return 'refused'; }
    catch (error) { if (error.code === 'ESRCH') return 'ended'; throw error; }
  } });
  const store = { transaction, isUniqueViolation };
  const counted = { reads: 0, commitment: 0, signs: 0, sends: 0, handoffs: 0 };
  const shared = { db, now, store, feeCeilingOs, ops: { ...ops,
    history(id) { fail('history'); return ops.history(id); },
    transition(...args) {
      const row = ops.transition(...args);
      options.afterWrite?.(args[3]?.event ?? args[2]);
      return row;
    } }, coordinates: { ...coordinates, get(id) { fail('coordinates'); return coordinates.get(id); } } };
  const protocol = createProtocolPurchases({ ...shared, admission: { binding }, buyerAccess: { assertWallet() { fail('access'); } },
    dacsProtocol: { walletAgreement: { journal, ...(options.rc35Node && { sourceCapability: rc35Source(journal, now) }), bridgeFor() { throw new Error('unexpected write'); } },
      ...(options.relay && { signedLane() { throw new Error('unexpected relay read'); }, closePayment() { throw new Error('unexpected close'); } }) } });
  readers.set(protocol, {
    provenUnpaid: createProvenUnpaid({ db, journal, now, claimsKey: () => 'TEST-claims' }),
    async observe() {
      counted.reads++;
      fail('agreement');
      await options.duringRead?.();
      if (options.unknown) return { status: 'indeterminate' };
      return { status: 'native-read-visible', receipt: { contentHash: chainIdentity, transactionRef: { value: 'e'.repeat(64) } } };
    },
    async commitment() {
      counted.commitment++;
      fail('seller');
      return { status: 'verified', contentHash: chainIdentity };
    },
  });
  Object.assign(protocol, { available: true, withNativePaymentLane: (row, run) => run(),
    recheckCommitment(row) { if (row.status === 'approved') requirePaymentTime(row, now()); },
    assertSellerReceiptReservation() {}, async nativePaymentTermsCancelled() { await options.beforePayment?.(); return false; } });
  const host = options.twoSided && timedHost({ db, transaction, accountId, identity: chainIdentity,
    provenUnpaid: readers.get(protocol).provenUnpaid });
  if (host) Object.assign(protocol, host.methods);
  const chain = { network, pinnedIdentity: chainIdentity, networkIdentity: () => ({ identity: chainIdentity }),
    getAddressNonce: () => 10, getTransactionFees: () => 1n };
  const verifier = { verify: () => ({ transactable: true, contentHash: chainIdentity, payee, price, evidence: { chainMode: 'fixture' } }) };
  const service = createPurchaseService({ ...shared, protocol, chain, verifier, paymentInclusionMarginMs: Object.hasOwn(options, 'paymentInclusionMarginMs') ? options.paymentInclusionMarginMs : 180_000, config: { demAmountEncoding: 'os-string' },
    purchaseChecks: host ? host.checks : options.purchaseChecksFor?.(protocol),
    logger: options.logger, purposes: { APPROVE_PURCHASE: 'approve-purchase' } }, options.diagnostic);
  function seed(step = 'sign', format = 'separate-start/v1', idempotencyKey = 'one') {
    db.prepare('INSERT OR IGNORE INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run(accountId, 'local', accountId, new Date().toISOString());
    const end = now() + 3600000, expiresAt = new Date(end).toISOString();
    const jobId = options.jobId ?? generateCanonicalJobId();
    const terms = { network, rail, domain: { network, rail, mode: 'public-chain-read', chainIdentity }, approvalExpiresAt: expiresAt,
      protocol: { jobId, wireProfile, profile: OFFLINE_AGREEMENT_PROFILE, nativePayment: 'native-dem-once-after-public-agreement-and-fixture-commitment',
        sellerAgreementProjection: 'public-signed-create', ...(format && { approvalFormat: format }) },
      listing: { listingId: 'fixture', version: 1, contentHash: chainIdentity }, buyer: { wallet }, seller: { payee, claim: 'seller' }, price };
    const admission = { protocol: {} };
    if (host) {
      terms.buyer.accountId = accountId;
      terms.seller.claim = 'did:demos:agent:' + payee.slice(2);
      host.seed(terms, admission, now());
    }
    const termsHash = contentHash(terms);
    const prepared = step === 'prepared' || step === 'requested';
    const { operation, handoffToken, created } = ops.createIdempotent({ accountId, kind: 'purchase', request: {}, idempotencyKey,
      ...(prepared && { state: { protocol: { stage: 'identity', paymentRequest: 'no payment request yet', attempts: [] } } }),
      status: 'agreement_pending', terms, termsHash, expiresAt, jobId });
    if (created && step === 'requested') ops.record(operation.id, 'protocol_seller_session_begin_requested', {});
    if (!created || prepared) return { accountId, operationId: operation.id, token: handoffToken };
    const id = operation.id, snapshot = { purchaseId: id, buyer, bindingDigest: digest(binding), holder,
      valuesDigest: digest({ terms, termsHash, feeLimits }), recoveryDigest: digest({ journalId: journal.journalId, buyer, ...base, ...local }),
      originalDeadline: end, currentDeadline: end, expiresAt: end, approved: null, signedRev: null };
    const p = { ...admission.protocol, paymentRequest: 'no payment request yet', stage: 'agreement-signing', revision: 1, sessionBegin: { scope: { buyer, expiresAt: end }, approvalSnapshot: snapshot },
      planned: { plan: { agreementHash: chainIdentity }, agreementMessage: 'fixture', draft: { terms: { payoutBindings: [{ payeeAddress: payee }], price, deadline: end } } } };
    const save = (event, status = 'agreement_pending') => ops.transition(id, 'agreement_pending', status, { state: { protocol: p }, event });
    save('protocol_agreement_planned');
    if (step !== 'sign') {
      p.walletAnchor = { receiptContentHash: chainIdentity };
      p.walletAnchorClaimed = true;
      save('protocol_wallet_anchor_claimed');
    }
    if (['seller', 'payment'].includes(step)) {
      p.agreement = { ...agreement(), artifact: { terms: { deadline: end } } };
      p.stage = 'agreement-anchored';
      if (step === 'seller') Object.assign(p, outstanding());
      save('protocol_step');
    }
    if (step === 'payment') {
      const deadline = now() + (options.paymentDeadlineMs ?? 600000);
      p.sessionBegin.scope.expiresAt = p.sessionBegin.approvalSnapshot.expiresAt = deadline;
      p.agreement.artifact.terms.deadline = deadline;
      const requestId = 'begin', key = sessionRequestKey(requestId), path = DACS_SELLER_SESSION_PATHS.begin;
      p.sessionBegin.requestId = requestId;
      const text = canonicalize({ requestId, scope: p.sessionBegin.scope }), bodyHash = sha256Hex(text);
      const answer = sealedSessionAnswer(key, path, bodyHash, { status: 200, headers: { 'x-dacs-session-answer': 'fixture' }, bodyB64: 'e30' });
      p.sellerRequests = { [key]: { path, bodyHash, bodyB64: Buffer.from(text).toString('base64url'), attempts: 1, lastClass: 'result', answer } };
      p.stage = 'seller-committed';
      p.commitment = { contentHash: chainIdentity };
      save('approved', 'approved');
      savePaymentApproval(db, operation, now());
    }
    return { accountId, operationId: id, token: handoffToken };
  }
  const status = request => service.status(accountId, request.operationId, request.token);
  const pay = async request => {
    const result = await service.prepareHandoff(request);
    if (result.payload) counted.handoffs++;
    return Boolean(result.payload);
  };
  return { db, seed, ops, coordinates, service, protocol, counted, pay, status, close() { if (!options.journal) journal.close?.(); db.close(); } };
}

export function approvedPayment(t, { twoSided = false, paymentInclusionMarginMs, paymentDeadlineMs = 3600_000 } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'TEST-payment-window-'));
  const journal = openDurableWalletJournal({ path: join(directory, 'wallet.sqlite'), mode: 'create' });
  const clock = { twoSided, rc35Node: twoSided, paymentInclusionMarginMs, paymentDeadlineMs, journal };
  const w = world(join(directory, 'buyer.sqlite'), clock);
  t.after(() => { w.close(); journal.close(); rmSync(directory, { recursive: true, force: true }); });
  const request = w.seed('payment', null);
  return { w, request, clock };
}
