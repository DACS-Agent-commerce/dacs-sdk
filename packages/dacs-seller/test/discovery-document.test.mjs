// The seller's cached discovery document: signed through the read-only role, signed again when readiness changes or half its
// lifetime has passed, and never served with another `ready`, issued in the future or close to its expiry. Most cases run the
// publisher alone over a bound TP-1 profile with a counting signer and test clocks; the others run the handler (`world`) or
// the composed host.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { canonicalize } from '@kynesyslabs/dacs';
import { DACS_SELLER_DISCOVERY_FORMAT, DACS_SELLER_DISCOVERY_PATH, DACS_SELLER_HTTP_HEADER, DACS_SELLER_HTTP_LIMITS, DACS_SELLER_HTTP_V1, TP1_CAPABILITIES, WireError, signWireRequest } from '@kynesyslabs/dacs/wire';
import { LOCAL, controlledBinding, cryptoCalls, importSellerKey, keyFixture, openOptions } from './helpers/seller-key-fixture.mjs';
import { integrityRoleOf, readOnlyRoleOf } from './helpers/agent-signing.mjs';
import { exchange } from './helpers/d5-http-fixture.mjs';
import { contextHostFixture } from './helpers/host-context-client.mjs';
import { fetchAsHost } from './helpers/listener-host.mjs';
import { seller } from './helpers/protocol-fixture.mjs';
import { authorityReader } from './helpers/wire-authority-fixture.mjs';
import { FIXTURE_ENDPOINT } from './helpers/wire-buyer.mjs';
import { scriptedNode, testWalletSession } from './helpers/kit-wallet-session.mjs';
import { BUYER, CONTINUING, PATHS, READINESS_CAUSES, completions, continuingWorld, proposalFor, jobFor, world } from './helpers/wire-routes-world.mjs';
import { createDiscoveryPublisher } from '../src/discovery-document.mjs';
import { sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import * as guard from '../src/kit-operation-guard.mjs';

const LIFETIME_MS = 600_000;
const REFRESH_AFTER_MS = 300_000;
const DEADLINE_MS = 10_000;
const T0 = 1_793_102_400_000;
const ORIGIN = 'https://seller.example.invalid';
const PIN = Object.freeze({ listingId: 'TEST-discovery-listing', version: 1, contentHash: '0'.repeat(64) });
// The authority reads of one GET that signs, counted from its start: its own binding and discovery checks, then the signing's
// binding and profile checks and the discovery reads before and after the signature.
const READ = Object.freeze({ getBinding: 0, getAuthority: 1, signBinding: 2, signProfile: 3, beforeSignature: 4, afterSignature: 5 });

const flush = async () => { for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve)); };
const payloadOf = (bytes) => JSON.parse(Buffer.from(bytes).toString('utf8')).payload;
/** A refusal's code, status and cause (a cause string, or the cause's own code), or null when `promise` resolves. */
const refusalOf = async (promise) => {
  try { await promise; return null; } catch (error) { return { code: error.code, status: error.status, cause: typeof error.cause === 'string' ? error.cause : error.cause?.code }; }
};
const unavailable = (cause) => ({ code: 'discovery_unavailable', status: 503, cause });

/**
 * The publisher alone over a TP-1 binding whose authority reader the test controls, a counting read-only signer, readiness
 * `state.ready`, the wall clock `state.time` and the deadline clock `state.mono`. With `timers`, setTimeout is mocked and
 * `tick(ms)` moves it and the deadline clock together. stderr lines are kept in `logs`.
 */
async function publisherOf(t, { listingPin = PIN, timers = false } = {}) {
  if (timers) t.mock.timers.enable({ apis: ['setTimeout'] });
  const { binding, control } = await controlledBinding();
  const state = { time: T0, mono: 0, ready: true, local: { ...LOCAL }, failure: null };
  const signer = { minted: 0, calls: 0 };
  const readSigner = async (purpose, body, live) => {
    assert.deepEqual([purpose, body, typeof live], ['discovery', undefined, 'function'], 'the read-only discovery role, with the attempt\'s live check');
    signer.minted++;
    return { claim: seller.claim, async sign(bytes) { signer.calls++; if (state.failure) throw state.failure; return seller.signBytes(bytes); } };
  };
  const publisher = createDiscoveryPublisher({ seller: seller.claim, readSigner, binding, local: () => ({ ...state.local }), publicOrigin: ORIGIN, listingPin,
    readiness: { current: () => ({ ready: state.ready, causes: state.ready ? [] : ['draining'] }) }, now: () => state.time, monotonicNow: () => state.mono });
  t.after(() => publisher.close());
  const logs = [], write = process.stderr.write.bind(process.stderr);
  t.mock.method(process.stderr, 'write', (text, ...rest) => (String(text).startsWith('seller-discovery: ') ? logs.push(String(text)) > 0 : write(text, ...rest)));
  // Answers the authority read `index` reads from now with `answer(scope)`.
  const at = (index, answer) => {
    const target = control.calls.length + index, prior = control.answer;
    control.answer = (scope) => (control.calls.length - 1 === target ? answer(scope) : prior(scope));
  };
  // Holds that read until `release()` or `fail(error)`; `reached` resolves once it waits.
  const hold = (index) => {
    const held = {};
    held.reached = new Promise((resolve) => { held.arrive = resolve; });
    at(index, () => { held.arrive(); return new Promise((resolve, reject) => Object.assign(held, { release: resolve, fail: reject })); });
    return held;
  };
  const refuse = (index, error) => at(index, () => { throw error; });
  const tick = (ms) => { state.mono += ms; t.mock.timers.tick(ms); };
  return { publisher, state, signer, control, logs, hold, refuse, tick, serve: () => publisher.serve() };
}

// ---------------------------------------------------------------- the document

test('GET discovery returns a seller-signed document that verifyEndpointProof accepts for the Listing', async (t) => {
  const f = await contextHostFixture(t), effect = { calls: 0 };
  const signer = { claim: seller.claim, sign: (bytes) => { effect.calls++; return seller.signBytes(bytes); } };
  signer.integritySigner = integrityRoleOf({ claim: seller.claim, sign: seller.signBytes });
  signer.readOnlyAnswerSigner = readOnlyRoleOf({ claim: seller.claim, sign: seller.signBytes });
  const host = await f.start({ signer }), before = effect.calls;
  const response = await fetchAsHost()(host.url + DACS_SELLER_DISCOVERY_PATH);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(response.status, 200, bytes.toString());
  assert.deepEqual([response.headers.get('content-type'), response.headers.get('cache-control'), response.headers.get(DACS_SELLER_HTTP_HEADER)], ['application/json', 'no-store', null]);
  const proof = await (await f.buyerFor(host)).verifyDiscovery(bytes);
  assert.deepEqual({ seller: proof.payload.seller, listings: proof.payload.listings, ready: proof.ready }, { seller: seller.claim, listings: [host.listingPin], ready: true });
  assert.equal(effect.calls - before, 0, 'discovery never reaches the effect signer');
});

test('document fields equal the binding profile, publicOrigin, the host pin, TP1_CAPABILITIES and a 600,000 ms lifetime', async (t) => {
  const w = await world(t);
  const proof = await w.buyerWire.verifyDiscovery(Buffer.from((await exchange(w.handle.handler, { url: DACS_SELLER_DISCOVERY_PATH, method: 'GET', text: '' })).text));
  const { payload } = proof;
  assert.deepEqual({ format: payload.format, profile: payload.profile, seller: payload.seller, publicEndpoint: payload.publicEndpoint, transport: payload.transport, listings: payload.listings,
    capabilities: payload.capabilities, issuedAt: payload.issuedAt, lifetime: payload.expiresAt - payload.issuedAt },
  { format: DACS_SELLER_DISCOVERY_FORMAT, profile: w.buyerWire.binding.profile, seller: seller.claim, publicEndpoint: FIXTURE_ENDPOINT, transport: [DACS_SELLER_HTTP_V1], listings: [w.agent.listingPin],
    capabilities: TP1_CAPABILITIES, issuedAt: w.clock(), lifetime: LIFETIME_MS });
});

test('the served bytes stay within 16 KiB', async (t) => {
  const p = await publisherOf(t, { listingPin: { listingId: 'L'.repeat(128), version: 1, contentHash: '0'.repeat(64) } });
  const bytes = await p.serve(), document = JSON.parse(Buffer.from(bytes).toString('utf8'));
  assert.ok(bytes.length <= DACS_SELLER_HTTP_LIMITS.maxDiscoveryBytes, `${bytes.length} bytes`);
  assert.equal(document.payload.listings[0].listingId.length, 128);
  assert.deepEqual(Buffer.from(bytes), Buffer.from(canonicalize(document), 'utf8'), 'the served bytes are the canonical document the wire signed');
  assert.deepEqual(Buffer.from(await p.serve()), Buffer.from(bytes), 'and a cached answer serves the same bytes');
});

test('POST, HEAD, a query or an alias on the discovery path answer 405 or 404', async (t) => {
  const w = await world(t);
  const answer = async (url, method = 'GET') => { const res = await exchange(w.handle.handler, { url, method, text: '' }); return [res.status, JSON.parse(res.text).error]; };
  assert.deepEqual(await answer(DACS_SELLER_DISCOVERY_PATH, 'POST'), [405, 'method_not_allowed']);
  assert.deepEqual(await answer(DACS_SELLER_DISCOVERY_PATH, 'HEAD'), [405, 'method_not_allowed']);
  for (const alias of [`${DACS_SELLER_DISCOVERY_PATH}?x=1`, `${DACS_SELLER_DISCOVERY_PATH}/`, DACS_SELLER_DISCOVERY_PATH.replace('.json', '%2Ejson'), DACS_SELLER_DISCOVERY_PATH.toUpperCase()]) {
    assert.deepEqual(await answer(alias), [404, 'not_found'], alias);
  }
  assert.equal(w.signing.calls, 0, 'nothing was signed');
});

test('listings is exactly the host pin and a data directory initialized under another pin refuses start before any listener', async (t) => {
  const f = await contextHostFixture(t), host = await f.start();
  const response = await fetchAsHost()(host.url + DACS_SELLER_DISCOVERY_PATH);
  const proof = await (await f.buyerFor(host)).verifyDiscovery(Buffer.from(await response.arrayBuffer()));
  assert.deepEqual(proof.payload.listings, [host.listingPin]);
  await host.close();
  // The store keeps the seller and pin it was first bound to; rewrite that record as another Listing's.
  const db = new Database(join(f.dataDirectory, 'transport', 'transport.sqlite'));
  try {
    const config = JSON.parse(db.prepare("SELECT value FROM peer_meta WHERE key = 'config'").get().value);
    db.prepare("UPDATE peer_meta SET value = ? WHERE key = 'config'").run(canonicalize({ ...config, listingPin: { ...config.listingPin, listingId: 'TEST-another-listing' } }));
  } finally { db.close(); }
  await assert.rejects(f.start(), /belongs to another seller, Listing or schema/, 'start refuses, so no listener was opened');
});

// ---------------------------------------------------------------- the cache

test('re-signed once half the lifetime has passed and never served with less than 30,000 ms left', async (t) => {
  const p = await publisherOf(t);
  const first = await p.serve();
  p.state.time = T0 + REFRESH_AFTER_MS - 1;
  assert.deepEqual(await p.serve(), first);
  assert.equal(p.signer.calls, 1, 'served from the cache with no signer call');
  p.state.failure = new Error('TEST signer down');
  p.state.time = T0 + REFRESH_AFTER_MS;
  assert.deepEqual(await p.serve(), first, 'a failed refresh falls back to the cached document');
  assert.equal(p.signer.calls, 2, 'one signer call at half the lifetime');
  p.state.time = T0 + LIFETIME_MS - 30_000;
  assert.deepEqual(await p.serve(), first, 'still 30,000 ms left');
  p.state.time += 1;
  assert.deepEqual(await refusalOf(p.serve()), unavailable(undefined), 'less than 30,000 ms left: refused, not served');
});

test('re-signed at once when ready changes for each cause', async (t) => {
  const w = await world(t);
  const get = async () => (await w.buyerWire.verifyDiscovery(Buffer.from((await exchange(w.handle.handler, { url: DACS_SELLER_DISCOVERY_PATH, method: 'GET', text: '' })).text))).ready;
  assert.equal(await get(), true);
  for (const cause of READINESS_CAUSES) {
    const calls = w.signing.calls;
    w.hold(cause, true);
    assert.equal(await get(), false, cause);
    w.hold(cause, false);
    assert.equal(await get(), true, `${cause} let go`);
    assert.equal(w.signing.calls - calls, 2, `${cause}: one signature for each change`);
  }
});

test('concurrent GETs during re-signing produce one signature', async (t) => {
  const p = await publisherOf(t);
  const first = await Promise.all([p.serve(), p.serve(), p.serve()]);
  assert.equal(p.signer.calls, 1, 'the first GETs share one attempt');
  assert.ok(first.every((bytes) => bytes.equals(first[0])));
  p.state.time = T0 + REFRESH_AFTER_MS;
  const refreshed = await Promise.all([p.serve(), p.serve(), p.serve()]);
  assert.equal(p.signer.calls, 2, 'the refreshing GETs share one attempt');
  assert.ok(refreshed.every((bytes) => bytes.equals(refreshed[0])) && payloadOf(refreshed[0]).issuedAt === T0 + REFRESH_AFTER_MS);
});

test('a rejecting authority reader answers 503 discovery_unavailable with the cause logged and no expired document', async (t) => {
  const p = await publisherOf(t);
  const readerDown = () => Object.assign(new Error('TEST reader refused'), { code: 'TEST_READER_DOWN' });
  p.refuse(READ.beforeSignature, readerDown());
  assert.deepEqual(await refusalOf(p.serve()), unavailable('TEST_READER_DOWN'));
  assert.deepEqual(p.logs, ['seller-discovery: discovery_unavailable: TEST_READER_DOWN\n']);
  await p.serve();
  p.state.time = T0 + LIFETIME_MS;
  p.refuse(READ.beforeSignature, readerDown());
  assert.deepEqual(await refusalOf(p.serve()), unavailable('TEST_READER_DOWN'), 'an expired cached document is not served instead');
  assert.equal(p.logs.length, 2);
});

test('a stalled authority reader answers 503 at 10,000 ms and releasing it afterwards makes zero signer calls, fills no cache and writes no response', async (t) => {
  const p = await publisherOf(t, { timers: true });
  const held = p.hold(READ.beforeSignature), answers = [];
  const first = p.serve().then((bytes) => { answers.push(bytes); }, (error) => { answers.push(error); });
  await held.reached;
  p.tick(DEADLINE_MS);
  await first;
  assert.deepEqual([answers.length, answers[0].code, answers[0].status, answers[0].cause], [1, 'discovery_unavailable', 503, 'discovery_timeout']);
  assert.deepEqual(p.logs, ['seller-discovery: discovery_unavailable: discovery_timeout\n']);
  const reads = p.control.calls.length;
  held.release();
  await flush();
  assert.deepEqual({ calls: p.signer.calls, cached: p.publisher.times(), answers: answers.length, reads: p.control.calls.length, logs: p.logs.length },
    { calls: 0, cached: null, answers: 1, reads, logs: 1 }, 'the released attempt signed, cached, answered and read nothing');
  await p.serve();
  assert.deepEqual([p.signer.minted, p.signer.calls], [2, 1], 'the next GET made a new attempt');
});

test('a timed-out attempt followed by a successful new one is never replaced by the old attempt\'s late completion', async (t) => {
  const p = await publisherOf(t, { timers: true });
  const held = p.hold(READ.afterSignature);
  const late = refusalOf(p.serve());
  await held.reached;
  p.tick(DEADLINE_MS);
  assert.equal((await late).cause, 'discovery_timeout');
  p.state.time += 1;
  const fresh = await p.serve();
  const times = p.publisher.times();
  assert.equal(times.issuedAt, T0 + 1, 'the new attempt\'s document is cached');
  held.release();
  await flush();
  assert.deepEqual(p.publisher.times(), times, 'the old attempt\'s late document did not replace it');
  assert.deepEqual(await p.serve(), fresh);
  assert.equal(p.signer.calls, 2);
});

test('readiness changing during the first or the final authority read is never cached or served under the old ready value', async (t) => {
  for (const index of [READ.signBinding, READ.afterSignature]) {
    const p = await publisherOf(t);
    const held = p.hold(index);
    const answer = refusalOf(p.serve());
    await held.reached;
    p.state.ready = false;
    held.release();
    assert.deepEqual(await answer, unavailable('discovery_ready_changed'), `read ${index}`);
    assert.equal(p.publisher.times(), null, `read ${index}: nothing cached`);
    assert.equal(payloadOf(await p.serve()).ready, false, `read ${index}: the next GET signs the current value`);
  }
});

test('of two attempts started in the same millisecond the older generation never replaces the newer', async (t) => {
  const p = await publisherOf(t);
  const held = p.hold(READ.afterSignature);
  const older = refusalOf(p.serve());
  await held.reached;
  p.state.ready = false;
  const newer = await p.serve();
  const times = p.publisher.times();
  assert.deepEqual([payloadOf(newer).ready, payloadOf(newer).issuedAt, times.issuedAt], [false, T0, T0]);
  assert.deepEqual(await older, unavailable('discovery_superseded'), 'the older attempt\'s GET was answered when it was superseded');
  held.release();
  await flush();
  assert.deepEqual([p.publisher.times(), await p.serve()], [times, newer], 'its late result changed nothing');
});

test('after a clock rollback no cached document issued in the future is served', async (t) => {
  const p = await publisherOf(t);
  await p.serve();
  p.state.time = T0 - 1;
  const served = await p.serve();
  assert.equal(payloadOf(served).issuedAt, T0 - 1);
  assert.deepEqual([p.signer.calls, p.publisher.times().issuedAt], [2, T0 - 1]);
});

test('after a failed refresh the cached document is served only if it still qualifies at serve time and otherwise the answer is 503', async (t) => {
  const p = await publisherOf(t, { timers: true });
  const cached = await p.serve();
  p.state.time = T0 + REFRESH_AFTER_MS;
  p.state.failure = new Error('TEST signer down');
  assert.deepEqual(await p.serve(), cached, 'an ordinary failed refresh falls back after this GET\'s checks pass');
  p.state.failure = null;
  p.refuse(READ.beforeSignature, new WireError('tp1_participant_refused', 503));
  assert.deepEqual(await refusalOf(p.serve()), { code: 'tp1_participant_refused', status: 503, cause: undefined }, 'an authority refusal from the refresh keeps its code and returns no cached document');
  p.refuse(READ.getAuthority, new Error('TEST reader down'));
  assert.equal((await refusalOf(p.serve())).code, 'discovery_unavailable', 'this GET\'s own reader failing answers no cached document');
  const held = p.hold(READ.getAuthority);
  const timed = refusalOf(p.serve());
  await held.reached;
  p.tick(DEADLINE_MS);
  assert.deepEqual(await timed, unavailable('discovery_timeout'), 'this GET\'s own reads timing out answers no cached document');
  held.release();
  p.state.failure = new Error('TEST signer down');
  p.state.ready = false;
  assert.equal((await refusalOf(p.serve())).code, 'discovery_unavailable', 'a cached document with the old ready value no longer qualifies');
});

test('after restart the first GET signs a new document and nothing was persisted', async (t) => {
  const w = await world(t);
  const files = () => readdirSync(w.directory, { recursive: true }).sort().map((name) => [name, statSync(join(w.directory, name)).size]);
  const get = async () => Buffer.from((await exchange(w.handle.handler, { url: DACS_SELLER_DISCOVERY_PATH, method: 'GET', text: '' })).text);
  const before = files();
  const first = await get();
  assert.deepEqual([w.signing.calls, files()], [1, before], 'signing wrote nothing');
  w.reopen();
  assert.equal(w.handle.discovery.times(), null, 'the restarted publisher holds no document');
  const second = await get();
  assert.equal(w.signing.calls, 2, 'the first GET after restart signs');
  assert.equal(payloadOf(second).issuedAt, payloadOf(first).issuedAt, 'signed again on the same clock');
  assert.deepEqual(files(), before);
});

test('each cached discovery GET rechecks the current binding and authority before serving signed bytes', async (t) => {
  const p = await publisherOf(t, { timers: true });
  const cached = await p.serve();
  p.state.local = { ...LOCAL, connectionId: 'TEST-another-connection' };
  assert.equal((await refusalOf(p.serve())).code, 'tp1_local_binding_changed', 'a changed connection');
  p.state.local = { ...LOCAL };
  p.refuse(READ.getAuthority, new WireError('tp1_participant_refused', 503));
  assert.equal((await refusalOf(p.serve())).code, 'tp1_participant_refused', 'a refused authority');
  assert.deepEqual([await p.serve(), p.signer.calls], [cached, 1], 'restored, the same cache is served with no signer call');
  p.state.time = T0 + REFRESH_AFTER_MS;
  p.state.failure = new Error('TEST signer down');
  p.refuse(READ.getAuthority, new WireError('tp1_participant_refused', 503));
  assert.equal((await refusalOf(p.serve())).code, 'tp1_participant_refused', 'the fallback is withheld when this GET\'s authority refuses');
  const held = p.hold(READ.getAuthority), answers = [];
  const late = p.serve().then((bytes) => answers.push(bytes), (error) => answers.push(error.cause));
  await held.reached;
  p.tick(DEADLINE_MS);
  await late;
  const times = p.publisher.times();
  held.release();
  await flush();
  assert.deepEqual([answers, p.publisher.times()], [['discovery_timeout'], times], 'a late read writes no answer and changes no cache');
});

test('a connection that changes while a GET waits for its authority reads or for the signature is never served, cached bytes included', async (t) => {
  const p = await publisherOf(t, { timers: true });
  const other = { ...LOCAL, connectionId: 'TEST-another-connection' };
  // The held read ends only after the connection changed under it.
  const changedDuring = async (index) => {
    const held = p.hold(index), answer = refusalOf(p.serve());
    await held.reached;
    p.state.local = other;
    held.release();
    const refusal = await answer;
    p.state.local = { ...LOCAL };
    return refusal?.code;
  };
  assert.equal(await changedDuring(READ.signBinding), 'tp1_local_binding_changed', 'while the GET waits for the signature');
  const cached = await p.serve();
  assert.equal(await changedDuring(READ.getBinding), 'tp1_local_binding_changed', 'while the GET\'s binding read is held');
  assert.equal(await changedDuring(READ.getAuthority), 'tp1_local_binding_changed', 'while the GET\'s authority read is held');
  assert.deepEqual([await p.serve(), p.signer.calls], [cached, 1], 'with the connection back, the cache is served again');
});

// ---------------------------------------------------------------- the role, the guard and close()

test('with the seller key\'s own read-only role, an authority read held inside the role\'s sign past 10,000 ms and then released makes zero key signatures', async (t) => {
  guard.setKitOperationGuardForTest('testnet-tp1');
  const { openSellerKey } = await importSellerKey();
  const key = await openSellerKey(openOptions(keyFixture(t, { seedByte: 17 })));
  t.after(() => key.close());
  // The reads of one signing GET through the production role: the GET's two, the role's binding check, the signing's binding and
  // profile checks, the read before the signature, then the role's own signing-time read.
  const ROLE_SIGNING_READ = 6;
  const admit = authorityReader(), gate = { target: -1, reads: 0 };
  const readAuthority = async (scope) => {
    if (gate.reads++ === gate.target) { gate.arrive(); await new Promise((resolve) => { gate.release = resolve; }); }
    return admit(scope);
  };
  const w = await world(t, { readAuthority });
  await w.withWire({ signer: key }, async () => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const reached = new Promise((resolve) => { gate.arrive = resolve; });
    gate.target = gate.reads + ROLE_SIGNING_READ;
    const responses = [];
    const pending = exchange(w.handle.handler, { url: DACS_SELLER_DISCOVERY_PATH, method: 'GET', text: '' }).then((res) => { responses.push(res.status); return res; });
    await reached;
    const signs = cryptoCalls.signs;
    w.state.elapsedMs += DEADLINE_MS;
    t.mock.timers.tick(DEADLINE_MS);
    const timedOut = await pending;
    assert.deepEqual([timedOut.status, JSON.parse(timedOut.text).error], [503, 'discovery_unavailable']);
    gate.release();
    await flush();
    assert.deepEqual({ signs: cryptoCalls.signs - signs, cached: w.handle.discovery.times(), responses }, { signs: 0, cached: null, responses: [503] },
      'the released role made no key signature, and nothing was cached or written');
    const next = await exchange(w.handle.handler, { url: DACS_SELLER_DISCOVERY_PATH, method: 'GET', text: '' });
    assert.equal(cryptoCalls.signs - signs, 1, 'the next GET signs once');
    assert.equal((await w.buyerWire.verifyDiscovery(Buffer.from(next.text))).ready, true);
  });
});

test('with the guard off the host does not start and nothing is signed', async (t) => {
  const f = await contextHostFixture(t), minted = { roles: 0, effect: 0 };
  const signer = { claim: seller.claim, sign: (bytes) => { minted.effect++; return seller.signBytes(bytes); },
    integritySigner: integrityRoleOf({ claim: seller.claim, sign: seller.signBytes }), readOnlyAnswerSigner: (request) => { minted.roles++; return readOnlyRoleOf({ claim: seller.claim, sign: seller.signBytes })(request); } };
  t.after(() => guard.setKitOperationGuardForTest('testnet-tp1'));
  guard.setKitOperationGuardForTest('off');
  await assert.rejects(f.start({ signer }), { code: 'kit_operation_guard_off' });
  assert.deepEqual(minted, { roles: 0, effect: 0 });
});

test('close clears the signing deadline timer and settles the attempt in flight, and a late result after close signs, caches, logs and answers nothing', async (t) => {
  const p = await publisherOf(t, { timers: true });
  const held = p.hold(READ.beforeSignature);
  const waiting = refusalOf(p.serve());
  await held.reached;
  p.publisher.close();
  assert.deepEqual(await waiting, unavailable('discovery_closed'));
  p.tick(DEADLINE_MS);
  held.release();
  await flush();
  assert.deepEqual({ calls: p.signer.calls, cached: p.publisher.times(), logs: p.logs }, { calls: 0, cached: null, logs: [] }, 'no timer fired and the late work did nothing');
  assert.deepEqual(await refusalOf(p.serve()), unavailable('discovery_closed'), 'a GET after close');
  p.publisher.close();
  assert.deepEqual([p.signer.minted, p.signer.calls], [1, 0], 'a second close changes nothing');

  // A GET still checking its binding and authority when close() runs answers discovery_closed once its reads settle or time out.
  for (const settle of ['release', 'timeout']) {
    await t.test(`a GET in its own checks when close runs, its reads settled by ${settle}`, async (st) => {
      const q = await publisherOf(st, { timers: true });
      const checking = q.hold(READ.getAuthority);
      const answer = refusalOf(q.serve());
      await checking.reached;
      q.publisher.close();
      if (settle === 'release') checking.release(); else q.tick(DEADLINE_MS);
      assert.deepEqual(await answer, unavailable('discovery_closed'));
      assert.equal(q.signer.minted, 0);
    });
  }

  await t.test('a superseded attempt\'s timer is cleared too: ticking past its deadline logs nothing', async (st) => {
    const r = await publisherOf(st, { timers: true });
    const superseded = r.hold(READ.beforeSignature);
    const older = refusalOf(r.serve());
    await superseded.reached;
    r.state.ready = false;
    await r.serve();
    r.tick(DEADLINE_MS);
    superseded.release();
    assert.deepEqual([(await older).cause, r.logs], ['discovery_superseded', []]);
  });
});

test('an ordinary host close with a discovery GET waiting on its authority read answers that GET, then closes the discovery publisher once', async (t) => {
  const f = await contextHostFixture(t), node = scriptedNode(), { freeze } = Object, closes = [];
  // The host builds its publisher inside startSellerHost: count the closer of the one object that has the publisher's members.
  t.mock.method(Object, 'freeze', (value) => {
    if (value !== null && typeof value === 'object' && ['serve', 'times', 'close'].every((name) => typeof value[name] === 'function')) {
      const close = value.close;
      value.close = () => { closes.push('closed'); return close(); };
    }
    return freeze(value);
  });
  const host = await f.start({ walletSession: testWalletSession({ node }).walletSession });
  Object.freeze.mock.restore();
  assert.deepEqual(closes, [], 'a running host has not closed it');

  // The GET's own authority read waits on the node.
  const waiting = { release: null, reached: null };
  waiting.reached = new Promise((reached) => {
    node.intercept = () => new Promise((resolve) => { node.intercept = null; waiting.release = () => resolve(undefined); reached(); });
  });
  const answer = fetchAsHost()(host.url + DACS_SELLER_DISCOVERY_PATH).then(async (response) => { await response.arrayBuffer(); return response.status; });
  await waiting.reached;
  let closed = false;
  const closing = host.close().then(() => { closed = true; });
  await flush();
  assert.deepEqual([closed, closes], [false, []], 'the host waits for the GET and does not close the publisher under it');
  waiting.release();
  assert.equal(await answer, 200, 'the GET in flight when close began is answered');
  await closing;
  assert.deepEqual(closes, ['closed'], 'the host closed the publisher once');
});

// ---------------------------------------------------------------- drain and KILL

test('under drain the pin stays listed and an authenticated committed continuation proceeds against the ready false document', async (t) => {
  const w = await continuingWorld(t);
  w.hold('draining', true);
  const proof = await w.buyerWire.verifyDiscovery(Buffer.from((await exchange(w.handle.handler, { url: DACS_SELLER_DISCOVERY_PATH, method: 'GET', text: '' })).text));
  assert.deepEqual([proof.ready, proof.payload.listings], [false, [w.agent.listingPin]], 'the ready:false document verifies and still lists the pin');
  // What the store holds for the committed job: its reservations (one unit each), recorded payments and completed routes.
  const db = sellerStoreInternals(w.handle.store).db;
  const recordsOf = () => ({
    reservations: db.prepare('SELECT route, class, allocationId, state, rev FROM kit_reservations WHERE jobId = ? ORDER BY route').all(w.jobId),
    payments: db.prepare('SELECT jobId, operationId FROM kit_payment_transactions').all(),
    completions: completions(w).map(({ route, status, cleanup }) => ({ route, status, cleanup })),
    holds: db.prepare('SELECT jobId, context FROM kit_job_holds').all(), owners: db.prepare('SELECT job, closed FROM kit_job_owners').all(), jobs: w.rows().peer_jobs,
  });
  const reservationOf = (path) => db.prepare('SELECT operationId FROM kit_reservations WHERE jobId = ? AND route = ?').get(w.jobId, path);
  const before = recordsOf();
  assert.deepEqual([before.reservations.map((row) => row.route), before.payments, before.completions.map((row) => row.route)], [[PATHS.proposals], [], [PATHS.proposals]], 'before: only the proposal was reserved and completed');
  const payment = await w.request(PATHS.payments);
  assert.deepEqual([payment.status, payment.signed, w.agent.calls.payments], [200, true, 1], `the committed payment continuation proceeds: ${payment.text}`);
  const after = recordsOf();
  assert.deepEqual(after.reservations, [...before.reservations, { route: PATHS.payments, class: 'general', allocationId: null, state: 'new', rev: 2 }].sort((a, b) => (a.route < b.route ? -1 : 1)),
    'the payment took exactly one unit under its own route and left the proposal\'s unit as it was');
  assert.deepEqual(after.payments, [{ jobId: w.jobId, operationId: reservationOf(PATHS.payments).operationId }], 'one durable payment record, for this job and the reserved payment operation');
  assert.deepEqual(after.completions, [...before.completions, { route: PATHS.payments, status: 200, cleanup: 'purchase-final' }], 'the payment attempt completed once as the purchase\'s final answer');
  assert.deepEqual([after.holds, after.owners, after.jobs], [before.holds, before.owners, before.jobs], 'the continuation worked on the committed job and opened, closed and made no other');
  const jobId = jobFor('drain-new-purchase'), { body, agreementHash } = await proposalFor(jobId);
  await assert.rejects(signWireRequest({ signer: BUYER, binding: w.buyerWire.binding, local: w.buyerWire.connection(), endpointProof: proof, publicEndpoint: proof.payload.publicEndpoint,
    path: PATHS.proposals, jobId, text: JSON.stringify(body), seller: seller.claim, job: { listingPin: w.agent.listingPin, agreementHash, profile: w.buyerWire.binding.profile }, now: w.clock() }),
  { code: 'seller_not_ready' }, 'the buyer signs no new purchase under the ready:false document');
});

test('under KILL the pin stays listed and signed discovery and readback answer while every effectful continuation is refused seller_stopped', async (t) => {
  const w = await continuingWorld(t);
  await w.withWire({ stopped: () => true }, async () => {
    w.hold('kill_present', true);
    const proof = await w.buyerWire.verifyDiscovery(Buffer.from((await exchange(w.handle.handler, { url: DACS_SELLER_DISCOVERY_PATH, method: 'GET', text: '' })).text));
    assert.deepEqual([proof.ready, proof.payload.listings], [false, [w.agent.listingPin]]);
    const state = await w.request(PATHS.state);
    assert.deepEqual([state.status, state.signed], [200, true], `the state read answers: ${state.text}`);
    const rows = w.rows();
    for (const path of [PATHS.commitments, ...CONTINUING]) {
      const answer = await w.request(path);
      assert.deepEqual([answer.status, answer.signed, answer.body.error], [503, true, 'seller_stopped'], path);
    }
    assert.deepEqual([w.rows(), w.agent.calls.payments, w.agent.calls.bundles], [rows, 0, 0], 'nothing was reserved and no effect ran');
  });
});
