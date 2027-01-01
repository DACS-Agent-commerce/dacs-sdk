import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deserialize } from 'node:v8';
import Database from 'better-sqlite3';
import { JOB, seller } from './helpers/protocol-fixture.mjs';
import assert from 'node:assert/strict';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { completeWireEffect, inspectWireOperation, openWireRequestJournal } from '@kynesyslabs/dacs/wire';
import { journalStore, reserveEffect } from '../../../dist/wire/journal.js';
import { createOpenPaymentPass } from '../src/dacs/seller-open-payments.mjs';
import { sellerHeldEvidenceJobs } from '../src/devnet-demo/seller-purchase-source.mjs';
import { retainedPaymentStore, paymentPhase, deliverThenRecord, hasEveryPaymentRecord, pendingDelivery } from '../src/dacs/payment-phase.mjs';

const reference = { anchor: { locator: 'address' }, contentHash: 'hash', signer: 'seller' };
const receipt = { logicalAddress: 'address', contentHash: 'hash', writer: 'seller', nonce: '1' };
const work = { deliveryFirst: true, address: 'address', intake: { evidenceHash: 'hash' }, nativeReceipt: receipt };
const entry = (fields) => ({ index: 2, invokedAt: 12, result: { ok: true, txRefs: ['transfer'], ...fields } });
const open = entry(), full = entry({ attestationRef: reference, anchorReceipt: receipt });
const merge = (a, b, retained = work) => paymentPhase(a, b, retained, reference);

test('a late payment receipt leaves the audit source and the recorded time intact', () => {
  const source = { phaseResults: [open] }, original = canonicalize(source);
  const added = merge(open, full);
  assert.equal(added, full);
  assert.equal(merge(added, structuredClone(full)), added);
  assert.equal(merge(added, open), added);
  assert.equal(sha256Hex(canonicalize(source)), sha256Hex(original));
  assert.equal(merge(open, full, { ...work, deliveryFirst: false }), null);
  assert.equal(merge(open, { ...full, invokedAt: 13 }), null);
});

test('the reference and its own receipt must be added together exactly once', () => {
  for (const fields of [{ attestationRef: reference }, { anchorReceipt: receipt }, { attestationRef: {}, anchorReceipt: receipt }]) {
    assert.equal(merge(open, entry(fields)), null);
    assert.equal(merge(full, entry(fields)), null);
  }
  for (const field of ['writer', 'contentHash', 'logicalAddress', 'nonce']) {
    const changed = { ...receipt, [field]: 'other' }, offer = entry({ ...full.result, anchorReceipt: changed });
    assert.equal(merge(open, offer), null);
    assert.equal(merge(full, offer), null);
    if (field !== 'nonce') assert.equal(merge(open, offer, { ...work, nativeReceipt: changed }), null);
  }
});

function payment() {
  const session = { jobId: 'purchase', stage: 'native-payment-evidence-held', nativeEvidenceWork: { deliveryFirst: true } };
  const writes = [], warnings = new Set(), calls = {
    deliver: () => {
      if (!session.deliveryReady) writes.push('delivery');
      session.stage = 'delivery-ready';
      session.deliveryReady = { contentHash: 'goods' };
      return { pointer: session.deliveryReady };
    },
    unsigned: () => false,
    warn: (reason) => warnings.add(reason),
    save: () => {},
    evidence: () => {
      writes.push('payment evidence');
      session.nativeEvidenceWork.nativeReceipt = receipt;
      return { disposition: 'present' };
    },
    deferred: (reason) => ({ status: 'held', reason }),
    held: (reason) => ({ status: 'held', reason }),
    finish: () => { writes.push('delivery evidence'); return { status: 'delivered' }; },
  };
  return { session, calls, writes, warnings, run: (override) => deliverThenRecord(session, { ...calls, ...override }) };
}

test('delivery precedes both evidence writes and a withheld or uncertain delivery holds both', async () => {
  const w = payment();
  const deliver = () => w.calls.held('withheld');
  for (let i = 0; i < 2; i++) assert.equal((await w.run({ deliver })).status, 'held');
  assert.deepEqual(w.writes, []);
  assert.deepEqual([...w.warnings], ['delivery_unresolved']);
  assert.equal((await w.run()).status, 'delivered');
  assert.deepEqual(w.writes, ['delivery', 'payment evidence', 'delivery evidence']);
});

test('a later claim records the payment before delivery after an unsigned attempt', async () => {
  const w = payment();
  await w.run({ deliver: () => w.calls.held('refused'), unsigned: () => true, evidence: () => ({ disposition: 'absent' }) });
  assert.equal(w.session.nativeEvidenceWork.evidenceDue, true);
  assert.equal((await w.run()).status, 'delivered');
  assert.deepEqual(w.writes, ['payment evidence', 'delivery', 'delivery evidence']);
});

test('each claim asks for delivery at most once and waits for outstanding payment evidence', async () => {
  const w = payment();
  let attempts = 0;
  const deliver = () => { attempts++; return w.calls.held('withheld'); };
  const pending = { deliver, unsigned: () => true, evidence: () => ({ disposition: 'indeterminate' }) };
  for (let i = 0; i < 2; i++) assert.equal((await w.run(pending)).status, 'held');
  assert.equal(attempts, 1);
  assert.deepEqual(w.writes, []);
  const answer = await w.run({ deliver: read => {
    assert.equal(read.disposition, 'present');
    return deliver();
  } });
  assert.deepEqual(answer, { status: 'held', reason: 'withheld' });
  assert.equal(attempts, 2);
  assert.deepEqual(w.writes, ['payment evidence']);
});

test('a different evidence readback leaves the delivery intact with no final answer', async () => {
  const w = payment();
  const answer = await w.run({ evidence: () => ({ disposition: 'rejected' }) });
  assert.deepEqual(answer, { status: 'held', reason: 'payment_evidence_differs' });
  assert.deepEqual(w.writes, ['delivery']);
  assert.deepEqual([...w.warnings], ['payment_evidence_differs']);
});

for (const custody of [false, true]) test(`a sweep finishes a saved delivery after a restart with custody ${custody}`, async () => {
  const w = payment(), { session } = w;
  assert.equal((await w.run({ evidence: () => ({ disposition: 'indeterminate' }) })).status, 'held');
  assert.deepEqual(sellerHeldEvidenceJobs([session]), []);
  const resumed = [];
  const agent = {
    durableSessionOf: () => session,
    durableSessions: () => structuredClone([session, { ...session, jobId: 'unmarked', nativeEvidenceWork: {} }, { ...session, jobId: 'unsent', deliveryReady: null }]),
    resume: async ({ jobId }, { transport }) => {
      transport.check();
      resumed.push(jobId);
      await w.run({ finish: () => ({ status: 'delivery-ready' }) });
    },
  };
  const sweep = createOpenPaymentPass({ agent, commands: custody ? { jobs: () => [] } : null,
    wire: { stopped: () => false, now: () => 0 }, trackWork: (run) => run() });
  await sweep();
  await sweep();
  assert.deepEqual(resumed, ['purchase']);
  assert.deepEqual(w.writes, ['delivery', 'payment evidence']);
  assert.deepEqual(sellerHeldEvidenceJobs([session]), [{ jobId: 'purchase' }]);
});

test('the seller checks submitted deliveries and outstanding receipts without offering them as ready', async () => {
  const submitted = { jobId: 'submitted', deliverySubmitted: ['id'], nativeEvidenceWork: { deliveryFirst: true } };
  const receipt = { jobId: 'receipt', deliveryReady: {}, nativeEvidenceWork: { deliveryFirst: true, nativeReceipt: {}, deliveryEvidenceRequired: true } };
  const jobs = [submitted, receipt, { ...receipt, jobId: 'publishing', deliveryEvidenceWork: {} },
    { ...submitted, jobId: 'unmarked', nativeEvidenceWork: {} }, { ...submitted, jobId: 'unknown', settlementCredit: 'indeterminate' },
    { ...receipt, jobId: 'done', deliveryEvidenceWork: { receipt: {} } },
    { ...receipt, jobId: 'differs', nativeEvidenceWork: { deliveryFirst: true, evidenceDiffers: true } }];
  for (const job of jobs) assert.equal(pendingDelivery(job), null);
  const seen = [];
  const agent = { durableSessions: () => jobs, durableSessionOf: id => jobs.find(job => job.jobId === id), resume: ({ jobId }, { transport }) => seen.push([jobId, transport.ownRun]) };
  await createOpenPaymentPass({ agent, commands: null, wire: { stopped: () => false, now: () => 0 }, trackWork: (run) => run() })();
  assert.deepEqual(seen, [['submitted', true], ['receipt', true], ['publishing', true]]);
});

test('a send checks the stored winner without entering the settlement gate again', async () => {
  const claim = { settlementId: 'one' };
  let status = 'available';
  const store = retainedPaymentStore({
    claim: () => assert.fail('the send cannot claim'),
    inspectPermit: async (id) => {
      assert.equal(id, 'permit');
      return { status, claim };
    },
  }, 'permit');
  assert.deepEqual(await store.claim(), { status: 'already-claimed', permitId: 'permit', claim });
  status = 'already-consumed';
  assert.deepEqual(await store.claim(), { status, permitId: 'permit', claim });
  status = 'invalid';
  await assert.rejects(store.claim(), /unavailable/);
});

function openJobs(reader) {
  return reader.prepare('SELECT job, value FROM seller_jobs').all().filter(({ value }) => {
    const session = JSON.parse(value).payload.body.session, payment = session.nativeEvidenceWork;
    if (payment?.deliveryFirst !== true) return false;
    const complete = session.deliveryReady && payment.nativeReceipt && !payment.evidenceDiffers &&
      (session.stage === 'delivered' && session.deliveryEvidenceWork?.receipt ||
       session.stage === 'delivery-ready' && !payment.deliveryEvidenceRequired && !session.deliveryEvidenceWork);
    return !complete;
  }).map(({ job }) => job);
}

test('a paid order is finished only with its delivery and every record it asks for', () => {
  const work = { deliveryFirst: true, nativeReceipt: {}, intake: { permitId: 'TEST-permit' } };
  const plain = { stage: 'delivery-ready', deliveryReady: {}, nativeEvidenceWork: { ...work, deliveryEvidenceRequired: false } };
  const recorded = { stage: 'delivered', deliveryReady: {}, deliveryEvidenceWork: { receipt: {} }, nativeEvidenceWork: { ...work, deliveryEvidenceRequired: true } };
  for (const session of [plain, recorded]) {
    assert.equal(hasEveryPaymentRecord(session), true);
    const { nativeEvidenceWork } = session, other = session === plain ? 'delivered' : 'delivery-ready';
    for (const [name, missing] of Object.entries({
      'another flow': { nativeEvidenceWork: { ...nativeEvidenceWork, deliveryFirst: undefined } }, 'no delivery': { deliveryReady: undefined }, 'no delivery and no permit': { deliveryReady: undefined, nativeEvidenceWork: { ...nativeEvidenceWork, intake: {} } },
      'no payment evidence': { nativeEvidenceWork: { ...nativeEvidenceWork, nativeReceipt: undefined } }, 'evidence that differs': { nativeEvidenceWork: { ...nativeEvidenceWork, evidenceDiffers: true } },
      'an open credit': { settlementCredit: 'indeterminate' }, 'another stage': { stage: other }, 'an unread delivery record': { stage: 'delivered', deliveryEvidenceWork: {} },
    })) assert.equal(hasEveryPaymentRecord({ ...session, ...missing }), false, name);
  }
  assert.equal(hasEveryPaymentRecord({ ...plain, nativeEvidenceWork: recorded.nativeEvidenceWork }), false, 'the record it asks for is missing');
  for (const nothing of [null, undefined, {}]) assert.equal(hasEveryPaymentRecord(nothing), false);
});

test('the saved job names every marked order until all required receipts are present', async (t) => {
  const { createSellerDurableState } = await import('../src/dacs/seller-durable-state.mjs');
  const { key } = await import('./helpers/d5-http-fixture.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'saved-order-')), jobId = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
  const store = await createSellerDurableState({ dir, integritySigner: key(), listingPin: { listingId: 'purchase', version: 1, contentHash: 'a'.repeat(64) } });
  const reader = new Database(join(dir, 'seller-state.sqlite'), { readonly: true });
  t.after(() => { reader.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const payment = {}, job = { jobId, stage: 'native-payment-evidence-held', nativeEvidenceWork: payment };
  const save = async (expected) => {
    await store.withJob(jobId, () => store.saveSession(job));
    assert.deepEqual(openJobs(reader), expected);
    assert.deepEqual(store.loadSession(jobId), job);
  };
  await save([]);
  payment.deliveryFirst = true;
  await save([jobId]);
  payment.nativeReceipt = receipt;
  job.stage = 'native-payment-evidenced';
  await save([jobId]);
  delete payment.nativeReceipt;
  job.deliveryReady = { contentHash: 'goods' };
  job.stage = 'delivery-ready';
  await save([jobId]);
  payment.nativeReceipt = receipt;
  await save([]);
  payment.deliveryEvidenceRequired = true;
  await save([jobId]);
  job.stage = 'delivered';
  job.deliveryEvidenceWork = { receipt };
  await save([]);
  payment.evidenceDiffers = true;
  await save([jobId]);
});

const child = fileURLToPath(new URL('./helpers/open-payment-process.mjs', import.meta.url));
const guard = new URL('./helpers/kit-guard-fixture.mjs', import.meta.url).href;
// The order of `child` is a two-sided one: only the private build saves such a profile with it.
const privateBuild = ['--import', new URL('../../../test/wire/privateProfile.mjs', import.meta.url).href];
function paymentProcess(t, program = child, build = program === child ? privateBuild : []) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'open-payment-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ['data', 'wallet']) mkdirSync(join(dir, name), { mode: 0o700 });
  const run = (...args) => spawnSync(process.execPath, ['--import', guard, ...build, program, dir, ...args], { encoding: 'utf8', timeout: 120_000 });
  const open = () => {
    const db = new Database(join(dir, 'data', 'seller', 'seller-state.sqlite'), { readonly: true });
    try { return openJobs(db); } finally { db.close(); }
  };
  return { run, open, dir };
}
for (const [cut, writes] of [
  ['unclear delivery', ['deliverable', 'payment', 'evidence']],
  ['unclear delivery after receipt', ['payment', 'deliverable', 'evidence']],
]) {
  test(`a restarted seller reads back an ${cut} with one operator warning`, t => {
    const { run, open } = paymentProcess(t);
    const first = run(cut);
    assert.equal(first.signal, 'SIGKILL', first.stderr);
    assert.deepEqual(open(), [JOB]);
    const second = run();
    assert.equal(second.status, 0, second.stderr);
    assert.equal((first.stderr + second.stderr).split('delivery_unresolved').length - 1, 1);
    assert.deepEqual(JSON.parse(second.stdout), { writes, stage: 'delivered', permits: 1, signatures: 2, paymentCreates: 1, resends: 0 });
    assert.deepEqual(open(), []);
  });
}
const warning = `seller-payment: ${JOB} delivery_unresolved`;
const warningLines = result => result.stderr.split('\n').filter(line => line.startsWith(`seller-payment: ${JOB} `));

function paymentClaim(t, stopAfterSigning = false) {
  const { run, open, dir } = paymentProcess(t);
  if (stopAfterSigning) {
    const result = run('check', 'kept');
    assert.equal(result.signal, 'SIGKILL', result.stderr);
    assert.deepEqual(warningLines(result), []);
    assert.deepEqual(open(), [JOB]);
  }
  return { dir, claim(phase) {
    const first = phase === 'signed' || phase === 'unsigned';
    const result = run(first ? 'check' : '', phase);
    if (phase === 'complete') assert.equal(result.status, 0, result.stderr);
    else assert.equal(result.signal, 'SIGKILL', result.stderr);
    assert.deepEqual(warningLines(result), phase === 'signed' || (stopAfterSigning && phase === 'recheck') ? [warning] : []);
    const saved = JSON.parse(readFileSync(join(dir, 'decision')));
    assert.equal(saved.seller, seller.claim);
    assert.deepEqual(open(), phase === 'complete' ? [] : [JOB]);
    return saved.decision;
  } };
}

test('a second failed payment read holds the same signed delivery until a successful recheck', t => {
  const { claim } = paymentClaim(t);
  assert.equal(claim('signed').kind, 'open');
  assert.equal(claim('recheck').kind, 'open');
  assert.equal(claim('resend').kind, 'open');
  assert.equal(claim('complete').kind, 'outcome');
});

test('a process stop at the first payment read after signing preserves the delivery', t => {
  const { claim } = paymentClaim(t, true);
  assert.equal(claim('recheck').kind, 'open');
  assert.equal(claim('resend').kind, 'open');
  assert.equal(claim('complete').kind, 'outcome');
});

test('a payment read before submission keeps the order with no signed delivery', t => {
  assert.equal(paymentClaim(t).claim('unsigned').kind, 'no-effect');
});

function paymentAttempts(t) {
  const { claim, dir } = paymentClaim(t);
  const target = { jobId: JOB, seller: seller.claim, path: '/dacs/v1/payments' };
  const directory = join(dir, 'wire');
  mkdirSync(directory);
  let now = 0;
  const journal = () => openWireRequestJournal(directory, { leaseMs: 60_000, clock: () => now });
  const reserve = (wire, phase) => reserveEffect(journalStore(wire), { ...target,
    binding: sha256Hex(canonicalize(target)), key: sha256Hex('request-' + phase), requestHash: sha256Hex(phase) });
  return phase => {
    const first = phase === 'signed' || phase === 'unsigned';
    const wire = journal();
    if (!first) {
      const prior = inspectWireOperation(wire, target);
      assert.equal(prior.state, 'pending');
      now = prior.leaseUntil - 1;
      assert.throws(() => reserve(wire, 'early-' + phase), { code: 'seller_effect_pending' });
      now += 2;
    }
    const effect = reserve(wire, phase);
    assert.equal(effect.state, first ? 'new' : 'recover');
    const decision = claim(phase);
    if (decision.kind !== 'open') completeWireEffect(wire, effect, decision.outcome ?? null);
    return inspectWireOperation(wire, target).state;
  };
}

test('a kept delivery stays pending through payment rechecks and sends the retained bytes once', t => {
  const attempt = paymentAttempts(t);
  assert.equal(attempt('signed'), 'pending');
  assert.equal(attempt('resend'), 'pending');
  assert.equal(attempt('complete'), 'completed');
});

test('a payment check with a proven unsigned delivery ends its attempt', t => {
  assert.equal(paymentAttempts(t)('unsigned'), 'ended');
});

// What the seller's processes signed and sent so far, by hash: `signed` holds every wallet signature, `writes` what the node applied.
// A refused start saves the same record under another name.
function effects(dir, record = 'node') {
  const { signed, writes, check } = deserialize(readFileSync(join(dir, record)));
  return { signed, writes, signatures: check.signatures ?? [], sent: check.sent ?? [] };
}

// Whether the seller saved that its wallet was asked to sign the payment evidence. From then on a pending answer keeps the attempt open.
function evidenceSigning(dir) {
  const db = new Database(join(dir, 'data', 'seller', 'seller-state.sqlite'), { readonly: true });
  try { return JSON.parse(db.prepare('SELECT value FROM seller_jobs WHERE job=?').get(JOB).value).payload.body.session.nativeEvidenceWork.evidenceSigning; }
  finally { db.close(); }
}

for (const fault of ['lease', 'busy', 'unreadable', 'own']) for (const signed of [true, false]) {
  const course = { lease: 'a held lease', busy: 'a busy store', unreadable: 'an unreadable store', own: 'a second delivery read in the seller pass' }[fault];
  test(`a ${signed ? 'signed' : 'proven unsigned'} delivery across ${course}`, t => {
    const { run, open, dir } = paymentProcess(t);
    const target = { jobId: JOB, seller: seller.claim, path: '/dacs/v1/payments' };
    const start = signed ? (fault === 'own' ? 'included' : 'kept') : 'before signing';
    const steps = fault === 'own' ? [start, fault] : [start, fault, 'commitment'];
    for (const [attempt, phase] of steps.entries()) {
      const result = run(attempt ? '' : 'check', phase, 'attempt');
      assert.equal(result.signal, 'SIGKILL', result.stderr);
      assert.deepEqual(open(), [JOB]);
      const wire = openWireRequestJournal(join(dir, 'wire'));
      const record = inspectWireOperation(wire, target);
      assert.equal(record.attempt, attempt);
      assert.equal(record.state, 'pending', phase);
      if (signed) continue;
      // Only the payment evidence is signed and sent, once, and never a Deliverable.
      const done = effects(dir);
      assert.equal(evidenceSigning(dir), attempt ? true : undefined, phase);
      assert.deepEqual([done.writes, done.signatures, done.sent], [attempt ? ['payment'] : [], [], []], phase);
      assert.equal(done.signed.length, attempt ? 1 : 0, phase);
    }
  });
}

test('a Deliverable the seller\'s own pass cannot read back stays signed and sent once until a good read finishes the order', t => {
  const { run, open, dir } = paymentProcess(t);
  const target = { jobId: JOB, seller: seller.claim, path: '/dacs/v1/payments' };
  const states = [];
  let deliverable;
  // Each step is a new process over the stores of the one before.
  for (const [attempt, phase] of ['included', 'own', 'ask', 'own', 'finish'].entries()) {
    const result = run(attempt ? '' : 'check', phase, 'attempt'), finished = phase === 'finish';
    assert.equal(result.signal, 'SIGKILL', phase + '\n' + result.stderr);
    const { signed, writes, signatures, sent } = effects(dir);
    deliverable ??= signed[0];
    assert.deepEqual([signatures, sent], [[deliverable], [deliverable]], phase);
    assert.deepEqual(writes, finished ? ['deliverable', 'payment', 'evidence'] : ['deliverable'], phase);
    assert.equal(signed.length, writes.length, phase);
    assert.equal(new Set(signed).size, signed.length, phase);
    assert.deepEqual(open(), finished ? [] : [JOB], phase);
    const record = inspectWireOperation(openWireRequestJournal(join(dir, 'wire')), target);
    if (!finished) assert.equal(record.attempt, attempt);
    states.push(record.state);
  }
  assert.deepEqual(states, ['pending', 'pending', 'pending', 'pending', 'completed']);
});

test('a two-sided order whose saved permit carries another authorization stays held and signs and sends nothing', t => {
  const { run, open, dir } = paymentProcess(t);
  const first = run('marked');
  assert.equal(first.signal, 'SIGKILL', first.stderr);
  const file = join(dir, 'data', 'seller', 'sdk-receipts', 'seller-receipts.json'), state = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(Object.keys(state.records).length, 1);
  for (const { selected, consumed } of Object.values(state.records)) (consumed?.claim ?? selected).authorization.railRegistryVersion += 1;
  writeFileSync(file, JSON.stringify(state));
  const second = run('', '', 'permit');
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(JSON.parse(second.stdout), { status: 'held', readback: 'indeterminate', reason: 'seller_native_evidence_permit_mismatch',
    writes: [], signed: [], evidenceSignatures: 0, walletSignatures: 0, walletBroadcasts: 0, resends: 0 });
  assert.deepEqual(open(), [JOB]);
});

// Fork each course from the same stopped process. Only the copies are ever reopened.
const checkpoints = new Map(), cleanups = [];
test.after(() => { for (const cleanup of cleanups) cleanup(); });
function copyCheckpoint(source, dir) {
  cpSync(source, dir, { recursive: true });
  for (const name of readdirSync(dir, { recursive: true })) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) chmodSync(path, 0o700);
  }
}
function checkpoint(format, phase) {
  const id = format + ' ' + phase;
  if (!checkpoints.has(id)) {
    const { run, dir } = paymentProcess({ after: cleanup => cleanups.push(cleanup) });
    if (phase !== 'prepare') copyCheckpoint(checkpoint(format, 'prepare'), dir);
    const result = run(phase === 'prepare' ? 'check' : '', phase, 'attempt', format);
    assert.equal(result.signal, 'SIGKILL', phase + '\n' + result.stderr);
    checkpoints.set(id, dir);
  }
  return checkpoints.get(id);
}

function recoverSubmitted(t, format, start, phases, mode = 'matrix') {
  const { run, dir } = paymentProcess(t);
  copyCheckpoint(checkpoint(format, start), dir);
  const target = { jobId: JOB, seller: seller.claim, path: '/dacs/v1/payments' };
  const restart = (phase, next = '') => {
    const result = run('', phase, mode, format, next);
    assert.equal(result.signal, 'SIGKILL', phase + '\n' + result.stderr);
  };
  const view = () => inspectWireOperation(openWireRequestJournal(join(dir, 'wire')), target);
  assert.equal(view().state, 'pending');
  const states = {}, before = effects(dir);
  for (const [index, phase] of phases.entries()) {
    restart(phase, mode === 'holds' ? phases[index + 1] : undefined);
    const record = view();
    assert.equal(record.attempt, index + 1);
    states[phase] = record.state;
  }
  restart('inspect');
  // Beyond the payment evidence of the checkpoint nothing more is signed or sent.
  assert.deepEqual(effects(dir), before);
  assert.deepEqual([before.writes, before.sent, evidenceSigning(dir)], [['payment'], [], true]);
  return states;
}

for (const format of ['marked']) {
  for (const journal of ['signed', 'unsigned', 'unreadable']) {
    test(`${format} submission with journal state ${journal} across payment reads`, t => {
      const phases = ['fails', 'throws', 'good'].map(read => journal + ' ' + read);
      const states = recoverSubmitted(t, format, journal === 'unsigned' ? 'before signing' : 'kept', phases);
      assert.deepEqual(states, Object.fromEntries(phases.map(read => [read, journal === 'unsigned' && format === 'unmarked' ? 'ended' : 'pending'])));
    });
  }
  test(`${format} signed submission stays open across saved delivery holds`, t => {
    const phases = ['before hold', 'no result', 'audit-source-indeterminate', 'audit-source-unavailable',
      'payment-permit-store-invalid', 'delivery-reconciliation-contradiction', 'delivery-rejection-unreconciled',
      'clock-failed', 'delivery-block-order-invalid'];
    const states = recoverSubmitted(t, format, 'kept', phases, 'holds');
    assert.deepEqual(states, Object.fromEntries(phases.map(hold => [hold, 'pending'])));
  });
}

// The bytes of every file the seller saved, by name: its state, its receipts, its wallet journals and its wire journal.
function savedBytes(dir) {
  const files = ['data', 'wallet', 'wire'].flatMap(top => readdirSync(join(dir, top), { recursive: true }).map(name => join(top, name)));
  return Object.fromEntries(files.filter(name => statSync(join(dir, name)).isFile()).sort().map(name => [name, sha256Hex(readFileSync(join(dir, name)))]));
}

// Only a program with `phaseOneWire` true saves an order without the delivery fields, and no such program was published: every public
// commit has it false (src/wire/revision.ts, since the first one that names the profile, d83c68b32), and the program versions that
// left the fields out (up to 65980c435) were never pushed with it true. So no start goes on with such an order: the operator gets
// one line with the purchase, and nothing is signed, sent or changed.
const previousPurchase = 'Error: An open purchase has to be finished with the previous version first. Nothing was changed. Purchase: 01J8N4YV7Y...';
for (const [course, starts] of Object.entries({
  'a Deliverable is signed': [['kept', 'attempt'], ['signed fails', 'matrix']],
  'the wallet is asked to sign': [['before signing', 'attempt'], ['unsigned fails', 'matrix']],
  'an unreadable wallet journal is met': [['kept', 'attempt'], ['unreadable fails', 'matrix']],
  'a saved delivery hold is met': [['kept', 'attempt'], ['before hold', 'holds', 'no result']],
  'the delivery is reconciled': [['kept', 'attempt'], ['reconcile', 'recovery']],
  'a held delivery is resumed': [['held', 'attempt'], ['resume', 'recovery']],
})) {
  test(`unmarked order is refused at every start before ${course}`, t => {
    const { run, dir } = paymentProcess(t);
    copyCheckpoint(checkpoint('unmarked', 'prepare'), dir);
    const saved = savedBytes(dir), done = effects(dir);
    assert.ok(Object.keys(saved).length);
    assert.deepEqual([done.writes, done.signed.length, done.signatures, done.sent], [['payment'], 1, [], []]);
    for (const [phase, mode, nextHold = ''] of starts) {
      const refused = run('', phase, mode, 'unmarked', nextHold), lines = refused.stderr.split('\n');
      assert.deepEqual([refused.status, refused.signal, refused.stdout], [1, null, ''], phase + '\n' + refused.stderr);
      assert.ok(lines.includes("  code: 'previous_purchase_open'"), refused.stderr);
      assert.equal(lines.filter(line => line === previousPurchase).length, 1, refused.stderr);
      assert.deepEqual(effects(dir, 'refused'), done, phase);
      rmSync(join(dir, 'refused'));
      assert.deepEqual(savedBytes(dir), saved, phase);
    }
  });
}

test('a delivery completes with closed stderr and reports once when output returns', t => {
  const { run, open } = paymentProcess(t);
  for (const phase of ['signed', 'resend', 'complete']) {
    const result = run(phase === 'signed' ? 'check' : '', phase, 'closed');
    assert.equal(result.signal, 'SIGKILL', phase);
    assert.deepEqual(open(), phase === 'complete' ? [] : [JOB]);
  }
  const restored = run('', 'complete', 'restored');
  assert.equal(restored.signal, 'SIGKILL', restored.stderr);
  assert.deepEqual(warningLines(restored), [warning]);
  const again = run('', 'complete');
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(warningLines(again), []);
});

const differsWarning = `seller-payment: ${JOB} payment_evidence_differs`;

test('different payment evidence stays held with closed stderr and reports once when output returns', t => {
  const { run, open } = paymentProcess(t);
  const first = run('differs closed');
  assert.equal(first.signal, 'SIGKILL', first.stderr);
  assert.deepEqual(warningLines(first), []);
  assert.deepEqual(open(), [JOB]);
  const closed = run('', 'differs-closed', 'closed');
  assert.equal(closed.signal, 'SIGKILL', closed.stderr);
  assert.deepEqual(warningLines(closed), []);
  assert.deepEqual(open(), [JOB]);
  const restored = run('', 'differs-closed', 'restored');
  assert.equal(restored.signal, 'SIGKILL', restored.stderr);
  assert.deepEqual(warningLines(restored), [differsWarning]);
  assert.deepEqual(open(), [JOB]);
  const after = run('', 'differs-closed', 'after');
  assert.equal(after.status, 0, after.stderr);
  assert.deepEqual(warningLines(after), []);
  assert.deepEqual(open(), [JOB]);
});

test('an older saved record with evidenceDiffers reports no second line and keeps the same answer', t => {
  const { run, open } = paymentProcess(t);
  const first = run('differs legacy');
  assert.equal(first.signal, 'SIGKILL', first.stderr);
  assert.deepEqual(warningLines(first), [differsWarning]);
  assert.deepEqual(open(), [JOB]);
  const second = run('', 'differs-legacy');
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(warningLines(second), []);
  assert.deepEqual(open(), [JOB]);
});

test('successive uncertain delivery reads produce one operator line', t => {
  const { run } = paymentProcess(t);
  const result = run('repeat warning');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(warningLines(result), [warning]);
});

test('a stop before the warning save repeats the same operator line on recovery', t => {
  const { run, open } = paymentProcess(t);
  const first = run('warning');
  assert.equal(first.signal, 'SIGKILL', first.stderr);
  assert.deepEqual(warningLines(first), [warning]);
  assert.deepEqual(open(), [JOB]);
  const second = run();
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(warningLines(second), [warning]);
  assert.deepEqual(JSON.parse(second.stdout), { writes: ['deliverable', 'payment', 'evidence'], stage: 'delivered',
    permits: 1, signatures: 2, paymentCreates: 1, resends: 0 });
  assert.deepEqual(open(), []);
});

test('claims after a restart between the payment receipt and delivery share one delivery', t => {
  const { run, open } = paymentProcess(t);
  const first = run('receipt before delivery');
  assert.equal(first.signal, 'SIGKILL', first.stderr);
  assert.deepEqual(open(), [JOB]);
  const second = run();
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(JSON.parse(second.stdout), { writes: ['payment', 'deliverable', 'evidence'], stage: 'delivered', permits: 1,
    signatures: 2, paymentCreates: 1, resends: 0 }, second.stderr);
  assert.deepEqual(open(), []);
});

// The seller that follows a stopped one reads the delivery back before it writes anything, before and after the lease ends.
// The operator's one warning about an unclear delivery is checked above ('a restarted seller reads back an unclear delivery').
test('a kept payment waits for the first delivery readback across process stops', { timeout: 300_000 }, t => {
  const { run } = paymentProcess(t, fileURLToPath(new URL('./helpers/open-payment-lease-process.mjs', import.meta.url)));
  const first = run('submit');
  assert.equal(first.signal, 'SIGKILL', first.stderr);
  const early = run('before');
  assert.equal(early.signal, 'SIGKILL', early.stderr);
  const late = run('after');
  assert.equal(late.status, 0, late.stderr);
});
for (const cut of ['marked', 'source', 'submitted', 'deliverable', 'accepted', 'signing', 'ready', 'attempt', 'payment signed', 'payment',
  'answer', 'differs', 'receipt', 'publication', 'evidence', 'done']) {
  const asks = cut === 'payment signed';
  test(`${asks ? 'the next ask of the buyer' : 'the seller alone'} recovers the saved payment after a process stop at ${cut}`, (t) => {
    const { run, open } = paymentProcess(t);
    const first = run(cut);
    assert.equal(first.signal, 'SIGKILL', first.stderr);
    assert.deepEqual(open(), cut === 'done' ? [] : [JOB]);
    const second = ['submitted', 'signing'].includes(cut) ? run('', '', 'next') : asks ? run('', '', 'asks') : run();
    assert.equal(second.status, 0, second.stderr);
    assert.deepEqual(JSON.parse(second.stdout), { writes: ['deliverable', 'payment', 'evidence'], stage: 'delivered', permits: 1,
      signatures: 2, paymentCreates: 1, resends: 0 }, second.stderr);
    assert.deepEqual(open(), []);
  });
}

test('only jobs without a kept command may resume outside a wire attempt', async () => {
  const seen = [], saved = { deliveryReady: {}, nativeEvidenceWork: { deliveryFirst: true } };
  const agent = {
    durableSessions: () => ['kept', 'other'].map(jobId => ({ jobId, ...saved })),
    resume: ({ jobId }) => seen.push(jobId),
  };
  const wire = { stopped: () => false, now: () => 0, get journal() { seen.push('wire'); throw new Error('unavailable'); } };
  await createOpenPaymentPass({ agent, commands: { jobs: () => ['kept'] }, wire, trackWork: run => run() })();
  assert.deepEqual(seen, ['other', 'wire']);
});

test('seller retries double per order to fifteen minutes and reset after recovery', async () => {
  let now = 0, calls = 0;
  const job = { jobId: 'purchase', deliveryReady: {}, nativeEvidenceWork: { deliveryFirst: true } };
  const agent = {
    durableSessions: () => [job], durableSessionOf: () => job,
    resume: () => {
      calls++;
      if (calls === 7) job.nativeEvidenceWork.nativeReceipt = receipt;
      if (calls === 2) throw new Error('unavailable');
    },
  };
  const sweep = createOpenPaymentPass({ agent, commands: null, wire: { now: () => now, stopped: () => false }, trackWork: run => run() });
  await sweep();
  for (const minutes of [1, 2, 4, 8, 15, 15, 1]) {
    const before = calls;
    now += minutes * 60_000 - 1;
    await sweep();
    assert.equal(calls, before, 'a sweep waits until the next retry');
    now++;
    await sweep();
    assert.equal(calls, before + 1);
    if (calls === 7) {
      delete job.nativeEvidenceWork.nativeReceipt;
      await sweep();
      assert.equal(calls, 8, 'a completed run clears the delay');
    }
  }
});

test('a direct open payment checks openDeliveryProblem before taking the job lock via resume', async () => {
  const checked = [], resumed = [];
  const blocked = { jobId: 'direct-blocked', deliverySubmitted: ['id'], nativeEvidenceWork: { deliveryFirst: true } };
  const ready = { jobId: 'direct-ready', deliveryReady: {}, nativeEvidenceWork: { deliveryFirst: true } };
  const agent = {
    durableSessions: () => [blocked, ready],
    durableSessionOf: (id) => (id === 'direct-blocked' ? blocked : ready),
    openDeliveryProblem: async (id) => { checked.push(id); return id === 'direct-blocked' ? 'not read back' : null; },
    resume: async ({ jobId }) => { resumed.push(jobId); },
  };
  await createOpenPaymentPass({ agent, commands: null, wire: { stopped: () => false, now: () => 0 }, trackWork: (run) => run() })();
  assert.deepEqual(checked, ['direct-blocked', 'direct-ready']);
  assert.deepEqual(resumed, ['direct-ready']);
});

test('the ordinary pass checks late reports before listing kept commands and does not scan direct sessions', async () => {
  const calls = [];
  const agent = {
    latePaymentReports() { calls.push('late'); return []; },
    durableSessions() { calls.push('direct'); return []; },
  };
  const pass = createOpenPaymentPass({ agent, direct: false, wire: { stopped: () => false },
    commands: { jobs() { calls.push('commands'); return []; } }, trackWork: run => run() });
  await pass();
  await pass();
  assert.deepEqual(calls, ['late', 'commands', 'late', 'commands']);
});
