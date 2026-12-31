import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DACS_SELLER_HTTP_LIMITS } from '@kynesyslabs/dacs/wire';
import { SESSION_ANSWER_DOMAIN } from '../src/seller-key.mjs';
import { privateModule } from './helpers/private-module.mjs';
// The late payment report of the command path (seller-delegated-command.mjs) on its own: who may start one, how many run at once, how
// long each step waits, what its refusals show and when an order's units are given back. The agent, the capability gates and the seller
// key are stand-ins; the clock of the waits is the test's. The same path on a real host is tested in dacs-client/test/late-payment-report.test.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';

import { PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';
import { FIXTURE_PROFILE, PUBLIC_PROFILE } from './helpers/wire-authority-fixture.mjs';
import { createDelegatedCommand } from '../src/dacs/seller-delegated-command.mjs';

import { SellerTransportError } from '../src/dacs/seller-transport-auth.mjs';

const ENDPOINT = 'https://seller.invalid', BUYER = 'did:demos:agent:TEST-buyer', SELLER = 'did:demos:agent:TEST-seller';
const { payments: PAYMENTS } = DACS_SELLER_HTTP_PATHS;
const NOW = 1_800_000_000_000, END = NOW - 60_000, HASH = 'ab'.repeat(32), IN_PROGRESS = { status: 'held', reason: 'payment_in_progress' };
const DELIVERED = { status: 'payment-evidenced', delivery: { status: 'delivered' } };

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
function lateHost(t, { run, gateRefusal = error('seller_session_capability_expired', 408), readback, trackWork, releaseUnits, retainsPaymentClaim = () => false } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const seen = { runs: [], released: [], entered: 0, left: 0, log: [] };
  t.mock.method(fs, 'write', (_fd, line, done) => { seen.log.push(line); done(null); });
  const agent = { submitLatePayment: (input) => { seen.runs.push(input); return run(input); }, assertSettlementCredit: () => {}, retainsPaymentClaim };
  const wire = { signer: { claim: SELLER }, bootstrap: { enter: () => { seen.entered++; return { end: () => { seen.left++; } }; } },
    readSigner: async () => ({ sign: async () => Buffer.alloc(64, 1) }) };
  const { command } = createDelegatedCommand({ handle: { registerSchema() {}, transaction: () => { throw new Error('TEST a late report reads and writes no command row'); } },
    hostLease: {}, sessions: { state: () => ({ status: 'live', expiresAt: END }) }, sessionStore: { delegatedDigest: () => HASH },
    capabilities: { requireDelegatedCapability: () => { throw gateRefusal; },
      requirePaymentReadback: readback ?? (({ capability }) => { const jobId = capability.replace('TEST-capability-', ''), { scope } = reportOf(jobId); return { jobId, scope: { ...scope, endpoint: ENDPOINT } }; }) },
    listing: { seller: { publicEndpoint: ENDPOINT } }, now: () => NOW, endpointProof: { current() {}, signEnvelope() {} }, rows: {},
    ...(trackWork ? { trackWork } : {}), releaseUnits: releaseUnits ?? ((jobId) => seen.released.push(jobId)) });
  const ask = (body, more = {}) => command({ rawBody: Buffer.from(canonicalize(body)), body, wire, agent, explicitResumeScope: null, ...more })
    .then((answer) => ({ answer }), (refused) => ({ refused }));
  const pass = async (ms) => { t.mock.timers.tick(ms); await settle(); };
  return { ask, seen, pass, gateRefusal, agent };
}
// The outcome of `asked`, or that it still runs, so a report that should have been refused fails its assertion and hangs nothing.
const now = (asked) => Promise.race([asked, settle().then(() => ({ refused: 'it was started' }))]);
const paidOf = ({ answer }) => JSON.parse(answer.text).result.answer;
// One late payment per call, ended by `finish(jobId, answer)` or `fail(jobId, error)`.
function heldRuns() {
  const waiting = new Map();
  return { run: (input) => new Promise((resolve, reject) => { waiting.set(input.jobId, { input, resolve, reject }); }),
    prove: (jobId) => waiting.get(jobId).input.claimable(), finish: async (jobId, answer = DELIVERED) => { waiting.get(jobId).resolve(answer); await settle(); },
    fail: async (jobId, cause) => { waiting.get(jobId).reject(cause); await settle(); } };
}

test('a late payment under a saved buyer profile gets one matching answer after the updated seller restarts', (t) => {
  const directory = fs.mkdtempSync(join(tmpdir(), 'late-report-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const buyer = 'did:demos:agent:' + sha256Hex('TEST-buyer'), seller = 'did:demos:agent:' + sha256Hex('TEST-seller');
  const report = reportOf(['01K7FZ8Q9W3V5', 'T2R1N0M8K6J4H'].join(''), ({ scope, delegation, body }) => {
    Object.assign(scope, { buyer, seller });
    Object.assign(delegation.payload, { buyer, seller, profile: PUBLIC_PROFILE, sessionPublicKey: sha256Hex('TEST-' + 'session') });
    body.payload.payerPayingKey = buyer;
  });
  const run = (stop) => {
    const earlier = { ...FIXTURE_PROFILE, revision: PHASE1_PROFILE_REVISION };
    const input = JSON.stringify({ directory, stop, report, endpoint: ENDPOINT, now: NOW, paid: DELIVERED, earlier });
    const child = spawnSync(process.execPath, [fileURLToPath(new URL('./helpers/late-payment-restart.mjs', import.meta.url))], { input, encoding: 'utf8' });
    assert.equal(child.signal ?? child.status, stop ? 'SIGKILL' : 0, child.stderr);
    return child.stdout.trim().split('\n').map((line) => JSON.parse(line));
  };
  const { requestId, bodyHash, body: { jobId, route } } = report;
  const text = canonicalize({ request: { requestId, bodyHash, jobId, route }, result: { answer: DELIVERED } });
  assert.deepEqual(run(true), ['paid', { pending: text }]);
  const proof = { version: '1', seller, endpoint: ENDPOINT, path: '/dacs/v1/sessions/commands', requestId, status: 200,
    requestHash: sha256Hex(canonicalize(report)), bodyHash: sha256Hex(text), issuedAt: NOW, expiresAt: NOW + DACS_SELLER_HTTP_LIMITS.maxSignedLifetimeMs };
  const sessionAnswer = canonicalize({ ...proof, signature: Buffer.alloc(64, 1).toString('base64url') });
  assert.deepEqual(run(false), [{ signed: SESSION_ANSWER_DOMAIN + canonicalize(proof) }, { status: 200, text, sessionAnswer }]);
});

// One accepted command. The wire journal owns its attempt and the test supplies the seller's saved payment and clock.

// A completed delegated row with a live session and an unfinished Base operation.
const storedCommands = (url) => privateModule(url, ['projectionOf'], (source) =>
  source.replace('inspectWireOperation(wire.journal,', 'wire.journal.inspect('));
const commands = await storedCommands(new URL('../src/dacs/seller-delegated-command.mjs', import.meta.url));

function savedCommand(api, index, answer, marked = false, rows = {}) {
  const jobId = `order-${index}`, txHash = sha256Hex(jobId);
  const body = reportOf(jobId, (request) => { request.body.payload.txHash = txHash; });
  const scope = { ...body.scope, endpoint: ENDPOINT }, gate = () => ({ jobId, generation: 1, scope });
  const wireBody = canonicalize(body.body.payload);
  const row = { jobId, route: PAYMENTS, requestId: body.requestId, bodyHash: body.bodyHash, wireBody, wireBodyHash: sha256Hex(wireBody),
    nonce: txHash, expiresAt: END, generation: 1, envelope: '{}', pointer: null, state: 'completed', status: 200,
    derivedHeader: `derived-${index}`, peerHeader: `signed-${index}` };
  row.text = canonicalize({ request: api.projectionOf(row, scope), result: { answer } });
  const stored = { status: 200, text: row.text, derivedHeader: row.derivedHeader, peerHeader: row.peerHeader };
  const tx = { assertLease() {}, db: { prepare: () => ({ get: () => row }) } };
  const { command } = api.createDelegatedCommand({ handle: { registerSchema() {}, transaction: (run) => run(tx) },
    hostLease: { assertCurrent() {} }, sessions: { state: () => ({ status: 'live', generation: 1, expiresAt: END }) },
    sessionStore: { delegatedDigest: () => HASH }, capabilities: { requireDelegatedCapability: gate, requirePaymentReadback: gate },
    listing: { seller: { publicEndpoint: ENDPOINT } }, now: () => END - 1, endpointProof: { current() {}, signEnvelope() {} }, rows });
  const work = { txHash, payerPayingKey: BUYER, address: jobId, intake: { evidenceHash: txHash },
    ...(marked ? { deliveryFirst: true, evidenceDiffers: true } : {}) };
  const checks = [];
  const agent = { retainsPaymentWork: () => true, retainsPaymentClaim: () => true, assertSettlementCredit() {},
    durableSessionOf: () => ({ nativeEvidenceWork: work }), revalidateCompletedAnswer: (input) => checks.push(input.outcome.text) };
  // The saved order names no two-sided profile. A two-sided early answer is rebuilt instead (seller-payment-expiry-two-sided.test.mjs).
  const wire = { journal: { inspect: () => ({ state: 'none' }) }, store: { challenges: { purchaseProfile() {} } } };
  const ask = (replayOnly) => command({ rawBody: Buffer.from(canonicalize(body)), body, agent, wire, replayOnly });
  return { ask, stored, agent, checks };
}

function heldAnswer(index) {
  const reasons = ['native-payment-evidence-not-read-back', 'native-evidence-readback-incomplete', 'payment_evidence_pending', 'payment_evidence_differs'];
  return { status: 'held', reason: reasons[index % reasons.length], evidenceAddress: `payment-${index}`, evidenceHash: sha256Hex(String(index)) };
}

test('a late command sees its own saved delivery while payment evidence is still running', async (t) => {
  const { deliverySaved } = await import('../src/dacs/payment-phase.mjs');
  const held = heldRuns();
  const w = lateHost(t, { run(input) {
    input.claimable();
    deliverySaved();
    return held.run(input);
  } });
  w.agent.durableSessionOf = () => ({ nativeEvidenceWork: { deliveryFirst: true, txHash: HASH, payerPayingKey: BUYER,
    address: 'address', intake: { evidenceHash: 'hash', settlementId: 'settlement' } },
    deliveryReady: { fulfilmentId: 'one', logicalAddress: 'delivery', contentHash: 'content', anchorReceipt: {},
      evidenceHash: 'evidence', deliveryBinding: {}, substrate: 'native' } });
  const first = await now(w.ask(reportOf('one')));
  assert.equal(first.answer?.status, 200);
  assert.equal(paidOf(first).reason, 'payment_evidence_pending');
  assert.equal(paidOf(first).deliveredEvidencePending.settlementId, 'settlement');
  assert.deepEqual(paidOf(await w.ask(reportOf('one'))), paidOf(first));
  assert.equal(w.seen.runs.length, 1);
  assert.deepEqual(w.seen.released, []);
  await held.finish('one');
  assert.deepEqual(w.seen.released, ['one']);
});

test('completed unmarked payments recheck their sources and keep the signed bytes on replay and lookup', async () => {
  for (let i = 0; i < 1024; i++) {
    const answer = heldAnswer(i), { ask, stored, checks } = savedCommand(commands, i, answer);
    assert.deepEqual(await ask(false), stored);
    assert.deepEqual(checks, [canonicalize(answer)]);
    assert.deepEqual(await ask(true), stored);
  }
  const { ask, agent } = savedCommand(commands, 0, heldAnswer(0));
  agent.revalidateCompletedAnswer = () => { throw error('seller_source_unavailable'); };
  await assert.rejects(ask(false), { code: 'seller_source_unavailable' });
});

test('a payment answered in progress offers the signed CREATE of its saved delivery when it is asked for again', async () => {
  const create = { hash: HASH, content: { data: [] } }, offered = [];
  let status = 200;
  const rows = { payment: { path: PAYMENTS, rebuild() {}, handler() {}, afterEffect: async ({ jobId, payload }, outcome) => {
    offered.push([jobId, payload.jobId]);
    return { status, text: JSON.stringify({ ...JSON.parse(outcome.text), publicSignedCreates: { [`delivery-${jobId}`]: create } }) };
  } } };
  const saved = (deliveryFirst) => {
    const command = savedCommand(commands, 4, IN_PROGRESS, false, rows), { nativeEvidenceWork: work } = command.agent.durableSessionOf();
    command.agent.durableSessionOf = () => ({ nativeEvidenceWork: { ...work, deliveryFirst },
      deliveryReady: { fulfilmentId: 'one', logicalAddress: 'delivery-order-4', contentHash: 'content', anchorReceipt: {}, evidenceHash: 'evidence',
        deliveryBinding: {}, substrate: 'native' } });
    return command;
  };
  const answerOf = async (command, replayOnly) => JSON.parse((await command.ask(replayOnly)).text).result.answer;
  for (const replayOnly of [false, true]) {
    const answer = await answerOf(saved(true), replayOnly);
    assert.equal(answer.reason, 'payment_evidence_pending');
    assert.deepEqual(answer.publicSignedCreates, { 'delivery-order-4': JSON.stringify(create) });
  }
  assert.deepEqual(offered, [['order-4', 'order-4'], ['order-4', 'order-4']]);
  // A hook that offers nothing leaves the answer without the CREATE. It is still the answer of a saved delivery.
  status = 503;
  const bare = await answerOf(saved(true), true);
  assert.equal(bare.reason, 'payment_evidence_pending');
  assert.ok(!Object.hasOwn(bare, 'publicSignedCreates'));
  // An ordinary order records its payment first. Its answer in progress keeps its bytes.
  offered.length = 0;
  const ordinary = saved(false);
  assert.deepEqual(await ordinary.ask(false), ordinary.stored);
  assert.deepEqual(await ordinary.ask(true), ordinary.stored);
  assert.deepEqual(offered, []);
});

test('only running payments and marked evidence updates are progress', async () => {
  for (const answer of [IN_PROGRESS, heldAnswer(2), heldAnswer(3)]) {
    const { ask, checks } = savedCommand(commands, 1, answer, true);
    await ask(false);
    assert.deepEqual(checks, []);
    assert.equal(JSON.parse((await ask(true)).text).result.answer.reason, 'payment_evidence_differs');
  }
  const pending = { ...heldAnswer(2), deliveredEvidencePending: { settlementId: 'settlement' } };
  const marked = savedCommand(commands, 1, pending, true);
  assert.equal(JSON.parse((await marked.ask(false)).text).result.answer.reason, 'payment_evidence_differs');
  const unmarked = savedCommand(commands, 1, pending);
  assert.deepEqual(await unmarked.ask(false), unmarked.stored);
  assert.deepEqual(unmarked.checks, [canonicalize(pending)]);
  for (const other of [{ txHash: HASH }, { payerPayingKey: 'other' }]) {
    const mismatch = savedCommand(commands, 1, pending, true);
    const { nativeEvidenceWork } = mismatch.agent.durableSessionOf();
    mismatch.agent.durableSessionOf = () => ({ nativeEvidenceWork: { ...nativeEvidenceWork, ...other } });
    assert.deepEqual(await mismatch.ask(false), mismatch.stored);
    assert.deepEqual(await mismatch.ask(true), mismatch.stored);
    assert.deepEqual(mismatch.checks, [canonicalize(pending)]);
  }
  const running = savedCommand(commands, 2, IN_PROGRESS);
  assert.deepEqual(await running.ask(false), running.stored);
  assert.deepEqual(running.checks, []);
  const held = savedCommand(commands, 3, heldAnswer(0), true);
  assert.deepEqual(await held.ask(false), held.stored);
  assert.deepEqual(held.checks, [canonicalize(heldAnswer(0))]);
  assert.deepEqual(await held.ask(true), held.stored);
});
