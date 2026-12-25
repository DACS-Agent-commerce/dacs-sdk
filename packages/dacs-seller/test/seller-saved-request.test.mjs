// The seller's saved copy of a job's opening request, the payment records read beside it, and what the profile gate answers from both.
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { DACS_STANDARD_PIN, canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { PHASE1_MODULE_VERSIONS, capture } from '@kynesyslabs/dacs/ingress/v1';
import {
  MAX_SAVED_REQUEST_BYTES, PROFILE_JOB_HELD, PROFILE_JOB_HELD_MESSAGE, SAVED_REQUEST_TABLE, checkPreCommitmentGate, extractOpeningRequest,
  formatProfileJobHeldAnswer, heldJobRefusal, readSavedRequestFromDb, readSellerPaymentRecords, readSellerProfileFacts, refuseHeldJob,
  savedRequestFor, validateSavedRequest,
} from '../src/dacs/seller-saved-request.mjs';
import { sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import { createSellerTransportStore } from './helpers/bound-transport-store.mjs';
import { FIXTURE_PROFILE } from './helpers/wire-authority-fixture.mjs';

// The gate with a policy of the test's own: the shipped policy declares no profile yet, so it admits no purchase.
const { createProfileGate } = await import('../../../dist/ingress/v1/profile/gate.js');

const JOB = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const OTHER_JOB = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const BUYER = `did:demos:agent:${'1'.repeat(64)}`;
const SELLER = `did:demos:agent:${'2'.repeat(64)}`;
const NOW = 1_790_000_000_000;
const TX = 'e'.repeat(64);
const SETTLEMENT = `demos:${TX}`;
const SIGNATURE = 'A'.repeat(86);
const DIGEST_1 = 'c'.repeat(64);
const DIGEST_2 = 'd'.repeat(64);

const profile = (revision, modules = {}) => ({ id: 'dacs-testnet-tp1', revision, base: DACS_STANDARD_PIN, chainIdentity: 'a'.repeat(64), pinVersion: 'pin-v1',
  modules: { ...PHASE1_MODULE_VERSIONS, ...modules } });
const P1 = profile('R1');
const P2 = profile('R2', { CORE: '0.4' });
const policy = (own, kept = []) => ({ active: { id: own.id, revision: own.revision, base: own.base, modules: own.modules }, declared: [own], kept,
  earlierRevisions: ['TP-1'], refusedChainIdentities: [] });
const GATE_1 = createProfileGate(policy(P1));
const GATE_2 = createProfileGate(policy(P2, [P1]));
const GATE_2_ALONE = createProfileGate(policy(P2));

const request = (own = P1, jobId = JOB) => ({ jobId, buyer: BUYER, seller: SELLER, profile: own });
const headerOf = (payload, signature = SIGNATURE) => Buffer.from(JSON.stringify({ payload, signature })).toString('base64url');
const savedOf = (payload = request(), digest = DIGEST_1) => savedRequestFor(digest, { payload, delegation: null }, headerOf(payload));
const admissionOf = (jobId = JOB, own = P1) => ({ jobId, role: 'buyer', party: BUYER, pin: { base: own.base, revision: own.revision, modules: own.modules }, admittedAt: NOW });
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

// The seller's real transport store on a private file, with the table of the copies unless `table` is false.
function openStore(t) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-saved-request-')));
  chmodSync(directory, 0o700);
  let store;
  t.after(() => { store?.close(); rmSync(directory, { recursive: true, force: true }); });
  const open = ({ table = true } = {}) => {
    store?.close();
    store = createSellerTransportStore({ path: join(directory, 'transport.sqlite'), now: () => NOW });
    const { db, transaction, keepPurchaseProfileWithin } = sellerStoreInternals(store);
    if (table) db.exec(SAVED_REQUEST_TABLE);
    const count = (name) => db.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get().n;
    const createJob = (saved, admission, stop = () => {}) => transaction(() => {
      keepPurchaseProfileWithin(JOB, FIXTURE_PROFILE);
      db.prepare('INSERT INTO peer_jobs VALUES (?, ?)').run(JOB, '{}');
      if (saved !== null) insertCopy(db, saved, admission);
      stop();
    });
    return { db, createJob, rows: () => ['kit_purchase_profiles', 'peer_jobs', 'kit_saved_requests'].map(count), read: (jobId = JOB) => readSavedRequestFromDb(db, transaction, jobId) };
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

test('an update of the program between the request and the delivery finishes the paid job under its own profile', async (t) => {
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

  const { seen, gate } = counting(GATE_2);
  assert.deepEqual(checkPreCommitmentGate({ facts: await factsOf(NOTHING_KEPT), profileGate: gate, input }), { ok: false, code: 'PROFILE-JOB-POLICY-CHANGED' });
  assert.deepEqual(checkPreCommitmentGate({ facts: paid, profileGate: gate, input }), { ok: false, code: 'PROFILE-NO-NEW-PURCHASE' });
  assert.equal(seen.commitments, 0);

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
    { ...saved, bytes: empty, hash: sha256Hex(empty) }, { ...saved, hash: saved.hash.toUpperCase() }, { ...saved, policyDigest: undefined }, { ...saved, policyDigest: 'c'.repeat(63) }]) {
    assert.throws(() => validateSavedRequest(wrong), { code: 'saved_request_invalid', status: 500 });
  }
});

test('a file without the table opens and keeps its jobs, and a clean-up that knows only the other tables leaves the copy', (t) => {
  const open = openStore(t);
  open({ table: false }).createJob(null);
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
  // The list of diagnostic words doesn't hold this one yet, so the diagnostic carries the general word with the job.
  const diagnostic = { code: 'seller_diagnostic_unknown', jobId: JOB };
  const answer = formatProfileJobHeldAnswer(JOB);
  assert.deepEqual(answer, { status: 503, body: { error: 'PROFILE-JOB-HELD', message: PROFILE_JOB_HELD_MESSAGE }, diagnostic });

  const lines = [], refusal = heldJobRefusal(JOB, (line) => lines.push(line));
  assert.deepEqual({ code: refusal.code, status: refusal.status, message: refusal.message }, { code: PROFILE_JOB_HELD, status: 503, message: PROFILE_JOB_HELD_MESSAGE });
  assert.deepEqual(lines, [`seller-profile-gate: ${JSON.stringify(diagnostic)}`]);
  assert.equal(heldJobRefusal(JOB, () => { throw new Error('TEST-log'); }).code, PROFILE_JOB_HELD, 'a log that fails changes nothing');
  heldJobRefusal('TEST text of the other side\n', (line) => lines.push(line));
  assert.equal(lines[1], 'seller-profile-gate: {"code":"seller_diagnostic_unknown"}');
});
