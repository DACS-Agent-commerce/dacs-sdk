import test from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, randomFillSync, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createSellerSessionKeys, createSellerSessionKeysInternal } from '../src/dacs/seller-session-keys.mjs';
import {
  brandBinding, brandWireWrapper, isBrandedBinding, isGuardedRegistry, isKeylessBoundary, isRegisteredApprovalPort, isWireWrapper,
  registerApprovalPort, registerBoundaryStop, registryOfBoundaryStop, registryOfSigner, registryOfWireWrapper, stopSessionOfBoundary,
} from '../src/dacs/keyless-brands.mjs';

const CLAIM = /^did:demos:agent:[0-9a-f]{64}$/;
const code = (expected) => (error) => error.code === expected;
const operation = (id, protocol = {}) => ({ id, state: { protocol } });
const delegationNaming = (claim) => ({ payload: { sessionPublicKey: claim.slice('did:demos:agent:'.length) }, signature: 'c2ln' });
const SPKI_ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const verifiesUnder = (claim, bytes, signature) => verify(null, bytes, createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, Buffer.from(claim.slice('did:demos:agent:'.length), 'hex')]), format: 'der', type: 'spki' }), signature);

// Every value reachable through own properties, not through closures.
function reachable(root) {
  const seen = new Set(), values = [];
  const visit = (value) => {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function') || seen.has(value)) { if (typeof value === 'string') values.push(value); return; }
    seen.add(value); values.push(value);
    for (const key of Reflect.ownKeys(value)) visit(value[key]);
  };
  visit(root);
  return values;
}

test('start makes one in-memory ed25519 key per purchase, returns only its claim, and a second start in the same process returns the same claim', async () => {
  const keys = createSellerSessionKeys();
  const first = keys.start('purchase-1'), again = keys.start('purchase-1'), other = keys.start('purchase-2');
  assert.deepEqual(Object.keys(first), ['claim']);
  assert.match(first.claim, CLAIM);
  assert.equal(again.claim, first.claim);
  assert.notEqual(other.claim, first.claim);
  const signer = keys.signerFor(operation('purchase-1'));
  assert.equal(signer.claim, first.claim);
  const bytes = Buffer.from('signed bytes');
  assert.equal(verifiesUnder(first.claim, bytes, await signer.sign(bytes)), true);
});

test('the session-key module imports no file-system, SQLite or journal module, and no member of the registry or of a signer holds key or seed bytes', () => {
  const source = readFileSync(new URL('../src/dacs/seller-session-keys.mjs', import.meta.url), 'utf8');
  const imports = [...source.matchAll(/^import .* from '([^']+)'/gm)].map((match) => match[1]);
  assert.deepEqual(imports.filter((name) => /fs|sqlite|journal|store/i.test(name)), []);
  const keys = createSellerSessionKeys();
  keys.start('purchase-1');
  const found = [...reachable(keys), ...reachable(keys.signerFor(operation('purchase-1')))];
  assert.equal(found.some((value) => ArrayBuffer.isView(value) || value instanceof ArrayBuffer), false);
  assert.equal(found.some((value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)), false);
  assert.equal(found.some((value) => typeof value === 'object' && value !== null && Object.prototype.toString.call(value) === '[object KeyObject]'), false);
});

test('after stop, and in a new registry standing for a restart, signerFor answers session_gone_reapprove for a purchase with a retained delegation and session_not_started for one without, and a signer handed out before stop refuses to sign', async () => {
  const keys = createSellerSessionKeys(), { claim } = keys.start('purchase-1');
  const retained = operation('purchase-1', { sessionDelegation: delegationNaming(claim) });
  const handedOut = keys.signerFor(retained);
  assert.equal(keys.stop('purchase-1'), true);
  assert.equal(keys.stop('purchase-1'), false);
  assert.throws(() => keys.signerFor(retained), code('session_gone_reapprove'));
  assert.throws(() => keys.signerFor(operation('purchase-1')), code('session_not_started'));
  await assert.rejects(handedOut.sign(Buffer.from('late')), code('session_gone_reapprove'));
  const restarted = createSellerSessionKeys();
  assert.throws(() => restarted.signerFor(retained), code('session_gone_reapprove'));
  assert.throws(() => restarted.signerFor(operation('purchase-1')), code('session_not_started'));
  restarted.start('purchase-1'); restarted.start('purchase-2');
  assert.equal(restarted.stopAll(), 2);
  assert.equal(restarted.stopAll(), 0);
});

test('a signer kept across stop and start refuses session_gone_reapprove instead of signing with the replacement key, and a fresh signer signs under the new claim', async () => {
  const keys = createSellerSessionKeys(), first = keys.start('purchase-1');
  const stale = keys.signerFor(operation('purchase-1'));
  assert.equal(keys.stop('purchase-1'), true);
  const second = keys.start('purchase-1');
  assert.notEqual(second.claim, first.claim);
  assert.equal(stale.claim, first.claim);
  const bytes = Buffer.from('kept across stop and start');
  await assert.rejects(stale.sign(bytes), code('session_gone_reapprove'));
  const fresh = keys.signerFor(operation('purchase-1'));
  assert.equal(fresh.claim, second.claim);
  assert.equal(verifiesUnder(second.claim, bytes, await fresh.sign(bytes)), true);
  keys.stopAll();
});

test("state reports live, gone and not_started from the registry and the purchase's retained delegation alone", () => {
  const keys = createSellerSessionKeys();
  assert.equal(keys.state(operation('purchase-1')), 'not_started');
  const { claim } = keys.start('purchase-1');
  assert.equal(keys.state(operation('purchase-1')), 'live');
  assert.equal(keys.state(operation('purchase-1', { sessionDelegation: delegationNaming(claim) })), 'live');
  assert.equal(keys.state(operation('purchase-1', { sessionDelegation: delegationNaming(`did:demos:agent:${'ab'.repeat(32)}`) })), 'gone');
  keys.stop('purchase-1');
  assert.equal(keys.state(operation('purchase-1', { sessionDelegation: delegationNaming(claim) })), 'gone');
  assert.equal(keys.state(operation('purchase-1', { pendingSessionDelegation: { payload: delegationNaming(claim).payload } })), 'gone');
  assert.equal(keys.state(operation('purchase-1')), 'not_started');
});

test('start refuses an operation id that is not a non-empty string with session_operation_invalid and creates no key', () => {
  const keys = createSellerSessionKeys();
  for (const id of [undefined, '', 7, {}]) {
    assert.throws(() => keys.start(id), (error) => error instanceof TypeError && error.message === 'session_operation_invalid');
    assert.equal(keys.state({ id, state: { protocol: {} } }), 'not_started');
  }
  assert.equal(keys.stopAll(), 0);
});

const NOW = 1_900_000_000_000, WINDOW_MS = 30 * 60 * 1000, DEADLINE = NOW + WINDOW_MS, TIMER_LIMIT_MS = 2 ** 31 - 1;
const BUYER = 'did:demos:agent:TEST-buyer', BINDING = { profile: 'TEST-profile', chainIdentity: 'TEST-chain' };
const BYTES = Buffer.from('TEST-signed-bytes');
const typeError = (message) => (error) => error instanceof TypeError && error.message === message;
const zeroed = (buffer) => buffer.every((byte) => byte === 0);
const delegatedOperation = (id, claim, { notBefore = NOW - 1000, expiresAt = DEADLINE } = {}) =>
  operation(id, { sessionDelegation: { payload: { sessionPublicKey: claim.slice('did:demos:agent:'.length), notBefore, expiresAt }, signature: 'c2ln' } });

// A guarded registry whose random source records every seed buffer it fills.
function guardedKeys() {
  const seeds = [];
  const keys = createSellerSessionKeysInternal({ guarded: true, fillRandom: (buffer) => { randomFillSync(buffer); seeds.push(buffer); } });
  return { keys, seeds };
}
// An approval port for one purchase, registered for `keys` unless it is null. A test replaces `forStart` or `current` to change an answer.
function approvalPort(keys, purchaseId = 'purchase-1') {
  const scope = () => ({ purchaseId, buyer: BUYER, binding: { ...BINDING } });
  const port = {
    forStart: () => ({ ...scope(), originalDeadline: DEADLINE, approvedAt: NOW, terminal: false }),
    current: () => ({ current: true, ...scope(), signedDelegation: { payload: {}, signature: 'c2ln' }, rev: 1, originalDeadline: DEADLINE,
      currentDeadline: DEADLINE, approvedAt: NOW, approvedAmountOs: '2500000000', terminal: false, withdrawn: false }),
    readForStart: (id) => port.forStart(id),
    read: (id) => port.current(id),
  };
  if (keys) registerApprovalPort(keys, port);
  return port;
}
// A guarded key started for purchase-1 on a test clock, with the operation whose retained delegation names it.
function startedKey(t) {
  const { keys, seeds } = guardedKeys(), port = approvalPort(keys), clock = { time: NOW };
  const { claim } = keys.start('purchase-1', { approval: port, now: () => clock.time });
  t.after(() => keys.stopAll());
  return { keys, seeds, port, clock, claim, seed: seeds[0], delegated: delegatedOperation('purchase-1', claim) };
}

test('createSellerSessionKeys accepts only { guarded: true } as options and refuses any other options with session_options_invalid', () => {
  const accessor = Object.defineProperty({}, 'guarded', { get: () => true, enumerable: true });
  for (const options of [null, {}, { guarded: false }, { guarded: 'true' }, { guarded: true, extra: 1 }, accessor, [true]]) {
    assert.throws(() => createSellerSessionKeys(options), typeError('session_options_invalid'));
  }
  assert.equal(isGuardedRegistry(createSellerSessionKeys({ guarded: true })), true);
  assert.equal(isGuardedRegistry(createSellerSessionKeys()), false);
});

test('the port and boundary registrations refuse an unguarded registry, an incomplete port, a boundary that is not an object, a stop no guarded registry made, and a second stop for one boundary', () => {
  const { keys } = guardedKeys(), unguarded = createSellerSessionKeys(), port = approvalPort(null);
  for (const registry of [unguarded, {}, { ...keys }, null]) assert.throws(() => registerApprovalPort(registry, port), typeError('keyless_registry_invalid'));
  for (const incomplete of [null, {}, { read: port.read }, { readForStart: port.readForStart }, { read: 1, readForStart: port.readForStart }]) {
    assert.throws(() => registerApprovalPort(keys, incomplete), typeError('keyless_approval_invalid'));
  }
  registerApprovalPort(keys, port);
  registerApprovalPort(keys, port);
  for (const boundary of [null, undefined, 'TEST-boundary']) assert.throws(() => registerBoundaryStop(boundary, keys.boundaryStop), typeError('keyless_boundary_invalid'));
  for (const stop of [() => true, keys.stop, unguarded.boundaryStop]) assert.throws(() => registerBoundaryStop({}, stop), typeError('keyless_stop_invalid'));
  const boundary = { signerFor() {} };
  registerBoundaryStop(boundary, keys.boundaryStop);
  registerBoundaryStop(boundary, keys.boundaryStop);
  assert.throws(() => registerBoundaryStop(boundary, guardedKeys().keys.boundaryStop), typeError('keyless_boundary_registered'));
  assert.equal(stopSessionOfBoundary(boundary), keys.boundaryStop);
});

test('each brand and lookup answers for the object it was given and not for a copy or another object', () => {
  const { keys } = guardedKeys(), unguarded = createSellerSessionKeys(), port = approvalPort(keys), boundary = { signerFor() {} };
  registerBoundaryStop(boundary, keys.boundaryStop);
  assert.deepEqual([isGuardedRegistry(keys), isGuardedRegistry({ ...keys }), isGuardedRegistry(unguarded)], [true, false, false]);
  assert.deepEqual([registryOfBoundaryStop(keys.boundaryStop), registryOfBoundaryStop(keys.stop)], [keys, undefined]);
  assert.equal(Object.isFrozen(keys.boundaryStop), true);
  assert.deepEqual([isRegisteredApprovalPort(keys, port), isRegisteredApprovalPort(keys, { ...port }), isRegisteredApprovalPort(guardedKeys().keys, port)], [true, false, false]);
  assert.deepEqual([isKeylessBoundary(boundary), isKeylessBoundary({ ...boundary }), stopSessionOfBoundary({ ...boundary })], [true, false, undefined]);
  const binding = brandBinding({ ...BINDING });
  assert.deepEqual([isBrandedBinding(binding), isBrandedBinding({ ...binding })], [true, false]);
  keys.start('purchase-1', { approval: port, now: () => NOW });
  unguarded.start('purchase-1');
  const signer = keys.signerFor(operation('purchase-1'));
  assert.deepEqual([registryOfSigner(signer), registryOfSigner({ ...signer })], [keys, undefined]);
  const wrapper = brandWireWrapper({}, signer);
  assert.deepEqual([isWireWrapper(wrapper), registryOfWireWrapper(wrapper), isWireWrapper({ ...wrapper }), registryOfWireWrapper({})], [true, keys, false, undefined]);
  for (const other of [{ ...signer }, unguarded.signerFor(operation('purchase-1'))]) assert.throws(() => brandWireWrapper({}, other), typeError('keyless_signer_invalid'));
  keys.stopAll();
  unguarded.stopAll();
});

test('a guarded start refuses each bad call before any seed is drawn, and its registered port starts one key and returns only the claim', () => {
  const { keys, seeds } = guardedKeys(), port = approvalPort(keys), now = () => NOW, good = port.forStart, failure = new Error('TEST-reader-failure');
  const refuses = (options, check) => assert.throws(() => keys.start('purchase-1', options), check);
  assert.throws(() => keys.start('purchase-1'), typeError('session_start_guard_required'));
  const accessor = Object.defineProperty({ approval: port }, 'now', { get: () => now, enumerable: true });
  for (const options of [null, { approval: port }, { approval: port, now, end: DEADLINE }, accessor, { approval: port, now: NOW }]) refuses(options, typeError('session_start_options_invalid'));
  for (const approval of [{ ...port }, approvalPort(guardedKeys().keys), approvalPort(null)]) refuses({ approval, now }, typeError('session_start_approval_unregistered'));
  const answers = [
    [() => undefined, 'approval_unreadable'], [() => { throw failure; }, 'approval_unreadable', failure], [() => ({ purchaseId: 'purchase-1' }), 'approval_unreadable'],
    ...['approval_missing', 'approval_withdrawn', 'approval_terminal'].map((code) => [() => ({ current: false, code }), code]),
    [() => ({ current: false, code: 'TEST-other' }), 'approval_unreadable'], [() => ({ ...good(), binding: 'TEST-binding' }), 'approval_unreadable'],
    [() => ({ ...good(), purchaseId: 'purchase-2' }), 'approval_scope_changed'], [() => ({ ...good(), approvedAt: DEADLINE + 1 }), 'approval_missing'],
  ];
  for (const [answer, expected, cause] of answers) {
    port.forStart = answer;
    refuses({ approval: port, now }, (error) => error.code === expected && error.cause === cause);
  }
  port.forStart = good;
  for (const at of [DEADLINE, DEADLINE + 1]) refuses({ approval: port, now: () => at }, code('session_start_deadline_passed'));
  assert.equal(seeds.length, 0);
  const started = keys.start('purchase-1', { approval: port, now });
  assert.deepEqual(Object.keys(started), ['claim']);
  assert.match(started.claim, CLAIM);
  assert.equal(seeds.length, 1);
  keys.stopAll();
});

test('a repeat start with the same scope keeps the live key, another scope is refused and the key still signs, a start at or after the deadline is refused whether or not approved in time, and a new registry starts a new key', async (t) => {
  const { keys, seeds, port, claim, delegated } = startedKey(t), good = port.forStart;
  assert.equal(keys.start('purchase-1', { approval: port, now: () => NOW }).claim, claim);
  for (const change of [{ binding: { ...BINDING, profile: 'TEST-other' } }, { buyer: 'did:demos:agent:TEST-other' }, { originalDeadline: DEADLINE - 1 }]) {
    port.forStart = () => ({ ...good(), ...change });
    assert.throws(() => keys.start('purchase-1', { approval: port, now: () => NOW }), code('session_start_scope_conflict'));
  }
  assert.equal(seeds.length, 1);
  assert.equal(verifiesUnder(claim, BYTES, await keys.signerFor(delegated).sign(BYTES)), true);
  for (const approvedAt of [NOW, null]) {
    const late = guardedKeys(), latePort = approvalPort(late.keys), lateGood = latePort.forStart;
    latePort.forStart = () => ({ ...lateGood(), approvedAt });
    assert.throws(() => late.keys.start('purchase-1', { approval: latePort, now: () => DEADLINE }), code('session_start_deadline_passed'));
    assert.equal(late.seeds.length, 0);
  }
  const restarted = guardedKeys(), fresh = restarted.keys.start('purchase-1', { approval: approvalPort(restarted.keys), now: () => NOW });
  assert.notEqual(fresh.claim, claim);
  assert.equal(restarted.seeds.length, 1);
  restarted.keys.stopAll();
});

test('a guarded signerFor returns the claim before any delegation exists, and sign refuses session_delegation_unavailable until the retained delegation names the key and is current', async (t) => {
  const { keys, claim, delegated } = startedKey(t);
  const provisional = keys.signerFor(operation('purchase-1'));
  assert.equal(provisional.claim, claim);
  await assert.rejects(provisional.sign(BYTES), code('session_delegation_unavailable'));
  const notYet = delegatedOperation('purchase-1', claim, { notBefore: NOW + 1 });
  const otherKey = delegatedOperation('purchase-1', `did:demos:agent:${'ab'.repeat(32)}`);
  const pendingOnly = operation('purchase-1', { pendingSessionDelegation: delegated.state.protocol.sessionDelegation });
  for (const snapshot of [notYet, otherKey, pendingOnly]) await assert.rejects(keys.signerFor(snapshot).sign(BYTES), code('session_delegation_unavailable'));
  assert.equal(keys.state(delegated), 'live');
  assert.equal(verifiesUnder(claim, BYTES, await keys.signerFor(delegated).sign(BYTES)), true);
});

test('the key signs before its latch and refuses session_key_expired at it with the seed zeroed; a lower signed expiry or port deadline lowers the latch, and a later renewal expiry does not raise it', async (t) => {
  const first = startedKey(t), handle = first.keys.signerFor(first.delegated);
  first.clock.time = DEADLINE - 1;
  await handle.sign(BYTES);
  first.clock.time = DEADLINE;
  await assert.rejects(handle.sign(BYTES), code('session_key_expired'));
  assert.equal(zeroed(first.seed), true);
  const lower = NOW + 10 * 60 * 1000, signed = startedKey(t), retained = signed.delegated.state.protocol.sessionDelegation;
  signed.keys.signerFor(delegatedOperation('purchase-1', signed.claim, { expiresAt: lower }));
  const renewal = signed.keys.signerFor(operation('purchase-1', { sessionDelegation: retained, pendingSessionDelegation: { payload: { ...retained.payload, expiresAt: DEADLINE + WINDOW_MS } } }));
  signed.clock.time = lower;
  await assert.rejects(renewal.sign(BYTES), code('session_key_expired'));
  assert.equal(zeroed(signed.seed), true);
  const ported = startedKey(t), current = ported.port.current, portHandle = ported.keys.signerFor(ported.delegated);
  ported.port.current = () => ({ ...current(), currentDeadline: lower });
  await portHandle.sign(BYTES);
  ported.port.current = current;
  ported.clock.time = lower;
  await assert.rejects(portHandle.sign(BYTES), code('session_key_expired'));
  assert.equal(zeroed(ported.seed), true);
});

test('a withdrawn approval refuses the next sign and zeroes the key, a throwing or malformed reader is approval_unreadable with its cause and the key zeroed, and a later current answer revives nothing', async (t) => {
  const failure = new Error('TEST-reader-failure');
  const answers = [[() => ({ current: false, code: 'approval_withdrawn' }), 'approval_withdrawn'], [() => { throw failure; }, 'approval_unreadable', failure],
    [() => ({ current: true }), 'approval_unreadable'], [(current) => ({ ...current(), withdrawn: true }), 'approval_unreadable'],
    [(current) => ({ ...current(), currentDeadline: '1' }), 'approval_unreadable'], [() => ({ current: false, code: 'TEST-other' }), 'approval_unreadable']];
  for (const [answer, expected, cause] of answers) {
    const key = startedKey(t), handle = key.keys.signerFor(key.delegated), current = key.port.current;
    key.port.current = () => answer(current);
    await assert.rejects(handle.sign(BYTES), (error) => error.code === expected && error.cause === cause);
    assert.equal(zeroed(key.seed), true, expected);
    key.port.current = current;
    await assert.rejects(handle.sign(BYTES), code('session_gone_reapprove'));
    assert.throws(() => key.keys.signerFor(key.delegated), code('session_gone_reapprove'));
  }
});

test('a current approval for another purchase, buyer or binding refuses approval_scope_changed with the key zeroed, and a key of one purchase never signs for another', async (t) => {
  for (const change of [{ purchaseId: 'purchase-2' }, { buyer: 'did:demos:agent:TEST-other' }, { binding: { ...BINDING, profile: 'TEST-other' } }]) {
    const key = startedKey(t), current = key.port.current;
    key.port.current = () => ({ ...current(), ...change });
    await assert.rejects(key.keys.signerFor(key.delegated).sign(BYTES), code('approval_scope_changed'));
    assert.equal(zeroed(key.seed), true);
  }
  const key = startedKey(t), other = key.keys.start('purchase-2', { approval: approvalPort(key.keys, 'purchase-2'), now: () => NOW });
  assert.notEqual(other.claim, key.claim);
  await assert.rejects(key.keys.signerFor(delegatedOperation('purchase-2', key.claim)).sign(BYTES), code('session_delegation_unavailable'));
  const signature = await key.keys.signerFor(delegatedOperation('purchase-2', other.claim)).sign(BYTES);
  assert.deepEqual([verifiesUnder(other.claim, BYTES, signature), verifiesUnder(key.claim, BYTES, signature)], [true, false]);
});

test('stop, withdrawal, boundaryStop and stopAll each zero every byte of the seed buffer the random source filled, and the old handle then refuses', async (t) => {
  const triggers = {
    stop: (key) => assert.equal(key.keys.stop('purchase-1'), true),
    withdrawal: async (key, handle) => {
      key.port.current = () => ({ current: false, code: 'approval_withdrawn' });
      await assert.rejects(handle.sign(BYTES), code('approval_withdrawn'));
    },
    boundaryStop: (key) => assert.deepEqual([key.keys.boundaryStop('purchase-1'), key.keys.boundaryStop('purchase-1')], [true, false]),
    stopAll: (key) => assert.equal(key.keys.stopAll(), 1),
  };
  for (const [name, trigger] of Object.entries(triggers)) {
    const key = startedKey(t), handle = key.keys.signerFor(key.delegated);
    assert.equal(zeroed(key.seed), false, name);
    await trigger(key, handle);
    assert.equal(zeroed(key.seed), true, name);
    await assert.rejects(handle.sign(BYTES), code('session_gone_reapprove'), name);
  }
  const { keys, seeds } = guardedKeys();
  for (const id of ['purchase-1', 'purchase-2']) keys.start(id, { approval: approvalPort(keys, id), now: () => NOW });
  assert.equal(keys.stopAll(), 2);
  assert.deepEqual(seeds.map(zeroed), [true, true]);
});

test('the expiry timer zeroes the seed at the approval deadline with no further call', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW });
  const { keys, seeds } = guardedKeys();
  keys.start('purchase-1', { approval: approvalPort(keys), now: () => Date.now() });
  t.mock.timers.tick(WINDOW_MS - 1);
  assert.equal(zeroed(seeds[0]), false);
  t.mock.timers.tick(1);
  assert.equal(zeroed(seeds[0]), true);
  assert.throws(() => keys.signerFor(operation('purchase-1')), code('session_not_started'));
});

test('the expiry timer does not hold the process open, and stop clears it', (t) => {
  const armed = t.mock.method(globalThis, 'setTimeout'), cleared = t.mock.method(globalThis, 'clearTimeout');
  const { keys } = guardedKeys();
  keys.start('purchase-1', { approval: approvalPort(keys), now: () => NOW });
  const timer = armed.mock.calls.at(-1).result;
  assert.equal(timer.hasRef(), false);
  keys.stop('purchase-1');
  assert.equal(cleared.mock.calls.at(-1).arguments[0], timer);
});

test('a latch lowered after start re-arms the timer earlier, and a deadline beyond the timer limit does not stop the key at the clamp', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW });
  const lowered = guardedKeys(), { claim } = lowered.keys.start('purchase-1', { approval: approvalPort(lowered.keys), now: () => Date.now() });
  lowered.keys.signerFor(delegatedOperation('purchase-1', claim, { expiresAt: NOW + 60_000 }));
  t.mock.timers.tick(60_000);
  assert.equal(zeroed(lowered.seeds[0]), true);
  const far = guardedKeys(), port = approvalPort(far.keys), good = port.forStart, startedAt = Date.now();
  port.forStart = () => ({ ...good(), originalDeadline: startedAt + TIMER_LIMIT_MS + 1000 });
  far.keys.start('purchase-1', { approval: port, now: () => Date.now() });
  t.mock.timers.tick(TIMER_LIMIT_MS);
  assert.equal(zeroed(far.seeds[0]), false);
  t.mock.timers.tick(1000);
  assert.equal(zeroed(far.seeds[0]), true);
});
