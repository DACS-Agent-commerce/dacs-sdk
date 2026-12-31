// The seller's saved copy of a job's opening request, the payment records read beside it, and what the profile gate answers from both.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import Database from 'better-sqlite3';
// Saved-request fixtures and their restart children use the private module profile.
const privateProfile = new URL('../../../test/wire/privateProfile.mjs', import.meta.url).href;
await import(privateProfile);
const { canonicalize, identityBundleHash, sha256Hex, DACS_STANDARD_PIN } = await import('@kynesyslabs/dacs');
const { PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION, capture, expectParticipant, admitParticipant } = await import('@kynesyslabs/dacs/ingress/v1');
const { createOwnListStore } = await import('../src/dacs/own-list-store.mjs');
const { bindSellerProvider, wireTwoSidedHost } = await import('../src/dacs/two-sided-host.mjs');
const {
  MAX_SAVED_REQUEST_BYTES, PROFILE_JOB_HELD, PROFILE_JOB_HELD_MESSAGE, SAVED_REQUEST_TABLE, checkPreCommitmentGate, extractOpeningRequest,
  formatProfileJobHeldAnswer, heldJobRefusal, readSavedRequestFromDb, readSellerPaymentRecords, readSellerProfileFacts, refuseHeldJob,
  savedRequestFor, validateSavedRequest,
} = await import('../src/dacs/seller-saved-request.mjs');
const { sellerStoreInternals } = await import('../src/dacs/seller-transport-auth.mjs');
const { createSellerDurableState, sellerRecordReader } = await import('../src/dacs/seller-durable-state.mjs');
const { checkSellerStart, hasCommitmentWork } = await import('../src/dacs/seller-start.mjs');
const { createReservationCoordinator } = await import('../src/dacs/seller-reservation-accounting.mjs');
const { finish } = await import('../../dacs-client/test/helpers/purchase-start-delivery.mjs');
const { createSellerTransportStore, keepPurchaseProfileIfMissing } = await import('./helpers/bound-transport-store.mjs');
const { buyer, seller } = await import('./helpers/protocol-fixture.mjs');
const { fixtureIdentityBundle } = await import('./fixtures/listings.mjs');
const { hasEveryPaymentRecord } = await import('../src/dacs/payment-phase.mjs');
const { contextWireWorld, JOB: CONTEXT_JOB } = await import('./helpers/context-wire-world.mjs');
const { world, continuingWorld, proposeJob, PATHS, identityBody } = await import('./helpers/wire-routes-world.mjs');
const { wireOperationBinding, wireOperationId } = await import('@kynesyslabs/dacs/wire');
const { PIN, OTHER } = await import('./helpers/reservation-accounting-fixture.mjs');
const { FIXTURE_PROFILE, ORDINARY_PROFILE } = await import('./helpers/wire-authority-fixture.mjs');
const { buyerAdmission, settledStart } = await import('./helpers/two-sided-order.mjs');

// The gate with a policy of the test's own: the shipped policy declares no profile yet, so it admits no purchase.
const { createProfileGate } = await import('../../../dist/ingress/v1/profile/gate.js');

const JOB = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const OTHER_JOB = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const BUYER = `did:demos:agent:${'1'.repeat(64)}`;
const SELLER = `did:demos:agent:${'2'.repeat(64)}`;
const NOW = 1_790_000_000_000;
const TX = sha256Hex(canonicalize({ jobId: JOB })); // The transfer recorded by finish().
const SETTLEMENT = `demos:${TX}`;
const SIGNATURE = 'A'.repeat(86);
const DIGEST_1 = 'c'.repeat(64);
const DIGEST_2 = 'd'.repeat(64);

const profile = (revision, modules = {}) => ({ id: 'dacs-testnet-tp1', revision, base: DACS_STANDARD_PIN, chainIdentity: 'a'.repeat(64), pinVersion: 'pin-v1',
  modules: { ...PHASE1_MODULE_VERSIONS, ...modules }, recordWrites: 'before-agreement/v1' });
const P1 = profile('R1');
const P2 = profile('R2', { CORE: '0.4' });
const policy = (own, kept = []) => ({ active: { id: own.id, revision: own.revision, base: own.base, modules: own.modules, recordWrites: own.recordWrites }, declared: [own], kept,
  earlierRevisions: ['TP-1'], refusedChainIdentities: [] });
const GATE_1 = createProfileGate(policy(P1));
const GATE_2 = createProfileGate(policy(P2, [P1]));
const GATE_2_ALONE = createProfileGate(policy(P2));

const request = (own = P1, jobId = JOB) => ({ jobId, buyer: BUYER, seller: SELLER, profile: own });
const headerOf = (payload, signature = SIGNATURE) => Buffer.from(JSON.stringify({ payload, signature })).toString('base64url');
const savedOf = (payload = request(), digest = DIGEST_1) => savedRequestFor(digest, { payload, delegation: null }, headerOf(payload));
const admissionOf = (jobId = JOB, own = P1) => ({ jobId, role: 'buyer', party: BUYER, pin: { base: own.base, revision: own.revision, modules: own.modules }, admittedAt: NOW });
// Only an order with the buyer's saved admission is two-sided.
const admitBuyer = db => assert.equal(db.prepare('UPDATE kit_saved_requests SET admission = ? WHERE job = ?')
  .run(canonicalize({ ...admissionOf(), party: buyer.claim }), JOB).changes, 1);
const inputOf = (own = P1, policyDigest = DIGEST_1) => ({ role: 'seller', seller: SELLER, local: { profile: own, policyDigest } });
// The buyer's program is the one that sent the opening request, whatever program the seller runs now.
const PEER = capture(new Uint8Array(Buffer.from(canonicalize({ payload: request(), signature: SIGNATURE })))).value;
const commitmentInput = (own, policyDigest) => ({ ...inputOf(own, policyDigest), jobId: JOB, buyer: BUYER, peer: PEER });

// What the seller's own records answer. Every reader is synchronous, except the wallet journal's proof and the permit's inspection.
const NOTHING_KEPT = { retainsCommitmentWork: () => false, hasFinalizedCommitment: () => false, commitmentProvenUnsigned: async () => false,
  retainsPaymentWork: () => false, settlementBoundTo: () => false, paymentInfo: () => null, settlementJob: () => null, inspectPermit: async () => ({ status: 'invalid' }) };
const COMMITTED = { ...NOTHING_KEPT, retainsCommitmentWork: () => true, hasFinalizedCommitment: () => true };
const PAID = { ...COMMITTED, retainsPaymentWork: () => true, settlementBoundTo: () => true, settlementJob: (id) => (id === SETTLEMENT ? JOB : null),
  paymentInfo: () => ({ settlementId: SETTLEMENT, permitId: 'permit-1', txHash: TX }), inspectPermit: async () => ({ status: 'already-consumed', claim: { jobId: JOB } }) };
const recordsOf = (readers) => readSellerPaymentRecords({ jobId: JOB, ...readers });
const UNPAID = { started: null, proof: null };
const PROVEN = { started: { jobId: JOB }, proof: { jobId: JOB, txHash: TX } };
const UNKNOWN = { jobSaved: undefined, saved: undefined, admission: undefined, payment: undefined };

const insertCopy = (db, saved, admission = null, job = JOB) => {
  const copy = validateSavedRequest(saved);
  db.prepare('INSERT INTO kit_saved_requests VALUES (?, ?, ?, ?, ?, ?)').run(job, Buffer.from(copy.bytes), copy.hash, copy.policyDigest,
    admission === null ? null : canonicalize(admission), NOW);
};

// Persist the seller's proposed or delivered job next to the transport journal.
async function keepSellerRecords(path, delivered = null) {
  const root = dirname(dirname(path));
  // A real seller has this state from its first start. These cases write it late, so the start check is not asked here.
  const durable = await createSellerDurableState({ dir: join(root, 'seller'), twoSided: false, integritySigner: { claim: seller.claim, sign: seller.signBytes }, listingPin: PIN });
  try {
    durable.retainContext({ seller: seller.claim, listingPin: PIN });
    const buyerBundle = fixtureIdentityBundle(buyer, NOW - 1000);
    if (delivered === null) {
      await durable.withJob(JOB, () => durable.saveSession({ jobId: JOB, buyerBundle,
        buyerBundleHash: identityBundleHash(buyerBundle), proposal: null, stage: 'proposed' }));
    } else await durable.withJob(delivered, () => {
      const bytes = Buffer.from('TEST-proposal-' + delivered), id = 'signature:' + sha256Hex(bytes);
      durable.signOnce(id, bytes, seller.signBytes);
      finish(root, durable, delivered, id, 'delivered', 'delivery');
      // The shared helper also builds legacy orders. This order has the current
      // flow marker, payment readback and recorded delivery signature.
      const session = durable.loadSession(delivered), work = session.nativeEvidenceWork;
      assert.equal(work.txHash, TX);
      Object.assign(work, { deliveryFirst: false, deliveryEvidenceRecord: 1, deliveryEvidenceRequired: true,
        nativeReceipt: { logicalAddress: work.address, contentHash: work.intake.evidenceHash, writer: seller.claim } });
      durable.saveSession({ ...session, buyerBundle, buyerBundleHash: identityBundleHash(buyerBundle),
        deliveryEvidenceSigning: { bytesHash: sha256Hex(Buffer.from('delivery-' + delivered)) } });
      assert.equal(hasEveryPaymentRecord(durable.loadSession(delivered)), true);
    });
  } finally { durable.close(); }
}

// Read the signed job and the settlement from disk again on each restart.
function recordedOrder(path) {
  const file = join(dirname(dirname(path)), 'seller/seller-state.sqlite');
  if (!existsSync(file)) return null;
  const db = new Database(file, { readonly: true });
  try {
    const row = db.prepare('SELECT value FROM seller_jobs WHERE job = ?').get(JOB);
    if (!row) return null;
    const verify = sellerRecordReader(seller.claim, PIN);
    const { session } = verify(row.value, 'session', JOB);
    assert.equal(session.jobId, JOB);
    if (session.stage === 'proposed') {
      assert.equal(hasCommitmentWork(session), false);
      assert.equal(session.buyerBundleHash, identityBundleHash(session.buyerBundle));
      for (const field of ['payment', 'paymentWork', 'nativeEvidenceWork', 'deliveryReady']) assert.equal(session[field], undefined);
      assert.equal(db.prepare('SELECT 1 FROM seller_settlements WHERE job = ?').get(JOB), undefined);
      return { unpaid: true };
    }
    const settlement = db.prepare('SELECT value FROM seller_settlements WHERE job = ? AND id = ?').get(JOB, SETTLEMENT);
    const bound = verify(settlement.value, 'settlement', SETTLEMENT);
    assert.equal(bound.job, JOB);
    assert.equal(bound.contested, undefined);
    assert.deepEqual(bound.claims.map(claim => claim.jobId), [JOB]);
    assert.equal(session.nativeEvidenceWork.intake.settlementId, SETTLEMENT);
    assert.equal(bound.claims[0].claim.authorization.settlementIdentity.txHash, TX);
    assert.equal(session.nativeEvidenceWork.nativeReceipt.contentHash, bound.claims[0].claim.evidenceHash);
    assert.equal(session.deliveryEvidenceWork.receipt.contentHash, session.deliveryReady.evidenceHash);
    assert.equal(hasEveryPaymentRecord(session), true);
    return { deliveredTx: session.nativeEvidenceWork.txHash, unpaid: false };
  } finally { db.close(); }
}

// The seller's real transport store in a private data directory, with its own copy and admission writer.
function openStore(t, options = {}) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-saved-request-'))), transport = join(directory, 'transport');
  mkdirSync(transport, { mode: 0o700 });
  let store;
  t.after(() => { store?.close(); rmSync(directory, { recursive: true, force: true }); });
  const open = () => {
    store?.close();
    store = createSellerTransportStore({ path: join(transport, 'transport.sqlite'), now: () => NOW, ...options });
    const { db, transaction, keepPurchaseProfileWithin } = sellerStoreInternals(store);
    const count = (name) => db.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get().n;
    const createJob = (saved, admission, stop = () => {}) => transaction(() => {
      keepPurchaseProfileWithin(JOB, FIXTURE_PROFILE, NOW, saved, admission);
      db.prepare('INSERT INTO peer_jobs VALUES (?, ?)').run(JOB, '{}');
      stop();
    });
    return { store, db, createJob, rows: () => ['kit_purchase_profiles', 'peer_jobs', 'kit_saved_requests'].map(count), read: (jobId = JOB) => store.readSavedRequest(jobId) };
  };
  return open;
}

// The three tables alone, in memory, for the many states a file can't be brought into quickly.
function memoryStore(t) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE kit_purchase_profiles (job TEXT PRIMARY KEY); CREATE TABLE peer_jobs (job TEXT PRIMARY KEY); ${SAVED_REQUEST_TABLE}`);
  return { db, read: (jobId) => readSavedRequestFromDb(db, (fn) => db.transaction(fn)(), jobId) };
}

// The gate with a count of the sessions it opened for a commitment.
function counting(gate) {
  const seen = { commitments: 0 };
  return { seen, gate: { ...gate, enable: (session) => { const answer = gate.enable(session); if (answer.ok) seen.commitments += 1; return answer; } } };
}

test('a stop before or after the transaction that creates the job leaves all of its rows or none', (t) => {
  const open = openStore(t), saved = savedOf(), admission = admissionOf();
  let store = open();
  assert.throws(() => store.createJob(saved, admission, () => { throw new Error('TEST-stop'); }), /TEST-stop/);
  assert.deepEqual(store.rows(), [0, 0, 0]);
  assert.deepEqual(store.read(), { jobSaved: false, saved: null, admission: null });

  store.createJob(saved, admission);
  store = open();
  assert.deepEqual(store.rows(), [1, 1, 1]);
  const kept = store.read();
  assert.deepEqual(kept, { jobSaved: true, saved: { bytes: saved.bytes, hash: saved.hash, policyDigest: DIGEST_1 }, admission });
  assert.ok(Object.isFrozen(kept) && Object.isFrozen(kept.saved) && Object.isFrozen(kept.admission));
  assert.deepEqual(store.read(OTHER_JOB), { jobSaved: false, saved: null, admission: null });
  assert.throws(() => store.read('not a job'), { code: 'peer_job_invalid', status: 409 });
});

test('a kept request admits one unpaid commitment and finishes a paid job under its own profile', async (t) => {
  const open = openStore(t);
  open().createJob(savedOf(), admissionOf());
  const { read } = open();
  const factsOf = (readers) => readSellerProfileFacts({ jobId: JOB, readPayment: () => recordsOf(readers), readSavedRequest: read });
  const input = commitmentInput(P2, DIGEST_2);

  const paid = await factsOf(PAID);
  assert.deepEqual(paid.payment, PROVEN);
  const verified = GATE_2.verify({ ...input, ...paid });
  assert.equal(verified.ok, true);
  assert.equal(verified.value.scope, 'finish-paid');
  assert.deepEqual(verified.value.profile, P1);
  assert.equal(GATE_2.allow(verified.value, 'write-deliverable').ok, true);

  const unpaid = await factsOf(NOTHING_KEPT);
  const { seen, gate } = counting(GATE_2);
  assert.deepEqual(checkPreCommitmentGate({ facts: paid, profileGate: gate, input }), { ok: false, code: 'PROFILE-NO-NEW-PURCHASE' });
  assert.equal(seen.commitments, 0);
  const admitted = checkPreCommitmentGate({ facts: unpaid, profileGate: gate, input });
  assert.equal(admitted.ok, true);
  assert.equal(admitted.session.scope, 'admit');
  assert.deepEqual(admitted.session.profile, P1);
  assert.equal(seen.commitments, 1);

  const alone = counting(GATE_2_ALONE);
  assert.deepEqual(checkPreCommitmentGate({ facts: unpaid, profileGate: alone.gate, input }), { ok: false, code: 'PROFILE-JOB-POLICY-CHANGED' });
  assert.equal(alone.seen.commitments, 0);

  const unknown = GATE_2_ALONE.verify({ ...input, ...paid });
  assert.equal(unknown.error.code, PROFILE_JOB_HELD, 'a program that doesn\'t know the profile holds the paid job');
});

test('a job without a saved request is refused with its own reason before its commitment, and no commitment is asked for', () => {
  const { seen, gate } = counting(GATE_1);
  for (const jobSaved of [true, false]) {
    const facts = { jobSaved, saved: null, admission: null, payment: UNPAID };
    assert.deepEqual(checkPreCommitmentGate({ facts, profileGate: gate, input: commitmentInput() }), { ok: false, code: 'PROFILE-JOB-MISSING' }, `jobSaved ${jobSaved}`);
  }
  for (const [name, facts] of Object.entries({
    'a copy that can\'t be read': { jobSaved: false, saved: undefined, admission: undefined, payment: UNPAID },
    'a job row that can\'t be read': { jobSaved: undefined, saved: null, admission: null, payment: UNPAID },
    'no facts': undefined,
  })) assert.deepEqual(checkPreCommitmentGate({ facts, profileGate: gate, input: commitmentInput() }), { ok: false, code: PROFILE_JOB_HELD }, name);
  assert.equal(seen.commitments, 0);
});

test('the saved admission alone admits the buyer, whatever the input of the gate holds', () => {
  const { seen, gate } = counting(GATE_1);
  const facts = (admission) => ({ jobSaved: true, saved: savedOf(), admission, payment: UNPAID });
  const { admittedAt, ...expected } = admissionOf();
  assert.equal(admittedAt, NOW);
  for (const admission of [null, undefined, expected]) {
    assert.deepEqual(checkPreCommitmentGate({ facts: facts(admission), profileGate: gate, input: { ...commitmentInput(), admission: admissionOf() } }), { ok: false, code: 'ADMISSION-MISSING' });
  }
  assert.equal(seen.commitments, 0);
  const answer = checkPreCommitmentGate({ facts: facts(admissionOf()), profileGate: gate, input: commitmentInput() });
  assert.equal(answer.ok, true);
  assert.equal(answer.session.scope, 'admit');
  assert.equal(seen.commitments, 1);
});

test('a read error, a changed copy and a contested settlement are never unpaid', async (t) => {
  const { db, read } = memoryStore(t);
  db.prepare('INSERT INTO peer_jobs VALUES (?)').run(JOB);
  const { seen, gate } = counting(GATE_1);
  const heldFor = async ({ readPayment = async () => UNPAID, readSavedRequest = read }) => {
    const facts = await readSellerProfileFacts({ jobId: JOB, readPayment, readSavedRequest });
    assert.deepEqual(checkPreCommitmentGate({ facts, profileGate: gate, input: commitmentInput() }), { ok: false, code: PROFILE_JOB_HELD });
    return facts;
  };

  let looks = 0;
  const secondFails = async () => { looks += 1; if (looks === 2) throw new Error('TEST-read'); return UNPAID; };
  assert.deepEqual(await heldFor({ readPayment: secondFails }), UNKNOWN);
  assert.equal(looks, 2);
  for (const answer of [undefined, null, 'none']) assert.deepEqual(await heldFor({ readSavedRequest: () => answer }), UNKNOWN);
  assert.deepEqual(await heldFor({ readSavedRequest: () => { throw new Error('TEST-read'); } }), UNKNOWN);

  insertCopy(db, savedOf(), admissionOf());
  const changed = Buffer.from(savedOf().bytes); changed[changed.length - 3] ^= 1;
  db.prepare('UPDATE kit_saved_requests SET bytes = ?').run(changed);
  assert.deepEqual(read(JOB), { jobSaved: true, saved: undefined, admission: admissionOf() });
  await heldFor({});
  assert.equal(seen.commitments, 0);

  assert.deepEqual(await recordsOf(NOTHING_KEPT), UNPAID, 'control: records that say nothing was started and nothing was paid');
  assert.deepEqual(await recordsOf(PAID), PROVEN, 'control: a proven payment');
  const boom = () => { throw new Error('TEST-read'); };
  const noProof = { started: { jobId: JOB }, proof: undefined };
  for (const [name, change] of Object.entries({
    'a contested settlement': { settlementJob: () => null },
    'another job\'s settlement': { settlementJob: () => OTHER_JOB },
    'a permit of another status': { inspectPermit: async () => ({ status: 'invalid', claim: { jobId: JOB } }) },
    'another job\'s permit': { inspectPermit: async () => ({ status: 'available', claim: { jobId: OTHER_JOB } }) },
    'a permit that can\'t be read': { inspectPermit: async () => boom() },
    'a payment whose details are gone': { paymentInfo: () => null },
    'no transaction': { paymentInfo: () => ({ settlementId: SETTLEMENT, permitId: 'permit-1' }) },
    'no permit': { paymentInfo: () => ({ settlementId: SETTLEMENT, txHash: TX }) },
    'a bound settlement without payment work': { retainsPaymentWork: () => false, paymentInfo: () => null },
    'payment work without a bound settlement': { settlementBoundTo: () => false, settlementJob: () => null },
    'payment work that can\'t be read': { retainsPaymentWork: boom },
    'an answer of another form': { retainsPaymentWork: () => undefined },
    'a settlement answer of another form': { settlementBoundTo: async () => false },
  })) assert.deepEqual(await recordsOf({ ...PAID, ...change }), noProof, name);

  const started = { started: { jobId: JOB }, proof: null }, unclear = { started: undefined, proof: null };
  assert.deepEqual(await recordsOf(COMMITTED), started);
  assert.deepEqual(await recordsOf({ ...NOTHING_KEPT, retainsCommitmentWork: boom }), unclear);
  assert.deepEqual(await recordsOf({ ...NOTHING_KEPT, retainsCommitmentWork: () => undefined }), unclear);
  assert.deepEqual(await recordsOf({ ...NOTHING_KEPT, hasFinalizedCommitment: () => undefined }), unclear);
  for (const hasFinalizedCommitment of [null, undefined]) {
    assert.deepEqual(await recordsOf({ ...NOTHING_KEPT, hasFinalizedCommitment }), unclear);
  }
  assert.deepEqual(await recordsOf({ ...NOTHING_KEPT, hasFinalizedCommitment: () => true }), started, 'a final commitment without kept work is a started one');
  assert.equal(await readSellerPaymentRecords({ ...NOTHING_KEPT, jobId: 'not a job' }), undefined);
});

test('a kept commitment counts as none only with a proof that nothing was signed and no final commitment', async () => {
  const kept = { ...NOTHING_KEPT, retainsCommitmentWork: () => true }, proven = async () => true;
  const started = { started: { jobId: JOB }, proof: null };
  assert.deepEqual(await recordsOf({ ...kept, commitmentProvenUnsigned: proven }), UNPAID);
  assert.deepEqual(await recordsOf(kept), started);
  assert.deepEqual(await recordsOf({ ...kept, commitmentProvenUnsigned: async () => ({ proven: true }) }), started, 'only `true` is a proof');
  assert.deepEqual(await recordsOf({ ...kept, commitmentProvenUnsigned: proven, hasFinalizedCommitment: () => true }), started);
  assert.deepEqual(await recordsOf({ ...kept, commitmentProvenUnsigned: proven, hasFinalizedCommitment: undefined }), started, 'nobody was asked for a final commitment');
  assert.deepEqual(await recordsOf({ ...kept, commitmentProvenUnsigned: undefined }), started);
  assert.deepEqual(await recordsOf({ ...kept, commitmentProvenUnsigned: async () => { throw new Error('TEST-read'); } }), { started: undefined, proof: null });
});

test('a payment\'s transaction hash is compared in its one form', async () => {
  for (const txHash of [TX.toUpperCase(), `0x${TX}`]) {
    assert.deepEqual(await recordsOf({ ...PAID, paymentInfo: () => ({ settlementId: SETTLEMENT, permitId: 'permit-1', txHash }) }), PROVEN, txHash);
  }
});

test('payment records that change between two looks are read again, at most three times, and are never unpaid then', async () => {
  const stored = { jobSaved: true, saved: savedOf(), admission: admissionOf() };
  const factsFrom = async (looks) => {
    let reads = 0;
    const facts = await readSellerProfileFacts({ jobId: JOB, readPayment: async () => looks[Math.min(reads++, looks.length - 1)], readSavedRequest: () => stored });
    return { facts, reads };
  };
  const started = { started: { jobId: JOB }, proof: null };

  const settled = await factsFrom([UNPAID, started]);
  assert.deepEqual(settled, { facts: { ...stored, payment: started }, reads: 4 });
  const paidMeanwhile = await factsFrom([started, PROVEN]);
  assert.deepEqual(paidMeanwhile, { facts: { ...stored, payment: PROVEN }, reads: 4 });
  for (const [name, other] of Object.entries({
    'another transaction': { ...PROVEN, proof: { jobId: JOB, txHash: 'f'.repeat(64) } },
    'a proof for another job': { ...PROVEN, proof: { jobId: OTHER_JOB, txHash: TX } },
    'a start of another job': { ...PROVEN, started: { jobId: OTHER_JOB } },
    'no answer': undefined,
  })) assert.deepEqual(await factsFrom([PROVEN, other, PROVEN, other, PROVEN, other]), { facts: UNKNOWN, reads: 6 }, name);
  assert.deepEqual(await factsFrom([UNPAID]), { facts: { ...stored, payment: UNPAID }, reads: 2 }, 'control: two looks that agree');

  for (const [name, look] of Object.entries({ 'a started commitment': started, 'a proven payment': PROVEN, 'a payment that can\'t be read': { started: null, proof: undefined }, 'no answer': undefined })) {
    assert.deepEqual((await factsFrom([look, UNPAID])).facts, UNKNOWN, `${name}, and then unpaid`);
  }
});

test('the copy is the signed request or the signed delegation, and one that is too large is refused', () => {
  const payload = request(), delegation = { payload: { ...request(), kind: 'seller-session-delegation' }, signature: 'B'.repeat(86) };
  const direct = extractOpeningRequest({ payload, delegation: null }, headerOf(payload));
  assert.equal(Buffer.from(direct.bytes).toString('utf8'), canonicalize({ payload, signature: SIGNATURE }));
  assert.equal(direct.hash, sha256Hex(direct.bytes));
  const delegated = extractOpeningRequest({ payload, delegation }, headerOf(payload));
  assert.equal(Buffer.from(delegated.bytes).toString('utf8'), canonicalize(delegation));

  const long = { ...delegation, payload: { ...delegation.payload, note: 'n'.repeat(MAX_SAVED_REQUEST_BYTES) } };
  assert.throws(() => extractOpeningRequest({ payload, delegation: long }, headerOf(payload)), { code: 'peer_envelope_too_large', status: 401 });
  const room = MAX_SAVED_REQUEST_BYTES - Buffer.byteLength(canonicalize({ ...delegation, payload: { ...delegation.payload, note: '' } }));
  const noted = (length) => ({ payload, delegation: { ...delegation, payload: { ...delegation.payload, note: 'n'.repeat(length) } } });
  assert.equal(extractOpeningRequest(noted(room)).bytes.byteLength, MAX_SAVED_REQUEST_BYTES);
  assert.throws(() => extractOpeningRequest(noted(room + 1)), { code: 'peer_envelope_too_large' });

  assert.equal(savedRequestFor(null, { payload, delegation: null }, headerOf(payload)), null, 'no copy while the host has no policy digest');
  assert.deepEqual(savedOf(), { ...direct, policyDigest: DIGEST_1 });
});

test('an opening request of another form is refused with a fixed word that holds none of its text', () => {
  const payload = request(), secret = 'TEST-text-of-the-buyer';
  const refused = (opened, header, code) => assert.throws(() => extractOpeningRequest(opened, header), (error) => {
    assert.deepEqual({ code: error.code, status: error.status, message: error.message, cause: error.cause }, { code, status: 401, message: code, cause: undefined });
    assert.ok(!error.stack.includes(secret));
    return true;
  });
  const opened = { payload, delegation: null };
  const tooLong = headerOf({ ...payload, note: 'n'.repeat(MAX_SAVED_REQUEST_BYTES) });
  for (const header of [undefined, '', tooLong, Buffer.from(`{"${secret}`).toString('base64url'), Buffer.from('null').toString('base64url'),
    headerOf(payload, ''), headerOf(payload, { [secret]: 1 }), headerOf(payload, `${secret}\ud800`)]) refused(opened, header, 'peer_envelope_invalid');
  for (const delegation of [secret, {}, { payload: secret, signature: secret }, { payload: {}, signature: 1 }, { payload: { [`${secret}\ud800`]: 1 }, signature: secret }]) {
    refused({ payload, delegation }, headerOf(payload), 'peer_delegation_invalid');
  }
  for (const nothing of [undefined, null, {}, { payload: [] }]) assert.throws(() => extractOpeningRequest(nothing, headerOf(payload)), TypeError);
});

test('a copy is saved only with its own hash, a policy digest and at most the header\'s size', () => {
  const saved = savedOf(), source = Uint8Array.from(saved.bytes);
  const kept = validateSavedRequest({ ...saved, bytes: source });
  source[0] ^= 1;
  assert.deepEqual(kept, saved, 'the checked copy has bytes of its own');
  const tooLong = new Uint8Array(MAX_SAVED_REQUEST_BYTES + 1), empty = new Uint8Array(0);
  for (const wrong of [null, undefined, [], {}, { ...saved, bytes: source }, { ...saved, bytes: 'text' }, { ...saved, bytes: tooLong, hash: sha256Hex(tooLong) },
    { ...saved, bytes: empty, hash: sha256Hex(empty) }, { ...saved, hash: saved.hash.toUpperCase() }, { ...saved, policyDigest: DIGEST_1.toUpperCase() }, { ...saved, policyDigest: undefined }, { ...saved, policyDigest: 'c'.repeat(63) }]) {
    assert.throws(() => validateSavedRequest(wrong), { code: 'saved_request_invalid', status: 500 });
  }
});

test('a file without the table opens and keeps its jobs, and a clean-up that knows only the other tables leaves the copy', (t) => {
  const open = openStore(t);
  const older = open();
  older.createJob(null);
  older.db.exec('DROP TABLE kit_saved_requests');
  let store = open();
  assert.deepEqual(store.read(), { jobSaved: true, saved: null, admission: null }, 'a job from before the table has no copy');
  store.db.exec('DELETE FROM peer_jobs; DELETE FROM kit_purchase_profiles');
  store.createJob(savedOf(), admissionOf());

  store = open();
  assert.equal(store.db.pragma('foreign_keys', { simple: true }), 1);
  assert.equal(store.db.prepare('DELETE FROM kit_purchase_profiles WHERE job = ?').run(JOB).changes, 1);
  assert.equal(store.db.prepare('DELETE FROM peer_jobs WHERE job = ?').run(JOB).changes, 1);
  const { bytes, hash, policyDigest } = savedOf();
  assert.deepEqual(store.read(), { jobSaved: true, saved: { bytes, hash, policyDigest }, admission: admissionOf() });
});

test('a missing row, a missing table and a database error are three answers', (t) => {
  const { db, read } = memoryStore(t);
  assert.deepEqual(read(JOB), { jobSaved: false, saved: null, admission: null }, 'a missing row');
  db.exec('ALTER TABLE kit_saved_requests RENAME COLUMN policy_digest TO other');
  assert.throws(() => read(JOB), { name: 'SqliteError' }, 'a database error');
  db.exec('DROP TABLE kit_saved_requests');
  assert.deepEqual(read(JOB), { jobSaved: undefined, saved: undefined, admission: undefined }, 'a missing table never says that there is no job');
  db.prepare('INSERT INTO kit_purchase_profiles VALUES (?)').run(JOB);
  assert.deepEqual(read(JOB), { jobSaved: true, saved: undefined, admission: undefined });
});

test('an admission that isn\'t one canonical object is damaged and not missing', (t) => {
  const { db, read } = memoryStore(t);
  insertCopy(db, savedOf());
  assert.equal(read(JOB).admission, null);
  const text = canonicalize(admissionOf());
  for (const damaged of [text.slice(0, -1), 'null', '1', '[]', ` ${text}`, `{"admittedAt":0,${text.slice(1)}`, Buffer.from(text)]) {
    db.prepare('UPDATE kit_saved_requests SET admission = ?').run(damaged);
    const kept = read(JOB);
    assert.equal(kept.admission, undefined, String(damaged));
    assert.equal(kept.saved.hash, savedOf().hash, 'the copy beside it stays usable');
  }
});

// What comes out for each saved request, admission and state of the payment records. `any` stands for every admission a row can have.
// `commitment` is the answer before the commitment is asked for, `route` whether the job is refused before its route, and `scope` the
// session the gate gives a job that is paid or may be paid.
const ADMISSIONS = { good: admissionOf(), missing: null, damaged: 'damaged', 'other job': admissionOf(OTHER_JOB) };
const PAYMENTS = {
  none: NOTHING_KEPT, started: COMMITTED, proven: PAID,
  unclear: { ...PAID, settlementJob: () => null },
  'start unclear': { ...NOTHING_KEPT, retainsCommitmentWork: () => { throw new Error('TEST-read'); } },
  unreadable: null,
};
const COPIES = {
  good: () => {},
  damaged: (db) => db.prepare('UPDATE kit_saved_requests SET hash = ?').run('0'.repeat(64)),
  'no copy': (db) => db.exec('DELETE FROM kit_saved_requests'),
  'no job': (db) => db.exec('DELETE FROM kit_saved_requests; DELETE FROM peer_jobs'),
  'no table': (db) => db.exec('DROP TABLE kit_saved_requests'),
  'database error': (db) => db.exec('ALTER TABLE kit_saved_requests RENAME COLUMN hash TO other'),
};
const HELD = [PROFILE_JOB_HELD, 'held', null];
const ANSWERS = [
  // payment, copy, admission -> commitment, route, scope
  ['none', 'good', 'good', 'ok', 'goes on', null],
  ['none', 'good', 'missing', 'ADMISSION-MISSING', 'goes on', null],
  ['none', 'good', 'damaged', 'ADMISSION-MISSING', 'goes on', null],
  ['none', 'good', 'other job', 'ADMISSION-OTHER-SESSION', 'goes on', null],
  ['none', 'no copy', 'any', 'PROFILE-JOB-MISSING', 'goes on', null],
  ['none', 'no job', 'any', 'PROFILE-JOB-MISSING', 'goes on', null],
  ...['damaged', 'no table', 'database error'].map((copy) => ['none', copy, 'any', ...HELD]),
  ['started', 'good', 'any', 'PROFILE-NO-NEW-PURCHASE', 'goes on', 'read-back'],
  ['unclear', 'good', 'any', 'PROFILE-NO-NEW-PURCHASE', 'goes on', 'read-back'],
  ['start unclear', 'good', 'any', 'PROFILE-NO-NEW-PURCHASE', 'goes on', 'read-back'],
  ['proven', 'good', 'any', 'PROFILE-NO-NEW-PURCHASE', 'goes on', 'finish-paid'],
  ...['started', 'unclear', 'start unclear', 'proven'].flatMap((payment) => ['damaged', 'no copy', 'no job', 'no table', 'database error'].map((copy) => [payment, copy, 'any', ...HELD])),
  ...Object.keys(COPIES).map((copy) => ['unreadable', copy, 'any', ...HELD]),
];

test('every pairing of saved request, admission and payment records has its one answer', async (t) => {
  const { seen, gate } = counting(GATE_1);
  let pairings = 0;
  for (const [payment, copy, admissions, commitment, route, scope] of ANSWERS) {
    for (const admission of admissions === 'any' ? Object.keys(ADMISSIONS) : [admissions]) {
      const name = `payment ${payment}, copy ${copy}, admission ${admission}`;
      const { db, read } = memoryStore(t);
      db.prepare('INSERT INTO peer_jobs VALUES (?)').run(JOB);
      insertCopy(db, savedOf(), ADMISSIONS[admission] === 'damaged' ? null : ADMISSIONS[admission]);
      if (admission === 'damaged') db.prepare('UPDATE kit_saved_requests SET admission = ?').run('{"jobId":');
      COPIES[copy](db);
      const readFacts = (jobId) => readSellerProfileFacts({ jobId, readSavedRequest: read,
        readPayment: async () => { if (PAYMENTS[payment] === null) throw new Error('TEST-read'); return recordsOf(PAYMENTS[payment]); } });

      const facts = await readFacts(JOB), answer = checkPreCommitmentGate({ facts, profileGate: gate, input: commitmentInput() });
      assert.equal(answer.ok ? 'ok' : answer.code, commitment, name);
      const lines = [];
      const asked = refuseHeldJob({ jobId: JOB, buyer: BUYER, readFacts, profileGate: GATE_1, input: inputOf(), log: (line) => lines.push(line) });
      if (route === 'held') await assert.rejects(asked, { code: PROFILE_JOB_HELD, status: 503 }, name);
      else assert.equal(await asked, undefined, name);
      assert.equal(lines.length, route === 'held' ? 1 : 0, name);
      if (scope !== null) assert.equal(GATE_1.verify({ ...inputOf(), jobId: JOB, buyer: BUYER, ...facts }).value?.scope, scope, name);
      pairings += 1;
    }
  }
  assert.equal(pairings, Object.keys(PAYMENTS).length * Object.keys(COPIES).length * Object.keys(ADMISSIONS).length, 'no pairing is left out');
  assert.equal(seen.commitments, 1, 'one pairing alone lets a commitment be asked for');
});

test('only a held job is refused before its route', async () => {
  const good = { jobSaved: true, saved: savedOf(), admission: admissionOf() }, noCopy = { jobSaved: true, saved: null, admission: null };
  const ask = (facts, options = {}) => refuseHeldJob({ jobId: JOB, buyer: BUYER, readFacts: async () => facts, profileGate: GATE_1, input: inputOf(), log: () => {}, ...options });
  const held = { code: PROFILE_JOB_HELD, status: 503, message: PROFILE_JOB_HELD_MESSAGE };
  const unreadStart = { started: undefined, proof: null };
  for (const [name, facts] of Object.entries({
    paid: { ...good, payment: PROVEN }, 'perhaps paid': { ...good, payment: { started: { jobId: JOB }, proof: null } }, unpaid: { ...good, payment: UNPAID },
    'unpaid without a copy': { ...noCopy, payment: UNPAID }, new: { ...noCopy, jobSaved: false, payment: UNPAID },
    'a start that can\'t be read beside a usable copy': { ...good, payment: unreadStart },
  })) assert.equal(await ask(facts), undefined, name);
  const readBack = checkPreCommitmentGate({ facts: { ...good, payment: unreadStart }, profileGate: GATE_1, input: commitmentInput() });
  assert.deepEqual(readBack, { ok: false, code: 'PROFILE-NO-NEW-PURCHASE' }, 'and no commitment is asked for it');

  await assert.rejects(ask({ ...noCopy, payment: PROVEN }), held, 'paid without a copy');
  await assert.rejects(ask({ ...noCopy, payment: unreadStart }), held, 'no copy, and a start that can\'t be read');
  await assert.rejects(ask(UNKNOWN), held, 'nothing could be read');
  for (const nothing of [undefined, null]) await assert.rejects(ask(nothing), held);
  await assert.rejects(ask(null, { readFacts: async () => { throw new Error('TEST-read'); } }), held, 'the read failed');
  const wrongCopy = { jobSaved: false, saved: { ...savedOf(), hash: '0'.repeat(64) }, admission: null, payment: UNPAID };
  await assert.rejects(ask(wrongCopy), held, 'the gate\'s own word is enough');
});

test('a job whose buyer isn\'t known is held unless it is proven unpaid', async () => {
  const good = { jobSaved: true, saved: savedOf(), admission: admissionOf() };
  const ask = (facts, buyer) => refuseHeldJob({ jobId: JOB, buyer, readFacts: async () => facts, profileGate: GATE_1, input: { ...inputOf(), jobId: OTHER_JOB, buyer: BUYER }, log: () => {} });
  const held = { code: PROFILE_JOB_HELD, status: 503 };
  for (const buyer of [undefined, null]) {
    assert.equal(await ask({ jobSaved: false, saved: null, admission: null, payment: UNPAID }, buyer), undefined, 'a new job');
    assert.equal(await ask({ ...good, payment: UNPAID }, buyer), undefined, 'an unpaid job');
    await assert.rejects(ask({ ...good, saved: undefined, payment: UNPAID }, buyer), held, 'a copy that can\'t be read');
    await assert.rejects(ask({ ...good, jobSaved: undefined, payment: UNPAID }, buyer), held, 'a job row that can\'t be read');
    await assert.rejects(ask({ ...good, payment: PROVEN }, buyer), held, 'a paid job');
  }
  assert.equal(await ask({ ...good, payment: PROVEN }, BUYER), undefined, 'the job and the buyer that were asked for go to the gate');
  await assert.rejects(refuseHeldJob({ jobId: 'not a job', buyer: BUYER, readFacts: async () => UNKNOWN, profileGate: GATE_1, input: inputOf() }), { code: 'peer_job_invalid', status: 409 });
});

test('a held job is answered 503 with a fixed text, and its one log line names the job alone', () => {
  const diagnostic = { code: PROFILE_JOB_HELD, jobId: JOB };
  const answer = formatProfileJobHeldAnswer(JOB);
  assert.deepEqual(answer, { status: 503, body: { error: 'PROFILE-JOB-HELD', message: PROFILE_JOB_HELD_MESSAGE }, diagnostic });

  const lines = [], refusal = heldJobRefusal(JOB, (line) => lines.push(line));
  assert.deepEqual({ code: refusal.code, status: refusal.status, message: refusal.message }, { code: PROFILE_JOB_HELD, status: 503, message: PROFILE_JOB_HELD_MESSAGE });
  assert.deepEqual(lines, [`seller-profile-gate: ${JSON.stringify(diagnostic)}`]);
  assert.equal(heldJobRefusal(JOB, () => { throw new Error('TEST-log'); }).code, PROFILE_JOB_HELD, 'a log that fails changes nothing');
  heldJobRefusal('TEST text of the other side\n', (line) => lines.push(line));
  assert.equal(lines[1], 'seller-profile-gate: {"code":"PROFILE-JOB-HELD"}');
});

test('a saved request has one bounded row per job and reads always roll back', (t) => {
  const { db } = memoryStore(t);
  const insert = db.prepare('INSERT INTO kit_saved_requests VALUES (?, ?, ?, ?, ?, ?)');
  for (const [bytes, admission] of [[0, 1], [4097, 1], [1, 0], [1, 2049]]) {
    assert.throws(() => insert.run(JOB, Buffer.alloc(bytes), TX, DIGEST_1, 'a'.repeat(admission), NOW), { code: 'SQLITE_CONSTRAINT_CHECK' });
  }
  insertCopy(db, savedOf(), admissionOf());
  assert.throws(() => insertCopy(db, savedOf(), admissionOf()), { code: 'SQLITE_CONSTRAINT_PRIMARYKEY' });
  readSavedRequestFromDb(db, (work, rollback) => { assert.equal(rollback, true); return work(); }, JOB);
  assert.throws(() => extractOpeningRequest({ payload: request() }, headerOf(request()).padEnd(MAX_SAVED_REQUEST_BYTES + 1, ' ')), { code: 'peer_envelope_invalid' });
});

test('the held answer names a missing seller profile or recorded buyer', async () => {
  const ask = (buyer, input) => refuseHeldJob({ jobId: JOB, buyer, input, profileGate: GATE_1, log: () => {},
    readFacts: () => ({ jobSaved: true, saved: savedOf(), payment: PROVEN }) });
  await assert.rejects(ask(null, inputOf()), /recorded buyer/);
  await assert.rejects(ask(BUYER, { role: 'seller', seller: SELLER }), /seller profile setting/);
});

const wireOptions = { policyDigest: DIGEST_1 };
const unpaid = () => ({ started: false, paid: false });
const payment = () => ({ started: true, paid: true });
// The flags do not replace the two independent seller readers. Only the named
// fixture orders have an empty commitment store and no payment hold.
function noSellerWork(...jobs) {
  const absent = job => jobs.includes(job) ? false : undefined;
  return { retainsCommitmentWork: absent, holdsPayment: absent };
}

function participants() {
  const pin = admissionOf().pin;
  const state = { list: [], checks: 0 };
  const expected = (jobId, party) => {
    state.checks++;
    return expectParticipant(state.list, pin, { jobId, party, role: 'buyer' });
  };
  return Object.assign(state, { entry: party => ({ pin, party, addedAt: NOW }),
    storeOptions: { readPaymentState: unpaid, buyerAdmission: { expected, admitted(jobId, party, time) {
      const match = expected(jobId, party);
      return match.ok ? admitParticipant(match.value, { jobId, party, role: 'buyer' }, time) : match;
    } } } });
}

function assertCopy(store, job, header, admission) {
  const envelope = JSON.parse(Buffer.from(header, 'base64url'));
  const signed = envelope.delegation ?? { payload: envelope.payload, signature: envelope.signature };
  const bytes = Uint8Array.from(Buffer.from(canonicalize(signed)));
  assert.deepEqual(store.readSavedRequest(job), { jobSaved: true, saved: { bytes, hash: sha256Hex(bytes), policyDigest: DIGEST_1 }, admission });
}

test('direct and delegated context acceptance keep the first signed bytes and proven admission across restart', async (t) => {
  for (const delegated of [false, true]) {
    const list = participants();
    const w = await contextWireWorld(t, { wireOptions, storeOptions: list.storeOptions });
    const party = w.buyer.claim;
    list.list = [list.entry(party)];
    const first = await w.startContext({ signOptions: { delegated } });
    const result = await w.post(first);
    assert.equal(result.status, 200, result.text);
    const admission = { jobId: CONTEXT_JOB, party, role: 'buyer', pin: list.list[0].pin, admittedAt: w.state.time };
    assertCopy(w.store, CONTEXT_JOB, first.header, admission);
    assert.equal(w.internals.db.prepare('SELECT record FROM kit_context_admissions').get().record.includes(DIGEST_1), false);
    list.list = [];
    const again = await w.startContext({ nonce: first.nonce, signOptions: { delegated } });
    assert.equal((await w.post(again)).status, 200);
    list.list = [list.entry(party)];
    const next = await w.restartHost();
    assertCopy(next.store, CONTEXT_JOB, first.header, admission);
    assert.equal(list.checks, 2);
  }
});

test('the accepted challenge, participant and saved request share one admission time', async t => {
  const list = participants();
  const w = await contextWireWorld(t, { wireOptions, storeOptions: list.storeOptions });
  list.list = [list.entry(w.buyer.claim)];
  const first = await w.startContext(), { db } = w.internals;
  const admittedAt = w.state.time;
  db.function('advance_clock', () => ++w.state.time);
  db.exec("CREATE TEMP TRIGGER tick AFTER UPDATE OF accepted ON kit_challenges WHEN NEW.state = 'accepted' BEGIN SELECT advance_clock(); END");
  const answer = await w.post(first);
  assert.equal(answer.status, 200, answer.text);
  assert.equal(w.state.time, admittedAt + 1);
  assert.equal(w.rowOf().admittedAt, admittedAt);
  assert.equal(w.challengeOf(first.nonce).accepted.admittedAt, admittedAt);
  assert.equal(w.store.readSavedRequest(CONTEXT_JOB).admission.admittedAt, admittedAt);
  assert.equal(db.prepare('SELECT kept_at FROM kit_saved_requests').get().kept_at, admittedAt);
  const next = await w.restartHost();
  assert.equal(next.store.readSavedRequest(CONTEXT_JOB).admission.admittedAt, admittedAt);
});

test('a challenge requires one readable matching participant and leaves no state on refusal', async (t) => {
  const list = participants(), w = await contextWireWorld(t, { wireOptions, storeOptions: list.storeOptions });
  const own = list.entry(w.buyer.claim);
  for (const entries of [[], [list.entry(w.other.claim)], [{ ...own, pin: { ...own.pin, revision: 'R3' } }], undefined, [own, own]]) {
    list.list = entries;
    const held = !entries || entries.length === 2;
    const answer = await w.post(await w.sign());
    assert.deepEqual([answer.status, answer.body.error, answer.signature], [held ? 503 : 403, held ? PROFILE_JOB_HELD : 'buyer_access_closed', undefined]);
    assert.deepEqual([w.rows().length, w.counts.holds.length, w.store.readSavedRequest(CONTEXT_JOB).jobSaved], [0, 0, false]);
  }
});

test('a list change after the challenge or a stopped acceptance rolls the purchase back', async (t) => {
  for (const stop of [false, true]) {
    const list = participants(), w = await contextWireWorld(t, { wireOptions, storeOptions: list.storeOptions });
    list.list = [list.entry(w.buyer.claim)];
    const first = await w.startContext();
    if (stop) w.behaviour.failAcceptance = true;
    else list.list = [];
    const answer = await w.post(first);
    if (!stop) assert.deepEqual([answer.status, answer.body.error, answer.signature], [403, 'buyer_access_closed', undefined]);
    await w.settleJob();
    assert.equal(w.store.readSavedRequest(CONTEXT_JOB).jobSaved, false);
    assert.equal(w.counts.vetWrites, 0);
    assert.equal(w.openHolds().length, 0);
  }
});

test('the policy digest is optional and has a single lowercase representation', async (t) => {
  const w = await contextWireWorld(t);
  assert.throws(() => w.makeWire({ policyDigest: DIGEST_1.toUpperCase() }), TypeError);
  assert.equal((await w.post(await w.startContext())).status, 200);
  assert.deepEqual(w.store.readSavedRequest(CONTEXT_JOB), { jobSaved: true, saved: null, admission: null });
});

test('an initial proposal keeps the signed request with no participant admission', async (t) => {
  const w = await world(t);
  await w.withWire(wireOptions, async () => {
    const job = await proposeJob(w, 'first');
    const req = await w.buyerWire.signRequest(PATHS.proposals, job.body, { jobId: job.jobId, agreementHash: job.agreementHash });
    assert.equal((await w.send(PATHS.proposals, req)).status, 200);
    assertCopy(w.handle.store, job.jobId, req.header, null);
    assert.deepEqual([w.rows().peer_jobs, w.rows().kit_purchase_profiles], [1, 1]);
  });
});

// The proposal fixture has no opening copy. The settled context's Vet operation still identifies its two-sided order.
function retainedStart(w, { jobId, agreementHash } = w) {
  const { db, orderKind } = sellerStoreInternals(w.handle.store);
  const { buyer, seller, listingPin } = w.payloadFor(PATHS.context, '{}', { jobId, agreementHash });
  const start = settledStart({ jobId, buyer, seller, listingPin }, w.clock());
  db.prepare('INSERT INTO kit_context_admissions VALUES (?, ?, ?, ?, ?, ?)')
    .run(jobId, buyer, start.admittedAt, start.state, start.rev, JSON.stringify(start));
  assert.equal(orderKind(jobId), 'two-sided');
}

test('ordinary state and payment requests are signed without the saved opening gate', async t => {
  const w = await continuingWorld(t);
  w.agent.refuseHeldJob = assert.fail;
  for (const path of [PATHS.state, PATHS.payments]) {
    const answer = await w.request(path);
    assert.deepEqual([answer.status, answer.signed], [200, true]);
  }
  assert.equal(w.agent.calls.payments, 1);
});

test('held state and payment requests are unsigned and leave the payment available after restart', async (t) => {
  const w = await continuingWorld(t), { jobId } = w;
  retainedStart(w);
  const owner = w.bodyFor(PATHS.state).transportIdentity.buyer;
  const seen = [];
  w.agent.refuseHeldJob = (id, buyer, log) => {
    seen.push(buyer);
    throw heldJobRefusal(id, log);
  };
  const { db } = sellerStoreInternals(w.handle.store);
  const snapshot = () => [w.rows(), w.journalFiles(), w.signing.calls, w.agent.calls.payments, db.prepare('SELECT * FROM kit_reservations').all()];
  const before = snapshot();
  for (const path of [PATHS.state, PATHS.payments]) {
    const answer = await w.request(path);
    assert.deepEqual([answer.status, answer.body, answer.signed], [503, formatProfileJobHeldAnswer(jobId).body, false]);
    assert.deepEqual(snapshot(), before);
  }
  assert.deepEqual(seen, [owner, owner]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM kit_profile_holds WHERE job = ?').get(jobId).n, 1);
  delete w.agent.refuseHeldJob;
  await w.withWire(wireOptions, async () => {
    assert.equal(w.handle.wire.profileHolds, 1);
    assert.equal(w.handle.wire.ready(), false);
    assert.equal((await w.request(PATHS.payments)).status, 200);
    assert.equal(w.agent.calls.payments, before[3] + 1);
  });
  const healthy = await world(t);
  const other = await proposeJob(healthy, 'other');
  assert.equal((await other.post()).status, 200);
  retainedStart(healthy, other);
  healthy.agent.refuseHeldJob = id => { if (id === jobId) throw heldJobRefusal(id); };
  const ok = await healthy.post(PATHS.state, identityBody(other.jobId, other.agreementHash), { jobId: other.jobId, agreementHash: other.agreementHash });
  assert.deepEqual([ok.status, ok.signed], [200, true]);
  const store = sellerStoreInternals(healthy.handle.store).db;
  store.prepare('UPDATE kit_job_owners SET buyer = ? WHERE job = ?').run(BUYER, other.jobId);
  healthy.agent.refuseHeldJob = id => { throw heldJobRefusal(id); };
  const stranger = await healthy.post(PATHS.state, identityBody(other.jobId, other.agreementHash), { jobId: other.jobId, agreementHash: other.agreementHash });
  assert.equal(stranger.body.error, 'peer_job_conflict');
  assert.equal(store.prepare('SELECT COUNT(*) AS n FROM kit_profile_holds').get().n, 0);
});

test('an unreadable owner holds payment before the agent or signer runs', async t => {
  const w = await continuingWorld(t);
  retainedStart(w);
  const { db } = sellerStoreInternals(w.handle.store);
  const seen = [];
  w.agent.refuseHeldJob = (id, buyer) => { seen.push([id, buyer]); };
  db.function('unreadable', () => { throw new Error('unavailable'); });
  db.exec('CREATE TEMP VIEW kit_job_owners AS SELECT job, unreadable(buyer) AS buyer, seller, pin, agreement_hash, closed FROM main.kit_job_owners');
  const snapshot = () => [w.signing.calls, w.agent.calls.payments, w.journalFiles(), db.prepare('SELECT * FROM kit_reservations').all()];
  const before = snapshot();
  for (const path of [PATHS.state, PATHS.payments]) {
    const answer = await w.request(path);
    assert.deepEqual([answer.status, answer.body.error, answer.signed], [503, PROFILE_JOB_HELD, false]);
    assert.match(answer.body.message, /recorded buyer could not be read/);
    assert.deepEqual(seen, []);
    assert.deepEqual(snapshot(), before);
  }
  assert.equal(db.prepare('SELECT count(*) n FROM kit_profile_holds WHERE job = ?').get(w.jobId).n, 1);
  w.reopen();
  assert.equal((await w.request(PATHS.payments)).status, 200);
  assert.deepEqual(seen, [[w.jobId, w.bodyFor(PATHS.state).transportIdentity.buyer]]);
  assert.equal(w.agent.calls.payments, before[1] + 1);
});

test('a saved request is never backfilled or replaced and invalid bytes roll back a new purchase', async (t) => {
  const { store } = openStore(t)();
  const { db, transaction, keepPurchaseProfileWithin: keep, readSavedRequest: read } = sellerStoreInternals(store);
  const write = (saved) => transaction(() => keep(JOB, FIXTURE_PROFILE, NOW, saved));
  assert.throws(() => write({ ...savedOf(), hash: TX }), { code: 'saved_request_invalid' });
  assert.equal(read(JOB).jobSaved, false);
  write(null);
  write(savedOf());
  assert.equal(read(JOB).saved, null);
  db.exec('DELETE FROM kit_purchase_profiles');
  db.prepare('INSERT INTO peer_jobs VALUES (?, ?)').run(JOB, '{}');
  write(savedOf());
  assert.equal(read(JOB).saved, null);
  db.exec('DELETE FROM peer_jobs; DELETE FROM kit_purchase_profiles');
  write(savedOf());
  db.exec('DELETE FROM kit_purchase_profiles');
  write(savedOf(request(P2), DIGEST_2));
  assert.deepEqual(read(JOB).saved, savedOf());
});

test('only delivered and proven unpaid purchases release their places and copies', async (t) => {
  let final = false;
  const states = [payment, unpaid, () => { throw new Error('unreadable'); }, unpaid, () => ({}), () => ({ finished: true })];
  const jobs = states.map((_, i) => JOB.slice(0, -1) + i);
  const verified = new Set();
  const { store } = openStore(t, { contextSessionState: ({ jobId }) => final && ![jobs[1], jobs[3]].includes(jobId) ? 'finalised' : 'settle-failed',
    wireOperationView: ({ jobId, path }) => path === PATHS.payments && verified.has(jobId)
      ? { state: 'completed', delivered: true } : { state: 'none' },
    ...noSellerWork(jobs[1], jobs[3]), readPaymentState: id => states[jobs.indexOf(id)]() })();
  const { db, transaction, keepPurchaseProfileWithin, retireSlotsWithin } = sellerStoreInternals(store);
  transaction(() => jobs.forEach((job, i) => {
    keepPurchaseProfileWithin(job, FIXTURE_PROFILE, NOW, savedOf(request(P1, job)), admissionOf(job));
    if (i !== 3 && i !== 4) db.prepare('INSERT INTO peer_jobs VALUES (?, ?)').run(job, '{}');
    db.prepare('INSERT INTO kit_job_holds VALUES (?, ?, ?, ?, 1)').run(job, BUYER, SELLER, '{}');
  }));
  const counts = job => ['kit_saved_requests', 'kit_purchase_profiles', 'peer_jobs'].map(table => db.prepare('SELECT count(*) n FROM ' + table + ' WHERE job = ?').get(job).n);
  transaction(() => retireSlotsWithin(NOW));
  assert.deepEqual(jobs.map(counts), [[1,1,1], [0,0,0], [1,1,1], [0,0,0], [1,1,0], [1,1,1]]);
  assert.deepEqual(jobs.map(store.jobSlotReleased), [false, true, false, true, false, false]);
  final = true;
  transaction(() => retireSlotsWithin(NOW));
  assert.deepEqual(jobs.map(store.jobSlotReleased), [false, true, false, true, false, false]);
  for (const i of [0, 2, 4, 5]) {
    states[i] = payment;
    verified.add(jobs[i]);
  }
  transaction(() => retireSlotsWithin(NOW));
  assert.deepEqual(jobs.map(counts), jobs.map(() => [0,0,0]));
  assert.ok(jobs.every(store.jobSlotReleased));
});

for (const saved of [false, true]) test(`capacity retirement ${saved ? 'with' : 'without'} saved requests preserves purchase ownership across restart`, t => {
  const jobs = Array.from({ length: 5 }, (_, i) => JOB.slice(0, -1) + i);
  const [paid, unknown, throwing, unpaidPeer, context] = jobs;
  const open = openStore(t, { contextSessionState: () => 'settle-failed', readPaymentState: saved ? payment : null });
  const { db, store } = open();
  const { transaction, keepPurchaseProfileWithin } = sellerStoreInternals(store);
  transaction(() => jobs.forEach(job => {
    keepPurchaseProfileWithin(job, FIXTURE_PROFILE, NOW, saved ? savedOf(request(P1, job)) : null, saved ? admissionOf(job) : null);
    db.prepare('INSERT INTO kit_job_owners VALUES (?, ?, ?, ?, NULL, 0)').run(job, BUYER, SELLER, '{}');
    db.prepare('INSERT INTO kit_job_holds VALUES (?, ?, ?, ?, 1)').run(job, BUYER, SELLER, '{}');
    if (job !== context) db.prepare('INSERT INTO peer_jobs VALUES (?, ?)').run(job, JSON.stringify(request(P1, job)));
  }));
  const path = db.name;
  const snapshot = connection => ['peer_jobs', 'kit_purchase_profiles', 'kit_saved_requests'].map(table =>
    connection.prepare('SELECT job FROM ' + table + ' ORDER BY job').all().map(row => row.job));
  openAnswers(path).close();
  const retire = (reclaim, stop = '') => {
    const source = `
      import Database from ${JSON.stringify(BETTER_SQLITE3_URL)};
      import { createSellerTransportStore } from "${new URL('./helpers/bound-transport-store.mjs', import.meta.url)}";
      import { sellerStoreInternals } from "${new URL('../src/dacs/seller-transport-auth.mjs', import.meta.url)}";
      const [paid, unknown, throwing, unpaidPeer, context] = ${JSON.stringify(jobs)}, reads = [], held = new Set();
      const journal = new Database(${JSON.stringify(answersFileOf(path))}, { readonly: true });
      const inspect = (${operationReader})(journal);
      const unpaid = id => [unpaidPeer, context].includes(id);
      const retainsCommitmentWork = job => !unpaid(job);
      const holdsPayment = job => {
        if (job === throwing) throw new Error('unavailable');
        return job === unknown ? undefined : job === paid;
      };
      const read = job => {
        reads.push(job);
        return holdsPayment(job);
      };
      const store = createSellerTransportStore({ path: ${JSON.stringify(path)},
        contextSessionState: ({ jobId }) => !${saved} && unpaid(jobId) ? 'finalised' : 'settle-failed',
        wireOperationView: inspect, holdsPayment, retainsCommitmentWork: job => {
          const retained = retainsCommitmentWork(job);
          if (retained) held.add(job);
          return retained;
        },
        keepsPurchase: read, readPaymentState: ${saved} ? job => ({ started: retainsCommitmentWork(job), paid: read(job) }) : null });
      const { db, transaction, retireSlotsWithin } = sellerStoreInternals(store);
      const die = () => process.kill(process.pid, 'SIGKILL');
      db.function('stop_process', die);
      if (${Boolean(stop)}) db.exec("CREATE TEMP TRIGGER stop AFTER ${stop} BEGIN SELECT stop_process(); END");
      transaction(() => retireSlotsWithin(${NOW}, undefined, ${reclaim} ? undefined : { capacity: true, jobs: [] }));
      const snapshot = ${snapshot};
      process.stdout.write(JSON.stringify({ reads, held: [...held].sort(), rows: snapshot(db) }), die);`;
    const child = spawnSync(process.execPath, ['--import', privateProfile, '--input-type=module', '-e', source]);
    assert.equal(child.signal, 'SIGKILL', child.stderr.toString());
    const restarted = open();
    if (stop) {
      assert.equal(child.stdout.length, 0);
      return restarted;
    }
    const before = JSON.parse(child.stdout.toString());
    assert.deepEqual(snapshot(restarted.db), before.rows);
    return { ...restarted, reads: before.reads.sort(), held: before.held };
  };
  const check = (current, peers, profiles) => {
    assert.deepEqual(snapshot(current.db), [peers, profiles, saved ? profiles : []]);
    for (const job of peers) assert.deepEqual(JSON.parse(current.db.prepare('SELECT context FROM peer_jobs WHERE job = ?').get(job).context), request(P1, job));
  };
  const retained = [paid, unknown, throwing], peers = [...retained, unpaidPeer];
  for (const write of ['INSERT ON kit_slot_retirements', 'UPDATE ON kit_job_owners', 'DELETE ON kit_purchase_profiles']) {
    const interrupted = retire(false, write);
    check(interrupted, peers, jobs);
    assert.equal(interrupted.db.prepare('SELECT COUNT(*) n FROM kit_slot_retirements').get().n, 0);
    assert.equal(interrupted.db.prepare('SELECT SUM(closed) n FROM kit_job_owners').get().n, 0);
  }
  for (const reclaim of [false, true]) {
    const interrupted = retire(reclaim, 'DELETE ON peer_jobs');
    check(interrupted, peers, jobs);
    assert.equal(interrupted.db.prepare('SELECT COUNT(*) n FROM kit_slot_retirements').get().n, 0);
  }
  const checkRetained = current => {
    check(current, retained, retained);
    if (!saved) return;
    // The independent commitment reader keeps these jobs before the combined payment read.
    assert.deepEqual(current.held, [paid, unknown, throwing]);
    for (const [name, job] of Object.entries({ paid, unknown, throwing })) {
      const reason = `${name} (${job}) held by retained commitment work`;
      assert.deepEqual(current.db.prepare(`SELECT o.closed, h.context, r.job AS retired FROM kit_job_owners o
        JOIN kit_job_holds h ON h.jobId = o.job LEFT JOIN kit_slot_retirements r ON r.job = o.job
        WHERE o.job = ?`).get(job), { closed: 0, context: 1, retired: null }, reason);
      assert.equal(current.store.jobSlotReleased(job), false, reason);
      assert.deepEqual(current.read(job).saved, savedOf(request(P1, job)), reason);
    }
  };
  const capacity = retire(false);
  // The transaction reuses its proof. Only the two unpaid jobs reach the payment reader.
  assert.deepEqual(capacity.reads, saved ? [unpaidPeer, unpaidPeer, context, context] : [unpaidPeer, context]);
  checkRetained(capacity);
  assert.equal(capacity.store.jobSlotReleased(paid), false);
  assert.deepEqual(capacity.db.prepare('SELECT job FROM kit_job_owners WHERE closed = 1 ORDER BY job').all().map(row => row.job), [unpaidPeer, context]);
  const reclaimed = retire(true);
  assert.deepEqual(reclaimed.reads, []);
  checkRetained(reclaimed);
});

test('a saved purchase keeps its owner until the profile deletion takes effect', t => {
  let inspect;
  const open = openStore(t, { contextSessionState: () => 'settle-failed', readPaymentState: unpaid,
    ...noSellerWork(JOB), wireOperationView: target => inspect(target) });
  const { db, store, createJob, rows } = open();
  const journal = openAnswers(db.name);
  t.after(() => journal.close());
  inspect = operationReader(journal);
  createJob(savedOf(), admissionOf());
  db.exec('CREATE TEMP TRIGGER keep_profile BEFORE DELETE ON kit_purchase_profiles BEGIN SELECT RAISE(IGNORE); END');
  const { transaction, retireSlotsWithin, finishedOrUnpaid } = sellerStoreInternals(store);
  assert.equal(finishedOrUnpaid(JOB), true);
  transaction(() => retireSlotsWithin(NOW, JOB, { jobs: [JOB] }));
  assert.deepEqual(rows(), [1, 1, 1]);
  assert.deepEqual(open().rows(), [1, 1, 1]);
});

// Test-only recorded answers live in a separate database outside transport.sqlite so the start check sees only product tables.
const answersFileOf = path => join(path + '-answers', 'answers.sqlite');
function openAnswers(path) {
  const file = answersFileOf(path);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const answersDb = new Database(file);
  answersDb.exec('CREATE TABLE IF NOT EXISTS answers(job, path, binding, tx)');
  return answersDb;
}

// The coordinator and accounting use the same operation view. The stand-in records each result in its own file.
function orderDriver({ store, db, answersDb = db, createReservationCoordinator, wireOperationId, wireOperationBinding, paths, base, now, saved, tx, inspect }) {
  const coordinator = createReservationCoordinator({ capacity: store.boundCapacity, accounting: store.reservationAccounting,
    inspectOperation: inspect, retainsUnfinishedWork: () => true });
  return async (path, changes = {}, paymentTx = tx) => {
    const nonce = db.prepare('SELECT COUNT(*) AS n FROM kit_reservations').get().n + 1;
    const payload = { ...base, path, nonce: String(nonce).padStart(32, 'A'), expiresAt: now() + 30000, ...changes };
    const operationId = wireOperationId(payload);
    const checked = { body: { txHash: paymentTx }, reserve: async () => {
      const view = inspect(payload);
      if (view.state === 'completed') return view;
      answersDb.prepare('INSERT INTO answers VALUES (?, ?, ?, ?)').run(payload.jobId, path, wireOperationBinding(payload), paymentTx);
      return { state: view.state === 'ended' ? 'recover' : 'new' };
    } };
    return coordinator.reserveCoordinated({ payload, operationId, checked, route: path, keepProfile: base.profile, savedRequest: saved,
      paymentTx: path === paths.payments ? paymentTx : null, retainedWork: true });
  };
}

const orderPayload = { version: '1', kind: 'request', method: 'POST', jobId: JOB, buyer: buyer.claim, seller: seller.claim, listingPin: PIN,
  agreementHash: TX, profile: FIXTURE_PROFILE, bodyHash: sha256Hex('{}') };
function operationReader(answersDb, job, payment, openDelivery, binding, deliveredTx, retryPayment = false) {
  return ({ jobId, path }) => {
    const answer = answersDb.prepare('SELECT binding, tx FROM answers WHERE job = ? AND path = ?').get(jobId, path);
    if (answer) return { state: 'completed', binding: answer.binding, outcome: { status: 200, text: path },
      ...(jobId === job && path === payment && typeof deliveredTx === 'string' && answer.tx === deliveredTx ? { delivered: true } : {}) };
    return jobId === job && ((retryPayment && path === payment) || path === openDelivery) ? { state: 'ended', binding } : { state: 'none' };
  };
}

const BETTER_SQLITE3_URL = pathToFileURL(createRequire(import.meta.url).resolve('better-sqlite3')).href;

function stopOrder(path, time, options, action, answersPath = null) {
  const order = recordedOrder(path);
  const source = `
    import { mkdirSync } from 'node:fs';
    import { dirname, join } from 'node:path';
    import Database from ${JSON.stringify(BETTER_SQLITE3_URL)};
    import { createSellerTransportStore } from "${new URL('./helpers/bound-transport-store.mjs', import.meta.url)}";
    import { sellerStoreInternals } from "${new URL('../src/dacs/seller-transport-auth.mjs', import.meta.url)}";
    import { createReservationCoordinator } from "${new URL('../src/dacs/seller-reservation-accounting.mjs', import.meta.url)}";
    import { DACS_SELLER_HTTP_PATHS as paths, wireOperationBinding, wireOperationId } from '@kynesyslabs/dacs/wire';`;
  const script = `${source}
    const base = ${JSON.stringify(orderPayload)}, now = () => ${time};
    const answersFileOf = ${answersFileOf};
    const answersDb = ${answersPath ? `(() => { const d = new Database(${JSON.stringify(answersPath)}); d.exec('CREATE TABLE IF NOT EXISTS answers(job, path, binding, tx)'); return d; })()` : `(${openAnswers})(${JSON.stringify(path)})`};
    const store = createSellerTransportStore({ path: ${JSON.stringify(path)}, now, maxJobs: 1, maxContextRecords: 1,
      retainsOrder: id => id === base.jobId && ${order !== null},
      retainsCommitmentWork: id => id === base.jobId && ${order?.unpaid !== true},
      holdsPayment: id => id === base.jobId && ${order?.unpaid !== true},
      wireOperationView: target => inspect(target), ${options} });
    const { db, transaction, retireSlotsWithin } = sellerStoreInternals(store);
    const inspect = (${operationReader})(answersDb, base.jobId, paths.payments, null, wireOperationBinding(base), ${JSON.stringify(order?.deliveredTx)});
    const submit = (${orderDriver})({ store, db, answersDb, createReservationCoordinator, wireOperationId, wireOperationBinding, paths, base, now, tx: "${TX}", inspect });
    const die = () => process.kill(process.pid, 'SIGKILL');
    ${action}
    die();`;
  const child = spawnSync(process.execPath, ['--import', privateProfile, '--input-type=module', '-e', script]);
  assert.equal(child.signal, 'SIGKILL', child.stderr.toString());
}

for (const twoSided of [false, true]) test(twoSided
  ? 'a closed two-sided owner with no transfer claim cannot adopt an orphan payment answer'
  : 'a closed ordinary owner refuses a payment with no answer and returns the bound answer of phase 0', async t => {
  let time = NOW, inspect;
  const { db, store } = openStore(t, { now: () => time, wireOperationView: target => inspect(target) })();
  const answersDb = openAnswers(db.name);
  t.after(() => answersDb.close());
  inspect = operationReader(answersDb, JOB, PATHS.payments, null, wireOperationBinding(orderPayload));
  const submit = orderDriver({ store, db, answersDb, createReservationCoordinator, wireOperationId, wireOperationBinding,
    paths: PATHS, base: orderPayload, now: () => time, saved: twoSided ? savedOf() : null, tx: TX, inspect });
  await submit(PATHS.proposals);
  if (twoSided) admitBuyer(db);
  time += 7200000;
  stopOrder(db.name, time, '', "db.exec('UPDATE kit_job_owners SET closed = 1')");
  for (const answered of [false, true]) {
    if (answered) answersDb.prepare('INSERT INTO answers VALUES (?, ?, ?, ?)').run(JOB, PATHS.payments, wireOperationBinding(orderPayload), TX);
    const admitted = answered && !twoSided;
    if (!admitted) await assert.rejects(submit(PATHS.payments), { code: 'context_job_closed', status: 409 });
    else {
      const result = await submit(PATHS.payments);
      assert.deepEqual([result.state, result.outcome], ['completed', { status: 200, text: PATHS.payments }]);
    }
    assert.equal(store.jobSlotReleased(JOB), false);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM kit_payment_transactions').get().n, Number(admitted));
    assert.equal(db.prepare('SELECT COUNT(*) n FROM kit_reservations').get().n, 1 + Number(admitted));
  }
});

test('a closed owner returns its completed payment answer, a two-sided one after its closure and without a new reservation', async t => {
  for (const [reader, state, twoSided] of [[payment, 'finalised', true], [payment, 'finalised'], [unpaid, 'settle-failed'], [null, 'settle-failed']]) {
    let inspect, time = NOW, answersDb;
    const open = openStore(t, { now: () => time, readPaymentState: reader, maxJobs: 1,
      contextSessionState: () => time === NOW ? null : state, wireOperationView: target => inspect(target) });
    const restart = () => {
      answersDb?.close();
      const w = open();
      answersDb = openAnswers(w.db.name);
      inspect = operationReader(answersDb, JOB, PATHS.payments, null, wireOperationBinding(orderPayload), recordedOrder(w.db.name)?.deliveredTx);
      const submit = orderDriver({ ...w, answersDb, createReservationCoordinator, wireOperationId, wireOperationBinding, paths: PATHS,
        base: orderPayload, now: () => time, saved: reader && savedOf(), tx: TX, inspect });
      return { ...w, answersDb, submit };
    };
    t.after(() => answersDb?.close());
    let w = restart();
    await w.submit(PATHS.proposals);
    if (twoSided) admitBuyer(w.db);
    await w.submit(PATHS.payments);
    const path = w.db.name;
    time += 7200000;
    stopOrder(path, time, '', "db.exec('UPDATE kit_job_owners SET closed = 1')");
    w = restart();
    if (twoSided) await assert.rejects(w.submit(PATHS.payments), { code: 'context_job_closed', status: 409 });
    else {
      const early = await w.submit(PATHS.payments);
      assert.deepEqual([early.state, early.outcome], ['completed', { status: 200, text: PATHS.payments }]);
    }
    assert.equal(w.store.jobSlotReleased(JOB), false);
    await keepSellerRecords(path, JOB);
    w = restart();
    assert.equal(w.store.sessionTerminal(JOB), true);
    if (reader === unpaid) w.db.exec('BEGIN; DELETE FROM peer_jobs; DELETE FROM kit_purchase_profiles; DELETE FROM kit_saved_requests; COMMIT');
    if (reader === unpaid) {
      await assert.rejects(w.submit(PATHS.payments), { code: 'PROFILE-JOB-HELD', status: 503 });
      // A start asks for the profile of a purchase that has a payment row and is not retired.
      sellerStoreInternals(w.store).transaction(() => keepPurchaseProfileIfMissing(w.store, JOB, FIXTURE_PROFILE, time));
    }
    const reservations = () => w.db.prepare('SELECT COUNT(*) n FROM kit_reservations').get().n;
    const before = reservations(), changes = () => w.db.prepare('SELECT total_changes() n').get().n, written = changes();
    const result = await w.submit(PATHS.payments);
    assert.equal(result.state, 'completed');
    assert.deepEqual(result.outcome, { status: 200, text: PATHS.payments });
    assert.equal(reservations(), before + Number(!twoSided));
    if (twoSided) assert.deepEqual([before, changes()], [2, written]);
    const options = `contextSessionState: () => '${state}', readPaymentState: ${reader}`;
    stopOrder(path, time, options, "if ((await submit(paths.payments)).state !== 'completed') throw new Error('answer missing')");
    w = restart();
    assert.deepEqual(await w.submit(PATHS.payments), result);
    // Each answer of an ordinary order spends its own nonce, and none adds a second payment row.
    assert.equal(reservations(), before + (twoSided ? 0 : 3));
    assert.equal(w.db.prepare('SELECT COUNT(*) n FROM kit_payment_transactions').get().n, 1);
    await assert.rejects(w.submit(PATHS.payments, { listingPin: { ...PIN, version: 2 } }), { code: 'peer_job_conflict' });
    w.answersDb.prepare('UPDATE answers SET binding = ? WHERE path = ?').run(wireOperationBinding({ ...orderPayload, buyer: OTHER.claim }), PATHS.payments);
    const payload = { ...orderPayload, path: PATHS.payments, nonce: 'B'.repeat(32), expiresAt: time + 30000 };
    await assert.rejects(w.store.reservationAccounting.reserveAccounted({ payload, operationId: wireOperationId(payload), route: payload.path,
      keepProfile: FIXTURE_PROFILE, paymentTx: TX, checked: { body: { txHash: TX }, reserve: assert.fail } }), { code: 'context_job_closed' });
  }
});

async function checkRetiredPayment({ store, db, answersDb, submit }, base, path, tx, contexts = 0) {
  const { jobId } = base, binding = wireOperationBinding(base), operationId = wireOperationId({ ...base, path });
  const rows = table => db.prepare('SELECT * FROM ' + table).all();
  const snapshot = () => ({
    // The driver's only fresh operation effect is an insert in the separate answer journal.
    effects: answersDb.prepare('SELECT total_changes() n').get().n,
    answers: answersDb.prepare('SELECT * FROM answers ORDER BY rowid').all(),
    payments: rows('kit_payment_transactions'),
    order: ['kit_payment_requests', 'kit_saved_requests', 'kit_purchase_profiles', 'peer_jobs',
      'kit_job_owners', 'kit_job_holds', 'kit_slot_retirements'].map(rows),
    places: [store.jobSlotReleased(jobId), sellerStoreInternals(store).admissionCounts().contextRecords],
  });
  const before = snapshot();
  assert.deepEqual(before.answers.filter(row => row.path === path), [{ job: jobId, path, binding, tx }]);
  assert.deepEqual(before.payments, [{ tx, jobId, operationId }]);
  assert.deepEqual(before.places, [false, contexts]);
  assert.deepEqual(await submit(path, {}, tx), { state: 'completed', binding, outcome: { status: 200, text: path } });
  assert.deepEqual(snapshot(), before);
  // Only the identical report may spend a fresh transport nonce.
  const reservations = rows('kit_reservations');
  await assert.rejects(submit(path, {}, 'd'.repeat(64)), { code: 'payment_already_recorded', status: 409 });
  assert.deepEqual(rows('kit_reservations'), reservations);
  assert.deepEqual(snapshot(), before);
}

test('delivery releases both places independently of the retained profile across restart', async t => {
  const unavailable = () => { throw new Error('unavailable'); };
  for (const [saved, delivered, keep, marked, twoSided] of [
    [false, true, () => true], [false, true, unavailable], [false, true, () => false], [false, false, () => true],
    [true, true, () => true], [true, false, () => true], [false, true, unavailable, true], [false, false, unavailable, true],
    [true, true, () => true, false, true], [true, false, () => true, false, true], [true, false, () => true, true, true],
  ]) {
    let time = NOW, inspect, session = null, answersDb;
    const open = openStore(t, { now: () => time, maxJobs: 1, maxContextRecords: 1, keepsPurchase: keep,
      readPaymentState: saved ? payment : null, contextSessionState: ({ jobId }) => jobId === JOB ? session : null,
      wireOperationView: target => inspect(target) });
    const restart = () => {
      answersDb?.close();
      const w = open();
      answersDb = openAnswers(w.db.name);
      inspect = operationReader(answersDb, JOB, PATHS.payments, null, wireOperationBinding(orderPayload), recordedOrder(w.db.name)?.deliveredTx);
      const submit = orderDriver({ ...w, answersDb, createReservationCoordinator, wireOperationId, wireOperationBinding, paths: PATHS,
        base: orderPayload, now: () => time, saved: saved ? savedOf() : null, tx: TX, inspect });
      return { ...w, answersDb, submit, ...sellerStoreInternals(w.store) };
    };
    t.after(() => answersDb?.close());
    let w = restart();
    await w.submit(PATHS.proposals);
    if (twoSided) admitBuyer(w.db);
    await w.submit(PATHS.payments);
    w.db.exec('UPDATE kit_job_holds SET context = 1');
    time += 7200000;
    session = delivered ? 'finalised' : 'settle-failed';
    if (delivered) {
      await keepSellerRecords(w.db.name, JOB);
      w = restart();
    }
    const places = () => [w.store.jobSlotReleased(JOB), w.admissionCounts().contextRecords];
    if (marked) {
      if (delivered) assert.equal(w.store.sessionTerminal(JOB), true);
      w.transaction(() => {
        w.db.prepare('INSERT INTO kit_slot_retirements VALUES (?, 1, 1, NULL)').run(JOB);
        w.db.exec('UPDATE kit_job_owners SET closed = 1');
      });
    } else if (!saved && delivered && keep === unavailable) {
      const options = `contextSessionState: () => 'finalised', keepsPurchase: ${keep}`;
      for (const cut of ['INSERT ON kit_slot_retirements', 'UPDATE ON kit_job_owners', 'DELETE ON peer_jobs', 'INSERT ON kit_terminal_closures']) {
        stopOrder(w.db.name, time, options, `db.function('stop_process', die);
          db.exec("CREATE TEMP TRIGGER stop AFTER ${cut} BEGIN SELECT stop_process(); END");
          transaction(() => retireSlotsWithin(now())); throw new Error('cut missing');`);
        w = restart();
        assert.deepEqual(places(), [false, 1]);
        assert.deepEqual(w.rows(), [1, 1, 0]);
      }
      stopOrder(w.db.name, time, options, 'transaction(() => retireSlotsWithin(now()))');
      session = null;
      w = restart();
      assert.deepEqual(places(), [true, 0]);
      session = 'finalised';
    } else w.transaction(() => w.retireSlotsWithin(time));
    w = restart();
    // As in phase 0, a completed payment ends a closed ordinary order. A two-sided one keeps its places until delivery.
    // A marked order whose closure was never seen keeps them too.
    const expected = delivered || (!marked && !twoSided) ? [true, 0] : [false, 1];
    assert.deepEqual(places(), expected);
    if (delivered && !marked) {
      const retained = keep === unavailable || keep();
      assert.deepEqual(w.rows(), [Number(retained), 0, Number(saved && retained)]);
    }
    if (marked && !delivered) {
      await checkRetiredPayment(w, orderPayload, PATHS.payments, TX, 1);
    } else if (w.rows()[0] === 0) {
      await assert.rejects(w.submit(PATHS.payments), { code: 'PROFILE-JOB-HELD', status: 503 });
    } else {
      const repeated = await w.submit(PATHS.payments);
      assert.equal(repeated.state, 'completed');
      assert.deepEqual(repeated.outcome, { status: 200, text: PATHS.payments });
    }
    assert.equal(w.answersDb.prepare('SELECT COUNT(*) n FROM answers WHERE path = ?').get(PATHS.payments).n, 1);
    assert.deepEqual(places(), expected);
    const next = w.submit(PATHS.proposals, { jobId: OTHER_JOB, buyer: OTHER.claim });
    // The next purchase sees an ordinary order's closure and takes the place that its completed payment gives back.
    if (delivered || !twoSided) assert.equal((await next).state, 'new');
    else await assert.rejects(next, { code: 'peer_job_capacity' });
    if (marked && !delivered) {
      await keepSellerRecords(w.db.name, JOB);
      session = 'finalised';
      w = restart();
      assert.equal(w.store.sessionTerminal(JOB), true);
      w = restart();
      const repeated = await w.submit(PATHS.payments);
      assert.equal(repeated.state, 'completed');
      assert.deepEqual(repeated.outcome, { status: 200, text: PATHS.payments });
      assert.deepEqual(places(), [true, 0]);
      assert.equal(w.answersDb.prepare('SELECT COUNT(*) n FROM answers WHERE path = ?').get(PATHS.payments).n, 1);
    }
  }
});

test('full capacity protects unfinished orders through a competing purchase and startup', async t => {
  for (const [label, reader, delivered, openDelivery, twoSided] of [
    ['paid', payment], ['open delivery', payment, false, true], ['two-sided paid', payment, false, false, true],
    ['two-sided open delivery', payment, false, true, true], ['unknown', () => ({})], ['missing', null],
    ['unavailable', () => { throw new Error('unavailable'); }], ['partial', () => ({ paid: false })],
    ['unpaid', unpaid], ['delivered', payment, true],
  ]) {
    let time = NOW, inspect, answersDb, order;
    const open = openStore(t, { now: () => time, maxJobs: 1, maxContextRecords: 1, readPaymentState: reader,
      contextSessionState: ({ jobId }) => time === NOW || jobId !== JOB ? null : delivered ? 'finalised' : 'settle-failed',
      retainsOrder: id => id === JOB && order !== null,
      retainsCommitmentWork: id => id === JOB && order?.unpaid !== true,
      holdsPayment: id => id === JOB && order?.unpaid !== true,
      wireOperationView: target => inspect(target) });
    const reopen = () => {
      answersDb?.close();
      const w = open();
      answersDb = openAnswers(w.db.name);
      order = recordedOrder(w.db.name);
      inspect = operationReader(answersDb, JOB, PATHS.payments, openDelivery && PATHS.bundleRequest, wireOperationBinding(orderPayload), order?.deliveredTx);
      const submit = orderDriver({ ...w, answersDb, createReservationCoordinator, wireOperationId, wireOperationBinding, paths: PATHS,
        base: orderPayload, now: () => time, saved: savedOf(), tx: TX, inspect });
      return { ...w, answersDb, submit, ...sellerStoreInternals(w.store) };
    };
    t.after(() => answersDb?.close());
    let w = reopen();
    await w.submit(PATHS.proposals);
    if (twoSided) admitBuyer(w.db);
    w.db.exec('UPDATE kit_job_holds SET context = 1');
    if (reader === payment) await w.submit(PATHS.payments);
    time += 7200000;
    const next = () => w.submit(PATHS.proposals, { jobId: OTHER_JOB, buyer: OTHER.claim });
    const released = (reader === payment && !twoSided) || reader === unpaid;
    if (delivered || reader === unpaid) {
      await keepSellerRecords(w.db.name, delivered ? JOB : null);
      w = reopen();
    }
    if (released) await next();
    else await assert.rejects(next(), { code: 'peer_job_capacity' }, label);
    w = reopen();
    w.transaction(() => w.retireSlotsWithin(time));
    w = reopen();
    assert.equal(w.store.jobSlotReleased(JOB), released, label);
    assert.equal(w.admissionCounts().contextRecords, Number(!released), label);
    assert.equal(w.db.prepare('SELECT closed FROM kit_job_owners WHERE job = ?').get(JOB).closed, Number(released), label);
    assert.equal(w.read().jobSaved, !released, label);
    if (!released) await assert.rejects(next(), { code: 'peer_job_capacity' }, label);
    if (reader !== payment || delivered) continue;
    if (!twoSided) {
      // Phase 0 starts no delivery on a closed order. The request names modules, so without its saved profile the replay stays refused.
      assert.equal(w.db.prepare('SELECT COUNT(*) n FROM kit_purchase_profiles WHERE job = ?').get(JOB).n, 0);
      await assert.rejects(w.submit(PATHS.payments), { code: 'PROFILE-JOB-HELD', status: 503 });
      await assert.rejects(w.submit(PATHS.bundleRequest), { code: 'context_session_terminal', status: 409 });
      continue;
    }
    assert.equal((await w.submit(PATHS.payments)).state, 'completed');
    assert.equal((await w.submit(PATHS.bundleRequest)).state, openDelivery ? 'recover' : 'new');
    w = reopen();
    assert.equal((await w.submit(PATHS.bundleRequest)).state, 'completed');
    assert.deepEqual(w.answersDb.prepare('SELECT path FROM answers ORDER BY rowid').all().map(row => row.path), [PATHS.proposals, PATHS.payments, PATHS.bundleRequest]);
    assert.equal((await w.submit(PATHS.bundleCountersignature)).state, 'new');
    w = reopen();
    const last = await w.submit(PATHS.bundleCountersignature);
    assert.equal(last.state, 'completed');
    assert.deepEqual(last.outcome, { status: 200, text: PATHS.bundleCountersignature });
    assert.equal(w.answersDb.prepare('SELECT COUNT(*) n FROM answers WHERE path = ?').get(PATHS.bundleCountersignature).n, 1);
  }
});

test('a marked two-sided purchase admits its own payment recovery and delivery across process stops', async t => {
  for (const [slot, closed, peer, reader] of [[1, 1, true, payment], [1, 0, true, null], [0, 1, true, () => ({})], [1, 1, false, payment]]) {
    let time = NOW, inspect, answersDb, order;
    const open = openStore(t, { now: () => time, maxJobs: 1, maxContextRecords: 1,
      readPaymentState: reader && (() => order?.deliveredTx ? payment() : reader()),
      contextSessionState: ({ jobId }) => time === NOW || jobId !== JOB ? null : 'settle-failed', wireOperationView: target => inspect(target) });
    const restart = () => {
      answersDb?.close();
      const w = open();
      answersDb = openAnswers(w.db.name);
      order = recordedOrder(w.db.name);
      inspect = operationReader(answersDb, JOB, PATHS.payments, null, wireOperationBinding(orderPayload), order?.deliveredTx, true);
      const submit = orderDriver({ ...w, answersDb, createReservationCoordinator, wireOperationId, wireOperationBinding, paths: PATHS,
        base: orderPayload, now: () => time, saved: savedOf(), tx: TX, inspect });
      return { ...w, answersDb, submit, ...sellerStoreInternals(w.store) };
    };
    t.after(() => answersDb?.close());
    let w = restart();
    const path = w.db.name;
    const payload = { ...orderPayload, path: PATHS.payments, nonce: 'B'.repeat(32), expiresAt: time + 30000 };
    await w.store.reservationAccounting.reserveAccounted({ payload, operationId: wireOperationId(payload), route: payload.path,
      keepProfile: FIXTURE_PROFILE, savedRequest: savedOf(), paymentTx: TX, checked: { body: { txHash: TX }, reserve: async () => ({ state: 'new' }) } });
    admitBuyer(w.db);
    w.transaction(() => {
      w.db.exec('UPDATE kit_job_holds SET context = 1');
      if (slot) w.db.prepare('INSERT INTO kit_slot_retirements VALUES (?, 1, 1, NULL)').run(JOB);
      if (closed) w.db.exec('UPDATE kit_job_owners SET closed = 1');
      if (!peer) w.db.exec('DELETE FROM peer_jobs');
    });
    time += 7200000;
    w = restart();
    w.transaction(() => w.retireSlotsWithin(time));
    assert.equal(w.store.jobSlotReleased(JOB), false);
    assert.equal(w.admissionCounts().contextRecords, 1);
    await assert.rejects(w.submit(PATHS.proposals, { jobId: OTHER_JOB, buyer: OTHER.claim }), { code: 'peer_job_capacity' });
    await assert.rejects(w.submit(PATHS.proposals), { code: 'context_session_terminal' });
    await assert.rejects(w.submit(PATHS.payments, {}, 'd'.repeat(64)), { code: 'context_job_closed' });
    await assert.rejects(w.submit(PATHS.bundleRequest, { buyer: OTHER.claim }), { code: 'peer_job_conflict' });
    await assert.rejects(w.submit(PATHS.bundleRequest, { agreementHash: 'a'.repeat(64) }), { code: 'peer_job_conflict' });
    const stop = (route, cut) => {
      const source = `
        import { mkdirSync } from 'node:fs';
        import { dirname, join } from 'node:path';
        import Database from ${JSON.stringify(BETTER_SQLITE3_URL)};
        import { createSellerTransportStore } from "${new URL('./helpers/bound-transport-store.mjs', import.meta.url)}";
        import { sellerStoreInternals } from "${new URL('../src/dacs/seller-transport-auth.mjs', import.meta.url)}";
        import { createReservationCoordinator } from "${new URL('../src/dacs/seller-reservation-accounting.mjs', import.meta.url)}";
        import { DACS_SELLER_HTTP_PATHS as paths, wireOperationBinding, wireOperationId } from '@kynesyslabs/dacs/wire';
        const base = ${JSON.stringify(orderPayload)}, now = () => ${time};
        const answersFileOf = ${answersFileOf};
        const answersDb = (${openAnswers})(${JSON.stringify(path)});
        const store = createSellerTransportStore({ path: ${JSON.stringify(path)}, now, maxJobs: 1, maxContextRecords: 1,
          contextSessionState: () => 'settle-failed', readPaymentState: ${payment}, wireOperationView: target => inspect(target) });
        const { db } = sellerStoreInternals(store);
        const inspect = (${operationReader})(answersDb, base.jobId, paths.payments, null, wireOperationBinding(base), undefined, true);
        const die = () => process.kill(process.pid, 'SIGKILL');
        db.function('stop_process', die);
        answersDb.function('stop_process', die);
        if (${Boolean(cut)}) (${cut === 'INSERT ON answers' ? 'answersDb' : 'db'}).exec("CREATE TEMP TRIGGER stop AFTER ${cut} BEGIN SELECT stop_process(); END");
        const submit = (${orderDriver})({ store, db, answersDb, createReservationCoordinator, wireOperationId, wireOperationBinding, paths, base, now, tx: "${TX}", inspect });
        ${route === PATHS.payments && !cut
          ? `const assert = (await import('node:assert/strict')).default;
             await (${checkRetiredPayment})({ store, db, answersDb, submit }, base, paths.payments, "${TX}", 1);`
          : `await submit("${route}");`}
        die();`;
      const child = spawnSync(process.execPath, ['--import', privateProfile, '--input-type=module', '-e', source]);
      assert.equal(child.signal, 'SIGKILL', child.stderr.toString());
      w = restart();
      assert.equal(w.store.jobSlotReleased(JOB), false);
      assert.deepEqual(w.read().saved, savedOf());
    };
    for (const route of [PATHS.payments, PATHS.bundleRequest, PATHS.bundleCountersignature]) {
      if (slot && closed && peer) {
        for (const cut of ['INSERT ON kit_reservations', 'INSERT ON answers', 'UPDATE ON kit_reservations', '']) stop(route, cut);
      } else assert.equal((await w.submit(route)).state, route === PATHS.payments ? 'recover' : 'new');
      w = restart();
      if (route === PATHS.payments) {
        if (slot) await checkRetiredPayment(w, orderPayload, route, TX, 1);
        else await assert.rejects(w.submit(route), { code: 'context_job_closed', status: 409 });
        assert.equal(w.store.jobSlotReleased(JOB), false);
      } else assert.equal((await w.submit(route)).state, 'completed');
    }
    assert.deepEqual(w.answersDb.prepare('SELECT path, tx FROM answers ORDER BY rowid').all().map(row => [row.path, row.tx]), [[PATHS.payments, TX], [PATHS.bundleRequest, TX], [PATHS.bundleCountersignature, TX]]);
    assert.equal(w.db.prepare('SELECT COUNT(*) n FROM kit_payment_transactions').get().n, 1);
    assert.deepEqual(w.rows(), [1, Number(peer), 1]);
    await keepSellerRecords(path, JOB);
    w = restart();
    assert.equal(w.store.sessionTerminal(JOB), true);
    w = restart();
    assert.equal((await w.submit(PATHS.payments)).state, 'completed');
    assert.equal(w.db.prepare('SELECT COUNT(*) n FROM kit_payment_transactions').get().n, 1);
  }
});

for (const twoSided of [false, true]) test(twoSided
  ? 'peer and context candidates retain uncertain purchases and search past them for proof'
  : 'retiring only an ordinary context leaves its peer job in place', t => {
  const jobs = ['00', '01', '10', '11'].map(suffix => JOB.slice(0, -2) + suffix);
  const { store, db } = openStore(t, { maxJobs: twoSided ? 4 : 5, maxContextRecords: 2, contextSessionState: () => 'settle-failed',
    ...noSellerWork(jobs[1], jobs[3]),
    wireOperationView: () => ({ state: 'none' }), readPaymentState: id => id.endsWith('1') ? unpaid() : payment() })();
  const { transaction, retireSlotsWithin, keepPurchaseProfileWithin, admissionCounts } = sellerStoreInternals(store);
  db.exec('CREATE TABLE peer_context_admissions(job PRIMARY KEY, buyer, seller, listing_pin, effect, admitted_at)');
  transaction(() => {
    for (const [i, job] of jobs.entries()) {
      const profile = twoSided ? FIXTURE_PROFILE : ORDINARY_PROFILE;
      keepPurchaseProfileWithin(job, profile, NOW, savedOf(request(profile, job)), twoSided ? buyerAdmission.admitted(job, BUYER, NOW) : null);
      db.prepare('INSERT INTO peer_jobs VALUES (?, ?)').run(job, canonicalize({ ...orderPayload, jobId: job, buyer: BUYER, seller: SELLER, profile }));
      if (i < 2) continue;
      db.prepare('INSERT INTO peer_context_admissions VALUES (?, ?, ?, ?, ?, ?)').run(job, BUYER, SELLER, canonicalize(PIN), job, NOW - 7200000);
      db.prepare("INSERT INTO peer_effects VALUES (?, ?, 'complete', 200, NULL)").run(job, BUYER);
      db.prepare('INSERT INTO peer_effect_jobs VALUES (?, ?)').run(job, job);
    }
    retireSlotsWithin(NOW, undefined, { capacity: true });
  });
  const peers = db.prepare('SELECT job FROM peer_jobs ORDER BY job').all().map(row => row.job);
  if (!twoSided) {
    assert.deepEqual(peers, jobs);
    assert.equal(admissionCounts().contextRecords, 1);
    assert.equal(db.prepare('SELECT job FROM kit_slot_retirements WHERE context_retired = 1').get().job, jobs[3]);
    return;
  }
  assert.deepEqual(peers, [jobs[0], jobs[2]]);
  assert.equal(admissionCounts().contextRecords, 1);
  assert.equal(db.prepare('SELECT job FROM kit_slot_retirements WHERE context_retired = 1').get().job, jobs[3]);
  transaction(() => retireSlotsWithin(NOW));
  assert.equal(admissionCounts().contextRecords, 1);
  assert.deepEqual(db.prepare('SELECT job FROM peer_jobs ORDER BY job').all().map(row => row.job), [jobs[0], jobs[2]]);
});

for (const twoSided of [false, true]) test(twoSided
  ? 'an unfinished purchase keeps its allocation and accepts delivery through the coordinator'
  : 'an ordinary purchase returns its unspent allocation on a direct release', async t => {
  let state = null;
  let delivery = { state: 'pending' };
  const open = openStore(t, { contextSessionState: () => state, readPaymentState: payment,
    wireOperationView: ({ path }) => path === PATHS.payments ? delivery : { state: 'none' } });
  const { store } = open();
  const { transaction, keepPurchaseProfileWithin } = sellerStoreInternals(store);
  const payload = { version: '1', kind: 'request', method: 'POST', path: PATHS.proposals, jobId: JOB, buyer: BUYER, seller: SELLER, listingPin: PIN,
    agreementHash: TX, nonce: 'A'.repeat(32), profile: twoSided ? FIXTURE_PROFILE : ORDINARY_PROFILE, bodyHash: sha256Hex('{}'), expiresAt: NOW + 30000 };
  transaction(() => {
    if (twoSided) keepPurchaseProfileWithin(JOB, payload.profile, NOW, savedOf(payload), buyerAdmission.admitted(JOB, BUYER, NOW));
    store.boundCapacity.allocateWithin(payload);
  });
  const submit = (host, path, nonce) => {
    const request = { ...payload, path, nonce: nonce.repeat(32) };
    const coordinator = createReservationCoordinator({ capacity: host.boundCapacity, accounting: host.reservationAccounting, inspectOperation: () => ({ state: 'none' }) });
    return coordinator.reserveCoordinated({ payload: request, route: path, operationId: wireOperationId(request), retainedWork: true,
      keepProfile: payload.profile, savedRequest: savedOf(request), checked: { reserve: async () => ({ state: 'new' }) } });
  };
  await submit(store, PATHS.proposals, 'A');
  state = 'settle-failed';
  const live = store.boundCapacity.capacityReport().allocations[0];
  if (!twoSided) {
    transaction(() => assert.equal(store.boundCapacity.releaseAllWithin({ allocationId: live.allocationId, allocationRev: live.rev }), 67));
    assert.equal(store.boundCapacity.capacityReport().allocations[0].state, 'released');
    return;
  }
  transaction(() => assert.equal(store.boundCapacity.releaseAllWithin({ allocationId: live.allocationId, allocationRev: live.rev }), 0));
  store.boundCapacity.releaseTerminalAllocations();
  const restarted = open().store;
  assert.equal(restarted.boundCapacity.capacityReport().allocations[0].state, 'live');
  await assert.rejects(submit(restarted, PATHS.proposals, 'B'), { code: 'context_session_terminal' });
  assert.equal((await submit(restarted, PATHS.bundleRequest, 'C')).state, 'new');
  assert.equal((await submit(restarted, PATHS.bundleCountersignature, 'D')).state, 'new');
  state = 'finalised';
  restarted.boundCapacity.releaseTerminalAllocations();
  assert.equal(restarted.boundCapacity.capacityReport().allocations[0].state, 'live');
  delivery = { state: 'completed', delivered: true };
  restarted.boundCapacity.releaseTerminalAllocations();
  assert.equal(restarted.boundCapacity.capacityReport().allocations[0].state, 'released');
  await assert.rejects(submit(restarted, PATHS.bundleRequest, 'E'), { code: 'context_session_terminal' });
});

test('an ordinary completed payment releases the only place before delivery to its buyer', async (t) => {
  let time = NOW;
  let delivery;
  const { store, rows } = openStore(t, { now: () => time, maxJobs: 1, readPaymentState: payment,
    wireOperationView: ({ jobId, path }) => jobId === JOB && path === PATHS.payments
      ? { state: 'completed', ...delivery } : { state: path === PATHS.proposals ? 'completed' : 'none' },
    contextSessionState: ({ jobId }) => time > NOW && jobId === JOB ? (time > NOW + 7200000 ? 'finalised' : 'settle-failed') : null })();
  const reserve = (jobId, buyer, nonce = 'A'.repeat(32)) => {
    const payload = { version: '1', kind: 'request', method: 'POST', path: PATHS.proposals, jobId, buyer, seller: SELLER, listingPin: PIN, agreementHash: TX,
      nonce, profile: FIXTURE_PROFILE, bodyHash: sha256Hex('{}'), expiresAt: time + 30000 };
    return store.reservationAccounting.reserveAccounted({ payload, operationId: wireOperationId(payload), route: payload.path,
      keepProfile: FIXTURE_PROFILE, savedRequest: savedOf(payload), checked: { reserve: async () => ({ state: 'new' }) } });
  };
  await reserve(JOB, BUYER);
  time += 7200000;
  const { transaction, retireSlotsWithin } = sellerStoreInternals(store);
  transaction(() => retireSlotsWithin(time));
  assert.equal(store.jobSlotReleased(JOB), true);
  assert.equal((await reserve(OTHER_JOB, OTHER.claim)).state, 'new');
  assert.deepEqual(rows(), [1, 1, 1]);
  time++;
  assert.equal(store.jobSlotReleased(JOB), true);
  delivery = { delivered: true };
  await reserve(OTHER_JOB, OTHER.claim, 'B'.repeat(32));
  assert.equal(store.jobSlotReleased(JOB), true);
  assert.deepEqual(rows(), [1, 1, 1]);
});

test('startup leaves an ordinary paid job outside the saved request gate', t => {
  const { store } = openStore(t, { readPaymentState: payment })();
  const { transaction, keepPurchaseProfileWithin, countProfileHolds } = sellerStoreInternals(store);
  transaction(() => keepPurchaseProfileWithin(JOB, ORDINARY_PROFILE, NOW));
  assert.equal(countProfileHolds({ durableSessions: () => [{ jobId: JOB }] }, { verify: assert.fail }, SELLER, inputOf(FIXTURE_PROFILE).local), 0);
});

test('startup checks every open paid or unclear job against the gate without changing any row', async (t) => {
  const gate = createProfileGate(policy(FIXTURE_PROFILE)), { local } = inputOf(FIXTURE_PROFILE);
  const jobs = Array.from({ length: 8 }, (_, i) => JOB.slice(0, -1) + i);
  const [finished, paid, unclear, empty, old, known, damaged, sessionOnly] = jobs;
  const storeOptions = { ...noSellerWork(empty), contextSessionState: ({ jobId }) => jobId === finished ? 'finalised' : null,
    wireOperationView: ({ jobId, path }) => jobId === finished && path === PATHS.payments
      ? { state: 'completed', delivered: true } : { state: 'none' },
    readPaymentState: id => id === unclear ? {} : id === empty ? unpaid() : payment() };
  const { store } = openStore(t, storeOptions)();
  const { db, transaction, keepPurchaseProfileWithin, countProfileHolds } = sellerStoreInternals(store);
  transaction(() => {
    for (const id of jobs.slice(0, -1)) {
      db.prepare('INSERT INTO kit_job_owners (job, buyer, seller, pin) VALUES (?, ?, ?, ?)').run(id, BUYER, SELLER, '{}');
      const copy = [old, known, damaged].includes(id) ? savedOf(request(id === old ? ORDINARY_PROFILE : FIXTURE_PROFILE, id)) : null;
      keepPurchaseProfileWithin(id, FIXTURE_PROFILE, NOW, copy, copy && buyerAdmission.admitted(id, BUYER, NOW));
    }
    db.prepare('UPDATE kit_saved_requests SET hash = ? WHERE job = ?').run(TX, damaged);
  });
  const agent = { durableSessions: () => [{ jobId: sessionOnly }, { jobId: paid }] };
  const before = db.prepare('SELECT total_changes() n').get().n;
  assert.equal(countProfileHolds(agent, gate, SELLER, local), 5, 'paid, unclear, no modules, damaged and session only');
  assert.equal(db.prepare('SELECT total_changes() n').get().n, before);
  assert.equal(store.readSavedRequest(unclear).saved, null);
  assert.equal(countProfileHolds({}, gate, SELLER, local), 4);
});

test('only an explicit proof of an unsigned commitment can clear retained work', async (t) => {
  const { store } = openStore(t)();
  const { readProfileFacts } = sellerStoreInternals(store);
  for (const proven of [false, undefined, 1, true]) {
    const facts = await readProfileFacts(JOB, { ...NOTHING_KEPT, retainsCommitmentWork: () => true, provenUnsignedCommitment: async () => ({ proven }) });
    assert.deepEqual(facts.payment.started, proven === true ? null : { jobId: JOB });
    const direct = await readProfileFacts(JOB, { ...NOTHING_KEPT, retainsCommitmentWork: () => true, commitmentProvenUnsigned: async () => proven });
    assert.deepEqual(direct.payment.started, proven === true ? null : { jobId: JOB });
  }
});

test('process death at each purchase and retirement write leaves a complete restart state', (t) => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-atomic-')));
  chmodSync(directory, 0o700);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'transport.sqlite');
  openAnswers(path).close();
  const stop = (create, table) => {
    const source = `
      import Database from ${JSON.stringify(BETTER_SQLITE3_URL)};
      import { createSellerTransportStore } from "${new URL('./helpers/bound-transport-store.mjs', import.meta.url)}";
      import { sellerStoreInternals } from "${new URL('../src/dacs/seller-transport-auth.mjs', import.meta.url)}";
      const job = "${JOB}", saved = ${JSON.stringify(savedOf())};
      saved.bytes = Uint8Array.from(Object.values(saved.bytes));
      const journal = new Database(${JSON.stringify(answersFileOf(path))}, { readonly: true });
      const store = createSellerTransportStore({ path: ${JSON.stringify(path)}, contextSessionState: () => 'settle-failed',
        retainsCommitmentWork: () => false, holdsPayment: () => false,
        wireOperationView: (${operationReader})(journal), readPaymentState: () => ({ started: false, paid: false }) });
      const { db, transaction, keepPurchaseProfileWithin, retireSlotsWithin } = sellerStoreInternals(store);
      const die = () => process.kill(process.pid, 'SIGKILL');
      db.function('stop_process', die);
      if (${Boolean(table)}) db.exec("CREATE TEMP TRIGGER stop AFTER ${create ? 'INSERT' : 'DELETE'} ON ${table} BEGIN SELECT stop_process(); END");
      transaction(() => {
        if (!${create}) return retireSlotsWithin(${NOW});
        db.prepare("INSERT INTO kit_job_holds VALUES (?, ?, ?, ?, 1)").run(job, "${BUYER}", "${SELLER}", '{}');
        keepPurchaseProfileWithin(job, ${JSON.stringify(FIXTURE_PROFILE)}, ${NOW}, saved, ${JSON.stringify(admissionOf())});
        db.prepare("INSERT INTO peer_jobs VALUES (?, ?)").run(job, '{}');
      });
      if (${Boolean(table)}) throw new Error('the expected write did not reach its crash trigger');
      die();`;
    const child = spawnSync(process.execPath, ['--import', privateProfile, '--input-type=module', '-e', source]);
    assert.equal(child.signal, 'SIGKILL', child.stderr.toString());
    const store = createSellerTransportStore({ path });
    try {
      const expected = table ? !create : create;
      const { db } = sellerStoreInternals(store);
      for (const name of tables) assert.equal(db.prepare('SELECT COUNT(*) n FROM ' + name).get().n, Number(expected));
      assert.deepEqual(store.readSavedRequest(JOB), { jobSaved: expected, saved: expected ? savedOf() : null, admission: expected ? admissionOf() : null });
    } finally { store.close(); }
  };
  const tables = ['kit_purchase_profiles', 'kit_saved_requests', 'peer_jobs'];
  for (const create of [true, false]) for (const table of [...tables, null]) stop(create, table);
});

test('two commitment callers recheck the same saved facts inside the write transaction', async (t) => {
  const { store, db, createJob } = openStore(t)();
  createJob(savedOf(), admissionOf());
  const path = join(db.name, '..', 'seller-state.sqlite');
  const connections = [new Database(path), new Database(path)];
  t.after(() => connections.forEach(connection => connection.close()));
  connections[0].exec('CREATE TABLE commitments (job TEXT)');
  const started = connection => connection.prepare('SELECT job FROM commitments WHERE job = ?').get(JOB) ? { jobId: JOB } : null;
  const snapshot = await Promise.all(connections.map(connection => readSellerProfileFacts({ jobId: JOB, readSavedRequest: store.readSavedRequest,
    readPayment: () => ({ started: started(connection), proof: null }) })));
  assert.deepEqual(snapshot.map(facts => facts.payment), [UNPAID, UNPAID]);
  const results = connections.map((connection, i) => connection.transaction(() => {
    const facts = { ...snapshot[i], payment: { started: started(connection), proof: null } };
    const decision = checkPreCommitmentGate({ facts, profileGate: GATE_1, input: commitmentInput() });
    if (decision.ok) connection.prepare('INSERT INTO commitments VALUES (?)').run(JOB);
    return decision.ok || decision.code;
  }).immediate());
  assert.deepEqual(results, [true, 'PROFILE-NO-NEW-PURCHASE']);
  assert.equal(connections[1].prepare('SELECT COUNT(*) n FROM commitments').get().n, 1);
});

test('own-list refusals from the real host keep their code, status, message and log', async (t) => {
  const logs = [], stop = new AbortController();
  t.after(() => stop.abort());
  let real;
  const w = await contextWireWorld(t, { wireOptions, storeOptions: {
    readPaymentState: unpaid,
    buyerAdmission: { expected: (...args) => real.buyerAdmission.expected(...args), admitted: (...args) => real.buyerAdmission.admitted(...args) },
  } });
  const { db } = w.internals, context = {}, directory = mkdtempSync(join(tmpdir(), 'TEST-host-list-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  bindSellerProvider(context, { chain: { genesisHash: 'a'.repeat(64) }, chosen: [], readIdentity: async () => ({}), nodeSource: {},
    recordProof: { finalResultFrom: 'not-active' }, provider: { bindCounterparty() {} } });
  const host = wireTwoSidedHost({ context, db, store: w.store, dataDirectory: directory, seller: w.seller.claim, listing: {}, profile: {},
    admission: () => ({ admissionRecord: () => null, credentialRead: () => null }), agent: {},
    stopped: () => false, signal: stop.signal, now: () => w.state.time, track: () => {}, log: line => logs.push(line) }, {
    createSellerDirectedVet: ports => ports, createSellerReplies: () => ({ counterparty: {}, handler: () => {} }),
    createUnpaidReservation: () => ({ facts: () => ({}) }), createCheckEnd: () => () => {}, createSellerVetRowState: () => () => 'unknown',
    recoverSellerVetAtStartup: async () => ({ finished: Promise.resolve([]) }), signing: { shardSize: 4, commitLock: true, widePoolFrom: null },
    stored: async () => false, trustFrom: () => ({}), provePayment: async () => ({ state: 'not-checked' }),
    requiredStanding: () => 'current', catchUp: async () => {},
  });
  real = host;
  const ownList = createOwnListStore({ db }), buyer = w.buyer.claim;
  const wrongPin = canonicalize({ base: DACS_STANDARD_PIN, revision: 'other-rev', modules: PHASE1_MODULE_VERSIONS });
  const check = async (expectedStatus, expectedCode, expectedLog) => {
    logs.length = 0;
    const answer = await w.post(await w.sign());
    assert.deepEqual([answer.status, answer.body.error, answer.body.message, answer.signature], [expectedStatus, expectedCode, expectedCode, undefined]);
    assert.deepEqual(logs, [expectedLog]);
    assert.deepEqual([w.rows().length, w.counts.holds.length, w.store.readSavedRequest(CONTEXT_JOB).jobSaved], [0, 0, false]);
  };
  await check(403, 'buyer_access_closed', 'ADMISSION-NOT-LISTED');
  ownList.add(buyer, NOW);
  db.prepare('UPDATE own_list SET pin = ? WHERE party = ?').run(wrongPin, buyer);
  await check(403, 'buyer_access_closed', 'ADMISSION-OTHER-VERSION');
  const ownPin = canonicalize({ base: DACS_STANDARD_PIN, revision: PHASE1_PROFILE_REVISION, modules: PHASE1_MODULE_VERSIONS });
  db.prepare('UPDATE own_list SET pin = ? WHERE party = ?').run(ownPin, buyer);
  db.prepare('INSERT INTO own_list (party, pin, added_at) VALUES (?, ?, ?)').run(buyer + '?v=1', ownPin, NOW);
  await check(503, PROFILE_JOB_HELD, 'ADMISSION-LISTED-TWICE');
  db.exec('DROP TABLE own_list');
  await check(503, PROFILE_JOB_HELD, 'ADMISSION-LIST-UNREADABLE');
  db.exec('CREATE TABLE own_list (party TEXT NOT NULL PRIMARY KEY, pin TEXT NOT NULL, added_at INTEGER NOT NULL)');
  ownList.add(buyer, NOW);
  assert.equal((await w.post(await w.startContext())).status, 200);
});

test('malformed payment reader answers stay open and malformed admission pins stay held', async (t) => {
  let paymentState = { started: false, paid: false };
  const seller = noSellerWork(JOB);
  let answered = false;
  const { store, db, createJob } = openStore(t, { ...seller, holdsPayment: job => answered ? seller.holdsPayment(job) : undefined,
    readPaymentState: () => paymentState, wireOperationView: () => ({ state: 'none' }) })();
  createJob(savedOf(), admissionOf());
  const internals = sellerStoreInternals(store);
  assert.equal(internals.paymentMayBeOpen(JOB), true, 'a missing seller answer keeps the payment open');
  assert.equal(internals.finishedOrUnpaid(JOB), false);
  answered = true;
  assert.equal(internals.paymentMayBeOpen(JOB), false);
  const getterState = {};
  Object.defineProperty(getterState, 'started', { enumerable: true, get: () => true });
  Object.defineProperty(getterState, 'paid', { enumerable: true, value: false });
  const hidden = { paid: false };
  Object.defineProperty(hidden, 'started', { enumerable: false, value: false });
  for (const bad of [{}, { started: 'false', paid: false }, { started: false, paid: false, extra: true }, getterState, hidden]) {
    paymentState = bad;
    assert.equal(internals.paymentMayBeOpen(JOB), true);
    assert.equal(internals.finishedOrUnpaid(JOB), false);
  }
  assert.ok(db.prepare('SELECT 1 FROM peer_jobs WHERE job = ?').get(JOB));

  const validPin = admissionOf().pin;
  let pin = validPin;
  const w = await contextWireWorld(t, { wireOptions, storeOptions: {
    readPaymentState: unpaid,
    buyerAdmission: {
      expected: (jobId, party) => ({ ok: true, value: { jobId, role: 'buyer', party, pin } }),
      admitted: (jobId, party, admittedAt) => ({ ok: true, value: { jobId, role: 'buyer', party, pin, admittedAt } }),
    },
  } });
  for (const bad of ['pin', {}, { ...validPin, extra: 1 }, { ...validPin, base: 'bad' }, { ...validPin, modules: { ...validPin.modules, CORE: 'bad' } }]) {
    pin = bad;
    const answer = await w.post(await w.sign());
    assert.deepEqual([answer.status, answer.body.error, answer.signature], [503, PROFILE_JOB_HELD, undefined]);
    assert.equal(w.store.readSavedRequest(CONTEXT_JOB).jobSaved, false);
  }
});

test('a profileless peer_jobs row stays visible and held', async (t) => {
  const { store, db } = openStore(t)();
  const payload = { version: '1', kind: 'request', method: 'POST', path: PATHS.proposals, jobId: JOB, buyer: BUYER,
    seller: SELLER, listingPin: PIN, agreementHash: TX, nonce: 'A'.repeat(32), profile: FIXTURE_PROFILE,
    bodyHash: 'b'.repeat(64), expiresAt: NOW + 30000 };
  db.prepare('INSERT INTO peer_jobs VALUES (?, ?)').run(JOB, canonicalize({ jobId: JOB, buyer: BUYER, seller: SELLER, listingPin: PIN, agreementHash: TX }));
  db.prepare('INSERT INTO kit_job_owners (job, buyer, seller, pin, agreement_hash) VALUES (?, ?, ?, ?, ?)').run(JOB, BUYER, SELLER, canonicalize(PIN), TX);
  const request = { payload, route: payload.path, operationId: wireOperationId(payload), keepProfile: FIXTURE_PROFILE, checked: { reserve: async () => ({ state: 'new' }) } };
  await assert.rejects(store.reservationAccounting.reserveAccounted(request), { code: PROFILE_JOB_HELD, status: 503 });
  const statePayload = { ...payload, path: PATHS.state, nonce: 'B'.repeat(32) };
  await assert.rejects(store.reservationAccounting.reserveAccounted({ ...request, route: PATHS.state, payload: statePayload, operationId: wireOperationId(statePayload) }), { code: PROFILE_JOB_HELD, status: 503 });
});

async function initSellerState(root) {
  const { createSellerDurableState } = await import('../src/dacs/seller-durable-state.mjs');
  const { seller } = await import('./helpers/protocol-fixture.mjs');
  const dir = join(root, 'seller');
  mkdirSync(dir, { mode: 0o700 });
  const durable = await createSellerDurableState({ dir, integritySigner: { claim: seller.claim, sign: seller.signBytes }, listingPin: PIN });
  durable.retainContext({ seller: seller.claim, listingPin: PIN });
  durable.close();
}


test('ordinary completed payment releases a finalised job despite changed, throwing or absent live state', async (t) => {
  const closedState = ['final', 'ised'].join('');
  const failedState = ['settle', 'failed'].join('-');
  const paidOpt = `readPaymentState: () => (${JSON.stringify(payment())})`;
  const otherProposal = `await submit(paths.proposals, { jobId: ${JSON.stringify(OTHER_JOB)}, buyer: ${JSON.stringify(OTHER.claim)} })`;
  const expectRelease = (dbPath, time, readerOpts, expectedRows, answersPath) => {
    stopOrder(dbPath, time, readerOpts, `
      const { admissionCounts } = sellerStoreInternals(store);
      const count = table => db.prepare('SELECT COUNT(*) AS n FROM ' + table).get().n;
      const snap = () => [count('kit_slot_retirements'), count('kit_purchase_profiles'), count('peer_jobs')];
      const alreadyRetired = ${expectedRows[1] === 1};
      if (store.jobSlotReleased(base.jobId) !== alreadyRetired) throw new Error('unexpected job slot before retirement');
      if (admissionCounts().contextRecords !== Number(!alreadyRetired)) throw new Error('unexpected context count before retirement');
      transaction(() => retireSlotsWithin(now()));
      if (JSON.stringify(snap()) !== ${JSON.stringify(JSON.stringify(expectedRows))}) throw new Error('rows changed: ' + JSON.stringify(snap()));
      if (!store.jobSlotReleased(base.jobId) || admissionCounts().contextRecords !== 0) throw new Error('ordinary order still counted');
      ${otherProposal};`, answersPath);
  };

  for (const mode of ['unretired', 'retained']) for (const throws of [false, true]) {
    const time = NOW + 7200000;
    const directory = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-closure-hold-')));
    chmodSync(directory, 0o700);
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    mkdirSync(join(directory, 'transport'), { mode: 0o700 });
    await initSellerState(directory);
    const dbPath = join(directory, 'transport', 'transport.sqlite');
    const answersPath = join(directory, 'answers.sqlite');
    const setupOpts = mode === 'unretired'
      ? `${paidOpt}, contextSessionState: () => null`
      : `readPaymentState: null, keepsPurchase: () => { throw new Error('unavailable'); }, contextSessionState: () => null`;
    const closeOpts = mode === 'unretired'
      ? `${paidOpt}, contextSessionState: () => ${JSON.stringify(closedState)}`
      : `readPaymentState: null, keepsPurchase: () => { throw new Error('unavailable'); }, contextSessionState: () => ${JSON.stringify(closedState)}`;
    stopOrder(dbPath, NOW, setupOpts, `
      await submit(paths.proposals);
      await submit(paths.payments);
      db.exec('UPDATE kit_job_holds SET context = 1');`, answersPath);
    await keepSellerRecords(dbPath, JOB);
    if (mode === 'unretired') {
      stopOrder(dbPath, time, closeOpts, `sellerStoreInternals(store).sessionState({ jobId: base.jobId });`, answersPath);
    } else {
      stopOrder(dbPath, time, closeOpts, `transaction(() => retireSlotsWithin(now()));`, answersPath);
    }
    const baseOpts = mode === 'unretired' ? paidOpt : 'readPaymentState: null';
    const expectedRows = mode === 'unretired' ? [1, 0, 0] : [1, 1, 0];
    // Only this job's session ended another way or can't be read: the competing order's own session is open.
    if (!throws) expectRelease(dbPath, time, `${baseOpts}, contextSessionState: ({ jobId }) => jobId === base.jobId ? ${JSON.stringify(failedState)} : null`, expectedRows, answersPath);
    else expectRelease(dbPath, time, `${baseOpts}, contextSessionState: ({ jobId }) => { if (jobId === base.jobId) throw new Error('unavailable'); return null; }`, expectedRows, answersPath);
    stopOrder(dbPath, time, `${baseOpts}, contextSessionState: () => null`, `
      const { admissionCounts } = sellerStoreInternals(store);
      transaction(() => retireSlotsWithin(now()));
      if (store.jobSlotReleased(base.jobId) !== true) throw new Error('expected job slot released on null');
      if (admissionCounts().contextRecords !== 0) throw new Error('expected contextRecords === 0 on null');
      if (db.prepare('SELECT COUNT(*) AS n FROM kit_slot_retirements').get().n !== 1) throw new Error('expected retirement marker');`, answersPath);
  }
});

test('finalised closure written after an unpaid retirement keeps both places free with no reads across restart', async (t) => {
  const closedState = ['final', 'ised'].join('');
  const failedState = ['settle', 'failed'].join('-');
  const time = NOW + 7200000;
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-closure-unpaid-')));
  chmodSync(directory, 0o700);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'transport'), { mode: 0o700 });
  await initSellerState(directory);
  const dbPath = join(directory, 'transport', 'transport.sqlite');
  const answersPath = join(directory, 'answers.sqlite');
  const unpaidOpt = `readPaymentState: () => (${JSON.stringify(unpaid())})`;
  stopOrder(dbPath, NOW, `${unpaidOpt}, contextSessionState: () => null`, `
    await submit(paths.proposals);
    db.exec('UPDATE kit_job_holds SET context = 1');`, answersPath);
  await keepSellerRecords(dbPath);
  // Retirement precedes the closure flush in the same transaction.
  stopOrder(dbPath, time, `${unpaidOpt}, contextSessionState: () => ${JSON.stringify(closedState)}`, `
    transaction(() => {
      retireSlotsWithin(now());
      if (db.prepare('SELECT COUNT(*) AS n FROM kit_slot_retirements').get().n !== 1) throw new Error('expected unpaid retirement');
      if (db.prepare('SELECT closed FROM kit_job_owners WHERE job = ?').get(base.jobId).closed !== 1) throw new Error('expected closed owner');
      if (db.prepare('SELECT COUNT(*) AS n FROM kit_terminal_closures').get().n !== 0) throw new Error('expected no closure yet');
    });
    if (db.prepare('SELECT state FROM kit_terminal_closures WHERE jobId = ?').get(base.jobId)?.state !== ${JSON.stringify(closedState)}) throw new Error('expected saved closure');`, answersPath);
  for (const [label, readerBody, expectedProven] of [
    ['null', '() => null', true],
    ['failed', `() => ${JSON.stringify(failedState)}`, false],
    ['throw', "() => { throw new Error('unavailable'); }", false],
  ]) {
    const probePath = join(directory, 'transport', `probe-${label}.sqlite`);
    const probeAnswers = join(directory, `probe-${label}-answers.sqlite`);
    copyFileSync(dbPath, probePath);
    copyFileSync(answersPath, probeAnswers);
    stopOrder(probePath, time, `${unpaidOpt}, contextSessionState: ({ jobId }) => { globalThis.__reads = (globalThis.__reads ?? 0) + 1; return jobId === base.jobId ? (${readerBody})() : null; }`, `
      globalThis.__reads = 0;
      const { admissionCounts, finishedOrUnpaid } = sellerStoreInternals(store);
      const count = table => db.prepare('SELECT COUNT(*) AS n FROM ' + table).get().n;
      const snap = () => [count('kit_slot_retirements'), count('kit_terminal_closures'), count('kit_purchase_profiles'), count('kit_saved_requests'), count('peer_jobs')];
      const before = snap();
      if (store.jobSlotReleased(base.jobId) !== true) throw new Error('${label}: expected slot released');
      if (admissionCounts().contextRecords !== 0) throw new Error('${label}: expected 0 contextRecords');
      if (store.purchaseProfile(base.jobId) !== null) throw new Error('${label}: expected no profile');
      if (globalThis.__reads !== 0) throw new Error('${label}: expected 0 reads, got ' + globalThis.__reads);
      if (transaction(() => finishedOrUnpaid(base.jobId)) !== ${expectedProven}) throw new Error('${label}: unexpected finishedOrUnpaid');
      transaction(() => retireSlotsWithin(now()));
      if (JSON.stringify(snap()) !== JSON.stringify(before)) throw new Error('${label}: rows changed');
      const next = await submit(paths.proposals, { jobId: ${JSON.stringify(OTHER_JOB)}, buyer: ${JSON.stringify(OTHER.claim)} });
      if (next.state !== 'new') throw new Error('${label}: expected new competing proposal');`, probeAnswers);
  }
});

test('seller-start refuses a standalone transport store with an unkept profile and no seller state', async (t) => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-closure-refused-')));
  chmodSync(directory, 0o700);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, 'transport'), { mode: 0o700 });
  const dbPath = join(directory, 'transport', 'transport.sqlite');
  const answersPath = join(directory, 'answers.sqlite');
  stopOrder(dbPath, NOW, `readPaymentState: () => (${JSON.stringify(payment())}), contextSessionState: () => null`, `
    await submit(paths.proposals);
    await submit(paths.payments);`, answersPath);
  assert.throws(() => checkSellerStart(directory, [], { path: dbPath, now: () => NOW }), { code: 'previous_purchase_open' });
  assert.throws(() => checkSellerStart(directory, ['OTHER-REVISION'], { path: dbPath, now: () => NOW }), { code: 'previous_purchase_open' });
});
test('a kept profile without seller state passes start check but stays held with nothing signed or sent', async (t) => {
  const open = openStore(t), { store, db } = open();
  const { transaction, keepPurchaseProfileWithin } = sellerStoreInternals(store);
  transaction(() => {
    keepPurchaseProfileWithin(JOB, FIXTURE_PROFILE, NOW, null, null);
    db.prepare('INSERT INTO peer_jobs VALUES (?, ?)').run(JOB, canonicalize({ jobId: JOB, buyer: BUYER, seller: SELLER, listingPin: PIN, agreementHash: TX }));
    db.prepare('INSERT INTO kit_job_owners (job, buyer, seller, pin, agreement_hash) VALUES (?, ?, ?, ?, ?)').run(JOB, BUYER, SELLER, canonicalize(PIN), TX);
  });
  const path = db.name, root = dirname(dirname(path));
  assert.doesNotThrow(() => checkSellerStart(root, [FIXTURE_PROFILE.revision], { path, now: () => NOW }));
  assert.throws(() => checkSellerStart(root, [], { path, now: () => NOW }), { code: 'previous_purchase_open' });
  const tp1Profile = { ...FIXTURE_PROFILE, revision: 'TP-1' };
  db.prepare('UPDATE kit_purchase_profiles SET profile = ? WHERE job = ?').run(canonicalize(tp1Profile), JOB);
  assert.throws(() => checkSellerStart(root, ['TP-1', FIXTURE_PROFILE.revision], { path, now: () => NOW }), { code: 'previous_purchase_open' });
  db.prepare('UPDATE kit_purchase_profiles SET profile = ? WHERE job = ?').run(canonicalize(FIXTURE_PROFILE), JOB);

  // The paid order itself, with both passed Vet records, is made by the whole two-sided purchase.
  const { afterHandout } = await import('../../../test/kit-client/whole-purchase-case.mjs');
  await afterHandout(t, 'lost-seller-state');
});
