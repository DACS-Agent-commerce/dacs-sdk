// The keyless effect boundary through its public subpath, over the real seller wire and a guarded session-key registry:
// option refusals, the guards it keeps from the internal boundary, the approval gate and its named refusals, the key end,
// and the seller-wire rules that apply only on a keyless boundary.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { canonicalize } from '@kynesyslabs/dacs';
import * as wire from '@kynesyslabs/dacs/wire';
import { keylessWorld, signedDelegation, sessionDelegationRev, createKeylessEffectBoundary, DEADLINE, PATHS } from './helpers/keyless-boundary-world.mjs';
import { world, sellerWorld, purchase, challengeSeller, setPurchaseAdmission, code, JOB, T0, PUBLIC_ENDPOINT } from './helpers/wire-client-fixture.mjs';
import { flush, settleUntil } from './helpers/effect-boundary-fixture.mjs';
const { createSellerSessionKeys } = await import('../src/dacs/seller-session-keys.mjs');
const { brandWireWrapper, isRegisteredApprovalPort, registerApprovalPort } = await import('../src/dacs/keyless-brands.mjs');
const { createSellerHttpsClient } = await import('../src/dacs/seller-http.mjs');
const { AUTHORITY_READ_DEADLINE_MS } = await import('../src/public-admission.mjs');
const { createSellerRequestRecords } = await import('../src/dacs/protocol-purchases.mjs');
const { createSqlitePurchaseStore } = await import('../src/seams/purchase-store-not-wired.mjs');

const BYTES = Buffer.from('TEST-request-bytes');
const CLOSED_ANSWERS = [['approval_missing', 'approval_missing'], ['approval_withdrawn', 'approval_withdrawn'], ['approval_terminal', 'approval_terminal'],
  ['approval_revision_changed', 'approval_unreadable'], ['approval_deadline_changed', 'approval_unreadable'], ['TEST-unknown', 'approval_unreadable']];

// Rejects with `expected` and adds no session signature and no first byte.
async function refusesQuietly(k, work, expected) {
  const before = [k.signatures, k.bytes];
  await assert.rejects(work, code(expected));
  assert.deepEqual([k.signatures, k.bytes], before, `${expected}: no signature and no byte`);
}
// An operation for the boundary's own signerFor, shaped as the wire builds it.
const wireOperation = (k, patch = {}) => ({ operationId: 'seller-request:TEST', lane: 'seller-request:TEST', kind: 'wire', paidWrite: false,
  pinVersion: k.w.binding.profile.pinVersion, approvalRef: { purchaseId: k.purchaseId, rev: sessionDelegationRev(k.delegation) }, ...patch });
// A seller-wire signer over the registry signer `signer`, branded as the wire brands its own.
const wrapperOf = (signer) => brandWireWrapper({ claim: signer.claim, sign: (bytes) => signer.sign(bytes) }, signer);
// The next authority read never answers.
const hangNextAuthorityRead = (k) => { k.w.state.gate = () => { k.w.state.gate = null; return new Promise(() => {}); }; };
const buyerSigns = (w, payload) => w.buyer.sign(Buffer.from(wire.DACS_SELLER_HTTP_DOMAINS.delegation + canonicalize(payload))).toString('base64url');
const identity = (p) => p.service.identityRequest(p.get(), p.op.terms.buyer.wallet);
const settledStates = async (k, count) => { for (let tries = 0; tries < 20 && (await k.states()).length < count; tries++) await flush(); return k.states(); };

// A purchase through the real protocol service whose seller transport is the keyless boundary; its approval port reads the purchase row.
async function keylessPurchase(t, policy) {
  const k = await keylessWorld(t, { purchaseId: null, base: await sellerWorld(t) });
  k.w.options.effectBoundary = k.boundary;
  let sends = 0;
  const seller = challengeSeller(k.w);
  const p = await purchase(t, k.w, { policy, seller: async (...args) => { sends++; return seller(...args); }, sessionSignerFor: (operation) => k.signer(operation) });
  await k.start(p.op.id);
  k.read = (answer) => {
    const retained = p.get().state.protocol.sessionDelegation;
    return { ...answer, signedDelegation: retained, rev: sessionDelegationRev(retained) };
  };
  return { k, p, sends: () => sends };
}

test('the keyless boundary refuses each bad option with its own code and no effect', async (t) => {
  const k = await keylessWorld(t), unguarded = createSellerSessionKeys(), other = createSellerSessionKeys({ guarded: true });
  t.after(() => { unguarded.stopAll(); other.stopAll(); });
  const offered = { read: k.approval.read, readForStart: k.approval.readForStart };
  const valid = () => k.options({ approval: offered });
  const without = (name) => { const options = valid(); delete options[name]; return options; };
  let getterReads = 0;
  const cases = [
    ['keyless_options_invalid', null], ['keyless_options_invalid', Object.assign(Object.create({ inherited: true }), valid())],
    ['keyless_options_invalid', { ...valid(), [Symbol('TEST')]: true }], ['keyless_options_invalid', { ...valid(), extra: true }],
    ['keyless_options_invalid', Object.defineProperty(valid(), 'now', { enumerable: true, get: () => { getterReads++; return () => T0; } })],
    ...['key', 'privateKey', 'phrase', 'mnemonic', 'keystore', 'wallet', 'signer', 'signingHandle', 'sessionSigner'].map((name) => ['keyless_options_invalid', { ...valid(), [name]: 'TEST-credential' }]),
    ...['binding', 'currentLocal', 'stopped', 'history', 'fence', 'approval', 'now', 'stopSession'].map((name) => ['keyless_options_invalid', without(name)]),
    ...[null, [], 'TEST-binding'].map((binding) => ['keyless_binding_invalid', { ...valid(), binding }]),
    ...['currentLocal', 'stopped', 'now'].map((name) => ['keyless_callback_invalid', { ...valid(), [name]: true }]),
    ['keyless_clock_invalid', { ...valid(), clock: { now: () => 0 } }],
    ['keyless_history_invalid', { ...valid(), history: { append: k.history.append } }],
    ['keyless_fence_invalid', { ...valid(), fence: { withFence: k.fence.withFence, replaceConnection: k.fence.replaceConnection } }],
    ['keyless_approval_invalid', { ...valid(), approval: { read: k.approval.read } }],
    ...[() => true, k.registry.stop, unguarded.boundaryStop].map((stopSession) => ['keyless_stop_invalid', { ...valid(), stopSession }]),
  ];
  for (const [expected, options] of cases) assert.throws(() => createKeylessEffectBoundary(options), { name: 'TypeError', message: expected }, expected);
  assert.deepEqual([getterReads, k.stopCalls, k.signatures], [0, 0, 0]);
  assert.deepEqual(await k.states(), []);
  assert.equal(isRegisteredApprovalPort(k.registry, offered), false, 'a refused construction registers no approval port');

  // Only a transient seller-wire signer over a key of the stop's own registry is taken; every other signing callback is refused before it runs.
  registerApprovalPort(other, k.approval);
  other.start(k.purchaseId, { approval: k.approval, now: () => T0 });
  let calls = 0;
  const callback = () => { calls++; return BYTES; };
  const operation = wireOperation(k);
  for (const signer of [{ claim: k.claim, sign: callback }, wrapperOf(other.signerFor(k.operation))]) {
    assert.throws(() => k.boundary.signerFor(operation, signer, { transient: true }), code('keyless_operation_forbidden'));
  }
  for (const work of [() => k.boundary.signPass(operation, callback), () => k.boundary.signAuthentication(callback), () => k.boundary.dispatchPass(operation, callback)]) {
    await assert.rejects(work(), code('keyless_operation_forbidden'));
  }
  assert.equal(calls, 0);
});

test('the keyless boundary refuses a copied binding, lost hold, retired pin or changed connection', async (t) => {
  const k = await keylessWorld(t), elsewhere = await world(t);
  for (const binding of [structuredClone(k.w.binding), elsewhere.binding]) {
    assert.throws(() => k.wire({ admission: { ...k.w.admission, binding } }), { name: 'TypeError', message: 'admission_required' });
  }
  await refusesQuietly(k, k.boundary.signerFor(wireOperation(k, { pinVersion: 'TEST-retired' }), wrapperOf(k.signer()), { transient: true }).sign(BYTES), 'pin_version_retired');
  setPurchaseAdmission('held');
  await refusesQuietly(k, k.request(), 'profile_not_admitted');
  setPurchaseAdmission('testnet-tp1');
  const endpoint = k.w.local.endpoint;
  for (const [change, restore, expected] of [
    [() => setPurchaseAdmission('held'), () => setPurchaseAdmission('testnet-tp1'), 'profile_not_admitted'],
    [() => { k.w.local.endpoint = 'https://moved.example.test'; }, () => { k.w.local.endpoint = endpoint; }, 'tp1_local_binding_changed'],
    [() => k.fence.replaceConnection(async () => {}), () => {}, 'tp1_local_binding_changed'],
  ]) {
    const signed = await k.request();
    await change();
    await assert.rejects(k.transmit(signed), code(expected));
    restore();
  }
  assert.deepEqual([k.signatures, k.bytes], [3, 0]);
});

test('the keyless boundary sends nothing after a stop, kill or bad stop answer', async (t) => {
  for (const [stopped, expected] of [[true, 'writes_stopped'], [() => { throw new Error('TEST stop check failed'); }, 'stop_check_failed'],
    [() => 'TEST-yes', 'stop_check_invalid'], [async () => false, 'stop_check_invalid']]) {
    const k = await keylessWorld(t);
    k.stopped = stopped;
    await refusesQuietly(k, k.request(), expected);
  }
  const k = await keylessWorld(t), signed = await k.request();
  await signed.transmitGuards.prepareTransmit();
  k.stopped = true;
  assert.throws(() => signed.transmitGuards.beforeTransmit(), code('writes_stopped'));
  assert.deepEqual([k.signatures, k.bytes], [1, 0]);
  // Through a real purchase over seller HTTP, the stop is recorded as the purchase's suspension and nothing is signed or sent.
  const { k: stopping, p, sends } = await keylessPurchase(t);
  const { delegation } = await identity(p);
  const signedPayload = buyerSigns(stopping.w, delegation.payload), revision = p.get().state.protocol.revision;
  stopping.stopped = true;
  await assert.rejects(p.service.agreementDelegation(p.get(), signedPayload), (error) => error.code === 'writes_stopped' || error.cause?.code === 'writes_stopped');
  assert.deepEqual([stopping.signatures, stopping.bytes, sends()], [0, 0, 0]);
  assert.deepEqual(await stopping.states(), []);
  assert.notEqual(p.get().state.protocol.revision, revision, 'the refused request is recorded on the purchase row');
  const suspension = p.get().state.protocol.sellerSuspension;
  assert.ok(suspension, 'the purchase row records a durable sellerSuspension');
  assert.equal(suspension.cause, 'writes_stopped');
  assert.equal(suspension.path, PATHS.contextChallenge);
  assert.equal(typeof suspension.id, 'string');
  assert.equal(typeof suspension.at, 'string');
});

test('the approval gate holds a payment-evidence request without a current approval', async (t) => {
  // The real wire carries the approval reference, and whether the request carries payment evidence, on every request.
  const k = await keylessWorld(t), seen = [], signerFor = k.boundary.signerFor;
  k.boundary.signerFor = (operation, ...rest) => { seen.push(operation); return signerFor(operation, ...rest); };
  await k.send(PATHS.payments);
  await k.send(PATHS.proposals);
  const approvalRef = { purchaseId: k.purchaseId, rev: sessionDelegationRev(k.delegation) };
  assert.deepEqual(seen.map((operation) => [operation.approvalRef, operation.needsApproval]), [[approvalRef, true], [approvalRef, false]]);
  assert.equal(k.bytes, 2);

  // A reader that throws, or a malformed answer, is approval_unreadable at the boundary and at the registry's own signer.
  const cause = new Error('TEST reader failed'), thrown = await keylessWorld(t);
  thrown.read = () => { throw cause; };
  for (const work of [thrown.request(PATHS.payments), thrown.signer().sign(BYTES)]) await assert.rejects(work, (error) => error.code === 'approval_unreadable' && error.cause === cause);
  const malformed = await keylessWorld(t);
  malformed.patch = { approvedAmountOs: 2500000000 };
  await refusesQuietly(malformed, malformed.request(PATHS.payments), 'approval_unreadable');

  // Approved when signed, unapproved at the final gate: the snapshot's needsApproval holds, whatever the caller does to its own object.
  const gate = await keylessWorld(t), operation = wireOperation(gate, { needsApproval: true });
  const signer = gate.boundary.signerFor(operation, wrapperOf(gate.signer()), { transient: true });
  operation.needsApproval = false;
  await signer.sign(BYTES);
  gate.patch = { approvedAt: null };
  const guard = signer.guardTransmit();
  await guard.prepareTransmit();
  assert.throws(() => guard.beforeTransmit(), code('approval_missing'));
  const real = await keylessWorld(t), signed = await real.request(PATHS.payments);
  real.patch = { approvedAt: null };
  await refusesQuietly(real, real.transmit(signed), 'approval_missing');
  // A pre-payment request needs no approval; a request that needs one without an approval reference, or with a non-boolean flag, is refused before signing.
  const open = await keylessWorld(t, { approvedAt: null });
  await open.send(PATHS.proposals);
  assert.equal(open.bytes, 1);
  assert.throws(() => open.boundary.signerFor(wireOperation(open, { needsApproval: true, approvalRef: undefined }), wrapperOf(open.signer()), { transient: true }), code('approval_missing'));
  assert.throws(() => open.boundary.signerFor(wireOperation(open, { needsApproval: 'yes' }), wrapperOf(open.signer()), { transient: true }), TypeError);
  assert.equal(open.signatures, 1);
});

test('the approval revision follows the retained delegation, not the request row', async (t) => {
  const k = await keylessWorld(t);
  const exact = createHash('sha256').update(Buffer.from(canonicalize({ payload: k.delegation.payload, signature: k.delegation.signature }), 'utf8')).digest('hex');
  assert.equal(sessionDelegationRev(k.delegation), exact);
  assert.match(exact, /^[0-9a-f]{64}$/);
  for (const bad of [undefined, { payload: k.delegation.payload }, { payload: k.delegation.payload, signature: '' }, { payload: [], signature: 'TEST' }, { payload: { amount: Number.NaN }, signature: 'TEST' }]) {
    assert.throws(() => sessionDelegationRev(bad), code('approval_unreadable'));
  }
  // A renewed delegation has another revision: a request under the old one is refused, one under the new one sends.
  const old = k.wire(), renewed = await signedDelegation(k.w, k.claim, DEADLINE - 1000);
  assert.notEqual(sessionDelegationRev(renewed), exact);
  k.delegation = renewed;
  k.operation = { id: k.purchaseId, state: { protocol: { sessionDelegation: renewed } } };
  await refusesQuietly(k, k.request(PATHS.proposals, old), 'approval_revision_changed');
  await k.send(PATHS.proposals);
  assert.equal(k.bytes, 1);
  // The purchase service names the retained signed delegation, after its request record has advanced the row's revision.
  const service = await keylessPurchase(t), { p } = service;
  const { delegation } = await identity(p);
  const before = p.get().state.protocol.revision;
  const { message } = await p.service.agreementDelegation(p.get(), buyerSigns(service.k.w, delegation.payload));
  assert.equal(typeof message, 'string');
  assert.notEqual(p.get().state.protocol.revision, before);
  assert.deepEqual([service.k.signatures, service.sends()], [1, 1]);
});

test('a signature made before a change is held and not sent', async (t) => {
  for (const change of [(k) => { k.stopped = true; }, () => setPurchaseAdmission('held'), (k) => { k.patch = { withdrawn: true }; }, (k) => k.fence.replaceConnection(async () => {})]) {
    const k = await keylessWorld(t), signed = await k.request();
    await change(k);
    await assert.rejects(k.transmit(signed));
    setPurchaseAdmission('testnet-tp1');
    assert.deepEqual([k.signatures, k.bytes], [1, 0]);
    assert.deepEqual(await settledStates(k, 2), ['signed', 'signed-held']);
  }
  const k = await keylessWorld(t);
  for (const [patch, options] of [[{ kind: 'signature' }, { transient: true }], [{ paidWrite: true, debitOs: '1' }, { transient: true }], [{ k1Rev: 1 }, { transient: true }], [{}, {}]]) {
    assert.throws(() => k.boundary.signerFor(wireOperation(k, patch), wrapperOf(k.signer()), options), code('keyless_operation_forbidden'));
  }
  assert.equal(k.signatures, 0);
});

test('an explicit resume through seller HTTP is refused before any attempt', async (t) => {
  // Through a real purchase's keyless boundary and SQLite-backed request records, the resume is refused before any request record, signature or byte.
  const { k: resumed, p, sends } = await keylessPurchase(t);
  const recorded = structuredClone(p.get().state);
  const { transaction } = createSqlitePurchaseStore();
  let current = p.get();
  const holder = { get: () => current, set: (next) => { current = next; } };
  const requestRecords = createSellerRequestRecords({ db: p.db, ops: p.ops, transaction, holder, now: () => resumed.w.state.time });
  const client = createSellerHttpsClient({ publicEndpoint: PUBLIC_ENDPOINT, authentication: resumed.wire(), connector: { send: async () => { resumed.bytes++; throw new Error('TEST no seller'); } },
    requestRecords, explicitResume: (path) => path === PATHS.commitments });
  await assert.rejects(client.request(PATHS.commitments, { jobId: JOB }), (error) => error.code === 'keyless_explicit_resume_forbidden' && error.name === 'OperationError');
  assert.deepEqual(p.get().state, recorded, 'the purchase row is unchanged');
  assert.equal(p.get().state.protocol.sellerRequests, undefined, 'no request record is written to the purchase row');
  assert.deepEqual([resumed.signatures, resumed.bytes, sends()], [0, 0, 0]);
  assert.deepEqual(await resumed.states(), []);
  const k = await keylessWorld(t);
  const auth = k.wire(), signed = await auth.request(PATHS.commitments, { jobId: JOB }, JSON.stringify({ jobId: JOB }));
  await refusesQuietly(k, auth.resumeProof(signed), 'keyless_explicit_resume_forbidden');
});

test('a timeout at any step sends nothing and a late signature is dropped', async (t) => {
  // At entry: the boundary's first authority read does not answer.
  const entry = await keylessWorld(t);
  entry.onBoundaryLocal = () => { entry.onBoundaryLocal = null; hangNextAuthorityRead(entry); };
  const atEntry = entry.request();
  await settleUntil(() => entry.clock.timers.size > 0);
  entry.clock.advance(AUTHORITY_READ_DEADLINE_MS);
  await refusesQuietly(entry, atEntry, 'tp1_authority_timeout');
  // While signing: the signer does not answer in time, and its late signature is never released.
  const slow = await keylessWorld(t);
  let release, reached = false;
  const late = new Promise((resolve) => { release = resolve; });
  slow.beforeSign = () => { reached = true; return late; };
  const signing = slow.request();
  await settleUntil(() => reached);
  slow.clock.advance(AUTHORITY_READ_DEADLINE_MS);
  await assert.rejects(signing, code('eb_sign_timeout'));
  release();
  await settleUntil(() => slow.signatures === 1);
  assert.equal(slow.bytes, 0);
  assert.deepEqual(await slow.states(), []);
  // After signing: the boundary's next authority read does not answer, and the signature is held.
  const after = await keylessWorld(t);
  after.afterSign = () => { after.afterSign = null; hangNextAuthorityRead(after); };
  const afterSigning = after.request();
  await settleUntil(() => after.signatures === 1 && after.clock.timers.size > 0);
  after.clock.advance(AUTHORITY_READ_DEADLINE_MS);
  await assert.rejects(afterSigning, code('tp1_authority_timeout'));
  assert.equal(after.bytes, 0);
  assert.deepEqual(await after.states(), ['signed', 'signed-held']);
});

test('the signed scope is checked against the approval record', async (t) => {
  for (const scope of [() => ({ approvedAmountOs: '1' }), () => ({ approvedAt: T0 + 1 }), (k) => ({ buyer: k.w.other.claim })]) {
    const k = await keylessWorld(t), patch = scope(k);
    await k.send(PATHS.payments);
    k.patch = patch;
    await refusesQuietly(k, k.request(PATHS.payments), 'approval_scope_changed');
    assert.equal(k.registry.state(k.operation), 'gone');
  }
  // A reader that finds the approval's Agreement changed answers closed.
  const changed = await keylessWorld(t);
  changed.read = () => ({ current: false, code: 'approval_missing' });
  await refusesQuietly(changed, changed.request(PATHS.payments), 'approval_missing');
  // A first delegation may not end after the purchase's own approval deadline.
  const { p } = await keylessPurchase(t, (operation) => ({ expiresAt: Date.parse(operation.expiresAt) + 60_000 }));
  await assert.rejects(identity(p), code('seller_delegation_invalid'));
  assert.equal(p.get().state.protocol.sessionDelegation, undefined);
});

test('an ordinary Node-wallet seller request signs and sends once with no approval reference', async (t) => {
  const w = await sellerWorld(t), keys = createSellerSessionKeys(), seller = challengeSeller(w);
  t.after(() => keys.stopAll());
  let signatures = 0, sends = 0;
  const p = await purchase(t, w, { seller: async (...args) => { sends++; return seller(...args); }, sessionSignerFor: (operation) => {
    const signer = keys.signerFor(operation);
    return { claim: signer.claim, async sign(bytes) { signatures++; return signer.sign(bytes); } };
  } });
  keys.start(p.op.id);
  const { delegation } = await identity(p);
  const { message } = await p.service.agreementDelegation(p.get(), buyerSigns(w, delegation.payload));
  assert.equal(typeof message, 'string');
  assert.deepEqual([signatures, sends], [1, 1]);
});

test('each closed approval answer gives the same code at the guarded signer and at the boundary gate', async (t) => {
  for (const [answered, expected] of CLOSED_ANSWERS) {
    const closed = () => ({ current: false, code: answered });
    const direct = await keylessWorld(t);
    direct.read = closed;
    await refusesQuietly(direct, direct.signer().sign(BYTES), expected);
    const entry = await keylessWorld(t);
    entry.read = closed;
    await refusesQuietly(entry, entry.request(), expected);
    const final = await keylessWorld(t), signed = await final.request();
    final.read = closed;
    await refusesQuietly(final, final.transmit(signed), expected);
  }
});

test('a request signs before the key end and refuses at it', async (t) => {
  // The end is the least of the first signed expiry, the original deadline and the current deadline.
  for (const [options, patch, end] of [[{ expiresAt: DEADLINE - 10_000 }, {}, DEADLINE - 10_000], [{ expiresAt: DEADLINE + 10_000 }, {}, DEADLINE],
    [{ expiresAt: DEADLINE + 10_000 }, { currentDeadline: DEADLINE - 20_000 }, DEADLINE - 20_000]]) {
    const k = await keylessWorld(t, options);
    await k.send(PATHS.proposals);
    k.patch = patch;
    const auth = k.wire();
    k.w.state.time = end - 1;
    await k.send(PATHS.proposals, auth);
    k.w.state.time = end;
    await refusesQuietly(k, k.request(PATHS.proposals, auth), 'session_key_expired');
    assert.equal(k.bytes, 2);
  }
  // A renewal that names a later expiry does not move the end.
  const k = await keylessWorld(t, { expiresAt: DEADLINE - 10_000 });
  await k.send(PATHS.proposals);
  k.delegation = await signedDelegation(k.w, k.claim, DEADLINE);
  k.operation = { id: k.purchaseId, state: { protocol: { sessionDelegation: k.delegation } } };
  const renewed = k.wire();
  k.w.state.time = DEADLINE - 10_000;
  await refusesQuietly(k, k.request(PATHS.proposals, renewed), 'session_key_expired');
  assert.equal(k.registry.state(k.operation), 'gone');
  // A read route is refused once the wire's own delegation has expired, also when the approval reads as live.
  const read = await keylessWorld(t, { expiresAt: DEADLINE });
  const short = await signedDelegation(read.w, read.claim, T0 + 1000);
  const auth = read.wire({ evidence: true, delegation: short });
  read.w.state.time = T0 + 1000;
  await refusesQuietly(read, read.request(PATHS.state, auth), 'peer_delegation_expired');
});

test('approved and never-approved purchases both refuse at the deadline', async (t) => {
  for (const approvedAt of [T0, null]) {
    const k = await keylessWorld(t, { approvedAt, expiresAt: DEADLINE + 10_000 });
    if (approvedAt === null) await refusesQuietly(k, k.request(PATHS.payments), 'approval_missing');
    await k.send(PATHS.proposals);
    const auth = k.wire();
    k.w.state.time = DEADLINE;
    await refusesQuietly(k, k.request(PATHS.proposals, auth), 'session_key_expired');
    assert.equal(k.bytes, 1);
  }
});

test('a withdrawal between preparation and the final gate sends nothing', async (t) => {
  const k = await keylessWorld(t), signed = await k.request(PATHS.payments);
  await signed.transmitGuards.prepareTransmit();
  k.patch = { withdrawn: true };
  assert.throws(() => signed.transmitGuards.beforeTransmit(), code('approval_withdrawn'));
  assert.equal(k.registry.state(k.operation), 'gone');
  k.patch = {};
  await assert.rejects(async () => k.request(PATHS.payments), code('session_gone_reapprove'));
  assert.deepEqual([k.signatures, k.bytes], [1, 0]);
});

test('a second purchase, copied binding or changed amount cannot use the first key', async (t) => {
  for (const scope of [() => ({ purchaseId: 'TEST-second-purchase' }), (k) => ({ binding: { ...k.w.binding, localDigest: '0'.repeat(64) } }), () => ({ approvedAmountOs: '2500000001' })]) {
    const k = await keylessWorld(t);
    await k.send(PATHS.payments);
    k.patch = scope(k);
    await refusesQuietly(k, k.request(PATHS.payments), 'approval_scope_changed');
  }
  // The registry has no key for another purchase, so its signer is never handed out.
  const k = await keylessWorld(t);
  assert.throws(() => k.wire({ operation: { id: 'TEST-second-purchase', state: k.operation.state } }), code('session_gone_reapprove'));
});

test('every window, deadline and withdrawal outcome holds on real routes', async (t) => {
  const outcomes = [
    ['inside the window, approved', {}, () => {}, null],
    ['inside the window, never approved', { approvedAt: null }, () => {}, 'approval_missing'],
    ['at the deadline, approved', {}, (k) => { k.w.state.time = DEADLINE; }, 'session_key_expired'],
    ['at the deadline, never approved', { approvedAt: null }, (k) => { k.w.state.time = DEADLINE; }, 'session_key_expired'],
    ['after withdrawal', {}, (k) => { k.patch = { withdrawn: true }; }, 'approval_withdrawn'],
  ];
  for (const path of [PATHS.payments, PATHS.state]) {
    for (const [label, options, change, expected] of outcomes) {
      const k = await keylessWorld(t, { expiresAt: DEADLINE + 10_000, ...options });
      const auth = k.wire({ evidence: true });
      change(k);
      if (expected === null) await k.send(path, auth);
      else await refusesQuietly(k, k.request(path, auth), expected);
      assert.deepEqual([k.signatures, k.bytes], expected === null ? [1, 1] : [0, 0], `${path} ${label}`);
    }
  }
  for (const [label, change, expected] of [['inside the window', () => {}, null], ['at the deadline', (k) => { k.w.state.time = DEADLINE; }, 'session_key_expired']]) {
    const k = await keylessWorld(t, { approvedAt: null, expiresAt: DEADLINE + 10_000 });
    const auth = k.wire();
    change(k);
    if (expected === null) await k.send(PATHS.proposals, auth);
    else await refusesQuietly(k, k.request(PATHS.proposals, auth), expected);
    assert.equal(k.bytes, expected === null ? 1 : 0, `pre-payment ${label}`);
  }
});
