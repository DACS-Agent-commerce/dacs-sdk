// The host's one readiness through its readers: the wire's stage admission (`world`), the challenge route's two admissions
// (`challengeWorld`) and the composed host's challenge, first context, purchase stages, admission transaction and bounded close.
// Drain refuses new purchases `seller_not_ready` and lets retained work finish; KILL refuses effects `seller_stopped`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { canonicalize, generateCanonicalJobId } from '@kynesyslabs/dacs';
import { DACS_SELLER_DISCOVERY_PATH, wireOperationId } from '@kynesyslabs/dacs/wire';
import { fixtureIdentityBundle } from './fixtures/listings.mjs';
import { challengeWorld } from './helpers/challenge-route-fixture.mjs';
import { contextCapability, contextHostFixture, holdReleaseAgain, presentContextAnswer } from './helpers/host-context-client.mjs';
import { fetchAsHost } from './helpers/listener-host.mjs';
import { proposalForInput } from './helpers/proposal-admission-fixture.mjs';
import { NOW, buyer, seller } from './helpers/protocol-fixture.mjs';
import { wireBuyer } from './helpers/wire-buyer.mjs';
import { PATHS, PIN, READINESS_CAUSES, continuingWorld, proposeJob, world } from './helpers/wire-routes-world.mjs';
import { agreementInput } from '../src/dacs/purchase-protocol.mjs';
import { sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import * as guard from '../src/kit-operation-guard.mjs';

const REQUEST_DEADLINE_MS = 15_000;
const UNITS_PER_SLOT = 17;
const BUYER = { claim: buyer.claim, sign: buyer.signBytes };
const SELLER = { claim: seller.claim, sign: seller.signBytes };
const jobOf = (label) => generateCanonicalJobId({ timestamp: NOW, entropy: createHash('sha256').update(String(label)).digest().subarray(0, 10) });
const digest = (label) => createHash('sha256').update(String(label)).digest('hex');
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};
const flush = async () => { for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setImmediate(resolve)); };
// Waits for `entered`, and fails at once when the request ends first.
const reached = (entered, request) => Promise.race([entered.promise, request.then((answer) => { throw new Error(`TEST the request ended before the work was reached: ${answer.status} ${answer.text}`); })]);
const refusal = (answer) => [answer.status, answer.signed, answer.body.error];
const NOT_READY = [503, true, 'seller_not_ready'];
const STOPPED = [503, true, 'seller_stopped'];

/** Rows of the composed host's transport store, read through a separate read-only handle. */
const storeRows = (f, sql, ...args) => {
  const db = new Database(join(f.dataDirectory, 'transport', 'transport.sqlite'), { readonly: true });
  try { return db.prepare(sql).all(...args).map((row) => ({ ...row })); } finally { db.close(); }
};
const challengeStates = (f, jobId) => storeRows(f, 'SELECT state FROM kit_challenges WHERE jobId = ?', jobId).map((row) => row.state);
const admissionRow = (f, jobId) => storeRows(f, 'SELECT state, record FROM kit_context_admissions WHERE jobId = ?', jobId)[0] ?? null;
const reservations = (f, jobId) => storeRows(f, 'SELECT route, class, state FROM kit_reservations WHERE jobId = ?', jobId);

/** The buyer's signed requests to a composed host: the challenge and context client, purchase stages, a state read and discovery. */
async function buyerOf(f, host) {
  const client = await f.buyerFor(host);
  const wire = await wireBuyer({ buyer: BUYER, seller: SELLER, listingPin: host.listingPin, clock: () => NOW });
  const send = async (path, body, jobId, agreementHash) => client.post(path, await wire.signRequest(path, body, { jobId, agreementHash }));
  return {
    client,
    // A proposal for a job with no admitted context: a new purchase.
    newProposal: async (jobId) => {
      const body = await proposalForInput(agreementInput({ jobId, listing: f.config.listing, buyerBundle: fixtureIdentityBundle(buyer, NOW), generatedAt: NOW }), seller.claim);
      return send(PATHS.proposals, body, jobId, body.transportIdentity.agreementHash);
    },
    // Admits the job's context now and returns its proposal, a retained purchase stage, to send later.
    admittedProposal: async (jobId) => {
      const body = await f.proposal(host, jobId);
      return { agreementHash: body.transportIdentity.agreementHash, send: () => send(PATHS.proposals, body, jobId, body.transportIdentity.agreementHash) };
    },
    commitment: (jobId, agreementHash) => send(PATHS.commitments, { jobId }, jobId, agreementHash),
    state: (jobId, agreementHash) => send(PATHS.state, { transportIdentity: { jobId, buyer: buyer.claim, seller: seller.claim, agreementHash } }, jobId, agreementHash),
    discovery: async () => {
      const response = await fetchAsHost()(host.url + DACS_SELLER_DISCOVERY_PATH);
      assert.equal(response.status, 200);
      return wire.verifyDiscovery(Buffer.from(await response.arrayBuffer()));
    },
  };
}

/**
 * A composed host over the fixture's own context capability, whose session admission waits on a gate for one job's first context, so
 * that dispatched request keeps close()'s serving window open. Every other job is admitted at once.
 */
async function hostHoldingWork(t, capabilityOverrides = null) {
  // Registered before the fixture's own cleanup, so a failed test lets the held work go before its hosts close.
  const heldJob = jobOf('held-work'), gate = deferred(), entered = deferred();
  t.after(() => gate.resolve());
  const f = await contextHostFixture(t), { sessionAdmission } = f.config;
  const holding = { ...sessionAdmission, admit: async (query) => {
    if (query?.jobId === heldJob) { entered.resolve(); await gate.promise; }
    return sessionAdmission.admit(query);
  } };
  // A capability over the fixture's seller contexts, with the callbacks in `capabilityOverrides` replaced.
  const resolveSeller = async ({ jobId }) => (f.contexts.has(jobId) ? { disposition: 'present', value: structuredClone(f.contexts.get(jobId)) } : { disposition: 'indeterminate', reason: 'TEST context unavailable' });
  const demDeliveryContext = capabilityOverrides === null ? f.config.demDeliveryContext : contextCapability({ resolveSeller, ...capabilityOverrides });
  const host = await f.start({ demDeliveryContext, sessionAdmission: holding }), b = await buyerOf(f, host);
  // Resolves `{ answer }` once the held request waits in its admission; `answer` settles after `release()`.
  const hold = async () => {
    const answer = b.client.requestContext(heldJob);
    await reached(entered, answer);
    return { answer };
  };
  return { f, host, b, hold, release: () => gate.resolve(), heldJob };
}

// ---------------------------------------------------------------- drain

test('under ordinary drain a new challenge, first context, proposal or commitment is refused seller_not_ready with no allocation, reservation or effect', async (t) => {
  // The wire's purchase stages over the real handler, store and coordinator.
  const w = await world(t), p = await proposeJob(w, 'drain-new');
  w.hold('draining', true);
  const rows = w.rows(), files = w.journalFiles();
  assert.deepEqual(refusal(await p.post()), NOT_READY, 'a new proposal');
  assert.deepEqual(refusal(await w.post(PATHS.commitments, { jobId: p.jobId }, { jobId: p.jobId, agreementHash: p.agreementHash })), NOT_READY, 'a new commitment');
  assert.deepEqual([w.rows(), w.journalFiles(), w.effects()], [rows, files, 0], 'no row, journal file or agent effect');

  // The challenge route's own admission.
  const c = await challengeWorld(t);
  c.state.ready = () => false;
  const challenge = await c.post(await c.sign());
  assert.deepEqual([challenge.status, challenge.body.error], [503, 'seller_not_ready']);
  assert.deepEqual(c.rows(), [], 'no challenge row');

  // The composed host while close() serves dispatched work: each new purchase reaches its route and is refused, signed.
  const h = await hostHoldingWork(t), issuedJob = jobOf('drain-issued'), newJob = jobOf('drain-challenge'), proposalJob = jobOf('drain-proposal');
  const issued = await h.b.client.challenge(issuedJob);
  assert.equal(issued.status, 200, issued.text);
  const held = await h.hold();
  const closing = h.host.close();
  await flush();
  assert.deepEqual(refusal(await h.b.client.challenge(newJob)), NOT_READY, 'a new challenge');
  assert.deepEqual(challengeStates(h.f, newJob), [], 'it issued no challenge');
  const context = await h.b.client.context(issuedJob, issued.body.sessionNonce);
  assert.deepEqual(refusal(context), NOT_READY, 'a first context over an issued challenge');
  assert.deepEqual([challengeStates(h.f, issuedJob), admissionRow(h.f, issuedJob)], [['issued'], null], 'the challenge stays issued and no admission row or allocation is made');
  const proposal = await h.b.newProposal(proposalJob);
  assert.deepEqual(refusal(proposal), NOT_READY, 'a new proposal');
  assert.deepEqual(reservations(h.f, proposalJob), [], 'it reserved nothing');
  assert.deepEqual(storeRows(h.f, 'SELECT jobId FROM kit_allocations WHERE jobId IN (?, ?, ?)', issuedJob, newJob, proposalJob), [], 'no allocation');
  h.release();
  assert.deepEqual(refusal(await held.answer), NOT_READY, 'a first context held in its admission as close began is refused the same way once released');
  assert.equal(admissionRow(h.f, h.heldJob), null);
  await closing;
});

test('during drain the authorized retained context, retry and next stage proceed through the reservation coordinator and no new challenge or purchase is admitted', async (t) => {
  // For the context job the provider reads its retained records back, so that accepted context's stored outcome can be answered again.
  const contextJob = jobOf('drain-context'), retainedJob = jobOf('drain-retained');
  const h = await hostHoldingWork(t, { recoverBuyer: async (body) => (body.scope.jobId === contextJob ? presentContextAnswer(body) : null) });
  const proposal = await h.b.admittedProposal(retainedJob);
  assert.equal(storeRows(h.f, 'SELECT state FROM kit_allocations WHERE jobId = ?', retainedJob)[0]?.state, 'live', 'the context is admitted and holds an allocation');
  const issued = await h.b.client.challenge(contextJob);
  assert.equal(issued.status, 200, issued.text);
  const signedContext = await h.b.client.signContext(contextJob, issued.body.sessionNonce);
  const first = await h.b.client.post(PATHS.context, signedContext);
  assert.deepEqual([first.status, first.signed], [200, true], first.text);
  const held = await h.hold();
  const setTimer = t.mock.method(globalThis, 'setTimeout'), clearTimer = t.mock.method(globalThis, 'clearTimeout');
  // The explicit drain first: it ends the connections that owe nothing, so each request below arrives on a new connection.
  await h.host.drain();
  assert.equal(h.host.phase(), 'draining');

  const answer = await proposal.send();
  assert.deepEqual([answer.status, answer.signed], [200, true], answer.text);
  assert.ok(answer.body.contribution, `the agent signed its contribution: ${answer.text}`);
  assert.deepEqual(reservations(h.f, retainedJob).filter((row) => row.route === PATHS.proposals).map((row) => row.class), ['purchase'],
    'the stage was charged once, to its own allocation, through the coordinator');
  assert.deepEqual(storeRows(h.f, 'SELECT status FROM kit_ordinary_completions WHERE route = ?', PATHS.proposals), [{ status: 200 }], 'and its attempt was completed');
  const retry = await proposal.send();
  assert.deepEqual([retry.status, retry.signed], [200, true], `the same stage sent again is answered: ${retry.text}`);
  const contextRecords = () => [admissionRow(h.f, contextJob), reservations(h.f, contextJob), storeRows(h.f, 'SELECT state FROM kit_allocations WHERE jobId = ?', contextJob)];
  const recordsBefore = contextRecords();
  const replay = await h.b.client.post(PATHS.context, signedContext);
  assert.deepEqual([replay.status, replay.signed, replay.text], [first.status, true, first.text], 'the accepted context sent again is answered with its stored signed outcome');
  assert.deepEqual(contextRecords(), recordsBefore, 'and it changed no admission row, reservation or allocation');
  assert.deepEqual(refusal(await h.b.client.challenge(jobOf('drain-other'))), NOT_READY, 'a new job in the same window is refused');
  let closed = false;
  const closing = h.host.close().then(() => { closed = true; });
  await flush();
  assert.equal(closed, false, 'close waits while the held work keeps its window open');

  h.release();
  assert.deepEqual(refusal(await held.answer), NOT_READY, 'the held new purchase itself ends refused');
  await closing;
  const deadline = setTimer.mock.calls.find((call) => call.arguments[1] === REQUEST_DEADLINE_MS);
  assert.ok(deadline, 'the serving window armed its deadline');
  assert.ok(clearTimer.mock.calls.some((call) => call.arguments[0] === deadline.result), 'and cancelled it when the held work ended');
});

test('close() with dispatched work still held closes the listener at the 15,000 ms request deadline, and a later request reaches no handler', async (t) => {
  const h = await hostHoldingWork(t), lateJob = jobOf('late-arrival');
  const held = await h.hold();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const closing = h.host.close();
  await flush();
  assert.deepEqual(refusal(await h.b.client.challenge(jobOf('before-deadline'))), NOT_READY, 'before the deadline the listener still serves');
  t.mock.timers.tick(REQUEST_DEADLINE_MS);
  await flush();
  t.mock.timers.reset();
  await assert.rejects(h.b.client.challenge(lateJob), 'the closed listener answers nothing a buyer can read');
  assert.deepEqual(challengeStates(h.f, lateJob), [], 'and no route saw the request');
  h.release();
  assert.deepEqual(refusal(await held.answer), NOT_READY, 'the held request is still answered after the listener closed');
  await closing;
});

test('during drain a mismatched scope is refused with its own admission code and an exhausted slot charges general capacity or answers peer_store_capacity, never seller_not_ready', async (t) => {
  // A purchase whose context settled with success and whose allocation is live; `spent` units of its proposals slot are charged already.
  const allocatedWorld = async (label, { maxRecords, spent }) => {
    const w = await world(t, { maxRecords, allocatedStages: true }), p = await proposeJob(w, label), internals = sellerStoreInternals(w.handle.store);
    const allocation = internals.transaction(() => w.handle.capacity.allocateWithin({ jobId: p.jobId, buyer: buyer.claim, seller: seller.claim, listingPin: PIN }));
    internals.db.prepare('INSERT INTO kit_context_admissions (jobId, buyer, admittedAt, state, rev, record) VALUES (?, ?, ?, ?, ?, ?)')
      .run(p.jobId, buyer.claim, NOW, 'settled', 3, JSON.stringify({ jobId: p.jobId, buyer: buyer.claim, seller: seller.claim, listingPin: PIN, state: 'settled', contextOutcome: 'success' }));
    internals.db.prepare('INSERT OR IGNORE INTO kit_job_holds VALUES (?, ?, ?, ?, ?)').run(p.jobId, buyer.claim, seller.claim, canonicalize(PIN), 1);
    for (let n = 0; n < spent; n++) {
      internals.db.prepare(`INSERT INTO kit_reservations (key, buyer, jobId, operationId, route, allocationId, class, requestHash, at, state, rev)
        VALUES (?, ?, ?, ?, ?, ?, 'purchase', ?, ?, 'completed', 2)`).run(digest(`${label}-spent-${n}`), buyer.claim, p.jobId,
        wireOperationId({ seller: seller.claim, jobId: p.jobId, path: PATHS.proposals }), PATHS.proposals, allocation.allocationId, digest('request'), NOW);
    }
    w.hold('draining', true);
    return { w, p };
  };
  const generalCharges = (w, jobId) => {
    const db = sellerStoreInternals(w.handle.store).db;
    return db.prepare("SELECT count(*) AS n FROM kit_reservations WHERE jobId = ? AND class = 'general'").get(jobId).n;
  };

  const mismatched = await allocatedWorld('drain-mismatch', { maxRecords: 1000, spent: 0 });
  const rows = mismatched.w.rows();
  const wrong = await mismatched.p.post({ agreementHash: digest('another Agreement') });
  assert.equal(wrong.status >= 400 && wrong.status < 500, true, wrong.text);
  assert.notEqual(wrong.body.error, 'seller_not_ready', 'the mismatch keeps its own code');
  assert.deepEqual(mismatched.w.rows(), rows, 'and changes nothing');

  const general = await allocatedWorld('drain-exhausted', { maxRecords: 5 * UNITS_PER_SLOT + 1, spent: UNITS_PER_SLOT });
  const admitted = await general.p.post();
  assert.equal(admitted.status, 200, `an exhausted slot is admitted as general capacity: ${admitted.text}`);
  assert.equal(generalCharges(general.w, general.p.jobId), 1);

  const full = await allocatedWorld('drain-full', { maxRecords: 5 * UNITS_PER_SLOT, spent: UNITS_PER_SLOT });
  const refused = await full.p.post();
  assert.deepEqual([refused.status, refused.body.error], [503, 'peer_store_capacity'], 'with no general unit free it is refused for capacity');
  assert.equal(generalCharges(full.w, full.p.jobId), 0);
});

test('state, buyer-copy and payment continuation proceed while not ready', async (t) => {
  const w = await continuingWorld(t);
  for (const cause of READINESS_CAUSES) w.hold(cause, true);
  assert.equal(w.readiness.current().ready, false);
  for (const path of [PATHS.state, PATHS.bundleBuyerCopy, PATHS.payments]) {
    const answer = await w.request(path);
    assert.deepEqual([answer.status, answer.signed], [200, true], `${path}: ${answer.text}`);
  }
  assert.equal(w.agent.calls.payments, 1, 'the payment continuation reached the agent');
});

// ---------------------------------------------------------------- one readiness

test('every ready argument the handler passes comes from readiness.current', async (t) => {
  // The wire's stage admission: each cause alone refuses a new proposal, and letting it go admits the next one.
  const w = await world(t);
  for (const cause of READINESS_CAUSES) {
    const p = await proposeJob(w, `one-cause-${cause}`);
    w.hold(cause, true);
    assert.deepEqual(w.readiness.current().causes, [cause]);
    assert.deepEqual(refusal(await p.post()), NOT_READY, cause);
    w.hold(cause, false);
    assert.equal((await p.post()).status, 200, `${cause} let go`);
  }

  // The challenge route reads readiness at each of its two admissions.
  for (const failing of [1, 2]) {
    const c = await challengeWorld(t);
    let reads = 0;
    c.state.ready = () => ++reads !== failing;
    const answer = await c.post(await c.sign());
    assert.deepEqual([answer.status, answer.body.error, reads], [503, 'seller_not_ready', failing], `admission ${failing}`);
    assert.deepEqual(c.rows(), []);
  }

  // The composed host: a failed compensation holds back no other order, and a pending hold release holds kit_admission_cleanup_pending.
  // A challenge issued before it, and a new one after it.
  {
    const failing = jobOf('cleanup-failed'), issuedJob = jobOf('cleanup-issued'), f = await contextHostFixture(t);
    const host = await f.start({ demDeliveryContext: contextCapability({ resolveBuyer: async (input, options) => {
      if (input.scope.jobId === failing) { options.writable(); throw new Error('TEST the Vet readback failed'); }
      return presentContextAnswer(input);
    } }) });
    const b = await buyerOf(f, host);
    const issued = await b.client.challenge(issuedJob);
    assert.equal(issued.status, 200, issued.text);
    assert.equal((await b.client.requestContext(failing)).status >= 500, true);
    assert.equal(admissionRow(f, failing).state, 'compensating');
    const beside = jobOf('cleanup-beside'), besideAnswer = await b.client.requestContext(beside);
    assert.equal(besideAnswer.status, 200, `another order goes on beside the compensating row: ${besideAnswer.text}`);
    assert.equal(admissionRow(f, failing).state, 'compensating', 'whose own row stays');
    await holdReleaseAgain(f.dataDirectory, beside);
    const newJob = jobOf('cleanup-new');
    assert.deepEqual(refusal(await b.client.challenge(newJob)), NOT_READY, 'a new buyer\'s challenge');
    assert.deepEqual(challengeStates(f, newJob), [], 'no challenge row');
    assert.deepEqual(refusal(await b.client.context(issuedJob, issued.body.sessionNonce)), NOT_READY, 'a first context');
    assert.deepEqual([challengeStates(f, issuedJob), admissionRow(f, issuedJob)], [['issued'], null], 'refused before the ledger\'s attempt: the challenge stays issued, unfailed, and no row exists');
  }

  // The composed host's admission transaction: the journal directory replaced while the first context waits in its admission.
  for (const replaced of [true, false]) {
    const f = await contextHostFixture(t), gate = deferred(), entered = deferred(), { sessionAdmission } = f.config;
    const held = { ...sessionAdmission, admit: async (query) => { entered.resolve(); await gate.promise; return sessionAdmission.admit(query); } };
    const host = await f.start({ sessionAdmission: held }), b = await buyerOf(f, host), jobId = jobOf(`journal-${replaced}`);
    const pending = b.client.requestContext(jobId);
    await reached(entered, pending);
    if (replaced) {
      renameSync(join(f.dataDirectory, 'wire-journal'), join(f.dataDirectory, 'wire-journal-aside'));
      mkdirSync(join(f.dataDirectory, 'wire-journal'), { mode: 0o700 });
    }
    gate.resolve();
    const answer = await pending;
    if (replaced) {
      assert.deepEqual(refusal(answer), NOT_READY, 'a replaced journal directory holds journal_unavailable');
      assert.equal(admissionRow(f, jobId), null, 'no admission row');
    } else assert.equal(answer.status, 200, `the control is admitted: ${answer.text}`);
  }

  // The composed host re-held after start: kit_operation_guard_off refuses a new proposal, and the switch back admits it again.
  {
    t.after(() => guard.setKitOperationGuardForTest('testnet-tp1'));
    const f = await contextHostFixture(t), host = await f.start(), b = await buyerOf(f, host), jobId = jobOf('guard-reheld');
    guard.setKitOperationGuardForTest('off');
    const refused = await b.newProposal(jobId);
    guard.setKitOperationGuardForTest('testnet-tp1');
    assert.deepEqual([refused.status, refused.body.error], [503, 'seller_not_ready'], refused.text);
    const again = await b.newProposal(jobId);
    assert.notEqual(again.body.error, 'seller_not_ready', `with the guard admitted readiness lets the proposal on: ${again.text}`);
  }

  // An ordinary completed context clears its pending release on its own, with no sweep, and the host admits the next buyer.
  {
    const f = await contextHostFixture(t), host = await f.start(), b = await buyerOf(f, host), jobId = jobOf('completed'), next = jobOf('completed-next');
    assert.equal((await b.client.requestContext(jobId)).status, 200);
    const cleanup = () => JSON.parse(admissionRow(f, jobId).record).cleanup;
    for (let turn = 0; turn < 200 && (cleanup().releasePending !== false || cleanup().cause !== null); turn++) await flush();
    assert.deepEqual([admissionRow(f, jobId).state, cleanup().releasePending, cleanup().cause], ['settled', false, null]);
    assert.equal((await b.client.requestContext(next)).status, 200, 'the next buyer is admitted');
  }
});

// ---------------------------------------------------------------- KILL and drain

test('under KILL discovery is signed with ready false, every effect route answers the signed seller_stopped refusal and read routes answer, while drain alone answers seller_not_ready to new purchases only', async (t) => {
  const h = await hostHoldingWork(t), kill = join(h.f.dataDirectory, 'KILL');
  const readJob = jobOf('kill-read'), retainedJob = jobOf('kill-retained'), issuedJob = jobOf('kill-issued');
  const read = await h.b.admittedProposal(readJob);
  assert.equal((await read.send()).status, 200);
  const retained = await h.b.admittedProposal(retainedJob);
  const issued = await h.b.client.challenge(issuedJob);
  assert.equal((await h.b.discovery()).ready, true);

  writeFileSync(kill, '');
  const charges = storeRows(h.f, 'SELECT count(*) AS n FROM kit_reservations')[0].n;
  assert.equal((await h.b.discovery()).ready, false, 'discovery is signed under KILL with ready false');
  assert.deepEqual(refusal(await h.b.client.challenge(jobOf('kill-challenge'))), STOPPED, 'a new challenge');
  assert.deepEqual(refusal(await h.b.client.context(issuedJob, issued.body.sessionNonce)), STOPPED, 'a first context');
  assert.deepEqual(refusal(await h.b.newProposal(jobOf('kill-proposal'))), STOPPED, 'a new proposal');
  assert.deepEqual(refusal(await retained.send()), STOPPED, 'a retained purchase stage');
  assert.deepEqual(refusal(await h.b.commitment(readJob, read.agreementHash)), STOPPED, 'a commitment');
  const state = await h.b.state(readJob, read.agreementHash);
  assert.deepEqual([state.status, state.signed], [200, true], `the state read answers: ${state.text}`);
  assert.equal(storeRows(h.f, 'SELECT count(*) AS n FROM kit_reservations')[0].n, charges, 'nothing was reserved under KILL');

  rmSync(kill);
  const held = await h.hold();
  const closing = h.host.close();
  await flush();
  assert.equal((await h.b.discovery()).ready, false, 'drain alone also publishes ready false');
  assert.deepEqual(refusal(await h.b.client.challenge(jobOf('drain-challenge'))), NOT_READY, 'drain refuses a new challenge not-ready');
  assert.deepEqual(refusal(await h.b.newProposal(jobOf('drain-proposal'))), NOT_READY, 'and a new proposal');
  const continued = await retained.send();
  assert.deepEqual([continued.status, continued.signed], [200, true], `drain alone lets the retained stage go on: ${continued.text}`);
  h.release();
  await held.answer;
  await closing;
});
