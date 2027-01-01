import { partyCheck, twoSidedProfile } from './two-sided-order.mjs';
import { inTransaction } from './sqlite-engine-floor.mjs';
import { DatabaseSync } from 'node:sqlite';
import { OperationError } from '../../src/client-errors.mjs';
import { ageLimits, canonicalize, challengeDigest, contentHash, expectedEvaluations, generateCanonicalJobId,
  identityBundleHash, readAgeSetting, requirementHash, sha256Hex } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD, TP1_BASE_REVISION, TP1_PROFILE_ID } from '@kynesyslabs/dacs/wire';
import { expectParticipant, admitParticipant, stillAdmitted } from '@kynesyslabs/dacs/ingress/v1';
import { BASE_REQUIREMENT, requiredStanding } from '../../../../dist/credentials/requirement.js';

import { installPurchaseAdmissionHook, loadAdmissionDouble } from './purchase-admission-hook.mjs';

installPurchaseAdmissionHook();

const { setPurchaseAdmission } = await loadAdmissionDouble();
setPurchaseAdmission('testnet-tp1');
const { TWO_SIDED_PURCHASE_SCHEMA: PURCHASE_STATE_SCHEMA } = await import('../../src/purchase-state-schema.mjs');
const { createPurchaseOperations } = await import('../../src/host/purchase-ops.mjs');
const { OWN_LIST_TABLE, createOwnListStore } = await import('../../src/host/own-list-store.mjs');
const { createSqlitePurchaseStore } = await import('../../src/seams/purchase-store-not-wired.mjs');
const { createCoordinateStore } = await import('../../src/dacs/wallet-transactions.mjs');
const { OFFLINE_AGREEMENT_MODE, OFFLINE_AGREEMENT_PROFILE } = await import('../../src/dacs/protocol-purchases.mjs');
const { NATIVE_AGREEMENT_PAYMENT } = await import('../../src/dacs/native-agreement-payment-consumer.mjs');
const { SELLER_SR2_PUBLIC_PROJECTION } = await import('../../src/dacs/seller-sr2-agreement-consumer.mjs');
export const api = await import('../../src/purchases.mjs');
const { composePurchaseChecks } = await import('../../src/host/purchase-checks.mjs');
const { buildUnsignedIdentityBundle, attachIdentityPresentation } = await import('../../src/dacs/listing.mjs');
const { checkpoint } = await import('./payment-proof-world.mjs');
export const at = Date.parse('2035-01-01');
const iso = time => new Date(time).toISOString();
const identity = TP1_APPROVED_IDENTITY_RECORD.chainIdentity;
const wireProfile = Object.freeze(twoSidedProfile(TP1_APPROVED_IDENTITY_RECORD));
const accountId = 'owner';
const price = { amount: '1', amountOs: '1000000000' };
const domain = { network: 'testnet', rail: 'demos-native:DEM', chainIdentity: identity, mode: 'public-chain-read' };
const fail = code => { throw new OperationError(code, code); };

// Save the challenge, the seller's signed reply and the credential read under the same job.
function saveAnswer(db, operation, parties, read) {
  const { jobId, requirement, requirementHash: digest } = operation.terms.protocol;
  const session = { job: jobId, parties: { buyer: parties.buyer.claim, seller: parties.seller.claim } };
  const expected = expectedEvaluations(session, { buyerAboutSeller: requirement, sellerAboutBuyer: BASE_REQUIREMENT });
  if (!expected.ok) throw new Error(expected.refusal);
  const nonce = sha256Hex(jobId);
  const question = { for: expected.evaluations.buyerAboutSeller, nonce, until: at + 30000 };
  const draft = buildUnsignedIdentityBundle({ address: parties.seller.address, presentedAt: at - 3000, sessionNonce: nonce,
    claims: (read?.credentials ?? []).map(({ claim }) => ({ ref: claim })) });
  const bundle = attachIdentityPresentation(draft, parties.seller.signHex(draft.message));
  const answer = JSON.stringify(bundle);
  db.prepare(`INSERT INTO identity_challenges
    (nonce, operation_id, position, request, digest, challenge, state, answer_hash, answer, issued_at, answered_at, finished_at)
    VALUES (?, ?, 1, ?, ?, ?, 'accepted', ?, ?, ?, ?, ?)`).run(nonce, operation.id, jobId, challengeDigest(question),
      canonicalize(question), sha256Hex(answer), answer, iso(at - 4000), iso(at - 3000), iso(at - 2000));
  const saved = { judgedAt: at - 1000, notGiven: [], ...read, jobId, bundleHash: identityBundleHash(bundle),
    credentials: (read?.credentials ?? []).map(entry => ({ ...entry, readFor: jobId })) };
  db.prepare('INSERT INTO credential_reads VALUES (?, ?, ?, ?, ?)').run(jobId, saved.bundleHash, digest, saved.judgedAt, JSON.stringify(saved));
}

// With `released`, a single order has the exact form phase 0 saved: five profile fields, no row about the other side and no request mark.
export function world(t, path = ':memory:', { single = false, reopen = false, released = false, parties } = {}) {
  const wallet = parties?.buyer.address ?? '0x' + 'a'.repeat(64);
  const payee = parties?.seller.address ?? '0x' + 'b'.repeat(64);
  const party = 'did:demos:agent:' + payee.slice(2);
  const content = { from: wallet, transaction_fee: { network_fee: '1', rpc_fee: '0', additional_fee: '0' },
    gcr_edits: ['1', '2'].map(amount => ({ type: 'balance', account: wallet, operation: 'remove', amount })) };
  const hash = sha256Hex(JSON.stringify(content));
  const agreement = { hash, signedProjection: { hash, content }, anchorReceipt: { transactionRef: { value: hash } } };
  const ask = jobId => ({ jobId, party, role: 'seller' });
  const db = new DatabaseSync(path);
  t?.after(() => db.close());
  db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON');
  const list = createOwnListStore({ db, accountId });
  if (!reopen) {
    db.exec(PURCHASE_STATE_SCHEMA);
    db.exec(OWN_LIST_TABLE);
    for (const id of [accountId, 'second']) db.prepare('INSERT INTO accounts(id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run(id, 'test', id, iso(at));
    list.add(party, at);
  }
  const pin = list.read(accountId)?.[0]?.pin;
  const store = createSqlitePurchaseStore(), w = { db, list, store, party, wallet, time: at, calls: [], challenges: [], proof: true, nonce: 5 };
  const now = () => w.time;
  const ops = createPurchaseOperations({ db, store, handoffSecret: 'test-only-'.repeat(5), handoffTtlMs: 86400000, now });
  const coordinates = createCoordinateStore({ db, now });
  const get = () => ops.get(accountId, w.request.operationId);
  const seen = name => w.calls.push([name, inTransaction(db)]);
  const chain = { network: domain.network, pinnedIdentity: identity, evidenceMode: domain.mode,
    networkIdentity: () => ({ identity, mode: domain.mode }), getTransactionFees: () => 1n, getAddressNonce: () => w.nonce, getAddressBalance: () => 10n ** 15n };
  const savedChecks = parties && !single && composePurchaseChecks({
    db, store, ops, accountId, now, chain, currentProfile: wireProfile, networkName: 'testnet',
    finalResultFrom: 101, claimsKey: address => 'scope-' + address, credentialAges: () => undefined,
  }).purchaseChecks;
  const checks = {
    proofStart: () => checkpoint(100), provePayment: () => null,
    provenUnpaid(row) {
      seen('proof');
      if (w.proof === 'throw') throw new Error('unreadable journal');
      return w.proof && !coordinates.get(row.id);
    },
    admission(row) {
      seen('list');
      w.duringRead?.();
      if (w.admission) return { status: w.admission };
      const entries = list.read(row.accountId);
      if (!entries) return { status: 'unknown' };
      const result = stillAdmitted(row.state.protocol.versionAdmission, entries, pin, ask(row.terms.protocol.jobId));
      return { status: result.ok ? 'ok' : 'ended' };
    },
    requiredCredentials(row, time) {
      seen('credentials');
      w.judged = time;
      if (savedChecks) return savedChecks.requiredCredentials(row, time);
      return requiredStanding(w.requirement ?? BASE_REQUIREMENT, w.read ?? null, time);
    },
    walletFactsSync() { seen('journal'); return { signed: 'none', claim: 'none' }; },
    closeUnpaid({ id, why, wallet: facts, holds }) {
      seen(why);
      const row = get();
      if (w.decline || facts.signed !== 'none' || !holds() || coordinates.get(id)) return { closed: false };
      ops.transition(id, row.status, 'cancelled', { state: { protocol: { ...row.state.protocol, why } } });
      return { closed: true };
    },
    closingText: state => state?.why && 'Nothing was paid.',
  };
  const releasedFields = { id: TP1_PROFILE_ID, base: TP1_BASE_REVISION, revision: 'TP-1', chainIdentity: identity, pinVersion: TP1_APPROVED_IDENTITY_RECORD.pinVersion };
  const protocolTerms = { profile: OFFLINE_AGREEMENT_PROFILE, wireProfile: released ? releasedFields : wireProfile, nativePayment: NATIVE_AGREEMENT_PAYMENT, sellerAgreementProjection: SELLER_SR2_PUBLIC_PROJECTION,
    ...(!single && partyCheck) };
  function termsForCheck() {
    if (!savedChecks) return protocolTerms;
    const requirement = w.requirement ?? BASE_REQUIREMENT;
    return { ...protocolTerms, requirement, requirementHash: requirementHash(requirement), credentialLimits: ageLimits(readAgeSetting().value) };
  }
  const protocol = {
    available: true, supportsMode: mode => mode === OFFLINE_AGREEMENT_MODE,
    prepareTerms() {
      const expected = expectParticipant(list.read(accountId), pin, ask(generateCanonicalJobId()));
      if (!expected.ok) fail('admission_refused');
      return { terms: termsForCheck(), state: { stage: 'identity', attempts: [] } };
    },
    recheckCommitment() {}, assertSellerReceiptReservation() { seen('receipt'); },
    withNativePaymentLane: (_, work) => work(), nativePaymentTermsCancelled: () => false,
    recheck: row => row, nativePaymentClaimed: () => false,
    cancelNativePayment: () => ({ cancelled: w.cancelled === true }), nativePaymentRefused: () => w.refused,
    readIssuedPaymentForHandoff: (operation, { expectedHash } = {}) => (w.issuedPayment ? w.issuedPayment(operation, expectedHash) : { status: 'unknown' }),
    vetStep() {},
    usePaymentClock(clock) { w.clock = clock; },
    async refreshCredentials() { seen('refresh'); await w.refresh?.(); return true; },
    async twoSidedStep(row, save) {
      let refusal;
      const challenge = store.transaction(db, () => {
        seen('step');
        if (w.vetRefusal) fail(w.vetRefusal);
        if (!checks.provenUnpaid(row)) fail('payment_state_unknown');
        const { status } = checks.admission(row);
        if (status === 'unknown') fail('admission_unknown');
        const required = checks.requiredCredentials(row, w.clock());
        if (status === 'ended' || required === 'ended') {
          refusal = status === 'ended' ? 'admission-ended' : 'credential-ended';
          checks.closeUnpaid({ id: row.id, why: refusal, wallet: checks.walletFactsSync(), holds: () => true });
          return null;
        }
        if (required !== 'current') fail('credential_state_unknown');
        w.beforeIssue?.();
        return save();
      });
      if (refusal) fail(refusal);
      return challenge;
    },
  };
  const verifier = { async verify() {
    await w.verify?.();
    return { transactable: true, checks: [], price, contentHash: identity, payee, evidence: { chainMode: domain.mode }, listing: { seller: {} }, anchor: { kind: 'storage-program', locator: 'test' } };
  } };
  function challenge(id) {
    db.prepare('INSERT INTO challenges(id,nonce,purpose,binding,message,issued_at,expires_at) VALUES (?,?,?,?,?,?,?)').run(id, id, 'test', '{}', 'test', iso(at), iso(at + 60000));
    return id;
  }
  const options = { db, ops, store, coordinates, chain, verifier, protocol, paymentInclusionMarginMs: 180_000, purchaseChecks: checks, now, feeCeilingOs: '100000000000',
    purposes: { APPROVE_PURCHASE: 'test' }, accounts: { listWallets: () => [{ address: wallet }] },
    challenges: { issue(input) { seen('issue'); w.challenges.push(input); return challenge('challenge-' + w.challenges.length); },
      verifyAndConsume: ({ challengeId }) => ({ challengeId, address: wallet }) },
    config: { demAmountEncoding: 'os-string', publicOrigin: 'https://portal.invalid', purchaseLimits: { maxUnpaidPerAccount: 1, maxUnpaidPerWallet: 1, maxStartsPerHour: 5 } } };
  const service = api.createPurchaseService(options);
  const requestFor = id => ({ operationId: id, token: ops.handoffTokenFor(id), address: wallet, accountId });
  function seed(status = 'approved', { anchor, end = at + 1800000, key = generateCanonicalJobId() } = {}) {
    const jobId = generateCanonicalJobId();
    const expected = expectParticipant(list.read(accountId), pin, ask(jobId));
    const versionAdmission = admitParticipant(expected.value, ask(jobId), at).value;
    const terms = { approvalExpiresAt: iso(end), network: domain.network, rail: domain.rail, domain, buyer: { accountId, wallet }, seller: { payee, claim: party },
      protocol: { ...termsForCheck(), jobId }, price, listing: { listingId: 'item', version: 1, contentHash: identity } };
    const state = { protocol: { ...(!released && { versionAdmission, paymentRequest: 'no payment request yet' }), ...(savedChecks && { listing: { buyerRequirement: BASE_REQUIREMENT } }), stage: 'seller-committed', session: 'settle-pending',
      attempts: [], walletAnchor: anchor, agreement: { ...agreement, artifact: { terms: { deadline: end } } }, commitment: { contentHash: hash, signer: party } } };
    const { operation } = ops.createIdempotent({ accountId, kind: 'purchase', idempotencyKey: key, request: {}, status, terms, termsHash: contentHash(terms), jobId, state, expiresAt: iso(end) });
    if (savedChecks) saveAnswer(db, operation, parties, w.read);
    if (status === 'approved') db.prepare('INSERT INTO approvals VALUES (?,?,?,?,?,?,?)').run(key, operation.id, challenge(key), wallet, identity, 'test', iso(at));
    w.request = requestFor(operation.id);
    return operation;
  }
  const prepare = overrides => service.prepare({ accountId, listingId: 'item', seller: party, version: 1, idempotencyKey: 'next', protocol: OFFLINE_AGREEMENT_MODE, ...overrides });
  return Object.assign(w, { ops, get, service, seed, options, checks, chain, protocol, coordinates, prepare, requestFor, remove: () => list.remove(party),
    issue: () => service.issueApprovalChallenge(w.request), handout: () => w.service.prepareHandoff(w.request), status: () => service.status(accountId, w.request.operationId),
    portal: () => service.portalEvidence(w.request.operationId, w.request.token), cancel: () => w.service.cancel(w.request) });
}

export const handoutReads = [
  'provenUnpaid', 'admission', 'requiredCredentials', 'walletFactsSync', 'closeUnpaid', 'closingText',
  'receipt', 'savedReceipt', 'getAddressNonce', 'nativePaymentTermsCancelled', 'unresolvedForSender', 'walletConsumedSenderNonce',
];

export function refusalFor(port) {
  if (port === 'admission') return ['admission_unknown', api.OWN_LIST_UNREADABLE];
  if (port === 'requiredCredentials') return ['credential_state_unknown', api.CREDENTIAL_TIME_UNKNOWN];
  return ['payment_state_unknown', api.PURCHASE_HELD];
}

export function interruptRead(w, port, answer) {
  const receipt = port === 'receipt' || port === 'savedReceipt';
  const name = receipt ? 'assertSellerReceiptReservation' : port;
  const host = [w.checks, w.protocol, w.chain, w.coordinates].find(candidate => typeof candidate[name] === 'function');
  const read = host[name];
  if (['walletFactsSync', 'closeUnpaid', 'closingText'].includes(port)) w.admission = 'ended';
  const asyncRead = ['getAddressNonce', 'nativePaymentTermsCancelled', 'nativePaymentClaimed', 'nativePaymentRefused'].includes(port);
  host[name] = (...args) => {
    if (receipt && (port === 'savedReceipt') !== inTransaction(w.db)) return read(...args);
    w.interrupted = true;
    if (answer === 'unreadable') return { status: 'unreadable' };
    if (answer === 'throw') throw new Error('unreadable');
    if (answer === 'reject') return Promise.reject(new Error('unreadable'));
    if (answer === 'late') {
      const result = read(...args);
      if (!asyncRead) return Promise.resolve(result);
      return new Promise((resolve, reject) => {
        // The real chain reader bounds its own RPC even when the caller awaits it directly.
        const timer = port === 'getAddressNonce' ? setTimeout(() => reject(new Error('nonce read timed out')), 40) : null;
        w.finish = () => { clearTimeout(timer); resolve(result); };
      });
    }
    if (answer === 'after write') {
      read(...args);
      throw new Error('unreadable');
    }
    return answer;
  };
  if (asyncRead) w.service = api.createPurchaseService({ ...w.options, chainReadTimeoutMs: 20 });
}
