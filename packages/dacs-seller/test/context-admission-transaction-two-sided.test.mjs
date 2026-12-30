// P09ba: K1's admission transaction start (D2-D5), the fenced completion (D7/D8a-c), C1's CAS and the
// counter union. P09bb: compensation C2-C4, the outcome classifier, durable release, the sweep and the admission record.
// Policy, wire reservation, wire completion, outcome inspection and sink evidence are doubles; P12b1 reruns the D5 cases on
// the real journal. The null-end fence case uses the real wire journal and so needs a root-owned `/`.
import test from 'node:test';
import Database from 'better-sqlite3';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
// The stored PROFILE below includes the private module tuple. Use the same
// build on both sides of a restart, with all startup checks still installed.
await import('../../../test/wire/privateProfile.mjs');
const { canonicalize, compositeVerificationAddress, generateCanonicalJobId, identityBundleHash } = await import('@kynesyslabs/dacs');
const { DACS_SELLER_HTTP_PATHS, TESTNET_PROFILE_TP1, TP1_APPROVED_IDENTITY_RECORD, TP1_BASE_REVISION, TP1_PROFILE_ID, TP1_PROFILE_REVISION, inspectWireOperation, openWireRequestJournal,
  completeWireEffect, wireOperationBinding, wireOperationId } = await import('@kynesyslabs/dacs/wire');
const { journalStore, reserveEffect } = await import('../../../dist/wire/journal.js');
const { SELLER_PROFILE, SESSION_CHALLENGE_LIFETIME_MS } = await import('../src/dacs/session-admission.mjs');
const { createSellerContextAdmission, parsePolicyLedger, releaseSellerContextHolds } = await import('../src/devnet-demo/operator-approval.mjs');
const { createContextAttempt } = await import('../src/dacs/seller-context-attempt.mjs');
const { SellerTransportError } = await import('../src/dacs/seller-transport-auth.mjs');
import { heldNodeOptions } from './helpers/kit-guard-fixture-register.mjs';

const T0 = Date.UTC(2026, 9, 27, 12), HOUR = 3600000, POLICY_MS = 10000;
const hash = text => createHash('sha256').update(String(text)).digest('hex');
const job = index => generateCanonicalJobId({ timestamp: T0, entropy: Buffer.alloc(10, index) });
const claim = seed => {
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, seed)]), format: 'der', type: 'pkcs8' });
  return 'did:demos:agent:' + createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
};
const BUYER = claim(1), SELLER = claim(2), OTHER = claim(4), EQUIVALENT_BUYER = `${BUYER}?jurisdiction=GB`;
const PIN = { listingId: 'tp1-vector-listing', version: 1, contentHash: hash('contracts-vector-listing') };
const PROFILE = Object.freeze({ modules: TESTNET_PROFILE_TP1.tuple, recordWrites: 'before-agreement/v1', id: TP1_PROFILE_ID, revision: TP1_PROFILE_REVISION, base: TP1_BASE_REVISION,
  chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, pinVersion: TP1_APPROVED_IDENTITY_RECORD.pinVersion });
const outcome = { status: 200, text: ' {"disposition":"present","fixture":true} ' };
// What the sink answers for a context: the scope the row names, and each party's Vet record reference.
const SCOPE = { agreement: 'context-scope-vector' };
const vetRef = tag => ({ vetRecordRef: { anchor: { kind: 'storage-program', locator: `vet-${tag}` }, contentHash: hash(tag) } });
const presented = (jobId, input = {}, scope = SCOPE) => ({ status: 200, text: JSON.stringify({ disposition: 'present', value: { scope, input: { jobId, buyer: vetRef('buyer'), seller: vetRef('seller'), ...input } } }) });
// The agent stores a Vet non-pass as a 200 context answer (transportOutcome does not count that code as a rejection).
const nonPass = { status: 200, text: JSON.stringify({ disposition: 'rejected', reason: 'buyer Vet decision: fail', code: 'party_vet_non_pass', errorClass: 'permanent' }) };
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};
const flush = () => new Promise(resolve => setImmediate(resolve));
let createContextAdmissionTransaction, createPurchaseCapacity, admissionTransactionInternals, admissionRecordReader, sellerStoreInternals, createSellerTransportStore, importFailure;
try {
  ({ createContextAdmissionTransaction, admissionTransactionInternals, admissionRecordReader } = await import('../src/dacs/seller-admission-transaction.mjs'));
  ({ createPurchaseCapacity } = await import('../src/dacs/seller-purchase-capacity.mjs'));
  ({ createSellerTransportStore, sellerStoreInternals } = await import('../src/dacs/seller-transport-auth.mjs'));
  if (typeof sellerStoreInternals !== 'function') throw new Error('sellerStoreInternals is not exported');
} catch (error) { importFailure = error; }

const PURCHASE_STEPS = new Set([DACS_SELLER_HTTP_PATHS.proposals, DACS_SELLER_HTTP_PATHS.commitments, DACS_SELLER_HTTP_PATHS.commitmentSignature, DACS_SELLER_HTTP_PATHS.payments]);
const noPurchaseSteps = ({ path }) => PURCHASE_STEPS.has(path) ? { state: 'none' } : null;

// A store, a policy double and a wire double on one clock. `reopen()` is a restart: the old handle closes
// and the durable rows are all that remains. `cut(at, when)` fails the next commit for which `when()` holds,
// before it or just after it.
function world(t, config = {}) {
  assert.ifError(importFailure);
  const directory = mkdtempSync(join(tmpdir(), 'TEST-context-admission-'));
  const path = join(directory, 'transport.sqlite'), holds = new Set();
  const calls = { validation: 0, reserve: 0, release: 0, effective: 0, wire: 0, vet: 0, complete: [], evidence: [] };
  const control = { clock: T0, ready: true, stopped: false, beforeReserve: null, releaseFault: null, generation: 0, reserved: [], evidence: null, inspect: null, killed: false, unavailable: null };
  const options = { maxContextRecords: 20, contextStartLimits: { maxStartsPerHour: 12, maxStartsPerBuyerPerHour: 5 }, readPaymentState: () => ({ started: false, paid: false }), ...config };
  const defaultPolicy = {
    async reserve(request) { calls.reserve++; control.reserved.push(request); holds.add(request.hold); return control.beforeReserve ? control.beforeReserve() : null; },
    async release({ hold }) {
      calls.release++; if (control.unavailable) throw control.unavailable;
      if (holds.delete(hold)) calls.effective++;
      if (control.releaseFault) throw control.releaseFault;
    },
  };
  const wire = { ends: new Map(), latest: -1 };
  const sameEnd = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const doubleCompleteWire = (effect, answer) => {
    if (effect.attempt !== wire.latest) throw Object.assign(new Error('superseded'), { code: 'seller_effect_superseded' });
    if (wire.ends.has(effect.attempt) && !sameEnd(wire.ends.get(effect.attempt), answer)) throw Object.assign(new Error('conflict'), { code: 'seller_effect_conflict' });
    calls.complete.push({ effect, outcome: answer }); wire.ends.set(effect.attempt, answer);
  };
  // The default evidence is no intent at both retained presenter addresses; the default inspection sees an outcome the wire double holds.
  const evidenceOf = (record, kind) => [record.vetAddresses.buyer, record.vetAddresses.seller].map(address => ({ address, kind }));
  const publishedView = jobId => {
    const outcomes = [...wire.ends.values()].filter(end => end !== null);
    return outcomes.length === 0 ? { state: 'none' } : { state: 'completed', binding: row(jobId).contextBinding, outcome: outcomes.at(-1) };
  };
  let store, admission, internals, capacity;
  function reopen() {
    if (!control.killed) store?.close();
    control.killed = false;
    // No order here gets past its proposal, so the records its seller would keep show no commitment and no payment.
    // The host's journal says the same of the four purchase steps: none has stored an answer.
    store = createSellerTransportStore({ path, generation: `test-generation-${++control.generation}`, now: () => control.clock, ready: () => control.ready,
      readPaymentState: options.readPaymentState, retainsCommitmentWork: () => false, holdsPayment: () => false, retainsOrder: () => true,
      maxContextRecords: options.maxContextRecords, maxJobs: options.maxJobs, contextRecords: options.contextRecords, contextSessionState: options.contextSessionState, wireOperationView: 'wireOperationView' in options ? options.wireOperationView : noPurchaseSteps, contextStartLimits: options.contextStartLimits });
    internals = sellerStoreInternals(store);
    capacity = createPurchaseCapacity({ store, now: () => control.clock, maxRecords: options.maxRecords ?? 10000, sessionState: internals.sessionState });
    admission = createContextAdmissionTransaction({ store, policy: options.policy ?? defaultPolicy, capacity,
      effectEvidence: async record => { calls.evidence.push(record.vetAddresses); return control.evidence ? control.evidence(record) : evidenceOf(record, 'no-intent'); },
      inspectContextOutcome: jobId => (control.inspect ? control.inspect(jobId) : publishedView(jobId)), completeWire: options.completeWire ?? doubleCompleteWire,
      now: () => control.clock, ready: () => options.ready?.() ?? control.ready, stopped: () => control.stopped, deadlines: { policyMs: POLICY_MS } });
  }
  reopen();
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  function prepare(index = 0x11, buyer = BUYER, { presenter = buyer, issued = null } = {}) {
    const jobId = job(index), challengeScopeHash = hash('challenge-scope');
    const { sessionNonce: nonce } = issued ?? store.challenges.issue({ jobId, buyer }, challengeScopeHash);
    const bundle = { presentedBy: presenter, sessionNonce: nonce, presentation: { proof: 'TEST-fixture' } };
    const attempt = { nonce, jobId, buyer, challengeScopeHash, presentationHash: hash(canonicalize(bundle)), path: 'context' };
    const result = store.challenges.attempt(attempt); assert.equal(result.kind, 'validate'); calls.validation++;
    // The ledger stores only the canonical bytes of the presentation the row was attempted with, under that bundle's identity hash.
    const bundleHash = identityBundleHash(bundle);
    const accepted = { buyerBundleText: canonicalize(bundle), buyerBundleHash: bundleHash, admission: {
      disposition: 'admitted', jobId, buyer: presenter, buyerBundleHash: bundleHash, listingPin: PIN,
      participants: [{ role: 'buyer', claim: presenter, ...SELLER_PROFILE }, { role: 'seller', claim: SELLER, ...SELLER_PROFILE }] },
      firstAdmission: { challengeExpiresAt: control.clock + 600000, generatedAt: control.clock, checkedAt: control.clock } };
    const input = { jobId, buyer, seller: SELLER, listingPin: PIN, contextScopeHash: hash(canonicalize(SCOPE)), nonce, presentationHash: attempt.presentationHash,
      owner: result.owner, accepted, sellerBundlePresentedBy: SELLER, delegationExpiresAt: control.clock + HOUR, purchaseProfile: PROFILE };
    return { input, attempt };
  }
  // The journal's first attempt is 0; every later one is a recovery.
  async function reserveWire() {
    calls.wire++; const attempt = ++wire.latest;
    return Object.freeze({ state: attempt === 0 ? 'new' : 'recover', operationId: hash('wire-operation'), attempt, leaseUntil: control.clock + 300000 });
  }
  // A start of the earlier admission table, which counts beside the K1 rows (SA-5).
  function legacyStart(index, buyer = BUYER, at = T0) {
    internals.db.exec('CREATE TABLE IF NOT EXISTS peer_context_admissions (job TEXT PRIMARY KEY, buyer TEXT, seller TEXT, listing_pin TEXT, scope_hash TEXT, effect TEXT, admitted_at INTEGER)');
    internals.db.prepare('INSERT INTO peer_context_admissions VALUES (?, ?, ?, ?, ?, ?, ?)').run(job(index), buyer, SELLER, JSON.stringify(PIN), hash('scope'), hash('old-effect' + index), at);
  }
  const row = jobId => {
    const found = internals.db.prepare('SELECT record FROM kit_context_admissions WHERE jobId = ?').get(jobId);
    return found ? JSON.parse(found.record) : null;
  };
  // C1 as P09bb's `compensate` will make it: the exact revision's CAS to compensating.
  const compensating = jobId => {
    const was = row(jobId), next = { ...was, state: 'compensating', rev: was.rev + 1, compensation: { rev: was.rev + 1, proof: null, evidence: null, cause: null } };
    internals.db.prepare('UPDATE kit_context_admissions SET state = ?, rev = ?, record = ? WHERE jobId = ? AND rev = ?').run(next.state, next.rev, JSON.stringify(next), jobId, was.rev);
  };
  function cut(at, when) {
    const db = internals.db, exec = db.exec.bind(db); let armed = true;
    db.exec = sql => {
      if (armed && sql === 'COMMIT' && when()) { armed = false; if (at === 'after-commit') exec(sql); throw new Error('cut-' + at); }
      return exec(sql);
    };
  }
  // A process kill at the next commit for which `when()` holds, just after it or just before it: the handle closes and nothing else is written.
  function kill(when, at = 'after-commit') {
    const db = internals.db, exec = db.exec.bind(db);
    db.exec = sql => {
      if (sql === 'COMMIT' && when()) { if (at === 'after-commit') exec(sql); control.killed = true; db.close(); throw new Error('killed'); }
      return exec(sql);
    };
  }
  return { directory, holds, calls, wire, control, options, prepare, reserveWire, legacyStart, row, compensating, cut, kill, reopen, wireEnds: wire.ends, evidenceOf,
    get store() { return store; }, get admission() { return admission; }, get capacity() { return capacity; }, get internals() { return internals; }, get db() { return internals.db; },
    get policy() { return options.policy ?? defaultPolicy; }, changes: () => internals.db.prepare('SELECT total_changes() AS n').get().n };
}
// The live-begin registry is closure-private (the sweep of P09bb reads it from inside the module); the shipped module hands the same reader
// of one transaction instance to this package's tests through `admissionTransactionInternals`, and not through the transaction's API.
const owned = (w, jobId, rev) => admissionTransactionInternals(w.admission).ownedIntent(jobId, rev);
// A policy whose `reserve` for a gated job waits on that job's barrier (and answers its value, default a granted hold).
function gatedPolicy(w) {
  const gates = new Map();
  w.options.policy = { reserve: async request => { w.calls.reserve++; const gate = gates.get(request.jobId); if (gate) { gate.entered.resolve(); return gate.barrier.promise; } return null; },
    release: async () => { w.calls.release++; } };
  return jobId => { const gate = { entered: deferred(), barrier: deferred() }; gates.set(jobId, gate); return gate; };
}
const reject = (promise, code, status) => assert.rejects(promise, { code, ...(status ? { status } : {}) });

async function running(w, p) { await w.admission.begin(p.input); return w.admission.reserveContext(p.input.jobId, w.reserveWire); }
const openHolds = path => parsePolicyLedger(readFileSync(path, 'utf8')).rows.filter(entry => entry.contextHold && !entry.released).length;

const attachAcceptance = (t, w) => {
  const path = join(w.directory, 'test-acceptance.sqlite');
  w.db.prepare('ATTACH DATABASE ? AS test_acc').run(path);
  w.db.exec('CREATE TABLE test_acc.test_acceptance (jobId TEXT PRIMARY KEY)');
  const readCount = () => {
    const side = new Database(path, { readonly: true });
    try { return side.prepare('SELECT COUNT(*) AS n FROM test_acceptance').get().n; } finally { side.close(); }
  };
  return readCount;
};

test('admission-D4-atomic-hook-cuts', async t => {
  // The purchase allocation is the first hook: it exists, with the exact parties, when the next hook runs, and rolls back with it.
  const order = [], refused = world(t), p = refused.prepare(), db = refused.db;
  const refusedCount = attachAcceptance(t, refused);
  refused.admission.addAcceptanceHook(input => {
    const held = refused.capacity.allocationWithin(input.jobId);
    order.push('first'); assert.deepEqual({ buyer: held.buyer, seller: held.seller, listingPin: held.listingPin }, { buyer: BUYER, seller: SELLER, listingPin: PIN });
    db.prepare('INSERT INTO test_acc.test_acceptance VALUES (?)').run(input.jobId);
  });
  refused.admission.addAcceptanceHook(() => { order.push('second'); throw Object.assign(new Error('hook-full'), { code: 'peer_store_capacity', status: 503 }); });
  await reject(refused.admission.begin(p.input), 'peer_store_capacity', 503);
  assert.deepEqual(order, ['first', 'second']); assert.equal(refused.internals.transaction(() => refused.capacity.allocationWithin(p.input.jobId)), null); assert.equal(refusedCount(), 0);
  await drained(refused, p.input.jobId); refused.reopen(); assert.equal(refused.row(p.input.jobId).state, 'aborted'); assert.equal(refused.row(p.input.jobId).admittedAt, null);
  assert.equal(refused.store.challenges.retained(p.input.nonce).state, 'failed'); assert.equal(refused.holds.size, 0); assert.equal(refused.calls.effective, 1);
  assert.equal(refused.internals.admissionCounts().starts, 0);
  for (const at of ['before-commit', 'after-commit']) {
    const w = world(t), q = w.prepare(), count = attachAcceptance(t, w);
    let hookTime;
    w.admission.addAcceptanceHook(input => {
      hookTime = input.accepted.admittedAt;
      w.db.prepare('INSERT INTO test_acc.test_acceptance VALUES (?)').run(input.jobId);
    });
    w.cut(at, () => w.row(q.input.jobId)?.state === 'admitted');
    await assert.rejects(w.admission.begin(q.input), Error); w.reopen();
    assert.equal(hookTime, T0);
    const committed = at === 'after-commit';
    assert.equal(w.store.challenges.retained(q.input.nonce).state, committed ? 'accepted' : 'failed');
    assert.equal(w.row(q.input.jobId).admittedAt, committed ? T0 : null);
    assert.equal(count(), Number(committed));
    assert.equal(w.internals.admissionCounts().starts, Number(committed)); assert.equal(w.calls.reserve, 1);
  }
});

test('admission-capability-identity', async t => {
  const w = world(t), p = w.prepare(); const a = await running(w, p);
  assert.deepEqual(Object.keys(w.admission).sort(), ['addAcceptanceHook', 'admissionRecord', 'begin', 'cleanupPending', 'compensate', 'fitsNewPurchase', 'jobEffectMutex', 'keepVetOperation', 'readinessCleanupPending', 'reserveContext', 'runningCheck', 'sweep', 'vetOperation']);
  assert.ok(Object.isFrozen(a)); assert.ok(Object.isFrozen(w.admission));
  const b = await w.admission.reserveContext(p.input.jobId, w.reserveWire), copied = a.complete;
  await reject(copied(outcome), 'context_admission_closed', 409);
  await assert.rejects(a.complete(outcome, { effect: b.effect }), TypeError);
  assert.equal(w.admission.runningCheck(p.input.jobId, b.attempt, b.rev), true); assert.equal(w.wireEnds.size, 0); assert.equal(w.calls.release, 0);
});

// ---- P09bb: compensation C2-C4, the outcome classifier, durable release, the sweep and the admission record ----
const drained = (w, jobId) => w.admission.jobEffectMutex(jobId).run(() => {});
const sweepTwice = async (w, startup = false) => { await w.admission.sweep({ startup }); await w.admission.sweep({ startup: false }); };
const restart = async w => { w.reopen(); await sweepTwice(w, true); };
const DIRECT_LIFETIME_MS = 300_000;

test('an accepted admission keeps its owner and allocation until nonpayment is proven', async t => {
  let facts;
  const w = world(t, { readPaymentState: () => facts }), p = w.prepare();
  p.input.delegationExpiresAt = null;
  await w.admission.begin(p.input);
  const held = w.capacity.capacityReport().allotted;
  w.control.clock += 7200000;
  for (facts of [undefined, { paid: true, started: true }, { paid: false }]) {
    w.reopen();
    await w.admission.sweep({ startup: true });
    assert.equal(w.row(p.input.jobId).state, 'compensating');
    assert.equal(ownerRow(w, p.input.jobId).closed, 0);
    assert.equal(w.capacity.capacityReport().allotted, held);
    assert.equal(w.calls.release, 0);
  }
  facts = { started: false, paid: false };
  await w.admission.sweep({ startup: true });
  assert.equal(ownerRow(w, p.input.jobId).closed, 1);
  assert.equal(w.calls.release, 1);
});

const failedWith = (w, p, code) => assert.equal(w.store.challenges.retained(p.input.nonce).failure.code, code);
// A row that is running whose context outcome is durable in the wire but not yet settled: the cut falls between D7 and D8a.
async function crashAfterPublish(w, p, answer) {
  const capability = await running(w, p);
  w.cut('before-commit', () => w.row(p.input.jobId).state === 'settled');
  await assert.rejects(capability.complete(answer), /cut-before-commit/);
  assert.equal(w.row(p.input.jobId).state, 'running');
  return capability;
}
const COMPLETED_CLASSES = [['success', jobId => presented(jobId)], ['vet-non-pass', () => nonPass], ['other', () => ({ status: 200, text: '{"disposition":"indeterminate"}' })],
  ['other', jobId => ({ ...presented(jobId), status: 503 })]];
const ENVELOPE = JSON.stringify({ error: 'party_vet_non_pass', message: 'buyer Vet decision: fail' });
const presentedWith = (jobId, extra, inValue = false) => {
  const { value, ...rest } = JSON.parse(presented(jobId).text);
  return { status: 200, text: JSON.stringify(inValue ? { ...rest, value: { ...value, ...extra } } : { ...rest, value, ...extra }) };
};
const OTHER_OUTCOMES = [
  ['a present answer for another scope', jobId => presented(jobId, {}, { agreement: 'another' })],
  ['a present answer for another job', () => presented(job(0x99))],
  ['a present answer without the buyer record', jobId => presented(jobId, { buyer: {} })],
  ['a present answer without the seller record', jobId => presented(jobId, { seller: { vetRecordRef: null } })],
  ['a present answer whose two references are empty objects', jobId => presented(jobId, { buyer: { vetRecordRef: {} }, seller: { vetRecordRef: {} } })],
  ['a present answer whose buyer reference is empty', jobId => presented(jobId, { buyer: { vetRecordRef: {} } })],
  ['a present answer whose references lack an anchor', jobId => presented(jobId, { buyer: { vetRecordRef: { contentHash: hash('buyer') } }, seller: { vetRecordRef: { contentHash: hash('seller') } } })],
  ['a present answer whose seller reference has an unknown anchor kind', jobId => presented(jobId, { seller: { vetRecordRef: { anchor: { kind: 'elsewhere', locator: 'x' }, contentHash: hash('seller') } } })],
  ['a present answer whose buyer reference has a malformed content hash', jobId => presented(jobId, { buyer: { vetRecordRef: { anchor: { kind: 'https', locator: 'x' }, contentHash: 'not-a-hash' } } })],
  ['a present answer whose seller reference carries an extra key', jobId => presented(jobId, { seller: { vetRecordRef: { ...vetRef('seller').vetRecordRef, extra: true } } })],
  ['a present answer whose buyer reference names a malformed signer', jobId => presented(jobId, { buyer: { vetRecordRef: { ...vetRef('buyer').vetRecordRef, signer: 'not-a-claim' } } })],
  ['an absent answer', () => ({ status: 200, text: '{"disposition":"absent"}' })],
  ['a rejection that is not a Vet non-pass', () => ({ status: 409, text: '{"disposition":"rejected","code":"other_refusal"}' })],
  ['text that is not JSON', () => ({ status: 200, text: 'not json' })],
  ['a JSON array', () => ({ status: 200, text: '[]' })],
  ['a JSON scalar', () => ({ status: 200, text: '7' })],
  ['JSON null', () => ({ status: 200, text: 'null' })],
  // The buyer reads a stored response by its status first: a valid body at another status is not the answer the body says.
  ...[409, 201, 503, '200', undefined].map(status => [`a valid present answer stored with status ${String(status)}`, jobId => ({ ...presented(jobId), status })]),
  ...[409, 503].map(status => [`a Vet non-pass rejection stored with status ${status}`, () => ({ ...nonPass, status })]),
  ...[200, 503, 429, 408].map(status => [`the Vet non-pass error envelope stored with status ${status}`, () => ({ status, text: ENVELOPE })]),
  ['a present answer with an extra top-level key', jobId => presentedWith(jobId, { extra: true })],
  ['a present answer whose value has an extra key', jobId => presentedWith(jobId, { extra: true }, true)],
  ['an indeterminate answer that carries the Vet non-pass error', () => ({ status: 200, text: '{"disposition":"indeterminate","error":"party_vet_non_pass"}' })],
  ['an absent answer that carries the Vet non-pass error', () => ({ status: 422, text: '{"disposition":"absent","error":"party_vet_non_pass"}' })],
  ['a refusal envelope with another error', () => ({ status: 422, text: '{"error":"other_refusal"}' })],
];
// The Vet non-pass error envelope of the statuses the buyer reads as a refusal, at both ends of the range.
const ENVELOPE_NON_PASS = [409, 422, 400, 499].map(status => ['vet-non-pass', () => ({ status, text: ENVELOPE }), `the Vet non-pass error envelope stored with status ${status}`]);

test('P09b-T35 a D4 acceptance hook that refuses compensates exactly as D4\'s limit race (challenge `failed` with its code, hold released); one that succeeds commits with the acceptance; a crash inside D4 leaves neither', async t => {
  const refused = world(t), p = refused.prepare(), refusedCount = attachAcceptance(t, refused);
  refused.admission.addAcceptanceHook(input => { refused.db.prepare('INSERT INTO test_acc.test_acceptance VALUES (?)').run(input.jobId); });
  refused.admission.addAcceptanceHook(() => { throw Object.assign(new Error('hook-full'), { code: 'peer_store_capacity', status: 503 }); });
  await reject(refused.admission.begin(p.input), 'peer_store_capacity', 503); await drained(refused, p.input.jobId);
  assert.equal(refused.row(p.input.jobId).state, 'aborted'); failedWith(refused, p, 'peer_store_capacity'); assert.equal(refused.holds.size, 0); assert.equal(refused.calls.effective, 1);
  assert.equal(refusedCount(), 0); assert.equal(refused.internals.admissionCounts().starts, 0);
  const accepted = world(t), q = accepted.prepare(), acceptedCount = attachAcceptance(t, accepted);
  accepted.admission.addAcceptanceHook(input => { accepted.db.prepare('INSERT INTO test_acc.test_acceptance VALUES (?)').run(input.jobId); });
  await accepted.admission.begin(q.input);
  assert.equal(accepted.row(q.input.jobId).state, 'admitted'); assert.equal(acceptedCount(), 1); assert.equal(accepted.holds.size, 1);
  const crashed = world(t), r = crashed.prepare(), crashedCount = attachAcceptance(t, crashed);
  crashed.admission.addAcceptanceHook(input => { crashed.db.prepare('INSERT INTO test_acc.test_acceptance VALUES (?)').run(input.jobId); });
  crashed.kill(() => crashed.row(r.input.jobId)?.state === 'admitted', 'before-commit');
  await assert.rejects(crashed.admission.begin(r.input), Error); await restart(crashed);
  assert.equal(crashed.row(r.input.jobId).state, 'aborted'); assert.equal(crashed.row(r.input.jobId).admittedAt, null); assert.equal(crashedCount(), 0);
  assert.equal(crashed.store.challenges.retained(r.input.nonce).state, 'failed'); assert.equal(crashed.internals.admissionCounts().starts, 0); assert.equal(crashed.holds.size, 0);
});

// Moves the mocked clock on in steps until `promise` settles, letting every pending turn run between steps; fails if it never settles.
async function driveUntil(t, promise, stepMs = 1000) {
  let done = false; promise.then(() => { done = true; }, () => { done = true; });
  for (let step = 0; step < 200 && !done; step++) { await flush(); t.mock.timers.tick(stepMs); }
  await flush(); assert.equal(done, true, 'the call settled within the mocked deadlines');
  return promise;
}
const killedAtTheHoldLine = async (w, p) => {
  w.control.beforeReserve = () => { w.control.killed = true; w.db.close(); return null; };
  await assert.rejects(w.admission.begin(p.input), Error); w.control.beforeReserve = null; w.reopen();
};

// K11: every entry that reaches the wire, the journal or the policy refuses while the guard is off, before it takes the job lease.
const guard = await import('../src/kit-operation-guard.mjs');
const guardOff = (promise, entry) => assert.rejects(promise, { code: 'kit_operation_guard_off', entry });

// D21: accounting sees durable K1 rows before any purchase tuple exists, as well as after restart.
const accountingInput = (jobId, path, buyer = BUYER) => {
  const payload = { version: '1', kind: 'request', method: 'POST', path, jobId, buyer, seller: SELLER, listingPin: PIN,
    agreementHash: hash('accounting agreement'), bodyHash: hash('{}'), nonce: hash('accounting nonce'), expiresAt: T0 + 60000, profile: PROFILE };
  return { payload, route: path, operationId: wireOperationId(payload), keepProfile: PROFILE,
    checked: { body: {}, reserve: async () => { throw new Error('refused accounting reached wire reservation'); } } };
};
test('D21 integration retains P11b1L1 terminal retry binding through the accounting ledger', async t => {
  let terminal = false, view = null;
  const w = world(t, { contextSessionState: () => terminal ? 'finalised' : null, wireOperationView: () => view });
  const first = accountingInput(job(0x22), DACS_SELLER_HTTP_PATHS.context);
  first.checked.reserve = async () => ({ state: 'new' });
  await w.store.reservationAccounting.reserveAccounted(first);
  terminal = true;
  view = { state: 'pending', binding: wireOperationBinding(first.payload) };
  const retry = { ...first, payload: { ...first.payload, nonce: hash('retry nonce') } };
  await w.store.reservationAccounting.reserveAccounted(retry);
  const before = w.db.prepare('SELECT COUNT(*) AS n FROM kit_reservations').get().n;
  const different = { ...first, payload: { ...first.payload, nonce: hash('different nonce'), agreementHash: hash('different scope') } };
  await assert.rejects(w.store.reservationAccounting.reserveAccounted(different), { code: 'context_session_terminal', status: 409 });
  view = { state: 'present', binding: wireOperationBinding(first.payload) };
  await assert.rejects(w.store.reservationAccounting.reserveAccounted({ ...first, payload: { ...first.payload, nonce: hash('unknown state nonce') } }),
    { code: 'context_session_terminal', status: 409 });
  view = null;
  await assert.rejects(w.store.reservationAccounting.reserveAccounted({ ...first, payload: { ...first.payload, nonce: hash('missing view nonce') } }),
    { code: 'context_session_terminal', status: 409 });
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM kit_reservations').get().n, before);
});

test('a retired context still needs positive nonpayment proof after its live session is gone', async t => {
  let session = null, view = noPurchaseSteps, payment = { started: false, paid: false };
  const w = world(t, { contextSessionState: () => session, readPaymentState: () => payment,
    wireOperationView: target => view(target) });
  const first = w.prepare(), id = first.input.jobId;
  await (await running(w, first)).complete(outcome);
  session = 'finalised'; w.control.clock += HOUR + 1;
  await w.admission.sweep({ startup: false });
  session = null; w.reopen();
  assert.equal(w.db.prepare('SELECT state FROM kit_terminal_closures WHERE jobId = ?').get(id).state, 'finalised');
  const check = released => {
    assert.equal(w.store.jobSlotReleased(id), released);
    assert.equal(w.internals.admissionCounts().contextRecords, Number(!released));
  };
  check(true);
  for (const missing of PURCHASE_STEPS) {
    for (const answer of [null, undefined, { state: 'pending' }]) {
      view = target => target.path === missing ? answer : noPurchaseSteps(target);
      check(false);
    }
  }
  view = noPurchaseSteps;
  for (payment of [undefined, {}, { started: true, paid: false }, { started: false, paid: true }]) check(false);
  payment = { started: false, paid: false };
  check(true);
});


// Exercise the claiming boundaries against the same fresh-store contract.
const PROPOSALS = '/dacs/v1/agreements/proposals';
// Two buyers with an open challenge for one job: the ledger issues the first, and the second is inserted beside it.
const claimPair = w => {
  const first = w.store.challenges.issue({ jobId: job(0x11), buyer: BUYER }, hash('challenge-scope')), second = { sessionNonce: hash('second challenge') };
  w.db.prepare(`INSERT INTO kit_challenges (nonce, jobId, buyer, challengeScopeHash, issuedAt, expiresAt, state)
    SELECT ?, jobId, ?, challengeScopeHash, issuedAt, expiresAt, state FROM kit_challenges WHERE nonce = ?`).run(second.sessionNonce, OTHER, first.sessionNonce);
  return [w.prepare(0x11, BUYER, { issued: first }), w.prepare(0x11, OTHER, { issued: second })];
};
const claimAt = (w, boundary, input, buyer = input.buyer) => {
  if (boundary === 'admission') return w.admission.begin(input);
  const args = accountingInput(input.jobId, PROPOSALS, buyer);
  args.payload.nonce = hash(input.jobId + buyer);
  return w.store.reservationAccounting.reserveAccounted({ ...args, checked: { body: {}, reserve: async () => ({ state: 'new' }) } });
};
const workSnapshot = w => Object.fromEntries(['peer_jobs', 'peer_effects', 'kit_context_admissions', 'kit_purchase_profiles', 'kit_job_holds', 'kit_reservations', 'kit_slot_retirements', 'kit_job_owners']
  .map(table => [table, w.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]));
const ownerRow = (w, jobId) => w.db.prepare('SELECT * FROM kit_job_owners WHERE job = ?').get(jobId);

for (const stage of ['intent', 'hold marker', 'acceptance', 'challenge deadline', 'delegation deadline']) {
  test(`a busy admission retries one write at the ${stage}`, async (t) => {
    const w = world(t), { input } = w.prepare(), waits = [];
    const lock = new Database(w.db.name);
    t.after(() => lock.close());
    w.db.pragma('busy_timeout = 0');
    input.delegationExpiresAt = stage === 'delegation deadline' ? T0 + 5000 : null;
    const deadline = input.delegationExpiresAt ?? input.accepted.firstAdmission.challengeExpiresAt;
    const expires = stage.endsWith('deadline');
    const takeLock = () => {
      if (expires) w.control.clock = deadline - 375;
      lock.exec('BEGIN IMMEDIATE');
      return null;
    };
    const schedule = globalThis.setTimeout;
    t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
      if (!lock.inTransaction || ms > 250) return schedule(callback, ms, ...args);
      waits.push(ms);
      w.control.clock += ms;
      if (waits.length === (expires ? 2 : 3)) lock.exec('ROLLBACK');
      return schedule(callback, 0, ...args);
    });
    const lease = stage === 'hold marker' ? await w.admission.jobEffectMutex(input.jobId).acquire() : null;
    if (stage === 'intent') takeLock();
    else if (!lease) w.control.beforeReserve = takeLock;
    const begin = w.admission.begin(input);
    if (lease) { takeLock(); lease.release(); }
    if (expires) await assert.rejects(begin, { code: 'SQLITE_BUSY' });
    else await begin;
    assert.deepEqual(waits, expires ? [250, 125] : [250, 250, 250]);
    assert.deepEqual([w.calls.reserve, w.calls.release, w.holds.size], [1, 0, 1]);
    assert.equal(w.store.challenges.retained(input.nonce).state, expires ? 'attempted' : 'accepted');
    assert.equal(w.admission.admissionRecord(input.jobId).state, expires ? 'intent' : 'admitted');
  });
}

for (const mode of ['NaN', 'throws', 'stationary', 'backwards']) {
  test(`busy acceptance preserves the intent with a clock that is ${mode}`, async (t) => {
    const w = world(t), { input } = w.prepare(), lock = new Database(w.db.name);
    t.after(() => lock.close());
    w.db.pragma('busy_timeout = 0');
    const limit = SESSION_CHALLENGE_LIFETIME_MS / 250;
    let tries = 0, waits = 0, busy;
    const exec = w.db.exec.bind(w.db), schedule = globalThis.setTimeout;
    t.mock.method(w.db, 'exec', (sql) => {
      try { return exec(sql); } catch (error) {
        if (error.code === 'SQLITE_BUSY') { tries++; busy = error; }
        throw error;
      }
    });
    t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
      if (!lock.inTransaction || ms > 250) return schedule(callback, ms, ...args);
      assert.ok(++waits <= limit);
      queueMicrotask(callback);
    });
    w.control.beforeReserve = () => {
      lock.exec('BEGIN IMMEDIATE');
      Object.defineProperty(w.control, 'clock', { configurable: true, get() {
        if (mode === 'NaN') return NaN;
        if (mode === 'throws' && waits) throw new Error('clock unavailable');
        return mode === 'backwards' ? T0 - waits * 250 : T0;
      } });
      return null;
    };
    await assert.rejects(w.admission.begin(input), error => error === busy && error.code === 'SQLITE_BUSY');
    assert.deepEqual([tries, waits], mode === 'NaN' ? [1, 0] : mode === 'throws' ? [1, 1] : [limit, limit]);
    lock.exec('ROLLBACK');
    Object.defineProperty(w.control, 'clock', { value: T0, writable: true });
    await drained(w, input.jobId);
    assert.deepEqual([w.row(input.jobId).state, w.calls.reserve, w.calls.release], ['intent', 1, 0]);
    w.reopen();
    await w.admission.sweep({ startup: true });
    assert.deepEqual([w.row(input.jobId).state, w.calls.reserve, w.calls.release], ['aborted', 1, 1]);
  });
}
