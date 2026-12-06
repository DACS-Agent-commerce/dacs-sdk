// Unshipped HTTPS harness for the Directory hint: a loopback HTTPS server whose test-time certificate names the Directory's
// test host, which records every request it receives and answers through the test's `respond`. The TLS dependency pair from
// doctor-running-world.mjs maps the admitted public test address to it.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setKitOperationGuardForTest } from '../../src/kit-operation-guard.mjs';
import { LOOPBACK, harnessTlsPair, servedCertificate } from './doctor-running-world.mjs';

const OPENSSL = '/usr/bin/openssl';
const OPENSSL_TIMEOUT_MS = 15_000;
const KEY_ARGUMENTS = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes'];

function openssl(directory, ...args) {
  const made = spawnSync(OPENSSL, args, { cwd: directory, encoding: 'utf8', timeout: OPENSSL_TIMEOUT_MS });
  if (made.error || made.status !== 0) throw new Error('TEST certificate generation failed');
}

/**
 * A test certificate authority made with openssl in a private temporary directory. Returns `{ ca, caFile, issue({ host }), close() }`:
 * `ca` is the authority's certificate (PEM text), `caFile` its path (for a client that trusts it through a file), `issue` makes a
 * one-day certificate naming `host` and LOOPBACK, signed by the authority, as `{ cert, key }` PEM text, and `close()` removes the
 * directory. A server serving an issued certificate is trusted by a client that trusts only `ca`.
 */
export function createTestCertificateAuthority() {
  const directory = mkdtempSync(join(tmpdir(), 'dacs-test-authority-'));
  try {
    openssl(directory, 'req', '-x509', ...KEY_ARGUMENTS, '-days', '1', '-subj', '/CN=TEST certificate authority', '-addext', 'basicConstraints=critical,CA:TRUE',
      '-addext', 'keyUsage=critical,keyCertSign', '-keyout', 'authority-key.pem', '-out', 'authority.pem');
  } catch (error) { rmSync(directory, { recursive: true, force: true }); throw error; }
  let issued = 0;
  return {
    ca: readFileSync(join(directory, 'authority.pem'), 'utf8'),
    caFile: join(directory, 'authority.pem'),
    issue({ host }) {
      const name = `leaf-${issued += 1}`;
      writeFileSync(join(directory, `${name}.ext`), `subjectAltName=DNS:${host},IP:${LOOPBACK}\nbasicConstraints=CA:FALSE\n`);
      openssl(directory, 'req', '-new', ...KEY_ARGUMENTS, '-subj', `/CN=${host}`, '-keyout', `${name}-key.pem`, '-out', `${name}.csr`);
      openssl(directory, 'x509', '-req', '-in', `${name}.csr`, '-CA', 'authority.pem', '-CAkey', 'authority-key.pem', '-CAcreateserial', '-days', '1',
        '-extfile', `${name}.ext`, '-out', `${name}.pem`);
      return { cert: readFileSync(join(directory, `${name}.pem`), 'utf8'), key: readFileSync(join(directory, `${name}-key.pem`), 'utf8') };
    },
    close() { rmSync(directory, { recursive: true, force: true }); },
  };
}

/**
 * The `{ dependencies, lookups, connects, sockets, secured }` TLS pair (doctor-running-world.mjs's harnessTlsPair) that maps one
 * public test address to `harness` and trusts `harness.ca`; `options` are `{ answers, lookup, gate }`.
 */
export const createHarnessTlsDependencies = (harness, options) => harnessTlsPair(harness, options);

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
 * Starts the harness and closes it, with every socket, after the test. `respond(request, response, record)` answers each request
 * once its body has arrived (by default 200 `{"ok":true}`); `record` is the request as received. Returns `{ port, ca, requests,
 * connections }`: `requests` lists `{ method, url, rawHeaders, body }` in arrival order (the body a Buffer), and `connections`
 * counts accepted TCP connections.
 */
export async function startHttpsHarness(t, { respond = (request, response) => answerJson(response, 200, { ok: true }) } = {}) {
  const { cert, key } = servedCertificate(t, { host: DIRECTORY_HOST });
  const harness = { ca: cert, requests: [], connections: 0 };
  const sockets = new Set();
  const server = https.createServer({ cert, key }, (request, response) => {
    const record = { method: request.method, url: request.url, rawHeaders: request.rawHeaders, body: null };
    harness.requests.push(record);
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => { record.body = Buffer.concat(chunks); respond(request, response, record); });
  });
  server.on('connection', (socket) => {
    harness.connections += 1;
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
  });
  server.on('tlsClientError', () => {});
  await new Promise((resolve) => server.listen(0, LOOPBACK, resolve));
  harness.port = server.address().port;
  t.after(() => new Promise((resolve) => { for (const socket of sockets) socket.destroy(); server.close(resolve); }));
  return harness;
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
  t.after(() => setKitOperationGuardForTest('testnet-tp1'));
  const pair = harnessTlsPair(harness);
  const { connectTls } = pair.dependencies;
  pair.dependencies = { ...pair.dependencies, connectTls: async (input) => { const socket = await connectTls(input); setKitOperationGuardForTest('off'); return socket; } };
  return pair;
}

/** The request's header names as sent, lower-cased and sorted. */
export const headerNames = (record) => record.rawHeaders.filter((_, index) => index % 2 === 0).map((name) => name.toLowerCase()).sort();

/** The value of header `name` as sent. */
export const headerValue = (record, name) => record.rawHeaders[record.rawHeaders.findIndex((entry, index) => index % 2 === 0 && entry.toLowerCase() === name) + 1];
