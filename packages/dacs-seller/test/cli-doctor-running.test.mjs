// `doctor --running` and the admitted public TLS connection it reads the served certificate through: origin and DNS admission,
// one deadline from before DNS through the caller's callback, the socket's lifetime, late results after a timeout or
// cancellation, the production TLS pair's trust and identity settings, and the running checks through the real runDoctor. The
// servers are loopback harnesses with certificates made at test time; a connection guard refuses every other outbound
// connection, and the seller wallet, wallet journal and artifact anchor factories are traps in this process.
import test from 'node:test';
import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import { resolveDacsPublicHostV1 } from '@kynesyslabs/dacs-node/public-json';
import {
  ADMITTED_ADDRESS, LOOPBACK, SELLER_HOST, deferred, flush, harnessTlsPair, installConnectionGuard, startTlsHarness, watch,
} from './helpers/doctor-running-world.mjs';
import { registerListingConfirmationTraps, trappedCalls } from './helpers/listing-confirmation-trap.mjs';
import { holdPorts } from '../../../test/helpers/held-ports.mjs';

registerListingConfirmationTraps();
const { withAdmittedTlsConnection } = await import('../src/cli/public-tls.mjs');
const { PUBLIC_TLS_DEPENDENCIES } = await import('../src/cli/public-tls-dependencies.mjs');
const { sellerDiagnostic } = await import('../src/seller-diagnostics.mjs');
const { checkRunningSeller } = await import('../src/cli/doctor-running.mjs');
const { doctorExitCode } = await import('../src/cli/doctor.mjs');
const { main } = await import('../src/cli/main.mjs');
const { PUBLIC_ORIGIN, RUNNER_NOW_MS, discoveryDocument, harnessDiscoveryPair, runRunner, runnerWorld, serveBytes, startHttpsSeller } = await import('./helpers/doctor-runner-world.mjs');
const { buyer, seller } = await import('./helpers/protocol-fixture.mjs');
const { completeConfig, directorySnapshot, publishedCreate, sink, signedListing } = await import('./helpers/listing-publish-world.mjs');
const { signedListingValid } = await import('../src/devnet-demo/listing.mjs');
const { countingSignatures, doctorNode, nodeAnswer } = await import('./helpers/doctor-world.mjs');

const ORIGIN = `https://${SELLER_HOST}`;
const DEADLINE_MS = 10_000;
const rejectsWithCode = (promise, code) => assert.rejects(promise, (error) => { assert.equal(error.code, code); return true; });
// A check as one comparable string: `STATUS`, `STATUS code` or `STATUS code{detail}`.
const shown = (check) => [check.status, check.code].filter(Boolean).join(' ') + (check.detail === undefined ? '' : `{${check.detail}}`);
const DISCOVERY_PATH = '/.well-known/dacs-seller.json';
const DISCOVERY_MAX_BYTES = 16_384;
const DAY_MS = 86_400_000;
// The node build check fails on the fixture node's evidence in every runner run here.
const FIXTURE_QUALIFICATION = /^FAIL node_build_(?:unverified|unavailable)$/;
// The node reads the passive Listing reader makes; anything else would be a send or a write path.
const LISTING_READS = new Set(['getBlockByNumber', 'getChainIdentity', 'getNetworkInfo', 'getTransactionStatus', 'getTxByHash', 'searchStoragePrograms']);

// One connection guard per test: a second guard installed over the first would refuse what only the second admits.
const guards = new WeakMap();
const guardFor = (t) => {
  if (!guards.has(t)) guards.set(t, installConnectionGuard(t));
  return guards.get(t);
};

/**
 * A runner world (`world` passes runnerWorld's options) and its HTTPS seller with a certificate valid `days` days, answering
 * with `serve(world)`'s respond function (the valid discovery document by default). The test's connection guard admits it.
 */
async function servedWorld(t, { world: options = {}, serve, days, port } = {}) {
  const guard = guardFor(t);
  const world = await runnerWorld(t, options);
  const server = await startHttpsSeller(t, { days, port, respond: serve ? serve(world) : serveBytes(discoveryDocument(world.stored).bytes) });
  guard.allow(server.port);
  return { guard, world, server };
}

// What every runner run here with a pinned node shares: the node build check fails on fixture evidence, the report is rendered
// once and fails, the command exits one, and no wallet, wallet journal or anchor was built.
function assertFixtureRun(run) {
  assert.match(shown(run.check('node-qualification')), FIXTURE_QUALIFICATION);
  assert.equal(run.output.match(/^doctor: /gm).length, 1, 'the report is rendered once');
  assert.match(run.output, /\ndoctor: failed\n$/);
  assert.equal(doctorExitCode(run.passed), 1);
  assert.deepEqual(trappedCalls(), [], 'no wallet, wallet journal or anchor was built');
}

// The running results of `run` as comparable strings, Listing check first.
const runningShown = (run) => ['listing', 'served-certificate', 'signed-discovery'].map((name) => shown(run.check(name)));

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
  const refusedAnswers = [['10.0.0.8'], [LOOPBACK], ['::1'], ['fd00::5'], [ADMITTED_ADDRESS, '192.168.1.20'], ['192.168.1.20', ADMITTED_ADDRESS]];
  await t.test('the TLS probe refuses each answer before the production pair connects', async (t) => {
    const guard = installConnectionGuard(t);
    for (const answers of refusedAnswers) {
      const dependencies = { ...PUBLIC_TLS_DEPENDENCIES, resolveHost: async () => answers };
      await rejectsWithCode(withAdmittedTlsConnection({ origin: ORIGIN, deadlineMs: DEADLINE_MS }, dependencies, () => assert.fail('no socket')), 'public-tls-address-unsafe');
    }
    await rejectsWithCode(withAdmittedTlsConnection({ origin: `https://${LOOPBACK}`, deadlineMs: DEADLINE_MS }, PUBLIC_TLS_DEPENDENCIES, () => assert.fail('no socket')), 'public-tls-address-unsafe');
    assert.deepEqual(guard.attempts, []);
  });

  await t.test("doctor's discovery fetch refuses each answer before its request runs, and so does the production fetch for a loopback origin", async (t) => {
    const guard = installConnectionGuard(t);
    const config = { ...completeConfig('/TEST-seller'), publicOrigin: PUBLIC_ORIGIN };
    const listing = signedListing(config).listing;
    const running = (publicOrigin, dependencies) => checkRunningSeller({ config: { ...config, publicOrigin }, listing, binding: null, local: null, now: RUNNER_NOW_MS,
      localReadinessCauses: [] }, dependencies);
    for (const answers of refusedAnswers) {
      const pair = harnessDiscoveryPair({ port: 0, ca: '' }, { answers });
      const tlsDependencies = { resolveHost: async () => answers, connectTls: () => assert.fail('no connection') };
      const [certificate, discovery] = await running(PUBLIC_ORIGIN, { discoveryDependencies: pair.dependencies, tlsDependencies });
      assert.deepEqual([shown(certificate), shown(discovery)], ['FAIL public-tls-address-unsafe', 'FAIL public-fetch-address-unsafe'], answers.join(','));
      assert.deepEqual(pair.requests, [], `${answers.join(',')}: no request ran`);
    }
    const [certificate, discovery] = await running(`https://${LOOPBACK}`, {});
    assert.deepEqual([shown(certificate), shown(discovery)], ['FAIL public-tls-address-unsafe', 'FAIL public-fetch-address-unsafe']);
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

test("doctor --running passes when the public URL serves this seller's valid signed discovery for its Listing", async (t) => {
  const { guard, world, server } = await servedWorld(t);
  const run = await runRunner(world, { server });
  assert.deepEqual(runningShown(run), ['PASS', 'PASS', 'PASS']);
  assert.ok(run.check('served-certificate').evidence.daysLeft > 30);
  assert.deepEqual(server.paths, [DISCOVERY_PATH], 'one discovery GET; the certificate probe sends no request');
  assert.deepEqual(guard.refused, []);
  assert.match(run.output, /\nserved-certificate: PASS daysLeft=\d+\nsigned-discovery: PASS\ndoctor: failed\n$/);
  assertFixtureRun(run);
});

test('doctor --running fails, never skips, when the seller is stopped or the URL is unreachable', async (t) => {
  await t.test('a stopped seller refuses both connections', async (t) => {
    // Held before servedWorld guards this process's connections, so nothing else listens on the port once the seller stops.
    const { reserved } = await holdPorts();
    const { world, server } = await servedWorld(t, { port: reserved });
    await server.close();
    const run = await runRunner(world, { server });
    assert.deepEqual(runningShown(run), ['PASS', 'FAIL certificate_connection_failed{ECONNREFUSED}', 'FAIL discovery_unreachable{ECONNREFUSED}']);
    assertFixtureRun(run);
  });

  await t.test('a public origin whose host does not resolve fails both lookups', async (t) => {
    const { world, server } = await servedWorld(t);
    const unresolved = async () => { throw Object.assign(new Error('TEST no such host'), { code: 'ENOTFOUND' }); };
    const run = await runRunner(world, { dependencies: { listingFetchImpl: world.listingNode.fetch,
      discoveryDependencies: { ...harnessDiscoveryPair(server).dependencies, resolveHost: unresolved }, tlsDependencies: { ...harnessTlsPair(server).dependencies, resolveHost: unresolved } } });
    assert.deepEqual(runningShown(run), ['PASS', 'FAIL public-tls-dns-unavailable', 'FAIL public-fetch-dns-unavailable']);
    assert.deepEqual(server.paths, []);
    assertFixtureRun(run);
  });
});

test('doctor --running refuses discovery signed by another key, naming another endpoint or omitting the Listing pin', async (t) => {
  const documents = {
    discovery_signer_wrong: (listing) => discoveryDocument(listing, { signer: buyer }),
    discovery_signature_invalid: (listing) => discoveryDocument(listing, { signer: buyer, payload: { seller: seller.claim } }),
    discovery_endpoint_mismatch: (listing) => discoveryDocument(listing, { payload: { publicEndpoint: 'https://other.example.test' } }),
    discovery_listing_missing: (listing) => {
      const [pin] = discoveryDocument(listing).payload.listings;
      return discoveryDocument(listing, { payload: { listings: [{ ...pin, version: pin.version + 1 }] } });
    },
  };
  for (const [code, document] of Object.entries(documents)) {
    const { world, server } = await servedWorld(t, { serve: (world) => serveBytes(document(world.stored).bytes) });
    const run = await runRunner(world, { server });
    assert.deepEqual(runningShown(run), ['PASS', 'PASS', `FAIL ${code}`]);
    assertFixtureRun(run);
  }
});

test('doctor --running bounds the discovery body at 16 KiB through public-fetch, and through its own read with discovery_body_too_large when a substituted request returns more, times out a stalled reply and refuses redirects', async (t) => {
  // Runs doctor with `serve` answering and the discovery pair made with `pairOptions`; resolves `{ run, pair }`.
  const discoveryRun = async (t, serve, pairOptions = {}) => {
    const { world, server } = await servedWorld(t, { serve: () => serve });
    const pair = harnessDiscoveryPair(server, pairOptions);
    const run = await runRunner(world, { dependencies: { listingFetchImpl: world.listingNode.fetch, discoveryDependencies: pair.dependencies,
      tlsDependencies: harnessTlsPair(server).dependencies } });
    assertFixtureRun(run);
    return { run, pair };
  };
  const filler = (size) => serveBytes(Buffer.alloc(size, 0x20));

  await t.test('public-fetch is given the 16 KiB bound and its request refuses one byte more', async (t) => {
    const over = await discoveryRun(t, filler(DISCOVERY_MAX_BYTES + 1));
    assert.equal(shown(over.run.check('signed-discovery')), 'FAIL public-fetch-response-too-large');
    assert.deepEqual({ maxBytes: over.pair.requests[0].maxBytes, timeoutMs: over.pair.requests[0].timeoutMs }, { maxBytes: DISCOVERY_MAX_BYTES, timeoutMs: 10_000 });
    const at = await discoveryRun(t, filler(DISCOVERY_MAX_BYTES));
    assert.equal(shown(at.run.check('signed-discovery')), 'FAIL discovery_json_rejected', 'exactly 16 KiB reaches the wire decoder');
  });

  await t.test("doctor's own read refuses a body over 16 KiB from a request that does not bound it", async (t) => {
    const over = await discoveryRun(t, filler(DISCOVERY_MAX_BYTES + 1), { stream: true });
    assert.equal(shown(over.run.check('signed-discovery')), 'FAIL discovery_body_too_large');
    const large = await discoveryRun(t, filler(1_048_576), { stream: true });
    assert.equal(shown(large.run.check('signed-discovery')), 'FAIL discovery_body_too_large');
    const at = await discoveryRun(t, filler(DISCOVERY_MAX_BYTES), { stream: true });
    assert.equal(shown(at.run.check('signed-discovery')), 'FAIL discovery_json_rejected');
  });

  await t.test('a reply whose body stalls fails discovery_timeout at the one deadline', async (t) => {
    const stalled = deferred();
    const { world, server } = await servedWorld(t, { serve: () => (request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.write('{"payload":');
      stalled.resolve();
    } });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const running = runRunner(world, { dependencies: { listingFetchImpl: world.listingNode.fetch, discoveryDependencies: harnessDiscoveryPair(server, { stream: true }).dependencies,
      tlsDependencies: harnessTlsPair(server).dependencies } });
    const outcome = watch(running);
    await Promise.race([stalled.promise, running.then(() => assert.fail('the run ended before the reply stalled'))]);
    for (let turn = 0; turn < 5; turn += 1) await flush();
    t.mock.timers.tick(9_999);
    await flush();
    assert.equal(outcome.settled, false, 'the read waits until the deadline');
    t.mock.timers.tick(1);
    const run = await running;
    assert.equal(shown(run.check('signed-discovery')), 'FAIL discovery_timeout');
    assertFixtureRun(run);
  });

  await t.test('a redirect is refused', async (t) => {
    const redirect = (request, response) => { response.writeHead(302, { location: 'https://other.example.test/.well-known/dacs-seller.json' }); response.end(); };
    const { run } = await discoveryRun(t, redirect);
    assert.equal(shown(run.check('signed-discovery')), 'FAIL public-fetch-redirect-refused');
  });
});

test("the production TLS probe reports a valid near-expiry peer certificate's days left; ERR_TLS_CERT_ALTNAME_INVALID maps to certificate_wrong_host with its platform cause retained, while an untrusted chain keeps its platform code", async (t) => {
  assert.equal(process.env.NODE_EXTRA_CA_CERTS, undefined, 'no test CA is installed in this process');
  const guard = guardFor(t);
  const server = await startHttpsSeller(t, { days: 2, respond: () => assert.fail('the probe sends no request') });
  guard.allow(server.port);
  const config = { ...completeConfig('/TEST-seller'), publicOrigin: PUBLIC_ORIGIN };
  const now = Date.now();
  const probe = async (tlsDependencies, publicOrigin = PUBLIC_ORIGIN) => {
    const [certificate] = await checkRunningSeller({ config: { ...config, publicOrigin }, listing: null, binding: null, local: null, now, localReadinessCauses: [] }, { tlsDependencies });
    return certificate;
  };
  const near = await probe(harnessTlsPair(server).dependencies);
  const daysLeft = Math.floor((Date.parse(new X509Certificate(server.ca).validTo) - now) / DAY_MS);
  assert.ok(daysLeft >= 1 && daysLeft <= 2);
  assert.deepEqual(near, { name: 'served-certificate', status: 'FAIL', code: 'certificate_near_expiry', evidence: { daysLeft } });
  assert.equal(shown(await probe(harnessTlsPair(server).dependencies, 'https://other.example.test')), 'FAIL certificate_wrong_host{ERR_TLS_CERT_ALTNAME_INVALID}');
  const production = { resolveHost: async () => [ADMITTED_ADDRESS], connectTls: (input) => PUBLIC_TLS_DEPENDENCIES.connectTls({ ...input, address: LOOPBACK, port: server.port }) };
  assert.equal(shown(await probe(production)), 'FAIL certificate_connection_failed{DEPTH_ZERO_SELF_SIGNED_CERT}');
  assert.deepEqual(server.paths, []);
  assert.deepEqual(guard.refused, []);
});

test('the exact ready:false wire document verifies and fails doctor --running with seller_not_ready, with no member added to the payload', async (t) => {
  let served;
  const { world, server } = await servedWorld(t, { serve: (world) => { served = discoveryDocument(world.stored, { ready: false }); return serveBytes(served.bytes); } });
  assert.deepEqual(Object.keys(JSON.parse(served.bytes)).sort(), ['payload', 'signature']);
  assert.deepEqual(Object.keys(served.payload).sort(), ['capabilities', 'expiresAt', 'format', 'issuedAt', 'listings', 'profile', 'publicEndpoint', 'ready', 'seller', 'transport']);
  const run = await runRunner(world, { server });
  assert.deepEqual(runningShown(run), ['PASS', 'PASS', 'FAIL seller_not_ready']);
  assertFixtureRun(run);
});

test("certificate results come only from the admitted connection's peer certificate, never from a response header or body", async (t) => {
  // A seller site whose discovery response claims other certificate facts in its headers and body.
  const claimingSite = (world) => (request, response) => {
    response.writeHead(200, { 'content-type': 'application/json', 'x-certificate-days-left': '9999', 'x-certificate-valid-to': 'Dec 31 23:59:59 2099 GMT' });
    response.end(discoveryDocument(world.stored).bytes);
  };

  await t.test("the days left are the TLS peer's, not the discovery response's", async (t) => {
    const { guard, world, server: site } = await servedWorld(t, { serve: claimingSite });
    const peer = await startHttpsSeller(t, { days: 3, respond: () => assert.fail('the probe sends no request') });
    guard.allow(peer.port);
    const run = await runRunner(world, { dependencies: { listingFetchImpl: world.listingNode.fetch, discoveryDependencies: harnessDiscoveryPair(site).dependencies,
      tlsDependencies: harnessTlsPair(peer).dependencies } });
    const daysLeft = (server) => Math.floor((Date.parse(new X509Certificate(server.ca).validTo) - RUNNER_NOW_MS) / DAY_MS);
    assert.deepEqual(run.check('served-certificate').evidence, { daysLeft: daysLeft(peer) });
    assert.notEqual(daysLeft(peer), daysLeft(site));
    assert.equal(shown(run.check('signed-discovery')), 'PASS');
    assert.deepEqual(peer.paths, []);
    assertFixtureRun(run);
  });

  await t.test('a connection with no peer certificate fails certificate_unavailable while signed discovery still passes', async (t) => {
    const { world, server: site } = await servedWorld(t, { serve: claimingSite });
    const bare = Object.assign(controlledSocket(), { getPeerX509Certificate: () => undefined });
    const tlsDependencies = { resolveHost: async () => [ADMITTED_ADDRESS], connectTls: async () => bare };
    const run = await runRunner(world, { dependencies: { listingFetchImpl: world.listingNode.fetch, discoveryDependencies: harnessDiscoveryPair(site).dependencies, tlsDependencies } });
    assert.deepEqual(runningShown(run), ['PASS', 'FAIL certificate_unavailable', 'PASS']);
    assert.equal(bare.destroyed, true);
    assertFixtureRun(run);
  });
});

test("doctor's Listing check reads through the production passive reader over a bounded fixture transport: for both origins, and for pending, missing, malformed and mismatched chain answers, it constructs no wallet, signer, anchor or recovery capability, makes zero signer and transmission calls, and leaves the data directory and every journal byte-identical; the non-passing answers fail and never pass", async (t) => {
  const answers = {
    confirmed: () => {},
    pending: (world) => { world.listingNode.published = { ...world.published, tx: { ...world.published.tx, status: 'pending' } }; },
    missing: (world) => { world.listingNode.published = null; },
    malformed: (world) => { world.listingNode.answer = (message) => (message === 'getTxByHash' ? new Response('{', { headers: { 'content-type': 'application/json' } }) : undefined); },
    mismatched: (world) => { world.listingNode.published = publishedCreate(signedListing(world.config, { listing: { title: 'TEST other title' } }).listing); },
  };
  for (const origin of ['adopted', 'local-stages']) {
    for (const [name, answer] of Object.entries(answers)) {
      const world = await runnerWorld(t, { origin });
      answer(world);
      const before = directorySnapshot(world.dataDirectory);
      const { result: run, signatures } = await countingSignatures(() => runRunner(world, { running: false, dependencies: { listingFetchImpl: world.listingNode.fetch } }));
      const label = `${origin}, ${name}`;
      if (name === 'confirmed') assert.equal(shown(run.check('listing')), 'PASS', label);
      else assert.equal(run.check('listing').code, 'listing_publication_unconfirmed', label);
      assert.ok(world.listingNode.calls.length > 0 && world.listingNode.calls.every((call) => LISTING_READS.has(call) || call.startsWith('GET /storage-program/')), `${label}: reads only`);
      assert.equal(signatures(), 0, `${label}: nothing signed`);
      assert.deepEqual(trappedCalls(), [], `${label}: no wallet, wallet journal or anchor`);
      assert.deepEqual(directorySnapshot(world.dataDirectory), before, `${label}: the data directory is byte-identical`);
    }
  }
});

test('one valid chain-confirmed TP-1 Listing with configured fixed text and signed discovery passes; each fresh validly signed and chain-confirmed pipeline, accepted-rail or delivery variant fails check 11 with listing_terms_differ and signed discovery with listing_publication_unconfirmed; configured text-module, including a path, and future or expired Listing windows pass check 11 but fail signed discovery with listing_unsupported; each variant fails if its specific check is removed and constructs no writable capability', async (t) => {
  const runVariant = async (t, options) => {
    const { world, server } = await servedWorld(t, { world: options });
    assert.equal(signedListingValid(world.stored, seller.claim), true, 'a validly signed Listing');
    const run = await runRunner(world, { server });
    assertFixtureRun(run);
    return runningShown(run);
  };
  assert.deepEqual(await runVariant(t, {}), ['PASS', 'PASS', 'PASS'], 'the valid control');
  const changedTerms = {
    pipeline: (draft) => { draft.pipeline = [draft.pipeline[0], draft.pipeline[1], draft.pipeline[3], draft.pipeline[2]]; },
    'accepted rail': (draft) => { draft.acceptedRails = [{ ...draft.acceptedRails[0], railVersion: draft.acceptedRails[0].railVersion + 1 }]; },
    delivery: (draft) => { draft.offering.deliverable = { ...draft.offering.deliverable, schemaUrl: 'urn:TEST:other-delivery' }; },
  };
  for (const [name, alter] of Object.entries(changedTerms)) {
    assert.deepEqual(await runVariant(t, { listing: { alter } }), ['FAIL listing_terms_differ{listing_terms_unrecognized}', 'PASS', 'FAIL listing_publication_unconfirmed'], name);
  }
  const unsupported = {
    'configured text-module with a path': { config: { service: { kind: 'text-module', modulePath: '/opt/TEST/service.mjs', expectedSizeBytes: 1024 } } },
    'a future window': { listing: { notBefore: RUNNER_NOW_MS + 3_600_000, notAfter: RUNNER_NOW_MS + 7 * DAY_MS } },
    'an expired window': { listing: { notBefore: RUNNER_NOW_MS - 7 * DAY_MS, notAfter: RUNNER_NOW_MS - 60_000 } },
  };
  for (const [name, options] of Object.entries(unsupported)) {
    assert.deepEqual(await runVariant(t, options), ['PASS', 'PASS', 'FAIL listing_unsupported'], name);
  }
});

test('a check-11 PASS privately hands exactly its authenticated Listing to running verification while the rendered report and diagnostics contain no Listing body; withholding that handoff makes signed discovery fail listing_publication_unconfirmed and still runs the independent served-certificate check', async (t) => {
  const { world, server } = await servedWorld(t);
  const run = await runRunner(world, { server });
  assert.deepEqual(runningShown(run), ['PASS', 'PASS', 'PASS'], 'discovery verified against the Listing check 11 confirmed');
  const results = JSON.stringify(run.context.checks);
  for (const body of [world.stored.offering.title, world.stored.offering.description, world.stored.seller.displayName, world.stored.signature.value]) {
    assert.equal(run.output.includes(body), false, `the report holds no ${body}`);
    assert.equal(results.includes(body), false, `the results hold no ${body}`);
  }
  assertFixtureRun(run);

  const withheld = await servedWorld(t, { world: { stage5: (fields) => {
    fields.reference = { ...fields.reference, transactionRef: { ...fields.reference.transactionRef, value: 'e'.repeat(64) } };
  } } });
  const failed = await runRunner(withheld.world, { server: withheld.server });
  assert.deepEqual(runningShown(failed), ['FAIL listing_publication_unconfirmed{reference-differs}', 'PASS', 'FAIL listing_publication_unconfirmed']);
  assert.deepEqual(withheld.server.paths, [], 'no discovery GET without a confirmed Listing');
  assertFixtureRun(failed);
});

test('doctor --running is passed once to the runner; duplicate --running, init --running and an unknown command refuse before file open', async (t) => {
  const dataDirectory = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-doctor-cli-')));
  t.after(() => rmSync(dataDirectory, { recursive: true, force: true }));
  const inputs = [];
  const commands = { doctor: { run: async (input) => { inputs.push(input); return 0; }, effect: false }, init: { run: async () => assert.fail('init never runs'), effect: false } };
  const dispatch = async (argv) => {
    const stdout = sink(), stderr = sink();
    return { status: await main(argv, { stdout, stderr, commands }), stderr: stderr.text };
  };
  assert.equal((await dispatch(['doctor', '--data-dir', dataDirectory, '--running'])).status, 0);
  assert.equal((await dispatch(['doctor', '--running', '--data-dir', dataDirectory])).status, 0);
  assert.equal((await dispatch(['doctor', '--data-dir', dataDirectory])).status, 0);
  assert.deepEqual(inputs.map(({ running }) => running), [true, true, undefined]);
  // A directory that cannot be opened: a refusal after any file access would be seller_data_directory_unavailable, status 1.
  const absent = join(dataDirectory, 'TEST-absent', 'seller');
  const refusals = [
    [['doctor', '--running', '--running', '--data-dir', absent], '--running may be given once'],
    [['init', '--data-dir', absent, '--running'], '--running is an option of doctor only'],
    [['TEST-unknown', '--data-dir', absent, '--running'], '--running is an option of doctor only'],
    [['TEST-unknown', '--data-dir', absent], 'unknown command'],
  ];
  for (const [argv, message] of refusals) {
    const { status, stderr } = await dispatch(argv);
    assert.equal(status, 2, argv.join(' '));
    assert.ok(stderr.startsWith(`${message}\n`), argv.join(' '));
  }
  assert.equal(inputs.length, 3);
  const stdout = sink();
  assert.equal(await main(['--help'], { stdout, stderr: sink(), commands }), 0);
  assert.match(stdout.text, /doctor --data-dir <absolute canonical path> \[--running\]/);
});

test('a failed authenticated pin makes check 11 NOT-RUN with pin_failed, constructs no passive reader, makes no later Listing read, keeps both running results with discovery failed, renders once and exits one', async (t) => {
  const { world, server } = await servedWorld(t);
  const otherChain = ({ call }) => nodeAnswer(call.data.blockNumber === 0 ? { number: 0, status: 'confirmed', hash: 'e'.repeat(64), content: {} }
    : { number: call.data.blockNumber, status: 'confirmed', hash: 'b'.repeat(64), content: { previousHash: 'e'.repeat(64) } });
  const run = await runRunner(world, { server, node: doctorNode({ faults: { getBlockByNumber: otherChain } }) });
  assert.equal(shown(run.check('node-pin')), 'FAIL tp1_wrong_chain');
  assert.deepEqual(runningShown(run), ['NOT-RUN pin_failed', 'PASS', 'FAIL listing_publication_unconfirmed']);
  assert.deepEqual(world.listingNode.calls, [], 'no Listing read');
  assert.deepEqual(server.paths, [], 'no discovery GET');
  assert.equal(run.context.binding, null);
  assert.equal(run.output.match(/^doctor: /gm).length, 1, 'the report is rendered once');
  assert.equal(doctorExitCode(run.passed), 1);
  assert.deepEqual(trappedCalls(), []);
});

test("each doctor Listing and running failure code is a bounded seller diagnostic", () => {
  const codes = ['listing_publication_incomplete', 'listing_terms_differ', 'listing_records_unavailable', 'certificate_unavailable', 'certificate_wrong_host',
    'certificate_near_expiry', 'certificate_connection_failed', 'discovery_timeout', 'discovery_body_too_large', 'discovery_body_unreadable', 'discovery_http_refused',
    'discovery_unreachable', 'seller_not_ready'];
  for (const code of codes) assert.deepEqual(sellerDiagnostic(code, { detail: 'free text' }), { code });
});
