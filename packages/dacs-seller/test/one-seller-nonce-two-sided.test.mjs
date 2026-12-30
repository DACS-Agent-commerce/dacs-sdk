import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Server } from 'node:net';
import Database from 'better-sqlite3';
import { canonicalize, generateCanonicalJobId, identityBundleHash, sha256Hex } from '@kynesyslabs/dacs';
import { createSellerTransportStore } from './helpers/bound-transport-store.mjs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { sellerContextScopeHash, sellerContextChallengeScope, SellerTransportError, sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import { createSellerChallengeLedger } from '../src/dacs/seller-challenge-ledger.mjs';
import { KIT_TP1_VET_MODE } from './helpers/seller-vet-mode.mjs';
import { fixtureListing } from './fixtures/listings.mjs';
import { NOW, testWallet, buyer as agentBuyer, seller as agentSeller } from './helpers/protocol-fixture.mjs';
import { proposalAdmissionFixture } from './helpers/proposal-admission-fixture.mjs';
import { createSellerDurableState } from '../src/dacs/seller-durable-state.mjs';
import { createSellerAgent } from '../src/dacs/seller-agent.mjs';
import { listingPin } from '../src/dacs/purchase-protocol.mjs';
import { purchaseSupport } from '../src/dacs/listing.mjs';
import { AGREEMENT_CONTEXT_SOURCE } from '../src/dacs/agreement-context-consumer.mjs';
import { commitmentFixture, paymentEvidenceFor, withoutPaymentEvidence } from './helpers/commitment-fixture.mjs';
import { privateModule } from './helpers/private-module.mjs';
import { hostAuthority } from './helpers/kit-wallet-session.mjs';
import { proxyListener } from './helpers/listener-host.mjs';
import { FIXTURE_ENDPOINT } from './helpers/wire-buyer.mjs';

const T0 = Date.UTC(2026, 9, 27, 12), HOUR = 3600000;
const buyer = testWallet(1), seller = testWallet(2);
const JOB = generateCanonicalJobId({ timestamp: T0, entropy: new Uint8Array(10).fill(0x11) });
const JOB2 = generateCanonicalJobId({ timestamp: T0, entropy: new Uint8Array(10).fill(0x22) });
const defaultParties = { buyer, seller };
const signer = wallet => ({ claim: wallet.claim, sign: wallet.signBytes });
const flush = async () => { for (let i = 0; i < 24; i++) await Promise.resolve(); };
const errorOf = async promise => { try { await promise; } catch (error) { return error; } assert.fail('expected refusal'); };
const titles = {
  "T06": "a body-check refusal after the attempt records `failed`; no current-generation row is left `attempted`",
  "T12": "host start closes earlier-generation attempts before the listener opens",
  "T15": "the existing route- and store-level challenge tests pass unchanged in name on the one ledger",
  "T18": "through the composed host, a `contextSessionState` answering a DACS-5 terminal state lets reclamation take eligible rows once; nonterminal, `null`, throwing, agent-stage and Promise-returning answers keep them. Round 3: a rejected Promise, a rejecting thenable, a thenable whose `then` throws and a Promise fulfilled with a terminal name each keep the rows; the host stays alive, an `unhandledRejection` listener sees nothing, and the late fulfilment reclaims nothing; a later synchronous terminal answer then reclaims the eligible rows once. The same after a restart and after a live change to terminal; a host without the option reclaims nothing"
};
Object.assign(titles, {
  "T01": "one nonce issued by the challenge route is accepted at the context step and continued by the proposal: one row, one admission read, zero writes at the proposal",
  "T02": "a restart between the context step and the proposal still continues from the durable row, and after the restart a second, different presentation for the same job refuses `job_taken`",
  "T03": "table: proposal entry × same buyer, other buyer, canonical-equivalent buyer argument with advisory parameters, other complete bundle and other job × live/restarted store. After real context acceptance the identical retained complete bundle continues for the same or equivalent buyer without a new admission read or write, including after expiry; another buyer/job/bundle refuses `session_not_admitted` with the SA-11 ledger cause and leaves the accepted row unchanged. Advisory equivalence never permits changing retained bundle bytes. Add a bundle dimension (plain, and carrying top-level `signature` and `signatures` extension members, re-presented over `identityBundleHash`) and make every completing cell read the retained session (`stageOf`) and reopen the agent: the retained-session reader accepts it, with no `seller_state_unverified` live or after reopening, while another buyer, job or bundle still refuses. Repeat through the operator proposal-first path while SA-3 exists; ledger-only issuance/attempt/retained cells are P09a1-T13",
  "T04": "an identical proposal during the context step's validation is `context_admission_closed` 409 with zero writes",
  "T07": "after a full flow there is no `peer_context_challenges` table, no `session-challenge:` row, and no limit helper in the packed files",
  "T08": "a proposal whose nonce this seller never issued is refused `context_admission_closed` with zero writes",
  "T09": "a proposal over an issued challenge makes no session and consumes nothing; the same nonce on the context route for another scope fails as a mismatch",
  "T13": "with the shipped guard off, the ledger issue entry refuses `kit_operation_guard_off` with zero rows",
  "T19": "with no configured session admission the agent refuses to admit a presentation before any ledger write; reopening the store still finds no admitted challenge. Controls: guard and stop refusals keep their precedence on issue",
});
const card = id => `P09a2-${id} ${titles[id]}`;

// `options.parties`, `options.listing` and `options.time` let the composed agent tests share the fixture's store and clock.
async function fixture(t, options = {}) {
  const { buyer, seller } = options.parties ?? defaultParties;
  const directory = await mkdtemp(join(tmpdir(), 'TEST-one-nonce-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'transport.sqlite'), listing = options.listing ?? fixtureListing(seller, { now: T0 }), pin = listingPin(listing), support = purchaseSupport(listing);
  let time = options.time ?? T0, store, generation = 0;
  const open = () => store = createSellerTransportStore({ path, now: () => time, generation: `TEST-generation-${++generation}`, ...options.store });
  open(); t.after(() => store.close());
  const rows = (table = 'kit_challenges') => {
    const db = new Database(path, { readonly: true });
    try { return db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(table) ? db.prepare(`SELECT * FROM ${table}`).all() : []; } finally { db.close(); }
  };
  const scope = (jobId = JOB) => ({ source: AGREEMENT_CONTEXT_SOURCE, wallet: buyer.address, jobId, buyer: buyer.claim,
    buyerBundleHash: sha256Hex('TEST placeholder'), seller: seller.claim, listingPin: pin,
    rail: { railId: 'demos-native:DEM', railVersion: 1 }, payee: support.payee, price: support.price, generatedAt: time });
  const challengeBody = (jobId = JOB) => ({ scope: sellerContextChallengeScope(scope(jobId)) });
  const request = (body, path = DACS_SELLER_HTTP_PATHS.context) => ({ version: '1', kind: 'request', buyer: buyer.claim, seller: seller.claim,
    jobId: body.scope.jobId, listingPin: pin, agreementHash: sellerContextScopeHash(body.scope), method: 'POST', path,
    bodyHash: sha256Hex(JSON.stringify(body)), nonce: Buffer.from(`TEST-${time}-${generation}`).toString('base64url'), issuedAt: time, expiresAt: time + 60000 });
  const issue = async (jobId = JOB) => { const body = challengeBody(jobId); return store.challenges.issue(request(body, DACS_SELLER_HTTP_PATHS.contextChallenge), sellerContextScopeHash(body.scope)); };
  const input = async (jobId = JOB, amend = () => {}, issued = null) => {
    const { sessionNonce } = issued ?? await issue(jobId);
    const bundle = { bundleVersion: '1', presentedBy: buyer.claim, presentedAt: time, sessionNonce, claims: [{ ref: buyer.claim }] };
    amend(bundle);
    bundle.presentation = { kind: 'per-claim', signatures: [{ ref: buyer.claim, signature: buyer.signBytes(Buffer.from('dacs-bundle-presentation:v1:' + identityBundleHash(bundle))).toString('base64url') }] };
    const body = { scope: { ...scope(jobId), buyerBundleHash: identityBundleHash(bundle) }, buyerIdentityBundle: bundle };
    return { body, request: request(body), nonce: sessionNonce };
  };
  // The ledger's attempt for a context step with this nonce: the refusal it records, thrown as an error.
  const attempt = async ({ body, request }) => {
    const nonce = body.buyerIdentityBundle.sessionNonce, owned = store.challenges.attempt({ request, path: 'context', nonce, jobId: request.jobId, buyer: request.buyer,
      challengeScopeHash: sellerContextScopeHash(sellerContextChallengeScope(body.scope)), presentationHash: sha256Hex(canonicalize(body.buyerIdentityBundle)) });
    if (owned.kind === 'refused') throw new SellerTransportError(owned.code, owned.status, { cause: owned.cause });
    return owned;
  };
  return { rows, scope, challengeBody, request, issue, input, attempt, path, listing, pin,    get store() { return store; }, advance: ms => { time += ms; }, now: () => time,
    reopen() { store.close(); open(); }, closeLost() { store.challenges.closeLostValidations(); } };
}


// The host's journal open, and the stand-in these tests put in its place: an unused handle that carries the host's clock, as the
// real one does, and whose directory read answers usable.
const JOURNAL_OPEN = 'const journalState = wireJournalState(journalDirectory, () => openWireRequestJournal(journalDirectory, { leaseMs: KIT_JOURNAL_LEASE_MS, clock: now }));';
const FAKE_JOURNAL_STATE = 'const journalState = Object.freeze({ journal: Object.freeze({ now }), current: () => Object.freeze({ usable: true, cause: null }) });';
/** `source`, after checking that it holds `text` exactly once. */
function foundOnce(source, text) {
  assert.equal(source.split(text).length, 2, `the host source holds ${text} once`);
  return source;
}

async function hostFixture(t, edit = source => source) {
  const f = await commitmentFixture(t, { vetMode: KIT_TP1_VET_MODE, publicEndpoint: FIXTURE_ENDPOINT }), dataDirectory = await mkdtemp(join(tmpdir(), 'TEST-one-nonce-host-'));
  const { nativeArtifactAnchor, ...config } = f.config;
  // The host builds its own durable directory, ledger and signing mode, and fixes the Vet mode (`vetMode` is an agent option, not a host option).
  for (const name of ['durableDirectory', 'commitOnSignature', 'challengeLedger', 'vetMode']) delete config[name];
  let current;
  // These nonce tests leave the wire journal unused, but its handle must still satisfy the context's construction check, and its
  // directory read must keep the host ready.
  const api = await privateModule(new URL('../src/host.mjs', import.meta.url), ['testStore', 'setStartupFailure'], source => edit(
    foundOnce(source, JOURNAL_OPEN).replace("const generation = randomBytes(16).toString('hex');", "if (failStartup) throw new Error('TEST generation source failed'); const generation = randomBytes(16).toString('hex');").replace(JOURNAL_OPEN, FAKE_JOURNAL_STATE).replace('const KIT_JOURNAL_LEASE_MS =', 'let testStore; let failStartup = false; function setStartupFailure(value) { failStartup = value; }\nconst KIT_JOURNAL_LEASE_MS =').replace("ownership.adopt('store', () => store.close());", "testStore = store; ownership.adopt('store', () => store.close());")));
  const start = async changes => current = await api.startSellerHost({ dataDirectory, buildCapabilities: async (lease) => ({ ...withoutPaymentEvidence(config),
    ...paymentEvidenceFor(lease), artifactAnchor: nativeArtifactAnchor, ...hostAuthority(), listener: proxyListener(), now: () => NOW, ...changes }) });
  t.after(async () => { await current?.close(); await rm(dataDirectory, { recursive: true, force: true }); });
  return { start, api, close: () => current.close(), path: join(dataDirectory, 'transport', 'transport.sqlite') };
}

// ---- the agent on the one ledger (P09a2b) ----
const watchWrites = t => {
  const writes = [], prepare = Database.prototype.prepare;
  const mock = t.mock.method(Database.prototype, 'prepare', function (sql) {
    if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql) && /kit_challenges|kit_job_bindings/.test(sql)) writes.push(sql);
    return prepare.call(this, sql);
  });
  return { writes, stop: () => mock.mock.restore() };
};
const refusalOf = async (promise, code, status) => {
  const error = await errorOf(promise);
  assert.equal(error.code, code, error.message); assert.equal(error.status, status);
  return error;
};

// The fixture's store and the agent share one ledger and one clock.
async function composed(t, storeOptions = {}) {
  let agent, f, lose = false, acceptRefusal = null;
  const ledger = () => {
    const shared = f.store.challenges;
    return { ...shared,
      issue: (request, challengeScopeHash, authorization) => {
        const answer = shared.issue(request, challengeScopeHash, authorization);
        if (lose) { lose = false; throw new Error('TEST answer lost after commit'); }
        return answer;
      },
      accept: (owner, nonce, record) => {
        if (acceptRefusal !== null) throw acceptRefusal;
        return shared.accept(owner, nonce, record);
      } };
  };
  const pa = await proposalAdmissionFixture(t, { ledger });
  f = await fixture(t, { parties: { buyer: agentBuyer, seller: agentSeller }, listing: pa.listing, time: NOW,
    store: storeOptions });
  agent = await pa.open();
  const present = (nonce, { party = agentBuyer, amend = () => {} } = {}) => {
    const bundle = { bundleVersion: '1', presentedBy: party.claim, presentedAt: f.now(), sessionNonce: nonce, claims: [{ ref: party.claim }] };
    amend(bundle);
    bundle.presentation = { kind: 'per-claim', signatures: [{ ref: party.claim, signature: party.signBytes(Buffer.from('dacs-bundle-presentation:v1:' + identityBundleHash(bundle))).toString('base64url') }] };
    return bundle;
  };
  return { pa, f, present, get agent() { return agent; },
    loseNextIssueAnswer: () => { lose = true; },
    issueChallenge: (jobId = JOB, party = agentBuyer) => pa.config.challengeLedger.issue({ jobId, buyer: party.claim }, sha256Hex('TEST challenge scope ' + jobId)),
    refuseAccept: error => { acceptRefusal = error; },
    admitReads: () => pa.admission.calls.filter(([name]) => name === 'admit').length,
    advance: ms => { f.advance(ms); pa.advance(ms); },
    async reopen() { agent.close(); f.reopen(); f.closeLost(); agent = await pa.open(); },
    // Keeps the proposal session the agent would have saved, then reopens the agent so its retained-session reader checks it.
    async retainProposedSession(bundle) {
      agent.close();
      const state = await createSellerDurableState({ dir: pa.dir, integritySigner: signer(agentSeller), listingPin: listingPin(pa.listing) });
      try { await state.withJob(JOB, () => state.saveSession({ jobId: JOB, buyerBundle: structuredClone(bundle), buyerBundleHash: identityBundleHash(bundle), proposal: null, stage: 'proposed' })); }
      finally { state.close(); }
      agent = await pa.open();
    },
    proposal: (bundle, { jobId = JOB, buyerArgument = agentBuyer.claim } = {}) => agent.stagedProposal({ proposal: {},
      transportIdentity: { jobId, buyer: buyerArgument, seller: agentSeller.claim }, buyerIdentityBundle: structuredClone(bundle) }) };
}
const challengeRowsAt = path => {
  const db = new Database(path, { readonly: true });
  try { return db.prepare('SELECT * FROM kit_challenges').all(); } finally { db.close(); }
};
const sellerChallengeRows = c => {
  const db = new Database(join(c.pa.dir, 'seller-state.sqlite'), { readonly: true });
  try { return db.prepare("SELECT id FROM seller_effects WHERE id LIKE 'session-challenge:%' OR id LIKE 'session-job:%'").all(); } finally { db.close(); }
};
const LIFETIME = 600000, OTHER_BUYER = testWallet(5);
// The rest of the context step's first admission after its attempt `owned`, over the composed ledger: the agent's session admission
// read, then the acceptance that binds the job. Resolves with the ledger's answer, true once the presentation is accepted.
async function finishContextAcceptance(c, input, owned) {
  const bundle = input.body.buyerIdentityBundle;
  const admission = await c.agent.admitSessionPresentation({ jobId: input.request.jobId, bundle, nonce: input.nonce });
  return c.f.store.challenges.accept(owned.owner, input.nonce, { buyerBundleText: canonicalize(bundle), buyerBundleHash: identityBundleHash(bundle), admission: structuredClone(admission),
    admittedAt: c.f.now(), firstAdmission: { challengeExpiresAt: c.f.store.challenges.retained(input.nonce).expiresAt, generatedAt: input.body.scope.generatedAt, checkedAt: c.f.now() } });
}
// The context step's first admission of `input`, as the wire context route makes it: the attempt on the context path, then the acceptance.
const acceptAtContext = async (c, input) => finishContextAcceptance(c, input, await c.f.attempt(input));

test(card('T02'), async t => {
  const c = await composed(t), second = c.issueChallenge(JOB2);
  const input = await c.f.input(), other = c.present(second.sessionNonce);
  await acceptAtContext(c, input);
  await c.reopen();
  const taken = await refusalOf(c.proposal(other), 'job_taken', 409);
  assert.match(taken.message, /bound to another buyer or bundle/);
  assert.equal(c.f.store.challenges.retained(second.sessionNonce).state, 'issued', 'a proposal consumes no challenge');
  assert.equal(c.admitReads(), 1);
  const watch = watchWrites(t);
  await refusalOf(c.proposal(input.body.buyerIdentityBundle), 'proposal_not_assembled', 503);
  watch.stop();
  assert.deepEqual(watch.writes, []); assert.equal(c.admitReads(), 1);
  assert.equal(c.f.store.challenges.jobBinding(JOB).nonce, input.nonce);
});

test(card('T09'), async t => {
  const c = await composed(t), issued = c.issueChallenge();
  // A proposal over an issued challenge makes no session: nothing was attempted, so it is not consumed or admitted.
  await refusalOf(c.proposal(c.present(issued.sessionNonce)), 'context_admission_closed', 409);
  assert.equal(c.f.store.challenges.retained(issued.sessionNonce).state, 'issued'); assert.equal(c.admitReads(), 0);
  assert.equal(c.f.store.challenges.jobBinding(JOB), null);
  assert.equal(c.agent.stageOf(JOB), null);
  // The same challenge on the context route, whose scope it was not issued for, fails as a mismatch.
  const input = await c.f.input(JOB, undefined, issued);
  assert.equal((await errorOf(c.f.attempt(input))).code, 'context_challenge_mismatch');
  const row = c.f.store.challenges.retained(issued.sessionNonce);
  assert.equal(row.state, 'failed'); assert.equal(row.failure.code, 'context_challenge_mismatch'); assert.equal(c.admitReads(), 0);
});

// Each source retains the exact offending value so error causes are checked by identity.
function unreadableSource(name) {
  const thrown = new Error('TEST session source failed');
  const answer = name === 'thenable' ? { then(_resolve, reject) { reject(thrown); } } : 7;
  return { name, thrown, answer, read() { if (name === 'throws') throw thrown; return answer; } };
}
function unavailable(error, source) {
  assert.ok(error instanceof SellerTransportError, error.stack); assert.equal(error.code, 'session_admission_unavailable'); assert.equal(error.status, 503);
  if (source.name === 'throws') assert.equal(error.cause, source.thrown);
  else { assert.ok(error.cause instanceof TypeError); assert.equal(error.cause.cause, source.answer); }
  return true;
}
