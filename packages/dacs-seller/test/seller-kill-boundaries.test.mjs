// The KILL file at every seller boundary: the composed host's routes, the challenge ledger, the effect boundary, the wallet's
// signature-to-broadcast span and a read-time CREATE recovery. Each stop is a real `<dataDirectory>/KILL` entry read by the kit's
// check; a step is reached with the barrier hooks the effect-boundary tests use (a parked read, a node read, a signer callback).
// The operation suspensions a stop leaves are asserted through the store's own report (suspensionState) and the next pass's refusal.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import DatabaseSync from 'better-sqlite3';
import { canonicalize, finalizeFixedPriceAgreementContributions, fixedPriceAgreementLogicalAddress, generateCanonicalJobId, identityBundleHash, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_DISCOVERY_PATH, DACS_SELLER_HTTP_HEADER, DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
// First of the local modules: it installs the purchase-admission double, so every source module below is imported after it.
import { agreementRequest } from '../../dacs-client/test/helpers/tp1-node-fixture.mjs';

const { commitmentFixture, paymentEvidenceFor, withoutPaymentEvidence } = await import('./helpers/commitment-fixture.mjs');
const { KIT_TP1_VET_MODE } = await import('./helpers/seller-vet-mode.mjs');
const { proposalForInput } = await import('./helpers/proposal-admission-fixture.mjs');
const { NOW, buyer, fixtureRecord, seller } = await import('./helpers/protocol-fixture.mjs');
const { agreementInput, contributionVerifier } = await import('../src/dacs/purchase-protocol.mjs');
const { fixtureIdentityBundle } = await import('./fixtures/listings.mjs');
const { enrollment, scriptedNode, testWalletSession } = await import('./helpers/kit-wallet-session.mjs');
const { FIXTURE_ENDPOINT, wireBuyer } = await import('./helpers/wire-buyer.mjs');
const { LISTING_AUTHORITY, proxyListener } = await import('./helpers/listener-host.mjs');
const { integrityRoleOf, readOnlyRoleOf } = await import('./helpers/agent-signing.mjs');
const { hostBuyer } = await import('./helpers/host-context-client.mjs');
const { SIGNED_BYTES, ebWorld, flush, gate, resumeSuspended } = await import('./helpers/effect-boundary-fixture.mjs');
const { signSdkCreate } = await import('./helpers/anchor-isolated-fixture.mjs');
const { privateDataDirectory, spyTransactionSignatures } = await import('./helpers/seller-node-wallet-world.mjs');
const { anchorOptions, anchorSubstitute, importSpiedWalletSession } = await import('./helpers/artifact-anchor-spy.mjs');
const { challengeWorld, watchSql } = await import('./helpers/challenge-route-fixture.mjs');
const { JOB: CONTEXT_JOB, JOB2: CONTEXT_JOB2, contextWireWorld } = await import('./helpers/context-wire-world.mjs');
const { SellerAgentError } = await import('../src/dacs/seller-agent.mjs');
const { walletSessionWorld } = await import('./helpers/seller-wallet-session-world.mjs');
const { countedKeyRoles } = await import('./helpers/counted-key-roles.mjs');
const { inventory, killedDirectory, passOver, paymentEvidenceUnderKill, finalPauseSubcases } = await import('./helpers/effect-path-controls.mjs');
const { LOCAL: KEY_LOCAL, discoveryPayload, testBinding: keyTestBinding, wire: wireApi } = await import('./helpers/seller-key-fixture.mjs');
const guard = await import('../src/kit-operation-guard.mjs');
const { SELLER_STATE_SIGNING_DOMAIN } = await import('../src/dacs/seller-durable-state.mjs');
const { createStopCheck, killState } = await import('../src/kill-switch.mjs');
const { startSellerHost } = await import('../src/host.mjs');
const { createSellerChallengeLedger } = await import('../src/dacs/seller-challenge-ledger.mjs');
const { WRITE_FEE_CEILING_OS } = await import('../src/dacs/effect-boundary.mjs');
const { SELLER_PROFILE } = await import('../src/dacs/session-admission.mjs');
const { createSellerCreatePass } = await import('../src/devnet-demo/create-pass.mjs');
const { requestStop } = await import('../src/devnet-demo/stop-request.mjs');
const { NEVER } = await import('./helpers/effect-boundary-fixture.mjs');
const { DEFAULT_HISTORY_IO, MAX_RECORD_BYTES, createAppendOnlyLanes } = await import('../src/dacs/effect-history.mjs');
const { WireError } = await import('@kynesyslabs/dacs/wire');
const { MAX_SUSPENSION_RECORDS, suspensionState } = await import('../src/dacs/operation-suspension.mjs');
const { killableListingWorld, storeOver, suspensionLines } = await import('./helpers/suspension-world.mjs');
const { authorizedControl } = await import('./helpers/seller-publish-listing.mjs');
const { DRIVERS, PATH_OWNERS, SUSPENDED_OPERATION, SUSPENSION_LANE, applyPowerLoss, tracedIo, uncovered } = await import('./helpers/effect-path-owners.mjs');
const { MONOTONIC_CLOCK, TEST_PASS_SESSION, testEffectBoundary, testRunCreate } = await import('./helpers/agent-signing.mjs');
const { signInPass } = await import('../src/devnet-demo/wallet-signature-pass.mjs');
const { journalOverPass } = await import('./helpers/payment-evidence-test-journals.mjs');
const { evidenceInput, sellerWalletWorld } = await import('./helpers/seller-node-wallet-world.mjs');
const { evidenceAt, executeCounts } = await import('./helpers/effect-path-controls.mjs');
const { PAST_LEASE_MS, resumeHostWorld, resumeJob } = await import('./helpers/seller-resume-host-world.mjs');
const { manualApprovalFor } = await import('./helpers/seller-wallet-session-world.mjs');
// A retained CREATE the source reports pending, so a read-time resend is open (as devnet-storage-write-recovery.test.mjs builds it).
const { RETAINED_JOB, countedRunCreate, pendingCreate, recoveryHost } = await import('./helpers/retained-create-recovery.mjs');

const PROPOSALS = '/dacs/v1/agreements/proposals';
const STATE = '/dacs/v1/agreements/state';
const COMMITMENTS = DACS_SELLER_HTTP_PATHS.commitments;
const BUYER = { claim: buyer.claim, sign: buyer.signBytes };
const SELLER = { claim: seller.claim, sign: seller.signBytes };
const RUNNING_AS_ROOT = process.getuid?.() === 0;
const digest = (label) => createHash('sha256').update(String(label)).digest('hex');
const jobFor = (label) => generateCanonicalJobId({ timestamp: NOW, entropy: createHash('sha256').update(String(label)).digest().subarray(0, 10) });
const settled = (promise) => promise.then((value) => ({ value }), (error) => ({ error }));

// A private data directory with the KILL controls over it.
function killDirectory(t) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-kill-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const kill = join(directory, 'KILL');
  return { directory, isStopped: createStopCheck(directory), createKill: () => writeFileSync(kill, ''), removeKill: () => rmSync(kill, { recursive: true, force: true }) };
}

// ---------------------------------------------------------------- the composed host

// The seller key's three roles, each counted on its own: effect signatures, read-only answers and integrity records.
function countedRoles(counts) {
  const role = (name) => ({ claim: seller.claim, sign: (bytes) => { counts[name] += 1; return seller.signBytes(bytes); } });
  const roles = role('effect');
  roles.integritySigner = integrityRoleOf(role('integrity'));
  roles.readOnlyAnswerSigner = readOnlyRoleOf(role('readOnly'));
  return roles;
}

// A started host over the commitment fixture. `node.intercept` sees each authority read the host makes through its wallet session.
async function killHost(t) {
  const f = await commitmentFixture(t, { vetMode: KIT_TP1_VET_MODE, publicEndpoint: FIXTURE_ENDPOINT });
  const dataDirectory = realpathSync(await mkdtemp(join(tmpdir(), 'TEST-kill-host-')));
  // The host builds its own ledger and directory and fixes its Vet mode; without the early commitment setting that route is unmounted.
  const { nativeArtifactAnchor, ...config } = f.config;
  for (const name of ['challengeLedger', 'durableDirectory', 'commitOnSignature', 'vetMode']) delete config[name];
  const counts = { effect: 0, integrity: 0, readOnly: 0 };
  const node = scriptedNode();
  const hosts = [];
  // The host's anchor, seen from the host: each retained read with whether it asked for a resend and each publication. With
  // `anchor.pending` set to a `pendingCreate`, the commitment CREATE an earlier process retained is read through the shipped anchor over
  // that fixture, whose stop check is this host's: the anchor's own stop decides whether a resend is made, and the fixture counts them.
  const anchor = { pending: null, beforeRead: null, reads: [], publishes: [] };
  const isStopped = createStopCheck(dataDirectory);
  const spiedAnchor = { ...nativeArtifactAnchor,
    publish: async (input) => { anchor.publishes.push(input.artifactKind); return nativeArtifactAnchor.publish(input); },
    readRetained: async (input, readOptions) => {
      anchor.beforeRead?.();
      anchor.reads.push({ artifactKind: input.artifactKind, resend: readOptions?.resend === true });
      if (anchor.pending && input.artifactKind === 'FinalityCommitmentRecord') return anchor.pending.readWith(readOptions);
      return nativeArtifactAnchor.readRetained(input, readOptions);
    } };
  // Each start is in the factory form; the factory opens the wallet-session port over the one scripted node and the payment-evidence journal under the lease.
  const options = { dataDirectory, buildCapabilities: async (lease) => ({ ...withoutPaymentEvidence(config), ...paymentEvidenceFor(lease), signer: countedRoles(counts), artifactAnchor: spiedAnchor,
    walletSession: testWalletSession({ node }).walletSession, participantImplementations: enrollment(), listener: proxyListener(), now: () => NOW }) };
  t.after(async () => { for (const host of hosts) await host.close().catch(() => {}); await rm(dataDirectory, { recursive: true, force: true }); });
  const kill = join(dataDirectory, 'KILL');
  const storeRead = (sql, ...args) => {
    const db = new DatabaseSync(join(dataDirectory, 'transport', 'transport.sqlite'), { readonly: true });
    try { return db.prepare(sql).all(...args); } finally { db.close(); }
  };
  return { f, counts, node, anchor, dataDirectory, storeRead, isStopped,
    start: async () => { const host = await startSellerHost(options); hosts.push(host); return host; },
    createKill: () => writeFileSync(kill, ''),
    removeKill: () => rmSync(kill, { recursive: true, force: true }),
    reservation: (jobId, route = PROPOSALS) => storeRead('SELECT state FROM kit_reservations WHERE jobId = ? AND route = ?', jobId, route)[0] ?? null,
    challenges: (jobId) => storeRead('SELECT state FROM kit_challenges WHERE jobId = ?', jobId),
    effects: () => counts.effect };
}

const post = (host, path, { method = 'POST', headers = {}, text } = {}) => new Promise((resolve, reject) => {
  const sent = httpRequest(`${host.url}${path}`, { method, headers: { host: LISTING_AUTHORITY, ...headers } }, (res) => {
    const chunks = [];
    res.on('data', (chunk) => chunks.push(chunk));
    res.on('end', () => resolve({ status: res.statusCode, header: res.headers[DACS_SELLER_HTTP_HEADER], bytes: Buffer.concat(chunks) }));
  });
  sent.on('error', reject);
  sent.end(text);
});
const postSigned = async (host, signed) => ({ ...await post(host, signed.payload.path, { headers: { 'content-type': 'application/json', [DACS_SELLER_HTTP_HEADER]: signed.header }, text: signed.text }), payload: signed.payload });

// A job whose context is admitted over the host's wire; `propose()` signs a fresh proposal request, `state()` a state read.
async function admittedJob(w, host, label) {
  const jobId = jobFor(label);
  const body = await w.f.proposal(host, jobId);
  const { agreementHash } = body.transportIdentity;
  const buyerWire = await wireBuyer({ buyer: BUYER, seller: SELLER, listingPin: host.listingPin, clock: () => NOW });
  const verify = (answer) => buyerWire.authentication(() => null).verifyResponse(answer.payload, { header: answer.header, status: answer.status, responseBytes: answer.bytes });
  return { jobId, verify,
    propose: () => buyerWire.signRequest(PROPOSALS, body, { jobId, agreementHash }),
    state: (stateJob = jobId) => buyerWire.signRequest(STATE, { transportIdentity: { jobId: stateJob, buyer: buyer.claim, seller: seller.claim, agreementHash } }, { jobId: stateJob, agreementHash }),
    // The read of the job's whole Agreement identity: once the proposal is answered, it carries the seller's co-signature.
    cosignedState: () => buyerWire.signRequest(STATE, { transportIdentity: body.transportIdentity }, { jobId, agreementHash }),
    // The signed request that asks the seller to commit the job: an effect route, whose commitment CREATE the anchor retains.
    commit: () => buyerWire.signRequest(COMMITMENTS, { jobId }, { jobId, agreementHash }),
    // The buyer's anchoring of the Agreement both parties signed, which the commit route needs; `answer` is the seller's proposal answer.
    anchorAgreement: async (answer) => {
      const agreement = await finalizeFixedPriceAgreementContributions(body.proposal.plan, [body.proposal.buyerContribution, JSON.parse(answer.bytes).contribution], contributionVerifier);
      w.f.controls.agreement = fixtureRecord(fixedPriceAgreementLogicalAddress(agreement.jobId), agreement, buyer);
    } };
}
const refusalOf = (answer) => JSON.parse(answer.bytes).error;
// A signed proposal for a job whose context the host never admitted: a new purchase.
async function newProposal(host, listing, jobId) {
  const body = await proposalForInput(agreementInput({ jobId, listing, buyerBundle: fixtureIdentityBundle(buyer, NOW), generatedAt: NOW }), seller.claim);
  const buyerWire = await wireBuyer({ buyer: BUYER, seller: SELLER, listingPin: host.listingPin, clock: () => NOW });
  return buyerWire.signRequest(PROPOSALS, body, { jobId, agreementHash: body.transportIdentity.agreementHash });
}

test('KILL before approval: zero signatures and transmissions, and the route answers a signed seller_stopped 503', async (t) => {
  const w = await killHost(t), host = await w.start();
  const job = await admittedJob(w, host, 'before-approval');
  w.createKill();
  const effects = w.effects(), readOnly = w.counts.readOnly;
  const answer = await postSigned(host, await job.propose());
  assert.deepEqual([answer.status, refusalOf(answer)], [503, 'seller_stopped']);
  await job.verify(answer);
  assert.equal(w.counts.readOnly, readOnly + 1, 'the refusal is signed by the read-only role');
  assert.equal(w.effects(), effects, 'no effect signature');
  assert.equal(w.reservation(job.jobId), null, 'nothing was reserved');
  assert.deepEqual(w.node.calls.filter((message) => message !== 'getBlockByNumber'), [], 'nothing was sent to the node');
});

test('KILL after approval and before signing: zero signatures', async (t) => {
  const w = await killHost(t), host = await w.start();
  const job = await admittedJob(w, host, 'after-approval');
  const effects = w.effects();
  // The first authority read once the route has reserved the request: the effect pass's own read, before its signature.
  w.node.intercept = () => { if (w.reservation(job.jobId) !== null) { w.node.intercept = null; w.createKill(); } return null; };
  const answer = await postSigned(host, await job.propose());
  assert.equal(answer.status, 503, answer.bytes.toString());
  assert.notEqual(w.reservation(job.jobId), null, 'the route admitted the request before KILL appeared');
  assert.equal(w.effects(), effects, 'the pass made no effect signature after KILL appeared');
});

test('KILL after signing and before broadcast: signed-held, zero transmissions', async (t) => {
  const world = await walletSessionWorld(t);
  const kill = join(world.directory, 'KILL');
  const isStopped = createStopCheck(world.directory);
  const signatures = await spyTransactionSignatures(t.mock, () => writeFileSync(kill, ''));
  const { effectBoundary, session } = await world.finalize(isStopped);
  const { runCreate } = createSellerCreatePass({ effectBoundary, session, stopped: isStopped, feeCeilingOs: WRITE_FEE_CEILING_OS.toString(), clock: world.options.clock });
  const wallet = session.walletFactory({ anchorJournal: session.artifactJournal });
  const request = await agreementRequest({ session: { wallet }, node: world.node });
  const sends = () => world.node.reads.filter((read) => read === 'confirmTx' || read === 'broadcastTx');
  const op = { operationId: 'demo/artifact/TEST-kill-after-signing', lane: 'seller-wallet', operationClass: 'job-create', currentAuthorization: () => true };
  const outcome = await settled(runCreate(op, () => wallet.request(request)));
  assert.ok(outcome.error !== undefined || outcome.value?.success === false, 'the CREATE was not sent');
  assert.equal(signatures.length, 1, 'the CREATE was signed once');
  assert.deepEqual(sends(), [], 'nothing was confirmed or broadcast');
  // The signed CREATE stays held: removing KILL resends nothing on its own.
  rmSync(kill);
  await flush();
  assert.deepEqual(sends(), [], 'removing KILL resends nothing');
  assert.equal(signatures.length, 1, 'and signs nothing again');

  // The effect boundary's own signature (the Listing, Vet and identity signatures and the payment-evidence CREATE): KILL created as the
  // signer returns leaves the signed record and a signed-held record with the stop as its cause, and sends nothing.
  const e = await ebWorld(t), stop = killDirectory(t);
  e.control.stopHook = () => stop.isStopped();
  const first = e.build();
  const signThenKill = () => { const bytes = e.sign()(); stop.createKill(); return bytes; };
  await assert.rejects(first.boundary.pass(e.op(), signThenKill, e.send()), { code: 'seller_stopped' });
  assert.deepEqual([e.counts.signer, e.counts.transport], [1, 0], 'signed once, nothing sent');
  const held = await first.history.read('lane-1');
  assert.deepEqual(held.map((record) => record.state), ['signed', 'signed-held'], 'the signature was recorded, then held');
  assert.equal(held[1].cause.code, 'seller_stopped', 'it was held for the stop');
  assert.equal(held[1].artifactHash, held[0].artifactHash, 'the held record names the signed bytes');
  assert.deepEqual(Buffer.from(held[0].bytes, 'base64'), Buffer.from(SIGNED_BYTES), 'the signed bytes are kept for readback');
  // The later readback, after a restart with KILL still present: the same two records, a retry refused, nothing signed or sent.
  const restarted = e.build();
  assert.deepEqual(await restarted.history.read('lane-1'), held, 'the readback finds the held record unchanged');
  await assert.rejects(restarted.boundary.pass(e.op(), e.sign(), e.send()), { code: 'seller_stopped' });
  assert.deepEqual([e.counts.signer, e.counts.transport], [1, 0], 'a retry under KILL signs and sends nothing');
  // The stop suspended the operation. Once KILL is removed and an explicit resume clears that, the retry uses the kept bytes and signs nothing new.
  stop.removeKill();
  await assert.rejects(restarted.boundary.pass(e.op(), e.sign(), e.send()), { code: 'seller_stopped', cause: 'operation_suspended' });
  await resumeSuspended(restarted.suspensions, 'op-1');
  await restarted.boundary.pass(e.op(), e.sign(), e.send());
  assert.equal(e.counts.signer, 1, 'the retry signed nothing new');
  assert.deepEqual(e.sent, [Uint8Array.from(SIGNED_BYTES)], 'the kept bytes were sent once');

  // The artifact anchor's CREATE: KILL appears as the wallet's signature returns. The signed transaction stays in the source journal under
  // its hash, a read under KILL answers its readback and sends or records nothing, a passive read after KILL is removed sends nothing, and
  // only the explicit authorized resend sends the kept transaction, once.
  const anchorStop = killDirectory(t);
  const p = await pendingCreate(t, anchorStop.isStopped, { afterSign: anchorStop.createKill });
  const kept = await p.w.sourceJournal.get(`source/${RETAINED_JOB}`);
  assert.deepEqual([kept.stage, kept.hash], ['signed', p.signed.hash], 'the signed CREATE is kept under its hash');
  assert.equal(typeof (await p.read()).status, 'string', 'a read under KILL answers its readback');
  assert.deepEqual([p.counts.runCreates, p.counts.recoveries, p.resends.length, p.recoveryRow()], [0, 0, 0, null], 'nothing was sent or recorded under KILL');
  anchorStop.removeKill();
  assert.equal(typeof (await p.passive()).status, 'string');
  assert.deepEqual([p.counts.recoveries, p.resends.length], [0, 0], 'a passive read after KILL is removed sends nothing');
  await p.read();
  assert.deepEqual(p.resends.map((sent) => sent.hash), [p.signed.hash], 'the authorized resend sends the kept transaction, once');
});

test('KILL during recovery: readback only', async (t) => {
  // A restarted host with KILL present answers signed readback and refuses effects.
  const w = await killHost(t);
  const first = await w.start();
  const job = await admittedJob(w, first, 'recovery');
  assert.equal((await postSigned(first, await job.propose())).status, 200);
  await first.close();
  w.createKill();
  const restarted = await w.start();
  const effects = w.effects();
  const state = await postSigned(restarted, await job.state());
  assert.equal(state.status, 200, state.bytes.toString());
  await job.verify(state);
  assert.equal(refusalOf(await postSigned(restarted, await job.propose())), 'seller_stopped');
  assert.equal(w.effects(), effects, 'the restarted host made no effect signature');

  // The composed host restarted over an eligible retained CREATE: the job's commitment CREATE is pending at the host's anchor, so a
  // commit request that reaches the anchor asks it for the one authorized resend. With KILL present the signed read is answered and the
  // commit request is refused before the anchor is asked; without KILL the same request makes the resend.
  for (const withKill of [true, false]) {
    const held = await killHost(t), earlier = await held.start();
    const retained = await admittedJob(held, earlier, `recovery-retained-${withKill}`);
    await retained.anchorAgreement(await postSigned(earlier, await retained.propose()));
    held.anchor.pending = await pendingCreate(t, held.isStopped);
    await earlier.close();
    if (withKill) held.createKill();
    const tables = ['kit_reservations', 'kit_job_holds', 'kit_context_admissions'];
    const rowsOf = () => JSON.stringify(tables.map((name) => held.storeRead(`SELECT * FROM ${name} ORDER BY 1`)));
    const executes = () => held.node.calls.filter((message) => message === 'confirmTx' || message === 'broadcastTx').length;
    const [rows, sent, signed] = [rowsOf(), executes(), held.effects()];
    const later = await held.start();
    const readback = await postSigned(later, await retained.state());
    assert.equal(readback.status, 200, readback.bytes.toString());
    await retained.verify(readback);
    const replay = await postSigned(later, await retained.commit());
    const resendReads = held.anchor.reads.filter((read) => read.resend);
    if (withKill) {
      assert.deepEqual([replay.status, refusalOf(replay)], [503, 'seller_stopped'], 'the commit request is refused under KILL');
      await retained.verify(replay);
      assert.deepEqual([held.anchor.reads, held.anchor.pending.resends, held.anchor.publishes], [[], [], []], 'the anchor was not asked to read, resend or publish');
      assert.equal(rowsOf(), rows, 'no reservation, hold or admission row changed');
    } else {
      assert.equal(resendReads.length, 1, 'without KILL the same request asks the anchor for a resend');
      assert.equal(held.anchor.pending.resends.length, 1, 'and the anchor makes the one authorized resend');
    }
    assert.equal(executes(), sent, 'nothing was confirmed or broadcast');
    assert.equal(held.effects(), signed, 'no effect signature');
  }

  // A read of a retained CREATE whose resend conditions hold makes no send and records no recovery intent while KILL is present.
  const stop = killDirectory(t);
  const p = await pendingCreate(t, stop.isStopped);
  stop.createKill();
  let asked = 0;
  const out = await p.read(async () => { asked++; return true; });
  assert.equal(typeof out.status, 'string', 'the read answers its readback');
  assert.deepEqual([asked, p.counts.runCreates, p.counts.recoveries, p.recoveryRow()], [0, 0, 0, null]);
  stop.removeKill();
  await p.read();
  assert.equal(p.resends.length, 1, 'with KILL removed the read resends once');
});

test('the wallet session gives its composed anchor the host\'s stop check: a retained CREATE eligible for resend is read back with no resend asked, no intent written and nothing sent while KILL is present, and resends once without it', async (t) => {
  const { createSellerWalletSession: spiedPort } = await importSpiedWalletSession();
  const world = await walletSessionWorld(t, { createPort: spiedPort });
  const composed = anchorOptions.length;
  await world.finalize(createStopCheck(world.directory));
  const p = await pendingCreate(t, anchorOptions[composed].stopped);
  const kill = join(world.directory, 'KILL');
  writeFileSync(kill, '');
  let asked = 0;
  const out = await p.read(async () => { asked++; return true; });
  assert.equal(typeof out.status, 'string', 'the read answers its readback');
  assert.deepEqual([asked, p.counts.runCreates, p.counts.recoveries, p.recoveryRow()], [0, 0, 0, null], 'nothing was asked, recorded or sent');
  rmSync(kill);
  await p.read();
  assert.equal(p.resends.length, 1, 'with KILL removed the read resends once');
});

test('a restart with KILL present leaves every unfinished context row, hold, slot and reservation as it was and closes only the lost validation, with no effect signature and no wallet request; the same restart without KILL ends a running row', async (t) => {
  const tables = ['kit_context_admissions', 'kit_job_holds', 'kit_slot_retirements', 'kit_reservations'];
  const snapshot = (w) => JSON.stringify(tables.map((name) => w.storeRead(`SELECT * FROM ${name} ORDER BY 1`)));
  const stateOf = (w, jobId) => w.storeRead('SELECT state FROM kit_context_admissions WHERE jobId = ?', jobId)[0]?.state;
  const executes = (w) => w.node.calls.filter((message) => message === 'confirmTx' || message === 'broadcastTx').length;
  for (const withKill of [true, false]) {
    const w = await killHost(t), first = await w.start();
    const job = await admittedJob(w, first, `restart-sweep-${withKill}`);
    // A challenge attempt the earlier process committed and never closed.
    const attemptedJob = jobFor(`restart-attempt-${withKill}`);
    assert.equal((await (await hostBuyer(first, w.f.listing, {})).challenge(attemptedJob)).status, 200);
    await first.close();
    // The earlier process stopped with the job's context step running.
    const db = new DatabaseSync(join(w.dataDirectory, 'transport', 'transport.sqlite'));
    try {
      db.prepare("UPDATE kit_context_admissions SET state = 'running', record = json_remove(json_set(record, '$.state', 'running'), '$.contextOutcome') WHERE jobId = ?").run(job.jobId);
      db.prepare("UPDATE kit_challenges SET state = 'attempted', owner = ?, presentationHash = ?, attemptedAt = ? WHERE jobId = ?").run(JSON.stringify({ generation: 'TEST-earlier-process' }), digest('attempt'), NOW, attemptedJob);
    } finally { db.close(); }
    if (withKill) w.createKill();
    const [effects, before, executed] = [w.effects(), snapshot(w), executes(w)];
    await w.start();
    if (withKill) {
      assert.equal(stateOf(w, job.jobId), 'running', 'the stopped startup sweep left the running row');
      assert.equal(snapshot(w), before, 'and every row, hold, slot and reservation as it was');
    } else assert.notEqual(stateOf(w, job.jobId), 'running', 'the unstopped startup sweep ended the leftover row');
    const lost = w.storeRead("SELECT state, json_extract(failure, '$.code') AS code FROM kit_challenges WHERE jobId = ?", attemptedJob);
    assert.deepEqual(lost, [{ state: 'failed', code: 'validator_lost' }], 'the lost validation closes in both runs: that write grants no effect');
    assert.equal(w.effects(), effects, 'the restart made no effect signature');
    assert.equal(executes(w), executed, 'and no wallet request');
  }
});

test('KILL with a committed job in drain blocks its effects; the same drain without KILL continues it', async (t) => {
  for (const withKill of [true, false]) {
    const w = await killHost(t), host = await w.start();
    const job = await admittedJob(w, host, `drain-${withKill}`);
    const effects = w.effects();
    let closing = null;
    w.node.intercept = () => {
      if (w.reservation(job.jobId) === null) return null;
      w.node.intercept = null;
      closing = host.close();
      if (withKill) w.createKill();
      return null;
    };
    const answer = await postSigned(host, await job.propose());
    await closing;
    if (withKill) {
      assert.equal(answer.status, 503, answer.bytes.toString());
      assert.equal(w.effects(), effects, 'KILL blocked the drained job\'s effect signature');
    } else {
      assert.equal(answer.status, 200, answer.bytes.toString());
      assert.ok(w.effects() > effects, 'the drain ran the job to its outcome');
    }
  }
  // An ordinary close() is not a stop. A retained stage already served but not yet reserved when close() starts keeps the serving
  // window open and drains to its outcome; a new purchase parked in its envelope's authority read is refused seller_not_ready.
  for (const retained of [true, false]) {
    const w = await killHost(t), host = await w.start();
    const label = `served-before-close-${retained}`;
    const job = retained ? await admittedJob(w, host, label) : null;
    const signed = retained ? await job.propose() : await newProposal(host, w.f.listing, jobFor(label));
    const jobId = signed.payload.jobId;
    const parked = gate();
    w.node.intercept = async () => { w.node.intercept = null; await parked.arrive(); return null; };
    const answering = postSigned(host, signed);
    await parked.reached;
    const closing = host.close();
    parked.release();
    const answer = await answering;
    await closing;
    if (retained) {
      assert.equal(answer.status, 200, answer.bytes.toString());
      assert.notEqual(w.reservation(jobId), null, 'the retained stage was reserved and ran');
    } else {
      assert.deepEqual([answer.status, refusalOf(answer)], [503, 'seller_not_ready']);
      assert.equal(w.reservation(jobId), null, 'the new purchase reserved nothing');
    }
    await (await wireBuyer({ buyer: BUYER, seller: SELLER, listingPin: host.listingPin, clock: () => NOW })).authentication(() => null)
      .verifyResponse(answer.payload, { header: answer.header, status: answer.status, responseBytes: answer.bytes });
  }
});

// ---------------------------------------------------------------- the challenge ledger

const PIN = { listingId: 'listing', version: 1, contentHash: digest('listing') };
const PROFILE = { standardRevision: SELLER_PROFILE.standardRevision, documentVersions: SELLER_PROFILE.documentVersions };
const LEDGER_BUYER = `did:demos:agent:${digest('TEST ledger buyer')}`;
const LEDGER_SELLER = `did:demos:agent:${digest('TEST ledger seller')}`;
const SCOPE = digest('TEST scope');
const LIVE = { assertStillLive() {} };

// The ledger over one SQLite file; `open(generation)` is a process (a second generation is a restart).
function ledgerWorld(t, stopped) {
  const directory = mkdtempSync(join(tmpdir(), 'TEST-kill-ledger-'));
  const db = new DatabaseSync(join(directory, 'ledger.sqlite'));
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
  const transaction = (run) => { db.exec('BEGIN IMMEDIATE'); try { const result = run(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; } };
  const open = (generation = 'TEST-generation-1') => createSellerChallengeLedger({ db, transaction, now: () => NOW, generation, sessionState: () => null,
    admissionCounts: () => ({ contextRecords: 0, starts: 0, buyerStarts: () => 0 }), ready: () => true, stopped });
  const bundleOf = (nonce) => ({ presentedBy: LEDGER_BUYER, sessionNonce: nonce, presentation: { kind: 'fixture' } });
  const inputOf = (jobId, nonce) => ({ nonce, jobId, buyer: LEDGER_BUYER, challengeScopeHash: SCOPE, presentationHash: sha256Hex(canonicalize(bundleOf(nonce))), path: 'context' });
  const recordOf = (ledger, jobId, nonce) => {
    const bundle = bundleOf(nonce), bundleHash = identityBundleHash(bundle);
    return { buyerBundleText: canonicalize(bundle), buyerBundleHash: bundleHash, admittedAt: NOW,
      admission: { disposition: 'admitted', jobId, buyer: LEDGER_BUYER, buyerBundleHash: bundleHash, listingPin: PIN,
        participants: [{ role: 'buyer', claim: LEDGER_BUYER, ...PROFILE }, { role: 'seller', claim: LEDGER_SELLER, ...PROFILE }] },
      firstAdmission: { challengeExpiresAt: ledger.retained(nonce).expiresAt, generatedAt: NOW, checkedAt: NOW } };
  };
  const rows = () => db.prepare('SELECT jobId, state, failure, presentationHash FROM kit_challenges ORDER BY jobId').all();
  const bindings = () => db.prepare('SELECT jobId FROM kit_job_bindings').all().map((row) => row.jobId);
  return { open, inputOf, recordOf, rows, bindings };
}

test('KILL refuses challenge issuance before any ledger write, and an attempt it refuses uses up its own challenge alone', async (t) => {
  const stop = killDirectory(t);
  const l = ledgerWorld(t, stop.isStopped), ledger = l.open();
  stop.createKill();
  assert.throws(() => ledger.issue({ jobId: jobFor('issue'), buyer: LEDGER_BUYER }, SCOPE, LIVE), { code: 'seller_stopped', status: 503 });
  assert.deepEqual(l.rows(), [], 'a stopped issuance writes no row');
  stop.removeKill();
  const { sessionNonce: open } = ledger.issue({ jobId: jobFor('attempt'), buyer: LEDGER_BUYER }, SCOPE, LIVE);
  const { sessionNonce: replayed } = ledger.issue({ jobId: jobFor('replay'), buyer: LEDGER_BUYER }, SCOPE, LIVE);
  assert.equal(ledger.attempt(l.inputOf(jobFor('replay'), replayed)).kind, 'validate');
  const before = l.rows();
  stop.createKill();
  assert.deepEqual(ledger.attempt(l.inputOf(jobFor('attempt'), open)), { kind: 'refused', code: 'seller_stopped', status: 503 });
  const replay = ledger.attempt(l.inputOf(jobFor('replay'), replayed));
  assert.notEqual(replay.code, 'seller_stopped', 'an attempted row still answers its stored state');
  const refusedRow = { state: 'failed', failure: JSON.stringify({ code: 'seller_stopped', status: 503, at: NOW }), presentationHash: l.inputOf(jobFor('attempt'), open).presentationHash };
  const plain = (rows) => rows.map((row) => ({ ...row }));
  assert.deepEqual(plain(l.rows()), plain(before).map((row) => (row.jobId === jobFor('attempt') ? { ...row, ...refusedRow } : row)), 'a stopped attempt uses its challenge up and changes no other row');

  // Through the composed host: KILL created after the challenge route's early stop check is refused by the ledger's own check.
  const w = await killHost(t), host = await w.start();
  const client = await hostBuyer(host, w.f.listing, {});
  const reads = [], control = jobFor('host-control');
  w.node.intercept = () => { reads.push(w.challenges(control).length > 0); return null; };
  assert.equal((await client.challenge(control)).status, 200);
  const lastReadBeforeRow = reads.lastIndexOf(false) + 1;
  const cut = jobFor('host-cut');
  let count = 0;
  w.node.intercept = () => { if (++count === lastReadBeforeRow) w.createKill(); return null; };
  const answer = await client.challenge(cut);
  assert.equal(answer.status, 503, answer.text);
  assert.equal(JSON.parse(answer.text).error, 'seller_stopped');
  assert.deepEqual(w.challenges(cut), [], 'the stopped issuance wrote no challenge');

  // KILL created as the ledger's own transaction begins, after every check of the route: only the store's stop check can see it.
  w.removeKill();
  const ledgerCut = jobFor('host-ledger-cut'), exec = DatabaseSync.prototype.exec;
  let armed = true;
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (armed && sql === 'BEGIN IMMEDIATE') { armed = false; w.createKill(); }
    return exec.call(this, sql);
  });
  const inLedger = await client.challenge(ledgerCut);
  assert.equal(armed, false, 'the ledger\'s transaction began');
  assert.deepEqual([inLedger.status, JSON.parse(inLedger.text).error, inLedger.signed], [503, 'seller_stopped', true], inLedger.text);
  assert.deepEqual(w.challenges(ledgerCut), [], 'the store\'s stop check refused the issuance');
});

test('KILL created after the early stop check and before the ledger transaction: issuance commits nothing, the first attempt uses its challenge up, and both answer seller_stopped', (t) => {
  const stop = killDirectory(t);
  // The ledger's stop check, which creates KILL just before it reads when armed: the step between the route's check and the ledger's.
  let armed = false;
  const ledgerStop = () => { if (armed) { armed = false; stop.createKill(); } return stop.isStopped(); };
  const l = ledgerWorld(t, ledgerStop), ledger = l.open();
  assert.equal(stop.isStopped(), false, 'the route\'s early check is open');
  armed = true;
  assert.throws(() => ledger.issue({ jobId: jobFor('cut-issue'), buyer: LEDGER_BUYER }, SCOPE, LIVE), { code: 'seller_stopped', status: 503 });
  assert.deepEqual(l.rows(), []);
  stop.removeKill();
  const { sessionNonce } = ledger.issue({ jobId: jobFor('cut-attempt'), buyer: LEDGER_BUYER }, SCOPE, LIVE);
  assert.equal(stop.isStopped(), false, 'the route\'s early check is open');
  armed = true;
  const input = l.inputOf(jobFor('cut-attempt'), sessionNonce);
  assert.deepEqual(ledger.attempt(input), { kind: 'refused', code: 'seller_stopped', status: 503 });
  assert.deepEqual(l.rows().map(({ state, presentationHash }) => ({ state, presentationHash })), [{ state: 'failed', presentationHash: input.presentationHash }], 'the row is used up, with the presentation recorded');
  stop.removeKill();
  assert.deepEqual(ledger.attempt(input), { kind: 'refused', code: 'context_challenge_failed', status: 409, cause: 'seller_stopped' }, 'the used challenge is not attempted again');
});

// The stop check that answers open the first time it is read and creates KILL right after: the route's own early check, then the ledger's.
function openOnceThenKill(stop) {
  const hook = { reads: 0, check: null };
  hook.check = () => { const answer = stop.isStopped(); hook.reads++; if (hook.reads === 1) stop.createKill(); return answer; };
  return hook;
}

test('KILL created between the challenge route\'s early stop check and the ledger transaction: the route answers a signed seller_stopped 503 and the issuance commits nothing', async (t) => {
  const stop = killDirectory(t), w = await challengeWorld(t), hook = openOnceThenKill(stop);
  w.state.stop = hook.check;
  const signed = await w.sign(), sql = watchSql(t);
  const answer = await w.post(signed);
  assert.deepEqual([answer.status, answer.body.error], [503, 'seller_stopped']);
  await signed.verify(answer);
  assert.ok(hook.reads >= 2, 'the ledger asked again after the route\'s early check');
  assert.deepEqual([w.rows().length, sql.writes()], [0, 0], 'no ledger row and no write statement');
  stop.removeKill();
  assert.equal((await w.post(await w.sign())).status, 200, 'without KILL the same route issues the challenge');
});

test('KILL created between the context route\'s early stop check and the ledger\'s first attempt: the route answers seller_stopped 503, the challenge stays issued and nothing starts', async (t) => {
  const stop = killDirectory(t), w = await contextWireWorld(t), request = await w.startContext();
  const hook = openOnceThenKill(stop);
  w.state.stop = hook.check;
  const answer = await w.post(request);
  assert.deepEqual([answer.status, answer.body.error], [503, 'seller_stopped']);
  assert.ok(hook.reads >= 2, 'the ledger asked again after the route\'s early check');
  assert.equal(w.challengeOf(request.nonce).state, 'issued', 'the attempt committed nothing');
  assert.deepEqual([w.counts.holds.length, w.internals.admissionCounts().starts, w.counts.vetWrites, w.rowOf()], [0, 0, 0, null], 'no hold, start, Vet write or admission row');
  stop.removeKill();
  assert.equal((await w.post(request)).status, 200, 'without KILL the same request is admitted');
});

test('under KILL the named closing writes still record and none signs or sends: an attempt admitted before KILL is accepted or failed, and a restart with KILL closes lost validations while phase-head admission recovery waits for an eligible unstopped sweep or restart', async (t) => {
  const stop = killDirectory(t);
  const l = ledgerWorld(t, stop.isStopped), ledger = l.open();
  const admitted = (label) => {
    const jobId = jobFor(label), { sessionNonce } = ledger.issue({ jobId, buyer: LEDGER_BUYER }, SCOPE, LIVE);
    const { owner } = ledger.attempt(l.inputOf(jobId, sessionNonce));
    return { jobId, nonce: sessionNonce, owner };
  };
  const accepted = admitted('closing-accepted'), failed = admitted('closing-failed'), lost = admitted('closing-lost');
  stop.createKill();
  assert.equal(ledger.accept(accepted.owner, accepted.nonce, l.recordOf(ledger, accepted.jobId, accepted.nonce)), true);
  assert.equal(ledger.recordFailed(failed.owner, failed.nonce, 'peer_vet_failed', 409), true);
  const stateOf = (jobId) => l.rows().find((row) => row.jobId === jobId);
  assert.equal(stateOf(accepted.jobId).state, 'accepted');
  assert.deepEqual(l.bindings(), [accepted.jobId], 'the acceptance bound its job');
  assert.deepEqual([stateOf(failed.jobId).state, JSON.parse(stateOf(failed.jobId).failure).code], ['failed', 'peer_vet_failed']);

  // A restart while KILL remains: the earlier generation's validation closes as lost; nothing new is admitted.
  const restarted = l.open('TEST-generation-2');
  assert.equal(restarted.closeLostValidations(), 1);
  assert.deepEqual([stateOf(lost.jobId).state, JSON.parse(stateOf(lost.jobId).failure).code], ['failed', 'validator_lost']);
  assert.throws(() => restarted.issue({ jobId: jobFor('closing-new'), buyer: LEDGER_BUYER }, SCOPE, LIVE), { code: 'seller_stopped' });

  // Through the context route: two attempts are admitted before KILL, one whose validation passes and one whose validation fails, and a
  // third is admitted and never closed. Both validations are released after KILL appears: the passing one is accepted and the failing one
  // recorded failed, and the effect step the passing one starts is refused by the stop check, as the provider's pass refuses, so nothing
  // is written for it. A restart while KILL remains closes the third attempt as a lost validation and leaves the others as they were.
  const kill = killDirectory(t), w = await contextWireWorld(t);
  w.state.stop = kill.isStopped;
  const third = jobFor('closing-third');
  const requests = { passing: await w.startContext({ jobId: CONTEXT_JOB }), failing: await w.startContext({ jobId: CONTEXT_JOB2 }), lost: await w.startContext({ jobId: third }) };
  const gates = { [CONTEXT_JOB]: gate(), [CONTEXT_JOB2]: gate(), [third]: gate() };
  w.behaviour.admit = async ({ jobId }) => {
    await gates[jobId].arrive();
    if (jobId === CONTEXT_JOB2) throw new SellerAgentError('session_not_admitted', 'TEST the validation fails', 409);
  };
  w.behaviour.provider = () => { if (kill.isStopped()) throw new SellerAgentError('seller_stopped', 'TEST the effect pass refuses', 503); };
  const answers = { passing: w.post(requests.passing), failing: w.post(requests.failing), lost: w.post(requests.lost) };
  await Promise.all(Object.values(gates).map((held) => held.reached));
  assert.deepEqual(Object.values(requests).map((request) => w.challengeOf(request.nonce).state), ['attempted', 'attempted', 'attempted'], 'the attempts were admitted before KILL');
  kill.createKill();
  gates[CONTEXT_JOB].release();
  gates[CONTEXT_JOB2].release();
  const [passed, refused] = [await answers.passing, await answers.failing];
  await w.settleJob(CONTEXT_JOB);
  assert.deepEqual([passed.status, passed.body.error, refused.status, refused.body.error], [503, 'operation_uncertain', 409, 'session_not_admitted'], 'the passing attempt is refused by the stop and the failing one by its own cause');
  assert.deepEqual([w.challengeOf(requests.passing.nonce).state, w.challengeOf(requests.failing.nonce).state, w.challengeOf(requests.lost.nonce).state], ['accepted', 'failed', 'attempted'],
    'the acceptance and the failure were recorded after KILL appeared');
  assert.deepEqual([w.counts.vetWrites, w.counts.agreementSignatures, w.openHolds().length, w.counts.holds.length], [0, 0, 0, 1], 'no effect was written and the hold taken was given back');
  assert.deepEqual([w.rowOf(CONTEXT_JOB)?.state, w.rowOf(CONTEXT_JOB2)], ['aborted', null], 'the accepted attempt\'s step ended without an effect and the failed one never started a step');
  const failureOf = (world, nonce) => world.internals.db.prepare("SELECT state, json_extract(failure, '$.code') AS code FROM kit_challenges WHERE nonce = ?").get(nonce);
  assert.deepEqual(failureOf(w, requests.failing.nonce), { state: 'failed', code: 'session_not_admitted' }, 'the failure keeps its cause');
  const next = await w.restartHost();
  next.state.stop = kill.isStopped;
  assert.equal(next.challenges().closeLostValidations(), 1, 'the restart closes the one validation no process finishes');
  await next.admission.sweep({ startup: true });
  assert.deepEqual([failureOf(next, requests.lost.nonce), next.challengeOf(requests.passing.nonce).state, next.rowOf(CONTEXT_JOB)?.state],
    [{ state: 'failed', code: 'validator_lost' }, 'accepted', 'aborted'], 'the lost validation is closed and the accepted attempt is retained as it was');
  assert.deepEqual([next.counts.holds.length, next.counts.vetWrites, next.counts.validations, next.counts.agreementSignatures], [0, 0, 0, 0], 'the restart under KILL started no work');
});

test('a restart under KILL leaves an accepted attempt\'s unfinished effect step, hold and reservation as they were and closes only the lost validation of an attempt cut during validation; the same restart without KILL ends the accepted attempt\'s step', async (t) => {
  const tables = ['kit_context_admissions', 'kit_job_holds', 'kit_slot_retirements', 'kit_reservations'];
  const snapshot = (world) => JSON.stringify(tables.map((name) => world.internals.db.prepare(`SELECT * FROM ${name} ORDER BY 1`).all()));
  const challengeRow = (world, nonce) => world.internals.db.prepare("SELECT state, json_extract(failure, '$.code') AS code FROM kit_challenges WHERE nonce = ?").get(nonce);
  for (const withKill of [true, false]) {
    const kill = killDirectory(t), w = await contextWireWorld(t);
    const unacceptedJob = jobFor(`restart-unaccepted-${withKill}`);
    const requests = { accepted: await w.startContext({ jobId: CONTEXT_JOB }), unaccepted: await w.startContext({ jobId: unacceptedJob }) };
    // The accepted attempt's provider and the other attempt's validation are held, as when their process stops there.
    const held = { effect: gate(), validation: gate() };
    w.behaviour.admit = async ({ jobId }) => { if (jobId === unacceptedJob) await held.validation.arrive(); };
    w.behaviour.provider = () => held.effect.arrive();
    const answers = [w.post(requests.accepted), w.post(requests.unaccepted)];
    await Promise.all([held.effect.reached, held.validation.reached]);
    assert.deepEqual([challengeRow(w, requests.accepted.nonce).state, challengeRow(w, requests.unaccepted.nonce).state], ['accepted', 'attempted']);
    assert.deepEqual([w.rowOf(CONTEXT_JOB)?.state, w.openHolds().length, w.reserved.effects.length], ['running', 1, 1], 'the accepted attempt holds its effect step, hold and reservation');
    const before = snapshot(w);
    if (withKill) kill.createKill();
    const next = await w.restartHost({ admissionStopped: kill.isStopped });
    await next.admission.sweep({ startup: true });
    assert.deepEqual([challengeRow(next, requests.unaccepted.nonce), challengeRow(next, requests.accepted.nonce).state], [{ state: 'failed', code: 'validator_lost' }, 'accepted'],
      'the lost validation closes in both runs: that write grants no effect');
    if (withKill) {
      assert.equal(snapshot(next), before, 'every row, hold, slot and reservation is as the earlier process left it');
      assert.equal(next.rowOf(CONTEXT_JOB)?.state, 'running', 'the stopped startup sweep did not visit the running row');
    } else {
      assert.notEqual(next.rowOf(CONTEXT_JOB)?.state, 'running', 'the unstopped startup sweep ended the leftover step');
      assert.notEqual(snapshot(next), before);
    }
    assert.deepEqual([next.counts.holds.length, next.counts.vetWrites, next.counts.validations, next.counts.agreementSignatures], [0, 0, 0, 0], 'the restart started no work');
    held.effect.release();
    held.validation.release();
    await Promise.allSettled(answers);
  }
});

// ---------------------------------------------------------------- reads, entry types and the shutdown flag

test('under KILL, read routes, refusals and readback stay signed under the binding', async (t) => {
  const w = await killHost(t), host = await w.start();
  const job = await admittedJob(w, host, 'reads');
  assert.equal((await postSigned(host, await job.propose())).status, 200);
  w.createKill();
  const effects = w.effects();
  const state = await postSigned(host, await job.state());
  assert.equal(state.status, 200, state.bytes.toString());
  await job.verify(state);
  const unknown = await postSigned(host, await job.state(jobFor('reads-unknown')));
  assert.equal(unknown.status, 404, unknown.bytes.toString());
  await job.verify(unknown);
  const refusal = await postSigned(host, await job.propose());
  assert.deepEqual([refusal.status, refusalOf(refusal)], [503, 'seller_stopped']);
  await job.verify(refusal);
  const discovery = await post(host, DACS_SELLER_DISCOVERY_PATH, { method: 'GET' });
  assert.equal(discovery.status, 200, discovery.bytes.toString());
  assert.equal(w.effects(), effects, 'no read, readback or refusal used the effect role');
});

test('a state read that carries the Agreement co-signature answers a signed seller_stopped under KILL and sends none', async (t) => {
  const w = await killHost(t), host = await w.start();
  const job = await admittedJob(w, host, 'cosignature');
  const proposal = await postSigned(host, await job.propose());
  assert.equal(proposal.status, 200, proposal.bytes.toString());
  const carries = (answer) => typeof JSON.parse(answer.bytes)?.contribution?.signature?.value === 'string';
  const open = await postSigned(host, await job.cosignedState());
  assert.equal(open.status, 200, open.bytes.toString());
  assert.equal(carries(open), true, 'without KILL the read carries the co-signature');
  w.createKill();
  const effects = w.effects(), readOnly = w.counts.readOnly;
  const stopped = await postSigned(host, await job.cosignedState());
  assert.deepEqual([stopped.status, refusalOf(stopped)], [503, 'seller_stopped']);
  await job.verify(stopped);
  assert.equal(carries(stopped), false, 'no co-signature was transmitted');
  assert.ok(w.counts.readOnly > readOnly, 'the refusal is signed by the read-only role');
  assert.equal(w.effects(), effects, 'no effect signature');
});

test('a symlink, a directory, a broken symlink or a stat failure at KILL behaves as present at every boundary', async (t) => {
  const w = await killHost(t), host = await w.start();
  const job = await admittedJob(w, host, 'entry-types');
  const client = await hostBuyer(host, w.f.listing, {});
  const kill = join(w.dataDirectory, 'KILL');
  const entries = {
    'a symlink': () => { writeFileSync(join(w.dataDirectory, 'TEST-target'), ''); symlinkSync(join(w.dataDirectory, 'TEST-target'), kill); },
    'a directory': () => mkdirSync(kill),
    'a broken symlink': () => symlinkSync(join(w.dataDirectory, 'TEST-missing'), kill),
  };
  for (const [name, make] of Object.entries(entries)) {
    make();
    const effects = w.effects();
    const proposal = await postSigned(host, await job.propose());
    assert.deepEqual([proposal.status, refusalOf(proposal)], [503, 'seller_stopped'], `${name}: the effect route`);
    const challenge = await client.challenge(jobFor(`entry-${name}`));
    assert.deepEqual([challenge.status, JSON.parse(challenge.text).error], [503, 'seller_stopped'], `${name}: the challenge route`);
    assert.equal(w.effects(), effects, `${name}: no effect signature`);
    w.removeKill();
  }
  // A stat failure: a KILL path past the length limit and, when not root, a data directory without search permission.
  const root = mkdtempSync(join(tmpdir(), 'TEST-kill-stat-'));
  const closed = join(root, 'closed');
  // A directory without permissions cannot be removed with its parent: the mode is restored first.
  t.after(() => { try { chmodSync(closed, 0o700); } catch { /* it was not made */ } rmSync(root, { recursive: true, force: true }); });
  let long = root;
  while (4094 - long.length > 201) long = join(long, 'd'.repeat(200));
  long = join(long, 'd'.repeat(4094 - long.length - 1));
  mkdirSync(long, { recursive: true });
  const failures = [long];
  if (RUNNING_AS_ROOT) t.diagnostic('running as root: the EACCES case is replaced by the ENAMETOOLONG case');
  else { mkdirSync(closed, { mode: 0o000 }); failures.push(closed); }
  for (const directory of failures) {
    assert.equal(killState(directory).present, true);
    const e = await ebWorld(t);
    const isStopped = createStopCheck(directory);
    e.control.stopHook = () => isStopped();
    await assert.rejects(e.build().boundary.signPass(e.op(), e.sign()), { code: 'seller_stopped' });
    assert.equal(e.counts.signer, 0, 'the effect boundary signed nothing');
  }
});

test('a symlink, a directory or a broken symlink at KILL stops the read-time resend of a retained CREATE', async (t) => {
  const entries = {
    'a symlink': (directory) => { writeFileSync(join(directory, 'TEST-target'), ''); symlinkSync(join(directory, 'TEST-target'), join(directory, 'KILL')); },
    'a directory': (directory) => mkdirSync(join(directory, 'KILL')),
    'a broken symlink': (directory) => symlinkSync(join(directory, 'TEST-missing'), join(directory, 'KILL')),
  };
  for (const [name, make] of Object.entries(entries)) {
    const stop = killDirectory(t);
    const p = await pendingCreate(t, stop.isStopped);
    make(stop.directory);
    let asked = 0;
    const out = await p.read(async () => { asked++; return true; });
    assert.equal(typeof out.status, 'string', `${name}: the read answers its readback`);
    assert.deepEqual([asked, p.counts.runCreates, p.counts.recoveries, p.recoveryRow()], [0, 0, 0, null], `${name}: nothing was asked, recorded or sent`);
  }
});

test('concurrent requests while KILL appears: none signs after the check that observes it', async (t) => {
  const e = await ebWorld(t);
  const stop = killDirectory(t);
  e.control.stopHook = () => { const answer = stop.isStopped(); e.trace.push(`stop=${answer}`); return answer; };
  const { boundary } = e.build();
  // The first pass to sign creates KILL as its signature is made; the others are queued behind its fence.
  const signThenKill = () => { const bytes = e.sign()(); stop.createKill(); return bytes; };
  const passes = ['lane-1', 'lane-2', 'lane-3'].map((lane, index) => settled(boundary.signPass(e.op({ operationId: `op-${index}`, lane }), index === 0 ? signThenKill : e.sign())));
  const outcomes = await Promise.all(passes);
  assert.equal(e.counts.signer, 1, 'only the pass whose checks all ran before KILL signed');
  assert.deepEqual(outcomes.slice(1).map((outcome) => outcome.error?.code), ['seller_stopped', 'seller_stopped']);
  const firstStop = e.trace.indexOf('stop=true');
  assert.ok(firstStop > 0);
  assert.equal(e.trace.slice(firstStop).includes('sign'), false, 'no signature follows a check that saw KILL');

  // Through the composed host: three signed proposals are in flight, each parked at its first authority read after its reservation, and KILL
  // appears while all three are parked. Every check that follows sees it, so each answers a signed seller_stopped 503 and none signs; the
  // same three released with no KILL are all answered and signed.
  for (const withKill of [true, false]) {
    const w = await killHost(t), host = await w.start();
    const jobs = await Promise.all(['a', 'b', 'c'].map((label) => admittedJob(w, host, `concurrent-${withKill}-${label}`)));
    const effects = w.effects(), barrier = gate();
    let parked = 0;
    w.node.intercept = async () => {
      if (!jobs.some((job) => w.reservation(job.jobId) !== null)) return null;
      parked += 1;
      if (parked === jobs.length) { w.node.intercept = null; if (withKill) w.createKill(); barrier.release(); }
      await barrier.arrive();
      return null;
    };
    const answers = await Promise.all(await Promise.all(jobs.map(async (job) => postSigned(host, await job.propose()))));
    assert.equal(parked, jobs.length, 'every request was parked before the outcome was decided');
    for (const [index, answer] of answers.entries()) {
      await jobs[index].verify(answer);
      // A request already admitted when KILL appeared is refused as an uncertain operation: it holds no outcome, as it signed nothing.
      if (withKill) assert.ok(answer.status === 503 && ['seller_stopped', 'operation_uncertain'].includes(refusalOf(answer)), `request ${index} is refused: ${answer.bytes}`);
      else assert.equal(answer.status, 200, answer.bytes.toString());
    }
    if (withKill) assert.equal(w.effects(), effects, 'none of the three signed after KILL appeared');
    else assert.ok(w.effects() >= effects + jobs.length, 'without KILL each answer is signed');
  }
});

test('the effect boundary\'s pause-and-resume, closure, rollback and restart controls stop at the real KILL check; with KILL already present every seller effect path, Listing publication included, makes zero effect-signer calls and zero wallet requests, with read-only, refusal and integrity signatures counted separately', async (t) => {
  t.after(() => guard.setKitOperationGuardForTest('testnet-tp1'));
  // The effect boundary's own pause-and-resume controls over the real KILL check: a pass parked at its final authority read sees KILL created
  // there and signs nothing; a restarted boundary refuses too; resume is a new pass once KILL is removed, and the unchanged control signs.
  const e = await ebWorld(t);
  const stop = killDirectory(t);
  e.control.stopHook = () => stop.isStopped();
  const { boundary, history } = e.build();
  // Pause: a pass parked at its final authority read sees KILL created there and signs nothing.
  const parked = gate();
  e.control.readHook = async (n, scope, base) => { if (n === 2) await parked.arrive(); return base(scope); };
  const paused = settled(boundary.signPass(e.op(), e.sign()));
  await parked.reached;
  stop.createKill();
  parked.release();
  assert.equal((await paused).error?.code, 'seller_stopped');
  e.control.readHook = null;
  assert.equal(e.counts.signer, 0);
  assert.equal((await history.read('lane-1')).some((record) => record.state === 'signed'), false, 'no signature was recorded');
  // Restart while KILL remains: a new boundary over the same history refuses too.
  const restarted = e.build().boundary;
  assert.equal((await settled(restarted.signPass(e.op({ operationId: 'op-restart', lane: 'lane-2' }), e.sign()))).error?.code, 'seller_stopped');
  assert.equal(e.counts.signer, 0, 'nothing signed while KILL is present');
  // Resume is a new pass once KILL is removed; the control signs once.
  stop.removeKill();
  await restarted.signPass(e.op({ operationId: 'op-resume', lane: 'lane-3' }), e.sign());
  assert.equal(e.counts.signer, 1);

  // The composed host's controls with the stop being a real KILL file read by the host's own check.
  await finalPauseSubcases(t, 'a KILL file');

  // The full inventory with KILL already present: every path refuses with zero effect-signer calls and zero wallet requests.
  const roles = await countedKeyRoles(t);
  const rows = await inventory(t, passOver({ stopped: createStopCheck(killedDirectory(t)) }));
  for (const row of rows) {
    const outcome = await row.attempt();
    assert.ok(outcome.error !== undefined || outcome.value?.disposition !== 'present', `${row.label}: refused under KILL`);
    assert.deepEqual([row.signatures(), row.transmissions()], [0, 0], `${row.label}: zero signatures and transmissions under KILL`);
  }
  await paymentEvidenceUnderKill(t);

  // The integrity and read-only roles are not effects: under KILL they still sign, each counted on its own, and the effect role signs nothing.
  roles.integritySigner.sign(Buffer.concat([Buffer.from(SELLER_STATE_SIGNING_DOMAIN), Buffer.from('TEST-journal-record')]));
  const discoveryBinding = await keyTestBinding();
  await (await roles.readOnlyAnswerSigner({ purpose: 'discovery', binding: discoveryBinding, local: KEY_LOCAL }))
    .sign(wireApi.discoverySigningBytes(discoveryPayload(discoveryBinding, { seller: roles.key.claim })));
  assert.deepEqual(roles.counts, { effect: 0, integrity: 1, readOnly: 1 }, 'under KILL the integrity and read-only roles sign on their own and the effect role signs nothing');
});


// The wallet session's own runCreate, finalized over `stopped`: the effect boundary and pass a composed anchor runs its resend in.
async function composedRunCreate(t, stopped) {
  const world = await walletSessionWorld(t);
  await world.finalize(stopped);
  return world.port.runCreate;
}

test('KILL during a read-time CREATE recovery: at each of three cuts the current read resolves with its readback and never rejects; before the intent nothing is recorded or sent, after the intent nothing is sent, the row is not unsent and the next read sends nothing either; a non-stop failure of runCreate still rejects the read', async (t) => {
  // Cut 1: KILL appears while the caller's resend check runs; the anchor's check right after it sees KILL.
  {
    const stop = killDirectory(t);
    const p = await pendingCreate(t, stop.isStopped);
    const out = await p.read(async () => { stop.createKill(); return true; });
    assert.equal(typeof out.status, 'string');
    assert.deepEqual([p.counts.runCreates, p.counts.recoveries, p.recoveryRow()], [0, 0, null], 'cut 1: runCreate never ran');
  }
  // Cut 2: KILL appears right after the anchor's check answered open; the composed pass's own first check refuses before any work.
  {
    const stop = killDirectory(t);
    const runCreate = await composedRunCreate(t, stop.isStopped);
    let armed = false;
    const stopped = () => { const answer = stop.isStopped(); if (armed) { armed = false; stop.createKill(); } return answer; };
    const p = await pendingCreate(t, stopped);
    p.w.controls.runCreate = (op, work) => { p.counts.runCreates++; return runCreate(op, work); };
    const out = await p.read(async () => { armed = true; return true; });
    assert.equal(typeof out.status, 'string');
    assert.deepEqual([p.counts.runCreates, p.counts.recoveries, p.recoveryRow()], [1, 0, null], 'cut 2: the composed pass refused before the intent');
    stop.removeKill();
    await p.read();
    assert.equal(p.resends.length, 0, 'cut 2: the pass recorded the recovery as suspended, so the next read resends nothing');
  }
  // Cut 3: KILL appears after the intent is written, as the resend asks to sign; the composed pass\'s guarded signer refuses the send.
  {
    const stop = killDirectory(t);
    const runCreate = await composedRunCreate(t, stop.isStopped);
    const p = await pendingCreate(t, stop.isStopped);
    p.w.controls.runCreate = (op, work) => { p.counts.runCreates++; return runCreate(op, work); };
    const send = p.w.source.recoverStorageWrite;
    p.w.source.recoverStorageWrite = async (input) => { stop.createKill(); await input.signRpc(); return send(input); };
    const out = await p.read();
    assert.equal(typeof out.status, 'string');
    assert.equal(p.counts.recoveries, 0, 'cut 3: nothing was sent');
    assert.equal(p.recoveryRow()?.stage, 'intent', 'the intent stays recorded');
    stop.removeKill();
    p.w.source.recoverStorageWrite = send;
    await p.read();
    assert.equal(p.resends.length, 0, 'cut 3: the pass recorded the recovery as suspended, so the next read sends nothing');
  }
  // Through the composed host: KILL appears after the commit route's own check, as the anchor is asked to read. The shipped anchor, over
  // the host's own stop check, then refuses the resend, so none is made and no CREATE is published; the answer is signed under the
  // binding, and so is the read that follows.
  {
    const held = await killHost(t), earlier = await held.start();
    const retained = await admittedJob(held, earlier, 'composed-cut');
    await retained.anchorAgreement(await postSigned(earlier, await retained.propose()));
    held.anchor.pending = await pendingCreate(t, held.isStopped);
    await earlier.close();
    const later = await held.start();
    const executes = () => held.node.calls.filter((message) => message === 'confirmTx' || message === 'broadcastTx').length;
    const [sent, signed] = [executes(), held.effects()];
    held.anchor.beforeRead = () => { held.anchor.beforeRead = null; held.createKill(); };
    const cut = await postSigned(later, await retained.commit());
    await retained.verify(cut);
    assert.ok(cut.status >= 400, cut.bytes.toString());
    assert.deepEqual([held.anchor.reads.map((read) => read.resend), held.anchor.pending.resends, held.anchor.publishes], [[true], [], []], 'the anchor was asked once and made no resend');
    const readback = await postSigned(later, await retained.state());
    assert.equal(readback.status, 200, readback.bytes.toString());
    await retained.verify(readback);
    assert.deepEqual([executes(), held.effects()], [sent, signed], 'nothing was sent or signed');
  }
  // A non-stop failure of runCreate still rejects the read and records nothing.
  for (const code of ['effect_pass_invalid', 'journal_unavailable']) {
    const stop = killDirectory(t);
    const p = await pendingCreate(t, stop.isStopped);
    p.w.controls.runCreate = () => Promise.reject(Object.assign(new Error('TEST failure'), { code }));
    await assert.rejects(p.read(), { code });
    assert.equal(p.recoveryRow(), null, `${code}: the row is as it was`);
  }
});

const ANCHOR_METHODS = ['publish', 'read', 'readRetained', 'retainedSignedCreate', 'hasIntent', 'verifyReceipt', 'reconcileApprovals'];
// The port's own `artifactAnchor`, the handle the host is given, after the host's stages finalized the port over the host's stop
// check for `directory`. The anchor the port composes there keeps the composition's runCreate and stop check; its source, journal and
// wallet are a `pendingCreate` fixture's, so a retained CREATE eligible for a resend is read through the port. `anchorStop`
// wraps the stop check the anchor itself reads; the port's pass keeps the composition's own.
async function portAnchorOverPendingCreate(t, { anchorStop = (stopped) => stopped } = {}) {
  const { createSellerWalletSession: spiedPort } = await importSpiedWalletSession();
  const directory = privateDataDirectory(t), kill = join(directory, 'KILL');
  const p = await pendingCreate(t, () => false);
  const composed = [];
  anchorSubstitute.build = (options) => {
    composed.push(options);
    p.w.controls.stopped = anchorStop(options.stopped);
    p.w.controls.runCreate = countedRunCreate(options.runCreate, p.counts);
    // The fixture holds no approval ledger, so the finalize-time reconciliation the port awaits has nothing to do.
    return { ...Object.fromEntries(ANCHOR_METHODS.map((name) => [name, (...args) => p.w.open()[name](...args)])), reconcileApprovals: async () => {} };
  };
  try {
    const world = await walletSessionWorld(t, { directory, createPort: spiedPort });
    await world.finalize(createStopCheck(directory));
    assert.equal(composed.length, 1, 'the port composed its anchor once, at finalize');
    return { p, read: (authorizeResend = async () => true) => world.port.artifactAnchor.readRetained(p.input, { resend: true, authorizeResend }),
      createKill: () => writeFileSync(kill, ''), removeKill: () => rmSync(kill, { force: true }) };
  } finally {
    anchorSubstitute.build = null;
  }
}

test('KILL at each read-time recovery cut, read through the port\'s own artifact anchor finalized over the host\'s stop check: each resend-enabled read resolves with its readback, nothing is sent, the recovery row is as the cut left it, and once KILL is removed the next read sends nothing', async (t) => {
  // Cut 1: KILL appears while the caller's resend check runs; the anchor's check right after it sees KILL.
  {
    const a = await portAnchorOverPendingCreate(t);
    const out = await a.read(async () => { a.createKill(); return true; });
    assert.equal(typeof out.status, 'string', 'cut 1: the read answers its readback');
    assert.deepEqual([a.p.counts.runCreates, a.p.counts.recoveries, a.p.recoveryRow()], [0, 0, null], 'cut 1: the pass never ran and nothing was recorded or sent');
    a.removeKill();
    await a.read();
    assert.deepEqual([a.p.counts.recoveries, a.p.recoveryRow()], [0, null], 'cut 1 queued the recovery\'s suspension: without KILL the next read still resends nothing');
  }
  // Cut 2: KILL appears right after the anchor's own check answered open; the port's pass checks the host's stop and refuses before any work.
  {
    let armed = false, createKill = null;
    const a = await portAnchorOverPendingCreate(t, { anchorStop: (stopped) => () => {
      const answer = stopped();
      if (armed) { armed = false; createKill(); }
      return answer;
    } });
    createKill = a.createKill;
    const out = await a.read(async () => { armed = true; return true; });
    assert.equal(typeof out.status, 'string', 'cut 2: the read answers its readback');
    assert.deepEqual([a.p.counts.runCreates, a.p.counts.recoveries, a.p.recoveryRow()], [1, 0, null], 'cut 2: the port\'s pass refused before the intent');
    a.removeKill();
    await a.read();
    assert.equal(a.p.resends.length, 0, 'cut 2: the port\'s pass recorded the recovery as suspended, so the next read resends nothing');
  }
  // Cut 3: KILL appears after the intent is written, as the resend asks to sign; the port's pass refuses the signature and the send.
  {
    const a = await portAnchorOverPendingCreate(t);
    const send = a.p.w.source.recoverStorageWrite;
    a.p.w.source.recoverStorageWrite = async (input) => { a.createKill(); await input.signRpc(); return send(input); };
    const out = await a.read();
    assert.equal(typeof out.status, 'string', 'cut 3: the read answers its readback');
    assert.deepEqual([a.p.counts.recoveries, a.p.recoveryRow()?.stage], [0, 'intent'], 'cut 3: nothing was sent and the intent stays recorded');
    a.removeKill();
    a.p.w.source.recoverStorageWrite = send;
    await a.read();
    assert.equal(a.p.resends.length, 0, 'cut 3: the port\'s pass recorded the recovery as suspended, so the next read sends nothing');
  }
});

// ---------------------------------------------------------------- operation suspensions

const SUSPENDED = { code: 'seller_stopped', cause: 'operation_suspended' };
// The suspension items of `dataDirectory` as [operationId, state, cause, boundary, acknowledged], in operation id order.
const suspensionRows = async (dataDirectory, options) => (await suspensionState(dataDirectory, options))
  .map(({ operationId, state, cause, boundary, acknowledged }) => [operationId, state, cause, boundary, acknowledged]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
// A host step's refusal as the client's effect gate passes it on: the same code, with the original as its cause.
const gateWrapped = (error) => Object.assign(new Error('TEST the effect gate refused; nothing was signed or sent'), { code: error.code, cause: error });
const statesOf = async (history, lane) => (await history.read(lane)).map((record) => record.state);
// Lets queued work and file I/O run until `done()` holds, at most `turns` event-loop turns; not a sleep.
const until = async (done, turns = 200) => { for (let turn = 0; turn < turns && !done(); turn += 1) await flush(); };
// Suspension filesystem steps whose record publication fails while `failing` is set.
function failingPublish() {
  const control = { failing: true, attempts: 0 };
  control.io = { ...DEFAULT_HISTORY_IO, publish: async (...args) => {
    control.attempts += 1;
    if (control.failing) throw Object.assign(new Error('TEST EIO'), { code: 'EIO' });
    return DEFAULT_HISTORY_IO.publish(...args);
  } };
  return control;
}
// Every file under `<dataDirectory>/effects` outside the suspensions, by path relative to `dataDirectory`, with its bytes.
function effectFiles(dataDirectory) {
  const files = new Map();
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (!entry.isDirectory()) files.set(relative(dataDirectory, path), readFileSync(path));
      else if (entry.name !== 'suspensions') walk(path);
    }
  };
  walk(join(dataDirectory, 'effects'));
  return files;
}

test('a KILL pulse that no check observed records no suspension', async (t) => {
  const e = await ebWorld(t), stop = killDirectory(t);
  e.control.stopHook = () => stop.isStopped();
  const { boundary } = e.build();
  // KILL appears inside the signer and is gone before the check after it reads it.
  const pulse = () => { const bytes = e.sign()(); stop.createKill(); stop.removeKill(); return bytes; };
  await boundary.pass(e.op({ operationId: 'op-pulse', lane: 'lane-pulse' }), pulse, e.send());
  assert.deepEqual(await suspensionState(e.dataDirectory), [], 'no check observed the pulse');
  // The control: the same KILL, still there when the next check reads it, is recorded once.
  const held = () => { const bytes = e.sign()(); stop.createKill(); return bytes; };
  await assert.rejects(boundary.pass(e.op({ operationId: 'op-held', lane: 'lane-held' }), held, e.send()), { code: 'seller_stopped' });
  assert.deepEqual(await suspensionRows(e.dataDirectory), [['op-held', 'suspended', 'seller_stopped', 'EB5r', true]]);
  assert.equal(e.counts.transport, 1, 'only the pass whose pulse no check saw was sent');
});

test('a re-hold observed before signing, and a stop check that fails, times out or answers invalid, suspend through the same record with their causes; the unobserved-pulse control records nothing', async (t) => {
  t.after(() => guard.setKitOperationGuardForTest('testnet-tp1'));
  const e = await ebWorld(t);
  const { boundary } = e.build();
  const pass = (operationId, sign = e.sign()) => boundary.pass(e.op({ operationId, lane: `lane-${operationId}` }), sign, e.send());
  guard.setKitOperationGuardForTest('off');
  await assert.rejects(pass('op-guard'), { code: 'kit_operation_guard_off' });
  guard.setKitOperationGuardForTest('testnet-tp1');
  e.control.stopHook = () => { throw new Error('TEST the stop check failed'); };
  await assert.rejects(pass('op-throws'), { code: 'stop_check_failed' });
  e.control.stopHook = () => 'TEST';
  await assert.rejects(pass('op-invalid'), { code: 'stop_check_invalid' });
  // A stop check that never answers within EB2's own window.
  e.control.stopHook = () => NEVER;
  const silent = assert.rejects(pass('op-silent'), { code: 'stop_check_timeout' });
  await flush();
  await e.clock.advance(10_000);
  await silent;
  e.control.stopHook = null;
  // The pulse no check observed: the stop is set and cleared inside the signer.
  await pass('op-pulse', () => { e.control.stopped = true; e.control.stopped = false; return SIGNED_BYTES; });
  assert.deepEqual(await suspensionRows(e.dataDirectory), [['op-guard', 'suspended', 'kit_operation_guard_off', 'EB1', true],
    ['op-invalid', 'suspended', 'stop_check_invalid', 'EB2', true], ['op-silent', 'suspended', 'stop_check_timeout', 'EB2', true],
    ['op-throws', 'suspended', 'stop_check_failed', 'EB2', true]]);
  assert.deepEqual([e.counts.signer, e.counts.transport], [0, 1], 'only the pulse\'s pass signed and sent');

  // A check that runs on a window other work has spent times out as the pass does: refused, never recorded as a stop.
  const w = await ebWorld(t);
  const { boundary: spent, history } = w.build();
  // The refresh's authority read takes 6 s, so the signer called after it answers once the pass window has ended.
  const refreshRead = gate(), signerCalled = gate();
  w.control.readHook = (n, scope, base) => {
    if (n !== 2) return base(scope);
    refreshRead.arrive();
    return new Promise((resolve) => w.clock.after(6_000, () => resolve(base(scope))));
  };
  const lateSigner = () => { signerCalled.arrive(); return new Promise((resolve) => w.clock.after(5_000, () => resolve(SIGNED_BYTES))); };
  const signing = assert.rejects(spent.pass(w.op(), lateSigner, w.send()), { code: 'stop_check_timeout' });
  await refreshRead.reached;
  await w.clock.advance(6_000);
  await signerCalled.reached;
  await w.clock.advance(5_000);
  await signing;
  w.control.readHook = null;
  assert.deepEqual(await statesOf(history, 'lane-1'), ['signed', 'signed-held'], 'the check after signing timed out on the spent window');
  const dispatching = spent.withFence(w.op({ operationId: 'op-dispatch', lane: 'lane-dispatch' }), async (held) => {
    await spent.signPass(held, w.sign());
    await w.clock.advance(11_000);
    return spent.dispatchPass(held, w.send());
  });
  await assert.rejects(dispatching, { code: 'stop_check_timeout' });
  assert.deepEqual(await statesOf(history, 'lane-dispatch'), ['signed', 'dispatch-started', 'dispatch-withheld']);
  // The client gate's own late timeout, which a pass's work rethrows when the session window ran out before its final stop step.
  const late = Object.assign(new Error('TEST the effect pass deadline passed'), { code: 'stop_check_timeout' });
  await assert.rejects(testRunCreate({ effectBoundary: spent }).runCreate({ operationId: 'op-late', lane: 'lane-late', operationClass: 'job-create',
    currentAuthorization: () => true }, () => { throw gateWrapped(late); }), { code: 'stop_check_timeout' });
  assert.deepEqual(await suspensionState(w.dataDirectory), [], 'no timeout on a spent window was recorded');

  // A stop check that stops answering after EB2 times out at the pass's later check: refused, nothing recorded; the next pass's
  // EB2, on a window of its own, records it.
  const hangs = await ebWorld(t);
  const { boundary: hanging } = hangs.build();
  hangs.control.stopHook = (n) => (n === 1 ? false : NEVER);
  const first = assert.rejects(hanging.pass(hangs.op(), hangs.sign(), hangs.send()), { code: 'stop_check_timeout' });
  await flush();
  await hangs.clock.advance(10_000);
  await first;
  assert.deepEqual(await suspensionState(hangs.dataDirectory), [], 'the later check\'s timeout is not recorded');
  const next = assert.rejects(hanging.pass(hangs.op(), hangs.sign(), hangs.send()), { code: 'stop_check_timeout' });
  await flush();
  await hangs.clock.advance(10_000);
  await next;
  assert.deepEqual(await suspensionRows(hangs.dataDirectory), [['op-1', 'suspended', 'stop_check_timeout', 'EB2', true]]);

  // checkNow stays synchronous: a guard switched off before it, called through a gate step whose error the work rethrows.
  const now = await ebWorld(t);
  const { boundary: synchronous } = now.build();
  const tail = await settled(synchronous.withFence(now.op({ operationId: 'op-now', lane: 'lane-now' }), (held) => {
    guard.setKitOperationGuardForTest('off');
    try { synchronous.checkNow(held); } catch (error) { throw gateWrapped(error); }
  }));
  guard.setKitOperationGuardForTest('testnet-tp1');
  assert.equal(tail.error?.code, 'kit_operation_guard_off', 'the gate keeps the refusal\'s code');
  assert.deepEqual(await suspensionRows(now.dataDirectory), [['op-now', 'suspended', 'kit_operation_guard_off', 'EB5r', true]]);

  // Before a Vet component signature, through the Vet path's signInPass over an issued runCreate: KILL at EB2, and the guard
  // switched off once EB2 passed, before the guarded signer.
  for (const [label, cut, cause, at] of [['KILL at EB2', 'kill', 'seller_stopped', 'EB2'], ['the guard before the signer', 'guard', 'kit_operation_guard_off', 'EB5r']]) {
    const stop = killDirectory(t);
    const { effectBoundary, dataDirectory } = testEffectBoundary({ stopped: stop.isStopped });
    const session = { ...TEST_PASS_SESSION, async runInEffectPass(handle, work) {
      await handle.refreshAuthority();
      await handle.finalStop();
      if (cut === 'guard') guard.setKitOperationGuardForTest('off');
      return work();
    } };
    const passFor = (boundaryOfPass, sessionOfPass) => createSellerCreatePass({ effectBoundary: boundaryOfPass, session: sessionOfPass, stopped: stop.isStopped,
      feeCeilingOs: WRITE_FEE_CEILING_OS.toString(), clock: MONOTONIC_CLOCK }).runCreate;
    const bytes = Buffer.from(`TEST Vet component: ${label}`), operationId = `vet-signature-${sha256Hex(bytes)}`;
    let vetSigns = 0;
    const vet = (runCreate) => signInPass({ runCreate, operationId, lane: `job-${CONTEXT_JOB}`, operationClass: 'job-create', currentAuthorization: () => true },
      (message) => { vetSigns += 1; return seller.signBytes(message); }, bytes);
    if (cut === 'kill') stop.createKill();
    await assert.rejects(vet(passFor(effectBoundary, session)), { code: cause }, label);
    guard.setKitOperationGuardForTest('testnet-tp1');
    stop.removeKill();
    assert.deepEqual(await suspensionRows(dataDirectory), [[operationId, 'suspended', cause, at, true]], label);
    const restarted = testEffectBoundary({ dataDirectory, stopped: stop.isStopped }).effectBoundary;
    await assert.rejects(vet(passFor(restarted, TEST_PASS_SESSION)), SUSPENDED, `${label}: refused after the stop is lifted and a restart`);
    assert.equal(vetSigns, 0, `${label}: the Vet signer was never called`);
  }
});

test('an observed KILL preserves all prior signed evidence and dispatch records while durably recording suspension; removal preserves suspension', async (t) => {
  const e = await ebWorld(t), stop = killDirectory(t);
  e.control.stopHook = () => stop.isStopped();
  const first = e.build();
  // Earlier evidence: an operation signed and sent, and one signed and held before its dispatch.
  await first.boundary.pass(e.op({ kind: 'seller-create' }), e.sign(), e.send());
  const held = e.op({ operationId: 'op-held', lane: 'lane-held', kind: 'seller-create' });
  await first.boundary.signPass(held, e.sign(Uint8Array.from([9, 8, 7])));
  const before = effectFiles(e.dataDirectory);
  // KILL is observed as the held operation's retained bytes would be dispatched.
  stop.createKill();
  await assert.rejects(first.boundary.pass(held, e.sign(), e.send()), { code: 'seller_stopped' });
  const after = effectFiles(e.dataDirectory);
  for (const [path, bytes] of before) assert.deepEqual(after.get(path), bytes, `${path} is unchanged`);
  assert.deepEqual([...after.keys()].filter((path) => !before.has(path)), [], 'the observation added only the suspension');
  assert.deepEqual(await suspensionRows(e.dataDirectory), [['op-held', 'suspended', 'seller_stopped', 'EB2', true]]);
  // KILL removed and the host restarted: the suspension and every earlier record are as they were, and the operation is refused.
  stop.removeKill();
  const restarted = e.build();
  await assert.rejects(restarted.boundary.pass(held, e.sign(), e.send()), SUSPENDED);
  assert.deepEqual(effectFiles(e.dataDirectory), after, 'the restart and the refusal changed no record');
  assert.deepEqual((await restarted.suspensions.latest('op-held')).seq, 1, 'one suspension record, kept');
  assert.deepEqual([e.counts.signer, e.counts.transport], [2, 1]);
});

test('after restart under KILL prior dispatch uncertainty and suspension remain and removing KILL alone resumes nothing', async (t) => {
  const e = await ebWorld(t), stop = killDirectory(t);
  e.control.stopHook = () => stop.isStopped();
  const first = e.build();
  // A CREATE signed and held before its dispatch: whether it was ever sent is the uncertainty the records keep.
  const held = e.op({ operationId: 'op-held', lane: 'lane-held', kind: 'seller-create' });
  await first.boundary.signPass(held, e.sign(Uint8Array.from([9, 8, 7])));
  stop.createKill();
  await assert.rejects(first.boundary.pass(held, e.sign(), e.send()), { code: 'seller_stopped' });
  const records = effectFiles(e.dataDirectory), suspended = await suspensionRows(e.dataDirectory);
  assert.deepEqual(suspended, [['op-held', 'suspended', 'seller_stopped', 'EB2', true]]);

  // A restart with KILL still present reads the same records, byte for byte, and the same suspension.
  const restarted = e.build();
  assert.deepEqual(effectFiles(e.dataDirectory), records);
  assert.deepEqual(await suspensionRows(e.dataDirectory), suspended);
  await assert.rejects(restarted.boundary.pass(held, e.sign(), e.send()), { code: 'seller_stopped' });

  // Removing KILL, with no explicit resume, resumes nothing: the operation stays suspended and nothing is signed or sent.
  stop.removeKill();
  await assert.rejects(e.build().boundary.pass(held, e.sign(), e.send()), SUSPENDED);
  assert.deepEqual(await suspensionRows(e.dataDirectory), suspended);
  assert.deepEqual([e.counts.signer, e.counts.transport], [1, 0], 'signed once, before KILL, and never sent');
});

test('a re-hold at the final dispatch check records suspension and refuses the same operation after restart', async (t) => {
  const e = await ebWorld(t);
  const first = e.build();
  const intent = gate();
  // KILL appears after the dispatch intent is durable and before EB8f's final stop check.
  e.control.appendHook = (record) => (record.state === 'dispatch-started' ? intent.arrive() : undefined);
  const refused = assert.rejects(first.boundary.pass(e.op(), e.sign(), e.send()), { code: 'seller_stopped' });
  await intent.reached;
  e.control.stopped = true;
  intent.release();
  await refused;
  e.control.appendHook = null;
  assert.deepEqual(await statesOf(first.history, 'lane-1'), ['signed', 'dispatch-started', 'dispatch-withheld']);
  assert.deepEqual(await suspensionRows(e.dataDirectory), [['op-1', 'suspended', 'seller_stopped', 'EB8f', true]]);
  e.control.stopped = false;
  await assert.rejects(e.build().boundary.pass(e.op(), e.sign(), e.send()), SUSPENDED);
  assert.deepEqual([e.counts.signer, e.counts.transport], [1, 0], 'signed once, never sent');
});

test('a stop observed before the fence while another pass on the same operation holds it is recorded after that pass releases the fence, so a compare-and-set in that pass never drops it', async (t) => {
  const e = await ebWorld(t);
  const { boundary, suspensions } = e.build();
  const holding = gate(), release = gate();
  // Pass A on X, admitted while X is clear, writes the test's suspension, reads it back and waits.
  const passA = boundary.withFence(e.op({ operationId: 'op-x' }), async () => {
    await suspensions.suspend({ operationId: 'op-x', cause: 'seller_stopped', boundary: 'EB2' });
    assert.equal((await suspensions.latest('op-x')).seq, 1);
    await holding.arrive();
    await release.arrive();
    // A's compare-and-set clears the suspension it read before releasing the fence.
    return suspensions.resumeIfLatest({ operationId: 'op-x', of: 1, requestHash: 'e'.repeat(64) });
  });
  await holding.reached;
  e.control.stopped = true;
  const passB = assert.rejects(boundary.withFence(e.op({ operationId: 'op-x' }), async () => {}), { code: 'seller_stopped' });
  await flush();
  holding.release();
  release.release();
  assert.equal((await passA).state, 'resumed');
  await passB;
  const latest = await suspensions.latest('op-x');
  assert.deepEqual([latest.seq, latest.state, latest.boundary], [3, 'suspended', 'EB2'], 'the stop B saw is written after A\'s compare-and-set');

  // In a runCreate pass, the session gives up on the refresh step while the refresh's in-place write is slowed: the fence is
  // held until that record is durable, so a pass queued behind it is refused by its consult.
  const slow = gate(), written = { done: false };
  const w = await ebWorld(t, { suspensionIo: { ...DEFAULT_HISTORY_IO, publish: async (...args) => { await slow.arrive(); const linked = await DEFAULT_HISTORY_IO.publish(...args); written.done = true; return linked; } } });
  const { boundary: slowed } = w.build();
  let giveUp;
  const session = { ...TEST_PASS_SESSION, async runInEffectPass(handle) {
    w.control.stopped = true;
    // The session's own deadline for the step: it stops waiting, while the boundary keeps the write it began.
    await Promise.race([handle.refreshAuthority(), new Promise((_, reject) => { giveUp = () => reject(Object.assign(new Error('TEST the effect pass deadline passed'), { code: 'tp1_authority_timeout' })); })]);
  } };
  const { runCreate } = createSellerCreatePass({ effectBoundary: slowed, session, stopped: () => false, feeCeilingOs: WRITE_FEE_CEILING_OS.toString(), clock: MONOTONIC_CLOCK });
  const timedOut = assert.rejects(runCreate({ operationId: 'op-slow', lane: 'lane-slow', operationClass: 'job-create', currentAuthorization: () => true }, async () => {}), { code: 'tp1_authority_timeout' });
  await slow.reached;
  w.control.stopped = false;
  giveUp();
  const behind = settled(slowed.withFence(w.op({ operationId: 'op-slow', lane: 'lane-slow' }), async () => 'ran'));
  await flush();
  assert.equal(written.done, false, 'the record is still being written, and the pass that gave up still holds the fence');
  slow.release();
  await timedOut;
  const { error } = await behind;
  assert.deepEqual([error?.code, error?.cause, written.done], ['seller_stopped', 'operation_suspended', true], 'the pass behind it waited for the record and was refused');
});

test('a stop observed while another pass holds the operation\'s fence past the fence wait is still recorded when that pass releases it; after KILL is removed and one restart nothing is signed or sent', async (t) => {
  const lines = suspensionLines(t);
  const e = await ebWorld(t);
  const { boundary } = e.build();
  const x = e.op({ operationId: 'demo/artifact/TEST-x', lane: 'lane-x' });
  const hold = gate();
  const passA = boundary.withFence(x, () => hold.arrive());
  await hold.reached;
  // B sees KILL at EB2 and waits for the fence; its own request gives up after the fence's wait with its stop refusal.
  e.control.stopped = true;
  const passB = settled(boundary.withFence(x, async () => {}));
  await until(() => false, 5);
  await e.clock.advance(10_000);
  const { error } = await passB;
  assert.equal(error?.code, 'seller_stopped', 'B answers its own stop refusal, not tp1_fence_timeout');
  assert.deepEqual([await suspensionState(e.dataDirectory), lines.length], [[], 0], 'nothing is written while A holds the fence');
  // KILL is removed while A is still held, so none of A's checks sees it. C queues behind the pending stop.
  e.control.stopped = false;
  const passC = assert.rejects(boundary.pass(x, e.sign(), e.send()), SUSPENDED);
  await flush();
  hold.release();
  await passA;
  await passC;
  assert.deepEqual(await suspensionRows(e.dataDirectory), [['demo/artifact/TEST-x', 'suspended', 'seller_stopped', 'EB2', true]]);
  await assert.rejects(e.build().boundary.pass(x, e.sign(), e.send()), SUSPENDED, 'refused after a restart');
  assert.deepEqual([e.counts.signer, e.counts.transport, lines.length], [0, 0, 0]);

  // The write fails when A releases: one line then, not at the 10 s mark; the entry stays pending and C's consult writes it.
  const failing = failingPublish();
  const f = await ebWorld(t, { suspensionIo: failing.io });
  const { boundary: failingBoundary } = f.build();
  const holdF = gate();
  const passF = failingBoundary.withFence(x, () => holdF.arrive());
  await holdF.reached;
  f.control.stopped = true;
  const stopped = settled(failingBoundary.withFence(x, async () => {}));
  await until(() => false, 5);
  await f.clock.advance(10_000);
  assert.equal((await stopped).error?.code, 'seller_stopped');
  assert.equal(lines.length, 0, 'no line while the write waits for the fence');
  f.control.stopped = false;
  holdF.release();
  await passF;
  // The fence is first come, first served: a pass queued now runs once the stop's write has been tried.
  await failingBoundary.withFence(f.op({ operationId: 'op-after', lane: 'lane-after' }), async () => {});
  assert.deepEqual(lines, [{ code: 'seller_suspension_unrecorded', boundary: 'EB2', stopCause: 'seller_stopped' }], 'one line when the write failed');
  failing.failing = false;
  await assert.rejects(failingBoundary.pass(x, f.sign(), f.send()), SUSPENDED);
  assert.deepEqual([await suspensionRows(f.dataDirectory), lines.length], [[['demo/artifact/TEST-x', 'suspended', 'seller_stopped', 'EB2', true]], 1]);

  // The bound: 257 operations observe a stop while A holds the fence. 256 are written when it releases; the 257th has no entry,
  // its line is written at once and it gets no record.
  const bound = await ebWorld(t);
  const { boundary: bounded } = bound.build();
  const holdBound = gate();
  const passBound = bounded.withFence(bound.op({ operationId: 'op-holder', lane: 'lane-holder' }), () => holdBound.arrive());
  await holdBound.reached;
  bound.control.stopped = true;
  const observed = Array.from({ length: 257 }, (_, index) => settled(bounded.withFence(bound.op({ operationId: `op-${index}`, lane: `lane-${index}` }), async () => {})));
  await until(() => lines.length > 1);
  assert.deepEqual(lines.slice(1), [{ code: 'seller_suspension_unrecorded', boundary: 'EB2', stopCause: 'seller_stopped' }], 'the 257th stop logs at once');
  await bound.clock.advance(10_000);
  for (const outcome of await Promise.all(observed)) assert.equal(outcome.error?.code, 'seller_stopped');
  bound.control.stopped = false;
  holdBound.release();
  await passBound;
  await bounded.withFence(bound.op({ operationId: 'op-after', lane: 'lane-after' }), async () => {});
  const recorded = (await suspensionState(bound.dataDirectory)).map((item) => item.operationId);
  assert.equal(recorded.length, 256, 'the first 256 were written');
  assert.equal(recorded.includes('op-256'), false, 'the 257th has no record');
});

// A suspension record as a lane file holds it, without `seq`, `lane` and `operationId`, which writeLane adds.
const SUSPENSION_RECORD = Object.freeze({ state: 'suspended', cause: 'seller_stopped', boundary: 'EB2', observedAt: 1_780_000_000_000 });
const resumedRecord = (of) => ({ state: 'resumed', of, requestHash: 'e'.repeat(64) });
// Writes `records` (record objects, or raw text) as the lane of `operationId` (or the given `lane`) under `dataDirectory`; returns its path.
function writeLane(dataDirectory, operationId, records, lane = sha256Hex(operationId)) {
  const path = join(dataDirectory, 'effects', 'suspensions', lane);
  mkdirSync(path, { recursive: true });
  records.forEach((record, index) => writeFileSync(join(path, `${String(index + 1).padStart(8, '0')}.json`),
    typeof record === 'string' ? record : `${canonicalize({ seq: index + 1, lane, operationId, ...record })}\n`));
  return path;
}
const testEio = () => Object.assign(new Error('TEST EIO'), { code: 'EIO' });

test('the single path-owner table includes every suspension directory created by a real stop; fresh-start creates sync their parents before acknowledgement, and each failed create or parent sync re-syncs on retry and survives the power-loss model', async (t) => {
  const newDirectory = () => { const directory = mkdtempSync(join(tmpdir(), 'TEST-suspension-owners-')); t.after(() => rmSync(directory, { recursive: true, force: true })); return directory; };
  const ownedRows = PATH_OWNERS.filter((row) => row.driver === 'suspensions');
  assert.equal(readFileSync(new URL('../src/dacs/operation-suspension.mjs', import.meta.url), 'utf8').includes('mkdir'), false, 'the store creates directories only through the shared lanes\' initHistory');
  // The real stop composition: a pass refused by a stop records its suspension through the traced steps before the refusal leaves.
  const events = [];
  const e = await ebWorld(t, { suspensionIo: tracedIo(events) });
  e.control.stopped = true;
  const stopped = e.op({ operationId: SUSPENDED_OPERATION, lane: 'lane-suspended' });
  await assert.rejects(e.build().boundary.pass(stopped, e.sign(), e.send()), { code: 'seller_stopped' });
  const made = events.filter((event) => event.type === 'mkdir').map((event) => relative(e.dataDirectory, event.path)).filter((path) => path.startsWith('effects/suspensions'));
  assert.deepEqual(made.sort(), ownedRows.map((row) => row.path).sort(), 'every suspension directory the stop made is a row of the one table');
  assert.deepEqual(uncovered(events), [], 'every created path was covered by its parent\'s sync before the refusal left');
  assert.deepEqual(await suspensionRows(e.dataDirectory), [[SUSPENDED_OPERATION, 'suspended', 'seller_stopped', 'EB2', true]]);

  // Each create and sync of the record's write fails once in the real composition: the stop stays pending, and the next
  // observation's write re-syncs what the failed one made before the suspension is reported acknowledged.
  const single = [];
  await DRIVERS.suspensions.run(newDirectory(), tracedIo(single), [], single);
  for (const cut of single.flatMap((entry, index) => (['mkdir', 'syncFile', 'syncDirectory'].includes(entry.type) ? [index] : []))) {
    const run = [];
    let used = false;
    const w = await ebWorld(t, { suspensionIo: tracedIo(run, { fail: (event, so) => (!used && so.length === cut ? (used = true, testEio()) : undefined) }) });
    const { boundary } = w.build();
    w.control.stopped = true;
    await assert.rejects(boundary.pass(stopped, w.sign(), w.send()), { code: 'seller_stopped' }, `cut ${cut} (${single[cut].type})`);
    assert.equal(used, true, `cut ${cut}: the step failed`);
    await assert.rejects(boundary.pass(stopped, w.sign(), w.send()), { code: 'seller_stopped' }, `cut ${cut}: the next observation`);
    assert.deepEqual(uncovered(run), [], `cut ${cut}: every created path is covered once the suspension is relied on`);
    assert.deepEqual(await suspensionRows(w.dataDirectory), [[SUSPENDED_OPERATION, 'suspended', 'seller_stopped', 'EB2', true]], `cut ${cut}`);
  }
  // Power loss after each step: an acknowledged suspension survives; and without any one parent sync a directory is lost.
  for (let cut = 0; cut <= single.length; cut += 1) {
    const directory = newDirectory(), run = [], acknowledged = [];
    const dead = tracedIo(run, { fail: (event, so) => (so.filter((entry) => entry.type !== 'ack').length >= cut ? Object.assign(new Error('TEST power loss'), { code: 'EPOWER' }) : undefined) });
    await DRIVERS.suspensions.run(directory, dead, acknowledged, run).catch(() => {});
    applyPowerLoss(run.filter((entry) => entry.type !== 'ack'));
    assert.deepEqual((await DRIVERS.suspensions.durable(directory)).slice(0, acknowledged.length), acknowledged, `power loss after step ${cut}`);
  }
  for (const row of ownedRows) {
    const directory = newDirectory(), skipped = [], target = join(directory, row.path);
    await DRIVERS.suspensions.run(directory, tracedIo(skipped, { skipSyncOf: dirname(target) }), [], skipped);
    assert.ok(uncovered(skipped).includes(target), `without the sync of ${dirname(row.path)}, ${row.path} is lost`);
  }

  // The store's report creates nothing and names each problem.
  const traced = [], io = tracedIo(traced);
  const problemsOf = async (directory, options = { io }) => (await suspensionState(directory, options)).map((item) => item.problem).sort();
  const empty = newDirectory();
  assert.deepEqual(await suspensionState(empty, { io }), [], 'a missing root answers no items');
  assert.equal(existsSync(join(empty, 'effects')), false, 'and creates nothing');
  for (const list of [async () => { throw testEio(); }, () => { throw testEio(); }]) assert.deepEqual(await problemsOf(empty, { io: { ...io, list } }), ['root-unreadable']);
  const crowded = newDirectory(), crowdedRoot = join(crowded, 'effects', 'suspensions');
  mkdirSync(crowdedRoot, { recursive: true });
  const names = Array.from({ length: 4097 }, (_, index) => `TEST-entry-${String(index).padStart(5, '0')}`);
  const crowdedItems = await suspensionState(crowded, { io: { ...io, list: async (path) => (path === crowdedRoot ? names : io.list(path)) } });
  assert.deepEqual([crowdedItems.length, crowdedItems.at(-1).problem, crowdedItems.slice(0, -1).every((item) => item.problem === 'foreign-entry')], [4097, 'entry-limit', true]);
  const foreign = newDirectory();
  writeLane(foreign, 'op-a', [SUSPENSION_RECORD], sha256Hex('op-b'));
  writeFileSync(join(foreign, 'effects', 'suspensions', 'TEST-not-a-key'), '');
  assert.deepEqual(await problemsOf(foreign), ['foreign-entry', 'foreign-entry']);
  // The lane read's own problem member, on the shared lanes' rejection: a list or read failure, a parser's own problem, anything else.
  const plain = newDirectory(), plainLane = sha256Hex('op-plain');
  writeLane(plain, 'op-plain', [SUSPENSION_RECORD]);
  const refusalOf = async (parseRecord, steps = {}) => (await settled(createAppendOnlyLanes({ dataDirectory: plain, root: ['effects', 'suspensions'], parseRecord,
    maxRecords: 4, io: { ...DEFAULT_HISTORY_IO, ...steps } }).readExisting(plainLane))).error;
  const unavailableRecord = (problem) => () => { throw Object.assign(new WireError('eb_history_unavailable', 500, 'TEST record refused'), problem ? { problem } : {}); };
  for (const [label, refusal, problem] of [['list', await refusalOf(JSON.parse, { list: async () => { throw testEio(); } }), 'lane-unreadable'],
    ['read', await refusalOf(JSON.parse, { read: async () => { throw testEio(); } }), 'lane-unreadable'],
    ['parser', await refusalOf(unavailableRecord('foreign-entry')), 'foreign-entry'], ['shape', await refusalOf(unavailableRecord(null)), 'lane-invalid']]) {
    assert.deepEqual([refusal?.code, refusal?.problem], ['eb_history_unavailable', problem], label);
  }
  // The same problems through suspensionState for suspension lanes.
  const laneCase = (records, steps = () => ({})) => {
    const directory = newDirectory();
    const lane = writeLane(directory, 'op-case', records);
    return problemsOf(directory, { io: { ...io, ...steps(lane) } });
  };
  assert.deepEqual(await laneCase([SUSPENSION_RECORD], (lane) => ({ list: async (path) => { if (path === lane) throw testEio(); return io.list(path); } })), ['lane-unreadable']);
  assert.deepEqual(await laneCase([SUSPENSION_RECORD], () => ({ read: async () => { throw testEio(); } })), ['lane-unreadable']);
  for (const [label, records] of [['not JSON', ['{']], ['the wrong shape', [{ ...SUSPENSION_RECORD, extra: true }]], ['oversized', ['x'.repeat(MAX_RECORD_BYTES + 1)]],
    ['a resumed record out of chain', [resumedRecord(0)]], ['two resumed records in a row', [SUSPENSION_RECORD, resumedRecord(1), resumedRecord(2)]]]) {
    assert.deepEqual(await laneCase(records), ['lane-invalid'], label);
  }
  const gapped = newDirectory();
  rmSync(join(writeLane(gapped, 'op-case', [SUSPENSION_RECORD, resumedRecord(1), SUSPENSION_RECORD]), '00000002.json'));
  assert.deepEqual(await problemsOf(gapped), ['lane-invalid'], 'a gapped lane');
  // A complete lane whose directory sync fails reports its state unacknowledged; with its read refused too it is unavailable.
  for (const [state, records] of [['suspended', [SUSPENSION_RECORD]], ['resumed', [SUSPENSION_RECORD, resumedRecord(1)]]]) {
    const directory = newDirectory();
    const lane = writeLane(directory, `op-${state}`, records);
    const syncFails = { ...io, sync: { ...io.sync, directory: async (path) => { if (path === lane) throw testEio(); return io.sync.directory(path); } } };
    assert.deepEqual(await suspensionState(directory, { io: syncFails }), [{ operationId: `op-${state}`, state, cause: 'seller_stopped', boundary: 'EB2',
      observedAt: SUSPENSION_RECORD.observedAt, acknowledged: false, problem: 'sync-failed' }], state);
    assert.deepEqual(await suspensionState(directory, { io: { ...syncFails, read: async () => { throw testEio(); } } }), [{ operationId: null, state: 'unavailable',
      cause: null, boundary: null, observedAt: null, acknowledged: false, problem: 'lane-unreadable' }], `${state}, read refused`);
  }
  // A lane at its bound is reported full and counts as suspended.
  const fullWorld = await ebWorld(t);
  writeLane(fullWorld.dataDirectory, 'op-full', Array.from({ length: MAX_SUSPENSION_RECORDS }, (_, index) => (index % 2 === 0 ? SUSPENSION_RECORD : resumedRecord(index))));
  assert.deepEqual((await suspensionState(fullWorld.dataDirectory)).map((item) => [item.state, item.problem, item.acknowledged]), [['resumed', 'lane-full', true]]);
  await assert.rejects(fullWorld.build().boundary.pass(fullWorld.op({ operationId: 'op-full', lane: 'lane-full' }), fullWorld.sign(), fullWorld.send()), SUSPENDED);
  assert.deepEqual(traced.filter((event) => event.type === 'mkdir' || event.type === 'link'), [], 'the report never created or published anything');
  // resumeIfLatest: `resumed` only while the latest record is the suspension it names; otherwise null and nothing written.
  const store = storeOver(newDirectory()), requestHash = 'e'.repeat(64), cas = (of) => store.resumeIfLatest({ operationId: 'op-cas', of, requestHash });
  assert.equal(await cas(1), null, 'never suspended');
  await store.suspend({ operationId: 'op-cas', cause: 'seller_stopped', boundary: 'EB2' });
  assert.equal(await cas(2), null, 'another sequence than the latest');
  assert.equal((await store.latest('op-cas')).seq, 1, 'nothing was written');
  assert.deepEqual(Object.entries(await cas(1)).sort(), Object.entries({ seq: 2, lane: sha256Hex('op-cas'), operationId: 'op-cas', state: 'resumed', of: 1, requestHash }).sort());
  assert.equal(await cas(1), null, 'already resumed');
  assert.equal((await store.latest('op-cas')).seq, 2);
});

test('a suspension whose record or directory sync fails is never reported acknowledged; the next observation re-syncs it before it is reported, and an acknowledged suspension survives the power-loss model', async (t) => {
  const lines = suspensionLines(t);
  // The lane directory's sync fails after the record is linked: refused, and while that sync fails the record is not acknowledged.
  const events = [], traced = tracedIo(events);
  let syncFails = true;
  const io = { ...traced, sync: { ...traced.sync, directory: async (path) => {
    if (syncFails && path.endsWith(SUSPENSION_LANE) && existsSync(join(path, '00000001.json'))) throw testEio();
    return traced.sync.directory(path);
  } } };
  const e = await ebWorld(t, { suspensionIo: io });
  const { boundary } = e.build();
  const stopped = e.op({ operationId: SUSPENDED_OPERATION, lane: 'lane-suspended' });
  e.control.stopped = true;
  await assert.rejects(boundary.pass(stopped, e.sign(), e.send()), { code: 'seller_stopped' });
  assert.deepEqual((await suspensionState(e.dataDirectory, { io })).map((item) => [item.state, item.acknowledged, item.problem]), [['suspended', false, 'sync-failed']]);
  assert.deepEqual(lines, [{ code: 'seller_suspension_unrecorded', boundary: 'EB2', stopCause: 'seller_stopped' }]);
  // The next observation re-syncs the record that is there before it is reported, and logs nothing more.
  syncFails = false;
  await assert.rejects(boundary.pass(stopped, e.sign(), e.send()), { code: 'seller_stopped' });
  assert.deepEqual(await suspensionRows(e.dataDirectory, { io }), [[SUSPENDED_OPERATION, 'suspended', 'seller_stopped', 'EB2', true]]);
  assert.equal(lines.length, 1);
  applyPowerLoss(events);
  assert.equal((await storeOver(e.dataDirectory).latest(SUSPENDED_OPERATION))?.state, 'suspended', 'the acknowledged suspension survives power loss');

  // The failed write's line: an EB5r stop seen by the guarded signer inside a runCreate pass, met again at the work exit
  // re-wrapped by the client gate, gives one line; a second observation after the io recovers writes the record and no line.
  const failing = failingPublish();
  const w = await ebWorld(t, { suspensionIo: failing.io });
  const { boundary: passBoundary } = w.build();
  const { runCreate } = testRunCreate({ effectBoundary: passBoundary });
  const createOp = { operationId: 'demo/artifact/TEST-unrecorded', lane: 'lane-unrecorded', operationClass: 'job-create', currentAuthorization: () => true };
  const signInside = ({ guardedSigner }) => { w.control.stopped = true; return guardedSigner(() => SIGNED_BYTES)(SIGNED_BYTES).catch((error) => { throw gateWrapped(error); }); };
  await assert.rejects(runCreate(createOp, signInside), { code: 'seller_stopped' });
  w.control.stopped = false;
  // The fence is first come, first served: a pass queued now runs once the pending stop's retry has been tried.
  await passBoundary.withFence(w.op({ operationId: 'op-after', lane: 'lane-after' }), async () => {});
  assert.deepEqual(lines.slice(1), [{ code: 'seller_suspension_unrecorded', boundary: 'EB5r', stopCause: 'seller_stopped' }], 'one line for the in-place and work-exit sight of one refusal and its failed retry');
  assert.deepEqual(await suspensionState(w.dataDirectory), [], 'nothing durable yet');
  failing.failing = false;
  w.control.stopped = true;
  await assert.rejects(runCreate(createOp, signInside), { code: 'seller_stopped' });
  assert.deepEqual(await suspensionRows(w.dataDirectory), [['demo/artifact/TEST-unrecorded', 'suspended', 'seller_stopped', 'EB5r', true]]);
  assert.equal(lines.length, 2, 'the recovered write logs nothing');

  // A failed in-place write stays pending: with KILL removed and the io recovered, the next pass's consult writes it, then refuses.
  const pending = failingPublish();
  const p = await ebWorld(t, { suspensionIo: pending.io });
  const { boundary: pendingBoundary } = p.build();
  const runPending = testRunCreate({ effectBoundary: pendingBoundary }).runCreate;
  await assert.rejects(runPending(createOp, ({ guardedSigner }) => { p.control.stopped = true; return guardedSigner(() => SIGNED_BYTES)(SIGNED_BYTES); }), { code: 'seller_stopped' });
  p.control.stopped = false;
  await pendingBoundary.withFence(p.op({ operationId: 'op-after', lane: 'lane-after' }), async () => {});
  assert.deepEqual(await suspensionState(p.dataDirectory), [], 'not written while the write fails');
  pending.failing = false;
  let worked = false;
  await assert.rejects(runPending(createOp, async () => { worked = true; }), SUSPENDED);
  assert.deepEqual([worked, await suspensionRows(p.dataDirectory)], [false, [['demo/artifact/TEST-unrecorded', 'suspended', 'seller_stopped', 'EB5r', true]]]);
});

test('startup recovery, timers and automatic continuations consult the suspension record and skip suspended operations, including ones with no signature or dispatch record', async (t) => {
  // An automatic continuation through the shipped publish path: a stop seen at EB2 of the Listing CREATE's pass, before any signature.
  const l = await killableListingWorld(t);
  assert.equal((await l.publish({ beforePass: l.kill })).error?.code, 'seller_stopped');
  const [suspension] = await suspensionState(l.directory);
  assert.match(suspension.operationId, /^demo\/artifact\//);
  assert.deepEqual([suspension.state, suspension.boundary, suspension.acknowledged], ['suspended', 'EB2', true]);
  assert.deepEqual(l.effects(), [0, 0, 0], 'no signature, confirmation or broadcast: the operation has no signature or dispatch record');
  l.unkill();
  await l.world.restart();
  // After the restart, as a later continuation, and at a timer's tick: each publication reaches its pass and is refused there.
  for (const leg of ['after the restart', 'a later continuation', 'a timer tick']) {
    const again = await l.publish();
    assert.deepEqual([again.error?.code, again.error?.cause], ['seller_stopped', 'operation_suspended'], leg);
  }
  assert.deepEqual(l.effects(), [0, 0, 0], 'nothing was signed or sent');
  const control = await killableListingWorld(t);
  assert.equal((await control.publish()).value?.status, 'present', 'an operation never suspended is published');

  // ensureEvidence's pass through the payment-evidence pass, a paid order's own step: the stop its final check sees suspends nothing.
  const signatures = await spyTransactionSignatures(t.mock);
  const world = await sellerWalletWorld(t), input = evidenceInput(world), evidenceKill = join(world.directory, 'KILL');
  const signal = new AbortController().signal, authorize = () => true;
  const firstRun = journalOverPass(world, { stopped: createStopCheck(world.directory) });
  const approval = (await firstRun.pass.approveAhead(input, { signal, authorize })).approval;
  writeFileSync(evidenceKill, '');
  await assert.rejects(firstRun.pass.signCreate(input, { signal, approval, authorize }), { code: 'seller_stopped' });
  rmSync(evidenceKill);
  assert.deepEqual(await suspensionState(world.directory), []);
  assert.deepEqual({ signatures: signatures.length, ...executeCounts(world.node) }, { signatures: 0, confirmTx: 0, broadcastTx: 0 });
  // A new boundary and pass over the same directory, as after a restart; then a later continuation.
  const restarted = journalOverPass(world, { stopped: createStopCheck(world.directory) });
  for (const leg of ['after the restart', 'a later continuation']) {
    assert.equal((await settled(evidenceAt(restarted.journal, input))).error, undefined, leg);
    assert.deepEqual({ signatures: signatures.length, ...executeCounts(world.node) }, { signatures: 1, confirmTx: 1, broadcastTx: 1 }, `${leg}: signed and sent once`);
  }
  await world.wallet.close();

  // Startup recovery: the read-time resend of a retained CREATE, under its recovery id. The anchor's two stop checks before the pass read
  // clear; the stop then appears for the pass's own EB2, which records the recovery as suspended.
  const directory = privateDataDirectory(t), recoveryKill = join(directory, 'KILL');
  const host = await walletSessionWorld(t, { directory, stopped: createStopCheck(directory) });
  await host.finalize();
  let armed = false;
  const anchorStop = () => { const answer = existsSync(recoveryKill); if (armed) { armed = false; writeFileSync(recoveryKill, ''); } return answer; };
  const p = await pendingCreate(t, anchorStop);
  p.w.controls.runCreate = (op, work) => { p.counts.runCreates++; return host.port.runCreate(op, work); };
  assert.equal(typeof (await p.read(async () => { armed = true; return true; })).status, 'string', 'the read answers its readback');
  assert.deepEqual(await suspensionRows(directory), [[`demo/recovery/${p.signed.hash}`, 'suspended', 'seller_stopped', 'EB2', true]]);
  rmSync(recoveryKill);
  await host.restart();
  assert.equal(typeof (await p.read()).status, 'string', 'after KILL is removed and a restart the read still answers readback only');
  assert.deepEqual([p.counts.recoveries, p.resends.length, p.recoveryRow()], [0, 0, null], 'no recovery intent, signature or send');
});

const OTHER_JOB = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
// `p`'s retained CREATE replaced by its intent's own CREATE with `edit(op)` applied to the CREATE's operation, signed again with the
// same key and kept as the issued intent's CREATE.
async function retainEdited(p, edit) {
  const row = await p.w.journal.get(p.publicationKey);
  const transaction = structuredClone(row.transaction);
  edit(transaction.content.data[1]);
  const signedTransaction = await signSdkCreate(transaction);
  await p.w.sourceJournal.put(`source/${RETAINED_JOB}`, { stage: 'signed', hash: signedTransaction.hash, signedTransaction });
  await p.w.journal.put(p.publicationKey, { ...row, hash: signedTransaction.hash });
}
const recoveryRows = (p) => [...p.w.journal.rows.keys()].filter((key) => key.startsWith('demo/recovery/'));

test('a signed CREATE withheld by a stop cannot be resent by read-time recovery after restart, even though recovery has another operation id', async (t) => {
  // The publication's pass signs the CREATE, then the wallet's own stop check sees KILL and refuses its send: the pass records the
  // publication as suspended, and the signed CREATE stays retained under its hash.
  const h = await recoveryHost(t);
  const walletStop = Object.assign(new Error('TEST the client boundary refused: writes are stopped'), { code: 'writes_stopped' });
  const p = await pendingCreate(t, h.isStopped, { publishThrough: h.runCreate, afterSign: () => { h.createKill(); throw walletStop; } });
  assert.equal(p.published?.code, 'writes_stopped');
  assert.deepEqual(await suspensionRows(h.directory), [[p.publicationKey, 'suspended', 'writes_stopped', 'EB5r', true]]);
  h.removeKill();
  await h.restart();
  p.w.controls.runCreate = countedRunCreate(h.runCreate, p.counts);
  // The same publication with its ordinary authorize callback, a resend-enabled read, and the prior source and wallet lanes'
  // reconcilers (run by a publication of another job) each open the resend's pass under the recovery id; it consults the publication.
  const again = await p.w.open().publish({ logicalAddress: p.input.logicalAddress, artifact: await p.w.artifact(RETAINED_JOB), artifactKind: p.input.artifactKind, authorize: () => true });
  assert.equal(again.status, 'indeterminate', JSON.stringify(again));
  assert.equal(typeof (await p.read()).status, 'string', 'the read answers its readback');
  await assert.rejects(p.w.publish(p.w.open(), OTHER_JOB), { code: 'indeterminate', message: /source transaction requires readback \(pending\)/ });
  p.w.sourceJournal.rows.delete(`source/${RETAINED_JOB}`);
  await p.w.journal.put('demo/wallet/lane', { stage: 'broadcast-started', hash: p.signed.hash, signedTransaction: p.signed.signedTransaction });
  await assert.rejects(p.w.publish(p.w.open(), OTHER_JOB), { code: 'indeterminate', message: /wallet CREATE requires readback \(pending\)/ });
  assert.deepEqual([p.counts.runCreates, p.counts.recoveries, recoveryRows(p)], [4, 0, []], 'each pass was refused before the recovery intent, and nothing was sent');
  assert.deepEqual((await suspensionRows(h.directory)).map(([operationId]) => operationId), [p.publicationKey], 'only the publication is suspended');

  // The control: a retained CREATE with neither its recovery id nor its publication suspended is sent again, as the same
  // retained bytes. The same CREATE with its publication suspended sends nothing and writes no recovery row.
  const controlHost = await recoveryHost(t);
  const control = await pendingCreate(t, controlHost.isStopped);
  control.w.controls.runCreate = countedRunCreate(controlHost.runCreate, control.counts);
  await control.read();
  assert.deepEqual([control.resends, control.recoveryRow()?.stage], [[control.signed.signedTransaction], 'issued'], 'the retained bytes are resent once');
  const held = await pendingCreate(t, controlHost.isStopped);
  held.w.controls.runCreate = countedRunCreate(controlHost.runCreate, held.counts);
  await controlHost.stop(held.publicationKey);
  await controlHost.restart();
  await held.read();
  assert.deepEqual([held.counts.runCreates, held.resends, recoveryRows(held)], [1, [], []], 'a suspended publication holds a resend that would be sent');

  // A retained CREATE with no usable signed address, or whose binding names another authority, address or writer, belongs to no
  // operation the recovery can consult: the read rejects before any pass, so it never answers as a recovery that only read back.
  const edits = {
    'no logical address': (op) => { delete op.metadata.logicalAddress; },
    'an empty logical address': (op) => { op.metadata.logicalAddress = ''; },
    'another authority': (op) => { op.metadata.artifactBinding.authority = 'TEST-other-authority'; },
    'another bound address': (op) => { op.metadata.artifactBinding.logicalAddress = `${op.metadata.logicalAddress}:TEST-other`; },
    'another writer': (op) => { op.metadata.artifactBinding.writer = BUYER.claim; },
  };
  for (const [label, edit] of Object.entries(edits)) {
    const r = await pendingCreate(t, () => false);
    await retainEdited(r, edit);
    await assert.rejects(r.read(), { code: 'indeterminate', message: /^the retained CREATE / }, label);
    assert.deepEqual([r.counts.runCreates, r.counts.recoveries, recoveryRows(r)], [0, 0, []], label);
  }
});

test('a final stop seen by the shipped wallet gate and a rethrown fixture stop each record a durable suspension and refuse the next pass', async (t) => {
  // The shipped path: KILL appears inside the gate's own final stop check, after the kit's refresh passed. The phase's last stop
  // read is the approval hold's, right after the gate's final stop check, so that check is the one before it.
  const control = await authorizedControl(t);
  const index = control.world.trace.finalStopIndex('sign') - 1;
  const l = await killableListingWorld(t);
  l.world.trace.stopAt('sign', l.kill, { index });
  const first = await l.publish();
  assert.notEqual(first.value?.status, 'present', JSON.stringify(first.value ?? first.error?.code));
  assert.deepEqual(l.effects(), [0, 0, 0], 'nothing was signed or sent');
  const [suspension] = await suspensionState(l.directory);
  assert.match(suspension.operationId, /^demo\/artifact\//);
  assert.deepEqual([suspension.state, suspension.cause, suspension.boundary, suspension.acknowledged], ['suspended', 'seller_stopped', 'EB5r', true]);
  l.unkill();
  await l.world.restart();
  const again = await l.publish();
  assert.deepEqual([again.error?.code, again.error?.cause], ['seller_stopped', 'operation_suspended']);
  assert.deepEqual(l.effects(), [0, 0, 0], 'the repeated publication signed and sent nothing');

  // The fixture path: the kit's checks pass, then the client boundary's own stop check refuses writes_stopped at the inner
  // signature and the pass's work rethrows the client gate's error.
  const e = await ebWorld(t);
  const op = { operationId: 'demo/artifact/TEST-inner', lane: 'lane-inner', operationClass: 'job-create', currentAuthorization: () => true };
  let innerCalls = 0;
  const innerStop = Object.assign(new Error('TEST the client boundary refused: writes are stopped'), { code: 'writes_stopped' });
  await assert.rejects(testRunCreate({ effectBoundary: e.build().boundary }).runCreate(op, () => { innerCalls += 1; throw gateWrapped(innerStop); }), { code: 'writes_stopped' });
  assert.deepEqual(await suspensionRows(e.dataDirectory), [['demo/artifact/TEST-inner', 'suspended', 'writes_stopped', 'EB5r', true]]);
  await assert.rejects(testRunCreate({ effectBoundary: e.build().boundary }).runCreate(op, () => { innerCalls += 1; }), SUSPENDED, 'refused after a restart');
  assert.equal(innerCalls, 1, 'the retry was refused before any inner call');
});

// In a phase of the shipped wallet path, the index of the wallet's own stop check before the gate's: the phase's last four stop reads
// are the kit's refresh and approval hold, then its final stop check and approval hold again.
const walletStopIndex = (trace, phase) => trace.finalStopIndex(phase) - 4;

test('a stop seen by the shipped wallet after the kit final stop records before its envelope or recovery readback settles and refuses after restart', async (t) => {
  const control = await authorizedControl(t);
  // Before the signature: the kit pass's own checks read clear, then the wallet's own stop check sees KILL. The wallet answers a
  // failed envelope, and the pass has recorded the stop before that answer reached the anchor.
  const l = await killableListingWorld(t);
  l.world.trace.stopAt('sign', l.kill, { index: walletStopIndex(control.world.trace, 'sign') });
  const first = await l.publish();
  assert.match(first.value?.reason ?? '', /^writes_stopped: /, JSON.stringify(first.value ?? first.error?.code));
  assert.deepEqual(l.effects(), [0, 0, 0], 'nothing was signed or sent');
  const [suspension, ...others] = await suspensionRows(l.directory);
  assert.match(suspension[0], /^demo\/artifact\//);
  assert.deepEqual([suspension.slice(1), others], [['suspended', 'writes_stopped', 'EB5r', true], []]);
  l.unkill();
  await l.world.restart();
  const again = await l.publish();
  assert.deepEqual([again.error?.code, again.error?.cause], ['seller_stopped', 'operation_suspended'], 'the repeated publication is refused by the consult');
  assert.deepEqual(l.effects(), [0, 0, 0], 'the repeat signed and sent nothing');

  // After the kit's refresh and final stop let the signature through: the wallet's own stop check before the confirmation sees KILL.
  const late = await killableListingWorld(t);
  late.world.trace.stopAt('confirmTx', late.kill, { index: walletStopIndex(control.world.trace, 'confirmTx') });
  await late.publish();
  assert.deepEqual(late.effects(), [1, 0, 0], 'signed, and nothing was sent');
  const [lateSuspension] = await suspensionRows(late.directory);
  assert.deepEqual(lateSuspension.slice(1), ['suspended', 'writes_stopped', 'EB5r', true]);
  late.unkill();
  await late.world.restart();
  await assert.rejects(late.world.port.runCreate({ operationId: lateSuspension[0], lane: 'seller-wallet', operationClass: 'job-create', currentAuthorization: () => true },
    () => assert.fail('TEST the suspended publication ran')), SUSPENDED, 'a pass of the same operation is refused after restart');

  // A request outside any pass reaches no pass's callback: its failed answer records nothing.
  late.kill();
  const outside = await late.world.session.walletFactory({ anchorJournal: late.world.session.artifactJournal }).request({ method: 'sendTransaction', params: [{ kind: 'TEST-outside-a-pass' }] });
  late.unkill();
  assert.equal(outside.success, false, JSON.stringify(outside));
  assert.equal((await suspensionState(late.directory)).length, 1, 'only the confirmation\'s stop is suspended');
  // The callback records only a stop: a timeout of a check whose window other work had spent is the ordinary pass timeout.
  const e = await ebWorld(t);
  const { boundary } = e.build();
  const timedOut = Object.assign(new Error('TEST the stop check did not answer in time'), { code: 'stop_check_timeout' });
  const op = e.op({ operationId: 'demo/artifact/TEST-late-timeout', lane: 'lane-late' });
  assert.equal(await boundary.withFence(op, (held) => boundary.recordClientStop(held, gateWrapped(timedOut))), undefined, 'the answer is unchanged');
  assert.deepEqual(await suspensionState(e.dataDirectory), [], 'a late stop_check_timeout records nothing');
  let released = null;
  assert.equal(await boundary.withFence(op, async (held) => { released = held; return 'ran'; }), 'ran', 'the operation is not suspended');
  await assert.rejects(boundary.recordClientStop(released, gateWrapped(Object.assign(new Error('TEST writes are stopped'), { code: 'writes_stopped' }))),
    { code: 'tp1_fence_not_owned' }, 'a pass that has ended records nothing more');
  assert.deepEqual(await suspensionState(e.dataDirectory), []);
});

test('a repeated general wallet message sign cannot bypass the seller operation\'s prior suspension', async (t) => {
  const directory = privateDataDirectory(t), kill = join(directory, 'KILL');
  const world = await walletSessionWorld(t, { directory, stopped: createStopCheck(directory) });
  await world.finalize();
  const signatures = [];
  // A general message signature, made through the client's own message signer, inside one named seller kit pass.
  const signMessage = async () => {
    const answer = await world.session.walletFactory({ anchorJournal: world.session.artifactJournal }).request({ method: 'sign', params: ['TEST general message'] });
    if (answer?.success) signatures.push(answer.data.signature);
    return answer;
  };
  const pass = (operationId) => world.port.runCreate({ operationId, lane: 'seller-wallet', operationClass: 'job-create', currentAuthorization: () => true }, signMessage);
  assert.equal((await pass('demo/artifact/TEST-message-control')).success, true, 'the control signs');
  writeFileSync(kill, '');
  await assert.rejects(pass('demo/artifact/TEST-message'), { code: 'seller_stopped' });
  rmSync(kill);
  assert.deepEqual(await suspensionRows(directory), [['demo/artifact/TEST-message', 'suspended', 'seller_stopped', 'EB2', true]]);
  await world.restart();
  await assert.rejects(pass('demo/artifact/TEST-message'), SUSPENDED, 'the seller consult refuses before the client signer');
  assert.equal(signatures.length, 1, 'only the control was signed');
});

test('a job suspended before its first CREATE signature has no retained candidate: an explicit resume request makes no CREATE and the job stays suspended', { timeout: 300_000 }, async (t) => {
  let onApproval = null, r = null;
  // The operator answers yes; KILL appears as it approves the job's commitment CREATE, after every check the route and the anchor
  // make before the CREATE's pass, so that pass's own EB2 observes it before any signature.
  const approval = (dataDirectory) => ({ approvalMode: 'manual', approve: manualApprovalFor({ t, directory: dataDirectory, now: () => r.clock.now(),
    operator: async () => { onApproval?.(); onApproval = null; return true; } }).approve });
  r = await resumeHostWorld(t, { approval });
  const jobId = resumeJob(1), kill = join(r.files.dataDirectory, 'KILL');
  await r.agree(jobId);
  const before = r.effects();
  onApproval = () => writeFileSync(kill, '');
  const stopped = await r.commit(jobId);
  assert.notEqual(stopped.status, 200, JSON.stringify(stopped.body));
  const [suspension] = await suspensionState(r.files.dataDirectory);
  assert.match(suspension?.operationId ?? '', /^demo\/artifact\//);
  assert.deepEqual([suspension.state, suspension.cause, suspension.boundary, suspension.acknowledged], ['suspended', 'seller_stopped', 'EB2', true]);
  assert.deepEqual(await r.world.port.artifactAnchor.withheldCreates({ jobId }), [], 'nothing was signed, so no CREATE is retained');
  rmSync(kill);
  await r.restart();
  r.clock.advance(PAST_LEASE_MS);
  // A plain repeated request is refused: the route holds the stopped attempt for reconciliation.
  const repeated = await r.commit(jobId);
  assert.equal(repeated.status, 503, JSON.stringify(repeated.body));
  // The job CREATE's own pass, as its publication runs it on the host's runCreate, is refused by its consult before any work.
  let worked = false;
  await assert.rejects(r.world.port.runCreate({ operationId: suspension.operationId, lane: 'seller-wallet', operationClass: 'job-create', currentAuthorization: () => true },
    async () => { worked = true; }), SUSPENDED);
  assert.equal(worked, false);
  // The buyer's explicit resume names the suspended operation; with no retained candidate it makes no CREATE.
  r.clock.advance(PAST_LEASE_MS);
  const resumed = await r.commit(jobId, { resume: { operationId: suspension.operationId, lane: 'seller-wallet', hash: 'f'.repeat(64) } });
  assert.notEqual(resumed.status, 200, JSON.stringify(resumed.body));
  assert.deepEqual([r.effects(), r.broadcasts(jobId)], [before, []], 'no CREATE was confirmed or broadcast');
  const latest = await storeOver(r.files.dataDirectory).latest(suspension.operationId);
  assert.deepEqual([latest.seq, latest.state], [1, 'suspended'], 'the job stays suspended');
});

// Last in the file: the process stop flag cannot be cleared, and this file runs in its own process.
test('the shutdown stop flag still stops the host, and KILL is checked in addition', async (t) => {
  const w = await killHost(t), host = await w.start();
  const job = await admittedJob(w, host, 'shutdown');
  w.createKill();
  assert.equal(refusalOf(await postSigned(host, await job.propose())), 'seller_stopped', 'KILL alone stops the host');
  w.removeKill();
  assert.equal((await postSigned(host, await job.propose())).status, 200, 'without KILL or a stop the host serves');
  requestStop();
  const effects = w.effects();
  const stopped = await postSigned(host, await job.propose());
  assert.deepEqual([stopped.status, refusalOf(stopped)], [503, 'seller_stopped'], 'the shutdown flag alone stops the host');
  await job.verify(stopped);
  assert.equal(w.effects(), effects);
  assert.equal(createStopCheck(w.dataDirectory)(), true, 'the stop check reads the shutdown flag with no KILL present');
});

// Also after the test above, and before the last one: it needs the stop flag the test above set.
test('a pass stopped only by the shutdown flag records no suspension, whether the kit check or the client gate refuses; with KILL present as well it records one', async (t) => {
  const e = await ebWorld(t), stop = killDirectory(t);
  e.control.shutdownOnly = stop.isStopped.shutdownOnly;
  assert.equal(stop.isStopped.shutdownOnly(), true, 'the shutdown flag is set and KILL is absent');
  const { boundary } = e.build();
  e.control.stopHook = () => stop.isStopped();
  await assert.rejects(boundary.pass(e.op({ operationId: 'op-close', lane: 'lane-close' }), e.sign(), e.send()), { code: 'seller_stopped' });
  assert.deepEqual([e.counts.signer, e.counts.transport], [0, 0], 'nothing was signed or sent');
  assert.deepEqual(await suspensionState(e.dataDirectory), [], 'the kit check recorded nothing');
  // The client gate's own refusal, rethrown by the pass's work after the kit's checks passed.
  e.control.stopHook = null;
  const op = { operationId: 'op-close-gate', lane: 'lane-close-gate', operationClass: 'job-create', currentAuthorization: () => true };
  const innerStop = Object.assign(new Error('TEST the client boundary refused: writes are stopped'), { code: 'writes_stopped' });
  await assert.rejects(testRunCreate({ effectBoundary: e.build().boundary }).runCreate(op, () => { throw gateWrapped(innerStop); }), { code: 'writes_stopped' });
  assert.deepEqual(await suspensionState(e.dataDirectory), [], 'the client gate\'s refusal recorded nothing');
  // With KILL present as well the stop is the operator's and is recorded.
  stop.createKill();
  assert.equal(stop.isStopped.shutdownOnly(), false);
  e.control.stopHook = () => stop.isStopped();
  await assert.rejects(e.build().boundary.pass(e.op({ operationId: 'op-close-kill', lane: 'lane-close-kill' }), e.sign(), e.send()), { code: 'seller_stopped' });
  assert.deepEqual(await suspensionRows(e.dataDirectory), [['op-close-kill', 'suspended', 'seller_stopped', 'EB2', true]]);
});

test('a seller_stopped refusal whose reason is host-closed records no suspension, also when the client gate re-wraps it; the same refusal from KILL records one', async (t) => {
  const { HOST_CLOSED, createHostEffectGate } = await import('../src/host-effect-gate.mjs');
  const { EmbeddedWalletError } = await import('../../dacs-client/src/public/portal/embedded-wallet/sdk-provider.mjs');
  // The refusal a closed host gate's hook throws, made fresh for each case.
  const hostClosed = () => {
    const closed = createHostEffectGate(() => false);
    closed.close();
    try { closed.assertLocalEffectAdmission(); } catch (refusal) { return refusal; }
    throw new Error('TEST a closed gate admitted an effect');
  };
  const sample = hostClosed();
  assert.deepEqual([sample.code, sample.status, Object.hasOwn(sample, 'reason') && sample.reason], ['seller_stopped', 503, HOST_CLOSED], 'the hook throws seller_stopped with own reason host-closed');
  const e = await ebWorld(t), stop = killDirectory(t);
  const { boundary, suspensions } = e.build();

  // A signer inside the pass (EB5r) throws the refusal: the same error leaves and nothing is recorded.
  const inSigner = hostClosed();
  await assert.rejects(boundary.pass(e.op({ operationId: 'op-signer', lane: 'lane-signer' }), () => { throw inSigner; }, e.send()), (error) => error === inSigner);
  assert.equal(await suspensions.latest('op-signer'), null, 'a refusal thrown by the signer records no suspension');

  // The client gate's re-wrap: the same code, the hook's error only as its cause, recorded through the client stop path.
  const rewrapped = new EmbeddedWalletError('seller_stopped', 'the effect gate refused; nothing was signed or sent', { cause: hostClosed() });
  await boundary.withFence(e.op({ operationId: 'op-rewrapped', lane: 'lane-rewrapped' }), (held) => boundary.recordClientStop(held, rewrapped));
  assert.equal(await suspensions.latest('op-rewrapped'), null, 'the re-wrapped refusal records no suspension');

  // A stop predicate that throws the refusal: stop_check_failed whose cause is the refusal, and nothing is recorded.
  const fromStop = hostClosed();
  e.control.stopHook = () => { throw fromStop; };
  await assert.rejects(boundary.pass(e.op({ operationId: 'op-stop-check', lane: 'lane-stop-check' }), e.sign(), e.send()),
    (error) => error.code === 'stop_check_failed' && error.cause === fromStop);
  assert.equal(await suspensions.latest('op-stop-check'), null, 'a stop_check_failed caused by the refusal records no suspension');
  assert.deepEqual([e.counts.signer, e.counts.transport], [0, 0], 'nothing was signed or sent');

  // Control: KILL with the gate open records one suspension for the same kind of pass.
  e.control.stopHook = () => stop.isStopped();
  stop.createKill();
  await assert.rejects(boundary.pass(e.op({ operationId: 'op-kill', lane: 'lane-kill' }), e.sign(), e.send()), { code: 'seller_stopped' });
  const killed = await suspensions.latest('op-kill');
  assert.deepEqual([killed?.state, killed?.cause], ['suspended', 'seller_stopped'], 'KILL records one suspension');
});
