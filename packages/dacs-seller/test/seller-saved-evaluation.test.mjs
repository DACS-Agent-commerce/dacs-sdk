import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const privateProfile = new URL('../../../test/wire/privateProfile.mjs', import.meta.url).href;
await import(privateProfile);
const { BASE_REQUIREMENT, canonicalize, challengeDigest, contentHash, expectedEvaluations, identityBundleHash, indeterminateCredentials, presentedRefusal, sha256Hex, signedBytes } = await import('@kynesyslabs/dacs');
const { createWireSellerContextRoute, savedEvaluationFor } = await import('../src/dacs/seller-context-route.mjs');
const { TEST_BINDING } = await import('./helpers/agent-signing.mjs');
const { createSellerTransportStore } = await import('./helpers/bound-transport-store.mjs');
const { contextCapability, contextHostFixture, hostBuyer, presentContextAnswer } = await import('./helpers/host-context-client.mjs');
const { hostAuthority } = await import('./helpers/kit-wallet-session.mjs');
const { contextWireWorld } = await import('./helpers/context-wire-world.mjs');
const { fixtureListing } = await import('./fixtures/listings.mjs');
const { JOB, NOW, buyer, seller, testWallet } = await import('./helpers/protocol-fixture.mjs');
const { sellerStoreInternals } = await import('../src/dacs/seller-transport-auth.mjs');
const { SELLER_REQUIREMENT } = await import('../src/devnet-demo/agreement-context.mjs');
import Database from 'better-sqlite3';

const OTHER_JOB = '01J8N4YV7YVYQ4DB7M8T4C7W0D';
const PROFILE = TEST_BINDING.profile;
const KILL_HELPER = fileURLToPath(new URL('./helpers/seller-saved-eval-kill.mjs', import.meta.url));
const otherBuyer = testWallet(77);
const otherSeller = testWallet(88);

function tempStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'TEST-saved-eval-'));
  const path = join(dir, 'transport.sqlite');
  const store = createSellerTransportStore({ path, now: () => NOW });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { store, db: sellerStoreInternals(store).db, path };
}

function insertChallenge(db, { id, jobId = JOB, buyerClaim = buyer.claim, state = 'issued', issuedAt = NOW, expiresAt = NOW + 60_000, accepted = null, sellerClaim = seller.claim, listingPin = undefined, profile = PROFILE, buyerRequirement = undefined, evaluationInputs = undefined }) {
  const challengeScopeHash = sha256Hex(`scope-${id}`);
  const pin = listingPin === undefined ? { listingId: 'test-listing', version: 1, contentHash: 'a'.repeat(64) } : listingPin;
  const inputs = evaluationInputs !== undefined ? evaluationInputs
    : buyerRequirement === undefined ? null
    : canonicalize({ jobId, buyer: buyerClaim, challengeScopeHash, seller: sellerClaim, ...(pin === null ? {} : { listingPin: pin }), profile, buyerRequirement });
  db.prepare(`INSERT INTO kit_challenges (nonce, jobId, buyer, challengeScopeHash, issuedAt, expiresAt, state, accepted, evaluationInputs)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(sha256Hex(id), jobId, buyerClaim, challengeScopeHash, issuedAt, expiresAt, state, accepted, inputs);
}

function resignListing(base, change) {
  const draft = structuredClone(base);
  delete draft.signature;
  change(draft);
  const value = seller.signBytes(signedBytes('dacs-listing:v1:', contentHash(draft))).toString('base64url');
  return { ...draft, signature: { algorithm: 'ed25519', signer: seller.claim, value } };
}

function readDb(dataDirectory, fn) {
  const db = new Database(join(dataDirectory, 'transport', 'transport.sqlite'));
  try { return fn(db); } finally { db.close(); }
}

function rowsOf(dataDirectory, jobId = JOB) {
  return readDb(dataDirectory, (db) => ({
    challenges: db.prepare('SELECT nonce, state, buyer FROM kit_challenges WHERE jobId = ? ORDER BY rowid').all(jobId),
    admissions: db.prepare('SELECT jobId, state FROM kit_context_admissions WHERE jobId = ?').all(jobId),
    allocations: db.prepare('SELECT jobId, state FROM kit_allocations WHERE jobId = ?').all(jobId),
  }));
}

test('savedEvaluationFor builds sellerAboutBuyer from saved evaluationInputs and profile', (t) => {
  const { store, db } = tempStore(t);
  const listing = fixtureListing(seller, { now: NOW });
  const pin = { listingId: listing.listingId, version: listing.listingVersion, contentHash: contentHash(listing) };
  store.bind({ seller: seller.claim, listingPin: pin });
  const read = savedEvaluationFor({ store });
  assert.equal(read(JOB), null, 'missing row returns null');

  insertChallenge(db, { id: 'first', listingPin: pin, buyerRequirement: listing.buyerRequirement });
  const actual = read(JOB);
  assert.equal(typeof actual?.then, 'undefined', 'answer is synchronous');
  const expected = expectedEvaluations(
    { job: JOB, profile: sha256Hex(canonicalize(PROFILE)), chain: PROFILE.chainIdentity, parties: { buyer: buyer.claim, seller: seller.claim, orchestrator: seller.claim } },
    { buyerAboutSeller: SELLER_REQUIREMENT, sellerAboutBuyer: listing.buyerRequirement },
  ).evaluations.sellerAboutBuyer;
  assert.deepEqual(actual, expected);

  // Two rows for the same buyer (e.g. replaced expired challenge) still yield that buyer's saved evaluation.
  insertChallenge(db, { id: 'second', issuedAt: NOW + 1000, expiresAt: NOW + 61_000, listingPin: pin, buyerRequirement: listing.buyerRequirement });
  assert.deepEqual(read(JOB), expected);
});

test('savedEvaluationFor returns null when saved evaluationInputs omit buyerRequirement, listingPin, or profile is not TP-1', (t) => {
  const { store, db } = tempStore(t);
  const listing = fixtureListing(seller, { now: NOW });
  const pin = { listingId: listing.listingId, version: listing.listingVersion, contentHash: contentHash(listing) };
  store.bind({ seller: seller.claim, listingPin: pin });

  insertChallenge(db, { id: 'missing-req', listingPin: pin, buyerRequirement: null });
  assert.equal(savedEvaluationFor({ store })(JOB), null);

  db.prepare('DELETE FROM kit_challenges').run();
  insertChallenge(db, { id: 'non-object-req', listingPin: pin, buyerRequirement: [] });
  assert.equal(savedEvaluationFor({ store })(JOB), null);

  db.prepare('DELETE FROM kit_challenges').run();
  insertChallenge(db, { id: 'missing-pin', listingPin: null, buyerRequirement: BASE_REQUIREMENT });
  assert.equal(savedEvaluationFor({ store })(JOB), null);

  db.prepare('DELETE FROM kit_challenges').run();
  insertChallenge(db, { id: 'bad-profile', listingPin: pin, buyerRequirement: BASE_REQUIREMENT, profile: { name: 'test-profile', version: '1' } });
  assert.equal(savedEvaluationFor({ store })(JOB), null);

  db.prepare('DELETE FROM kit_challenges').run();
  insertChallenge(db, { id: 'no-inputs' });
  assert.equal(savedEvaluationFor({ store })(JOB), null);
});

test('savedEvaluationFor returns null for conflicting buyers, unreadable rows, missing config, or another seller or pin', (t) => {
  const { store, db } = tempStore(t);
  const listing = fixtureListing(seller, { now: NOW });
  const pin = { listingId: listing.listingId, version: listing.listingVersion, contentHash: contentHash(listing) };
  const read = savedEvaluationFor({ store });
  assert.equal(read('not-a-job-id'), null);

  insertChallenge(db, { id: 'missing-config', listingPin: pin, buyerRequirement: listing.buyerRequirement });
  assert.equal(read(JOB), null, 'missing peer_meta config row');

  store.bind({ seller: seller.claim, listingPin: pin });

  db.prepare('DELETE FROM kit_challenges').run();
  insertChallenge(db, { id: 'b1', buyerClaim: buyer.claim, listingPin: pin, buyerRequirement: listing.buyerRequirement });
  insertChallenge(db, { id: 'b2', buyerClaim: otherBuyer.claim, listingPin: pin, buyerRequirement: listing.buyerRequirement });
  assert.equal(read(JOB), null, 'different buyers in two rows');

  db.prepare('DELETE FROM kit_challenges').run();
  insertChallenge(db, { id: 'bad-buyer', buyerClaim: 'not-a-claim', listingPin: pin, buyerRequirement: listing.buyerRequirement });
  assert.equal(read(JOB), null, 'unreadable buyer claim');

  db.prepare('DELETE FROM kit_challenges').run();
  insertChallenge(db, { id: 'bad-accepted', accepted: '{not-json', listingPin: pin, buyerRequirement: listing.buyerRequirement });
  assert.equal(read(JOB), null, 'unreadable accepted JSON');

  db.prepare('DELETE FROM kit_challenges').run();
  insertChallenge(db, { id: 'other-seller-row', accepted: JSON.stringify({ admission: { participants: [{ role: 'seller', claim: otherSeller.claim }] } }), listingPin: pin, buyerRequirement: listing.buyerRequirement });
  assert.equal(read(JOB), null, 'accepted row naming another seller');

  db.prepare('DELETE FROM kit_challenges').run();
  insertChallenge(db, { id: 'dup-seller-row', accepted: JSON.stringify({ admission: { participants: [{ role: 'seller', claim: seller.claim }, { role: 'seller', claim: otherSeller.claim }] } }), listingPin: pin, buyerRequirement: listing.buyerRequirement });
  assert.equal(read(JOB), null, 'accepted row naming two seller entries');

  db.prepare('DELETE FROM kit_challenges').run();
  insertChallenge(db, { id: 'store-pin', listingPin: pin, buyerRequirement: listing.buyerRequirement });
  db.prepare("UPDATE peer_meta SET value = ? WHERE key = 'config'").run(JSON.stringify({ seller: seller.claim, listingPin: { ...pin, contentHash: 'f'.repeat(64) } }));
  assert.equal(read(JOB), null, 'store bound to another listing pin');

  db.prepare("UPDATE peer_meta SET value = ? WHERE key = 'config'").run(JSON.stringify({ seller: otherSeller.claim, listingPin: pin }));
  assert.equal(read(JOB), null, 'store bound to another seller');

  db.prepare("UPDATE peer_meta SET value = '{broken' WHERE key = 'config'").run();
  assert.equal(read(JOB), null, 'unreadable store config');
});

test('real host serves first purchase, repeats with the same nonce, and refuses a second buyer with that nonce', async (t) => {
  let resolves = 0;
  const f = await contextHostFixture(t);
  const host = await f.start({
    ...hostAuthority([buyer.claim, otherBuyer.claim]),
    demDeliveryContext: contextCapability({
      resolveBuyer: async (input) => { resolves++; return presentContextAnswer(input); },
      recoverBuyer: async (input) => presentContextAnswer(input),
    }),
  });
  const firstBuyer = await f.buyerFor(host);
  const issued = await firstBuyer.challenge(JOB);
  assert.equal(issued.status, 200, issued.text);
  const nonce = issued.body.sessionNonce;

  const first = await firstBuyer.context(JOB, nonce);
  assert.deepEqual([first.status, first.body.disposition], [200, 'present'], first.text);
  assert.equal(resolves, 1);

  const repeat = await firstBuyer.context(JOB, nonce);
  assert.deepEqual([repeat.status, repeat.body.disposition], [200, 'present'], repeat.text);
  assert.equal(repeat.text, first.text);
  assert.equal(resolves, 1);
  assert.equal(rowsOf(f.dataDirectory).admissions.length, 1);

  // A second buyer presenting the first buyer's issued nonce on a separate job is refused with no admission.
  const otherJob = '01J8N4YV7YVYQ4DB7M8T4C7W0F';
  const issuedOther = await firstBuyer.challenge(otherJob);
  assert.equal(issuedOther.status, 200, issuedOther.text);
  const secondBuyer = await f.buyerFor(host, { buyer: otherBuyer });
  const stolen = await secondBuyer.context(otherJob, issuedOther.body.sessionNonce);
  assert.deepEqual([stolen.status, stolen.body.error], [409, 'context_challenge_mismatch'], stolen.text);
  assert.equal(rowsOf(f.dataDirectory, otherJob).challenges[0].state, 'failed');
  assert.equal(rowsOf(f.dataDirectory, otherJob).admissions.length, 0);
  // And presenting the first buyer's already-accepted nonce on JOB is refused without touching JOB.
  const stolenAccepted = await secondBuyer.context(JOB, nonce);
  assert.deepEqual([stolenAccepted.status, stolenAccepted.body.error], [409, 'peer_agreement_mismatch'], stolenAccepted.text);
  assert.equal(rowsOf(f.dataDirectory, JOB).admissions.length, 1);
});

test('real host keeps challenge issued on bad rows or foreign seller and admits once cleared', async (t) => {
  const f = await contextHostFixture(t);
  const host = await f.start();
  const client = await f.buyerFor(host);
  const issued = await client.challenge(JOB);
  assert.equal(issued.status, 200, issued.text);
  const nonce = issued.body.sessionNonce;

  // Conflicting buyer row in kit_challenges.
  readDb(f.dataDirectory, (db) => { insertChallenge(db, { id: 'conflict', buyerClaim: otherBuyer.claim, buyerRequirement: f.config.listing.buyerRequirement }); });
  const conflict = await client.context(JOB, nonce);
  assert.deepEqual([conflict.status, conflict.body.error], [503, 'session_admission_unavailable'], conflict.text);
  assert.equal(rowsOf(f.dataDirectory).challenges.find((r) => r.nonce === nonce).state, 'issued');
  assert.equal(rowsOf(f.dataDirectory).admissions.length, 0);
  readDb(f.dataDirectory, (db) => { db.prepare('DELETE FROM kit_challenges WHERE nonce = ?').run(sha256Hex('conflict')); });

  // Store metadata naming another seller.
  const originalMeta = readDb(f.dataDirectory, (db) => db.prepare("SELECT value FROM peer_meta WHERE key = 'config'").get().value);
  readDb(f.dataDirectory, (db) => {
    const parsed = JSON.parse(originalMeta);
    db.prepare("UPDATE peer_meta SET value = ? WHERE key = 'config'").run(JSON.stringify({ ...parsed, seller: otherSeller.claim }));
  });
  const foreign = await client.context(JOB, nonce);
  assert.deepEqual([foreign.status, foreign.body.error], [503, 'session_admission_unavailable'], foreign.text);
  assert.equal(rowsOf(f.dataDirectory).challenges.find((r) => r.nonce === nonce).state, 'issued');
  assert.equal(rowsOf(f.dataDirectory).admissions.length, 0);

  // Restore original config and repeat with the same nonce.
  readDb(f.dataDirectory, (db) => { db.prepare("UPDATE peer_meta SET value = ? WHERE key = 'config'").run(originalMeta); });
  const admitted = await client.context(JOB, nonce);
  assert.deepEqual([admitted.status, admitted.body.disposition], [200, 'present'], admitted.text);
});

test('promise-returning savedEvaluation is refused 503 and leaves the challenge issued', async (t) => {
  const w = await contextWireWorld(t);
  const req = await w.startContext();
  w.behaviour.savedEvaluation = (jobId) => Promise.resolve({
    session: { job: jobId, parties: { buyer: w.buyer.claim, seller: w.seller.claim }, profile: w.wire.binding.profile },
    evaluator: w.seller.claim, subject: w.buyer.claim, requirement: sha256Hex('TEST-req'),
  });
  const answer = await w.post(req);
  assert.deepEqual([answer.status, answer.body.error], [503, 'session_admission_unavailable'], answer.text);
  assert.equal(w.challengeOf(req.nonce).state, 'issued');
  assert.equal(w.rowOf(), null);
  assert.equal(w.counts.holds.length, 0);
});

test('evaluation is identical across restart and refuses an answer from a changed Listing requirement', async (t) => {
  const f = await contextHostFixture(t);
  const host1 = await f.start();
  const buyer1 = await f.buyerFor(host1);
  const issued1 = await buyer1.challenge(JOB);
  assert.equal(issued1.status, 200, issued1.text);
  const nonce1 = issued1.body.sessionNonce;
  assert.equal(typeof nonce1, 'string');

  // Restart with the exact same Listing: the challenge and bundle presented before restart succeed.
  await host1.close();
  const host2 = await f.start();
  const buyer2 = await f.buyerFor(host2);
  const afterRestart = await buyer2.context(JOB, nonce1);
  assert.deepEqual([afterRestart.status, afterRestart.body.disposition], [200, 'present'], afterRestart.text);

  // Changed Listing requirement between challenge and answer on the route (a seller durable store pins one Listing for life).
  const wChanged = await contextWireWorld(t);
  const reqOld = await wChanged.startContext({ jobId: OTHER_JOB });
  const newListing = resignListing(wChanged.listing, (draft) => {
    draft.listingVersion += 1;
    draft.buyerRequirement = { requirementVersion: '1', required: [{ scheme: 'did', verificationRequired: false }], preferredPresentation: 'per-claim' };
  });
  const oldEval = savedEvaluationFor({ store: wChanged.store })(OTHER_JOB);
  const newEval = expectedEvaluations(
    { job: OTHER_JOB, profile: sha256Hex(canonicalize(wChanged.wire.binding.profile)), chain: wChanged.wire.binding.profile.chainIdentity,
      parties: { buyer: buyer.claim, seller: seller.claim, orchestrator: seller.claim } },
    { buyerAboutSeller: SELLER_REQUIREMENT, sellerAboutBuyer: newListing.buyerRequirement },
  ).evaluations.sellerAboutBuyer;
  assert.deepEqual(savedEvaluationFor({ store: wChanged.store, listing: newListing, profile: wChanged.wire.binding.profile })(OTHER_JOB), oldEval);
  assert.equal(presentedRefusal({ for: oldEval, challenge: challengeDigest({ for: oldEval, nonce: reqOld.nonce, until: NOW + 60_000 }), bundle: reqOld.bundle }, newEval), 'other-evaluation');

  const routeNew = createWireSellerContextRoute({
    ...wChanged.routeOptions,
    listing: newListing,
    wire: wChanged.makeWire({ capacity: wChanged.capacity, reservations: wChanged.coordinator }),
    savedEvaluation: savedEvaluationFor({ store: wChanged.store }),
  });
  const stale = await routeNew.handleContext({ rawBody: Buffer.from(reqOld.text), header: reqOld.header, method: 'POST', path: reqOld.url });
  assert.deepEqual([stale.status, JSON.parse(stale.text).error], [409, 'peer_listing_mismatch'], stale.text);
  assert.equal(wChanged.rowOf(OTHER_JOB), null, 'nothing is held on changed requirement');

  // Fresh challenge on a new host with the new Listing is admitted.
  const fNew = await contextHostFixture(t);
  const newHostListing = resignListing(fNew.config.listing, (draft) => {
    draft.listingVersion += 1;
    draft.buyerRequirement = { requirementVersion: '1', required: [{ scheme: 'did', verificationRequired: false }], preferredPresentation: 'per-claim' };
  });
  const hostNew = await fNew.start({ listing: newHostListing });
  const buyerNew = await hostBuyer(hostNew, newHostListing, { jobId: '01J8N4YV7YVYQ4DB7M8T4C7W0E', clock: () => NOW });
  const fresh = await buyerNew.requestContext('01J8N4YV7YVYQ4DB7M8T4C7W0E');
  assert.deepEqual([fresh.status, fresh.body.disposition], [200, 'present'], fresh.text);
});

test('savedEvaluationFor does not turn on directedVet without vet, and works when vet is supplied', async (t) => {
  // Without vet (default host mode): directedVet remains off and the route succeeds.
  const wClosed = await contextWireWorld(t);
  const evalClosed = savedEvaluationFor({ store: wClosed.store });
  const routeClosed = createWireSellerContextRoute({ ...wClosed.routeOptions, wire: wClosed.makeWire({ capacity: wClosed.capacity, reservations: wClosed.coordinator }), savedEvaluation: evalClosed, directedVet: null });
  const reqClosed = await wClosed.startContext();
  const resClosed = await routeClosed.handleContext({ rawBody: Buffer.from(reqClosed.text), header: reqClosed.header, method: 'POST', path: reqClosed.url });
  assert.equal(resClosed.status, 200, resClosed.text);

  // With vet supplied and savedEvaluationFor: directedVet.decide runs once.
  const wOpen = await contextWireWorld(t);
  const evalOpen = savedEvaluationFor({ store: wOpen.store });
  const requirement = wOpen.listing.buyerRequirement;
  let decideCalls = 0, saved = null;
  const routeOpen = createWireSellerContextRoute({
    ...wOpen.routeOptions,
    wire: wOpen.makeWire({ capacity: wOpen.capacity, reservations: wOpen.coordinator }),
    savedEvaluation: evalOpen,
    BASE_REQUIREMENT: requirement,
    credentials: { read: (input) => indeterminateCredentials(input), save: () => {} },
    directedVet: {
      saved: () => saved,
      async decide(answer, save) {
        decideCalls++;
        save({ jobId: answer.session.job, bundleHash: identityBundleHash(answer.presented.bundle), requirementHash: sha256Hex(canonicalize(requirement)) });
        saved = { body: { overallDecision: 'pass' } };
        return { ok: true, row: saved };
      },
    },
  });
  const reqOpen = await wOpen.startContext();
  const resOpen = await routeOpen.handleContext({ rawBody: Buffer.from(reqOpen.text), header: reqOpen.header, method: 'POST', path: reqOpen.url });
  assert.equal(resOpen.status, 200, resOpen.text);
  assert.equal(decideCalls, 1);

  // With savedEvaluation: null and vet supplied: directedVet stays off and first answer is 503.
  const wNull = await contextWireWorld(t);
  let nullDecideCalls = 0;
  const routeNull = createWireSellerContextRoute({
    ...wNull.routeOptions,
    wire: wNull.makeWire({ capacity: wNull.capacity, reservations: wNull.coordinator }),
    savedEvaluation: null,
    BASE_REQUIREMENT: wNull.listing.buyerRequirement,
    credentials: { read: (input) => indeterminateCredentials(input), save: () => {} },
    directedVet: { saved: () => null, async decide() { nullDecideCalls++; return { ok: true }; } },
  });
  const reqNull = await wNull.startContext();
  const resNull = await routeNull.handleContext({ rawBody: Buffer.from(reqNull.text), header: reqNull.header, method: 'POST', path: reqNull.url });
  assert.deepEqual([resNull.status, JSON.parse(resNull.text).error], [503, 'session_admission_unavailable'], resNull.text);
  assert.equal(nullDecideCalls, 0);
  assert.equal(wNull.challengeOf(reqNull.nonce).state, 'issued');
});

test('SIGKILL between acceptance and answer survives restart with the same nonce and one hold', async (t) => {
  const f = await contextHostFixture(t);
  const childArgs = [...process.execArgv.filter((arg) => !arg.startsWith('--test')), '--import', privateProfile, KILL_HELPER];
  const child = spawn(process.execPath, childArgs, { stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const started = new Promise((resolve, reject) => {
    child.stdout.on('data', () => {
      const line = stdout.split('\n')[0];
      if (line.startsWith('{')) resolve(JSON.parse(line));
    });
    child.once('exit', (code, signal) => reject(new Error(`child exited before ready: code=${code} signal=${signal} ${stderr}`)));
  });
  child.stdin.end(JSON.stringify({ dataDirectory: f.dataDirectory, jobId: JOB }));
  const info = await started;
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));

  const client = await hostBuyer({ url: info.url, listingPin: info.listingPin }, f.config.listing, { jobId: JOB, clock: () => NOW });
  const issued = await client.challenge(JOB);
  assert.equal(issued.status, 200, issued.text);
  const nonce = issued.body.sessionNonce;
  await client.context(JOB, nonce).catch(() => {});
  const end = await exited;
  assert.equal(end.signal, 'SIGKILL', `expected SIGKILL, got code=${end.code} signal=${end.signal} ${stderr}`);

  const afterKill = rowsOf(f.dataDirectory);
  assert.equal(afterKill.challenges[0].state, 'accepted');
  assert.equal(afterKill.admissions[0].state, 'admitted');
  assert.equal(afterKill.allocations.length, 1);

  const restarted = await f.start();
  const afterClient = await f.buyerFor(restarted);
  const resumed = await afterClient.context(JOB, nonce);
  assert.deepEqual([resumed.status, resumed.body.disposition], [200, 'present'], resumed.text);
  const afterRestart = rowsOf(f.dataDirectory);
  assert.equal(afterRestart.challenges.length, 1);
  assert.equal(afterRestart.admissions[0].state, 'settled');
  assert.equal(afterRestart.allocations.length, 1);
});

test('savedEvaluationFor returns null for a Listing with explicit buyerRequirement null bound in its own store', (t) => {
  const { store, db } = tempStore(t);
  const listing = resignListing(fixtureListing(seller, { now: NOW }), (draft) => {
    draft.buyerRequirement = null;
  });
  const pin = { listingId: listing.listingId, version: listing.listingVersion, contentHash: contentHash(listing) };
  store.bind({ seller: seller.claim, listingPin: pin });

  insertChallenge(db, { id: 'explicit-null-req', listingPin: pin, buyerRequirement: listing.buyerRequirement });
  assert.equal(savedEvaluationFor({ store })(JOB), null);
});
