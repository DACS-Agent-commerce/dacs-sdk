import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalize, identityBundleHash, indeterminateCredentials, inCodeDomainRecipe, readCredentials, sha256Hex } from '@kynesyslabs/dacs';
import { runSellerCounterpartyFlow, waitForCounterpartyRecord, resumableTwoSided } from '../src/devnet-demo/agreement-context.mjs';
import { resumeContext } from '../src/dacs/seller-context-recovery.mjs';
import { privateModule } from './helpers/private-module.mjs';
import { productionFixture } from './helpers/vet-production-fixture.mjs';

const { decideBuyerAnswer, closeJobAttempt } = await privateModule(new URL('../src/dacs/seller-context-route.mjs', import.meta.url),
  ['decideBuyerAnswer', 'closeJobAttempt']);

const hash = value => sha256Hex(canonicalize(value));
const base = { requirementVersion: '1', required: [{ scheme: 'did', verificationRequired: false }], preferredPresentation: 'any', primaryClaimSelector: 'did' };
const record = { requirementHash: hash(base) };
const present = { status: 'present', record };
const job = { jobId: 'job', open: () => true };
const evaluation = { evaluator: 'buyer', subject: 'seller', requirement: hash(base) };
const challenge = { for: evaluation, nonce: 'a'.repeat(32), until: 30_000 };
const bundle = { sessionNonce: challenge.nonce };
const presented = { for: evaluation, challenge: hash(challenge), bundle };

function flow() {
  const calls = [];
  let saved = null;
  const ports = {
    job, now: () => 1, evaluation, requirement: base, possibleRequirements: () => new Map([[hash(base), base]]),
    authorizeEffect() { calls.push('authorize'); },
    issuanceKey() { calls.push('key'); return 'first'; },
    counterparty: { issueChallenge({ idempotencyKey }) { assert.equal(idempotencyKey, 'first'); calls.push('issue'); return challenge; } },
    prepareSellerAnswer() { calls.push('prepare'); return { challenge, bundle }; },
    usableChallenge: () => true, releaseIssuance() { calls.push('release'); },
    state: {
      readPresentation: () => saved,
      savePreparedPresentation(_job, value) { calls.push('retain'); saved = value; return value; },
    },
    signPresentation(_job, value) { assert.equal(value, saved); calls.push('sign'); return bundle; },
    checkAnswer(value, kept) { assert.equal(value, bundle); assert.equal(kept, challenge); calls.push('check'); return { presented }; },
    readRecord() { calls.push('read'); return { status: 'unattempted' }; },
    unattempted: read => read.status === 'unattempted',
    guard() { calls.push('guard'); },
    evaluate() { calls.push('evaluate'); return record; },
    otherSide(_store, arrived, question) { calls.push('other'); return { arrived, question }; },
  };
  return { calls, ports, run: () => runSellerCounterpartyFlow(ports) };
}

test('the seller retains and checks its answer before the buyer receives it', async () => {
  const { calls, run } = flow();
  const result = await run();
  assert.deepEqual(calls, ['authorize', 'key', 'issue', 'prepare', 'retain', 'sign', 'check', 'read', 'authorize', 'guard', 'evaluate', 'other']);
  assert.deepEqual(result.side, { arrived: [record], question: { evaluation, requirement: base, presented } });
});

test('a refused presentation makes no request to the buyer ledger', async () => {
  const { calls, ports, run } = flow();
  ports.checkAnswer = () => { throw new Error('invalid answer'); };
  await assert.rejects(run, /invalid answer/);
  assert.equal(calls.includes('read') || calls.includes('evaluate'), false);
});

test('an expired challenge releases the issuance before any reservation', async () => {
  const { ports, calls, run } = flow();
  ports.usableChallenge = () => false;
  await assert.rejects(run, { code: 'seller_challenge_invalid' });
  assert.deepEqual(calls, ['authorize', 'key', 'issue', 'prepare', 'release']);
});

test('a retained answer outlives the challenge and a present record skips evaluation', async () => {
  const { calls, ports, run } = flow();
  await run();
  calls.length = 0;
  ports.usableChallenge = () => false;
  ports.readRecord = () => { calls.push('read'); return present; };
  await run();
  assert.deepEqual(calls, ['sign', 'check', 'read', 'other']);
});

test('an uncertain evaluation goes back to reading and cannot send the answer twice', async () => {
  const { calls, ports, run } = flow();
  ports.evaluate = () => { calls.push('evaluate'); throw new Error('waiting'); };
  await assert.rejects(run, { code: 'seller_vet_reconciliation_required' });
  assert.deepEqual(calls.slice(-2), ['evaluate', 'read']);
});

test('ordinary recovery still needs a missing write or the proof of a landed kept start', async () => {
  let cut;
  const calls = [];
  const resume = resumeContext({
    recoverBuyer() { calls.push('read'); return null; },
    resumableBuyer() { calls.push('check'); return cut; },
    resolveBuyer() { calls.push('resolve'); return 'present'; },
  }, {});
  cut = { writes: 1 };
  assert.equal(await resume({}), 'present');
  cut = { writes: 0, kept: 'landed' };
  await assert.rejects(resume({}), { cause: 'context_recovery_held' });
  assert.equal(await resume({ keptStart: true }), 'present');
  cut = { writes: 0, kept: 'refused' };
  await assert.rejects(resume({ keptStart: true }), { vetWriteRefused: true });
  cut = { again: true };
  await assert.rejects(resume({}), { cause: 'context_recovery_held' });
  assert.deepEqual(calls, ['read', 'check', 'resolve', 'read', 'check', 'read', 'check', 'resolve', 'read', 'check', 'read', 'check']);
});

test('a repeated context request needs a saved pass and a live purchase', async () => {
  let decision, open = true, resolved = 0;
  const body = { scope: { jobId: job.jobId } };
  const error = new Error('unreadable');
  const directedVet = { saved: () => {
    if (decision === error) throw error;
    return decision && { body: { overallDecision: decision } };
  } };
  const provider = {
    recoverBuyer: () => null,
    resumableBuyer: (_, { writable }) => resumableTwoSided({ directedVet, seller: 'seller', jobId: job.jobId, open: writable }),
    resolveBuyer(value) { assert.notEqual(body.scope, value.scope); return ++resolved; },
  };
  const resume = () => resumeContext(provider, body, { twoSided: true })({ writable: () => open });
  decision = 'pass';
  assert.equal(await resume(), 1);
  for (decision of ['fail', null, 'error', 'indeterminate', 'pass']) {
    open = decision !== 'pass';
    await assert.rejects(resume, { cause: 'context_recovery_held' });
  }
  decision = error;
  await assert.rejects(resume, error);
  assert.equal(resolved, 1);
});

test('the record selects a known requirement and its exact ages by hash', async () => {
  const { ports, run } = flow();
  await run();
  const choices = new Map([[hash(base), base]]);
  const days = [0, 1, 7, 30, 90, 180, 365];
  for (const domain of days) for (const lei of days) for (const account of [false, true]) {
    const required = [...base.required];
    if (domain) required.push({ scheme: 'domain', verificationRequired: true, maxAge: 86400 * domain });
    if (lei) required.push({ scheme: 'lei', verificationRequired: true, maxAge: 86400 * lei });
    if (account) required.push({ scheme: 'cci-web2', verificationRequired: false });
    const item = { ...base, required };
    choices.set(hash(item), item);
  }
  assert.equal(choices.size, 98);
  ports.possibleRequirements = () => choices;
  for (const [requirementHash, requirement] of choices) {
    ports.readRecord = () => ({ status: 'present', record: { requirementHash }, requirement: { required: [] } });
    const { question } = (await run()).side;
    assert.equal(question.requirement, requirement);
    assert.equal(question.evaluation.requirement, requirementHash);
  }
  ports.readRecord = () => ({ status: 'present', record: { requirementHash: 'unknown' } });
  await assert.rejects(run, { code: 'record-other-requirement' });
});

test('a late record is read with bounded questions and no second signature', async () => {
  const { ports, run, calls } = flow();
  let time = 0;
  ports.monotonicNow = () => time;
  ports.sleep = ms => { time += ms; };
  ports.attemptDeadlineMs = 35_000;
  const questions = [];
  ports.readRecord = (_, { timeoutMs }) => {
    questions.push(timeoutMs);
    if (questions.length === 4) return present;
    time += timeoutMs;
    if (questions.length === 2) throw Object.assign(new Error(), { code: 'counterparty_vet_unavailable' });
    return { status: 'indeterminate' };
  };
  await run();
  assert.deepEqual(questions, [10_000, 10_000, 10_000, 2_000]);
  assert.equal(calls.filter(call => call === 'sign').length, 1);
  assert.ok(!calls.includes('evaluate'));
});

test('instant replies are paced through the deadline and no read starts at it', async () => {
  let time = 0, calls = 0;
  const wait = () => waitForCounterpartyRecord({
    job, monotonicNow: () => time, deadlineMs: 240_000, sleep: ms => { time += ms; },
    readRecord() { if (++calls > 241) throw new Error('too many reads'); return { status: 'indeterminate' }; },
  });
  await assert.rejects(wait, { code: 'seller_vet_reconciliation_required' });
  assert.equal(calls, 240);
  await assert.rejects(wait, { code: 'seller_vet_reconciliation_required' });
  assert.equal(calls, 240);
});

test('closing a purchase stops a stalled read even when the buyer ignores cancellation', async () => {
  const controller = new AbortController();
  let inner;
  const promise = waitForCounterpartyRecord({
    job, signal: controller.signal, monotonicNow: () => 0, deadlineMs: 240_000,
    readRecord(_, { signal }) { inner = signal; return new Promise(() => {}); },
  });
  controller.abort();
  assert.ok(inner.aborted);
  await assert.rejects(promise, { code: 'not-pending' });
});

test('a close during a question takes precedence over a returned record', async () => {
  let open = true;
  await assert.rejects(waitForCounterpartyRecord({
    job: { open: () => open }, monotonicNow: () => 0, deadlineMs: 240_000,
    readRecord() { open = false; return present; },
  }), { code: 'not-pending' });
});

function credentialQuestion() {
  const seller = 'did:demos:agent:' + '5'.repeat(64), buyer = 'did:demos:agent:' + 'b'.repeat(64);
  const jobId = '01K0000000000000000000000A';
  const bundle = { bundleVersion: '1', presentedBy: buyer, presentedAt: 1, sessionNonce: 'c2'.repeat(32),
    claims: [{ ref: buyer }, { ref: 'domain:example.com' }] };
  const answered = { presented: { for: { session: { job: jobId } }, bundle } };
  return { answered, jobId, seller, registry: {}, base, requirement: base,
    now: () => 1, monotonicNow: () => 0, running: new Map() };
}

test('an interrupted read accounts for each named credential and preserves the limits', async () => {
  const { answered, seller, jobId } = credentialQuestion();
  const { bundle } = answered.presented;
  bundle.claims.push({ ref: 'web2:domain:example.com' }, { ref: 'domain:second.com' },
    { ref: 'lei:5493001KJTIIGC8Y1R12' }, { ref: 'cci-web2:github:example' });
  const input = { bundle, jobId, checkedBy: seller, signedBy: 'b'.repeat(64), requiredDomainMethod: null,
    requiredLei: { scheme: 'lei', verificationRequired: true }, earlier: null, limits: { domain: 60, lei: 90 }, evaluatedAt: 123, acceptInCode: false };
  const answer = indeterminateCredentials(input);
  const domain = { standing: 'checked', decision: 'indeterminate', reason: 'record-unavailable', controlled: false,
    verifiedAt: null, validUntil: null, limitSec: 60, countsUntil: null, fetchedAt: 123, readFor: jobId,
    rules: { source: 'in-code', version: 1, signedBy: null } };
  assert.deepEqual(answer, { read: { jobId, bundleHash: identityBundleHash(bundle), judgedAt: 123, notGiven: [],
    credentials: [{ ...domain, claim: 'domain:example.com' }, { ...domain, claim: 'domain:second.com' },
      { standing: 'checked', claim: 'lei:5493001KJTIIGC8Y1R12', decision: 'indeterminate', reason: 'register-unavailable',
        controlled: false, register: null, fetchedAt: 123, verifiedAt: 123, validUntil: null, limitSec: 90, countsUntil: null, readFor: jobId },
      { standing: 'claimed', claim: 'cci-web2:github:example', note: 'not-read' }] }, keep: [], drop: [], reused: [] });
  assert.ok(Object.isFrozen(answer.read.credentials[0]));
  const deps = { savedPass: () => null, domainRecipe: inCodeDomainRecipe(null), provenLink: () => null, listedLinks: () => null };
  const invalid = { ...input, limits: { domain: 0, lei: 90 } };
  assert.throws(() => indeterminateCredentials(invalid), /limits/);
  await assert.rejects(readCredentials(invalid, deps), /limits/);
});

test('a credential read is bounded and its result accompanies the decision once', async t => {
  const question = credentialQuestion();
  const later = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => later(callback, ms === 20_000 ? 1 : ms, ...args));
  for (const decision of ['fail', 'indeterminate', 'error', 'throw', 'timeout', 'late']) {
    let calls = 0, saved = null, limits, signal, elapsed = 0, expected;
    const directedVet = { saved: () => saved, decide(value, save) {
      assert.equal(Object.hasOwn(value, 'credentials'), false);
      save({ jobId: question.jobId, bundleHash: identityBundleHash(value.presented.bundle), requirementHash: hash(base) });
      return { ok: true };
    } };
    const credentials = {
      domainRecipe: decision === 'timeout' ? null : undefined,
      save(value) { saved = value; },
      read(input, options) {
        calls++;
        limits = input.limits;
        signal = options.signal;
        expected = indeterminateCredentials(input);
        if (decision === 'throw') throw new Error('offline');
        if (decision === 'timeout') return new Promise(() => {});
        const answer = structuredClone(expected);
        if (decision === 'late') elapsed = 20_001;
        answer.read.credentials[0].decision = decision === 'late' ? 'pass' : decision;
        return answer;
      },
    };
    const decide = () => decideBuyerAnswer({ ...question, directedVet, credentials, monotonicNow: () => elapsed });
    await decide();
    assert.equal(saved.answer.read.credentials[0].decision, ['throw', 'timeout', 'late'].includes(decision) ? 'indeterminate' : decision);
    if (['throw', 'timeout', 'late'].includes(decision)) assert.deepEqual(saved.answer, expected);
    assert.deepEqual(limits, { domain: 7_776_000, lei: 7_776_000 });
    assert.ok(signal.aborted);
    await assert.rejects(decide, { code: 'operation_uncertain' });
    assert.equal(calls, 1);
  }
});

test('a credential answer arriving after closure cannot decide the job', async () => {
  const question = credentialQuestion();
  let signal, reply, decisions = 0;
  const directedVet = { saved: () => null, decide() { decisions++; return { ok: true }; } };
  const credentials = { read(input, options) {
    signal = options.signal;
    return new Promise(resolve => { reply = () => resolve(indeterminateCredentials(input)); });
  } };
  const pending = decideBuyerAnswer({ ...question, directedVet, credentials });
  await Promise.resolve();
  closeJobAttempt(question.running, question.jobId);
  reply();
  await assert.rejects(pending, { code: 'context_admission_closed' });
  assert.ok(signal.aborted);
  assert.equal(decisions, 0);
  assert.equal(question.running.size, 0);
});

test('a decision needs one matching credential save', async () => {
  const question = credentialQuestion();
  const credentials = { read: input => indeterminateCredentials(input), save: assert.fail };
  for (const decide of [() => ({ ok: true }), (_, save) => {
    save({ jobId: question.jobId, bundleHash: '0'.repeat(64), requirementHash: hash(base) });
    return { ok: true };
  }]) {
    const directedVet = { saved: () => null, decide };
    await assert.rejects(decideBuyerAnswer({ ...question, credentials, directedVet }), { code: 'operation_uncertain' });
  }
});

test('closing one admission aborts only its running question', () => {
  const controller = new AbortController();
  const running = new Map([[{ close: cause => controller.abort(cause) }, job.jobId]]);
  closeJobAttempt(running, 'other');
  assert.equal(controller.signal.aborted, false);
  closeJobAttempt(running, job.jobId);
  assert.equal(controller.signal.reason.code, 'context_admission_closed');
});

test('a known non-pass starts closing without waiting and an unknown read leaves the reservation held', async () => {
  const { createDevnetDemoAgreementContextProvider } = await import('../src/devnet-demo/agreement-context.mjs');
  for (const outcome of ['fail', 'error', 'indeterminate', null, 'changed', 'unreadable']) {
    const w = productionFixture();
    const provider = createDevnetDemoAgreementContextProvider({ ...w.config, counterparty: null });
    const ends = [];
    const unexpected = () => assert.fail('unexpected effect');
    provider.bindCounterparty({
      counterparty: w.counterparty, endCheck(jobId, action) { ends.push(action); return new Promise(() => {}); },
      directedVet: {
        saved() {
          if (outcome === 'unreadable') throw new Error('unreadable');
          if (outcome === 'changed') throw Object.assign(new Error('changed'), { code: 'vet.record_changed' });
          return outcome && { body: { overallDecision: outcome } };
        },
        finish: unexpected,
      },
      BASE_REQUIREMENT: base, deps: {}, expectedEvaluations: unexpected, possibleRequirements: unexpected, signedRecord: unexpected,
      otherSide: unexpected, receiptOf: unexpected, prepareSellerAnswer: unexpected, checkAnswer: unexpected,
    });
    const resolve = provider.resolveBuyer(w.input(), { writable: () => true });
    if (outcome === 'unreadable') {
      await assert.rejects(resolve, /unreadable/);
      assert.deepEqual(ends, []);
    } else {
      assert.equal((await resolve).disposition, 'indeterminate');
      assert.deepEqual(ends, [{ sign: outcome !== null && outcome !== 'changed' }]);
    }
    assert.equal(w.controls.signs, 0);
  }
});

test('each durable boundary survives process loss with one challenge, signature, evaluation and write', t => {
  const directory = mkdtempSync(join(tmpdir(), 'context-replay-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const worker = fileURLToPath(new URL('./helpers/seller-join-worker.mjs', import.meta.url));
  for (const cut of ['decision', 'binding', 'written', 'issued', 'challenge', 'prepared', 'pending', 'signed', 'complete', 'evaluated', 'copies', 'records', 'answer', 'done', 'done']) {
    const child = spawnSync(process.execPath, [worker, directory, cut], { encoding: 'utf8' });
    assert.equal(child.signal ?? child.status, cut === 'done' ? 0 : 'SIGKILL', cut + ' ' + child.stderr.slice(-800));
  }
});

test('credentials and the decision survive together and a restarted reader checks the saved pass age', t => {
  const directory = mkdtempSync(join(tmpdir(), 'credential-replay-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const worker = fileURLToPath(new URL('./helpers/seller-credential-worker.mjs', import.meta.url));
  for (const cut of ['answer', 'pass', 'marker', 'decision', 'commit']) {
    for (const mode of ['start', 'restart']) {
      const child = spawnSync(process.execPath, [worker, join(directory, cut), cut, mode], { encoding: 'utf8' });
      assert.equal(child.signal ?? child.status, mode === 'start' ? 'SIGKILL' : 0, cut + ' ' + child.stderr.slice(-1200));
    }
  }
});
