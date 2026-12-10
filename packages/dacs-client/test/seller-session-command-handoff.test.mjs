// The buyer's private session client against the real delegated seller host. The host answers behind a loopback TLS rig on
// the Listing's endpoint, reached through the real pinned connector, and the buyer keeps its requests in a durable purchase
// row through the real request records. The rig forwards each request to the host and may change the answer first, so each
// refusal below is a real seller answer changed in one way. A refused call returns nothing and leaves no answer snapshot.
import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalize, identityBundleHash, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS, TP1_APPROVED_IDENTITY_RECORD, bindTp1Profile, signWireResponse } from '@kynesyslabs/dacs/wire';

// Seller source loads after the kit guard fixture; the purchase fixture installs its admission double before any client source.
await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { storedWorld } = await import('./helpers/stored-request-fixture.mjs');
const { commandWorld, commandOf, openContext, proposalOf, send: sendToHost } = await import('../../dacs-seller/test/helpers/delegated-command-world.mjs');
const { buyer, jobOf } = await import('../../dacs-seller/test/helpers/delegated-session-routes-world.mjs');
const { fetchAsHost } = await import('../../dacs-seller/test/helpers/listener-host.mjs');
const { seller: sellerKey, testWallet } = await import('../../dacs-seller/test/helpers/protocol-fixture.mjs');
const { TEST_CONNECTION, authorityReader } = await import('../../dacs-seller/test/helpers/wire-authority-fixture.mjs');
const { FIXTURE_ENDPOINT } = await import('../../dacs-seller/test/helpers/wire-buyer.mjs');
const { createHostStop } = await import('../src/host-stop.mjs');
const { createSellerHttpsConnector } = await import('../src/dacs/seller-https-connector.mjs');
const { SELLER_ANSWER_CLASS } = await import('../src/dacs/seller-response-class.mjs');
const { createSellerSessionCommandClient } = await import('../src/dacs/seller-session-command-client.mjs');
const { startHttpsSeller } = await import('./helpers/seller-https-rig.mjs');
const { delegatedBuyerWorld } = await import('./helpers/delegated-buyer-world.mjs');
const { DEM_DELIVERY_CONTEXT_SOURCE } = await import('../src/dacs/dem-delivery-context-consumer.mjs');
const { createSourceDemoSellerTransport } = await import('../src/dacs/source-demo-seller-transport.mjs');
const { attachIdentityPresentation } = await import('../src/dacs/listing.mjs');
const { setPurchaseAdmission } = await import('./helpers/wire-client-fixture.mjs');

const { begin: BEGIN, bootstrap: BOOTSTRAP, identity: IDENTITY, commands: COMMANDS } = DACS_SELLER_SESSION_PATHS;
const { contextChallenge: CHALLENGE, context: CONTEXT, proposals: PROPOSALS } = DACS_SELLER_HTTP_PATHS;
const METHOD_OF = { [BEGIN]: 'begin', [BOOTSTRAP]: 'bootstrap', [IDENTITY]: 'identity' };
const SELLER_HOST = new URL(FIXTURE_ENDPOINT).hostname;
const PROOF = 'x-dacs-session-answer', PEER = 'x-dacs-seller-peer', DERIVED = 'x-dacs-derived-request';
const RELAYED_HEADERS = ['content-type', PROOF, PEER, DERIVED];
// The fifteen members of a command's derived request, written out as the oracle.
const REQUEST_MEMBERS = ['requestId', 'method', 'path', 'route', 'bodyHash', 'wireBodyHash', 'jobId', 'buyer', 'seller', 'listingPin', 'contextScopeHash',
  'agreementHash', 'nonce', 'expiresAt', 'generation'];
const OTHER_LOCAL = Object.freeze({ ...TEST_CONNECTION, sessionId: 'TEST-other-connection' });
const OTHER_HASH = 'f'.repeat(64);
const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const CLOSE = Symbol('close the connection unanswered');
const { NOT_SENT, UNKNOWN, RESULT } = SELLER_ANSWER_CLASS;

const json = (bytes) => JSON.parse(Buffer.from(bytes).toString('utf8'));
const encode = (value) => Buffer.from(canonicalize(value)).toString('base64url');
const decode = (header) => JSON.parse(Buffer.from(header, 'base64url').toString('utf8'));
const without = (value, name) => Object.fromEntries(Object.entries(value).filter(([key]) => key !== name));
const changedChar = (text, at) => `${text.slice(0, at)}${text[at] === 'A' ? 'B' : 'A'}${text.slice(at + 1)}`;
const changed = (value) => (value === null ? OTHER_HASH : typeof value === 'number' ? value + 1 : typeof value === 'string' ? changedChar(value, value.length - 1)
  : { ...value, version: value.version + 1 });
const challengeOf = (s, requestId = 'TEST-challenge-1') => commandOf(s, { requestId, route: CHALLENGE, payload: {} });

/**
 * One delegated seller host behind the rig and one buyer purchase row. `rig.gate(record)` runs before a request is forwarded and
 * may return CLOSE, or an answer the rig writes in place of the host's; `rig.change(answer, record)` may return a changed `{status, headers, body}`; `rig.local` is the buyer's
 * connection; `rig.relayed` lists the host's answers as forwarded. `client(options)` makes a session client over the purchase's
 * request records, `sent(path)` lists the requests the rig received on `path`, and `secrets()` the capabilities, header values and
 * bodies no refusal may name.
 */
async function world(t) {
  const w = await commandWorld(t), store = await storedWorld(t);
  const binding = await bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local: TEST_CONNECTION, readAuthority: authorityReader() });
  const rig = { gate: null, change: null, local: TEST_CONNECTION, relayed: [] }, capabilities = [], forward = fetchAsHost();
  const hostAnswer = async (record) => {
    const reply = await forward(`${w.running().url}${record.path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: record.body });
    const answer = { status: reply.status, headers: Object.fromEntries(RELAYED_HEADERS.filter((name) => reply.headers.has(name)).map((name) => [name, reply.headers.get(name)])),
      body: Buffer.from(await reply.arrayBuffer()) };
    rig.relayed.push(answer);
    return (await rig.change?.(answer, record)) ?? answer;
  };
  const relay = async (res, record) => {
    const gated = await rig.gate?.(record);
    if (gated === CLOSE) { res.socket.destroy(); return; }
    const sent = gated ?? await hostAnswer(record);
    res.writeHead(sent.status, sent.headers);
    res.end(sent.body);
  };
  const tls = await startHttpsSeller(t, (_req, res, record) => { relay(res, record).catch(() => res.destroy()); }, { host: SELLER_HOST });
  const port = Number(new URL(tls.origin).port);
  // Every pinned origin reaches the rig's port under the rig's certificate name, so only the client's own checks tell origins apart.
  const connector = createSellerHttpsConnector({ resolveHost: tls.resolveHost, request: (options, callback) => tls.request({ ...options, port, servername: SELLER_HOST }, callback) });
  const client = ({ records = store.records(), endpoint = FIXTURE_ENDPOINT, seller = w.seller, via = connector } = {}) => createSellerSessionCommandClient({
    endpoint, endpointProof: { payload: { seller } }, connector: via, requestRecords: records, admission: { binding, currentLocal: () => rig.local },
    assertNotStopped: records.assertNotStopped, now: () => w.clock.time });
  const secrets = () => [...capabilities, ...rig.relayed.flatMap((answer) => [answer.headers[PROOF], answer.headers[PEER], answer.headers[DERIVED], answer.body.toString('utf8')]),
    ...tls.seen.requests.map((request) => request.body.toString('utf8'))].filter((secret) => typeof secret === 'string' && secret.length >= 16);
  return { w, store, binding, rig, tls, connector, client, capabilities, secrets, sent: (path) => tls.seen.requests.filter((request) => request.path === path) };
}

/**
 * Begins, bootstraps and identifies job `n` through client `c`, checking that each step returns the relayed status and bytes and
 * finishing it. `before(path, body)`, when given, runs before each step's own call. Returns the session a command is built from.
 */
async function openSession(x, c, n, before) {
  const { w } = x, jobId = jobOf(n);
  const step = async (path, body) => {
    await before?.(path, body);
    const answer = await c[METHOD_OF[path]]({ body }), relayed = x.rig.relayed.at(-1);
    assert.deepEqual([answer.status, Buffer.from(answer.bodyBytes), answer.replayed], [relayed.status, relayed.body, false], `${path} returns the authenticated answer`);
    answer.finish();
    return json(answer.bodyBytes);
  };
  const begin = w.body({ requestId: `TEST-begin-${n}`, jobId });
  const { claim } = await step(BEGIN, begin);
  const delegation = w.delegation({ claim, jobId });
  const { sessionNonce } = await step(BOOTSTRAP, { requestId: `TEST-bootstrap-${n}`, scope: begin.scope, claim, delegation });
  const bundle = w.bundle({ sessionNonce });
  const minted = await step(IDENTITY, { requestId: `TEST-identity-${n}`, scope: begin.scope, claim, sessionNonce, delegation, buyerIdentityBundle: bundle });
  x.capabilities.push(minted.capability);
  const scope = { buyer: buyer.claim, seller: w.seller, jobId, listingPin: begin.scope.listingPin, contextScopeHash: begin.scope.contextScopeHash, agreementHash: null,
    route: DACS_SELLER_HTTP_PATHS.state, expiresAt: Math.min(begin.scope.expiresAt, delegation.payload.expiresAt) };
  return { jobId, capability: minted.capability, generation: minted.generation, delegation, scope, bundle, challengeScope: begin.challengeScope };
}

/** What the buyer expects of command `body`'s derived request: the seller-derived members null unless `saved` gives them. */
const expectedOf = (x, s, body, saved = {}) => ({ delegation: s.delegation, contextAgreementHash: contextHashOf(s), request: { requestId: body.requestId, method: 'POST', path: body.body.route, route: body.body.route,
  bodyHash: body.bodyHash, wireBodyHash: null, jobId: s.jobId, buyer: buyer.claim, seller: x.w.seller, listingPin: s.scope.listingPin, contextScopeHash: s.scope.contextScopeHash,
  agreementHash: body.scope.agreementHash, nonce: null, expiresAt: null, generation: s.generation, ...saved } });
/** The Agreement hash the context step signs: the accepted challenge scope with the buyer's identity bundle hash added. */
const contextHashOf = (s) => sha256Hex(canonicalize({ ...s.challengeScope, buyerBundleHash: identityBundleHash(s.bundle) }));
const savedOf = ({ request }) => ({ wireBodyHash: request.wireBodyHash, nonce: request.nonce, expiresAt: request.expiresAt });

/**
 * Awaits the refusal of `call` with `code` (any code when null) and checks that its message and cause name no capability,
 * header value or body the rig relayed or received. Returns the error.
 */
async function refuses(x, call, code, leg) {
  const error = await call.then(() => assert.fail(`${leg}: the answer was returned`), (refusal) => refusal);
  if (code !== null) assert.equal(error.code, code, `${leg}: ${error.message}`);
  const text = `${error.message} ${error.cause?.message ?? ''}`;
  for (const secret of x.secrets()) assert.ok(!text.includes(secret), `${leg}: the refusal names request or answer material`);
  return error;
}
/** Asserts the stored request `requestId` has no answer snapshot and, when given, its last class. */
function assertUnanswered(x, requestId, lastClass) {
  const record = x.store.record(`session:${requestId}`);
  assert.equal(record.answer, undefined, `${requestId} keeps no answer`);
  if (lastClass) assert.equal(record.lastClass, lastClass);
}
/** The rig's answer change that replaces the derived header with `header(original)`. */
const derivedAs = (header) => (answer) => ({ ...answer, headers: { ...answer.headers, [DERIVED]: header(answer.headers[DERIVED]) } });
/** The derived header with its envelope signature padded so the header is exactly `length` characters. */
function paddedTo(header, length) {
  const value = decode(header), padded = (pad) => encode({ ...value, envelope: { ...value.envelope, signature: `${value.envelope.signature}${'A'.repeat(pad)}` } });
  let pad = Math.max(1, Math.floor((length * 3) / 4) - Buffer.byteLength(canonicalize(value)) - 2);
  while (padded(pad).length < length) pad++;
  const text = padded(pad);
  assert.equal(text.length, length, 'the padded header length is reachable');
  return text;
}
/** The same bytes in a noncanonical encoding: unused low bits set in the last character, or a dangling character. */
function noncanonical(header) {
  if (header.length % 4 === 0) return `${header}A`;
  return `${header.slice(0, -1)}${BASE64URL_ALPHABET[BASE64URL_ALPHABET.indexOf(header.at(-1)) ^ 1]}`;
}
/** The derived header with one bit of the decoded envelope signature flipped, re-encoded canonically. */
function flippedSignature(header) {
  const value = decode(header), signature = Buffer.from(value.envelope.signature, 'base64url');
  signature[0] ^= 1;
  return encode({ ...value, envelope: { ...value.envelope, signature: signature.toString('base64url') } });
}

test('the buyer refuses a foreign or changed command answer before transcript retention', async (t) => {
  await t.test('each of the four routes returns the authenticated status and exact bytes', async (t) => {
    const x = await world(t), c = x.client(), s = await openSession(x, c, 1);
    const body = challengeOf(s), answer = await c.command({ body, expected: expectedOf(x, s, body) }), relayed = x.rig.relayed.at(-1);
    assert.deepEqual([answer.status, Buffer.from(answer.bodyBytes), answer.replayed], [relayed.status, relayed.body, false]);
    assert.deepEqual(answer.request, decode(relayed.headers[DERIVED]).request);
    assert.deepEqual({ ...answer.request, wireBodyHash: null, nonce: null, expiresAt: null }, expectedOf(x, s, body).request);
    assert.ok(Object.isFrozen(answer.request) && Object.isFrozen(answer.request.listingPin));
    assert.ok(relayed.headers[DERIVED].length <= 8192);
  });

  await t.test('derived headers within 8192 bytes reach the envelope check and malformed ones are refused', async (t) => {
    const x = await world(t), c = x.client(), s = await openSession(x, c, 1), body = challengeOf(s), expected = expectedOf(x, s, body);
    const call = (change) => { x.rig.change = change; return c.command({ body, expected }); };
    await call(null);
    const cases = [
      ['exactly 8192 bytes', derivedAs((h) => paddedTo(h, 8192)), 'peer_envelope_invalid'],
      ['8193 bytes', derivedAs((h) => `${paddedTo(h, 8192)}A`), 'seller_command_answer_invalid'],
      ['8194 bytes', derivedAs((h) => paddedTo(h, 8194)), 'seller_command_answer_invalid'],
      ['a character outside base64url', derivedAs((h) => `+${h.slice(1)}`), 'seller_command_answer_invalid'],
      ['a noncanonical encoding', derivedAs(noncanonical), 'seller_command_answer_invalid'],
      ['an extra header member', derivedAs((h) => encode({ ...decode(h), extra: 1 })), 'seller_command_answer_invalid'],
      ['a missing header member', derivedAs((h) => encode(without(decode(h), 'request'))), 'seller_command_answer_invalid'],
      ['an extra envelope member', derivedAs((h) => encode({ ...decode(h), envelope: { ...decode(h).envelope, extra: 1 } })), 'seller_command_answer_invalid'],
      ['a missing envelope member', derivedAs((h) => encode({ ...decode(h), envelope: without(decode(h).envelope, 'delegation') })), 'seller_command_answer_invalid'],
      ['an extra request member', derivedAs((h) => encode({ ...decode(h), request: { ...decode(h).request, extra: 1 } })), 'seller_command_answer_invalid'],
      ['a missing request member', derivedAs((h) => encode({ ...decode(h), request: without(decode(h).request, 'generation') })), 'seller_command_answer_invalid'],
      ['two request members joined into one name', derivedAs((h) => encode({ ...decode(h), request: { ...without(without(decode(h).request, 'generation'), 'jobId'), 'generation,jobId': 1 } })), 'seller_command_answer_invalid'],
      ['two envelope members joined into one name', derivedAs((h) => encode({ ...decode(h), envelope: { 'delegation,payload': 1, signature: decode(h).envelope.signature } })), 'seller_command_answer_invalid'],
      ['two header members joined into one name', derivedAs(() => encode({ 'envelope,request': 1 })), 'seller_command_answer_invalid'],
      ['no peer header', (answer) => ({ ...answer, headers: without(answer.headers, PEER) }), 'seller_command_answer_invalid'],
    ];
    for (const [leg, change, code] of cases) await refuses(x, call(change), code, leg);
    assertUnanswered(x, body.requestId, UNKNOWN);
  });

  await t.test('a buyer connection changed before the send or before the return is refused', async (t) => {
    const x = await world(t), records = x.store.records();
    const switching = { ...records, start: (path, body) => { const attempt = records.start(path, body); x.rig.local = OTHER_LOCAL; return attempt; } };
    const body = x.w.body({ requestId: 'TEST-begin-1', jobId: jobOf(1) });
    await refuses(x, x.client({ records: switching }).begin({ body }), 'tp1_local_binding_changed', 'changed before the send');
    assert.equal(x.sent(BEGIN).length, 0);
    assertUnanswered(x, body.requestId, NOT_SENT);
    x.rig.local = TEST_CONNECTION;
    const c = x.client();
    x.rig.change = (answer) => { x.rig.local = OTHER_LOCAL; return answer; };
    await refuses(x, c.begin({ body }), 'tp1_local_binding_changed', 'changed before the return');
    assert.equal(x.sent(BEGIN).length, 1);
    assertUnanswered(x, body.requestId, UNKNOWN);
  });

  await t.test('changed expectations and changed or foreign command answers are refused', async (t) => {
    const x = await world(t), c = x.client(), s = await openSession(x, c, 1), body = challengeOf(s);
    const saved = savedOf(await c.command({ body, expected: expectedOf(x, s, body) })), retry = expectedOf(x, s, body, saved);
    assert.equal((await c.command({ body, expected: retry })).status, 200, 'a retry carrying the saved values is accepted');
    for (const name of REQUEST_MEMBERS) {
      const expected = { ...retry, request: { ...retry.request, [name]: changed(retry.request[name]) } };
      // The buyer named in the expectation is the signer the derived envelope must have.
      await refuses(x, c.command({ body, expected }), name === 'buyer' ? 'peer_signer_wrong' : 'seller_command_answer_invalid', `changed ${name}`);
    }
    const otherDelegation = { ...s.delegation, signature: changedChar(s.delegation.signature, 0) };
    await refuses(x, c.command({ body, expected: { ...retry, delegation: otherDelegation } }), 'seller_command_answer_invalid', 'changed delegation');
    await refuses(x, c.command({ body, expected: { ...retry, request: { ...retry.request, agreementHash: [null, OTHER_HASH] } } }), 'seller_command_answer_invalid',
      'an Agreement hash pair on a command that is not a proposal');
    const s2 = await openSession(x, c, 2), foreign = await sendToHost(x.w, challengeOf(s2));
    const answers = [
      ['an answer to another command with this request ID', () => ({ status: foreign.status, headers: { [PEER]: foreign.peer, [DERIVED]: foreign.derived }, body: Buffer.from(foreign.text) }),
        'seller_command_answer_invalid'],
      ['one changed derived header character', derivedAs((h) => changedChar(h, Math.floor(h.length / 2))), null],
      ['a changed status', (answer) => ({ ...answer, status: 202 }), 'peer_response_mismatch'],
      ['an envelope signature with one bit flipped', derivedAs(flippedSignature), 'peer_signature_invalid'],
    ];
    for (const [leg, change, code] of answers) {
      x.rig.change = change;
      await refuses(x, c.command({ body, expected: retry }), code, leg);
    }
    // The derived request and the outer body name another nonce, and the seller key signs the outer response again: only the
    // comparison with the signed internal request can tell, since a first call expects any nonce.
    x.rig.change = async (answer) => {
      const derived = decode(answer.headers[DERIVED]), request = { ...derived.request, nonce: `${derived.request.nonce}x` };
      const text = canonicalize({ ...json(answer.body), request });
      const peer = await signWireResponse(derived.envelope.payload, answer.status, text, { signer: { claim: sellerKey.claim, sign: sellerKey.signBytes }, binding: x.binding,
        local: TEST_CONNECTION, purchaseProfile: x.binding.profile, now: x.w.clock.time });
      return { status: answer.status, headers: { [PEER]: peer, [DERIVED]: encode({ ...derived, request }) }, body: Buffer.from(text) };
    };
    await refuses(x, c.command({ body, expected: expectedOf(x, s, body) }), 'seller_command_answer_invalid', 'a derived request that differs from its signed request');
    assertUnanswered(x, body.requestId, UNKNOWN);
  });

  await t.test('a proposal may expect its Agreement hash as either member of the pair', async (t) => {
    const x = await world(t), c = x.client(), s = await openSession(x, c, 1);
    await openContext(x.w, s);
    const proposal = await proposalOf(x.w, s), h = proposal.transportIdentity.agreementHash;
    const body = commandOf(s, { requestId: 'TEST-proposal-1', route: PROPOSALS, payload: proposal }), expected = expectedOf(x, s, body);
    const accepted = await c.command({ body, expected: { ...expected, request: { ...expected.request, agreementHash: [null, h] } } });
    assert.equal(accepted.request.agreementHash, h);
    // The seller binds the Agreement on that answer and refuses the same proposal again, so the rig repeats its first answer.
    const retry = expectedOf(x, s, body, savedOf(accepted)), proposalAnswer = x.rig.relayed.at(-1);
    x.rig.gate = () => proposalAnswer;
    assert.equal((await c.command({ body, expected: { ...retry, request: { ...retry.request, agreementHash: h } } })).status, 200);
    for (const third of [OTHER_HASH, [null, OTHER_HASH], [h, null], [null, h, OTHER_HASH]]) {
      await refuses(x, c.command({ body, expected: { ...retry, request: { ...retry.request, agreementHash: third } } }), 'seller_command_answer_invalid', `Agreement hash ${third}`);
    }
  });

  await t.test('the context command is accepted only for the exact signed context hash the caller expects', async (t) => {
    const x = await world(t), c = x.client(), s = await openSession(x, c, 1);
    const challenge = await sendToHost(x.w, challengeOf(s)), context = commandOf(s, { requestId: 'TEST-context-1', route: CONTEXT, payload: {} });
    assert.equal(challenge.status, 200, challenge.text);
    const answer = await sendToHost(x.w, context);
    assert.equal(answer.status, 200, answer.text);
    // The seller answers the context once; the rig repeats that answer for each attempt.
    const canned = { status: answer.status, headers: { [PEER]: answer.peer, [DERIVED]: answer.derived }, body: Buffer.from(answer.text) };
    x.rig.gate = () => canned;
    const expected = expectedOf(x, s, context), exact = contextHashOf(s);
    assert.equal(decode(answer.derived).envelope.payload.agreementHash, exact, 'the seller signs the scope hash with the bundle hash added');
    const legs = [['no expected hash', without(expected, 'contextAgreementHash')], ['a null hash', { ...expected, contextAgreementHash: null }], ['another hash', { ...expected, contextAgreementHash: OTHER_HASH }],
      ['the challenge scope hash without the bundle hash', { ...expected, contextAgreementHash: sha256Hex(canonicalize(s.challengeScope)) }],
      ['the context scope hash of another buyer bundle', { ...expected, contextAgreementHash: sha256Hex(canonicalize({ ...s.challengeScope, buyerBundleHash: OTHER_HASH })) }],
      ['the hash in upper case', { ...expected, contextAgreementHash: exact.toUpperCase() }]];
    for (const [leg, wrong] of legs) {
      await refuses(x, c.command({ body: context, expected: wrong }), 'seller_command_answer_invalid', leg);
      assertUnanswered(x, context.requestId, UNKNOWN);
    }
    assert.equal((await c.command({ body: context, expected })).status, 200, 'the exact hash is accepted');
  });

  await t.test('a per-call deadline holds the context command open past the default deadline', async (t) => {
    const x = await world(t), c0 = x.client(), s = await openSession(x, c0, 1);
    const challenge = challengeOf(s), context = commandOf(s, { requestId: 'TEST-context-1', route: CONTEXT, payload: {} });
    const canned = new Map();
    for (const body of [challenge, context]) {
      const answer = await sendToHost(x.w, body);
      assert.equal(answer.status, 200, answer.text);
      canned.set(body.requestId, { status: answer.status, headers: { [PEER]: answer.peer, [DERIVED]: answer.derived }, body: Buffer.from(answer.text) });
    }
    const deadlines = [], via = { send: (options) => { deadlines.push(options.deadlineMs); return x.connector.send(options); } }, c = x.client({ via });
    for (const timeoutMs of [999, 300001, 1500.5, '240000']) {
      await assert.rejects(c.command({ body: context, expected: expectedOf(x, s, context), timeoutMs }), TypeError);
    }
    assert.deepEqual([deadlines.length, x.store.record('session:TEST-context-1')], [0, undefined], 'an invalid deadline reserves and sends nothing');
    t.mock.timers.enable({ apis: ['setTimeout'] });
    // The rig answers with the host's own answer once the test releases it, twenty seconds after the call.
    const heldAnswer = async (body, timeoutMs) => {
      let release, arrived;
      const reached = new Promise((resolve) => { arrived = resolve; }), released = new Promise((resolve) => { release = resolve; });
      x.rig.gate = () => { arrived(); return released.then(() => canned.get(body.requestId)); };
      const call = c.command({ body, expected: expectedOf(x, s, body), timeoutMs });
      call.catch(() => {});
      await reached;
      t.mock.timers.tick(20000);
      release();
      return call;
    };
    const answered = await heldAnswer(context, 240000);
    assert.deepEqual([answered.status, answered.request.route, deadlines.at(-1)], [200, CONTEXT, 240000]);
    const late = await refuses(x, heldAnswer(challenge, undefined), 'seller_https_failed', 'the default deadline');
    assert.deepEqual([late.causeCode, deadlines.at(-1)], ['timeout', 15000]);
  });

  await t.test('changed session-answer proofs are refused on begin, bootstrap and identity', async (t) => {
    const x = await world(t), c = x.client(), first = {};
    await openSession(x, c, 1, (path) => { x.rig.change = (answer) => { first[path] = answer; return answer; }; });
    x.rig.change = null;
    const otherSeller = x.client({ seller: testWallet(18).claim }), otherEndpoint = x.client({ endpoint: 'https://other.example.invalid' });
    const otherRoute = { [BEGIN]: IDENTITY, [BOOTSTRAP]: BEGIN, [IDENTITY]: BOOTSTRAP };
    const withProof = (proof) => (answer) => ({ ...answer, headers: { ...answer.headers, [PROOF]: proof } });
    const mutations = (path) => [
      ['no proof header', (answer) => ({ ...answer, headers: without(answer.headers, PROOF) }), c],
      ['a changed status', (answer) => ({ ...answer, status: 201 }), c],
      ['one changed body byte', (answer) => ({ ...answer, body: Buffer.from(changedChar(answer.body.toString('utf8'), 2)) }), c],
      ['the proof of another request', withProof(first[path].headers[PROOF]), c],
      ['the proof of another route', withProof(first[otherRoute[path]].headers[PROOF]), c],
      ['a client pinned to another seller', null, otherSeller],
      ['a client pinned to another endpoint', null, otherEndpoint],
    ];
    await openSession(x, c, 2, async (path, body) => {
      for (const [leg, change, client] of mutations(path)) {
        x.rig.change = change;
        await refuses(x, client[METHOD_OF[path]]({ body }), 'seller_session_answer_invalid', `${path}: ${leg}`);
        assertUnanswered(x, body.requestId, UNKNOWN);
      }
      x.rig.change = null;
    });
  });

  await t.test('finished answers replay without a send and unfinished ones resend the same bytes', async (t) => {
    const x = await world(t), c = x.client(), s = await openSession(x, c, 1), body = challengeOf(s), expected = expectedOf(x, s, body);
    const first = await c.command({ body, expected });
    x.store.restart();
    const resent = await x.client().command({ body, expected });
    const [one, two] = x.sent(COMMANDS);
    assert.ok(one.body.equals(two.body), 'an unfinished ID resends the stored bytes');
    assert.equal(x.w.spy.dispatches, 1, 'the seller makes one effect');
    assert.deepEqual(Buffer.from(resent.bodyBytes), Buffer.from(first.bodyBytes));
    resent.finish();
    x.store.restart();
    const replayed = await x.client().command({ body, expected });
    assert.deepEqual([replayed.replayed, Buffer.from(replayed.bodyBytes), x.sent(COMMANDS).length], [true, Buffer.from(first.bodyBytes), 2]);
    replayed.finish();
    // A replay is verified again with the current clock: past its signed lifetime it is refused with nothing sent.
    const time = x.w.clock.time;
    x.w.clock.time += 3_600_000;
    await refuses(x, x.client().command({ body, expected }), 'peer_response_mismatch', 'an expired replay');
    x.w.clock.time = time;
    assert.equal(x.sent(COMMANDS).length, 2);
    // A changed character in a stored proof header is a corrupt record: refused with nothing sent.
    const key = `session:${body.requestId}`, record = structuredClone(x.store.record(key));
    record.answer.headers[PEER] = changedChar(record.answer.headers[PEER], 10);
    x.store.patch({ sellerRequests: { ...x.store.p.get().state.protocol.sellerRequests, [key]: record } });
    x.store.restart();
    await refuses(x, x.client().command({ body, expected }), 'stored_request_corrupt', 'a changed stored header');
    assert.equal(x.sent(COMMANDS).length, 2);
  });

  await t.test('two overlapping calls with one ID share the answer and only the latest finish stores it', async (t) => {
    const x = await world(t), c = x.client(), s = await openSession(x, c, 1), body = challengeOf(s), expected = expectedOf(x, s, body);
    let arrivals = 0, secondArrived, firstRelayed;
    const second = new Promise((resolve) => { secondArrived = resolve; }), relayedFirst = new Promise((resolve) => { firstRelayed = resolve; });
    x.rig.gate = async () => { if (++arrivals === 1) await second; else { secondArrived(); await relayedFirst; } };
    x.rig.change = (answer) => { firstRelayed(); return answer; };
    const [older, newer] = await Promise.all([c.command({ body, expected }), c.command({ body, expected })]);
    const [one, two] = x.sent(COMMANDS);
    assert.ok(one.body.equals(two.body));
    assert.deepEqual(Buffer.from(older.bodyBytes), Buffer.from(newer.bodyBytes));
    assert.equal(x.w.spy.dispatches, 1);
    older.finish();
    assertUnanswered(x, body.requestId, UNKNOWN);
    newer.finish();
    assert.equal(x.store.record(`session:${body.requestId}`).lastClass, RESULT);
  });

  await t.test('a stop, a closed connection and an oversized stored request are refused', async (t) => {
    const x = await world(t);
    let stopped = false;
    const records = x.store.records(undefined, undefined, createHostStop(() => stopped));
    const stopping = { ...records, start: (path, body) => { const attempt = records.start(path, body); stopped = true; return attempt; } };
    const body = x.w.body({ requestId: 'TEST-begin-1', jobId: jobOf(1) });
    await refuses(x, x.client({ records: stopping }).begin({ body }), 'writes_stopped', 'a stop before the send');
    assert.equal(x.sent(BEGIN).length, 0);
    assertUnanswered(x, body.requestId, NOT_SENT);

    const y = await world(t), c = y.client(), again = y.w.body({ requestId: 'TEST-begin-1', jobId: jobOf(1) });
    y.rig.gate = () => CLOSE;
    const closed = await refuses(y, c.begin({ body: again }), 'seller_https_failed', 'a connection closed after the request');
    assert.equal(closed.dispatched, 'unknown');
    assertUnanswered(y, again.requestId, UNKNOWN);
    y.rig.gate = null;
    assert.equal((await c.begin({ body: again })).status, 200);
    const [one, two] = y.sent(BEGIN);
    assert.ok(one.body.equals(two.body), 'the retry sends the stored bytes');

    const finished = [], oversized = { assertNotStopped: () => {}, start: () => ({ replay: null, text: JSON.stringify({ requestId: 'TEST-big', pad: 'x'.repeat(65536) }),
      check() {}, finish: (answerClass) => finished.push(answerClass) }) };
    await refuses(y, y.client({ records: oversized }).begin({ body: again }), 'seller_request_invalid', 'an oversized stored request');
    assert.deepEqual([finished, y.sent(BEGIN).length], [[NOT_SENT], 2]);
  });
});

// ---- The buyer's delegated seller session through the public purchase service ----
const STEPS = ['agreementBeginRequest', 'agreementBeginAccept', 'agreementIdentity', 'agreementDelegation', 'agreementIdentityAccept'];
// What each public step is called with, from the answers of the steps before it; each signature is the buyer wallet's.
const STEP_ARGS = {
  agreementBeginRequest: (b) => ({ address: b.address }),
  agreementBeginAccept: (b, out) => ({ buyerProofSignature: b.walletSign(out.agreementBeginRequest.message) }),
  agreementIdentity: (b) => ({ address: b.address }),
  agreementDelegation: (b, out) => ({ delegationSignature: b.walletSign(out.agreementIdentity.delegation.message) }),
  agreementIdentityAccept: (b, out) => ({ presentationSignature: b.walletSign(out.agreementDelegation.message) }),
};
/** Runs purchase `p` through the public steps up to `until`, running `before[step]` ahead of a step; returns each step's answer and arguments. */
async function runSteps(b, p, until = 'agreementIdentityAccept', before = {}) {
  const out = {}, args = {};
  for (const step of STEPS.slice(0, STEPS.indexOf(until) + 1)) {
    await before[step]?.();
    args[step] = STEP_ARGS[step](b, out);
    out[step] = await p.call(step, args[step]);
  }
  return { out, args };
}
const bodyOf = (request) => JSON.parse(request.body.toString('utf8'));
const rowBytes = (b, p) => canonicalize(b.stored(p.id));
const protocolOf = (b, p) => b.stored(p.id).state.protocol;
/** The counts a refused call must leave as they were: the store's reads and writes, the front's sends, the records and the signatures. */
const effectCounts = (b, p) => ({ ...b.storeCalls(), sent: [BEGIN, BOOTSTRAP, IDENTITY, COMMANDS].map((path) => b.sent(path).length), records: b.records(p.id).length,
  signatures: b.signatures() });
const frontCounts = (b) => [BEGIN, BOOTSTRAP, IDENTITY, COMMANDS].map((path) => b.sent(path).length);
/** Awaits `call`'s refusal with `code` and returns it. */
const refusal = async (call, code, leg) => {
  const error = await call.then(() => assert.fail(`${leg}: the call was not refused`), (thrown) => thrown);
  assert.equal(error.code, code, `${leg}: ${error.message}`);
  return error;
};

test('the buyer opens a delegated seller session in three wallet steps', async (t) => {
  await t.test('the begin, bootstrap and identity requests carry the saved scope and a malformed begin is never sent', async (t) => {
    const b = await delegatedBuyerWorld(t), p = b.purchase(), beganAt = b.now();
    const { out } = await runSteps(b, p, 'agreementIdentityAccept', {
      agreementBeginAccept: () => {
        const p1 = protocolOf(b, p);
        assert.equal(canonicalize(p1.challengeScope), canonicalize(p1.sessionBegin.challengeScope), 'the begin save keeps the row-level challenge scope');
        assert.equal(p1.challengeScope.generatedAt, beganAt);
      },
      agreementDelegation: () => b.advanceBoth(60_000),
    });
    const [begin] = b.sent(BEGIN).map(bodyOf), [bootstrap] = b.sent(BOOTSTRAP).map(bodyOf), [identity] = b.sent(IDENTITY).map(bodyOf);
    assert.deepEqual(Object.keys(begin).sort(), ['buyerProof', 'challengeScope', 'requestId', 'scope']);
    assert.deepEqual(Object.keys(begin.buyerProof).sort(), ['payload', 'signature']);
    assert.deepEqual(Object.keys(bootstrap).sort(), ['claim', 'delegation', 'requestId', 'scope']);
    assert.deepEqual(Object.keys(identity).sort(), ['buyerIdentityBundle', 'claim', 'delegation', 'requestId', 'scope', 'sessionNonce']);
    assert.equal(begin.scope.route, BEGIN);
    assert.equal(canonicalize(bootstrap.scope), canonicalize(begin.scope));
    assert.equal(canonicalize(identity.scope), canonicalize(begin.scope));
    assert.equal(sha256Hex(canonicalize(begin.challengeScope)), begin.scope.contextScopeHash);
    assert.deepEqual([bootstrap.requestId, identity.requestId], [`${begin.requestId}-bootstrap`, `${begin.requestId}-identity`]);
    const saved = protocolOf(b, p);
    assert.equal(saved.sessionBegin.claim, out.agreementBeginAccept.claim);
    assert.equal(saved.challenge.sessionNonce, identity.sessionNonce);
    assert.equal(typeof saved.sessionCommandCapability.token, 'string');
    assert.equal(saved.sessionCommandCapability.scope.contextScopeHash, begin.scope.contextScopeHash);
    for (const [after, row] of [['the delegation', out.agreementDelegation.operation.state.protocol], ['the identity', saved]]) {
      assert.equal(canonicalize(row.challengeScope), canonicalize(begin.challengeScope), `after ${after} the row-level challenge scope is the begin body's`);
      assert.equal(row.challengeScope.generatedAt, beganAt, `after ${after} the challenge time is the begin time`);
    }

    for (const [leg, change] of [['no challenge scope', (begin) => without(begin, 'challengeScope')], ['another job', (begin) => ({ ...begin, challengeScope: { ...begin.challengeScope, jobId: jobOf(99) } })],
      ['another buyer', (begin) => ({ ...begin, scope: { ...begin.scope, buyer: sellerKey.claim } })], ['another seller', (begin) => ({ ...begin, scope: { ...begin.scope, seller: b.host.native.buyerKey.claim } })],
      ['another pin', (begin) => ({ ...begin, challengeScope: { ...begin.challengeScope, listingPin: { ...begin.challengeScope.listingPin, version: 99 } } })]]) {
      const q = b.purchase(), sent = frontCounts(b);
      const { message } = await q.call('agreementBeginRequest', { address: b.address });
      b.seedProtocol(q.id, { sessionBegin: change(protocolOf(b, q).sessionBegin) });
      await refusal(q.call('agreementBeginAccept', { buyerProofSignature: b.walletSign(message) }), 'invalid_state', leg);
      assert.deepEqual(frontCounts(b), sent, `${leg}: nothing is sent`);
    }
  });

  await t.test('with both resolvers the three wallet steps complete without a session signer and a seller command is then refused', async (t) => {
    const b = await delegatedBuyerWorld(t), p = b.purchase({ agreementContext: DEM_DELIVERY_CONTEXT_SOURCE });
    const { args } = await runSteps(b, p);
    assert.deepEqual([b.signerCalls(), b.signatures()], [0, 3], 'no session signer is asked and the wallet signs three messages');
    const records = b.records(p.id).length, sent = frontCounts(b);
    const error = await refusal(p.call('agreementPlan', { signature: args.agreementIdentityAccept.presentationSignature }), 'seller_agent_unavailable', 'the plan command');
    assert.match(error.message, /^delegated seller commands are not available/);
    assert.deepEqual([b.records(p.id).length, frontCounts(b), b.signatures(), b.signerCalls()], [records, sent, 3, 0]);
  });

  await t.test('with only the delegated resolver the purchase completes the bootstrap step', async (t) => {
    const b = await delegatedBuyerWorld(t, { resolvers: 'delegated-only' }), p = b.purchase();
    const { out } = await runSteps(b, p, 'agreementDelegation');
    assert.equal(out.agreementDelegation.message, protocolOf(b, p).identity.message);
    assert.deepEqual(frontCounts(b), [1, 1, 0, 0]);
  });

  await t.test('a transport with neither resolver is built and a purchase through it fails before any signature, record or send', async (t) => {
    const b = await delegatedBuyerWorld(t, { resolvers: 'none' }), p = b.purchase(), row = rowBytes(b, p);
    const error = await refusal(p.call('agreementBeginRequest', { address: b.address }), 'seller_agent_unavailable', 'the begin request');
    assert.equal(error.message, 'this purchase has no delegated seller channel; nothing was sent');
    await assert.rejects(p.call('agreementIdentity', { address: b.address }), TypeError);
    assert.deepEqual([rowBytes(b, p), b.signatures(), b.records(p.id).length, frontCounts(b)], [row, 0, 0, [0, 0, 0, 0]]);
  });

  await t.test('a resolver that is not a function is a TypeError', () => {
    const options = { authority: 'TEST-resolver-check', sessionPolicyFor: () => ({}), endpointProofFor: () => ({}), effectBoundary: { signerFor() {} } };
    assert.doesNotThrow(() => createSourceDemoSellerTransport(options));
    for (const name of ['delegatedCommandsFor', 'sessionSignerFor']) assert.throws(() => createSourceDemoSellerTransport({ ...options, [name]: { endpoint: 'TEST' } }), TypeError, name);
    for (const name of ['sessionPolicyFor', 'endpointProofFor']) {
      assert.throws(() => createSourceDemoSellerTransport(without(options, name)), { name: 'TypeError', message: 'seller transport requires policy and endpoint proof resolvers' });
    }
  });

  await t.test('an endpoint of another origin or an unusable endpoint is refused before anything is saved or sent', async (t) => {
    const b = await delegatedBuyerWorld(t), listed = b.host.native.listing.seller.publicEndpoint;
    const switched = async (p, step, args, resolve, code, message) => {
      const row = rowBytes(b, p), sent = frontCounts(b), records = b.records(p.id).length;
      b.setEndpoint(resolve);
      const error = await refusal(p.call(step, args), code, step);
      assert.equal(error.message, message);
      assert.deepEqual([rowBytes(b, p), frontCounts(b), b.records(p.id).length], [row, sent, records], `${step}: nothing saved or sent`);
      b.setEndpoint(() => ({ endpoint: listed }));
    };
    const changed = 'the seller agent endpoint changed since this purchase was prepared; nothing was signed or paid';
    const otherOrigin = () => ({ endpoint: 'https://other-seller.invalid/dacs' });
    const p = b.purchase(), { out } = await runSteps(b, p, 'agreementBeginRequest');
    await switched(p, 'agreementBeginAccept', STEP_ARGS.agreementBeginAccept(b, out), otherOrigin, 'seller_agent_changed', changed);
    assert.equal(protocolOf(b, p).sessionBegin.body, undefined, 'no begin body is saved');
    const q = b.purchase(), earlier = await runSteps(b, q, 'agreementIdentity');
    await switched(q, 'agreementDelegation', STEP_ARGS.agreementDelegation(b, earlier.out), otherOrigin, 'seller_agent_changed', changed);
    assert.equal(protocolOf(b, q).sessionDelegation.signature, undefined, 'no delegation signature is saved');
    const r = b.purchase(), bootstrapped = await runSteps(b, r, 'agreementDelegation');
    await switched(r, 'agreementIdentityAccept', STEP_ARGS.agreementIdentityAccept(b, bootstrapped.out), otherOrigin, 'seller_agent_changed', changed);
    assert.equal(protocolOf(b, r).buyerBundle, undefined, 'no presentation is saved');
    const s = b.purchase(), unusable = await runSteps(b, s, 'agreementBeginRequest');
    await switched(s, 'agreementBeginAccept', STEP_ARGS.agreementBeginAccept(b, unusable.out), () => ({ endpoint: 'not a url' }), 'seller_agent_unavailable',
      'no seller agent endpoint is known for this seller; nothing was signed or paid');
  });

  await t.test('a begin request for another wallet address is refused', async (t) => {
    const b = await delegatedBuyerWorld(t), p = b.purchase(), row = rowBytes(b, p);
    await refusal(p.call('agreementBeginRequest', { address: testWallet(41).address }), 'wrong_wallet', 'another wallet');
    assert.deepEqual([rowBytes(b, p), frontCounts(b)], [row, [0, 0, 0, 0]]);
  });

  await t.test('begin-accept and identity-accept refuse when buyer access is closed', async (t) => {
    const b = await delegatedBuyerWorld(t), p = b.purchase(), { out } = await runSteps(b, p, 'agreementBeginRequest');
    b.setBuyerAccessClosed(true);
    await refusal(p.call('agreementBeginAccept', STEP_ARGS.agreementBeginAccept(b, out)), 'buyer_access_closed', 'begin-accept');
    b.setBuyerAccessClosed(false);
    const q = b.purchase(), bootstrapped = await runSteps(b, q, 'agreementDelegation'), sent = frontCounts(b);
    b.setBuyerAccessClosed(true);
    await refusal(q.call('agreementIdentityAccept', STEP_ARGS.agreementIdentityAccept(b, bootstrapped.out)), 'buyer_access_closed', 'identity-accept');
    assert.deepEqual([frontCounts(b), sent[0]], [sent, 1], 'only the second purchase sent its begin and bootstrap');
  });

  // Each new protocol step of `target()` on its stored row, under each `[open, close, code]` gate: closed, it refuses `code` before any
  // read, write, record, send or signature; open again, the same call completes.
  const directLegs = async (b, target, gates) => {
    const p = b.purchase();
    const gated = async (method, arg) => {
      for (const [open, close, code] of gates) {
        const row = rowBytes(b, p), counts = effectCounts(b, p);
        close();
        await refusal(target()[method](b.stored(p.id), arg), code, `${method} (${code})`);
        open();
        assert.equal(rowBytes(b, p), row, `${method} (${code}): the row is unchanged`);
        assert.deepEqual(effectCounts(b, p), counts, `${method} (${code}): nothing was read, written, recorded, sent or signed`);
      }
      return target()[method](b.stored(p.id), arg);
    };
    const { message } = await gated('sessionBeginRequest', b.address);
    await gated('sessionBeginAccept', b.walletSign(message));
    const { delegation } = await p.call('agreementIdentity', { address: b.address });
    const presentation = await p.call('agreementDelegation', { delegationSignature: b.walletSign(delegation.message) });
    await gated('sessionIdentityAccept', b.walletSign(presentation.message));
    assert.equal(typeof protocolOf(b, p).sessionCommandCapability.token, 'string', 'every control call completed');
    return p;
  };

  await t.test('each new protocol step refuses closed buyer access before any read, write or send', async (t) => {
    const b = await delegatedBuyerWorld(t);
    await directLegs(b, () => b.protocol, [[() => b.setBuyerAccessClosed(false), () => b.setBuyerAccessClosed(true), 'buyer_access_closed']]);
  });

  await t.test('the three steps refuse a missing predecessor and a bad signature before any send', async (t) => {
    const b = await delegatedBuyerWorld(t), other = testWallet(41);
    const unchanged = async (p, step, args, code, leg) => {
      const row = rowBytes(b, p), sent = frontCounts(b);
      await refusal(p.call(step, args), code, leg);
      assert.deepEqual([rowBytes(b, p), frontCounts(b)], [row, sent], `${leg}: nothing saved or sent`);
    };
    const p = b.purchase();
    await unchanged(p, 'agreementBeginAccept', { buyerProofSignature: b.walletSign('TEST no begin message') }, 'invalid_state', 'begin-accept before the begin request');
    const begun = await runSteps(b, p, 'agreementBeginRequest');
    await unchanged(p, 'agreementIdentity', { address: b.address }, 'invalid_state', 'the delegation message before the begin claim');
    const { message } = begun.out.agreementBeginRequest;
    await unchanged(p, 'agreementBeginAccept', { buyerProofSignature: 'TEST-not-a-signature' }, 'bad_signature', 'a malformed begin signature');
    await unchanged(p, 'agreementBeginAccept', { buyerProofSignature: other.signBytes(Buffer.from(message, 'utf8')).toString('base64url') }, 'bad_signature', 'a begin signature of another key');
    const q = b.purchase(), identified = await runSteps(b, q, 'agreementIdentity');
    await unchanged(q, 'agreementIdentityAccept', { presentationSignature: b.walletSign('TEST no identity message') }, 'invalid_state', 'identity-accept before the bootstrap');
    const bootstrapped = await q.call('agreementDelegation', STEP_ARGS.agreementDelegation(b, identified.out));
    await unchanged(q, 'agreementIdentityAccept', { presentationSignature: 'TEST-not-a-signature' }, 'bad_signature', 'a malformed presentation signature');
    await unchanged(q, 'agreementIdentityAccept', { presentationSignature: other.signBytes(Buffer.from(bootstrapped.message, 'utf8')).toString('base64url') }, 'bad_signature',
      'a presentation signature of another key');
  });

  await t.test('the three steps refuse a wrong token, a held admission and a stopped host', async (t) => {
    const b = await delegatedBuyerWorld(t), token = `TEST-wrong-token-${'x'.repeat(24)}`;
    const wrongTokenCode = (await b.service.agreementDelegation({ operationId: b.purchase().id, token }).catch((error) => error)).code;
    for (const [step, prior] of [['agreementBeginRequest', null], ['agreementBeginAccept', 'agreementBeginRequest'], ['agreementIdentityAccept', 'agreementDelegation']]) {
      const p = b.purchase(), { out } = prior ? await runSteps(b, p, prior) : { out: {} }, args = STEP_ARGS[step](b, out), wrong = { ...args, operationId: p.id, token };
      const row = rowBytes(b, p), sent = frontCounts(b), records = b.records(p.id).length;
      await refusal(b.service[step](wrong), wrongTokenCode, `${step}: a wrong token`);
      setPurchaseAdmission('held');
      await refusal(p.call(step, args), 'profile_not_admitted', `${step}: a held admission`).finally(() => setPurchaseAdmission('testnet-tp1'));
      b.setStopped(true);
      await refusal(b.service[step](wrong), 'writes_stopped', `${step}: a stopped host and a wrong token`);
      assert.equal(rowBytes(b, p), row, `${step}: a wrong token, a held admission or a stopped unauthenticated call changes nothing`);
      // The revision counters move with any write; everything else must stay.
      const settled = (protocol) => Object.fromEntries(Object.entries(protocol).filter(([key]) => !['revision', 'progressGeneration', 'sellerSuspension'].includes(key)));
      const before = settled(protocolOf(b, p));
      await refusal(p.call(step, args), 'writes_stopped', `${step}: a stopped host`).finally(() => b.setStopped(false));
      assert.ok(protocolOf(b, p).sellerSuspension, `${step}: the stopped call records the purchase's seller suspension`);
      assert.equal(canonicalize(settled(protocolOf(b, p))), canonicalize(before), `${step}: the suspension is the only change`);
      assert.deepEqual([frontCounts(b), b.records(p.id).length], [sent, records], `${step}: nothing is recorded or sent`);
    }
  });

  await t.test('each new protocol step refuses a held admission and a stopped host before any read, write or send', async (t) => {
    const b = await delegatedBuyerWorld(t);
    const p = await directLegs(b, () => b.internalProtocol, [[() => setPurchaseAdmission('testnet-tp1'), () => setPurchaseAdmission('held'), 'profile_not_admitted'],
      [() => b.setStopped(false), () => b.setStopped(true), 'writes_stopped']]);
    assert.equal(protocolOf(b, p).sellerSuspension, undefined, 'the protocol records no seller suspension');
  });

  await t.test('each session path is sent once and a repeat or a restart returns the saved result with zero sends', async (t) => {
    const b = await delegatedBuyerWorld(t), p = b.purchase(), { out, args } = await runSteps(b, p);
    assert.deepEqual(frontCounts(b), [1, 1, 1, 0]);
    const resultOf = { agreementBeginRequest: (r) => r.message, agreementBeginAccept: (r) => r.claim, agreementIdentity: (r) => r.delegation.message,
      agreementDelegation: (r) => r.message, agreementIdentityAccept: (r) => canonicalize(r.operation.state.protocol.sessionCommandCapability) };
    const repeatAll = async (leg) => {
      for (const step of STEPS) assert.equal(resultOf[step](await p.call(step, args[step])), resultOf[step](out[step]), `${leg}: ${step} returns its saved result`);
      assert.deepEqual(frontCounts(b), [1, 1, 1, 0], `${leg}: nothing is sent again`);
    };
    await repeatAll('an immediate repeat');
    b.restart();
    await repeatAll('a repeat after a restart');

    // The host handles each request and its answer never reaches the buyer; after a restart the same bytes go once more and the
    // seller's recorded answer is saved, with no new wallet signature.
    const saved = { [BEGIN]: (row) => row.sessionBegin.claim, [BOOTSTRAP]: (row) => row.challenge, [IDENTITY]: (row) => row.sessionCommandCapability };
    for (const [path, step, prior] of [[BEGIN, 'agreementBeginAccept', 'agreementBeginRequest'], [BOOTSTRAP, 'agreementDelegation', 'agreementIdentity'],
      [IDENTITY, 'agreementIdentityAccept', 'agreementDelegation']]) {
      const q = b.purchase(), earlier = await runSteps(b, q, prior), args = STEP_ARGS[step](b, earlier.out), signatures = b.signatures();
      const sends = () => b.sent(path).filter((request) => bodyOf(request).requestId.startsWith(protocolOf(b, q).sessionBegin.requestId));
      b.gate(path, 'lose-answer');
      await assert.rejects(q.call(step, args), `${path}: an answer that never arrives is refused`);
      assert.equal(saved[path](protocolOf(b, q)), undefined, `${path}: nothing is saved from a lost answer`);
      b.restart();
      await q.call(step, args);
      assert.ok(saved[path](protocolOf(b, q)), `${path}: the resend saves the seller's answer`);
      const [lost, resent] = sends();
      assert.ok(resent && lost.body.equals(resent.body), `${path}: the restart resends the same request bytes`);
      await q.call(step, args);
      assert.deepEqual([sends().length, b.signatures()], [2, signatures], `${path}: a repeat sends nothing and no wallet signs again`);
    }
  });

  await t.test('the buyer keeps an admitted signed begin refusal and a rival cannot take the first claim', async (t) => {
    const b = await delegatedBuyerWorld(t), p = b.purchase(), { out } = await runSteps(b, p, 'agreementBeginRequest'), signed = STEP_ARGS.agreementBeginAccept(b, out);
    b.advanceBoth(600_001);
    // The refusal's first answer is lost; after a restart the same request goes again and the seller answers the same refusal.
    b.gate(BEGIN, 'lose-answer');
    await assert.rejects(p.call('agreementBeginAccept', signed), 'a refusal whose answer never arrives is refused');
    assert.equal(protocolOf(b, p).sessionBegin.refusal, undefined);
    b.restart();
    const error = await refusal(p.call('agreementBeginAccept', signed), 'context_generated_at', 'a stale challenge time');
    assert.equal(error.details.status, 409);
    const [lost, resent] = b.sent(BEGIN);
    assert.ok(resent && lost.body.equals(resent.body), 'the restart resends the same begin bytes');
    const begin = protocolOf(b, p).sessionBegin, sent = frontCounts(b);
    assert.deepEqual([begin.refusal, begin.claim], [{ status: 409, error: 'context_generated_at', message: error.message }, undefined]);
    await refusal(p.call('agreementBeginAccept', signed), 'context_generated_at', 'an immediate repeat');
    b.restart();
    assert.equal((await refusal(p.call('agreementBeginAccept', signed), 'context_generated_at', 'a repeat after a restart')).details.status, 409);
    assert.deepEqual(frontCounts(b), sent, 'the saved refusal is thrown again with nothing sent');

    const first = b.purchase();
    await runSteps(b, first, 'agreementBeginAccept');
    const claimed = protocolOf(b, first).sessionBegin, firstRow = rowBytes(b, first), rival = b.purchase(), requestId = 'TEST-rival-begin';
    const proofPayload = { ...claimed.proofPayload, requestId }, buyerProofMessage = `dacs-session-begin:v1:${canonicalize(proofPayload)}`;
    b.seedProtocol(rival.id, { sessionBegin: { requestId, scope: claimed.scope, challengeScope: claimed.challengeScope, proofPayload, buyerProofMessage } });
    await refusal(rival.call('agreementBeginAccept', { buyerProofSignature: b.walletSign(buyerProofMessage) }), 'seller_session_answer_invalid', 'the rival');
    const kept = protocolOf(b, rival).sessionBegin;
    assert.deepEqual([kept.claim, kept.refusal, b.records(rival.id).map(([, record]) => record.answer)], [undefined, undefined, [undefined]], 'the rival keeps no answer');
    assert.equal(rowBytes(b, first), firstRow, 'the first claim is unchanged');
  });

  await t.test('signed seller refusals at bootstrap and identity are saved and replayed without a new send', async (t) => {
    const b = await delegatedBuyerWorld(t);
    const replayed = async (p, step, args, code, saved) => {
      const sent = frontCounts(b);
      await refusal(p.call(step, args), code, `${step}: an immediate repeat`);
      b.restart();
      assert.equal((await refusal(p.call(step, args), code, `${step}: a repeat after a restart`)).details.status, 409);
      assert.deepEqual(frontCounts(b), sent, `${step}: the saved refusal is thrown again with nothing sent`);
      assert.equal(saved().status, 409);
    };
    const p = b.purchase(), identified = await runSteps(b, p, 'agreementIdentity'), delegation = STEP_ARGS.agreementDelegation(b, identified.out);
    b.advanceBoth(600_001);
    const stale = await refusal(p.call('agreementDelegation', delegation), 'context_generated_at', 'a bootstrap past the challenge window');
    assert.equal(stale.details.status, 409);
    assert.deepEqual([protocolOf(b, p).sessionDelegation.bootstrapRefusal, protocolOf(b, p).challenge], [{ status: 409, error: stale.code, message: stale.message }, undefined]);
    await replayed(p, 'agreementDelegation', delegation, 'context_generated_at', () => protocolOf(b, p).sessionDelegation.bootstrapRefusal);

    const q = b.purchase(), bootstrapped = await runSteps(b, q, 'agreementDelegation'), row = protocolOf(b, q);
    const { sessionBegin: begin, sessionDelegation: { payload, signature }, challenge, identity } = row;
    const rivalBody = { requestId: `${begin.requestId}-rival`, scope: begin.scope, claim: begin.claim, sessionNonce: challenge.sessionNonce, delegation: { payload, signature },
      buyerIdentityBundle: attachIdentityPresentation(identity, b.walletSign(identity.message)) };
    assert.equal((await b.post(IDENTITY, canonicalize(rivalBody))).status, 200, 'another identity request takes the bootstrap nonce');
    const used = await refusal(q.call('agreementIdentityAccept', STEP_ARGS.agreementIdentityAccept(b, bootstrapped.out)), 'seller_session_request_conflict', 'a used nonce');
    assert.equal(used.details.status, 409);
    assert.deepEqual([protocolOf(b, q).sessionDelegation.identityRefusal, protocolOf(b, q).sessionCommandCapability], [{ status: 409, error: used.code, message: used.message }, undefined]);
    await replayed(q, 'agreementIdentityAccept', STEP_ARGS.agreementIdentityAccept(b, bootstrapped.out), 'seller_session_request_conflict',
      () => protocolOf(b, q).sessionDelegation.identityRefusal);

    const r = b.purchase(), ready = await runSteps(b, r, 'agreementDelegation'), presentation = STEP_ARGS.agreementIdentityAccept(b, ready.out), sent = b.sent(IDENTITY).length;
    b.gate(IDENTITY, 'unsigned-refusal');
    await refusal(r.call('agreementIdentityAccept', presentation), 'seller_session_answer_invalid', 'an unsigned refusal');
    assert.deepEqual([protocolOf(b, r).sessionDelegation.identityRefusal, protocolOf(b, r).sessionCommandCapability], [undefined, undefined], 'an unsigned refusal is not kept');
    const done = await r.call('agreementIdentityAccept', presentation);
    assert.equal(typeof done.operation.state.protocol.sessionCommandCapability.token, 'string', 'the same request sent again returns the capability');
    assert.equal(b.sent(IDENTITY).length, sent + 2);
  });

  await t.test('a changed local binding is refused before the begin step saves a claim', async (t) => {
    const b = await delegatedBuyerWorld(t), p = b.purchase(), { out } = await runSteps(b, p, 'agreementBeginRequest');
    b.beforeConnect(() => b.setLocal(OTHER_LOCAL));
    await refusal(p.call('agreementBeginAccept', STEP_ARGS.agreementBeginAccept(b, out)), 'tp1_local_binding_changed', 'a changed binding');
    const begin = protocolOf(b, p).sessionBegin;
    assert.deepEqual([frontCounts(b), begin.claim, begin.refusal], [[0, 0, 0, 0], undefined, undefined]);
  });

  await t.test('a delegated purchase refuses both renewal methods without asking for a session signer', async (t) => {
    const b = await delegatedBuyerWorld(t), p = b.purchase();
    await runSteps(b, p, 'agreementDelegation');
    const message = 'this purchase uses a session key held by the seller, so there is no client session key to renew; nothing was signed or sent';
    const counts = () => [b.signerCalls(), b.signatures(), b.records(p.id).length, frontCounts(b)];
    const before = counts(), row = rowBytes(b, p);
    assert.equal((await refusal(p.call('sessionRenewal'), 'invalid_state', 'a renewal request')).message, message);
    assert.deepEqual([counts(), rowBytes(b, p)], [before, row]);
    const { payload } = protocolOf(b, p).sessionDelegation;
    b.seedProtocol(p.id, { pendingSessionDelegation: { payload: { ...payload, sessionPublicKey: 'e'.repeat(64) } } });
    const seeded = rowBytes(b, p), delegationSignature = b.walletSign('TEST renewed delegation'), pending = counts();
    assert.equal((await refusal(p.call('sessionRenewalAccept', { delegationSignature }), 'invalid_state', 'a renewal acceptance')).message, message);
    assert.deepEqual([counts(), rowBytes(b, p), b.signerCalls()], [pending, seeded, 0]);
  });
});
