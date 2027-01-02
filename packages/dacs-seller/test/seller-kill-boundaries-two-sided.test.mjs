import { onWindowDeployment } from './helpers/order-deployment.mjs';
// The KILL file at every seller boundary: the composed host's routes, the challenge ledger, the effect boundary, the wallet's
// signature-to-broadcast span and a read-time CREATE recovery. Each stop is a real `<dataDirectory>/KILL` entry read by the kit's
// check; a step is reached with the barrier hooks the effect-boundary tests use (a parked read, a node read, a signer callback).
// The operation suspensions a stop leaves are asserted through the store's own report (suspensionState) and the next pass's refusal.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';

import { tmpdir } from 'node:os';
import { join } from 'node:path';
import DatabaseSync from 'better-sqlite3';
import { canonicalize, generateCanonicalJobId, identityBundleHash, sha256Hex } from '@kynesyslabs/dacs';

// First of the local modules: it installs the purchase-admission double, so every source module below is imported after it.

const { commitmentFixture, paymentEvidenceFor, withoutPaymentEvidence } = await import('./helpers/commitment-fixture.mjs');
const { KIT_TP1_VET_MODE } = await import('./helpers/seller-vet-mode.mjs');

const { NOW, seller } = await import('./helpers/protocol-fixture.mjs');

const { enrollment, scriptedNode, testWalletSession } = await import('./helpers/kit-wallet-session.mjs');
const { FIXTURE_ENDPOINT } = await import('./helpers/wire-buyer.mjs');
const { proxyListener } = await import('./helpers/listener-host.mjs');
const { integrityRoleOf, readOnlyRoleOf } = await import('./helpers/agent-signing.mjs');
const { hostBuyer } = await import('./helpers/host-context-client.mjs');

const { createStopCheck } = await import('../src/kill-switch.mjs');
const { startSellerHost } = await import('../src/host.mjs');
const { createSellerChallengeLedger } = await import('../src/dacs/seller-challenge-ledger.mjs');

const { SELLER_PROFILE } = await import('../src/dacs/session-admission.mjs');

// A retained CREATE the source reports pending, so a read-time resend is open (as devnet-storage-write-recovery.test.mjs builds it).

const PROPOSALS = '/dacs/v1/agreements/proposals';

const digest = (label) => createHash('sha256').update(String(label)).digest('hex');
const jobFor = (label) => generateCanonicalJobId({ timestamp: NOW, entropy: createHash('sha256').update(String(label)).digest().subarray(0, 10) });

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
    start: async () => { const host = await onWindowDeployment(startSellerHost, options); hosts.push(host); return host; },
    createKill: () => writeFileSync(kill, ''),
    removeKill: () => rmSync(kill, { recursive: true, force: true }),
    reservation: (jobId, route = PROPOSALS) => storeRead('SELECT state FROM kit_reservations WHERE jobId = ? AND route = ?', jobId, route)[0] ?? null,
    challenges: (jobId) => storeRead('SELECT state FROM kit_challenges WHERE jobId = ?', jobId),
    effects: () => counts.effect };
}

// A job whose context is admitted over the host's wire; `propose()` signs a fresh proposal request, `state()` a state read.

// A signed proposal for a job whose context the host never admitted: a new purchase.

// Each stop cut needs a CREATE with its approval recorded and the confirmation wait elapsed.

// ---------------------------------------------------------------- the challenge ledger

const PIN = { listingId: 'listing', version: 1, contentHash: digest('listing') };
const PROFILE = { standardRevision: SELLER_PROFILE.standardRevision, documentVersions: SELLER_PROFILE.documentVersions };
const LEDGER_BUYER = `did:demos:agent:${digest('TEST ledger buyer')}`;
const LEDGER_SELLER = `did:demos:agent:${digest('TEST ledger seller')}`;
const SCOPE = digest('TEST scope');
const { FIXTURE_PROFILE } = await import('./helpers/wire-authority-fixture.mjs');
function issue(ledger, jobId) {
  const request = { jobId, buyer: LEDGER_BUYER };
  const evaluationInputs = canonicalize({ ...request, challengeScopeHash: SCOPE, profile: FIXTURE_PROFILE });
  return ledger.issue(request, SCOPE, { evaluationInputs, assertStillLive() {} });
}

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
  assert.throws(() => issue(ledger, jobFor('issue')), { code: 'seller_stopped', status: 503 });
  assert.deepEqual(l.rows(), [], 'a stopped issuance writes no row');
  stop.removeKill();
  const { sessionNonce: open } = issue(ledger, jobFor('attempt'));
  const { sessionNonce: replayed } = issue(ledger, jobFor('replay'));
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
  assert.throws(() => issue(ledger, jobFor('cut-issue')), { code: 'seller_stopped', status: 503 });
  assert.deepEqual(l.rows(), []);
  stop.removeKill();
  const { sessionNonce } = issue(ledger, jobFor('cut-attempt'));
  assert.equal(stop.isStopped(), false, 'the route\'s early check is open');
  armed = true;
  const input = l.inputOf(jobFor('cut-attempt'), sessionNonce);
  assert.deepEqual(ledger.attempt(input), { kind: 'refused', code: 'seller_stopped', status: 503 });
  assert.deepEqual(l.rows().map(({ state, presentationHash }) => ({ state, presentationHash })), [{ state: 'failed', presentationHash: input.presentationHash }], 'the row is used up, with the presentation recorded');
  stop.removeKill();
  assert.deepEqual(ledger.attempt(input), { kind: 'refused', code: 'context_challenge_failed', status: 409, cause: 'seller_stopped' }, 'the used challenge is not attempted again');
});

// The stop check that answers open the first time it is read and creates KILL right after: the route's own early check, then the ledger's.

// The wallet session's own runCreate, finalized over `stopped`: the effect boundary and pass a composed anchor runs its resend in.

// The port's own `artifactAnchor`, the handle the host is given, after the host's stages finalized the port over the host's stop
// check for `directory`. The anchor the port composes there keeps the composition's runCreate and stop check; its source, journal and
// wallet are a `pendingCreate` fixture's, so a retained CREATE eligible for a resend is read through the port. `anchorStop`
// wraps the stop check the anchor itself reads; the port's pass keeps the composition's own.

// ---------------------------------------------------------------- operation suspensions

// The suspension items of `dataDirectory` as [operationId, state, cause, boundary, acknowledged], in operation id order.

// A host step's refusal as the client's effect gate passes it on: the same code, with the original as its cause.

// Lets queued work and file I/O run until `done()` holds, at most `turns` event-loop turns; not a sleep.

// Suspension filesystem steps whose record publication fails while `failing` is set.

// Every file under `<dataDirectory>/effects` outside the suspensions, by path relative to `dataDirectory`, with its bytes.

// A suspension record as a lane file holds it, without `seq`, `lane` and `operationId`, which writeLane adds.

// Writes `records` (record objects, or raw text) as the lane of `operationId` (or the given `lane`) under `dataDirectory`; returns its path.

// `p`'s retained CREATE replaced by its intent's own CREATE with `edit(op)` applied to the CREATE's operation, signed again with the
// same key and kept as the issued intent's CREATE.

// In a phase of the shipped wallet path, the index of the wallet's own stop check before the gate's: the phase's last four stop reads
// are the kit's refresh and approval hold, then its final stop check and approval hold again.

