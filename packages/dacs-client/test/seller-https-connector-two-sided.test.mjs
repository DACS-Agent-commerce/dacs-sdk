// The pinned HTTPS connector against a real TLS server on loopback. A DNS stub
// returns a public address that is never contacted; the injected request
// function only maps that admitted address to the loopback server. Request
// creation, TLS verification, writes and response parsing are Node's own, so
// every byte count is measured at the server.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before, mock } from 'node:test';
import tls from 'node:tls';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { resolveDacsPublicHostV1 } from '@kynesyslabs/dacs';
import { DACS_SELLER_DISCOVERY_PATH, DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS } from '@kynesyslabs/dacs/wire';
import { sellerFailureCause } from '../src/dacs/seller-http.mjs';
import { createSellerHttpsConnector, SellerHttpsConnectorError } from '../src/dacs/seller-https-connector.mjs';
import { createLoopbackTestCa } from './helpers/loopback-test-ca.mjs';
import { createLoopbackTestTlsMaterial } from './helpers/loopback-test-tls.mjs';

const packageDir = fileURLToPath(new URL('..', import.meta.url));
const connectorPath = join(packageDir, 'src/dacs/seller-https-connector.mjs');
const HOST = 'seller.example.test';
const PUBLIC_A = '8.8.8.8';
const PUBLIC_B = '1.1.1.1';
const PUBLIC_V6 = '2606:4700:4700::1111';
const ORIGIN = `https://${HOST}:8443`;
const PATH = DACS_SELLER_HTTP_PATHS.proposals;
const BODY = new TextEncoder().encode('{"proposal":1}');
const LIMITS = { deadlineMs: 10_000, maxResponseBytes: 1024, maxResponseHeaderBytes: 2048 };
const HEADERS = { accept: 'application/json', 'content-type': 'application/json' };
const HOUR_MS = 3_600_000;

let root;
let pki;
let leaves;
before(() => {
  root = mkdtempSync(join(tmpdir(), 'seller-https-connector-'));
  pki = createLoopbackTestCa(root);
  const now = Date.now();
  const names = `DNS:${HOST},DNS:a.example.test,DNS:b.example.test,IP:${PUBLIC_A},IP:${PUBLIC_V6}`;
  leaves = {
    valid: pki.issue(now + HOUR_MS, { san: names }),
    ipOnly: pki.issue(now + HOUR_MS, { san: `IP:${PUBLIC_A}` }),
    expired: pki.issue(now - HOUR_MS, { san: `DNS:${HOST}` }),
    notYetValid: pki.issue(now + 2 * HOUR_MS, { san: `DNS:${HOST}`, startMs: now + HOUR_MS }),
    wrongHost: pki.issue(now + HOUR_MS, { san: 'DNS:other.example.test' }),
    selfSigned: createLoopbackTestTlsMaterial({ san: `DNS:${HOST}` }),
  };
});
after(() => rmSync(root, { recursive: true, force: true }));

const requestComplete = (buffer) => {
  const end = buffer.indexOf('\r\n\r\n');
  if (end < 0) return false;
  const length = /^content-length: *(\d+)/im.exec(buffer.subarray(0, end).toString('latin1'));
  return buffer.length - end - 4 >= Number(length?.[1] ?? 0);
};
const head = (status, headers) => `HTTP/1.1 ${status} Test\r\n${Object.entries({ connection: 'close', ...headers }).map(([name, value]) => `${name}: ${value}\r\n`).join('')}\r\n`;
const reply = (socket, status, headers = {}, body = '') => {
  const payload = Buffer.from(body);
  socket.end(Buffer.concat([Buffer.from(head(status, { 'content-length': payload.length, ...headers })), payload]));
};
const CHUNK = Buffer.from(`400\r\n${'x'.repeat(1024)}\r\n`);
const endless = (socket, status, headers = {}, { stall = false } = {}) => {
  socket.write(head(status, { 'transfer-encoding': 'chunked', ...headers }));
  const pump = () => {
    while (!socket.destroyed && socket.write(CHUNK) && !stall);
    if (!socket.destroyed && !stall) socket.once('drain', pump);
  };
  pump();
};

// A raw TLS server: it counts connections and request bytes and lets each test answer.
async function startSeller(t, material, respond = () => {}) {
  const seen = { connections: 0, bytes: 0, requests: [], servernames: [], sockets: [] };
  let markConnected;
  let markRequested;
  const connected = new Promise((resolve) => { markConnected = resolve; });
  const requested = new Promise((resolve) => { markRequested = resolve; });
  const server = tls.createServer(material, (socket) => {
    seen.connections++;
    seen.sockets.push(socket);
    seen.servernames.push(socket.servername);
    markConnected();
    socket.on('error', () => {});
    let received = Buffer.alloc(0);
    let answered = false;
    socket.on('data', (chunk) => {
      seen.bytes += chunk.length;
      received = Buffer.concat([received, chunk]);
      if (answered || !requestComplete(received)) return;
      answered = true;
      seen.requests.push(received);
      markRequested();
      respond(socket, received);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { seen.sockets.forEach((socket) => socket.destroy()); server.close(); });
  return { port: server.address().port, seen, connected, requested };
}
const originOf = (seller, host = HOST) => `https://${host}:${seller.port}`;
const closed = (seller) => Promise.all(seller.seen.sockets.map((socket) => (socket.destroyed ? null : once(socket, 'close'))));
const flush = () => new Promise((resolve) => setImmediate(resolve));
const gate = () => {
  let open;
  let enter;
  const opened = new Promise((resolve) => { open = resolve; });
  const entered = new Promise((resolve) => { enter = resolve; });
  return { wait: () => { enter(); return opened; }, entered, open };
};

const counts = (emitter) => Object.fromEntries(emitter.eventNames().map((name) => [name, emitter.listenerCount(name)]));
const OWNED_EVENTS = { req: ['socket', 'error'], socket: ['connect', 'secureConnect'], res: ['data', 'end', 'error', 'aborted', 'close'] };

// The connector's own request function seam: Node's real https.request, with the
// admitted address mapped to loopback and the test CA trusted.
function rig({ ca = pki.ca, resolveHost = async () => [PUBLIC_A], lookupGate, onRequest, onResponse } = {}) {
  const seen = { resolved: [], options: [], admitted: [], traces: [] };
  const request = (options, callback) => {
    seen.options.push(options);
    const trace = {};
    const literal = net.isIP(options.hostname) !== 0;
    const mapped = literal ? { hostname: '127.0.0.1', host: '127.0.0.1', checkServerIdentity: options.checkServerIdentity ?? ((_name, cert) => tls.checkServerIdentity(options.hostname, cert)) } : {};
    const req = https.request({
      ...options, ...mapped, ca,
      lookup: (host, lookupOptions, done) => options.lookup(host, lookupOptions, (error, answer, family) => {
        seen.admitted.push(`${host}=${Array.isArray(answer) ? answer[0].address : answer}`);
        const finish = () => (Array.isArray(answer) ? done(error, [{ address: '127.0.0.1', family: 4 }]) : done(error, '127.0.0.1', family));
        if (lookupGate) lookupGate.wait().then(finish); else finish();
      }),
    }, (res) => {
      trace.res = res; trace.resBaseline = counts(res);
      onResponse?.(res);
      callback(res);
    });
    trace.req = req; trace.reqBaseline = counts(req);
    req.once('socket', (socket) => { trace.socket = socket; trace.socketBaseline = counts(socket); });
    seen.traces.push(trace);
    onRequest?.(req);
    return req;
  };
  const connector = createSellerHttpsConnector({ resolveHost: (host) => { seen.resolved.push(host); return resolveHost(host); }, request });
  return { connector, seen };
}
const send = (connector, origin, extra = {}) => connector.send({ origin, path: PATH, method: 'POST', headers: HEADERS, body: BODY, ...LIMITS, ...extra });

async function failure(promise, expected) {
  const error = await promise.then(() => assert.fail('expected the call to be refused'), (reason) => reason);
  assert.ok(error instanceof SellerHttpsConnectorError, String(error?.stack));
  assert.deepEqual({ phase: error.phase, causeCode: error.causeCode, dispatched: error.dispatched }, expected);
  assert.equal(sellerFailureCause(error.causeCode), error.causeCode);
  return error;
}
const refused = (phase, causeCode) => ({ phase, causeCode, dispatched: false });
const unknown = (phase, causeCode) => ({ phase, causeCode, dispatched: 'unknown' });

// Listeners the connector registers must be gone, its timers cleared and its socket closed.
function assertReleased(trace, liveTimers) {
  assert.equal(liveTimers.size, 0, 'a connector timer is still pending');
  for (const [key, emitter, baseline] of [['req', trace.req, trace.reqBaseline], ['socket', trace.socket, trace.socketBaseline], ['res', trace.res, trace.resBaseline]]) {
    if (!emitter) continue;
    for (const name of OWNED_EVENTS[key]) assert.ok(emitter.listenerCount(name) <= (baseline[name] ?? 0) + (name === 'error' ? 1 : 0), `${key} still has ${name} listeners`);
  }
  assert.equal(trace.socket?.destroyed ?? true, true, 'the socket is still open');
}
function trackTimers(t) {
  const live = new Set();
  const { setTimeout: set, clearTimeout: clear } = globalThis;
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...rest) => {
    const timer = set(() => { live.delete(timer); callback(...rest); }, ms);
    live.add(timer);
    return timer;
  });
  t.mock.method(globalThis, 'clearTimeout', (timer) => { live.delete(timer); clear(timer); });
  return live;
}

const CHILD = `
import https from 'node:https';
const { createSellerHttpsConnector } = await import(process.argv[1]);
const request = (options, callback) => https.request({ ...options, lookup: (host, lookupOptions, done) => (lookupOptions.all ? done(null, [{ address: '127.0.0.1', family: 4 }]) : done(null, '127.0.0.1', 4)) }, callback);
const connector = createSellerHttpsConnector({ resolveHost: async () => ['8.8.8.8'], request });
const outcome = await connector.send({ origin: process.argv[2], path: process.argv[3], method: 'POST', headers: {}, body: new Uint8Array(), deadlineMs: 10000, maxResponseBytes: 1024, maxResponseHeaderBytes: 2048 })
  .then((result) => ({ status: result.status }), (error) => ({ code: error.code, phase: error.phase }));
console.log(JSON.stringify(outcome));
`;

const TLS_REFUSALS = [
  ['an expired leaf fails seller_tls_unusable with its expiry cause, dispatched false and zero request bytes', 'expired', 'CERT_HAS_EXPIRED'],
  ['a not-yet-valid leaf fails seller_tls_unusable with its not-yet-valid cause, dispatched false and zero request bytes', 'notYetValid', 'CERT_NOT_YET_VALID'],
  ['an untrusted leaf fails seller_tls_unusable with its trust cause, dispatched false and zero request bytes', 'selfSigned', 'DEPTH_ZERO_SELF_SIGNED_CERT'],
  ['a wrong-host leaf fails seller_tls_unusable with its host-mismatch cause, dispatched false and zero request bytes', 'wrongHost', 'ERR_TLS_CERT_ALTNAME_INVALID'],
];

test('five session routes use the pinned HTTPS connector with bounded requests', async (t) => {
  const sessionPaths = ['/dacs/v1/sessions/begin', '/dacs/v1/sessions/bootstrap', '/dacs/v1/sessions/identity', '/dacs/v1/sessions/commands', '/dacs/v1/sessions/replies'];
  assert.deepEqual(Object.values(DACS_SELLER_SESSION_PATHS), sessionPaths);
  const atCap = new Uint8Array(64 * 1024).fill(0x20);
  const overCap = new Uint8Array(64 * 1024 + 1).fill(0x20);
  const seller = await startSeller(t, leaves.valid, (socket) => reply(socket, 200, {}, 'ok'));
  for (const path of sessionPaths) {
    const { connector, seen } = rig();
    const result = await send(connector, originOf(seller), { path, body: atCap });
    assert.deepEqual([result.status, Buffer.from(result.body).toString()], [200, 'ok'], path);
    assert.deepEqual(seen.admitted, [`${HOST}=${PUBLIC_A}`]);
    assert.equal(seen.options[0].servername, HOST);
    // A body over the route's cap, a GET and a session name outside the five are refused before DNS.
    const refusedRig = rig();
    for (const extra of [{ path, body: overCap }, { path, method: 'GET', body: undefined }, { path: '/dacs/v1/sessions/other' }]) {
      await failure(send(refusedRig.connector, originOf(seller), extra), refused('admit', 'other'));
    }
    assert.deepEqual([refusedRig.seen.resolved.length, refusedRig.seen.traces.length], [0, 0]);
  }
  assert.deepEqual(seller.seen.requests.map((bytes) => bytes.subarray(0, bytes.indexOf('\r\n')).toString('latin1')), sessionPaths.map((path) => `POST ${path} HTTP/1.1`));
  assert.ok(seller.seen.requests.every((bytes) => bytes.length - bytes.indexOf('\r\n\r\n') - 4 === atCap.length));
  // The signed routes keep no route body cap in the connector.
  assert.equal((await send(rig().connector, originOf(seller), { body: overCap })).status, 200);
  const [begin, , , commands] = sessionPaths;
  const privateRig = rig({ resolveHost: async () => ['10.0.0.1'] });
  await failure(send(privateRig.connector, ORIGIN, { path: begin }), refused('admit', 'address'));
  assert.equal(privateRig.seen.traces.length, 0);
  const wrongHost = await startSeller(t, leaves.wrongHost);
  await failure(send(rig().connector, originOf(wrongHost), { path: commands }), refused('tls', 'tls'));
  assert.equal(wrongHost.seen.bytes, 0);
  const elsewhere = await startSeller(t, leaves.valid, (socket) => reply(socket, 200));
  const redirecting = await startSeller(t, leaves.valid, (socket) => reply(socket, 307, { location: `${originOf(elsewhere)}${commands}` }, 'moved'));
  const redirected = await send(rig().connector, originOf(redirecting), { path: commands });
  assert.deepEqual([redirected.status, redirected.body.length, elsewhere.seen.connections], [307, 0, 0]);
  const oversized = await startSeller(t, leaves.valid, (socket) => reply(socket, 200, {}, 'x'.repeat(LIMITS.maxResponseBytes + 1)));
  await failure(send(rig().connector, originOf(oversized), { path: commands }), unknown('response-headers', 'oversized'));
});
