import { sessionRequestKey } from '../../src/dacs/seller-session-records.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { canonicalize, compositeVerificationAddress, contentHash, deriveRfqAgreement, openRfqSession, sha256Hex } from '@kynesyslabs/dacs';
import { agreementChallengeScope } from '../../src/dacs/agreement-context-consumer.mjs';
import { saveTalkEnd } from '../../src/dacs/rfq-window.mjs';
import { openDatabase, transaction, isUniqueViolation } from './purchase-integrity-database.mjs';

const ports = {
  '../wallet/journal-identity.mjs': 'export const boundJournalId = () => "local", journalHolders = { get: journal => journal };',
  './source-demo-seller-transport.mjs': 'export const sourceDemoSellerTransportConfig = value => value;',
  '@kynesyslabs/dacs/wire': 'export const verifySellerSessionDelegation = async (bytes, scope) => scope.local.verify(scope);',
};
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (!context.parentURL?.endsWith('/protocol-purchases.mjs') || !Object.hasOwn(ports, specifier)) return next(specifier, context);
    const source = (specifier.startsWith('@') ? 'export * from ' + JSON.stringify(next(specifier, context).url) + '; ' : '') + ports[specifier];
    return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
  },
});
const { createProtocolPurchases, createPublicProtocolPurchases, buyerAdoptionOf, approvalRenewalOf } = await import('../../src/dacs/protocol-purchases.mjs');
const { createPurchaseOperations } = await import('../../src/host/purchase-ops.mjs');
const { approvalBinding, purchaseCommitment } = await import('../../src/purchases.mjs');
hook.deregister();
const { mintRangeCapability } = await import('./minted-range-capability.mjs');
export { approvalBinding, purchaseCommitment };

export const start = 1_900_000_000_000, generatedAt = start + 60_000, end = start + 7_200_000, through = end - 1_800_000;
export const jobId = '01M5YKPJG0248H248H248H248H', accountId = 'local';
const wallet = '0x' + 'cd'.repeat(32);
export const payee = '0x' + 'ab'.repeat(32), seller = 'did:demos:agent:' + payee.slice(2), buyer = 'did:demos:agent:' + wallet.slice(2);
const endpoint = 'https://seller.example.test', rail = { railId: 'demos-native:DEM', railVersion: 1 };
export const iso = time => new Date(time).toISOString();
export const digest = value => sha256Hex(canonicalize(value));
export const feeLimits = { feeCeilingOs: null, receiptFeeCeilings: null, buyerMandateCapOs: null };
export const snapshot = row => row.state.protocol.sessionBegin.approvalSnapshot;
const identity = ref => ({ bundleVersion: '1', presentedBy: ref, presentedAt: start, claims: [{ ref }],
  presentation: { kind: 'per-claim', signatures: [{ ref, signature: 'proof' }] } });
const signature = Buffer.alloc(64, 7).toString('base64url');
const listing = {
  dacsVersion: '1', listingId: 'report', listingVersion: 1,
  seller: { identity: identity(seller), displayName: 'Report', publicEndpoint: endpoint },
  offering: { title: 'Report', description: 'Report', category: 'data.test', tags: ['report'],
    deliverable: { kind: 'storage-program', accessModel: 'public', expectedSizeBytes: 1024 } },
  buyerRequirement: { requirementVersion: '1', required: [] },
  pipeline: [{ kind: 'negotiate-rfq', parameters: { maxTurns: 4, timeoutSec: 300, rfqInitiator: 'buyer' } },
    { kind: 'commit-payee-bound-agreement' }, { kind: 'pay-dem', parameters: { rail: rail.railId } }, { kind: 'deliver-storage-program' }],
  pricing: { kind: 'negotiable', bandCenter: { amount: '2.1', currency: 'DEM' }, minPct: 20, maxPct: 10 },
  acceptedRails: [rail], terms: { deadlineSecAfterCommit: 7200 }, validity: { notBefore: start - 1, notAfter: start + 86400000 },
  signature: { algorithm: 'ed25519', signer: seller, value: signature },
};
export const pin = { listingId: 'report', version: 1, contentHash: contentHash(listing) };
export const projection = { jobId, agreementHash: digest('agreed'), price: { amount: '1.9', currency: 'DEM' }, payee, deadline: end + 60_000 };

import { PUBLIC_PROFILE, FIXTURE_PROFILE } from '../../../dacs-seller/test/helpers/wire-authority-fixture.mjs';
export const wireProfile = PUBLIC_PROFILE.revision === 'TP-1' ? PUBLIC_PROFILE : FIXTURE_PROFILE;

function prepare(db, ops, binding, options, jobId) {
  const selected = structuredClone(listing);
  if (options.duration) selected.terms.deadlineSecAfterCommit = options.duration;
  if (options.amount) selected.pricing = { ...selected.pricing, bandCenter: { currency: 'DEM', amount: options.amount }, minPct: 0, maxPct: 0 };
  const listingPin = { ...pin, contentHash: contentHash(selected) };
  if (!options.file) db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run(accountId, 'test', accountId, iso(start));
  // With `talk` (talked-order.mjs) the order has the kind and the party check that the product saves.
  const talked = options.talk?.order(db, jobId);
  const terms = { buyer: { accountId, wallet }, seller: { claim: seller, payee }, preparedAt: iso(start), approvalExpiresAt: iso(end),
    network: 'testnet', rail: rail.railId, domain: { network: 'testnet', rail: rail.railId, chainIdentity: wireProfile.chainIdentity },
    listing: listingPin, protocol: { jobId, wireProfile, sellerAgent: endpoint, sellerTransport: { delegation: true }, ...talked?.terms } };
  const { operation } = ops.createIdempotent({ accountId, kind: 'purchase', status: 'agreement_pending', jobId,
    idempotencyKey: options.jobId ?? 'request', request: {}, terms, termsHash: contentHash(terms), expiresAt: iso(end), state: { protocol: { listing: selected, stage: 'identity', ...talked?.state } } });
  const { id, termsHash } = operation;
  saveTalkEnd({ db, ops, transaction, now: () => start }, id, jobId, end);
  const challengeScope = agreementChallengeScope({ operation, listing: selected, buyer }), contextScopeHash = digest(challengeScope);
  // As the real session saves them: the begun scope names its route, the seller's right lists the routes it opens.
  const granted = { jobId, buyer, seller, listingPin, contextScopeHash, agreementHash: null, expiresAt: end };
  const scope = { ...granted, route: '/dacs/v1/sessions/begin' };
  const sessionDelegation = { payload: { expiresAt: end }, signature };
  const minted = mintRangeCapability({
    listing: selected, listingPin, buyer, seller, jobId, scope: granted, challengeScope,
    delegation: sessionDelegation, makeBuyerBundle: sessionNonce => ({ ...identity(buyer), sessionNonce }),
    endpoint, now: start, requestIdPrefix: 'rfq-buyer',
  });
  const { buyerBundle, ...sessionCommandCapability } = {
    token: minted.token, expiresAt: minted.expiresAt, generation: minted.generation, scope: minted.scope, buyerBundle: minted.buyerBundle,
  };
  const approvalSnapshot = { purchaseId: id, buyer, bindingDigest: digest(binding), holder: binding.holder, termsHash,
    recoveryDigest: digest({ journalId: 'local', buyer, profile: binding.profile, recordDigest: binding.recordDigest, ...binding.local }),
    valuesDigest: digest({ terms, termsHash, feeLimits }), originalDeadline: end, currentDeadline: end, expiresAt: end,
    signedRev: digest(sessionDelegation), approved: null };
  const requestId = 'begin', bodyB64 = Buffer.from(JSON.stringify({ requestId, scope })).toString('base64url');
  const protocol = { ...operation.state.protocol, challengeScope, contextScopeHash,
    sessionBegin: { requestId, scope, challengeScope, approvalSnapshot },
    sellerRequests: { [sessionRequestKey(requestId)]: { bodyB64, sentAt: start } },
    sessionDelegation, buyerBundle, sessionCommandCapability, revision: 3, progressGeneration: 2 };
  ops.transition(id, 'agreement_pending', 'agreement_pending', { state: { protocol }, event: 'session' });
  return id;
}

export function open(file, existing, holder = 'first', fee = null, options = {}) {
  const db = openDatabase(file, { twoSided: options.twoSided ?? true }), store = { transaction, isUniqueViolation };
  const state = { time: options.time ?? generatedAt, generation: 1, verify: () => {}, walletCalls: 0 };
  const now = () => state.time;
  const operations = createPurchaseOperations({ db, store, now, handoffSecret: 'local-'.repeat(7), handoffTtlMs: 180 * 60_000 });
  const ops = { ...operations, appendEvent(id, event, data) {
    if (workerData?.point === 'during') {
      assert.equal(event, 'protocol_agreement_adopted');
      assert.equal(operations.get(accountId, id).terms.agreementHash, projection.agreementHash);
      process.exit(42);
    }
    operations.appendEvent(id, event, data);
    state.afterEvent?.();
  } };
  const binding = { profile: options.talk?.profile ?? 'fixture', recordDigest: digest('record'), local: { endpoint, transportAuthority: 'local' }, holder };
  const id = existing ?? prepare(db, ops, binding, options, options.jobId ?? jobId);
  const read = () => ops.get(accountId, id);
  const approval = {
    readBeginState() { return { current: true }; },
    read() {
      const signedDelegation = read().state.protocol.sessionDelegation;
      return state.closed ?? { current: true, purchaseId: id, buyer, binding, signedDelegation, rev: digest(signedDelegation),
        originalDeadline: end, currentDeadline: end, approvedAt: null, approvedAmountOs: null, terminal: false, withdrawn: false, ...state.answer };
    },
  };
  const sellerTransport = { declaration: { delegation: true }, delegatedCommandsFor: () => ({ endpoint: state.endpoint ?? endpoint, approval }) };
  const journal = { holder, holderState: previous => previous === holder ? 'current' : state.previous ?? 'unproven' };
  const buyerAccess = { assertWallet: () => state.access?.() };
  // The public service with the host for price talks admits a talked order itself. Without `talk` this is the inner service.
  const create = options.talk ? createPublicProtocolPurchases : createProtocolPurchases;
  const protocol = create({ db, ops, store, coordinates: { get: () => null }, now, buyerAccess,
    admission: { binding, currentLocal: () => state }, feeCeilingOs: fee, dacsProtocol: { sellerTransport,
      walletAgreement: { bridgeFor() { state.walletCalls++; throw new Error('unexpected wallet request'); }, journal },
      ...options.talk?.host({ db, ops, journal, now }) } });
  const adoption = buyerAdoptionOf(protocol), operation = { id, accountId };
  const page = { withOperation: (owner, purchase, run) => run(scope => owner === accountId && purchase === id
    && scope.jobId === (options.jobId ?? jobId) && scope.generation === state.generation && scope.operationId === id && scope.accountId === accountId) };
  const project = input => adoption.project(page, operation, input);
  const events = () => ops.history(id).filter(e => e.type === 'protocol_agreement_adopted');
  const replace = row => db.prepare('UPDATE operations SET state = ?, terms = ?, terms_hash = ? WHERE id = ?')
    .run(JSON.stringify(row.state), JSON.stringify(row.terms), row.termsHash, id);
  return { db, ops, state, read, replace, protocol, adoption, project, operation, events, approval, sellerTransport, buyerAccess,
    renew: (challenge, row = read()) => approvalRenewalOf(protocol, row, challenge) };
}

export function database(t, options) {
  const dir = mkdtempSync(join(tmpdir(), 'adopt-')), file = options?.file ?? join(dir, 'purchase.db');
  const first = open(file, undefined, 'first', null, options), { id } = first.operation, connections = [first];
  t.after(() => {
    for (const w of connections) w.db.close();
    rmSync(dir, { recursive: true, force: true });
    for (const w of connections) assert.equal(w.state.walletCalls, 0);
  });
  return { ...first, file, reopen(holder, fee) {
    const next = open(file, id, holder, fee, options?.talk && { talk: options.talk });
    connections.push(next);
    return next;
  } };
}

export async function terminal(w) {
  const party = identityBundle => ({ identityBundle, vetRecordRef: { anchor: { kind: 'storage-program',
    locator: compositeVerificationAddress(jobId, identityBundle.presentedBy) }, signer: seller, contentHash: digest(identityBundle.presentedBy) } });
  const authority = { buyer: party({ ...identity(buyer), sessionNonce: digest('session') }), seller: party(listing.seller.identity),
    verifiedListing: { disposition: 'verified', listing, pin }, selectedRail: rail,
    payoutBindings: [{ railId: rail.railId, phaseIndex: 2, payeeAddress: payee }] };
  const opened = await openRfqSession({ jobId, buyer: authority.buyer, seller: authority.seller, verifiedListing: authority.verifiedListing,
    startedAt: start, buyerNonce: '1'.repeat(64), sellerNonce: '2'.repeat(64) }, () => 'pass');
  assert.equal(opened.decision, 'pass');
  const messageHash = digest('accept'), { price } = projection;
  const session = { ...opened.state, status: 'accepted', turnCount: 1, lastSequence: 2, lastMessageHash: messageHash,
    awaitingSince: start, expectedSender: seller, standingProposal: { rfqProposalVersion: '1', price, sequence: 1, proposer: buyer },
    agreed: { ...price, sequence: 2, messageHash } };
  const draft = deriveRfqAgreement({ ...authority, session, generatedAt });
  const agreement = { ...draft, signatures: [buyer, seller].map(party => ({ party, algorithm: 'ed25519', value: signature })) };
  const agreementHash = contentHash(agreement);
  // The buyer's host of the product marks the job of a price talk this way.
  const job = { priceTalk: true, role: 'buyer', jobId, operationId: w.operation.id, authority, preparedAt: start, topPrice: '2.1', queuedAt: generatedAt,
    lifecycle: { revision: 1, session, finalized: structuredClone(agreement) }, talk: { revision: 1, endsAt: through, closedAt: generatedAt },
    ends: { session: end, approval: end, command: end, delegation: end }, stopped: false };
  const value = { agreement, agreementHash, rfqSession: session, output: {}, contextDelta: {}, phaseSummary: [{ index: 0, kind: 'negotiate-rfq', outcome: 'ok' }], live: true };
  const host = {
    withJob: (id, run) => run(), clock: () => w.state.time, read: () => structuredClone(job),
    authorized: () => true, talkAllowed: () => true, resolve: () => ({ ok: true, value: structuredClone(value) }),
    swap(seen, purchase) {
      if (seen.lifecycle.revision !== job.lifecycle.revision || seen.talk.revision !== job.talk.revision || job.stopped) return false;
      job.talk.purchase = purchase;
      job.talk.revision++;
      return true;
    },
  };
  return { job, value, host, run: (connection = w) => connection.adoption.adopt(host, connection.operation, agreementHash) };
}

if (workerData?.task === 'adoption') {
  const { file, id, point, input } = workerData;
  const w = open(file, id);
  const local = point === 'pointer' ? await terminal(w) : null;
  if (local) {
    // The talk store commits separately. Exit before returning to the purchase transaction.
    const { DatabaseSync } = await import('node:sqlite');
    const talks = new DatabaseSync(file + '.talk');
    talks.exec('CREATE TABLE talk (job TEXT PRIMARY KEY, body TEXT)');
    const swap = local.host.swap;
    local.host.swap = (seen, pointer) => {
      assert.equal(swap(seen, pointer), true);
      talks.prepare('INSERT INTO talk VALUES (?, ?)').run(jobId, JSON.stringify(local.job.talk));
      talks.close();
      process.exit(44);
    };
  }
  w.state.verify = async () => {
    if (point === 'before') process.exit(41);
    if (point === 'race') {
      parentPort.postMessage('ready');
      await once(parentPort, 'message');
    }
  };
  const result = local ? await local.run() : await w.project(input);
  if (point === 'after' && result.ok) process.exit(43);
  parentPort.postMessage(result);
  w.db.close();
}
