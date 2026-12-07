// Unshipped test world for the public TLS connection `doctor --running` reads the served certificate through: a loopback TLS
// harness whose certificate is made at test time with openssl, a TLS dependency pair that maps one public test address to that
// harness and trusts its certificate, and a connection guard that refuses every other outbound connection.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';

/** The DNS name the harness certificate names. */
export const SELLER_HOST = 'seller.example.test';
/** A public address by the DACS address rule; only the test pair connects to it, and it reaches the loopback harness. */
export const ADMITTED_ADDRESS = '1.2.3.4';
/** The loopback address the harness listens on, which the certificate also names. */
export const LOOPBACK = '127.0.0.1';
const OPENSSL_TIMEOUT_MS = 15_000;

/** Resolves after pending I/O callbacks and promise jobs have run. */
export const flush = () => new Promise((resolve) => setImmediate(resolve));

/** Returns `{ promise, resolve, reject }`. */
export function deferred() {
  let resolve, reject;
  const promise = new Promise((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
  return { promise, resolve, reject };
}

/** Tracks whether `promise` has settled: returns `{ settled }`, updated when it does. The promise's rejection stays observable. */
export function watch(promise) {
  const state = { settled: false };
  promise.then(() => { state.settled = true; }, () => { state.settled = true; });
  return state;
}

/** A self-signed certificate for `host` (SELLER_HOST by default) and LOOPBACK, valid `days` days (one by default), as `{ cert, key }` PEM text. */
export function servedCertificate(t, { days = 1, host = SELLER_HOST } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'dacs-doctor-running-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const cert = join(directory, 'cert.pem'), key = join(directory, 'key.pem');
  const made = spawnSync('/usr/bin/openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', String(days),
    '-subj', `/CN=${host}`, '-addext', `subjectAltName=DNS:${host},IP:${LOOPBACK}`, '-keyout', key, '-out', cert],
  { encoding: 'utf8', timeout: OPENSSL_TIMEOUT_MS });
  if (made.error || made.status !== 0) throw new Error('TEST certificate generation failed');
  return { cert: readFileSync(cert, 'utf8'), key: readFileSync(key, 'utf8') };
}

/**
 * Starts a loopback harness and closes it after the test. By default it is a TLS server with a fresh self-signed certificate;
 * `serverNames` lists the SNI name of each handshake that sent one. `stall: true` makes a TCP server that accepts and never
 * answers, so no handshake completes. Returns `{ port, ca, serverNames, connections, connected }`: `connections` counts accepted
 * TCP connections and `connected` resolves at the first.
 */
export async function startTlsHarness(t, { stall = false } = {}) {
  const harness = { serverNames: [], connections: 0, ca: undefined };
  const first = deferred();
  harness.connected = first.promise;
  const accepted = new Set();
  let server;
  if (stall) server = net.createServer();
  else {
    const { cert, key } = servedCertificate(t);
    const context = tls.createSecureContext({ cert, key });
    harness.ca = cert;
    server = tls.createServer({ cert, key, SNICallback: (name, done) => { harness.serverNames.push(name); done(null, context); } });
    server.on('tlsClientError', () => {});
  }
  server.on('connection', (socket) => {
    harness.connections += 1;
    accepted.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => accepted.delete(socket));
    first.resolve();
  });
  await new Promise((resolve) => server.listen(0, LOOPBACK, resolve));
  harness.port = server.address().port;
  t.after(() => new Promise((resolve) => { for (const socket of accepted) socket.destroy(); server.close(resolve); }));
  return harness;
}

/**
 * Refuses every outbound socket connection except to an allowed harness port on loopback, until the test ends. Returns
 * `{ attempts, refused, allow(port) }`: `attempts` lists every `{ host, port }` a socket tried, `refused` the ones it refused.
 */
export function installConnectionGuard(t) {
  const original = net.Socket.prototype.connect;
  const allowed = new Set(), attempts = [], refused = [];
  net.Socket.prototype.connect = function guardedConnect(...args) {
    const target = connectTarget(args);
    attempts.push(target);
    if (target.host === LOOPBACK && allowed.has(target.port)) return original.apply(this, args);
    refused.push(target);
    throw new Error(`TEST connection guard refused ${target.host}:${target.port}`);
  };
  t.after(() => { net.Socket.prototype.connect = original; });
  return { attempts, refused, allow: (port) => allowed.add(port) };
}

function connectTarget(args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (first !== null && typeof first === 'object') return { host: first.host ?? 'localhost', port: Number(first.port) };
  return { host: typeof args[1] === 'string' ? args[1] : 'localhost', port: Number(first) };
}

/**
 * A TLS dependency pair for withAdmittedTlsConnection against `harness`. `resolveHost` answers `answers`, or calls `lookup` when
 * given; `connectTls` maps ADMITTED_ADDRESS to the harness, trusts its certificate, honours the signal and, when `gate` is given,
 * holds the connected socket until it resolves. Returns `{ dependencies, lookups, connects, sockets, secured }`: the hostnames
 * looked up, each connectTls input, each socket opened, and a promise that resolves when the first handshake completes.
 */
export function harnessTlsPair(harness, { answers = [ADMITTED_ADDRESS], lookup, gate } = {}) {
  const lookups = [], connects = [], sockets = [], handshake = deferred();
  const resolveHost = async (hostname) => {
    lookups.push(hostname);
    return lookup ? lookup(hostname) : answers;
  };
  const connectTls = async (input) => {
    connects.push(input);
    if (input.address !== ADMITTED_ADDRESS) throw new Error('TEST pair connects only the admitted test address');
    const socket = tls.connect({ host: LOOPBACK, port: harness.port, servername: input.hostname, ca: harness.ca, rejectUnauthorized: true });
    sockets.push(socket);
    await secureConnection(socket, gate ? undefined : input.signal);
    handshake.resolve();
    if (gate) await gate;
    return socket;
  };
  return { dependencies: { resolveHost, connectTls }, lookups, connects, sockets, secured: handshake.promise };
}

function secureConnection(socket, signal) {
  return new Promise((resolve, reject) => {
    const fail = (error) => { signal?.removeEventListener('abort', abort); socket.destroy(); reject(error); };
    const abort = () => fail(signal.reason);
    signal?.addEventListener('abort', abort, { once: true });
    socket.once('error', fail);
    socket.once('secureConnect', () => { signal?.removeEventListener('abort', abort); socket.off('error', fail); resolve(); });
  });
}
