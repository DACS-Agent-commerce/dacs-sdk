// The first question of the seller's two-sided attempt, asked through the real agreement context provider with its saved rows. The
// buyer's ports, the seller's own saved check and the clock are test code; no seller program runs and no time is waited for.
import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalize, identityBundleHash, sha256Hex } from '@kynesyslabs/dacs';
import { createDevnetDemoAgreementContextProvider, runSellerCounterpartyFlow, waitForCounterpartyRecord } from '../src/devnet-demo/agreement-context.mjs';
import { verifyComponent } from '../src/dacs/listing.mjs';
import { checkAnswer, prepareSellerAnswer } from '../src/dacs/seller-presentation.mjs';
import { NOW, buyer, seller } from './helpers/protocol-fixture.mjs';
import { inCodeSessionRegistry } from './helpers/session-registry-fixture.mjs';
import { receiptFor } from './helpers/vet-receipt.mjs';
import { productionFixture, recordFor } from './helpers/vet-production-fixture.mjs';

const ATTEMPT_MS = 240_000, TRY_MS = 10_000, LIFETIME_MS = 600_000;
const hash = value => sha256Hex(canonicalize(value));
const never = () => new Promise(() => {});
const realTimeout = globalThis.setTimeout;

function clockOf(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW });
  const elapsed = () => Date.now() - NOW;
  async function advance(ms) {
    for (let left = ms; left > 0; left -= 500) {
      for (let i = 0; i < 8; i++) await new Promise(setImmediate);
      t.mock.timers.tick(500);
    }
    for (let i = 0; i < 20; i++) await new Promise(setImmediate);
  }
  // Runs until the attempt is over, and tells when that was. Once the open question is answered, the attempt signs and saves on the
  // real disk, so the clock then stands still.
  async function end(run, maxMs = ATTEMPT_MS + 60_000, answered = () => false) {
    let result;
    run.then(value => { result = { value, at: elapsed() }; }, error => { result = { error, at: elapsed() }; });
    for (let waits = 0; !result && elapsed() < maxMs && waits < 6_000;) {
      if (!answered()) { await advance(500); continue; }
      waits++;
      await new Promise(resolve => { realTimeout(resolve, 10); });
    }
    return result ?? { error: new Error('the attempt never ended'), at: elapsed() };
  }
  return { elapsed, advance, end, wait: ms => new Promise(resolve => { setTimeout(resolve, ms); }) };
}

// A two-sided order with the real provider. `answer(n, give)` is the buyer: `give()` is its saved challenge for the key it was asked with.
async function order(t, answer) {
  const clock = clockOf(t), w = productionFixture(), input = w.input(), { jobId } = input.scope, base = w.listing.buyerRequirement;
  const seen = { questions: [], challenges: new Map(), checkRecords: 0, signatures: 0, fees: 0 };
  const count = () => ({ questions: seen.questions.length, challenges: seen.challenges.size, checkRecords: seen.checkRecords, signatures: seen.signatures, fees: seen.fees, payments: 0 });
  const signed = await recordFor({ jobId, identityBundle: input.buyerIdentityBundle, requirement: base }, seller), { signature, ...body } = signed;
  const { snapshotHash: registryHash } = await inCodeSessionRegistry(jobId);
  const own = { operationId: hash(body), body, signature: null, receipt: null, evaluator: seller.claim, registryHash, presence: { sessionRecipeRegistrySnapshotHash: registryHash } };
  const signedRecord = row => row.signature && { ...row.body, signature: row.signature };
  const issue = key => {
    if (!seen.challenges.has(key)) {
      seen.challenges.set(key, { issuer: buyer.claim, jobId, seller: seller.claim, sessionNonce: hash(['TEST', key]), expiresAt: Date.now() + LIFETIME_MS });
    }
    return structuredClone(seen.challenges.get(key));
  };
  let other = null;
  const counterparty = {
    async issueChallenge(question, { signal }) {
      const n = seen.questions.push({ at: clock.elapsed(), question: canonicalize(question), signal });
      const given = await answer(n, () => issue(question.idempotencyKey), clock);
      if (n === seen.questions.length && !signal.aborted) seen.answered = true;
      return given;
    },
    readRecord: ({ identityBundle, requirement }) => (other ? { status: 'present', record: other }
      : { status: 'unattempted', issuer: buyer.claim, jobId, bundleHash: identityBundleHash(identityBundle), requirementHash: hash(requirement) }),
    async evaluate(request) { seen.checkRecords++; other = await recordFor(request); return other; },
  };
  let reserved = null;
  const wallet = { claim: seller.claim,
    signBytes(bytes, request) { seen.signatures++; reserved = { request, signature: Buffer.from(seller.signBytes(bytes)).toString('base64url') }; return reserved.signature; },
    reconcilePresentationSignature: request => Buffer.from(JSON.stringify({ ...request, ...(reserved ? { status: 'signed', signature: reserved.signature } : { status: 'unsigned' }) })) };
  const provider = createDevnetDemoAgreementContextProvider({ ...w.config, wallet, counterparty: null, now: () => Date.now(), monotonicNow: () => Date.now(),
    anchor: { ...w.anchor, publish: () => assert.fail('unexpected write'), verifyReceipt: () => 'valid' } });
  provider.bindCounterparty({
    counterparty, signedRecord, checkAnswer, prepareSellerAnswer, BASE_REQUIREMENT: base, endCheck: () => assert.fail('unexpected close'), possibleRequirements: () => new Map([[hash(base), base]]),
    directedVet: { saved: () => own, finish() { if (!own.signature) { own.signature = signature; own.receipt = receiptFor(signedRecord(own)); seen.fees++; } return own; } },
    expectedEvaluations: session => ({ ok: true, evaluations: { buyerAboutSeller: { session, subject: seller.claim, evaluator: buyer.claim, requirement: hash(base) } } }),
    deps: { nowMs: () => NOW, resolve: async () => null, resolveRecipe: async () => null, isRecipeSignerAuthorized: () => false, isVerifyResultSignerAuthorized: () => false,
      resolvePublicKey: value => value.signer, verify: verifyComponent, verifyAuthorityAttestation: () => 'unresolved' },
    receiptOf: record => ({ from: 'chain', receipt: receiptFor(record) }),
    otherSide: (_rows, [{ record }], _question, _deps, receiptOf) => ({ state: 'fetched', copies: [{ verification: { status: 'valid', record }, receipt: receiptOf(record).receipt }] }),
  });
  const control = new AbortController(), state = { open: true };
  const row = async () => (await w.store.entries()).map(([, value]) => value).find(value => value.jobId === jobId);
  return { ...clock, end: run => clock.end(run, undefined, () => seen.answered === true), seen, count, control, state, row, start: () => provider.resolveBuyer(input, { writable: () => state.open, signal: control.signal }) };
}

const wentOn = { challenges: 1, checkRecords: 1, signatures: 1, fees: 1, payments: 0 };
function check(t, w, result, questions) {
  t.diagnostic(JSON.stringify({ ...w.count(), endedAtMs: result.at }));
  assert.equal(result.error, undefined, result.error?.stack);
  assert.equal(result.value.disposition, 'present');
  assert.deepEqual(w.count(), { questions, ...wentOn });
  assert.equal(new Set(w.seen.questions.map(({ question }) => question)).size, 1);
}

for (const [seconds, questions] of [[13, 2], [35, 4], [60, 6], [200, 19]]) {
  test(`an answer that comes ${seconds} seconds after the first question lets the order go on`, async t => {
    // The buyer's line is open again at that moment; until then no try gets an answer.
    const w = await order(t, async (_n, give, { elapsed, wait }) => { const left = seconds * 1_000 - elapsed(); if (left > 0) await wait(left); return give(); });
    check(t, w, await w.end(w.start()), questions);
  });
}

test('a buyer that is away for 32 seconds finds the same question open', async t => {
  const w = await order(t, (_n, give, { elapsed }) => { const challenge = give(); return elapsed() < 32_000 ? never() : challenge; });
  check(t, w, await w.end(w.start()), 4);
  assert.deepEqual(w.seen.questions.map(({ at }) => at), [0, 11_000, 22_000, 33_000]);
});

test('no answer for 240 seconds ends the attempt with the error of a single try and asks nothing more', async t => {
  const w = await order(t, never), { error, at } = await w.end(w.start());
  t.diagnostic(JSON.stringify({ ...w.count(), endedAtMs: at, code: error.code, message: error.message }));
  assert.deepEqual([error.code, error.message, error.cause?.name], ['counterparty_vet_unavailable', 'counterparty issueChallenge failed', 'TimeoutError']);
  assert.equal(at, ATTEMPT_MS);
  assert.deepEqual(w.count(), { questions: 22, challenges: 0, checkRecords: 0, signatures: 0, fees: 1, payments: 0 });
  await w.advance(60_000);
  assert.equal(w.seen.questions.length, 22);
  assert.ok(w.seen.questions.every(({ signal }) => signal.aborted));
  const { issuance, presentation } = await w.row();
  assert.equal(JSON.parse(w.seen.questions[0].question).idempotencyKey, issuance.key);
  assert.equal(presentation, undefined);
});

for (const [name, when] of [['during a question', 15_000], ['in the pause between two questions', 10_500]]) for (const how of ['stopped', 'closed']) {
  test(`a seller ${how} ${name} asks nothing more`, async t => {
    const w = await order(t, never), run = w.start();
    run.catch(() => {});
    await w.advance(when);
    const asked = w.seen.questions.length;
    if (how === 'stopped') w.control.abort(new Error('TEST stopped')); else w.state.open = false;
    const { error } = await w.end(run);
    await w.advance(30_000);
    t.diagnostic(JSON.stringify({ ...w.count(), code: error.code }));
    assert.equal(error.code, 'not-pending');
    assert.deepEqual(w.count(), { questions: asked, challenges: 0, checkRecords: 0, signatures: 0, fees: 1, payments: 0 });
  });
}

test('what ends the record question at once ends the first question at once, and what does not is asked again', async t => {
  const { elapsed, end } = clockOf(t);
  const refused = code => () => { throw Object.assign(new Error('TEST refused'), { code }); };
  const session = { job: 'TEST-job', parties: { buyer: buyer.claim, seller: seller.claim } };
  for (const [name, answer, code, again] of [
    ['a refusal with a code of its own', refused('TEST-refused'), 'TEST-refused', false],
    ['no buyer verifier', refused('counterparty_vet_required'), 'counterparty_vet_required', false],
    // The seller's reply store gives a refusing status of the buyer no code of its own, so both questions go on.
    ['a refusing status', refused('counterparty_vet_unavailable'), 'counterparty_vet_unavailable', true],
    // An answer that is no challenge. The record question ends at once for an answer that is no record as well, with its own code.
    ['a wrong answer', () => ({ error: 'context_job_closed' }), 'seller_challenge_invalid', false],
  ]) {
    const asked = { record: 0, first: 0 }, start = elapsed(), deadlineMs = start + 35_000;
    const common = { job: { jobId: 'TEST-job', open: () => true }, monotonicNow: elapsed };
    await end(waitForCounterpartyRecord({ ...common, deadlineMs, request: {}, readRecord() { asked.record++; return answer(); } }), start + 50_000);
    const begun = elapsed();
    const { error } = await end(runSellerCounterpartyFlow({ ...common, attemptDeadlineMs: begun + 35_000, now: () => Date.now(), prepareSellerAnswer, identity: { presentedBy: seller.claim },
      evaluation: { evaluator: buyer.claim, subject: seller.claim, session }, state: { readPresentation: () => null, savePreparedPresentation: assert.fail },
      authorizeEffect() {}, issuanceKey: () => 'TEST-key', releaseIssuance: assert.fail, counterparty: { issueChallenge() { asked.first++; return answer(); } } }), begun + 50_000);
    t.diagnostic(JSON.stringify({ name, ...asked, code: error.code }));
    assert.equal(error.code, code, name);
    assert.deepEqual([asked.record > 1, asked.first > 1], [again, again], name);
  }
});

test('an answer to an earlier try is not taken for the open one', async t => {
  const foreign = { issuer: buyer.claim, seller: seller.claim, sessionNonce: 'f'.repeat(64) };
  // The first try answers after 13 seconds, two seconds into the second one, with another challenge. The second try answers at 16 seconds.
  const w = await order(t, async (n, give, { wait }) => {
    if (n === 1) { await wait(13_000); return { ...give(), ...foreign }; }
    await wait(5_000);
    return give();
  });
  const result = await w.end(w.start());
  check(t, w, result, 2);
  assert.equal((await w.row()).presentation.challenge.nonce, [...w.seen.challenges.values()][0].sessionNonce);
});

test('a challenge that has run out when its answer comes is released and refused as before', async t => {
  for (const late of [false, true]) await t.test(late ? 'on a repeated question' : 'on the first try', async t => {
    const w = await order(t, (n, give) => (late && n === 1 ? never() : { ...give(), expiresAt: Date.now() + 14_000 }));
    const { error } = await w.end(w.start());
    t.diagnostic(JSON.stringify({ ...w.count(), code: error.code, message: error.message }));
    assert.deepEqual([error.code, error.message], ['seller_challenge_invalid', 'buyer challenge expired before retention']);
    assert.deepEqual(w.count(), { questions: late ? 2 : 1, challenges: 1, checkRecords: 0, signatures: 0, fees: 1, payments: 0 });
    assert.equal((await w.row()).issuance, undefined);
  });
});

test('an ordinary order asks once for ten seconds, with the requests, texts and rows it had', async t => {
  const { elapsed, end, wait } = clockOf(t);
  for (const lateMs of [0, 13_000]) {
    const w = productionFixture(), requests = [], { counterparty } = w, start = elapsed();
    for (const method of ['issueChallenge', 'readRecord', 'evaluate']) {
      const answer = counterparty[method];
      counterparty[method] = async (input, { timeoutMs, maxBytes }) => {
        requests.push({ method, input, timeoutMs, maxBytes });
        if (lateMs) await wait(lateMs);
        return answer(input);
      };
    }
    const provider = createDevnetDemoAgreementContextProvider({ ...w.config, monotonicNow: elapsed });
    const { value, error, at } = await end(provider.resolveBuyer(w.input(), { writable: () => true }), start + 120_000,
      () => lateMs === 0 || requests.length === 0); // the real disk before the question takes no time of the clock
    const first = requests.filter(({ method }) => method === 'issueChallenge'), key = first[0].input.idempotencyKey;
    const text = JSON.stringify({ requests, value, error: error && [error.code, error.message], rows: await w.store.entries() }).replaceAll(key, 'TEST-key').replace(/"incarnation":"[^"]*"/g, '"incarnation":"TEST"')
      .replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, 'TEST-uuid');
    t.diagnostic(JSON.stringify({ lateMs, questions: first.length, requests: requests.length, signatures: w.controls.signs, checkRecords: w.seen.length, allHash: sha256Hex(text) }));
    assert.deepEqual(first, [{ method: 'issueChallenge', timeoutMs: TRY_MS, maxBytes: 65_536, input: { jobId: w.input().scope.jobId, buyer: buyer.claim, seller: seller.claim, idempotencyKey: key } }]);
    if (!lateMs) { assert.equal(error, undefined, error?.stack); assert.equal(value.disposition, 'present'); continue; }
    assert.deepEqual([error.code, error.message, at - start], ['counterparty_vet_unavailable', 'counterparty issueChallenge failed', TRY_MS]);
    assert.equal(requests.length, 1);
    assert.equal(w.controls.presentationSigns, 0);
  }
});
