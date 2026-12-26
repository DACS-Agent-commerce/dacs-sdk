// The public protocol factory composed into the public purchase service.
// In the repository the hold constant is flipped by the test resolve hook; from
// a packed switched-copy archive (DACS_PACKED_COMPOSITION=1) the constant is
// already admitted, and this file runs there unchanged (packed-consumer.test.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { resolve as discoveryConnector } from './helpers/discovery-connector-loader.mjs';

// Before any client source loads: the seller's discovery reads reach the world's stand-in seller.
registerHooks({ resolve: discoveryConnector });
const packed = process.env.DACS_PACKED_COMPOSITION === '1';
let setAdmission = () => {};
if (!packed) {
  const { installPurchaseAdmissionHook, loadAdmissionDouble } = await import('./helpers/purchase-admission-hook.mjs');
  installPurchaseAdmissionHook();
  ({ setPurchaseAdmission: setAdmission } = await loadAdmissionDouble());
}
const { compositionWorld, assertComplete, ACCOUNT_ID, NOW } = await import('./helpers/public-composition-world.mjs');

const admitted = (t) => { setAdmission('testnet-tp1'); t.after(() => setAdmission('held')); };
const settle = () => new Promise((resolve) => setImmediate(resolve));
async function untilContextRead(world) {
  for (let attempts = 0; world.contextReads.count < 1; attempts++) {
    assert.ok(attempts < 200, 'the plan step reads the operator context');
    await settle();
  }
}

test('the public protocol factory composed into the public purchase service prepares a purchase whose saved terms and state are complete (no undefined protocol terms or state)', async (t) => {
  admitted(t);
  const world = await compositionWorld(t);
  const { operation, created } = await world.prepare();
  assert.equal(created, true);
  assert.equal(operation.status, 'agreement_pending');
  assert.equal(typeof operation.terms.protocol.jobId, 'string');
  assert.equal(typeof operation.state.protocol.stage, 'string');
  assertComplete(operation.terms, 'terms');
  assertComplete(operation.state, 'state');
  assertComplete(world.ops.get(ACCOUNT_ID, operation.id).terms.protocol, 'saved terms.protocol');
});

test('a Listing whose seller endpoint is not a public origin refuses prepare and creates no purchase row, no coordinates and no event', async (t) => {
  admitted(t);
  const world = await compositionWorld(t, { publicEndpoint: 'https://seller.example.test/agent' });
  const before = world.tableCounts();
  await assert.rejects(world.prepare(), { code: 'seller_agent_unavailable' });
  assert.equal(world.counters.sellerLookups, 0, 'prepare reads no discovery');
  assert.deepEqual(world.tableCounts(), before);
});

test('a new purchase\'s Start reads the seller\'s discovery once, before any wallet message, and a seller that is not ready refuses it with no message', async (t) => {
  admitted(t);
  const ready = await compositionWorld(t);
  const { operation: prepared } = await ready.prepare();
  assert.equal(ready.counters.sellerLookups, 0, 'prepare reads no discovery');
  const operation = ready.saveBegin(prepared);
  const { delegation } = await ready.service.agreementIdentity({ operationId: operation.id, token: ready.ops.handoffTokenFor(operation.id), address: ready.wallet.address });
  assert.ok(delegation.message, 'a ready seller yields the delegation message');
  assert.equal(ready.counters.sellerLookups, 1);
  const notReady = await compositionWorld(t, { ready: () => false });
  const { operation: held } = await notReady.prepare();
  await assert.rejects(notReady.service.agreementIdentity({ operationId: held.id, token: notReady.ops.handoffTokenFor(held.id), address: notReady.wallet.address }),
    (error) => [error, error?.cause].some((value) => value?.code === 'seller_not_ready'));
  assert.equal(notReady.counters.sellerLookups, 1);
  assert.equal(notReady.ops.get(ACCOUNT_ID, held.id).state.protocol.delegationMessage, undefined, 'no wallet message was saved');
});

test('a stop during the nonce read leaves the purchase key available for prepare', async (t) => {
  admitted(t);
  let stopped = false;
  const world = await compositionWorld(t, { stopped: () => stopped });
  const nonce = world.chain.getAddressNonce, before = world.rows();
  world.chain.getAddressNonce = async (...args) => {
    const result = await nonce(...args);
    stopped = true;
    return result;
  };
  await assert.rejects(world.prepare(), { code: 'writes_stopped' });
  assert.equal(world.rows(), before);
  world.chain.getAddressNonce = nonce;
  stopped = false;
  const { created, operation } = await world.prepare();
  assert.equal(created, true);
  assert.equal((await world.prepare()).operation.id, operation.id);
});

test('a stop during discovery leaves the delegation for the next identity request', async (t) => {
  admitted(t);
  let stopped = false, pause = true;
  const world = await compositionWorld(t, { stopped: () => stopped, ready: () => { stopped = pause; return true; } });
  const row = world.saveBegin((await world.prepare()).operation);
  const request = () => world.protocol.identityRequest(row, world.wallet.address);
  const before = world.rows();
  await assert.rejects(request(), { code: 'writes_stopped' });
  assert.equal(world.rows(), before);
  pause = false;
  stopped = false;
  assert.ok((await request()).delegation.message);
});

test('a stop during the context read defers the plan and a stop during the fee read leaves its signature unsaved', async (t) => {
  admitted(t);
  let stopped = false;
  const gate = Promise.withResolvers();
  const world = await compositionWorld(t, { stopped: () => stopped, contextGate: gate.promise });
  const args = await world.preparedWithIdentity();
  const current = () => world.ops.get(ACCOUNT_ID, args.operationId);
  const planning = world.protocol.planRequest(current(), args.signature);
  await untilContextRead(world);
  const before = world.rows();
  stopped = true;
  gate.resolve();
  await assert.rejects(planning, { code: 'writes_stopped' });
  assert.equal(world.rows(), before);
  stopped = false;
  const { request } = await world.service.agreementPlan(args);
  const agreementSignature = world.wallet.signHex(request.agreementMessage);
  // The seller session that the Agreement needs time in, as its bootstrap saves it.
  const row = current(), { protocol } = row.state;
  world.ops.transition(row.id, row.status, row.status, { state: { ...row.state, protocol: { ...protocol, revision: protocol.revision + 1,
    sessionCommandCapability: { ...protocol.sessionCommandCapability, expiresAt: NOW + 3_600_000 } } }, event: 'TEST-seller-session', data: {} });
  const planned = world.rows();
  world.chain.getTransactionFees = async () => { stopped = true; return 1n; };
  await assert.rejects(world.protocol.submitAgreement(current(), { agreementSignature }), { code: 'writes_stopped' });
  assert.equal(world.rows(), planned);
});

test('agreementPlan with no running flight (runningPlan resolves null) starts exactly one plan', async (t) => {
  admitted(t);
  const world = await compositionWorld(t);
  const args = await world.preparedWithIdentity();
  const result = await world.service.agreementPlan(args);
  assert.ok(result.request, 'a plan request was returned');
  assert.ok(result.operation.state.protocol.planned, 'the plan is saved');
  assert.equal(world.contextReads.count, 1);
});

test('a second agreementPlan with the same signatures joins the running flight once and resolves the same plan, and one with other signatures rejects plan_in_progress; planRequest runs once', async (t) => {
  admitted(t);
  let release;
  const world = await compositionWorld(t, { contextGate: new Promise((resolve) => { release = resolve; }) });
  const args = await world.preparedWithIdentity();
  const first = world.service.agreementPlan(args);
  await untilContextRead(world);
  const joined = world.service.agreementPlan({ ...args });
  await assert.rejects(world.service.agreementPlan({ ...args, signature: 'TEST-other-signature' }), { code: 'plan_in_progress' });
  release();
  const [firstPlan, joinedPlan] = await Promise.all([first, joined]);
  assert.deepEqual(joinedPlan, firstPlan);
  assert.ok(firstPlan.request);
  assert.equal(world.contextReads.count, 1, 'one flight ran one plan step');
});

test('the service\'s planRunning stays synchronous and boolean: true during a flight, false after it and false while held, never a Promise and never a throw', async (t) => {
  admitted(t);
  let release;
  const world = await compositionWorld(t, { contextGate: new Promise((resolve) => { release = resolve; }) });
  const args = await world.preparedWithIdentity();
  const running = () => world.service.planRunning(world.ops.get(ACCOUNT_ID, args.operationId));
  const plan = world.service.agreementPlan(args);
  await untilContextRead(world);
  assert.strictEqual(running(), true);
  release();
  await plan;
  assert.strictEqual(running(), false);
  setAdmission('held');
  const heldWorld = await compositionWorld(t);
  const heldOperation = (await heldWorld.ops.createIdempotent({ accountId: ACCOUNT_ID, kind: 'purchase', idempotencyKey: 'TEST-held', request: {}, status: 'agreement_pending',
    terms: { protocol: {} }, termsHash: 'TEST', state: { protocol: {} }, expiresAt: new Date(2e12).toISOString() })).operation;
  assert.strictEqual(heldWorld.service.planRunning(heldOperation), false);
});

test('completionRequest rejects native_completion_held and never resolves an object holding a pending Promise', async (t) => {
  admitted(t);
  const world = await compositionWorld(t);
  const { operation } = await world.prepare();
  const token = world.ops.handoffTokenFor(operation.id);
  world.db.prepare('UPDATE operations SET status = ? WHERE id = ?').run('settled_verified', operation.id);
  await assert.rejects(world.service.completionRequest({ operationId: operation.id, token }), { code: 'native_completion_held' });
});
