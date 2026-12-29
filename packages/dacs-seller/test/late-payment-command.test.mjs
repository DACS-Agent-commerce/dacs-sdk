// The late payment report of the command path (seller-delegated-command.mjs) on its own: who may start one, how many run at once, how
// long each step waits, what its refusals show and when an order's units are given back. The agent, the capability gates and the seller
// key are stand-ins; the clock of the waits is the test's. The same path on a real host is tested in dacs-client/test/late-payment-report.test.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { completeWireEffect, DACS_SELLER_HTTP_PATHS, inspectWireOperation, openWireRequestJournal, wireOperationBinding, wireOperationId } from '@kynesyslabs/dacs/wire';
import { reserveEffectRequest } from '../../../dist/wire/envelope.js';
import { journalStore } from '../../../dist/wire/journal.js';
import { createDelegatedCommand } from '../src/dacs/seller-delegated-command.mjs';
import { paymentReports } from '../src/dacs/refused-payment-reports.mjs';
import { LatePaymentRefusal } from '../src/dacs/seller-agent.mjs';
import { createOpenPaymentPass } from '../src/dacs/seller-open-payments.mjs';
import { asOneRequest, requestChainCheck } from '../src/dacs/request-chain-check.mjs';
import { createSellerTransportStore, sellerStoreInternals, SellerTransportError } from '../src/dacs/seller-transport-auth.mjs';
import { FIXTURE_PROFILE } from './helpers/wire-authority-fixture.mjs';

const ENDPOINT = 'https://seller.invalid', BUYER = 'did:demos:agent:TEST-buyer', SELLER = 'did:demos:agent:TEST-seller';
const { payments: PAYMENTS, commitments: COMMITMENTS } = DACS_SELLER_HTTP_PATHS;
const NOW = 1_800_000_000_000, END = NOW - 60_000, HASH = 'ab'.repeat(32), IN_PROGRESS = { status: 'held', reason: 'payment_in_progress' };
const DELIVERED = { status: 'payment-evidenced', delivery: { status: 'delivered' } };
const PAYMENT_LIMITS = { read: 8_000, answer: 10_000 };
const error = (code, status = 503) => new SellerTransportError(code, status);
const settle = async () => { for (let turn = 0; turn < 40; turn++) await new Promise(setImmediate); };

// The canonical command of job `jobId`, whose capability has ended, after `change(command)`.
function reportOf(jobId, change = () => {}) {
  const listingPin = { TEST: 'pin' }, scope = { buyer: BUYER, seller: SELLER, jobId, listingPin, contextScopeHash: HASH, agreementHash: HASH, route: PAYMENTS, expiresAt: END };
  const command = { capability: `TEST-capability-${jobId}`, requestId: `TEST-request-${jobId}`, scope,
    delegation: { payload: { version: '1', kind: 'TEST', buyer: BUYER, sessionPublicKey: 'TEST', seller: SELLER, listingPin, jobId, notBefore: 0, expiresAt: END, profile: 'TEST' }, signature: 'TEST' },
    body: { route: PAYMENTS, jobId, payload: { jobId, txHash: HASH, payerPayingKey: BUYER, nativePaymentEvidence: 'TEST-evidence' } } };
  change(command);
  return { ...command, bodyHash: sha256Hex(canonicalize(command)) };
}

/**
 * The command of a host whose capabilities have all ended. `run(input)` is the agent's late payment, and `seen` holds the inputs of its
 * calls, the jobs whose units were released, the parties entered and left, and the operator's log. `ask(body, more)` runs one command
 * and resolves with `{ answer }` or `{ refused }`. The options replace a stand-in each.
 */
function lateHost(t, { run, gateRefusal = error('seller_session_capability_expired', 408), readback, trackWork, releaseUnits, saveClaim, retainsPaymentClaim = () => false, dir } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const seen = { runs: [], released: [], entered: 0, left: 0, log: [], claims: [] };
  dir ??= fs.mkdtempSync(join(tmpdir(), 'TEST-late-report-'));
  const store = createSellerTransportStore({ path: join(dir, 'transport.sqlite'), now: () => NOW });
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const { db, transaction } = sellerStoreInternals(store);
  // Only the late report and the transaction claim may be written. Never a command row.
  const tx = { assertLease() {}, db: { prepare(sql) {
    if (sql.startsWith('INSERT INTO kit_late_payment_reports ') || sql.startsWith('UPDATE kit_late_payment_reports SET reason = ? ')) return db.prepare(sql);
    if (sql !== 'INSERT OR IGNORE INTO kit_payment_transactions VALUES (?, ?, ?)') throw new Error('TEST a late report reads and writes no command row');
    return { run: (...claim) => { seen.claims.push(claim); return db.prepare(sql).run(...claim); } };
  } } };
  t.mock.method(fs, 'write', (_fd, line, done) => { seen.log.push(line); done(null); });
  const agent = { submitLatePayment: (input) => { seen.runs.push(input); return run(input); }, assertSettlementCredit: () => {}, retainsPaymentClaim };
  const wire = { signer: { claim: SELLER }, bootstrap: { enter: () => { seen.entered++; return { end: () => { seen.left++; } }; } },
    readSigner: async () => ({ sign: async () => Buffer.alloc(64, 1) }) };
  const { command } = createDelegatedCommand({ handle: { registerSchema() {}, transaction: saveClaim ?? (work => transaction(() => work(tx))) },
    hostLease: {}, sessions: { state: () => ({ status: 'live', expiresAt: END }) }, sessionStore: { delegatedDigest: () => HASH },
    capabilities: { requireDelegatedCapability: () => { throw gateRefusal; },
      requirePaymentReadback: readback ?? (({ capability }) => { const jobId = capability.replace('TEST-capability-', ''), { scope } = reportOf(jobId); return { jobId, scope: { ...scope, endpoint: ENDPOINT } }; }) },
    listing: { seller: { publicEndpoint: ENDPOINT } }, now: () => NOW, endpointProof: { current() {}, signEnvelope() {} }, rows: {},
    ...(trackWork ? { trackWork } : {}), releaseUnits: releaseUnits ?? ((jobId) => seen.released.push(jobId)) });
  const ask = (body, more = {}) => command({ rawBody: Buffer.from(canonicalize(body)), body, wire, agent, explicitResumeScope: null, ...more })
    .then((answer) => ({ answer }), (refused) => ({ refused }));
  const pass = async (ms) => { t.mock.timers.tick(ms); await settle(); };
  return { ask, seen, pass, gateRefusal, agent, db, dir, store };
}
// The outcome of `asked`, or that it still runs, so a report that should have been refused fails its assertion and hangs nothing.
const now = (asked) => Promise.race([asked, settle().then(() => ({ refused: 'it was started' }))]);
const paidOf = ({ answer }) => JSON.parse(answer.text).result.answer;
const claimOf = (jobId, txHash) => [txHash, jobId, wireOperationId({ jobId, seller: SELLER, path: PAYMENTS })];
// One late payment per call, ended by `finish(jobId, answer)` or `fail(jobId, error)`.
function heldRuns() {
  const waiting = new Map();
  return { run: (input) => new Promise((resolve, reject) => { waiting.set(input.jobId, { input, resolve, reject }); }),
    prove: (jobId) => waiting.get(jobId).input.claimable(), finish: async (jobId, answer = DELIVERED) => { waiting.get(jobId).resolve(answer); await settle(); },
    fail: async (jobId, cause) => { waiting.get(jobId).reject(cause); await settle(); } };
}

test('a late report hands the agent four members of the payment and the end the wallet signed, and is answered under the seller key\'s own proof', async (t) => {
  const w = lateHost(t, { run: async () => DELIVERED });
  const body = reportOf('one', (command) => Object.assign(command.body.payload, { includedBefore: NOW * 2, late: { includedBefore: NOW * 2 }, claimable: true })), { answer } = await w.ask(body);
  const [{ claimable, ...input }] = w.seen.runs;
  assert.deepEqual(w.seen.claims, [claimOf('one', HASH)]);
  assert.deepEqual(input, { jobId: 'one', txHash: HASH, payerPayingKey: BUYER, nativePaymentEvidence: 'TEST-evidence', includedBefore: END });
  assert.equal(typeof claimable, 'function');
  assert.deepEqual([Object.keys(answer).sort(), answer.status, JSON.parse(answer.text)], [['sessionAnswer', 'status', 'text'], 200,
    { request: { requestId: 'TEST-request-one', route: PAYMENTS, jobId: 'one', bodyHash: body.bodyHash }, result: { answer: DELIVERED } }]);
  const { signature, ...signed } = JSON.parse(answer.sessionAnswer);
  assert.deepEqual([typeof signature, signed.path, signed.requestHash, signed.bodyHash, signed.status], ['string', '/dacs/v1/sessions/commands', sha256Hex(canonicalize(body)), sha256Hex(answer.text), 200]);
  assert.deepEqual([w.seen.released, w.seen.entered, w.seen.left], [['one'], 1, 1], 'units given back; the job\'s parties entered for the signature only');
});

test('a late report claims its transaction for the order before the chain is read, also when it is refused, and is not run without that claim', async (t) => {
  let before;
  const w = lateHost(t, { run: async () => { before = [...w.seen.claims]; throw error('late_payment_read_timeout', 408); } });
  assert.equal((await w.ask(reportOf('one'))).refused, w.gateRefusal);
  assert.deepEqual([before, w.seen.claims], [[claimOf('one', HASH)], [claimOf('one', HASH)]]);
  t.mock.timers.reset();
  const runs = heldRuns(), busy = lateHost(t, { run: runs.run }), first = busy.ask(reportOf('one'));
  await settle();
  const other = 'cd'.repeat(32);
  assert.equal((await now(busy.ask(reportOf('one', (command) => { command.body.payload.txHash = `0x${other.toUpperCase()}`; })))).refused, busy.gateRefusal);
  assert.deepEqual(busy.seen.claims, [claimOf('one', HASH), claimOf('one', other)], 'a second transfer reported meanwhile is seen too');
  await runs.finish('one');
  await first;
  t.mock.timers.reset();
  const failing = lateHost(t, { run: async () => DELIVERED, saveClaim: () => { throw new Error('TEST the store cannot be written'); } });
  assert.equal((await failing.ask(reportOf('one'))).refused, failing.gateRefusal);
  assert.deepEqual(failing.seen.runs, []);
});

test('one open late report holds the order across restart until its transfer is proven to pay someone else', async t => {
  const body = reportOf('one'), other = reportOf('one', command => { command.body.payload.txHash = 'cd'.repeat(32); });
  const binding = wireOperationBinding({ ...body.scope, profile: body.delegation.payload.profile });
  const review = w => paymentReports(w.db, { jobId: 'one', seller: SELLER, binding, view: { state: 'none' } });
  const first = heldRuns(), w = lateHost(t, { run: first.run }), asked = w.ask(body);
  await settle();
  assert.equal(review(w), false);
  assert.equal((await now(w.ask(other))).refused, w.gateRefusal);
  assert.deepEqual(w.seen.claims, [claimOf('one', HASH)]);
  await first.fail('one', error('late_payment_unproven', 408));
  assert.equal((await asked).refused, w.gateRefusal);
  w.store.close();
  t.mock.timers.reset();

  const runs = heldRuns(), next = lateHost(t, { dir: w.dir, run: runs.run });
  assert.equal((await now(next.ask(other))).refused, next.gateRefusal);
  assert.deepEqual([next.seen.runs, next.seen.claims], [[], []]);
  assert.equal(review(next), false);
  const reason = 'demos-transfer-payee-mismatch';
  const refused = () => new LatePaymentRefusal('late_payment_unproven', 'refused', 408, { cause: { status: 'rejected', reason } });
  const retry = next.ask(body);
  await settle();
  await runs.fail('one', refused());
  assert.equal((await retry).refused, next.gateRefusal);
  const proof = review(next);
  assert.deepEqual(proof.reports.map(r => [r.claim.tx, r.reason]), [[HASH, reason]]);
  next.store.close();
  t.mock.timers.reset();

  const last = lateHost(t, { dir: w.dir, run: runs.run });
  assert.deepEqual(review(last), proof);
  const again = last.ask(body);
  await settle();
  assert.equal(review(last), false, 'a running read holds even a previously refused transaction');
  await runs.fail('one', refused());
  assert.equal((await again).refused, last.gateRefusal);
  assert.deepEqual(review(last), proof);
  const foreign = claimOf('two', other.body.payload.txHash);
  last.db.prepare('INSERT INTO kit_payment_transactions VALUES (?, ?, ?)').run(...foreign);
  const different = last.ask(other);
  await settle();
  assert.equal(review(last), false, 'the second read holds this order even when another order named the hash first');
  await runs.fail('one', error('late_payment_unproven', 408));
  assert.equal((await different).refused, last.gateRefusal);
  assert.equal(review(last), false);
  assert.deepEqual(last.db.prepare('SELECT * FROM kit_payment_transactions WHERE tx = ?').raw().get(foreign[0]), foreign);
});

test('late reports of many orders run at once, one for each order', async (t) => {
  const runs = heldRuns(), w = lateHost(t, { run: runs.run }), jobs = Array.from({ length: 20 }, (_, n) => `job-${n}`), asked = jobs.map((jobId) => w.ask(reportOf(jobId)));
  await settle();
  assert.equal(w.seen.runs.length, jobs.length);
  const other = reportOf('job-0', (command) => { command.body.payload.txHash = 'cd'.repeat(32); });
  assert.equal((await now(w.ask(other))).refused, w.gateRefusal);
  assert.deepEqual(paidOf(await w.ask(reportOf('job-0'))), IN_PROGRESS);
  assert.equal(w.seen.runs.length, jobs.length, 'the agent, which reads the chain, was asked once for each order');
  for (const jobId of jobs) await runs.finish(jobId);
  for (const answer of await Promise.all(asked)) assert.deepEqual(paidOf(answer), DELIVERED);
});

test('while an order\'s late report runs, the same one is told so without a second run, and one with another payment is refused', async (t) => {
  const runs = heldRuns(), w = lateHost(t, { run: runs.run }), first = w.ask(reportOf('one'));
  await settle();
  const second = await now(w.ask(reportOf('one')));
  assert.equal(second.refused, undefined);
  assert.deepEqual(paidOf(second), IN_PROGRESS);
  for (const change of [{ txHash: 'cd'.repeat(32) }, { payerPayingKey: SELLER }]) {
    assert.equal((await now(w.ask(reportOf('one', (command) => Object.assign(command.body.payload, change))))).refused, w.gateRefusal, JSON.stringify(change));
  }
  await runs.finish('one');
  assert.deepEqual([paidOf(await first), w.seen.runs.length], [DELIVERED, 1]);
});

test('a payment the chain has not proven within eight seconds is refused, may claim nothing afterwards, and is asked for again once that read has ended', async (t) => {
  const runs = heldRuns(), w = lateHost(t, { run: runs.run }), asked = w.ask(reportOf('one'));
  await settle();
  await w.pass(PAYMENT_LIMITS.read);
  assert.equal((await asked).refused, w.gateRefusal);
  assert.equal(runs.prove('one'), false, 'the read that ended later may claim nothing');
  assert.equal((await w.ask(reportOf('one'))).refused, w.gateRefusal, 'refused while that read still runs');
  await runs.fail('one', error('late_payment_read_timeout', 408));
  const again = w.ask(reportOf('one'));
  await settle();
  assert.equal(runs.prove('one'), true);
  await runs.finish('one');
  assert.deepEqual([paidOf(await again), w.seen.runs.length], [DELIVERED, 2]);
});

test('a proven payment has no read limit any more: after ten seconds it is answered in progress, and its units come back when the work ends', async (t) => {
  const runs = heldRuns(), w = lateHost(t, { run: runs.run }), asked = w.ask(reportOf('one'));
  let answered = false;
  void asked.then(() => { answered = true; });
  await settle();
  assert.equal(runs.prove('one'), true);
  await w.pass(PAYMENT_LIMITS.answer - 1);
  assert.equal(answered, false);
  await w.pass(1);
  assert.deepEqual([paidOf(await asked), w.seen.released], [IN_PROGRESS, []]);
  await runs.finish('one');
  assert.deepEqual(w.seen.released, ['one']);
});

test('a late report shares its command check only until the in-progress answer', async t => {
  const runs = heldRuns(), seen = [];
  const w = lateHost(t, { run: async input => {
    seen.push(requestChainCheck());
    const result = await runs.run(input);
    seen.push(requestChainCheck());
    return result;
  } });
  const asked = asOneRequest(() => w.ask(reportOf('one')));
  await settle();
  assert.ok(seen[0]);
  assert.equal(runs.prove('one'), true);
  await w.pass(PAYMENT_LIMITS.answer);
  assert.deepEqual(paidOf(await asked), IN_PROGRESS);
  await runs.finish('one');
  assert.deepEqual(seen, [seen[0], undefined]);
  assert.deepEqual(w.seen.released, ['one']);
});

test('units are given back only for a final answer, and a release that fails changes no answer', async (t) => {
  const held = { status: 'held', reason: 'native-evidence-readback-incomplete' }, w = lateHost(t, { run: async () => held });
  assert.deepEqual([paidOf(await w.ask(reportOf('one'))), w.seen.released], [held, []]);
  t.mock.timers.reset();
  const failing = lateHost(t, { run: async () => DELIVERED, releaseUnits: () => { throw error('seller_command_store_unavailable'); } });
  assert.deepEqual(paidOf(await failing.ask(reportOf('one'))), DELIVERED);
  assert.match(failing.seen.log.join(''), /seller_command_store_unavailable/);
});

test('every reason to refuse a late report answers the capability gate\'s own refusal, and only the operator\'s log names the reason', async (t) => {
  const busy = error('seller_state_busy');
  const cases = {
    late_payment_after_end: { run: async () => { throw error('late_payment_after_end', 408); } },
    late_payment_other_order: { run: async () => { throw error('late_payment_other_order', 409); } },
    late_payment_unproven: { run: async () => { throw error('late_payment_unproven', 408); } },
    late_payment_withheld: { run: async () => { throw error('late_payment_withheld', 408); } },
    payment_readback_required: { run: async () => { throw error('payment_readback_required'); } },
    seller_native_evidence_conflict: { run: async () => { throw error('seller_native_evidence_conflict', 409); } },
    seller_state_busy: { run: async () => { throw busy; } },
    // The host stopped after the gate and before the work.
    seller_stopped: { trackWork: () => Promise.reject(error('seller_stopped')) },
    session_scope_refused: { readback: () => { throw error('session_scope_refused', 403); } },
  };
  for (const [code, options] of Object.entries(cases)) {
    const w = lateHost(t, options);
    assert.equal((await w.ask(reportOf('one'))).refused, w.gateRefusal, code);
    assert.deepEqual([w.seen.log.length, JSON.parse(w.seen.log[0]).code, w.seen.released], [1, code, []]);
    t.mock.timers.reset();
  }
  // The job's lock is held by its own payment, started in time.
  const own = lateHost(t, { run: async () => { throw busy; }, retainsPaymentClaim: (jobId, { txHash, payerPayingKey }) => jobId === 'one' && txHash === HASH && payerPayingKey === BUYER });
  assert.deepEqual(paidOf(await own.ask(reportOf('one'))), IN_PROGRESS);
});

test('a late report of another payer, job, scope or end is refused before the agent is asked', async (t) => {
  const w = lateHost(t, { run: async () => DELIVERED });
  const changes = { 'another payer': (command) => { command.body.payload.payerPayingKey = SELLER; }, 'the buyer with a parameter': (command) => { command.body.payload.payerPayingKey = `${BUYER}?a=b`; },
    'another job in the payment': (command) => { command.body.payload.jobId = 'two'; }, 'another job': (command) => { command.body.jobId = 'two'; command.scope.jobId = 'two'; },
    'another buyer': (command) => { command.scope.buyer = SELLER; }, 'another Agreement': (command) => { command.scope.agreementHash = 'cd'.repeat(32); }, 'another end': (command) => { command.scope.expiresAt = NOW * 2; } };
  for (const [label, change] of Object.entries(changes)) assert.equal((await w.ask(reportOf('one', change))).refused, w.gateRefusal, label);
  assert.equal(w.seen.runs.length, 0);
  assert.deepEqual(w.seen.claims, []);
});

test('only an ended capability opens the late report, only for a payment, and never with a resume pointer', async (t) => {
  const w = lateHost(t, { run: async () => DELIVERED });
  assert.equal((await w.ask(reportOf('one', (command) => { command.body.route = COMMITMENTS; command.scope.route = COMMITMENTS; }))).refused, w.gateRefusal);
  assert.equal((await w.ask(reportOf('one'), { explicitResumeScope: { operationId: 'TEST', lane: 'TEST', hash: HASH } })).refused, w.gateRefusal);
  assert.equal(w.seen.runs.length, 0);
  assert.deepEqual(w.seen.claims, []);
  t.mock.timers.reset();
  for (const gateRefusal of [error('seller_stopped'), error('seller_session_request_conflict', 409)]) {
    const other = lateHost(t, { run: async () => DELIVERED, gateRefusal });
    assert.deepEqual([(await other.ask(reportOf('one'))).refused, other.seen.runs.length], [gateRefusal, 0], gateRefusal.code);
    assert.deepEqual(other.seen.claims, [], gateRefusal.code);
    t.mock.timers.reset();
  }
});

test('a late payment under signature review releases no units and signs no session answer', async t => {
  const w = lateHost(t, { run: async () => ({ status: 'indeterminate', reason: 'demos-hash-only-signature' }) });
  const result = await w.ask(reportOf('one'));
  assert.equal(result.refused.code, 'operation_uncertain');
  assert.deepEqual([w.seen.runs.length, w.seen.released, w.seen.entered, w.seen.left], [1, [], 0, 0]);
});

test('signature review keeps the late read deadline while the observation hook runs', async t => {
  let release, check;
  const held = new Promise(resolve => { release = resolve; });
  const w = lateHost(t, { run: async ({ claimable }) => {
    check = () => claimable({ status: 'unavailable', code: 'hash-only-signature' });
    assert.equal(check(), true);
    await held;
    return { status: 'indeterminate', reason: 'demos-hash-only-signature' };
  } });
  const asked = w.ask(reportOf('one'));
  await settle();
  await w.pass(PAYMENT_LIMITS.read);
  const result = await now(asked);
  release();
  await settle();
  assert.equal(result.refused, w.gateRefusal);
  assert.equal(check(), false);
  assert.deepEqual([w.seen.released, w.seen.entered], [[], 0]);
});

test('late authority timeouts through two causes give an unsigned undecided refusal', async (t) => {
  let failure;
  const w = lateHost(t, { readback: () => { throw failure; } });
  failure = error('tp1_authority_timeout', 500);
  for (let depth = 0; depth <= 2; depth++) {
    const { refused, answer } = await w.ask(reportOf('one'));
    assert.deepEqual([refused?.status, refused?.code, answer], [503, 'operation_uncertain', undefined], 'depth ' + depth);
    failure = new Error('authority read', { cause: failure });
  }
  failure = error('session_scope_refused', 403);
  assert.equal((await w.ask(reportOf('one'))).refused, w.gateRefusal);
  assert.deepEqual([w.seen.runs, w.seen.released, w.seen.entered], [[], [], 0]);
});

// One accepted command. The wire journal owns its attempt and the test supplies the seller's saved payment and clock.
function openPayment(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'TEST-open-payment-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const jobId = '01J8N4YV7YVYQ4DB7M8T4C7W0A', wireBody = JSON.stringify({ jobId, txHash: HASH });
  const payload = { version: '1', kind: 'request', method: 'POST', path: PAYMENTS, jobId, bodyHash: sha256Hex(wireBody),
    seller: 'did:demos:agent:' + '1'.repeat(64), buyer: 'did:demos:agent:' + '2'.repeat(64), profile: FIXTURE_PROFILE,
    agreementHash: HASH, listingPin: { listingId: 'TEST', version: 1, contentHash: HASH }, nonce: Buffer.alloc(32, 1).toString('base64url'), expiresAt: END };
  const row = { wireBody, envelope: JSON.stringify({ payload, delegation: { payload: { expiresAt: END } } }), includedBefore: END };
  const w = { row, at: END - 1000, ended: true, work: { intake: { settlementIdentity: { includedAt: END - 1 } } },
    reads: 0, checks: 0, finishes: 0, lines: [] };
  const now = () => w.at, journal = openWireRequestJournal(dir, { clock: now });
  const attempt = reserveEffectRequest(payload, journalStore(journal));
  w.at = NOW;
  const notices = new Set();
  t.mock.method(fs, 'write', (_fd, line, done) => { w.lines.push(line); done(null); });
  const agent = {
    durableSessionOf() { w.reads++; return { nativeEvidenceWork: w.work }; },
    holdsRecordedPayment: () => Boolean(w.work),
    openDeliveryProblem() { w.checks++; return null; },
    firstDiagnostic(id, reason) {
      const key = JSON.stringify([id, reason]);
      if (notices.has(key)) return false;
      notices.add(key);
      return true;
    },
  };
  const pass = createOpenPaymentPass({ agent, wire: { journal, now, stopped: () => false, signer: { claim: payload.seller } },
    commands: { jobs: () => [jobId], ofJob: () => [row], sessionEnded: () => w.ended },
    trackWork: start => start(), finishAccepted() { w.finishes++; } });
  w.sweep = (ms = 0) => { w.at += ms; return pass(); };
  w.endAttempt = () => completeWireEffect(journal, attempt, null);
  w.view = () => inspectWireOperation(journal, payload);
  return w;
}

for (const [label, hold, reason] of [
  ['payment at the signed end', w => { w.work.intake.settlementIdentity.includedAt = END; }, 'payment at or after the delegation end needs manual review'],
  ['payment awaiting saved work', w => { w.work = undefined; }, 'no payment work is retained'],
  ['payment without a saved inclusion time', w => { w.work = {}; }, 'the payment inclusion time could not be verified'],
  ['payment without a recorded delegation end', w => { w.row.includedBefore = null; }, 'the payment delegation end could not be verified'],
  ['payment with a different recorded delegation end', w => { w.row.includedBefore++; }, 'the payment delegation end could not be verified'],
]) {
  test(`a ${label} stays held with one notice and increasing waits after the session`, async t => {
    const w = openPayment(t), before = w.view();
    hold(w);
    w.ended = false;
    await w.sweep();
    assert.deepEqual([w.lines.length, w.reads], [0, 1]);
    w.ended = true;
    await w.sweep();
    assert.equal(w.lines.length, 1);
    assert.ok(w.lines[0].includes(reason), w.lines[0]);
    for (const [ms, reads] of [[59_999, 2], [1, 3], [60_000, 3], [60_000, 4]]) {
      await w.sweep(ms);
      assert.equal(w.reads, reads);
    }
    assert.deepEqual([w.lines.length, w.checks, w.finishes], [1, 0, 0]);
    assert.deepEqual(w.view(), before);
  });
}

test('an ended attempt waits for a recorded payment before giving a notice and checks in-time work when due', async t => {
  const w = openPayment(t), work = w.work;
  w.endAttempt();
  w.work = undefined;
  await w.sweep();
  assert.equal(w.lines.length, 0);
  w.work = {};
  await w.sweep();
  assert.equal(w.lines.length, 1);
  w.row.includedBefore = null;
  await w.sweep(60_000);
  assert.equal(w.lines.length, 2);
  assert.deepEqual([w.checks, w.finishes], [0, 0]);
  w.row.includedBefore = END;
  w.work = work;
  await w.sweep(120_000);
  assert.deepEqual([w.lines.length, w.checks, w.finishes], [2, 1, 1]);
});
