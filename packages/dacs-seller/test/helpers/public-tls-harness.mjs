// Unshipped HTTPS harness for the Directory hint: a loopback HTTPS server whose test-time certificate names the Directory's
// test host, which records every request it receives and answers through the test's `respond`. The TLS dependency pair from
// doctor-running-world.mjs maps the admitted public test address to it.
import { spawnSync } from 'node:child_process';
import { X509Certificate, createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// A namespace import: the shipped guard module has no test setter, and only reHoldingPair calls it, so a run with no guard fixture can still load this module.
import * as kitGuard from '../../src/kit-operation-guard.mjs';
import { LOOPBACK, harnessTlsPair } from './doctor-running-world.mjs';

const OPENSSL = '/usr/bin/openssl';
const OPENSSL_TIMEOUT_MS = 15_000;
const KEY_ARGUMENTS = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes'];

function openssl(directory, ...args) {
  const made = spawnSync(OPENSSL, args, { cwd: directory, encoding: 'utf8', timeout: OPENSSL_TIMEOUT_MS });
  if (made.error || made.status !== 0) throw new Error('TEST certificate generation failed');
}

/**
 * A test certificate authority made with openssl in a private temporary directory. Returns `{ caPem, caFile, issue(hostname), close() }`:
 * `caPem` is the authority's certificate (PEM text), `caFile` its path (for a client that trusts it through a file), `issue` makes a
 * one-day certificate naming `hostname` and LOOPBACK, signed by the authority, as `{ hostname, certPem, keyPem, sha256 }` (PEM text,
 * and the hex SHA-256 of the certificate's DER), and `close()` removes the directory. A server serving an issued certificate is
 * trusted by a client that trusts only `caPem`.
 */
export function createTestCertificateAuthority() {
  const directory = mkdtempSync(join(tmpdir(), 'dacs-test-authority-'));
  try {
    openssl(directory, 'req', '-x509', ...KEY_ARGUMENTS, '-days', '1', '-subj', '/CN=TEST certificate authority', '-addext', 'basicConstraints=critical,CA:TRUE',
      '-addext', 'keyUsage=critical,keyCertSign', '-keyout', 'authority-key.pem', '-out', 'authority.pem');
  } catch (error) { rmSync(directory, { recursive: true, force: true }); throw error; }
  let issued = 0;
  return {
    caPem: readFileSync(join(directory, 'authority.pem'), 'utf8'),
    caFile: join(directory, 'authority.pem'),
    issue(hostname) {
      const name = `leaf-${issued += 1}`;
      writeFileSync(join(directory, `${name}.ext`), `subjectAltName=DNS:${hostname},IP:${LOOPBACK}\nbasicConstraints=CA:FALSE\n`);
      openssl(directory, 'req', '-new', ...KEY_ARGUMENTS, '-subj', `/CN=${hostname}`, '-keyout', `${name}-key.pem`, '-out', `${name}.csr`);
      openssl(directory, 'x509', '-req', '-in', `${name}.csr`, '-CA', 'authority.pem', '-CAkey', 'authority-key.pem', '-CAcreateserial', '-days', '1',
        '-extfile', `${name}.ext`, '-out', `${name}.pem`);
      const certPem = readFileSync(join(directory, `${name}.pem`), 'utf8');
      return { hostname, certPem, keyPem: readFileSync(join(directory, `${name}-key.pem`), 'utf8'),
        sha256: createHash('sha256').update(new X509Certificate(certPem).raw).digest('hex') };
    },
    close() { rmSync(directory, { recursive: true, force: true }); },
  };
}

/**
 * The TLS dependency pair for withAdmittedTlsConnection against `harness` (startHttpsHarness's result): `resolveHost` and
 * `connectTls` at the top level, `dependencies` (the same pair), and the pair's records `{ lookups, connects, sockets, secured }`
 * (doctor-running-world.mjs's harnessTlsPair): the hostnames looked up, each connectTls input, each socket opened, and a promise
 * that resolves when the first handshake completes. `options` are `{ answers, lookup, gate }`. One public test address maps to the
 * harness, whose certificate authority the pair trusts.
 */
export function createHarnessTlsDependencies(harness, options) {
  const pair = harnessTlsPair(harness, options);
  return { ...pair, ...pair.dependencies };
}

/** The Directory's test host, named by the harness certificate. */
export const DIRECTORY_HOST = 'directory.example.test';
/** The Directory's test origin, on the default https port. */
export const DIRECTORY_ORIGIN = `https://${DIRECTORY_HOST}`;
/** The Directory's exact "already registered" answer and its pinned registration rules (test/fixtures). */
export const DIRECTORY_ANSWERS = JSON.parse(readFileSync(new URL('../fixtures/directory-register-answers.json', import.meta.url), 'utf8'));

/** Writes `value` as a JSON answer with `status`. */
export function answerJson(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(value));
}

/**
 * Starts a loopback HTTPS server whose certificate, issued by `ca` (a createTestCertificateAuthority result; a new one when omitted)
 * names `hostname` (the Directory's test host by default). `respond(request, response, record)` answers each request once its body
 * has arrived (by default 200 `{"ok":true}`); `record` is the request as received. Called as `startHttpsHarness({ hostname, ca,
 * respond })`, or as `startHttpsHarness(t, { hostname, ca, respond })` with a test context whose `after` closes it when the test ends.
 * Resolves `{ origin, hostname, address, port, ca, requests(), connections, close() }`: the origin on the default https port, the
 * server's listening address, the PEM of the authority the server's certificate chains to, the requests received as `{ method, url,
 * rawHeaders, body }` in arrival order (the body a Buffer), the accepted TCP connections so far, and the close that ends every socket
 * and the server (and the authority, when the harness made it).
 */
export async function startHttpsHarness(first = {}, second = {}) {
  const context = typeof first?.after === 'function' ? first : null;
  const { hostname = DIRECTORY_HOST, ca = null, respond = (request, response) => answerJson(response, 200, { ok: true }) } = context === null ? first : second;
  const authority = ca ?? createTestCertificateAuthority();
  const { certPem, keyPem } = authority.issue(hostname);
  const records = [], sockets = new Set();
  let connections = 0;
  const server = https.createServer({ cert: certPem, key: keyPem }, (request, response) => {
    const record = { method: request.method, url: request.url, rawHeaders: request.rawHeaders, body: null };
    records.push(record);
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => { record.body = Buffer.concat(chunks); respond(request, response, record); });
  });
  server.on('connection', (socket) => {
    connections += 1;
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
  });
  server.on('tlsClientError', () => {});
  await new Promise((resolve) => server.listen(0, LOOPBACK, resolve));
  const address = server.address();
  let closed = null;
  const close = () => closed ??= new Promise((resolve) => {
    for (const socket of sockets) socket.destroy();
    server.close(() => { if (ca === null) authority.close(); resolve(); });
  });
  context?.after(close);
  return { origin: `https://${hostname}`, hostname, address, port: address.port, ca: authority.caPem, requests: () => [...records],
    get connections() { return connections; }, close };
}

/**
 * Counts, on each socket `pair` hands out from now on, the writes whose bytes start a POST request line: returns `{ count,
 * sockets }`, `sockets` listing the socket of each such write. The socket's own `write` is wrapped, as the request calls it.
 */
export function countPostWrites(pair) {
  const posts = { count: 0, sockets: [] };
  const { connectTls } = pair.dependencies;
  pair.dependencies = { ...pair.dependencies, connectTls: async (input) => {
    const socket = await connectTls(input);
    const write = socket.write;
    socket.write = function countedWrite(chunk, ...rest) {
      if (Buffer.from(chunk ?? '').toString('latin1').startsWith('POST ')) { posts.count += 1; posts.sockets.push(this); }
      return Reflect.apply(write, this, [chunk, ...rest]);
    };
    return socket;
  } };
  return posts;
}

/**
 * A harness pair (doctor-running-world.mjs) whose `connectTls` turns the fixture guard off after the handshake, before the socket
 * is handed out: a re-hold during the TLS await. The guard admits again when the test ends.
 */
export function reHoldingPair(t, harness) {
  t.after(() => kitGuard.setKitOperationGuardForTest('testnet-tp1'));
  const pair = harnessTlsPair(harness);
  const { connectTls } = pair.dependencies;
  pair.dependencies = { ...pair.dependencies, connectTls: async (input) => { const socket = await connectTls(input); kitGuard.setKitOperationGuardForTest('off'); return socket; } };
  return pair;
}

/** The request's header names as sent, lower-cased and sorted. */
export const headerNames = (record) => record.rawHeaders.filter((_, index) => index % 2 === 0).map((name) => name.toLowerCase()).sort();

/** The value of header `name` as sent. */
export const headerValue = (record, name) => record.rawHeaders[record.rawHeaders.findIndex((entry, index) => index % 2 === 0 && entry.toLowerCase() === name) + 1];
