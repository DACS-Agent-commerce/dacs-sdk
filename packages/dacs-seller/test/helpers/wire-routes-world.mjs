// The seller handler on its own wire journal with a counting stand-in agent, and the buyer that signs for it.
import { mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import DatabaseSync from 'better-sqlite3';
import { canonicalize, compositeVerificationAddress, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_DOMAINS, DACS_SELLER_HTTP_HEADER, DACS_SELLER_HTTP_PATHS, WireError, admitWireArtifact, inspectWireOperation, openWireRequestJournal } from '@kynesyslabs/dacs/wire';
import { fixtureIdentityBundle, fixtureListing } from '../fixtures/listings.mjs';
import { exchange } from './d5-http-fixture.mjs';
import { proposalForInput } from './proposal-admission-fixture.mjs';
import { NOW, buyer, seller, testWallet } from './protocol-fixture.mjs';
import { TEST_CONNECTION, authorityReader } from './wire-authority-fixture.mjs';
import { FIXTURE_ENDPOINT, wireBuyer } from './wire-buyer.mjs';
import { agreementInput, listingPin } from '../../src/dacs/purchase-protocol.mjs';
import { SellerAgentError, transportOutcome } from '../../src/dacs/seller-agent.mjs';
import { createOrdinaryCompletionPort, createSellerHttpHandler } from '../../src/dacs/seller-http.mjs';
import { createPurchaseCapacity } from '../../src/dacs/seller-purchase-capacity.mjs';
import { createReservationCoordinator } from '../../src/dacs/seller-reservation-accounting.mjs';
import { wireContinuationFixture, receiptReader } from './wire-continuation-fixture.mjs';
import { readOnlyRoleOf, testEffectBoundary } from './agent-signing.mjs';
import { createWireContext } from '../../src/dacs/seller-wire-requests.mjs';
import { createSellerTransportStore as createUnboundStore, sellerStoreInternals } from '../../src/dacs/seller-transport-auth.mjs';
import { createHostReadiness } from '../../src/readiness.mjs';
import { createDiscoveryPublisher } from '../../src/discovery-document.mjs';
import { createPublicRoutes } from '../../src/public-routes.mjs';

/** The host's readiness causes, each of which `w.hold(cause, true)` makes hold. */
export const READINESS_CAUSES = Object.freeze(['draining', 'kill_present', 'journal_unavailable', 'kit_admission_cleanup_pending', 'kit_journal_accounting_mismatch',
  'kit_capacity_drain', 'deployment_record_ending', 'kit_operation_guard_off']);

export const PATHS = DACS_SELLER_HTTP_PATHS;
export const CONTINUING = [PATHS.payments, PATHS.bundleRequest, PATHS.bundleCountersignature];
/** The status a signed route answers a valid request with: a bundle route refuses by name (the seller signs no completed bundle), the others succeed. */
export const answeredStatus = (path) => ([PATHS.bundleRequest, PATHS.bundleCountersignature].includes(path) ? 503 : 200);
export const BUYER = { claim: buyer.claim, sign: buyer.signBytes };
export const SELLER = { claim: seller.claim, sign: seller.signBytes };
export const session = testWallet(3);
export const SESSION = { claim: session.claim, sign: session.signBytes };
export const LISTING = fixtureListing(seller, { now: NOW });
export const PIN = listingPin(LISTING);
export const CLAIM_PREFIX = 'did:demos:agent:';
export const MAX_RESPONSE_BYTES = 512 * 1024;
export const MAX_BODY_BYTES = 64 * 1024;
export const MAX_HEADER_CHARS = 4096;
export const MAX_REQUEST_LIFETIME_MS = 60_000;
export const MAX_SIGNED_LIFETIME_MS = 30_000;
export const SKEW_MS = 30_000;
export const DAY_MS = 86_400_000;
export const REQUEST_NONCE_BYTE = 0x6e;
export const JOURNAL_LEASE_MS = 300_000;

export const derive = (label) => sha256Hex(`wire-signed-routes:${label}`);
export const jobFor = (label) => `0${derive(`job-${label}`).slice(0, 25).toUpperCase()}`;
export const publicKeyHex = (wallet) => wallet.claim.slice(CLAIM_PREFIX.length);
let nonceCounter = 0;
export const nextNonce = () => Buffer.alloc(24, (REQUEST_NONCE_BYTE + ++nonceCounter) % 256).toString('base64url');
export const vetRef = (jobId, party) => ({ anchor: { kind: 'storage-program', locator: compositeVerificationAddress(jobId, party.claim) }, contentHash: derive(`vet:${jobId}:${party.claim}`), signer: seller.claim });
export const MUTATING = /^\s*(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|BEGIN)/i;

/** A valid proposals body for `jobId`, with the Agreement hash and deadline its draft names. */
export async function proposalFor(jobId, generatedAt = NOW) {
  const base = agreementInput({ jobId, listing: LISTING, buyerBundle: fixtureIdentityBundle(buyer, NOW), generatedAt });
  const input = { ...base, buyer: { ...base.buyer, vetRecordRef: vetRef(jobId, buyer) }, seller: { ...base.seller, vetRecordRef: vetRef(jobId, seller) } };
  const body = await proposalForInput(input);
  return { body, agreementHash: body.transportIdentity.agreementHash, deadline: body.proposal.plan.draft.terms.deadline };
}
export const identityBody = (jobId, agreementHash) => ({ transportIdentity: { jobId, buyer: buyer.claim, seller: seller.claim, agreementHash } });

/** The statements the store's database ran while `work` ran. */
export async function statementsDuring(work) {
  const { prepare, exec } = DatabaseSync.prototype;
  const seen = [];
  DatabaseSync.prototype.prepare = function recordPrepare(sql) { seen.push(sql); return prepare.call(this, sql); };
  DatabaseSync.prototype.exec = function recordExec(sql) { seen.push(sql); return exec.call(this, sql); };
  try { await work(); } finally { Object.assign(DatabaseSync.prototype, { prepare, exec }); }
  return seen;
}

/** A counting stand-in for the seller agent: it retains each proposal's draft, as the real agent's session does. */
export function stubAgent() {
  const drafts = new Map();
  const agent = {
    claim: seller.claim, listingPin: PIN, retains: false, credit: () => {}, onWork: () => {}, answer: undefined, fenced: undefined,
    calls: { proposals: 0, commits: 0, signatureCommits: 0, states: 0, reconciled: 0, payments: 0 },
    transportAgreementOf: (jobId) => structuredClone(drafts.get(jobId) ?? null),
    retainsProposalWork: (jobId) => agent.retains && drafts.has(jobId),
    retainsUnfinishedWork: () => false,
    retainsCommitmentWork: (jobId) => agent.retains && drafts.has(jobId),
    revalidateCompletedAnswer: async () => {},
    retainsPaymentClaim: () => agent.retains, retainsPaymentWork: () => agent.retains,
    assertSettlementCredit: (jobId) => agent.credit(jobId),
    receiveProposal: async (body, { transport } = {}) => {
      agent.calls.proposals++;
      agent.onWork('proposal', body);
      transport?.check();
      drafts.set(body.transportIdentity.jobId, body.proposal.plan.draft);
      // As the real agent does, an answer may be settled inside the job fence (`fenced`) before the route returns.
      if (agent.fenced !== undefined) await transport.settle({ status: 200, value: agent.fenced });
      return agent.answer ? agent.answer() : { disposition: 'complete', contribution: { signed: true } };
    },
    commit: async (body) => { agent.calls.commits++; agent.onWork('commit', body); return agent.answer ? agent.answer() : { status: 'committed', jobId: body.jobId }; },
    commitOnSignature: async (body) => { agent.calls.signatureCommits++; return { status: 'committed', jobId: body.jobId }; },
    readCommitment: async ({ jobId }) => { agent.onWork('commit-read'); return { status: 'committed', jobId }; },
    continuationEvidenceOf: () => null,
    agreementState: (identity) => { agent.calls.states++; return { proposal: null, contribution: null, jobId: identity.jobId }; },
    submitPayment: async () => { agent.calls.payments++; agent.onWork('payment'); return { status: 'payment-evidenced', delivery: { status: 'delivered' } }; },
    reconcileTransport: async ({ request, transport }) => {
      agent.calls.reconciled++;
      transport.claim();
      if ([PATHS.bundleRequest, PATHS.bundleCountersignature].includes(request.path)) {
        await transport.settle({ disposition: 'no-effect', status: 503, value: { error: 'bundle_finalization_unavailable', message: 'TEST the seller signs no completed bundle' }, settle: true, retry: false, noEffect: true });
        return;
      }
      await transport.settle({ disposition: 'present', status: 200, value: request.path === PATHS.proposals ? { disposition: 'complete', contribution: { signed: true } } : { status: 'committed', jobId: request.jobId }, settle: true });
    },
  };
  return agent;
}

/** One seller: a transport store, a bound profile, the wire journal and the handler, with a buyer that signs for it. */
// With `allocatedStages`, the wire context reads the purchase capacity, so a stage of a purchase with a live allocation and a settled
// successful context is retained work (`allocated`), as on the host. `records` are the store's readers of the seller's own records. `keyed(built)` gives the wire's `signer` its seller key object.
export async function world(t, { maxJobs, maxRecords, maxNoncesPerBuyerPerWindow, readAuthority = authorityReader(), fixture = null, leaseMs = JOURNAL_LEASE_MS, commitOnSignature = true, existingDirectory = null,
  allocatedStages = false, keyed = (built) => built, readPaymentState, wireOperationView, records = {}, readOnly = false } = {}) {
  const pin = fixture ? listingPin(fixture.listing) : PIN;
  // A world over an existing directory reopens its store and journal; whoever made the directory removes it.
  const directory = existingDirectory ?? await mkdtemp(join(tmpdir(), 'TEST-wire-routes-'));
  if (existingDirectory === null) t.after(() => rm(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'transport'), { mode: 0o700, recursive: true });
  const storePath = join(directory, 'transport', 'transport.sqlite');
  const state = { time: NOW, ready: true, connection: { ...TEST_CONNECTION }, authorityReads: 0, withdrawAtRead: null, lapseAtRead: null, lapseMs: MAX_SIGNED_LIFETIME_MS + 1, elapsedMs: 0, readsAtReserve: 0, journals: [], session: null };
  // The wire measures the time an admission takes with `performance.now`: the test moves it forward by `elapsedMs`.
  const monotonicNow = performance.now.bind(performance);
  mock.method(performance, 'now', () => monotonicNow() + state.elapsedMs);
  t.after(() => mock.restoreAll());
  const clock = () => state.time;
  const connection = () => ({ ...state.connection });
  // The host's readiness over one provider per cause: `state.ready = false` holds `draining`, and `hold(cause, value)` sets any cause.
  const held = Object.fromEntries(READINESS_CAUSES.map((cause) => [cause, false]));
  const readiness = createHostReadiness(Object.fromEntries(READINESS_CAUSES.map((cause) => [cause, () => held[cause] || (cause === 'draining' && !state.ready)])));
  const hold = (cause, value) => { assert.ok(READINESS_CAUSES.includes(cause), `TEST unknown readiness cause ${cause}`); held[cause] = value; };
  // `signing.before`, when set, runs once before the next signature, with its bytes.
  const signing = { calls: 0, failures: 0, before: null };
  const sellerSigner = { claim: seller.claim, sign: (bytes) => {
    signing.calls++;
    const before = signing.before;
    signing.before = null;
    before?.(bytes);
    if (signing.failures > 0) { signing.failures--; throw new Error('TEST signer failure'); }
    return seller.signBytes(bytes);
  } };
  // The seller key's roles over the counting signer: read answers and refusals reach it through the read-only role.
  const { signer: sellerRoles } = keyed({ signer: { ...sellerSigner, readOnlyAnswerSigner: readOnlyRoleOf(sellerSigner) } });
  const reader = (scope) => {
    state.authorityReads++;
    if (state.withdrawAtRead === state.authorityReads) throw new WireError('tp1_participant_refused', 503, undefined, new Error('TEST authority withdrawn'));
    if (state.lapseAtRead === state.authorityReads) state.elapsedMs += state.lapseMs;
    return readAuthority(scope);
  };
  const buyerWire = await wireBuyer({ buyer: BUYER, seller: SELLER, listingPin: pin, clock, connection, readAuthority: reader,
    readCommitmentReceipt: receiptReader(), publicEndpoint: fixture?.listing.seller.publicEndpoint,
    evidenceFor: async (path, id) => fixture && [...CONTINUING, PATHS.bundleBuyerCopy].includes(path) ? {
      commitment: Buffer.from(fixture.agent().continuationEvidenceOf(id).commitmentText),
      agreement: Buffer.from(fixture.agent().continuationEvidenceOf(id).agreementText), signedListing: Buffer.from(JSON.stringify(fixture.listing)),
    } : {} });
  // The effect boundary the wire signs effect-route answers in, over the buyer's binding and the world's connection.
  const { effectBoundary: answerBoundary } = testEffectBoundary({ binding: buyerWire.binding, currentLocal: connection });
  const agent = stubAgent();
  agent.listingPin = pin;
  // As the real agent does, a bundle route refuses by name: the seller signs no completed bundle.
  agent.bundleRequest = async () => { agent.calls.bundles++; agent.onWork('bundle'); throw new SellerAgentError('bundle_finalization_unavailable', 'TEST the seller signs no completed bundle', 503); };
  agent.countersign = agent.bundleRequest;
  agent.confirmBuyerCopy = async () => ({ status: 'held' });
  agent.commitOnSignature = agent.commit;
  agent.calls.bundles = 0;
  if (fixture) {
    // The durable agent already committed this job; the host holds it from the proposal its wire route admitted, which is when the store keeps the tuple.
    const proposed = agent.transportAgreementOf;
    agent.transportAgreementOf = (jobId) => proposed(jobId) === null ? null : fixture.agent().transportAgreementOf(jobId);
    agent.continuationEvidenceOf = (jobId) => fixture.agent().continuationEvidenceOf(jobId);
  }
  const handle = { store: null, handler: null, finishFails: false, wireOverrides: {} };
  const mount = () => {
    if (fixture) fixture.admittedListing = admitWireArtifact(Buffer.from(JSON.stringify(fixture.listing)));
    const store = createUnboundStore({ path: storePath, maxJobs, maxRecords, maxNoncesPerBuyerPerWindow, now: clock, contextSessionState: () => state.session, readPaymentState, wireOperationView, ...records });
    const capacity = createPurchaseCapacity({ store, now: clock, maxRecords, commitOnSignature, sessionState: sellerStoreInternals(store).sessionState });
    // A restart reopens the same journal.
    const journalDirectory = join(directory, 'wire-journal');
    if (state.journals.length === 0) { mkdirSync(journalDirectory, { mode: 0o700, recursive: true }); state.journals.push(journalDirectory); }
    const journal = readOnly ? Object.freeze({}) : openWireRequestJournal(journalDirectory, { leaseMs, clock });
    const reservations = createReservationCoordinator({ accounting: store.reservationAccounting, capacity, inspectOperation: (target) => inspectWireOperation(journal, target) });
    // The journal's reservation re-checks authority with one more read, right after the coordinator is entered.
    const reserveCoordinated = reservations.reserveCoordinated.bind(reservations);
    reservations.reserveCoordinated = (...args) => { state.readsAtReserve = state.authorityReads + 1; return reserveCoordinated(...args); };
    const completion = createOrdinaryCompletionPort({ journal, store, capacity });
    // `publicOrigin` and `publicRoutes` overrides reach the discovery publisher and the handler; the others reach the wire context.
    const { publicOrigin = fixture?.listing.seller.publicEndpoint ?? FIXTURE_ENDPOINT, publicRoutes: routesOverride, ...wireOverrides } = handle.wireOverrides;
    const wire = createWireContext({ binding: buyerWire.binding, tp1Network: { connection, readAuthority: reader }, signer: sellerRoles, effectBoundary: answerBoundary, journal, store, ready: () => readiness.current().ready, stopped: () => false, now: clock, agent, requireDelegation: false,
      signedListing: fixture?.admittedListing, readCommitmentReceipt: fixture?.readCommitmentReceipt ?? receiptReader(), reservations, completion, ...(allocatedStages ? { capacity } : {}), ...wireOverrides });
    const discovery = createDiscoveryPublisher({ seller: wire.signer.claim, readSigner: wire.readSigner, binding: buyerWire.binding, local: connection, publicOrigin, listingPin: pin, readiness, now: clock,
      monotonicNow: () => performance.now() });
    const publicRoutes = routesOverride === undefined ? createPublicRoutes({ readiness, discovery, listingPin: pin }) : routesOverride;
    Object.assign(handle, { store, capacity, wire, discovery, handler: createSellerHttpHandler(agent, { wire, commitOnSignature, publicRoutes }) });
  };
  mount();
  t.after(() => { handle.discovery.close(); handle.store.close(); });
  const reopen = (options = {}) => { handle.discovery.close(); handle.store.close(); handle.finishFails = false; if (options.maxRecords !== undefined) maxRecords = options.maxRecords; mount(); };
  /** Runs `work` on a restarted seller whose wire context takes `overrides` (the context is frozen), then restarts it again without them. */
  const withWire = async (overrides, work) => {
    handle.wireOverrides = overrides; reopen();
    try { return await work(); } finally { handle.wireOverrides = {}; reopen(); }
  };
  const answerOf = (res, payload) => ({ status: res.status, text: res.text, body: JSON.parse(res.text), header: res.headers?.[DACS_SELLER_HTTP_HEADER], signed: res.headers?.[DACS_SELLER_HTTP_HEADER] !== undefined, payload });
  const send = async (path, { text, header, payload = null }) => answerOf(await exchange(handle.handler, { url: path, text, header }), payload);
  /** A request the buyer's `signWireRequest` signs, sent through the handler. */
  const post = async (path, body, { jobId, agreementHash, ...options } = {}) => {
    const signed = await buyerWire.signRequest(path, body, { jobId, agreementHash, ...options });
    return send(path, signed);
  };
  const verified = (answer) => buyerWire.authentication(() => null).verifyResponse(answer.payload, { header: answer.header, status: answer.status, responseBytes: Buffer.from(answer.text) });
  const rows = () => {
    const db = new DatabaseSync(storePath, { readonly: true });
    try { return Object.fromEntries(['peer_effects', 'peer_jobs', 'kit_purchase_profiles'].map((name) => [name, db.prepare(`SELECT count(*) AS n FROM ${name}`).get().n])); } finally { db.close(); }
  };
  const journalFiles = () => state.journals.flatMap((directoryPath) => readdirSync(directoryPath));
  const effects = (counter = agent.calls) => Object.values(counter).reduce((sum, n) => sum + n, 0);
  /** A hand-built request header, signed as `signer` under `domain`: payloads the wire's own signer refuses to make. */
  const payloadFor = (path, text, { jobId, agreementHash, expiresAt = NOW + MAX_SIGNED_LIFETIME_MS, buyerClaim = buyer.claim, ...rest }) => ({ version: '1', kind: 'request', method: 'POST', path, bodyHash: sha256Hex(text),
    jobId, buyer: buyerClaim, seller: seller.claim, listingPin: pin, agreementHash, nonce: nextNonce(), expiresAt, profile: buyerWire.binding.profile, ...rest });
  const headerFor = (payload, { signer = BUYER, domain = DACS_SELLER_HTTP_DOMAINS.request, delegation } = {}) => Buffer.from(canonicalize({ payload,
    signature: signer.sign(Buffer.from(domain + canonicalize(payload))).toString('base64url'), ...(delegation ? { delegation } : {}) })).toString('base64url');
  const delegationFor = ({ jobId, expiresAt, domain = DACS_SELLER_HTTP_DOMAINS.delegation, ...rest }) => {
    const payload = { version: '1', kind: 'seller-session-delegation', buyer: buyer.claim, seller: seller.claim, sessionPublicKey: publicKeyHex(session), listingPin: pin, jobId,
      notBefore: NOW - SKEW_MS, expiresAt, profile: buyerWire.binding.profile, ...rest };
    return { payload, signature: BUYER.sign(Buffer.from(domain + canonicalize(payload))).toString('base64url') };
  };
  return { directory, leaseMs, state, agent, signing, buyerWire, handle, mount, reopen, withWire, post, send, verified, rows, journalFiles, effects, payloadFor, headerFor, delegationFor, storePath, clock,
    effectBoundary: answerBoundary, readiness, hold };
}

export const proposeJob = async (w, label) => {
  const jobId = jobFor(label), proposal = await proposalFor(jobId);
  return { jobId, ...proposal, post: (options) => w.post(PATHS.proposals, proposal.body, { jobId, agreementHash: proposal.agreementHash, ...options }) };
};

/** A world over a real durable agent's retained commitment, with its proposal completed. */
export async function continuingWorld(t, options = {}) {
  const fixture = await wireContinuationFixture(t), w = await world(t, { fixture, ...options });
  const jobId = fixture.agreement.jobId, agreementHash = fixture.request.transportIdentity.agreementHash;
  const bodyFor = (path) => path === PATHS.proposals ? fixture.request : path === PATHS.state ? identityBody(jobId, agreementHash)
    : path === PATHS.payments ? { jobId, txHash: derive('continuing-payment'), payerPayingKey: buyer.claim }
      : path === PATHS.commitmentSignature ? { jobId, agreement: fixture.agreement, signedProjection: {} } : { jobId };
  const post = (path, options = {}) => w.post(path, bodyFor(path), { jobId, agreementHash, ...options });
  assert.equal((await post(PATHS.proposals)).status, 200);
  return { ...w, fixture, jobId, agreementHash, bodyFor, request: post };
}

export const HELD = { status: 'held', reason: 'native-payment-evidence-not-anchored', readback: 'absent' };
export const DELIVERED = { status: 'payment-evidenced', delivery: { status: 'delivered' } };

/** The completions the completion port recorded: only a final outcome is recorded, and only it returns a route slot. */
export const completions = (w) => {
  const db = new DatabaseSync(w.storePath, { readonly: true });
  try { return db.prepare('SELECT route, attempt, status, cleanup FROM kit_ordinary_completions ORDER BY rowid').all(); } finally { db.close(); }
};

/** The wire journal's view of the operation `path` has for `jobId`. */
export const operationOf = (w, jobId, path) => inspectWireOperation(w.handle.wire.journal, { seller: seller.claim, jobId, path });

/** A recovery that answers as the agent's reconciliation classifies a retained answer: `resultFor(input)` is its result. */
export const reconcilingWith = (path, resultFor) => async (input) => {
  input.transport.claim();
  const outcome = transportOutcome(path, await resultFor(input), { retained: true, recovering: true });
  if (outcome.settle) await input.transport.settle(outcome);
};
