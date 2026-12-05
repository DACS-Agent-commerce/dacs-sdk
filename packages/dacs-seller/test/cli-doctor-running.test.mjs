// The admitted public TLS connection `doctor --running` reads the served certificate through: origin and DNS admission, one
// deadline from before DNS through the caller's callback, the socket's lifetime, late results after a timeout or cancellation,
// and the production TLS pair's trust and identity settings. The servers are loopback harnesses with certificates made at test
// time; a connection guard refuses every other outbound connection.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import tls from 'node:tls';
import { resolveDacsPublicHostV1 } from '@kynesyslabs/dacs-node/public-json';
import { withAdmittedTlsConnection } from '../src/cli/public-tls.mjs';
import { PUBLIC_TLS_DEPENDENCIES } from '../src/cli/public-tls-dependencies.mjs';
import { sellerDiagnostic } from '../src/seller-diagnostics.mjs';
import {
  ADMITTED_ADDRESS, LOOPBACK, SELLER_HOST, deferred, flush, harnessTlsPair, installConnectionGuard, startTlsHarness, watch,
} from './helpers/doctor-running-world.mjs';

const ORIGIN = `https://${SELLER_HOST}`;
const DEADLINE_MS = 10_000;
const rejectsWithCode = (promise, code) => assert.rejects(promise, (error) => { assert.equal(error.code, code); return true; });

/** A started harness the guard admits, with the guard; `stall` makes a harness that never completes a handshake. */
async function guardedHarness(t, options) {
  const guard = installConnectionGuard(t);
  const harness = await startTlsHarness(t, options);
  guard.allow(harness.port);
  return { guard, harness };
}

/** A stand-in TLS socket: an event emitter whose `destroy` records that it ran. */
function controlledSocket() {
  const socket = new EventEmitter();
  socket.destroyed = false;
  socket.destroy = () => { socket.destroyed = true; return socket; };
  return socket;
}

test("withAdmittedTlsConnection's one deadline runs from before DNS through the callback: the socket stays open until the callback settles and is destroyed after it, and is destroyed on timeout and error", async (t) => {
  await t.test('the socket is open and verified while the callback runs, its value is returned, and it is destroyed after', async (t) => {
    const { guard, harness } = await guardedHarness(t);
    const pair = harnessTlsPair(harness);
    let seen;
    const value = await withAdmittedTlsConnection({ origin: ORIGIN, deadlineMs: DEADLINE_MS }, pair.dependencies, async (socket, signal) => {
      await flush();
      seen = { open: !socket.destroyed, authorized: socket.authorized, subject: socket.getPeerX509Certificate().subject, aborted: signal.aborted };
      return 'callback value';
    });
    assert.equal(value, 'callback value');
    assert.deepEqual(seen, { open: true, authorized: true, subject: `CN=${SELLER_HOST}`, aborted: false });
    assert.equal(pair.sockets[0].destroyed, true);
    assert.deepEqual(pair.lookups, [SELLER_HOST]);
    assert.deepEqual(guard.refused, []);
  });

  await t.test('the deadline counts DNS time, so a callback that outlives what is left times out with public-tls-timeout and its socket destroyed', async (t) => {
    const { guard, harness } = await guardedHarness(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const answer = deferred(), looked = deferred(), entered = deferred();
    const pair = harnessTlsPair(harness, { lookup: () => { looked.resolve(); return answer.promise; } });
    let callbackSignal;
    const run = withAdmittedTlsConnection({ origin: ORIGIN, deadlineMs: DEADLINE_MS }, pair.dependencies, (socket, signal) => {
      callbackSignal = signal;
      entered.resolve();
      return new Promise(() => {});
    });
    const outcome = watch(run);
    await looked.promise;
    t.mock.timers.tick(4_000);
    answer.resolve([ADMITTED_ADDRESS]);
    await entered.promise;
    t.mock.timers.tick(5_999);
    await flush();
    assert.equal(outcome.settled, false);
    assert.equal(pair.sockets[0].destroyed, false);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(outcome.settled, true);
    await rejectsWithCode(run, 'public-tls-timeout');
    assert.equal(callbackSignal.reason.code, 'public-tls-timeout');
    assert.equal(pair.sockets[0].destroyed, true);
    assert.deepEqual(guard.refused, []);
  });

  await t.test('a DNS lookup still pending at the deadline fails public-tls-dns-timeout and connects nothing', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const answer = deferred(), looked = deferred();
    let connects = 0;
    const dependencies = { resolveHost: () => { looked.resolve(); return answer.promise; }, connectTls: async () => { connects += 1; } };
    const run = withAdmittedTlsConnection({ origin: ORIGIN, deadlineMs: DEADLINE_MS }, dependencies, () => assert.fail('no socket is handed out'));
    const outcome = watch(run);
    await looked.promise;
    t.mock.timers.tick(DEADLINE_MS);
    await flush();
    assert.equal(outcome.settled, true);
    await rejectsWithCode(run, 'public-tls-dns-timeout');
    answer.resolve([ADMITTED_ADDRESS]);
    await flush();
    assert.equal(connects, 0);
  });

  await t.test('a socket error while the callback runs ends it with that error and the socket destroyed', async (t) => {
    const { harness } = await guardedHarness(t);
    const pair = harnessTlsPair(harness);
    const reset = Object.assign(new Error('TEST connection reset'), { code: 'ECONNRESET' });
    const run = withAdmittedTlsConnection({ origin: ORIGIN, deadlineMs: DEADLINE_MS }, pair.dependencies, (socket, signal) => {
      setImmediate(() => socket.emit('error', reset));
      return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    });
    await assert.rejects(run, (error) => error === reset);
    assert.equal(pair.sockets[0].destroyed, true);
  });

  await t.test("the production pair keeps an untrusted chain's platform code and sends the DNS name as SNI", async (t) => {
    const { guard, harness } = await guardedHarness(t);
    const connect = t.mock.method(tls, 'connect');
    const attempt = PUBLIC_TLS_DEPENDENCIES.connectTls({ address: LOOPBACK, hostname: SELLER_HOST, port: harness.port, signal: new AbortController().signal });
    await rejectsWithCode(attempt, 'DEPTH_ZERO_SELF_SIGNED_CERT');
    assert.deepEqual(harness.serverNames, [SELLER_HOST]);
    assert.equal(connect.mock.calls[0].result.destroyed, true);
    assert.deepEqual(guard.refused, []);
  });

  await t.test('the production pair sends no SNI for an IP literal and keeps the platform code', async (t) => {
    const { harness } = await guardedHarness(t);
    const attempt = PUBLIC_TLS_DEPENDENCIES.connectTls({ address: LOOPBACK, hostname: LOOPBACK, port: harness.port, signal: new AbortController().signal });
    await rejectsWithCode(attempt, 'DEPTH_ZERO_SELF_SIGNED_CERT');
    assert.equal(harness.connections, 1);
    assert.deepEqual(harness.serverNames, []);
  });

  await t.test('the production pair rejects with the abort reason and destroys its socket when aborted before secureConnect', async (t) => {
    const { harness } = await guardedHarness(t, { stall: true });
    const connect = t.mock.method(tls, 'connect');
    const controller = new AbortController(), reason = new Error('TEST abort');
    const attempt = PUBLIC_TLS_DEPENDENCIES.connectTls({ address: LOOPBACK, hostname: SELLER_HOST, port: harness.port, signal: controller.signal });
    await harness.connected;
    controller.abort(reason);
    await assert.rejects(attempt, (error) => error === reason);
    assert.equal(connect.mock.calls[0].result.destroyed, true);
  });

  await t.test('the production pair asks platform TLS to verify the chain and the original hostname, and resolves only on secureConnect', async (t) => {
    assert.ok(Object.isFrozen(PUBLIC_TLS_DEPENDENCIES));
    assert.equal(PUBLIC_TLS_DEPENDENCIES.resolveHost, resolveDacsPublicHostV1);
    const sockets = [controlledSocket(), controlledSocket()];
    let opened = 0;
    const connect = t.mock.method(tls, 'connect', () => sockets[opened++]);
    const signal = new AbortController().signal;
    const named = PUBLIC_TLS_DEPENDENCIES.connectTls({ address: ADMITTED_ADDRESS, hostname: SELLER_HOST, port: 443, signal });
    const outcome = watch(named);
    sockets[0].emit('connect');
    await flush();
    assert.equal(outcome.settled, false);
    sockets[0].emit('secureConnect');
    assert.equal(await named, sockets[0]);
    const literal = PUBLIC_TLS_DEPENDENCIES.connectTls({ address: ADMITTED_ADDRESS, hostname: ADMITTED_ADDRESS, port: 8443, signal });
    sockets[1].emit('secureConnect');
    assert.equal(await literal, sockets[1]);
    assert.deepEqual(connect.mock.calls.map((call) => call.arguments), [
      [{ host: ADMITTED_ADDRESS, port: 443, servername: SELLER_HOST, rejectUnauthorized: true }],
      [{ host: ADMITTED_ADDRESS, port: 8443, rejectUnauthorized: true }],
    ]);
  });
});

test("a callback failure, a handshake timeout, and a DNS answer or connection that completes after cancellation each end with a destroyed socket, no usable socket handed out, no second lookup and the phase's own cause", async (t) => {
  await t.test("a callback failure ends with the callback's own error and one lookup", async (t) => {
    const { harness } = await guardedHarness(t);
    const pair = harnessTlsPair(harness);
    const failure = new Error('TEST callback failed');
    const run = withAdmittedTlsConnection({ origin: ORIGIN, deadlineMs: DEADLINE_MS }, pair.dependencies, async () => { throw failure; });
    await assert.rejects(run, (error) => error === failure);
    assert.equal(pair.sockets[0].destroyed, true);
    assert.deepEqual(pair.lookups, [SELLER_HOST]);
  });

  await t.test('a handshake still pending at the deadline fails public-tls-handshake-timeout with its socket destroyed', async (t) => {
    const { guard, harness } = await guardedHarness(t, { stall: true });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const pair = harnessTlsPair(harness);
    let handedOut = false;
    const run = withAdmittedTlsConnection({ origin: ORIGIN, deadlineMs: DEADLINE_MS }, pair.dependencies, () => { handedOut = true; });
    const outcome = watch(run);
    await harness.connected;
    t.mock.timers.tick(DEADLINE_MS);
    await flush();
    assert.equal(outcome.settled, true);
    await rejectsWithCode(run, 'public-tls-handshake-timeout');
    assert.equal(pair.sockets[0].destroyed, true);
    assert.equal(handedOut, false);
    assert.deepEqual(pair.lookups, [SELLER_HOST]);
    assert.deepEqual(guard.refused, []);
  });

  await t.test("a DNS answer after cancellation connects nothing and the run fails public-tls-cancelled with the caller's reason", async (t) => {
    const { harness } = await guardedHarness(t);
    const answer = deferred(), looked = deferred();
    const pair = harnessTlsPair(harness, { lookup: () => { looked.resolve(); return answer.promise; } });
    const caller = new AbortController(), reason = new Error('TEST operator cancelled');
    let handedOut = false;
    const run = withAdmittedTlsConnection({ origin: ORIGIN, deadlineMs: DEADLINE_MS, signal: caller.signal }, pair.dependencies, () => { handedOut = true; });
    await looked.promise;
    caller.abort(reason);
    await assert.rejects(run, (error) => { assert.equal(error.code, 'public-tls-cancelled'); assert.equal(error.cause, reason); return true; });
    answer.resolve([ADMITTED_ADDRESS]);
    await flush();
    assert.deepEqual(pair.connects, []);
    assert.equal(handedOut, false);
    assert.deepEqual(pair.lookups, [SELLER_HOST]);
  });

  await t.test('a connection that completes after cancellation is destroyed and never handed out', async (t) => {
    const { harness } = await guardedHarness(t);
    const gate = deferred();
    const pair = harnessTlsPair(harness, { gate: gate.promise });
    const caller = new AbortController();
    let handedOut = false;
    const run = withAdmittedTlsConnection({ origin: ORIGIN, deadlineMs: DEADLINE_MS, signal: caller.signal }, pair.dependencies, () => { handedOut = true; });
    await pair.secured;
    caller.abort(new Error('TEST operator cancelled'));
    await rejectsWithCode(run, 'public-tls-cancelled');
    assert.equal(pair.sockets[0].destroyed, false);
    gate.resolve();
    await flush();
    assert.equal(pair.sockets[0].destroyed, true);
    assert.equal(handedOut, false);
    assert.deepEqual(pair.lookups, [SELLER_HOST]);
  });
});

test('the discovery fetch and the TLS probe refuse private, loopback and mixed resolver answers before connecting', async (t) => {
  await t.test('the TLS probe refuses each answer before the production pair connects', async (t) => {
    const guard = installConnectionGuard(t);
    const refusedAnswers = [['10.0.0.8'], [LOOPBACK], ['::1'], ['fd00::5'], [ADMITTED_ADDRESS, '192.168.1.20'], ['192.168.1.20', ADMITTED_ADDRESS]];
    for (const answers of refusedAnswers) {
      const dependencies = { ...PUBLIC_TLS_DEPENDENCIES, resolveHost: async () => answers };
      await rejectsWithCode(withAdmittedTlsConnection({ origin: ORIGIN, deadlineMs: DEADLINE_MS }, dependencies, () => assert.fail('no socket')), 'public-tls-address-unsafe');
    }
    await rejectsWithCode(withAdmittedTlsConnection({ origin: `https://${LOOPBACK}`, deadlineMs: DEADLINE_MS }, PUBLIC_TLS_DEPENDENCIES, () => assert.fail('no socket')), 'public-tls-address-unsafe');
    assert.deepEqual(guard.attempts, []);
  });
});

test('withAdmittedTlsConnection refuses an origin that is not a canonical https origin, and a deadline outside 1 to 60,000 ms, before any lookup', async () => {
  let lookups = 0;
  const dependencies = { resolveHost: async () => { lookups += 1; return [ADMITTED_ADDRESS]; }, connectTls: () => assert.fail('no connection') };
  const origins = ['http://seller.example.test', 'https://user:pass@seller.example.test', 'https://seller.example.test/path', 'https://seller.example.test/',
    'https://seller.example.test?query=1', 'https://seller.example.test#fragment', 'https://SELLER.example.test', 'not a url', undefined];
  for (const origin of origins) {
    await rejectsWithCode(withAdmittedTlsConnection({ origin, deadlineMs: DEADLINE_MS }, dependencies, () => assert.fail('no socket')), 'public-tls-origin-invalid');
  }
  for (const deadlineMs of [0, -1, 1.5, 60_001, Number.NaN, undefined]) {
    await assert.rejects(withAdmittedTlsConnection({ origin: ORIGIN, deadlineMs }, dependencies, () => assert.fail('no socket')), TypeError);
  }
  assert.equal(lookups, 0);
});

test('a failed, empty or oversized DNS answer refuses before connecting with its own cause', async () => {
  const lookupFailure = Object.assign(new Error('TEST lookup failed'), { code: 'ENOTFOUND' });
  const cases = [
    [async () => { throw lookupFailure; }, 'public-tls-dns-unavailable'],
    [async () => [], 'public-tls-dns-empty'],
    [async () => Array.from({ length: 33 }, (_, index) => `1.2.3.${index + 1}`), 'public-tls-dns-oversized'],
    [async () => Array.from({ length: 33 }, () => '1.2.3.4'), 'public-tls-dns-oversized'],
  ];
  for (const [resolveHost, code] of cases) {
    const run = withAdmittedTlsConnection({ origin: ORIGIN, deadlineMs: DEADLINE_MS }, { resolveHost, connectTls: () => assert.fail('no connection') }, () => assert.fail('no socket'));
    await assert.rejects(run, (error) => { assert.equal(error.code, code); if (code === 'public-tls-dns-unavailable') assert.equal(error.cause, lookupFailure); return true; });
  }
});

test('the helper connects to the first admitted address for the original hostname, on port 443 when the origin names none', async () => {
  const cases = [
    [ORIGIN, [ADMITTED_ADDRESS, '5.6.7.8'], { address: ADMITTED_ADDRESS, hostname: SELLER_HOST, port: 443 }],
    [`${ORIGIN}:8443`, ['5.6.7.8'], { address: '5.6.7.8', hostname: SELLER_HOST, port: 8443 }],
    ['https://[2001:4860::8888]', ['2001:4860::8888'], { address: '2001:4860::8888', hostname: '2001:4860::8888', port: 443 }],
  ];
  for (const [origin, answers, expected] of cases) {
    const lookups = [], connects = [], socket = controlledSocket();
    const dependencies = {
      resolveHost: async (hostname) => { lookups.push(hostname); return answers; },
      connectTls: async ({ signal, ...input }) => { connects.push(input); assert.equal(signal.aborted, false); return socket; },
    };
    assert.equal(await withAdmittedTlsConnection({ origin, deadlineMs: DEADLINE_MS }, dependencies, (handed) => handed === socket), true);
    assert.deepEqual(lookups, [expected.hostname]);
    assert.deepEqual(connects, [expected]);
    assert.equal(socket.destroyed, true);
  }
});

test('each public TLS failure code is a bounded seller diagnostic', () => {
  const codes = ['public-tls-origin-invalid', 'public-tls-dns-unavailable', 'public-tls-dns-empty', 'public-tls-dns-oversized', 'public-tls-address-unsafe',
    'public-tls-dns-timeout', 'public-tls-handshake-timeout', 'public-tls-timeout', 'public-tls-cancelled'];
  for (const code of codes) assert.deepEqual(sellerDiagnostic(code, { detail: 'free text' }), { code });
});
