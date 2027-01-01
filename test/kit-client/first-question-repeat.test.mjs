// The seller's first question to the buyer, a fresh challenge, between the two real sides: the buyer's own reply loop, purchase store
// and challenge store, and the seller's own reply store, message limit and counterparty flow. Only the line between them, the clock,
// the buyer's record and the seller's saved row are test code. No seller program runs, and no time is waited for.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import timers from 'node:timers/promises';

await import('../wire/privateProfile.mjs');
const { BASE_REQUIREMENT, canonicalize, contentHash, expectedEvaluations, identityBundleHash, sha256Hex } = await import('@kynesyslabs/dacs');
const { DACS_SELLER_HTTP_PATHS: routes, DACS_SELLER_SESSION_PATHS: paths } = await import('@kynesyslabs/dacs/wire');
const { openReplies } = await import('../../packages/dacs-seller/test/helpers/seller-replies-store.mjs');
const { ENDPOINT, NOW, buyer, seller } = await import('../../packages/dacs-seller/test/helpers/session-answer-world.mjs');
const { FIXTURE_PROFILE } = await import('../../packages/dacs-seller/test/helpers/wire-authority-fixture.mjs');
const { checkAnswer, prepareSellerAnswer } = await import('../../packages/dacs-seller/src/dacs/seller-presentation.mjs');
const { runSellerCounterpartyFlow } = await import('../../packages/dacs-seller/src/devnet-demo/agreement-context.mjs');
const { openWorld, presentationOf } = await import('../../packages/dacs-client/test/helpers/buyer-presentation-world.mjs');
const { createBuyerReplies } = await import('../../packages/dacs-client/src/dacs/seller-replies.mjs');
const { createSellerRequestRecords } = await import('../../packages/dacs-client/src/dacs/protocol-purchases.mjs');
const { createSellerSessionCommandClient } = await import('../../packages/dacs-client/src/dacs/seller-session-command-client.mjs');
const { sessionRequestKey } = await import('../../packages/dacs-client/src/dacs/seller-session-records.mjs');

const MINUTE = 60_000, WAIT_MS = 240_000, TRY_MS = 10_000, accountId = 'TEST-one';
// The mocked clock drives the module's own member, not a name imported from it.
const delay = (ms, signal) => timers.setTimeout(ms, undefined, { signal });
const partyOf =({ claim, address, signBytes }) => ({ claim, address, sign: message => Buffer.from(signBytes(Buffer.from(message))).toString('base64url') });
const parties = { buyer: partyOf(buyer), seller: partyOf(seller), stranger: partyOf(seller) };

async function twoSides(t, { orderMs = 60 * MINUTE } = {}) {
  const line = { before: async () => {}, stop: new AbortController(), buyers: [] };
  // Before the stores are closed: nothing of this order runs on into the next test.
  t.after(async () => { line.stop.abort(); for (const { control, end } of line.buyers) { control.abort(); await end; } });
  const s =await openReplies(t), { jobId, capability, delegation } = s.request, begin = s.request.requestId.replace(/-reply-1$/, '');
  s.db.prepare('INSERT INTO kit_purchase_profiles VALUES (?, ?, ?)').run(jobId, canonicalize(FIXTURE_PROFILE), NOW);
  const dir = mkdtempSync(join(tmpdir(), 'first-question-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const time = { now: NOW, uncertainty: 0 }, b = await openWorld({ path: join(dir, 'purchases.sqlite'), time, parties }).present();
  t.after(() => b.close());

  // The buyer's order: its context command is saved and open.
  const commandId = randomUUID(), expiresAt = NOW + orderMs, scope = { jobId, buyer: buyer.claim, seller: seller.claim };
  const terms = { buyer: { wallet: buyer.address }, seller: { claim: seller.claim }, protocol: { partyCheck: 'two-sided', jobId, requirement: BASE_REQUIREMENT } };
  const command = { path: paths.commands, bodyB64: Buffer.from('{}').toString('base64url') };
  const { operation } = b.ops.createIdempotent({ accountId, kind: 'purchase', status: 'agreement_pending', jobId, terms, termsHash: contentHash(terms),
    idempotencyKey: begin, request: { idempotencyKey: begin }, expiresAt: new Date(expiresAt).toISOString(), state: { protocol: {
      session: 'vet-pending', stage: 'identity', contextAcceptance: { requestId: commandId }, sessionCommandCapability: { token: capability, expiresAt: NOW + 60 * MINUTE },
      sessionBegin: { scope: { ...scope, expiresAt: NOW + 60 * MINUTE }, requestId: begin, approvalSnapshot: { purchaseId: 'TEST', buyer: buyer.claim, bindingDigest: 'a'.repeat(64),
        signedRev: null, approved: null, originalDeadline: NOW + 60 * MINUTE, currentDeadline: NOW + 60 * MINUTE, expiresAt: NOW + 60 * MINUTE } },
      sessionDelegation: delegation, delegatedCommandHandoffs: { [commandId]: { stage: 'pending', route: routes.context } },
      sellerRequests: { [sessionRequestKey(commandId)]: command } } } });
  const { id } = operation;

  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW });
  const elapsed = () => Date.now() - NOW;
  async function advance(ms) {
    for (let left = ms; left > 0; left -= 250) {
      t.mock.timers.tick(250);
      s.clock.time = time.now = Date.now();
      for (let i = 0; i < 12; i++) await new Promise(setImmediate);
    }
  }

  // What both sides did. A question is what the seller's flow asks, a poll what the buyer sends.
  const seen = { questions: [], polls: [], refused: [], answers: 0, records: 0, signatures: 0, checks: 0 };
  let record = null;
  function startBuyer() {
    const control = new AbortController();
    const clientFor = initial => {
      let current = initial;
      const requestRecords = createSellerRequestRecords({ db: b.db, ops: b.ops, holder: { get: () => current, set: value => { current = value; } }, now: () => Date.now(),
        transaction: (_, work) => b.transaction(work) });
      const connector = { async send(call) {
        call.beforeTransmit();
        const body = JSON.parse(call.body);
        await line.before(body, control);
        seen.polls.push({ at: elapsed(), id: Number(body.requestId.split('-').at(-1)), status: body.answer?.status, error: body.answer?.body.error, nonce: body.answer?.body.sessionNonce });
        try {
          const answer = await s.send(body, control.signal);
          return { status: answer.status, body: answer.bodyBytes, headers: { 'x-dacs-session-answer': answer.proofHeader } };
        } catch (error) {
          seen.refused.push({ at: elapsed(), code: error.code });
          return { status: error.status ?? 503, body: Buffer.from(canonicalize({ error: error.code ?? 'unknown' })), headers: {} };
        }
      } };
      return createSellerSessionCommandClient({ endpoint: ENDPOINT, seller: seller.claim, connector, requestRecords, now: () => Date.now(),
        admission: { binding: {}, currentLocal: () => ({}) }, assertNotStopped: requestRecords.assertNotStopped });
    };
    const replies = createBuyerReplies({ db: b.db, ops: b.ops, clock: () => ({ ...time }), clientFor });
    const end = replies({ operation: b.ops.get(accountId, id), presentation: b, signal: control.signal, savedRecord: () => record, signedRecord() {
      assert.equal(record, null);
      seen.records++;
      return record = { jobId, evaluatedParty: seller.claim, bundleHash: identityBundleHash(b.accepted(jobId).presented.bundle), requirementHash: sha256Hex(canonicalize(BASE_REQUIREMENT)) };
    } }).then(refusal => ({ refusal }), error => ({ error }));
    line.buyers.push({ control, end });
    return { control, end };
  }

  // The seller's attempt. Its saved row is an object here; the two-sided kit flow, the buyer's port and the checks are the product's.
  const { session, requirements } = b.jobs.read(jobId), { evaluations: { buyerAboutSeller: evaluation } } = expectedEvaluations(session, requirements);
  const identity = { bundleVersion: '1', presentedBy: seller.claim, claims: [{ ref: seller.claim }] };
  const row = { key: null, presentation: null };
  const call = method => async (input, { signal } = {}) => {
    if (method === 'issueChallenge') seen.questions.push({ at: elapsed(), key: input.idempotencyKey, text: canonicalize(input) });
    const limit = AbortSignal.any([signal, line.stop.signal].filter(Boolean)), timer = new AbortController();
    const timeout = delay(TRY_MS, timer.signal).then(() => { throw new DOMException('counterparty deadline expired', 'TimeoutError'); });
    try { return await Promise.race([s.counterparty[method](structuredClone(input), { signal: limit }), timeout]); } catch (cause) {
      throw Object.assign(new Error(`counterparty ${method} failed`, { cause }), { code: 'counterparty_vet_unavailable' });
    } finally { timer.abort(); timeout.catch(() => {}); }
  };
  const startSeller = (changes = {}) => runSellerCounterpartyFlow({
    job: { jobId, open: () => !line.stop.signal.aborted }, signal: line.stop.signal, evaluation, identity, requirement: BASE_REQUIREMENT,
    counterparty: { issueChallenge: call('issueChallenge') }, readRecord: call('readRecord'), evaluate: request => { seen.checks++; return call('evaluate')(request); },
    now: () => Date.now(), prepareSellerAnswer, checkAnswer, authorizeEffect() {}, guard() {},
    issuanceKey: () => (row.key ??= randomUUID()), releaseIssuance() { row.key = null; }, usableChallenge: challenge => (challenge.until ?? challenge.expiresAt) - Date.now() >= 15_000,
    state: { readPresentation: () => row.presentation, savePreparedPresentation: (_job, value) => (row.presentation = value) },
    signPresentation(_job, { bundle }) { seen.signatures++; return presentationOf(parties.seller, bundle.sessionNonce); },
    unattempted: read => read?.status === 'unattempted', possibleRequirements: () => new Map([[sha256Hex(canonicalize(BASE_REQUIREMENT)), BASE_REQUIREMENT]]),
    otherSide: (_rows, [arrived]) => arrived, ...changes,
  }).then(({ side }) => ({ side, at: elapsed() }), error => ({ error, at: elapsed() }));
  async function until(run, maxMs) {
    let result;
    run.then(value => { result = value; });
    for (let waited = 0; waited < maxMs && !result; waited += 250) await advance(250);
    return result ?? { error: new Error('nothing came back in ' + maxMs + ' ms') };
  }
  const challenges = () => b.rows({ id });
  return { s, b, id, seen, line, row, startBuyer, startSeller, until, advance, elapsed, challenges, call, jobId,
    sellerPlaces: () => s.db.prepare('SELECT count(*) AS n FROM kit_refused_messages').get().n,
    requests: () => Object.keys(b.ops.get(accountId, id).state.protocol.sellerRequests).length,
    ask: () => call('issueChallenge')({ jobId, buyer: buyer.claim, seller: seller.claim, idempotencyKey: row.key ??= randomUUID() }) };
}

// One order went on: one challenge at the buyer, one signature of the seller, one check and one record of the buyer.
function wentOn(w, result) {
  assert.equal(result.error, undefined, result.error?.stack);
  assert.equal(result.side.evaluatedParty, seller.claim);
  const { seen } = w;
  assert.deepEqual({ challenges: w.challenges().map(({ state }) => state), records: seen.records, checks: seen.checks, signatures: seen.signatures,
    keys: new Set(seen.questions.map(({ text }) => text)).size }, { challenges: ['accepted'], records: 1, checks: 1, signatures: 1, keys: 1 });
}
const counts = (t, w) => t.diagnostic(JSON.stringify({ questions: w.seen.questions.length, polls: w.seen.polls.length, challenges: w.challenges().length, checkRecords: w.seen.records,
  sellerSignatures: w.seen.signatures, refusedPolls: w.seen.refused.map(({ code }) => code), feesAndPayments: 0 }));

// This holds without any change of the product: the two sides answer a repeated first question like this today.
// 11.5 seconds always meet the next question. 10.25 seconds also meet the pause between two questions, where a late answer is refused as
// expired: that takes one of the 20 places of a minute on both sides, at most once for each question.
for (const needs of [11_500, 10_250]) test(`the buyer answers the same first question for 240 seconds with its one saved challenge and reaches no limit (${needs} ms)`, { timeout: 300_000 }, async t => {
  const w = await twoSides(t), answers = new Map(), most = { buyer: 0, seller: 0 };
  w.line.before = async ({ requestId, answer }, { signal }) => { if (answer && !answers.has(requestId)) { answers.set(requestId, answer); await delay(needs, signal); } };
  const run = w.startBuyer();
  while (w.elapsed() < WAIT_MS) {
    assert.equal((await w.until(w.ask().then(() => ({}), error => ({ error })), 12_000)).error?.code, 'counterparty_vet_unavailable');
    await w.advance(1_000);
    most.buyer = Math.max(most.buyer, w.b.places());
    most.seller = Math.max(most.seller, w.sellerPlaces());
  }
  const { questions, refused, polls } = w.seen, given = [...answers.values()];
  t.diagnostic(JSON.stringify({ questions: questions.length, answers: given.length, polls: polls.length, challenges: w.challenges().length, refusedPolls: refused.length,
    mostBuyerPlaces: most.buyer, mostSellerPlaces: most.seller, savedRequests: w.requests() }));
  assert.ok(questions.length >= 21, String(questions.length));
  assert.ok(given.length >= 10, String(given.length));
  assert.deepEqual(given.filter(({ status }) => status !== 200), []);
  assert.equal(new Set(given.map(({ body }) => canonicalize(body))).size, 1);
  assert.deepEqual(w.challenges().map(({ state, position, nonce }) => [state, position, nonce]), [['issued', 1, given[0].body.sessionNonce]]);
  assert.deepEqual(refused.filter(({ code }) => code !== 'seller_session_answer_expired'), []);
  assert.ok(most.buyer <= 6 && most.seller <= 6, JSON.stringify(most));
  // The buyer's loop is still asking, so none of its own limits ended it.
  assert.equal(await Promise.race([run.end, Promise.resolve('still asking')]), 'still asking');
});

for (const late of [13_000, 35_000, 60_000, 200_000]) {
  test(`a first answer that arrives ${late / 1000} seconds late still lets the order go on`, { timeout: 300_000 }, async t => {
    const w = await twoSides(t);
    let held = false;
    w.line.before = async ({ answer }, { signal }) => { if (answer && !held) { held = true; await delay(late, signal); } };
    w.startBuyer();
    const result = await w.until(w.startSeller(), WAIT_MS + 20_000);
    counts(t, w);
    wentOn(w, result);
    assert.ok(w.seen.questions.length > late / (TRY_MS + 2_000), String(w.seen.questions.length));
  });
}

test('a buyer that was away for 32 seconds answers with its saved answer and the order goes on', { timeout: 300_000 }, async t => {
  const w = await twoSides(t);
  const gone = Promise.withResolvers();
  // The answer is saved, and the buyer's program ends before it is sent.
  w.line.before = async ({ answer }, control) => { if (answer) { control.abort(); gone.resolve(); throw new Error('the program ended'); } };
  const first = w.startBuyer(), run = w.startSeller();
  await w.until(gone.promise.then(() => true), 9_000);
  await first.end;
  const saved = w.requests(), [challenge] = w.challenges();
  assert.equal(challenge.state, 'issued');
  w.line.before = async () => {};
  await w.advance(32_000);
  assert.equal(w.requests(), saved);
  w.startBuyer();
  const result = await w.until(run, WAIT_MS);
  counts(t, w);
  wentOn(w, result);
  assert.equal(w.challenges()[0].nonce, challenge.nonce);
});

test('a late answer to an earlier try only fetches the open question and is never taken for it', { timeout: 300_000 }, async t => {
  const w = await twoSides(t);
  let held = false;
  const taken = [];
  w.line.before = async (body, { signal }) => { if (body.answer && !held) { held = true; await delay(13_000, signal); } };
  w.startBuyer();
  const result = await w.until(w.startSeller({ prepareSellerAnswer(challenge, options) { taken.push(challenge.sessionNonce); return prepareSellerAnswer(challenge, options); } }), WAIT_MS);
  counts(t, w);
  wentOn(w, result);
  assert.deepEqual(taken, [w.challenges()[0].nonce]);
});

// A port that does not listen to the stop: every try answers 3 seconds after it was stopped.
async function withDeafPort(t) {
  const w = await twoSides(t), port = { running: 0, most: 0, stops: [], prepared: 0, open: true };
  const issueChallenge = (_question, { signal }) => new Promise(resolve => {
    port.most = Math.max(port.most, ++port.running);
    signal.addEventListener('abort', () => {
      port.stops.push(w.elapsed());
      setTimeout(() => { port.running--; resolve({ sessionNonce: 'TEST-late' }); }, 3_000);
    }, { once: true });
  });
  const run = w.startSeller({ counterparty: { issueChallenge }, prepareSellerAnswer() { port.prepared++; throw new Error('a late answer was used'); },
    job: { jobId: w.jobId, open: () => port.open && !w.line.stop.signal.aborted } }).then(result => ({ ...result, running: port.running }));
  // The clock moves only once the question is asked.
  for (let i = 0; i < 100 && !port.running; i++) await new Promise(setImmediate);
  return { w, port, run };
}
function nothingUsed({ w, port }, result) {
  assert.equal(result.running, 0, 'the flow ended while its question was still running');
  assert.deepEqual({ most: port.most, prepared: port.prepared, saved: w.row.presentation, signatures: w.seen.signatures, checks: w.seen.checks },
    { most: 1, prepared: 0, saved: null, signatures: 0, checks: 0 });
}

for (const [name, stop, stoppedAt] of [
  ['stopped from outside', ({ w }) => w.line.stop.abort(), 1_000],
  ['whose order was closed', ({ port }) => { port.open = false; }, TRY_MS],
]) test(`a first question ${name} is waited for until it has ended, and its late answer is not used`, { timeout: 300_000 }, async t => {
  const deaf = await withDeafPort(t);
  await deaf.w.advance(1_000);
  stop(deaf);
  const result = await deaf.w.until(deaf.run, 30_000);
  assert.equal(result.error?.code, 'not-pending', result.error?.stack);
  assert.deepEqual(deaf.port.stops, [stoppedAt]);
  assert.equal(result.at, stoppedAt + 3_000);
  nothingUsed(deaf, result);
});

test('no first question starts or outlives the 240 seconds while an earlier try still runs', { timeout: 300_000 }, async t => {
  const deaf = await withDeafPort(t), result = await deaf.w.until(deaf.run, WAIT_MS + 20_000);
  assert.equal(result.error?.code, 'counterparty_vet_unavailable', result.error?.stack);
  assert.ok(deaf.port.stops.length > 1, String(deaf.port.stops.length));
  assert.equal(deaf.port.stops.at(-1), WAIT_MS);
  nothingUsed(deaf, result);
});
