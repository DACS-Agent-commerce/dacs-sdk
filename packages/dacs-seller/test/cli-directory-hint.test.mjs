// The Directory hint's one bounded POST, called directly: the real admitted connection helper and the real https request over
// a loopback HTTPS harness, with only the TLS dependency pair substituted (doctor-running-world.mjs) so the Directory's test host
// reaches the harness. The routing hook is registered first, before any kit module loads.
import { limitedHintUrl, wrapTlsHelper } from './helpers/directory-hint-routing.mjs';
import { installedGuardUrl } from './helpers/cli-fixture-loader.mjs';
import { installedSellerFile } from './helpers/installed-consumer.mjs';
import { heldNodeOptions } from './helpers/kit-guard-fixture-register.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import dns from 'node:dns';
import { X509Certificate, createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { ADMITTED_ADDRESS, deferred, flush, harnessTlsPair, installConnectionGuard, watch } from './helpers/doctor-running-world.mjs';
import { DIRECTORY_ANSWERS, DIRECTORY_HOST, DIRECTORY_ORIGIN, answerJson, countPostWrites, createHarnessTlsDependencies, createTestCertificateAuthority, headerNames,
  headerValue, reHoldingPair, startHttpsHarness } from './helpers/public-tls-harness.mjs';

const { postDirectoryHint } = await import('../src/cli/directory-hint.mjs');
const { KitOperationGuardError, setKitOperationGuardForTest } = await import('../src/kit-operation-guard.mjs');

const CLAIM = `did:demos:agent:${'a1'.repeat(32)}`;
const ANCHOR = `stor-${'b2'.repeat(20)}`;
const HINT = Object.freeze({ primaryClaim: CLAIM, displayName: 'TEST seller', listingAnchors: [ANCHOR] });
const MAX_BYTES = 16_384;
const RULES = DIRECTORY_ANSWERS.registration;
const INSTALLED_RUN_TIMEOUT_MS = 60_000;

const refusal = (promise) => promise.then(() => assert.fail('expected a refusal'), (error) => error);
const post = (pair, hint = HINT, directoryOrigin = DIRECTORY_ORIGIN) => postDirectoryHint({ directoryOrigin, hint }, pair.dependencies);
// A pair that records lookups and connections and never reaches a server.
const unreachablePair = (options) => harnessTlsPair({ port: 1, ca: '' }, options);

function assertHintFailure(error, cause, fields = {}, label = cause) {
  assert.deepEqual({ code: error?.code, cause: error?.cause }, { code: 'directory_hint_failed', cause }, label);
  for (const [name, value] of Object.entries(fields)) assert.equal(error[name], value, `${label}: ${name}`);
}

/** A harness answering each request with the next of `answers` (`(response, record) => void`), and a pair routed to it. */
async function servedHarness(t, answers = [(response) => answerJson(response, 200, { ok: true })]) {
  const queue = [...answers];
  const harness = await startHttpsHarness(t, { respond: (request, response, record) => queue.shift()(response, record) });
  return { harness, pair: harnessTlsPair(harness) };
}

test("the harness receives POST /api/dacs/register with exactly the fixed headers, a Host equal to the origin's host with no default port, and the JSON body, and no cookie or credential", async (t) => {
  for (const [origin, host] of [[DIRECTORY_ORIGIN, DIRECTORY_HOST], [`${DIRECTORY_ORIGIN}:8443`, `${DIRECTORY_HOST}:8443`]]) {
    const { harness, pair } = await servedHarness(t);
    const extras = { cookie: 'TEST-cookie', authorization: 'TEST-credential', headers: { cookie: 'TEST-cookie' } };
    assert.deepEqual(await post(pair, { ...HINT, ...extras }, origin), { outcome: 'registered', status: 200 });
    assert.equal(harness.requests().length, 1);
    const [request] = harness.requests();
    assert.deepEqual({ method: request.method, url: request.url }, { method: 'POST', url: '/api/dacs/register' });
    assert.deepEqual(headerNames(request), ['accept', 'connection', 'content-length', 'content-type', 'host'], "only the fixed headers and Node's connection header");
    assert.deepEqual({ host: headerValue(request, 'host'), type: headerValue(request, 'content-type'), accept: headerValue(request, 'accept'),
      length: headerValue(request, 'content-length'), connection: headerValue(request, 'connection') },
    { host, type: 'application/json', accept: 'application/json', length: String(request.body.byteLength), connection: 'close' });
    assert.equal(request.body.toString('utf8'), JSON.stringify(HINT), 'the body is the three members, rebuilt');
  }
});

test('the TLS harness helpers give the authority, the leaf, the server and the dependency pair their documented shapes, and the server needs no test context', async () => {
  const authority = createTestCertificateAuthority();
  let harness = null;
  try {
    assert.match(authority.caPem, /^-----BEGIN CERTIFICATE-----/);
    const leaf = authority.issue('leaf.example.test');
    assert.deepEqual({ hostname: leaf.hostname, keys: Object.keys(leaf).sort() }, { hostname: 'leaf.example.test', keys: ['certPem', 'hostname', 'keyPem', 'sha256'] });
    const certificate = new X509Certificate(leaf.certPem);
    assert.equal(certificate.checkHost('leaf.example.test'), 'leaf.example.test', 'issue(hostname) names that hostname');
    assert.equal(certificate.checkIssued(new X509Certificate(authority.caPem)), true, 'the authority signed it');
    assert.equal(leaf.sha256, createHash('sha256').update(certificate.raw).digest('hex'));
    assert.match(leaf.keyPem, /PRIVATE KEY-----/);

    harness = await startHttpsHarness({ hostname: 'served.example.test', ca: authority, respond: (request, response) => answerJson(response, 200, { ok: true }) });
    assert.deepEqual({ origin: harness.origin, ca: harness.ca, port: harness.address.port }, { origin: 'https://served.example.test', ca: authority.caPem, port: harness.port });
    const pair = createHarnessTlsDependencies(harness);
    assert.deepEqual([typeof pair.resolveHost, typeof pair.connectTls], ['function', 'function'], 'the pair is at the top level');
    assert.deepEqual(await postDirectoryHint({ directoryOrigin: harness.origin, hint: HINT }, pair), { outcome: 'registered', status: 200 });
    assert.deepEqual({ lookups: pair.lookups, requests: harness.requests().length, connections: harness.connections }, { lookups: ['served.example.test'], requests: 1, connections: 1 });
  } finally {
    await harness?.close();
    authority.close();
  }
});

test('the hint refuses private, loopback and mixed DNS answers before connecting, and a TLS failure is its own cause', async (t) => {
  for (const answers of [['10.0.0.1'], ['127.0.0.1'], [ADMITTED_ADDRESS, '10.0.0.1']]) {
    const pair = unreachablePair({ answers });
    assertHintFailure(await refusal(post(pair)), 'public-tls-address-unsafe');
    assert.equal(pair.connects.length, 0, `${answers}: no connection`);
  }
  const { harness, pair } = await servedHarness(t);
  const wrongName = await refusal(post(pair, HINT, 'https://other.example.test'));
  assertHintFailure(wrongName, 'tls', { tlsCode: 'ERR_TLS_CERT_ALTNAME_INVALID' });
  assert.equal(harness.requests().length, 0, 'nothing is posted over a refused certificate');
  const reset = Object.assign(new Error('TEST reset'), { code: 'ECONNRESET' });
  const resetPair = { dependencies: { resolveHost: async () => [ADMITTED_ADDRESS], connectTls: async () => { throw reset; } } };
  const failed = await refusal(post(resetPair));
  assertHintFailure(failed, 'connection');
  assert.equal(Object.hasOwn(failed, 'tlsCode'), false);
});

test('a first registration (200) and an already-registered 403 count as done; another 403, a 507 or a malformed body is directory_hint_failed with its cause', async (t) => {
  const { alreadyRegistered } = DIRECTORY_ANSWERS;
  const { pair } = await servedHarness(t, [
    (response) => answerJson(response, 200, { ok: true, agent: 'TEST-extra-member' }),
    (response) => answerJson(response, alreadyRegistered.status, alreadyRegistered.body),
    (response) => answerJson(response, 403, { error: `${alreadyRegistered.body.error}.` }),
    (response) => answerJson(response, 403, { error: 'forbidden' }),
    (response) => answerJson(response, 507, { error: 'the Directory is full' }),
    (response) => { response.writeHead(200, { 'content-type': 'application/json' }); response.end('{"ok":tru'); },
    (response) => answerJson(response, 200, { ok: 'true' }),
    (response) => answerJson(response, 200, [true]),
  ]);
  assert.deepEqual(await post(pair), { outcome: 'registered', status: 200 });
  assert.deepEqual(await post(pair), { outcome: 'already-registered', status: 403 });
  assertHintFailure(await refusal(post(pair)), 'status', { status: 403 });
  assertHintFailure(await refusal(post(pair)), 'status', { status: 403 });
  assertHintFailure(await refusal(post(pair)), 'status', { status: 507 });
  assertHintFailure(await refusal(post(pair)), 'response-not-json');
  assertHintFailure(await refusal(post(pair)), 'response-shape', { status: 200 });
  assertHintFailure(await refusal(post(pair)), 'response-shape', { status: 200 });
});

test('the real POST reaches the harness over the admitted socket with one lookup and one connection; the socket stays open until the response body completes and is destroyed after it', async (t) => {
  const release = deferred(), started = deferred();
  const { harness, pair } = await servedHarness(t, [(response) => {
    response.writeHead(200, { 'content-type': 'application/json', 'content-length': '11' });
    response.write('{"ok":');
    started.resolve();
    release.promise.then(() => response.end('true}'));
  }]);
  const posts = countPostWrites(pair);
  const request = https.request, made = [];
  https.request = (...args) => {
    const sent = Reflect.apply(request, https, args);
    made.push({ options: args[0], sent });
    return sent;
  };
  t.after(() => { https.request = request; });
  const run = post(pair);
  const state = watch(run);
  await started.promise;
  for (let turn = 0; turn < 5; turn += 1) await flush();
  assert.equal(state.settled, false, 'the hint waits for the whole body');
  assert.equal(pair.sockets[0].destroyed, false, 'the socket stays open while the body is incomplete');
  release.resolve();
  assert.deepEqual(await run, { outcome: 'registered', status: 200 });
  assert.equal(pair.sockets[0].destroyed, true, 'the socket is destroyed after the body');
  assert.deepEqual({ lookups: pair.lookups, connects: pair.connects.length, connections: harness.connections, requests: harness.requests().length },
    { lookups: [DIRECTORY_HOST], connects: 1, connections: 1, requests: 1 });
  assert.deepEqual({ count: posts.count, admitted: posts.sockets[0] === pair.sockets[0] }, { count: 1, admitted: true }, 'the one POST is written on the admitted socket');
  // Node ignores createConnection for a request with an agent (agent: false included), so the request names none and hands out the admitted socket.
  assert.equal(made.length, 1);
  assert.deepEqual({ agentOption: made[0].options.agent, agent: made[0].sent.agent, connection: typeof made[0].options.createConnection },
    { agentOption: undefined, agent: undefined, connection: 'function' });
  assert.equal(made[0].options.createConnection(), pair.sockets[0], 'createConnection returns the admitted socket');
});

test("the request never opens its own connection: no lookup or connection besides the test pair's one admitted connection", async (t) => {
  const { harness, pair } = await servedHarness(t);
  const guard = installConnectionGuard(t);
  guard.allow(harness.port);
  const lookup = dns.lookup, lookups = [];
  dns.lookup = (...args) => { lookups.push(args[0]); return Reflect.apply(lookup, dns, args); };
  t.after(() => { dns.lookup = lookup; });
  assert.deepEqual(await post(pair), { outcome: 'registered', status: 200 });
  assert.deepEqual({ attempts: guard.attempts.map(({ port }) => port), refused: guard.refused, lookups }, { attempts: [harness.port], refused: [], lookups: [] });
});

test('a Directory that saved the registration but dropped the answer is reported as a connection failure, and the next post counts the exact already-registered 403 as done', async (t) => {
  const { alreadyRegistered } = DIRECTORY_ANSWERS;
  const { harness, pair } = await servedHarness(t, [
    (response) => response.socket.destroy(),
    (response) => answerJson(response, alreadyRegistered.status, alreadyRegistered.body),
  ]);
  assertHintFailure(await refusal(post(pair)), 'connection');
  assert.deepEqual(await post(pair), { outcome: 'already-registered', status: 403 });
  assert.equal(harness.requests().length, 2);
  assert.deepEqual(harness.requests().map((request) => request.body.toString('utf8')), [JSON.stringify(HINT), JSON.stringify(HINT)], 'the same unsigned hint both times');
});

test('with the guard off, a direct import of the packed directory-hint module called with otherwise valid inputs and instrumented dependencies refuses kit_operation_guard_off with zero resolver, connector and socket writes, and the refusal is not reported as directory_hint_failed', async (t) => {
  const preparedPath = process.env.DACS_SELLER_SMOKE_DIR;
  assert.ok(preparedPath, 'set DACS_SELLER_SMOKE_DIR to a directory made by npm run seller:prepare -- <dir>');
  const script = `import https from 'node:https';
import tls from 'node:tls';
const counts = { lookups: 0, connects: 0, requests: 0, socketWrites: 0 };
const request = https.request;
https.request = (...args) => { counts.requests += 1; return Reflect.apply(request, https, args); };
const socketWrite = tls.TLSSocket.prototype.write;
tls.TLSSocket.prototype.write = function countedWrite(...args) { counts.socketWrites += 1; return Reflect.apply(socketWrite, this, args); };
const { postDirectoryHint } = await import(${JSON.stringify(installedSellerFile(realpathSync(preparedPath), 'src/cli/directory-hint.mjs'))});
let refused = null;
try {
  await postDirectoryHint({ directoryOrigin: ${JSON.stringify(DIRECTORY_ORIGIN)}, hint: ${JSON.stringify(HINT)} },
    { resolveHost: async () => { counts.lookups += 1; return [${JSON.stringify(ADMITTED_ADDRESS)}]; }, connectTls: async () => { counts.connects += 1; throw new Error('TEST no connection'); } });
} catch (error) { refused = { name: error.name, code: error.code, entry: error.entry }; }
process.stdout.write(JSON.stringify({ refused, counts }) + '\\n');`;
  // A clean child in the prepared consumer: no inherited flags or loaders, and the test-only held loader serves the installed guard off, as a re-held build ships it.
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: realpathSync(preparedPath), encoding: 'utf8',
    timeout: INSTALLED_RUN_TIMEOUT_MS, env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR ?? '/tmp', NODE_OPTIONS: heldNodeOptions([installedGuardUrl(realpathSync(preparedPath))]) } });
  assert.equal(child.status, 0, child.stderr);
  const answer = JSON.parse(child.stdout.trim().split('\n').at(-1));
  assert.deepEqual(answer, { refused: { name: 'KitOperationGuardError', code: 'kit_operation_guard_off', entry: 'postDirectoryHint' }, counts: { lookups: 0, connects: 0, requests: 0, socketWrites: 0 } });

  // The control: with the guard on, the same spies count the one real request and the writes of its handshake and POST, so a zero above is a refusal, not a blind counter.
  const request = https.request, socketWrite = tls.TLSSocket.prototype.write;
  let requests = 0, socketWrites = 0;
  https.request = (...args) => { requests += 1; return Reflect.apply(request, https, args); };
  tls.TLSSocket.prototype.write = function countedWrite(...args) { socketWrites += 1; return Reflect.apply(socketWrite, this, args); };
  t.after(() => { https.request = request; tls.TLSSocket.prototype.write = socketWrite; });
  const { pair } = await servedHarness(t);
  const posts = countPostWrites(pair);
  assert.deepEqual(await post(pair), { outcome: 'registered', status: 200 });
  assert.deepEqual({ requests, posts: posts.count }, { requests: 1, posts: 1 });
  assert.ok(socketWrites >= 1, 'the socket-write counter sees the POST write');
});

test('invalid input refuses before DNS; admitted names remain inside the serialized request bound', async (t) => {
  const pair = unreachablePair();
  const { primaryClaim, displayName, listingAnchors } = HINT;
  const invalid = [
    ['http origin', HINT, 'http://directory.example.test'], ['origin with a path', HINT, `${DIRECTORY_ORIGIN}/register`], ['not an origin', HINT, 'TEST not a url'],
    ['bad claim', { ...HINT, primaryClaim: primaryClaim.toUpperCase() }], ['logical anchor', { ...HINT, listingAnchors: ['dacs1:TEST'] }],
    ['blank name', { ...HINT, displayName: ' \t ' }], ['missing name', { primaryClaim, listingAnchors }], ['zero anchors', { ...HINT, listingAnchors: [] }],
    ['two anchors', { ...HINT, listingAnchors: [ANCHOR, ANCHOR] }], ['nested anchor', { ...HINT, listingAnchors: [[ANCHOR]] }], ['missing claim', { displayName, listingAnchors }],
  ];
  for (const [label, hint, origin] of invalid) assertHintFailure(await refusal(post(pair, hint, origin)), 'input-invalid', {}, label);
  assert.deepEqual(pair.lookups, [], 'nothing was looked up');

  const names = { long: ` ${'n'.repeat(150)} `, astral: `${'a'.repeat(99)}\u{1F600}${'b'.repeat(50)}`, multibyte: '€'.repeat(200), control: '\u0001'.repeat(200) };
  const { harness, pair: served } = await servedHarness(t, Object.keys(names).map(() => (response) => answerJson(response, 200, { ok: true })));
  for (const name of Object.values(names)) assert.deepEqual(await post(served, { ...HINT, displayName: name }), { outcome: 'registered', status: 200 });
  const posted = harness.requests().map((request) => ({ bytes: request.body.byteLength, hint: JSON.parse(request.body) }));
  assert.deepEqual(posted.map(({ hint }) => hint.displayName), ['n'.repeat(100), 'a'.repeat(99), '€'.repeat(100), '\u0001'.repeat(100)]);
  for (const { bytes, hint } of posted) {
    assert.ok(bytes < MAX_BYTES);
    assert.match(hint.primaryClaim, new RegExp(RULES.primaryClaim));
    assert.match(hint.listingAnchors[0], new RegExp(RULES.listingAnchor));
    assert.ok(hint.listingAnchors.length <= RULES.maxListingAnchors && hint.displayName.trim() !== '' && hint.displayName.length <= RULES.displayNameMaxUnits);
    assert.equal(hint.displayName.isWellFormed(), true, 'no lone surrogate');
  }
});

test('DNS-unavailable and DNS-empty are distinct closed causes', async () => {
  const unavailable = unreachablePair({ lookup: async () => { throw new Error('TEST no answer'); } });
  assertHintFailure(await refusal(post(unavailable)), 'public-tls-dns-unavailable');
  const empty = unreachablePair({ answers: [] });
  assertHintFailure(await refusal(post(empty)), 'public-tls-dns-empty');
  assert.deepEqual([unavailable.connects.length, empty.connects.length], [0, 0]);
});

test('declared response length over the bound refuses before body reads', async (t) => {
  // Every way the hint could consume an answer's body: a data or readable listener, a read of the stream, or a data event delivered
  // to a listener. The harness server's requests are the same class, so only a message that has a client request (an answer) is
  // counted; Node's own cleanup of a destroyed answer resumes it, so a bare resume is not.
  const consumed = [];
  const prototype = http.IncomingMessage.prototype;
  const wrap = (name, count) => {
    const original = prototype[name];
    prototype[name] = function counted(...args) { if (this.req !== undefined && count(...args)) consumed.push(`${name} ${args[0]}`); return Reflect.apply(original, this, args); };
    t.after(() => { prototype[name] = original; });
  };
  wrap('on', (event) => event === 'data' || event === 'readable');
  wrap('emit', (event) => event === 'data');
  const offered = deferred();
  const { harness, pair } = await servedHarness(t, [
    // Headers declaring one byte over the bound, then body bytes the client is offered and must not read.
    (response) => {
      response.writeHead(200, { 'content-type': 'application/json', 'content-length': String(MAX_BYTES + 1) });
      response.write(Buffer.alloc(1024, 0x20), () => offered.resolve());
    },
    (response) => { response.writeHead(200, { 'content-type': 'application/json' }); response.end(Buffer.alloc(MAX_BYTES + 1, 0x20)); },
    (response) => answerJson(response, 200, { ok: true }),
  ]);
  assertHintFailure(await refusal(post(pair)), 'response-too-large');
  await offered.promise;
  assert.deepEqual(consumed, [], 'nothing of the body was read before the refusal');
  assert.equal(pair.sockets[0].destroyed, true, 'refused at the headers');
  assertHintFailure(await refusal(post(pair)), 'response-too-large');
  consumed.length = 0;
  assert.deepEqual(await post(pair), { outcome: 'registered', status: 200 });
  assert.ok(consumed.includes('on data'), 'the same counters see the reads of an admitted answer');
  assert.equal(harness.requests().length, 3);
});

test('raw JSON admission refuses each forbidden byte form', async (t) => {
  const raw = (bytes) => (response) => { response.writeHead(200, { 'content-type': 'application/json' }); response.end(bytes); };
  const { pair } = await servedHarness(t, [raw(Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d])), raw('{"ok":true,"ok":true}'),
    raw(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"ok":true}')])), raw('{"ok":true}')]);
  for (let form = 0; form < 3; form += 1) assertHintFailure(await refusal(post(pair)), 'response-not-json');
  assert.deepEqual(await post(pair), { outcome: 'registered', status: 200 });
});

test('callback failure retains the original exception without leaking it into the report, even when the TLS helper wraps it', async (t) => {
  const sentinel = new Error('TEST callback sentinel: private detail');
  wrapTlsHelper(t, (real, options, dependencies, useSocket) => real(options, dependencies, (socket) => useSocket(socket, { addEventListener() { throw sentinel; }, removeEventListener() {} })));
  const { pair } = await servedHarness(t);
  const failed = await refusal(post(pair));
  assertHintFailure(failed, 'callback');
  assert.equal(failed.sourceError, sentinel);
  assert.equal(Object.keys(failed).includes('sourceError'), false, 'sourceError is not enumerable');
  assert.doesNotMatch(JSON.stringify(failed), /private detail/);

  for (const code of [undefined, 'public-tls-callback']) {
    let wrapped = null;
    wrapTlsHelper(t, (real, options, dependencies, useSocket) => real(options, dependencies, async (socket, signal) => {
      try { return await useSocket(socket, signal); } catch (error) { wrapped = Object.assign(new Error('TEST wrapped', { cause: error }), code === undefined ? {} : { code }); throw wrapped; }
    }));
    const { harness } = await servedHarness(t);
    const reHolding = reHoldingPair(t, harness);
    const posts = countPostWrites(reHolding);
    const refused = await refusal(post(reHolding));
    setKitOperationGuardForTest('testnet-tp1');
    assert.equal(refused, wrapped.cause, `${code}: the identical guard refusal`);
    assert.ok(refused instanceof KitOperationGuardError);
    assert.deepEqual({ posts: posts.count, requests: harness.requests().length }, { posts: 0, requests: 0 });
  }
});

test('serialized request-body bound refuses before DNS', async () => {
  const limited = await import(limitedHintUrl(64));
  const pair = unreachablePair();
  assertHintFailure(await refusal(limited.postDirectoryHint({ directoryOrigin: DIRECTORY_ORIGIN, hint: HINT }, pair.dependencies)), 'request-too-large');
  assert.deepEqual({ lookups: pair.lookups, connects: pair.connects.length }, { lookups: [], connects: 0 });
});
