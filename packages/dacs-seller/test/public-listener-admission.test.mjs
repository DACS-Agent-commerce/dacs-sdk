// Raw request admission on the composed host: what each listener mode refuses before any state is touched. Every request is real HTTP text
// over loopback, so the checks run on the bytes Node's parser delivers. A refusal must leave the agent uncalled, the wire journal files as they
// were and the store's rows as they were.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { connect as netConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { DACS_SELLER_HTTP_HEADER, DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS } from '@kynesyslabs/dacs/wire';
import { createSellerHttpHandler } from '../src/dacs/seller-http.mjs';
import { contextHostFixture } from './helpers/host-context-client.mjs';
import { LISTING_AUTHORITY, captureServers, distinctHeaders, proxyListener, rawExchange, requestText, tlsListener } from './helpers/listener-host.mjs';
import { NOW } from './helpers/protocol-fixture.mjs';
import { privateModule } from './helpers/private-module.mjs';
import { FIXTURE_ENDPOINT } from './helpers/wire-buyer.mjs';
import { createDelegatedSessionRoutes } from '../src/dacs/seller-delegated-sessions.mjs';
import { LISTING, world as routesWorld } from './helpers/wire-routes-world.mjs';
import { FIXTURE_PROFILE } from './helpers/wire-authority-fixture.mjs';

const MAX_BODY_BYTES = 64 * 1024;
const WINDOW_REQUESTS = 120;
const WINDOW_MS = 60_000;
const CONCURRENT_REQUESTS = 8;
const MAX_ENVELOPE_CHARS = 4096;
const MAX_HEADER_BYTES = 16 * 1024;
// The host mounts every route but the commit-on-signature one, which only a handler made with `commitOnSignature` serves.
const POST_ROUTES = Object.values(DACS_SELLER_HTTP_PATHS).filter((path) => path !== DACS_SELLER_HTTP_PATHS.commitmentSignature);
const JSON_HEADERS = [['content-type', 'application/json']];
const PAYMENTS = DACS_SELLER_HTTP_PATHS.payments;

// The host module with a counting view of the agent the handler and the wire context call.
const countingHost = await privateModule(new URL('../src/host.mjs', import.meta.url), ['setAgentObserver'], (source) => source
  .replace('const KIT_JOURNAL_LEASE_MS =', 'let observeAgent = (agent) => agent; function setAgentObserver(value) { const seen = new WeakMap(); observeAgent = (agent) => { if (!seen.has(agent)) seen.set(agent, value(agent)); return seen.get(agent); }; }\nconst KIT_JOURNAL_LEASE_MS =')
  .replace('now, agent, requireDelegation:', 'now, agent: observeAgent(agent), requireDelegation:')
  .replace('createSellerHttpHandler(agent,', 'createSellerHttpHandler(observeAgent(agent),'));
const agentCalls = { count: 0 };
countingHost.setAgentObserver((agent) => new Proxy(agent, { get: (target, key) => {
  const value = Reflect.get(target, key, target);
  return typeof value === 'function' ? (...args) => { agentCalls.count++; return value.apply(target, args); } : value;
} }));

/**
 * A started host in `mode` for a Listing at `publicEndpoint`. `send(text)` writes one raw request and answers `{ status, headers, body }`;
 * `state()` reads the agent call count, the wire journal's files and the store's rows; `requests` counts the requests Node handed the handler.
 */
async function admissionWorld(t, { mode = 'proxy', publicEndpoint = FIXTURE_ENDPOINT, hostChanges = {} } = {}) {
  const created = captureServers(t);
  const f = await contextHostFixture(t, { publicEndpoint, startHost: countingHost.startSellerHost });
  const certificates = await mkdtemp(join(tmpdir(), 'TEST-listener-admission-'));
  t.after(() => rm(certificates, { recursive: true, force: true }));
  const tls = mode === 'tls' ? tlsListener(certificates, { publicOrigin: publicEndpoint }) : { listener: proxyListener({ publicOrigin: publicEndpoint }), ca: undefined };
  const host = await f.start({ listener: tls.listener, ...hostChanges });
  const port = Number(new URL(host.url).port);
  const world = { f, host, port, ca: tls.ca, requests: 0 };
  created[0].server.on('request', () => { world.requests++; });
  world.buyer = await f.buyerFor(host, { ca: tls.ca });
  world.send = (text) => rawExchange({ port, text, ca: tls.ca });
  world.state = () => {
    const journal = join(f.dataDirectory, 'wire-journal');
    const db = new Database(join(f.dataDirectory, 'transport', 'transport.sqlite'), { readonly: true });
    try {
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(({ name }) => name).sort();
      return { agent: agentCalls.count, journal: readdirSync(journal).sort().map((name) => [name, statSync(join(journal, name)).size]),
        rows: Object.fromEntries(tables.map((name) => [name, db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get().n])) };
    } finally { db.close(); }
  };
  agentCalls.count = 0;
  world.before = world.state();
  return world;
}
const errorOf = (answer) => { try { return JSON.parse(answer.body).error; } catch { return undefined; } };

/** Sends `text`, then checks the answer's status (and error code when named) and that nothing was called or written. */
async function assertRefused(world, text, { status, error }, label) {
  const answer = await world.send(text);
  assert.equal(answer.status, status, `${label}: status (${answer.body})`);
  if (error !== undefined) assert.equal(errorOf(answer), error, `${label}: error`);
  assert.equal(answer.headers[DACS_SELLER_HTTP_HEADER], undefined, `${label}: the refusal is unsigned`);
  assert.deepEqual(world.state(), world.before, `${label}: the agent, the journal and the store are untouched`);
  return answer;
}
const post = (target, { headers = JSON_HEADERS, ...rest } = {}) => requestText({ target, headers, ...rest });
// A POST whose declared body is never sent: a handler that reads the body before it refuses would wait for it.
const unsentBody = (target, headers = JSON_HEADERS, host) => requestText({ target, headers: [...headers, ['content-length', String(MAX_BODY_BYTES + 1)]], ...(host === undefined ? {} : { host }) });

test('an unsigned request is refused before any effect in both modes', async (t) => {
  for (const mode of ['proxy', 'tls']) {
    const world = await admissionWorld(t, { mode });
    const answer = await assertRefused(world, post(PAYMENTS, { body: '{"jobId":"01J8N4YV7YVYQ4DB7M8T4C7W0A"}' }), { status: 401 }, `${mode}: no envelope`);
    assert.match(errorOf(answer), /^peer_/);
    await assertRefused(world, post(PAYMENTS, { headers: [...JSON_HEADERS, [DACS_SELLER_HTTP_HEADER, 'AAAA']], body: '{}' }), { status: 401 }, `${mode}: an envelope that is not one`);
  }
});

test('wrong, missing and duplicate Host answer 421 before the body or authentication, with a valid and an invalid signature alike', async (t) => {
  for (const mode of ['proxy', 'tls']) {
    const world = await admissionWorld(t, { mode });
    const signed = await world.buyer.signedChallenge();
    const invalid = `${signed.header.slice(0, -4)}AAAA`;
    for (const [signature, header] of [['valid', signed.header], ['invalid', invalid]]) {
      const peer = [...JSON_HEADERS, [DACS_SELLER_HTTP_HEADER, header]];
      const cases = {
        'another name': { host: 'other.example.invalid' },
        'the loopback address': { host: `127.0.0.1:${world.port}` },
        'the right name and a port': { host: `${LISTING_AUTHORITY}:8443` },
        'no Host (HTTP/1.0)': { host: null, version: 'HTTP/1.0' },
        'two Host lines': { host: null, headers: [...peer, ['Host', LISTING_AUTHORITY], ['Host', LISTING_AUTHORITY]] },
        'a forwarded host and another Host': { host: 'other.example.invalid', headers: [...peer, ['x-forwarded-host', LISTING_AUTHORITY]] },
      };
      for (const [label, { headers = peer, ...rest }] of Object.entries(cases)) {
        // A declared body over the limit is never sent: a host that read the body or answered 413 first would not answer 421.
        const text = requestText({ target: signed.path, headers: [...headers, ['content-length', String(MAX_BODY_BYTES + 1)]], ...rest });
        await assertRefused(world, text, { status: 421, error: 'host_not_served' }, `${mode}, ${signature} signature, ${label}`);
      }
    }
  }
});

test('an IP-literal or trailing-dot Host that differs from the Listing authority answers 421', async (t) => {
  const world = await admissionWorld(t);
  for (const host of ['seller.example.invalid.', '127.0.0.1', '[::1]', '192.0.2.1', 'SELLER.example.invalid.', `seller.example.invalid.:443`]) {
    await assertRefused(world, unsentBody(PAYMENTS, JSON_HEADERS, host), { status: 421, error: 'host_not_served' }, host);
  }
});

test('a Listing whose endpoint is an IP literal or ends in a dot is served under its exact matching Host', async (t) => {
  for (const [endpoint, authority, wrong] of [['https://192.0.2.10', '192.0.2.10', ['192.0.2.10.', '192.0.2.11']], ['https://seller.example.invalid.', 'seller.example.invalid.', ['seller.example.invalid']]]) {
    const world = await admissionWorld(t, { publicEndpoint: endpoint });
    const served = await world.send(requestText({ method: 'GET', target: '/nothing', host: authority }));
    assert.equal(served.status, 404, `${authority} is served`);
    for (const host of wrong) await assertRefused(world, requestText({ method: 'GET', target: '/nothing', host }), { status: 421, error: 'host_not_served' }, host);
  }
});

test('both default-port spellings are accepted when the origin names no port and other ports are refused', async (t) => {
  const bare = await admissionWorld(t);
  for (const host of [LISTING_AUTHORITY, `${LISTING_AUTHORITY}:443`, LISTING_AUTHORITY.toUpperCase()]) {
    assert.equal((await bare.send(requestText({ method: 'GET', target: '/nothing', host }))).status, 404, host);
  }
  for (const host of [`${LISTING_AUTHORITY}:80`, `${LISTING_AUTHORITY}:8443`, `${LISTING_AUTHORITY}:0443`, `${LISTING_AUTHORITY}:`, `${LISTING_AUTHORITY}:4430`]) {
    await assertRefused(bare, requestText({ method: 'GET', target: '/nothing', host }), { status: 421, error: 'host_not_served' }, host);
  }
  const ported = await admissionWorld(t, { publicEndpoint: 'https://seller.example.invalid:8443' });
  assert.equal((await ported.send(requestText({ method: 'GET', target: '/nothing', host: 'seller.example.invalid:8443' }))).status, 404);
  for (const host of [LISTING_AUTHORITY, `${LISTING_AUTHORITY}:443`]) {
    await assertRefused(ported, requestText({ method: 'GET', target: '/nothing', host }), { status: 421, error: 'host_not_served' }, host);
  }
});

test('X-Forwarded-Host, X-Forwarded-For, X-Forwarded-Proto and Forwarded never substitute for Host or authentication', async (t) => {
  const world = await admissionWorld(t);
  const forwarded = [['x-forwarded-host', LISTING_AUTHORITY], ['x-forwarded-for', '127.0.0.1'], ['x-forwarded-proto', 'https'], ['forwarded', `for=127.0.0.1;host=${LISTING_AUTHORITY};proto=https`]];
  await assertRefused(world, unsentBody(PAYMENTS, [...JSON_HEADERS, ...forwarded], 'other.example.invalid'), { status: 421, error: 'host_not_served' }, 'forwarded headers beside a wrong Host');
  await assertRefused(world, post(PAYMENTS, { headers: [...JSON_HEADERS, ...forwarded], body: '{}' }), { status: 401 }, 'forwarded headers beside the right Host and no signature');
});

test('kit sources read no forwarding header', () => {
  const scan = (directory) => readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? scan(path) : entry.name.endsWith('.mjs') ? [path] : [];
  });
  for (const path of scan(fileURLToPath(new URL('../src', import.meta.url)))) assert.doesNotMatch(readFileSync(path, 'utf8'), /['"`.[](?:x-)?forwarded(?:-[a-z]+)?['"`\]]/i, path);
});

test('raw route aliases (query, double slash, percent-encoding, trailing slash, absolute-form, case) answer 404 for every mounted route', async (t) => {
  const world = await admissionWorld(t);
  const aliases = (path) => [`${path}?x=1`, `${path}?`, `/${path}`, path.replace('/v1/', '/%76%31/'), `${path}%2F`, `${path}/`, `${path}/.`, `https://${LISTING_AUTHORITY}${path}`, path.toUpperCase(), path.replace('dacs', 'Dacs'), `${path}%00`];
  for (const path of POST_ROUTES) {
    for (const target of aliases(path)) await assertRefused(world, post(target, { body: '{}' }), { status: 404, error: 'not_found' }, target);
  }
});

test('GET, HEAD, PUT and OPTIONS on POST routes answer 405 and a lowercase method answers 400', async (t) => {
  const world = await admissionWorld(t);
  for (const path of POST_ROUTES) {
    for (const method of ['GET', 'HEAD', 'PUT', 'OPTIONS', 'DELETE', 'PATCH']) await assertRefused(world, requestText({ method, target: path }), { status: 405 }, `${method} ${path}`);
    const lowercase = await world.send(requestText({ method: 'post', target: path, headers: JSON_HEADERS, body: '{}' }));
    assert.equal(lowercase.status, 400, `post ${path}`);
    assert.equal(errorOf(lowercase), undefined, 'the parser answers, not the handler');
  }
  assert.equal(world.requests, POST_ROUTES.length * 6, 'only the requests the parser accepted reached the handler');
});

test('duplicate peer, content-type or content-encoding headers answer 400 duplicate_header before the body is read', async (t) => {
  const world = await admissionWorld(t);
  const signed = await world.buyer.signedChallenge();
  const peer = [DACS_SELLER_HTTP_HEADER, signed.header];
  const cases = {
    'two peer headers': [...JSON_HEADERS, peer, peer],
    'two peer headers of different values': [...JSON_HEADERS, peer, [DACS_SELLER_HTTP_HEADER, 'AAAA']],
    'two content types': [...JSON_HEADERS, ['content-type', 'application/json'], peer],
    'two content types of different values': [...JSON_HEADERS, ['content-type', 'text/plain'], peer],
    'two content encodings': [...JSON_HEADERS, ['content-encoding', 'identity'], ['content-encoding', 'identity'], peer],
  };
  for (const [label, headers] of Object.entries(cases)) await assertRefused(world, unsentBody(signed.path, headers), { status: 400, error: 'duplicate_header' }, label);
});

test('duplicate Content-Length and duplicate Transfer-Encoding get the parser\'s 400 with no handler call', async (t) => {
  const world = await admissionWorld(t);
  const before = world.requests;
  const cases = {
    'two equal Content-Length lines': [['content-length', '2'], ['content-length', '2']],
    'two different Content-Length lines': [['content-length', '2'], ['content-length', '3']],
    'two Transfer-Encoding lines': [['transfer-encoding', 'chunked'], ['transfer-encoding', 'chunked']],
  };
  for (const [label, headers] of Object.entries(cases)) {
    const answer = await world.send(requestText({ target: PAYMENTS, headers: [...JSON_HEADERS, ...headers], body: '{}' }));
    assert.equal(answer.status, 400, label);
    assert.equal(errorOf(answer), undefined, `${label}: the parser answers, not the handler`);
  }
  assert.equal(world.requests, before, 'no handler call');
  assert.deepEqual(world.state(), world.before);
});

test('unsupported content type and non-identity encoding answer 415', async (t) => {
  const world = await admissionWorld(t);
  for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'application/json5', 'application/jsonx']) {
    await assertRefused(world, unsentBody(PAYMENTS, [['content-type', type]]), { status: 415, error: 'json_required' }, type);
  }
  await assertRefused(world, unsentBody(PAYMENTS, []), { status: 415, error: 'json_required' }, 'no content type');
  for (const encoding of ['gzip', 'br', 'deflate']) {
    await assertRefused(world, unsentBody(PAYMENTS, [...JSON_HEADERS, ['content-encoding', encoding]]), { status: 415, error: 'encoded_body_unsupported' }, encoding);
  }
});

test('a declared body over 64 KiB answers 413 before reading', async (t) => {
  const world = await admissionWorld(t);
  await assertRefused(world, unsentBody(PAYMENTS), { status: 413, error: 'body_too_large' }, 'declared over the limit');
});

test('a chunked body over 64 KiB answers 413 with no journal file and no agent call', async (t) => {
  const world = await admissionWorld(t);
  const size = MAX_BODY_BYTES + 1;
  const body = `${size.toString(16)}\r\n${'a'.repeat(size)}\r\n0\r\n\r\n`;
  await assertRefused(world, requestText({ target: PAYMENTS, headers: [...JSON_HEADERS, ['transfer-encoding', 'chunked']], body }), { status: 413, error: 'body_too_large' }, 'chunked over the limit');
  assert.equal(world.state().journal.length, world.before.journal.length);
});

test('Content-Length with Transfer-Encoding is refused by the parser', async (t) => {
  const world = await admissionWorld(t);
  const before = world.requests;
  const answer = await world.send(requestText({ target: PAYMENTS, headers: [...JSON_HEADERS, ['transfer-encoding', 'chunked'], ['content-length', '2']], body: '2\r\n{}\r\n0\r\n\r\n' }));
  assert.equal(answer.status, 400);
  assert.equal(errorOf(answer), undefined);
  assert.equal(world.requests, before);
});

test('a body slower than the body deadline answers 408 (mock timers)', async (t) => {
  const world = await admissionWorld(t);
  const socket = netConnect({ host: '127.0.0.1', port: world.port });
  const chunks = [];
  socket.on('data', (chunk) => chunks.push(chunk));
  socket.on('error', () => {});
  await once(socket, 'connect');
  const requested = world.requests;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  socket.write(requestText({ target: PAYMENTS, headers: [...JSON_HEADERS, ['content-length', '100']], body: '' }) + '{"jobId"');
  while (world.requests === requested) await new Promise((resolve) => setImmediate(resolve));
  for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(5000);
  await once(socket, 'close');
  const answer = Buffer.concat(chunks).toString('utf8');
  assert.match(answer, /^HTTP\/1\.1 408 /);
  assert.match(answer, /"error":"body_timeout"/);
  assert.deepEqual(world.state(), world.before);
});

test('a 4,097-character envelope is peer_envelope_invalid 401, headers over 16 KiB answer 431, and a 4,096-character envelope passes the size check', async (t) => {
  const world = await admissionWorld(t);
  const send = (header) => world.send(post(PAYMENTS, { headers: [...JSON_HEADERS, [DACS_SELLER_HTTP_HEADER, header]], body: '{}' }));
  const tooLong = await send('A'.repeat(MAX_ENVELOPE_CHARS + 1));
  assert.equal(tooLong.status, 401);
  assert.equal(errorOf(tooLong), 'peer_envelope_invalid');
  const atLimit = await send('A'.repeat(MAX_ENVELOPE_CHARS));
  assert.equal(atLimit.status, 401);
  assert.notEqual(errorOf(atLimit), 'peer_envelope_invalid', 'the size check passed and the bytes were refused for what they are');
  const huge = await world.send(post(PAYMENTS, { headers: [...JSON_HEADERS, ['x-filler', 'a'.repeat(MAX_HEADER_BYTES + 1)]], body: '{}' }));
  assert.equal(huge.status, 431);
  assert.deepEqual(world.state(), world.before);
});

test('public requests use a fixed minute with a full allowance on reset', async (t) => {
  const clock = { now: NOW };
  t.mock.method(performance, 'now', () => clock.now);
  const world = await admissionWorld(t, { hostChanges: { now: () => NOW } });
  const health = () => world.send(requestText({ method: 'GET', target: '/health' }));
  for (let n = 1; n <= WINDOW_REQUESTS; n++) assert.equal((await health()).status, 200, `request ${n}`);
  const limited = await health();
  assert.equal(limited.status, 429);
  assert.equal(errorOf(limited), 'seller_rate_limited');
  clock.now += WINDOW_MS / WINDOW_REQUESTS;
  assert.equal((await health()).status, 429);
  clock.now += WINDOW_MS - WINDOW_MS / WINDOW_REQUESTS - 1;
  assert.equal((await health()).status, 429);
  clock.now += 1;
  for (let n = 0; n < WINDOW_REQUESTS; n++) assert.equal((await health()).status, 200);
  assert.equal((await health()).status, 429);
});

test('eight unfinished general requests hold their places until they close', async (t) => {
  const world = await admissionWorld(t);
  const held = [];
  for (let n = 0; n < CONCURRENT_REQUESTS; n++) {
    const socket = netConnect({ host: '127.0.0.1', port: world.port });
    socket.on('error', () => {});
    await once(socket, 'connect');
    const requested = world.requests;
    socket.write(requestText({ target: PAYMENTS, headers: [...JSON_HEADERS, ['content-length', '10']] }));
    while (world.requests === requested) await new Promise((resolve) => setImmediate(resolve));
    held.push(socket);
  }
  for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setImmediate(resolve));
  const answer = await world.send(requestText({ method: 'GET', target: '/health' }));
  const closed = held.map((socket) => once(socket, 'close'));
  for (const socket of held) socket.destroy();
  await Promise.all(closed);
  assert.equal(answer.status, 429);
  assert.equal(errorOf(answer), 'seller_rate_limited');
  let status = 429;
  for (let attempt = 0; attempt < 50 && status === 429; attempt++) {
    status = (await world.send(requestText({ method: 'GET', target: '/health' }))).status;
    if (status === 429) await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(status, 200);
});

test('early refusals spend the general window and release their places', async (t) => {
  const clock = { now: NOW };
  t.mock.method(performance, 'now', () => clock.now);
  const world = await admissionWorld(t, { hostChanges: { now: () => NOW } });
  const refusals = [
    requestText({ method: 'GET', target: PAYMENTS }),
    requestText({ method: 'GET', target: '/nothing', host: 'other.example.invalid' }),
    unsentBody(PAYMENTS, [['content-type', 'text/plain']]),
    unsentBody(PAYMENTS),
  ];
  const reasons = [[405, 'method_not_allowed'], [421, 'host_not_served'], [415, 'json_required'], [413, 'body_too_large']];
  for (let n = 0; n < WINDOW_REQUESTS; n++) {
    const index = n % refusals.length, answer = await world.send(refusals[index]);
    assert.deepEqual([answer.status, errorOf(answer)], reasons[index], `refusal ${n + 1}`);
  }
  const limited = await world.send(refusals[0]);
  assert.deepEqual([limited.status, errorOf(limited)], [429, 'seller_rate_limited']);
  clock.now += WINDOW_MS;
  const fresh = await world.send(refusals[0]);
  assert.deepEqual([fresh.status, errorOf(fresh)], reasons[0]);
  assert.equal((await world.send(requestText({ method: 'GET', target: '/health' }))).status, 200);
});

// Exercise admission alone. No request in these checks opens a wire envelope.
const admission = await privateModule(new URL('../src/dacs/seller-http.mjs', import.meta.url), [], (source) =>
  source.replace('const auth = wireAuthenticator(wire, agent);', 'const auth = {};'));

// `profile` is the seller's own; without it the handler follows the build.
function admissionRequests({ profile, ...options }) {
  const agent = { claim: 'seller', transportAgreementOf: assert.fail, retainsPaymentWork() {}, assertSettlementCredit() {} };
  const wire = { signer: { claim: agent.claim }, stopped: () => false, publicEndpoint: null, requireDelegation: Boolean(options.delegatedCommands), ...(profile && { binding: { profile } }) };
  const publicRoutes = { serves: (url) => url === '/health', answer: () => ({ status: 200, bytes: '{}' }) };
  const handler = admission.createSellerHttpHandler(agent, { wire, publicRoutes, maxRequestsPerWindow: 1, ...options });
  return async (url, body = '') => {
    const headers = { 'content-type': 'application/json' };
    const req = Object.assign(body instanceof PassThrough ? body : new PassThrough(), { url, method: body ? 'POST' : 'GET', headers, headersDistinct: distinctHeaders(headers), socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' } });
    const res = { writeHead(status) { this.statusCode = status; }, end() {}, once() {}, off() {} };
    if (req !== body) req.end(body);
    await handler(req, res);
    return res.statusCode;
  };
}

test('rate limiting leaves the refused message count of a two-sided seller unchanged', async () => {
  const refused = [];
  let now = NOW;
  const context = { path: DACS_SELLER_HTTP_PATHS.context, challengePath: DACS_SELLER_HTTP_PATHS.contextChallenge, challengeOnWire() {}, handleContext() {},
    messageLimit: { enter: () => assert.fail('invalid JSON reached the message limit'), refused: (address) => refused.push(address) } };
  const send = admissionRequests({ profile: FIXTURE_PROFILE, context, now: () => now });
  assert.equal(await send('/health'), 200);
  assert.equal(await send(context.path, '{'), 429);
  const replies = DACS_SELLER_SESSION_PATHS.replies;
  const reply = admissionRequests({ profile: FIXTURE_PROFILE, context, now: () => now, sessionRoutes: { handlers: { [replies]: () => assert.fail() } } });
  assert.equal(await reply('/health'), 200);
  assert.equal(await reply(replies, '{'), 429);
  assert.deepEqual(refused, []);
  now += WINDOW_MS;
  assert.equal(await send(context.path, '{'), 400);
  assert.deepEqual(refused, ['127.0.0.1']);
  assert.equal(await reply(replies, '{'), 400);
  assert.deepEqual(refused, ['127.0.0.1', '127.0.0.1']);
});

test('a two-sided identity enters the connection limit and an oversized message is counted once', async () => {
  const events = [], identity = DACS_SELLER_SESSION_PATHS.identity;
  const context = { path: DACS_SELLER_HTTP_PATHS.context, challengePath: DACS_SELLER_HTTP_PATHS.contextChallenge, challengeOnWire() {}, messageLimit: {
    enter({ connection, jobId, code }) { events.push({ connection, jobId, code }); return { answered: status => events.push(status) }; },
    refused(address) { events.push(['refused', address]); },
  } };
  const handler = ({ connection }) => {
    events.push(connection);
    return { status: 400, bodyBytes: '{}', proofHeader: 'test' };
  };
  const send = admissionRequests({ profile: FIXTURE_PROFILE, context, sessionRoutes: { handlers: { [identity]: handler } }, maxRequestsPerWindow: WINDOW_REQUESTS });
  const body = JSON.stringify({ scope: { jobId: 'job' }, buyerIdentityBundle: { sessionNonce: 'nonce' } });
  assert.equal(await send(identity, body), 400);
  assert.deepEqual(events, [{ connection: '127.0.0.1', jobId: 'job', code: 'nonce' }, '127.0.0.1', 400]);
  events.length = 0;
  assert.equal(await send(identity, body.padEnd(MAX_BODY_BYTES + 1)), 413);
  assert.deepEqual(events, [['refused', '127.0.0.1']]);
});

test('absent lookup uses shared admission and two-sided identity requires a message limit', async () => {
  for (const absent of [null, undefined]) {
    const identity = DACS_SELLER_SESSION_PATHS.identity;
    const context = { path: DACS_SELLER_HTTP_PATHS.context, challengePath: DACS_SELLER_HTTP_PATHS.contextChallenge, challengeOnWire() {}, messageLimit: absent };
    const sessionRoutes = { handlers: { [identity]: () => ({ status: 200, bodyBytes: '{}', proofHeader: 'test' }) }, jobOf: absent };
    assert.throws(() => admissionRequests({ profile: FIXTURE_PROFILE, context, sessionRoutes }), TypeError);
    const messageLimit = { enter: () => ({ answered() {} }), refused: assert.fail };
    const send = admissionRequests({ context: { ...context, messageLimit }, sessionRoutes });
    assert.equal(await send(identity, '{}'), 200);
    assert.equal(await send('/health'), 429);
    const begin = DACS_SELLER_SESSION_PATHS.begin;
    const start = admissionRequests({ context, sessionRoutes: { handlers: { [begin]: sessionRoutes.handlers[identity] }, jobOf: absent } });
    assert.equal(await start(begin, '{}'), 200);
    assert.equal(await start('/health'), 429);
  }
});

test('each handler admits a routed command for a live purchase beside a full general window', async (t) => {
  const fixture = await import('./helpers/delegated-custody-fixture.mjs');
  const { sellerCapabilityStore } = await import('../src/dacs/seller-delegated-capabilities.mjs');
  const { custody } = await fixture.custodyWorld(t);
  const { internals, sessions } = custody, { db, now } = internals;
  const jobId = fixture.jobOf(1), expiresAt = now() + WINDOW_MS, capability = 'b'.repeat(43);
  const digest = value => createHash('sha256').update(value).digest('hex');
  const capabilityStore = sellerCapabilityStore(internals);
  sessions.begin({ jobId, buyer: fixture.buyer.claim, listingPin: fixture.PIN, expiresAt });
  db.prepare('UPDATE seller_delegated_keys SET generation = 1 WHERE jobId = ?').run(jobId);
  db.prepare("INSERT INTO seller_delegated_capabilities VALUES (?, ?, ?, 1, ?, 'test', ?, X'00', X'00', X'00', ?, ?, '{}', 1)")
    .run(digest(capability), jobId, 'b', expiresAt, digest('agreement'), digest('delegation'), expiresAt);
  const commands = DACS_SELLER_SESSION_PATHS.commands;
  const body = JSON.stringify({ capability, scope: { jobId }, delegation: { payload: { jobId } }, body: { jobId, route: PAYMENTS } });
  let calls = 0;
  const delegatedCommands = { handlers: {}, command: () => { calls++; throw Object.assign(new Error('TEST'), { code: 'session_scope_refused' }); } };
  for (let start = 0; start < 2; start++) {
    const sessionRoutes = createDelegatedSessionRoutes({ listing: LISTING, internals, capabilityStore, now, maxStartsPerHour: 12 });
    const context = { path: DACS_SELLER_HTTP_PATHS.context, challengePath: DACS_SELLER_HTTP_PATHS.contextChallenge,
      challengeOnWire: assert.fail, messageLimit: { enter: assert.fail, refused: assert.fail } };
    const handler = () => admissionRequests({ now, sessionRoutes, context, delegatedCommands });
    const send = handler();
    assert.equal(calls, start);
    assert.equal(await send('/missing'), 404);
    assert.equal(await send('/health'), 429);
    assert.equal(await send(PAYMENTS, '{'), 429);
    assert.equal(await send(commands, body + '!'), 429);
    assert.equal(await send(commands, body), 403);
    assert.equal(calls, start + 1);
    for (const [url, text, status] of [[commands, body + '!', 400], [PAYMENTS, body, 403]]) {
      const fresh = handler();
      assert.equal(await fresh(url, text), status);
      assert.equal(await fresh('/health'), 429);
    }
    for (const text of [JSON.stringify({ claim: fixture.buyer.claim, jobId }) + '!', JSON.stringify({ capability }) + '!']) {
      const direct = admissionRequests({ now, sessionRoutes, context });
      assert.equal(await direct(PAYMENTS, text), 400);
      assert.equal(await direct('/health'), 429);
    }
  }
});

test('unfinished lookup bodies leave general places free', async () => {
  const commands = DACS_SELLER_SESSION_PATHS.commands;
  const send = admissionRequests({ sessionRoutes: { handlers: {}, jobOf: () => null },
    delegatedCommands: { command: null, handlers: {} }, maxRequestsPerWindow: WINDOW_REQUESTS });
  const bodies = Array.from({ length: 16 }, () => new PassThrough());
  const pending = bodies.map(body => send(commands, body));
  assert.equal(await send('/health'), 200);
  for (const [index, body] of bodies.entries()) {
    body.end('{}');
    assert.equal(await pending[index], 403);
  }
});

test('a signed request through proxy mode with the right Host reaches the wire check', async (t) => {
  const world = await admissionWorld(t);
  const answer = await world.buyer.challenge();
  assert.equal(answer.status, 200, answer.text);
  assert.equal(answer.signed, true);
  assert.match(answer.body.sessionNonce, /^[A-Za-z0-9_-]{22,86}$/);
});

test('a request from a non-loopback socket is refused in proxy mode and reaches the Host check in tls mode', async (t) => {
  const w = await routesWorld(t);
  const answerFor = async (listener) => {
    const handler = createSellerHttpHandler(w.agent, { wire: w.handle.wire, commitOnSignature: true, listener });
    const headers = { host: 'other.example.invalid', 'content-type': 'application/json' };
    const req = Object.assign(new PassThrough(), { url: PAYMENTS, method: 'POST', headers, headersDistinct: distinctHeaders(headers), socket: { remoteAddress: '203.0.113.9', localAddress: '10.0.0.5' } });
    const res = { destroyed: false, writableEnded: false, headersSent: false, writeHead(status) { this.status = status; }, end(body) { this.text = body; this.writableEnded = true; } };
    await handler(req, res);
    return { status: res.status, error: JSON.parse(res.text).error };
  };
  assert.deepEqual(await answerFor({ mode: 'proxy', expectedHost: LISTING_AUTHORITY }), { status: 403, error: 'loopback_only' });
  assert.deepEqual(await answerFor({ mode: 'tls', expectedHost: LISTING_AUTHORITY }), { status: 421, error: 'host_not_served' });
});

test('the host has bootstrap scopes for each served request and detached payment', async () => {
  const { SELLER_HTTP_MAX_SCOPES } = await import('../src/dacs/seller-http.mjs');
  const { DEFAULT_SELLER_MAX_JOBS } = await import('../src/dacs/seller-capacity-defaults.mjs');
  const { SELLER_BACKGROUND_PAYMENTS_MAX } = await import('../src/dacs/seller-payment-dispatch.mjs');
  assert.ok(SELLER_HTTP_MAX_SCOPES >= 8 + 8 + 14 + (3 + 2) * DEFAULT_SELLER_MAX_JOBS + SELLER_BACKGROUND_PAYMENTS_MAX);
});

test('lookup header and read refusals draw once from the general allowance', async (t) => {
  const { beginWorld, BOOTSTRAP_PATH, IDENTITY_PATH } = await import('./helpers/delegated-session-routes-world.mjs');
  const commands = '/dacs/v1/sessions/commands';
  let makeHandler;
  const w = await beginWorld(t, { handlerOptions: (agent, options) => {
    makeHandler = () => createSellerHttpHandler(agent, { ...options, listener: undefined,
      now: () => 0, bodyTimeoutMs: 1, maxRequestsPerWindow: 2 });
    return options;
  } });
  await w.start();
  const post = async (handler, url, fields = {}, action) => {
    const headers = { 'content-type': 'application/json', ...fields };
    const req = Object.assign(new PassThrough(), { url, method: 'POST', headers, headersDistinct: distinctHeaders(headers),
      socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' } });
    const res = { writeHead(status) { this.status = status; }, end(text) { this.error = JSON.parse(text).error; } };
    const pending = handler(req, res);
    action?.(req);
    await pending;
    return [res.status, res.error];
  };
  for (const path of [commands, BOOTSTRAP_PATH, IDENTITY_PATH]) {
    const cases = [
      [{ 'x-dacs-seller-resume': '!' }, 401, 'explicit_resume_invalid'],
      [{ 'content-length': '65537' }, 413, 'body_too_large'],
      [{}, 413, 'body_too_large', (req) => req.end(Buffer.alloc(65537))],
      [{}, 408, 'body_interrupted', (req) => req.emit('aborted')],
      [{}, 408, 'body_timeout'],
    ];
    if (path === commands) cases.push(
      [{ 'x-dacs-seller-resume': 'AQ' }, 409, 'explicit_resume_mismatch'],
      [{ 'x-dacs-explicit-resume-scope': '!' }, 400, 'bad_request'],
      [{ 'x-dacs-replay-only': '0' }, 400, 'bad_request']);
    for (const [headers, status, code, action] of cases) {
      const handler = makeHandler();
      assert.deepEqual(await post(handler, path, headers, action), [status, code], path);
      assert.deepEqual(await post(handler, '/unknown'), [404, 'not_found']);
      assert.deepEqual(await post(handler, '/unknown'), [429, 'seller_rate_limited'], path + ' ' + code);
    }
  }
});

test('host request windows follow elapsed time across wall clock changes', async (t) => {
  const { beginWorld } = await import('./helpers/delegated-session-routes-world.mjs');
  const w = await beginWorld(t, { handlerOptions: (agent, options) => ({ ...options, maxRequestsPerWindow: 1 }) });
  // A whole number, so that adding a window gives exactly a window.
  let elapsed = Math.ceil(performance.now());
  t.mock.method(performance, 'now', () => elapsed);
  await w.start();
  const status = async () => (await w.post({}, { path: '/unknown' })).status;
  assert.equal(await status(), 404);
  w.clock.time += 3_600_000;
  assert.equal(await status(), 429);
  w.clock.time -= 7_200_000;
  assert.equal(await status(), 429);
  elapsed += 60_000;
  assert.equal(await status(), 404);
});
