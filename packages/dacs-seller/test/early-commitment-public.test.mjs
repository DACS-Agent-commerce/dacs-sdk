// Early commitment (commitment on signature) through the exported HTTP handler, over a real loopback listener, with the real
// seller agent and the wire's own journal, store, capacity and reservations. The installed host does not mount the route, so this
// is a direct composition; the last test checks the installed host's answer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import DatabaseSync from 'better-sqlite3';
import * as core from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_HEADER, DACS_SELLER_HTTP_PATHS as PATHS, admitWireArtifact, inspectWireOperation, openWireRequestJournal } from '@kynesyslabs/dacs/wire';
import { commitmentFixture } from './helpers/commitment-fixture.mjs';
import { JOB, NOW, buyer, seller, fixtureRecord } from './helpers/protocol-fixture.mjs';
import { readOnlyRoleOf, testEffectBoundary } from './helpers/agent-signing.mjs';
import { authorityReader } from './helpers/wire-authority-fixture.mjs';
import { FIXTURE_ENDPOINT, wireBuyer } from './helpers/wire-buyer.mjs';
import { fetchAsHost } from './helpers/listener-host.mjs';
import { receiptReader } from './helpers/wire-continuation-fixture.mjs';
import { agreementCreateProjection } from './helpers/agreement-create-projection.mjs';
import { contributionVerifier, listingPin } from '../src/dacs/purchase-protocol.mjs';
import { UNCERTAIN } from '../src/dacs/seller-agent.mjs';
import { createOrdinaryCompletionPort, createSellerHttpHandler } from '../src/dacs/seller-http.mjs';
import { createPurchaseCapacity } from '../src/dacs/seller-purchase-capacity.mjs';
import { createReservationCoordinator } from '../src/dacs/seller-reservation-accounting.mjs';
import { createSellerTransportStore, sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import { createWireContext } from '../src/dacs/seller-wire-requests.mjs';
import { SELLER_STATE_SIGNING_DOMAIN } from '../src/dacs/seller-durable-state.mjs';
import { provenUnsignedAbsence } from '../src/dacs/native-dem-delivery-consumer.mjs';
import { staleSetupReason } from '../../../scripts/prepare-seller-consumer.mjs';

const SIGNATURE_PATH = PATHS.commitmentSignature;
const BUYER = { claim: buyer.claim, sign: buyer.signBytes };
const SELLER = { claim: seller.claim, sign: seller.signBytes };
const JOURNAL_LEASE_MS = 1000;
const INSTALLED_RUN_TIMEOUT_MS = 120_000;
const NOT_BOOLEAN = ['true', 1, null, {}];

/** The protocol signatures the agent made: every seller signature except its own seller-state journal entries. */
const protocolSignatures = (f) => f.signed.filter((text) => !text.startsWith(SELLER_STATE_SIGNING_DOMAIN)).length;

/**
 * One seller: the commitment fixture's durable agent behind `createSellerHttpHandler` on a loopback listener. `commitOnSignature` is
 * given literally to the agent, the purchase capacity and the handler; `undefined` leaves it out of all three. The wire has its own
 * store, journal and answer signer; the agent keeps the fixture's challenge ledger. `reopen()` restarts both sides on their paths.
 */
async function earlySeller(t, { commitOnSignature, purchaseProfile }) {
  // The Listing names an origin endpoint: a signed discovery document carries no path.
  const f = await commitmentFixture(t, { early: commitOnSignature === true, publicEndpoint: FIXTURE_ENDPOINT });
  const setting = { ...(commitOnSignature === undefined ? {} : { commitOnSignature }), ...(purchaseProfile && { purchaseProfile }) };
  if (commitOnSignature === undefined) delete f.config.commitOnSignature;
  const counts = { publishes: 0, anchorWrites: 0, agreementReads: 0 };
  const publish = f.native.publish, write = f.local.write;
  f.native.publish = async (input) => { counts.publishes++; return publish(input); };
  // Every write handed to the local anchor, the lowest publication sink here, including one it refuses as already written.
  f.local.write = async (input) => { counts.anchorWrites++; return write(input); };
  const { readAgreement } = f.config.agreementAnchor;
  f.config.agreementAnchor.readAgreement = async (query) => { counts.agreementReads++; return readAgreement(query); };
  const pin = listingPin(f.listing), endpoint = f.listing.seller.publicEndpoint, authority = new URL(endpoint).host;
  // The wire's clock. Each request is sent once the journal lease of the attempt before it has run out, so a retry recovers that attempt.
  const time = { now: NOW }, clock = () => time.now;
  const directory = await mkdtemp(join(tmpdir(), 'TEST-early-commitment-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const name of ['transport', 'wire-journal']) mkdirSync(join(directory, name), { mode: 0o700 });
  const storePath = join(directory, 'transport', 'transport.sqlite');
  const buyerWire = await wireBuyer({ buyer: BUYER, seller: SELLER, listingPin: pin, clock, readCommitmentReceipt: receiptReader(), publicEndpoint: endpoint });
  const { effectBoundary } = testEffectBoundary({ binding: buyerWire.binding, currentLocal: buyerWire.connection });
  // The wire signs its answers with its own role of the seller key, so answer signatures never count as the agent's protocol signatures.
  const roles = { ...SELLER, readOnlyAnswerSigner: readOnlyRoleOf(SELLER) };
  const signedListing = admitWireArtifact(Buffer.from(JSON.stringify(f.listing)));
  const s = { f, counts, buyerWire, storePath, clock, agent: null, store: null, server: null, url: null };
  // The wire side over `agent`, as the host composes it; the handler takes `options` beside the wire.
  s.wireFor = (agent) => {
    const store = createSellerTransportStore({ path: storePath, now: clock });
    const capacity = createPurchaseCapacity({ store, now: clock, ...setting, sessionState: sellerStoreInternals(store).sessionState });
    const journal = openWireRequestJournal(join(directory, 'wire-journal'), { leaseMs: JOURNAL_LEASE_MS, clock });
    const reservations = createReservationCoordinator({ accounting: store.reservationAccounting, capacity, inspectOperation: (target) => inspectWireOperation(journal, target) });
    const completion = createOrdinaryCompletionPort({ journal, store, capacity });
    const wire = createWireContext({ binding: buyerWire.binding, tp1Network: { connection: buyerWire.connection, readAuthority: authorityReader() }, signer: roles, effectBoundary, journal, store,
      ready: () => true, stopped: () => false, now: clock, agent, requireDelegation: false, signedListing, readCommitmentReceipt: receiptReader(), capacity, reservations, completion });
    return { store, wire, handler: (options) => createSellerHttpHandler(agent, { wire, listener: { mode: 'proxy', expectedHost: authority }, ...options }) };
  };
  const mount = async () => {
    s.agent = await f.open(setting);
    const { store, handler } = s.wireFor(s.agent);
    s.store = store;
    s.server = http.createServer(handler(setting));
    s.server.listen(0, '127.0.0.1');
    await once(s.server, 'listening');
    s.url = `http://127.0.0.1:${s.server.address().port}`;
  };
  const unmount = async () => { s.server.close(); await once(s.server, 'close'); s.store.close(); s.agent.close(); };
  await mount();
  t.after(unmount);
  s.reopen = async () => { await unmount(); await mount(); };
  const send = fetchAsHost({ authority });
  /**
   * Posts `body` to `path` with the buyer's signature over it (or sends `sent` in its place) and returns `{ status, body, signed }`. The buyer
   * verifies every signed answer over its exact bytes first; an answer the seller did not sign is returned with `signed: false`.
   */
  s.post = async (path, body, { jobId, agreementHash, sent }) => {
    time.now += JOURNAL_LEASE_MS;
    const text = JSON.stringify(body), request = await buyerWire.signRequest(path, body, { jobId, agreementHash, text });
    const response = await send(`${s.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', [DACS_SELLER_HTTP_HEADER]: request.header }, body: sent ?? text });
    const bytes = Buffer.from(await response.arrayBuffer()), header = response.headers.get(DACS_SELLER_HTTP_HEADER);
    if (header !== null) await buyerWire.authentication(() => null).verifyResponse(request.payload, { header, status: response.status, responseBytes: bytes });
    return { status: response.status, body: JSON.parse(bytes.toString('utf8')), signed: header !== null };
  };
  /** The agent's protocol signatures, its publisher invocations and the writes handed to the local anchor. */
  s.effects = () => ({ signatures: protocolSignatures(f), publishes: counts.publishes, writes: counts.anchorWrites });
  return s;
}

/** The job's owner row in the wire store. */
function ownerRow(s, jobId) {
  const db = new DatabaseSync(s.storePath, { readonly: true });
  try { return db.prepare('SELECT buyer, seller, pin, agreement_hash AS agreementHash FROM kit_job_owners WHERE job = ?').get(jobId) ?? null; } finally { db.close(); }
}

/** What the seller retained of a job's proposal; checked after the proposal and again after a restart. */
function assertRetainedProposal(s, job) {
  assert.deepEqual(s.store.purchaseProfile(job.jobId), s.buyerWire.binding.profile, 'the wire store keeps the buyer wire\'s profile');
  assert.deepEqual(ownerRow(s, job.jobId), { buyer: buyer.claim, seller: seller.claim, pin: core.canonicalize(listingPin(s.f.listing)), agreementHash: job.agreementHash });
  assert.equal(core.contentHash(s.agent.transportAgreementOf(job.jobId)), job.agreementHash, 'the agent retains the proposed Agreement');
}

/** Sends the fixture's proposal for `jobId` through the handler and returns the job with its finalized Agreement, anchored for readback. */
async function propose(s, jobId = JOB) {
  const request = await s.f.proposal(s.agent, jobId), { agreementHash } = request.transportIdentity;
  const answer = await s.post(PATHS.proposals, request, { jobId, agreementHash });
  assert.deepEqual({ status: answer.status, signed: answer.signed, disposition: answer.body.disposition }, { status: 200, signed: true, disposition: 'complete' }, JSON.stringify(answer.body));
  const agreement = await core.finalizeFixedPriceAgreementContributions(request.proposal.plan, [request.proposal.buyerContribution, answer.body.contribution], contributionVerifier);
  s.f.controls.agreement = fixtureRecord(core.fixedPriceAgreementLogicalAddress(jobId), agreement, buyer);
  const job = { jobId, agreementHash, agreement };
  assertRetainedProposal(s, job);
  return job;
}

const earlyBody = (agreement, projection = agreementCreateProjection(agreement)) => ({ jobId: agreement.jobId, agreement, signedProjection: projection });
const postEarly = (s, job, body = earlyBody(job.agreement)) => s.post(SIGNATURE_PATH, body, job);
const commitmentAddress = (job) => core.finalityCommitmentAddress(job.jobId);
/** Another job id beside the fixture's, ending in `letter`. */
const jobNumbered = (letter) => `${JOB.slice(0, -1)}${letter}`;
/** The effects since `before`, per counter. */
const delta = (s, before) => Object.fromEntries(Object.entries(s.effects()).map(([name, value]) => [name, value - before[name]]));
/** Checks a signed 200 answer whose `status` member is `expected`. */
const assertAnswered = (answer, expected) => assert.deepEqual({ status: answer.status, signed: answer.signed, answer: answer.body.status }, { status: 200, signed: true, answer: expected }, JSON.stringify(answer.body));
// The handler's fixed answer for a retained operation that reconciliation could not settle.
const RECONCILIATION_UNCERTAIN = Object.freeze({ error: 'operation_uncertain', message: 'A retained operation needs authenticated reconciliation; its outcome is not established.' });
/** Checks a signed 503 that is one of the seller's two fixed answers for an outcome that is not established: neither carries a private cause. */
function assertUncertain(answer, label) {
  assert.deepEqual({ status: answer.status, signed: answer.signed }, { status: 503, signed: true }, `${label}: ${JSON.stringify(answer.body)}`);
  assert.ok([UNCERTAIN, RECONCILIATION_UNCERTAIN].some((fixed) => core.canonicalize(answer.body) === core.canonicalize(fixed)), `${label}: ${JSON.stringify(answer.body)}`);
}
const NONE = { signatures: 0, publishes: 0, writes: 0 };
const ONE_EACH = { signatures: 1, publishes: 1, writes: 1 };

test('Manual mode: early commitment is off by default and accepts only explicit true or false', async (t) => {
  for (const commitOnSignature of [undefined, false]) {
    const s = await earlySeller(t, { commitOnSignature }), job = await propose(s), before = s.effects();
    const answer = await postEarly(s, job);
    assert.deepEqual({ status: answer.status, body: answer.body, signed: answer.signed }, { status: 404, body: { error: 'not_found' }, signed: false }, `setting ${commitOnSignature}`);
    assert.deepEqual(delta(s, before), NONE);
    if (commitOnSignature === false) continue;
    // Every constructor refuses a setting that is not a boolean, before any effect.
    const spare = s.wireFor(s.agent);
    t.after(() => spare.store.close());
    for (const value of NOT_BOOLEAN) {
      await assert.rejects(s.f.open({ commitOnSignature: value }), { name: 'TypeError', message: 'commitOnSignature must be boolean' });
      assert.throws(() => spare.handler({ commitOnSignature: value }), { name: 'TypeError', message: 'commitOnSignature must be boolean' });
      assert.throws(() => createPurchaseCapacity({ store: s.store, now: s.clock, commitOnSignature: value, sessionState: sellerStoreInternals(s.store).sessionState }),
        { name: 'TypeError', message: 'purchase capacity needs a positive maxRecords, a boolean commitOnSignature, a clock and the store\'s own session-state adapter' });
    }
    assert.deepEqual(delta(s, before), NONE);
  }
});

test('Manual mode: an early commitment signs the retained exact baseline bytes and refuses a changed Agreement before signing', async (t) => {
  // A refused request leaves its job's attempt open for read-only reconciliation, so the matching request is made for another job.
  const s = await earlySeller(t, { commitOnSignature: true }), mismatched = await propose(s, jobNumbered('B')), refusedBefore = s.effects();
  const changed = structuredClone(mismatched.agreement);
  changed.terms.deadline += 1;
  const refused = await postEarly(s, mismatched, earlyBody(changed));
  assert.deepEqual({ status: refused.status, signed: refused.signed, error: refused.body.error }, { status: 422, signed: true, error: 'signature_agreement_invalid' });
  assert.deepEqual(delta(s, refusedBefore), NONE, 'a changed Agreement is refused before any signature or CREATE');
  const job = await propose(s), before = s.effects(), projection = agreementCreateProjection(job.agreement), signedBefore = s.f.signed.length;
  assertAnswered(await postEarly(s, job, earlyBody(job.agreement, projection)), 'commitment-held');
  assert.deepEqual(delta(s, before), ONE_EACH);
  // The seller retained the buyer's exact signed CREATE and committed to the Agreement it contributed to.
  const session = s.agent.durableSessionOf(job.jobId);
  assert.equal(core.canonicalize(session.agreementSignedProjection), core.canonicalize(projection));
  assert.equal(session.agreementHash, job.agreementHash);
  // The one protocol signature is over the anchored commitment record's exact bytes, and that record commits to the retained Agreement.
  const { signature, ...unsigned } = s.f.local.rows.get(commitmentAddress(job)).artifact;
  assert.equal(unsigned.agreementHash, job.agreementHash);
  const protocolSigned = s.f.signed.slice(signedBefore).filter((text) => !text.startsWith(SELLER_STATE_SIGNING_DOMAIN));
  assert.deepEqual(protocolSigned, [`${core.FINALITY_COMMITMENT_SEPARATOR}${core.contentHash(unsigned)}`]);
  assert.equal(signature.value, seller.signBytes(Buffer.from(protocolSigned[0])).toString('base64url'));
});

test('Manual mode: a CREATE that names another network is taken only for an order saved as ordinary', async (t) => {
  let saved;
  const s = await earlySeller(t, { commitOnSignature: true, purchaseProfile: (jobId) => saved(jobId) });
  const unreadable = () => { throw new Error('TEST the saved order cannot be read'); };
  for (const [index, [label, state]] of [['not saved yet', () => undefined], ['unreadable', unreadable], ['of neither kind', () => ({ id: 'TEST' })]].entries()) {
    saved = () => undefined;
    const job = await propose(s, jobNumbered('BCD'[index])), before = s.effects();
    saved = state;
    const answer = await postEarly(s, job, earlyBody(job.agreement, agreementCreateProjection(job.agreement, { network: 'TEST-other' })));
    assert.ok(answer.status >= 400, `${label}: ${answer.status}`);
    assert.deepEqual(delta(s, before), NONE, label);
  }
  saved = (jobId) => s.store.purchaseProfile(jobId);
  const job = await propose(s), before = s.effects();
  assertAnswered(await postEarly(s, job, earlyBody(job.agreement, agreementCreateProjection(job.agreement, { network: 'TEST-other' }))), 'commitment-held');
  assert.deepEqual(delta(s, before), ONE_EACH);
});

test('Manual mode: an unknown early commitment acknowledgement is reconciled by readback without another signature or CREATE', async (t) => {
  const s = await earlySeller(t, { commitOnSignature: true }), job = await propose(s), before = s.effects();
  s.f.local.controls.failAfterWrite = commitmentAddress(job);
  assertUncertain(await postEarly(s, job), 'the lost acknowledgement');
  assert.deepEqual(delta(s, before), ONE_EACH, 'the first attempt signed and sent its CREATE; its answer was lost');
  const sent = s.effects();
  s.f.local.controls.read = () => ({ status: 'indeterminate', reason: 'TEST readback unavailable' });
  for (let retry = 0; retry < 2; retry++) {
    assertUncertain(await postEarly(s, job), `retry ${retry}`);
    assert.deepEqual(delta(s, sent), NONE, 'a retry while the acknowledgement is unknown only reads back');
  }
  s.f.local.controls.read = (row) => row;
  assertAnswered(await postEarly(s, job), 'commitment-held');
  assert.deepEqual(delta(s, sent), NONE, 'the authenticated readback adopts the CREATE already sent');
});

test('Manual mode: a malformed signature request cannot fall through to ordinary commitment', async (t) => {
  const s = await earlySeller(t, { commitOnSignature: true });
  const forged = (agreement) => { const projection = agreementCreateProjection(agreement); projection.signature.data = `0x${'0'.repeat(128)}`; return projection; };
  // Each malformed request is the first one for its own job.
  const malformed = {
    'bytes that are not JSON': { request: (agreement) => ({ body: earlyBody(agreement), sent: '{"jobId":' }), refusal: { status: 400, error: 'bad_json' } },
    'no Agreement': { request: (agreement) => ({ body: { jobId: agreement.jobId } }), refusal: { status: 422, error: 'signature_agreement_invalid' } },
    'a null Agreement': { request: (agreement) => ({ body: { ...earlyBody(agreement), agreement: null } }), refusal: { status: 422, error: 'signature_agreement_invalid' } },
    'an extra member': { request: (agreement) => ({ body: { ...earlyBody(agreement), extra: true } }), refusal: { status: 422, error: 'signature_agreement_invalid' } },
    'a forged buyer CREATE signature': { request: (agreement) => ({ body: earlyBody(agreement, forged(agreement)) }), refusal: { status: 422, error: 'signature_agreement_invalid' } },
  };
  for (const [index, [label, { request, refusal }]] of Object.entries(malformed).entries()) {
    const job = await propose(s, jobNumbered('BCDEF'[index])), before = s.effects(), readsBefore = s.counts.agreementReads;
    const { body, sent } = request(job.agreement), answer = await s.post(SIGNATURE_PATH, body, { ...job, sent });
    assert.deepEqual({ status: answer.status, error: answer.body.error }, refusal, `${label}: ${JSON.stringify(answer.body)}`);
    assert.deepEqual(delta(s, before), NONE, label);
    assert.equal(s.counts.agreementReads, readsBefore, `${label}: the ordinary commitment path never read the anchored Agreement`);
    assert.equal(s.agent.durableSessionOf(job.jobId).signatureCommitmentAttempt, undefined, `${label}: no early attempt was recorded`);
  }
});

test('Manual mode: restart after uncertain early pre-sign work signs at most once, and only after an authenticated absent readback', async (t) => {
  for (const afterRestart of ['indeterminate', 'absent']) {
    const s = await earlySeller(t, { commitOnSignature: true }), job = await propose(s), before = s.effects();
    const readRetained = s.f.native.readRetained, readback = { status: 'indeterminate' };
    s.f.native.readRetained = async (input) => {
      if (readback.status === 'indeterminate') return { status: 'indeterminate', reason: 'TEST commitment readback unavailable' };
      const read = await readRetained(input);
      return input.proofOfNoIntent && read.status === 'absent' ? provenUnsignedAbsence('TEST no seller-signed intent') : read;
    };
    assertUncertain(await postEarly(s, job), 'the uncertain pre-sign attempt');
    assert.equal(s.agent.durableSessionOf(job.jobId).signatureCommitmentAttempt, true, 'the uncertain attempt is retained');
    assert.deepEqual(delta(s, before), NONE, 'nothing was signed or sent before the cut');
    await s.reopen();
    assertRetainedProposal(s, job);
    readback.status = afterRestart;
    const first = await postEarly(s, job);
    if (afterRestart === 'indeterminate') {
      assertUncertain(first, 'the first request after the restart');
      assert.deepEqual(delta(s, before), NONE, 'a still-indeterminate readback signs nothing after the restart');
      continue;
    }
    assertAnswered(first, 'commitment-held');
    assert.deepEqual(delta(s, before), ONE_EACH, 'the authenticated absence allows the first and only signature');
    assertAnswered(await postEarly(s, job), 'commitment-held');
    assert.deepEqual(delta(s, before), ONE_EACH, 'a later request signs and sends nothing more');
  }
});

test('Manual mode: a malformed uncertain early request stays read-only across reconciliation', async (t) => {
  const s = await earlySeller(t, { commitOnSignature: true }), job = await propose(s);
  s.f.local.controls.failAfterWrite = commitmentAddress(job);
  assertUncertain(await postEarly(s, job), 'the lost acknowledgement');
  const sent = s.effects();
  const changed = structuredClone(job.agreement), forged = agreementCreateProjection(job.agreement);
  changed.terms.deadline += 1;
  forged.signature.data = `0x${'0'.repeat(128)}`;
  const malformed = { 'a changed Agreement': earlyBody(changed), 'a forged buyer CREATE signature': earlyBody(job.agreement, forged), 'no Agreement': { jobId: job.jobId } };
  for (const [label, body] of Object.entries(malformed)) assertUncertain(await postEarly(s, job, body), label);
  // A damaged retained record at the anchor is not adopted, and does not lead to a new CREATE either.
  s.f.local.controls.read = (row) => (row.status === 'present' ? { ...row, artifact: { ...row.artifact, agreementHash: '0'.repeat(64) } } : row);
  assertUncertain(await postEarly(s, job), 'a damaged retained record');
  assert.deepEqual(delta(s, sent), NONE, 'refusals and a damaged readback send nothing');
  s.f.local.controls.read = (row) => row;
  assertAnswered(await postEarly(s, job), 'commitment-held');
  assert.deepEqual(delta(s, sent), NONE);
});

test('Manual mode: same-block early inclusion remains held until Agreement and commitment readbacks both verify', async (t) => {
  const s = await earlySeller(t, { commitOnSignature: true }), job = await propose(s);
  // The commitment lands in the Agreement's own block.
  s.f.local.controls.timestamp = s.f.controls.agreement.receipt.blockRef.timestamp;
  assertAnswered(await postEarly(s, job), 'commitment-held');
  const held = s.effects(), anchored = s.f.controls.agreement, broken = structuredClone(anchored);
  const signature = broken.artifact.signatures[0].value;
  broken.artifact.signatures[0].value = (signature[0] === 'A' ? 'B' : 'A') + signature.slice(1);
  // A missing Agreement is a definite refusal; the other one-sided readbacks leave the outcome uncertain.
  const notAnchored = (answer, label) => assert.deepEqual({ status: answer.status, signed: answer.signed, body: answer.body },
    { status: 422, signed: true, body: { error: 'agreement_not_anchored', message: 'the buyer has not anchored the Agreement' } }, label);
  const oneSided = {
    'Agreement absent': [() => { s.f.controls.agreement = null; }, notAnchored],
    'Agreement signature invalid': [() => { s.f.controls.agreement = broken; }, assertUncertain],
    'commitment unavailable': [() => { s.f.controls.agreement = anchored; s.f.local.controls.read = () => ({ status: 'indeterminate', reason: 'TEST commitment read unavailable' }); }, assertUncertain],
  };
  for (const [label, [apply, assertAnswer]] of Object.entries(oneSided)) {
    apply();
    assertAnswer(await s.post(PATHS.commitments, { jobId: job.jobId }, job), label);
    const session = s.agent.durableSessionOf(job.jobId);
    assert.deepEqual({ held: session.signatureCommitmentHeld, committed: session.commitment !== undefined }, { held: true, committed: false }, label);
  }
  s.f.local.controls.read = (row) => row;
  assertAnswered(await s.post(PATHS.commitments, { jobId: job.jobId }, job), 'committed');
  assert.ok(s.agent.durableSessionOf(job.jobId).commitment, 'both readbacks verified release the commitment');
  assert.deepEqual(delta(s, held), NONE);
});

test('Manual mode: an ephemeral seller refuses early commitment before a signature or CREATE', async (t) => {
  const f = await commitmentFixture(t, { early: true });
  await assert.rejects(f.open({ durableDirectory: undefined, commitOnSignature: true }), (error) => error.constructor === TypeError && error.message === 'commitment on signature requires durable seller state');
  assert.equal(f.signed.length, 0);
  assert.equal(f.local.writes.length, 0);
});

test('Manual mode: a repeated authenticated early commitment returns the retained result with one signature and one CREATE', async (t) => {
  const s = await earlySeller(t, { commitOnSignature: true }), job = await propose(s), before = s.effects();
  const first = await postEarly(s, job);
  assertAnswered(first, 'commitment-held');
  assert.deepEqual(delta(s, before), ONE_EACH);
  const succeeded = s.effects();
  for (let repeat = 0; repeat < 3; repeat++) {
    const again = await postEarly(s, job);
    assert.deepEqual({ status: again.status, signed: again.signed, body: again.body }, { status: 200, signed: true, body: first.body });
    assert.deepEqual(delta(s, succeeded), NONE, 'a repeat with a new nonce neither signs nor publishes again');
  }
});

// The installed host (its own capabilities, started by the packed package in the consumer made by `npm run seller:prepare`) is asked by
// installed-seller-host.mjs in its `--early-route-probe` mode, under the unshipped guard loader. The ordinary commitment route's signed
// refusal shows that the host routes commitments to its agent; the early route is not there at all.
test('the installed seller host does not serve the early commitment route and refuses an unknown job on the ordinary commitment route with a signed answer', { timeout: INSTALLED_RUN_TIMEOUT_MS * 2 }, (t) => {
  assert.ok(process.env.DACS_SELLER_SMOKE_DIR, 'set DACS_SELLER_SMOKE_DIR to a directory made by npm run seller:prepare -- <dir>');
  const app = realpathSync(process.env.DACS_SELLER_SMOKE_DIR);
  assert.equal(staleSetupReason(app), null, 'setup must provision these exact sources, lock and runtime');
  // The probe and the helper it imports go in a directory of the consumer, so they import only its installed packages.
  const work = mkdtempSync(join(app, 'early-route-probe-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  for (const helper of ['installed-seller-host.mjs', 'signed-buyer-driver.mjs']) copyFileSync(fileURLToPath(new URL(`./helpers/${helper}`, import.meta.url)), join(work, helper));
  const installedGuard = pathToFileURL(realpathSync(join(app, 'node_modules', '@kynesyslabs', 'dacs-seller', 'src', 'kit-operation-guard.mjs'))).href;
  const register = join(work, 'register-kit-guard-fixture.mjs');
  writeFileSync(register, `import { registerKitGuardFixture } from ${JSON.stringify(new URL('./helpers/kit-guard-fixture.mjs', import.meta.url).href)};\nregisterKitGuardFixture([${JSON.stringify(installedGuard)}]);\n`);
  const child = spawnSync(process.execPath, [join(work, 'installed-seller-host.mjs'), '--early-route-probe'], { cwd: app, encoding: 'utf8', timeout: INSTALLED_RUN_TIMEOUT_MS,
    env: { PATH: process.env.PATH, TMPDIR: work, NODE_OPTIONS: `--import=${pathToFileURL(register).href}` } });
  assert.equal(child.status, 0, `the installed probe failed\n${child.stdout}\n${child.stderr}`);
  const answer = JSON.parse(child.stdout.trim().split('\n').at(-1));
  assert.deepEqual({ started: answer.started, status: answer.signatureStatus, body: answer.signatureBody, signed: answer.signatureSigned },
    { started: true, status: 404, body: { error: 'not_found' }, signed: false }, 'the early route is not mounted');
  assert.deepEqual({ status: answer.commitmentStatus, error: answer.commitmentBody.error, verified: answer.commitmentVerified }, { status: 404, error: 'peer_unknown_job', verified: true },
    'the ordinary route answers with the buyer-verified signed refusal for a job it was never offered');
});
