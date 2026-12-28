// The buyer's private session client against the real delegated seller host. The host answers behind a loopback TLS rig on
// the Listing's endpoint, reached through the real pinned connector, and the buyer keeps its requests in a durable purchase
// row through the real request records. The rig forwards each request to the host and may change the answer first, so each
// refusal below is a real seller answer changed in one way. A refused call returns nothing and leaves no answer snapshot.
import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalize, contentHash, identityBundleHash, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS, TP1_APPROVED_IDENTITY_RECORD, bindTp1Profile, signWireResponse } from '@kynesyslabs/dacs/wire';

// Seller source loads after the kit guard fixture; the purchase fixture installs its admission double before any client source,
// and the adapter capture its resolve hook.
await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { captureDelegatedAdapters } = await import('./helpers/delegated-adapter-capture.mjs');
const { storedWorld } = await import('./helpers/stored-request-fixture.mjs');
const { commandWorld, commandOf, openContext, proposalOf, send: sendToHost } = await import('../../dacs-seller/test/helpers/delegated-command-world.mjs');
const { withOwnKeyObject } = await import('../../dacs-seller/test/helpers/agent-signing.mjs');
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
const { alternateBeginReader, incompleteReader, refuseResumedPayment } = await import('./helpers/approval-reader.mjs');
const { resignedAnswer } = await import('./helpers/resigned-answer.mjs');
const { DEM_DELIVERY_CONTEXT_SOURCE } = await import('../src/dacs/dem-delivery-context-consumer.mjs');
const { createSourceDemoSellerTransport } = await import('../src/dacs/source-demo-seller-transport.mjs');
const { attachIdentityPresentation } = await import('../src/dacs/listing.mjs');
const { setPurchaseAdmission } = await import('./helpers/wire-client-fixture.mjs');
const { AGREEMENT_CONTEXT_SOURCE } = await import('../src/dacs/agreement-context-consumer.mjs');
const { diagnosticProtocolView, protocolView } = await import('../src/dacs/protocol-purchases.mjs');

const { begin: BEGIN, bootstrap: BOOTSTRAP, identity: IDENTITY, commands: COMMANDS } = DACS_SELLER_SESSION_PATHS;
const { contextChallenge: CHALLENGE, context: CONTEXT, proposals: PROPOSALS, state: STATE } = DACS_SELLER_HTTP_PATHS;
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
/** The answer a seller's Base proposal run gives while its responder still works: the seller binds nothing. */
const WAITING = Object.freeze({ disposition: 'waiting', stage: 'lease', reason: 'TEST the responder is still working' });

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
 * bodies no refusal may name. `options` are the command world's.
 */
async function world(t, options) {
  const w = await commandWorld(t, options), store = await storedWorld(t);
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
    endpoint, seller, connector: via, requestRecords: records, admission: { binding, currentLocal: () => rig.local },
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

test('answered command handoffs retain the seller answer class without changing the saved answer', async () => {
  const { answeredHandoffEntry } = await import('../src/dacs/delegated-commands.mjs');
  const { context, contextChallenge, payments } = DACS_SELLER_HTTP_PATHS;
  for (const [route, status, answer, expected] of [
    [context, 200, { disposition: 'present' }, 'result'],
    [context, 409, { error: 'job_closed', message: 'closed' }, 'definite'],
    [context, 408, { error: 'peer_expired', message: 'expired' }, 'unknown'],
    [context, 500, { error: 'operation_uncertain', message: 'uncertain' }, 'unknown'],
    [context, 503, { error: 'seller_effect_pending', message: 'pending' }, 'unknown'],
    [context, 429, { error: 'rate_limited', message: 'wait' }, 'failed-bootstrap'],
    [contextChallenge, 429, { error: 'rate_limited', message: 'wait' }, 'definite'],
    [payments, 503, { error: 'seller_stopped', message: 'stopped', cause: 'explicit_resume_required' }, 'suspended'],
  ]) {
    const outer = { request: { requestId: 'TEST-command' }, result: { answer } };
    const entry = answeredHandoffEntry({ route, stage: 'pending' }, { listingPin: {} }, Buffer.from(JSON.stringify(outer)), status);
    assert.equal(entry.answerClass, expected, `${route} ${status}`);
    assert.equal(entry.stage, 'answered');
    assert.deepEqual(entry.answer, outer);
    if (status !== 200) assert.equal(entry.refusal.status, status);
  }
});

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

  await t.test('a proposal answer is accepted only when the seller signed the planned Agreement hash', async (t) => {
    // The first proposal run of a job answers that the responder still works, so the seller binds nothing; a later proposal of the
    // same job continues the seller's own run, which binds the Agreement.
    let waiting = false;
    const x = await world(t, { onAgent: (agent) => {
      const run = agent.receiveProposal;
      agent.receiveProposal = (...args) => { if (!waiting) return run.apply(agent, args); waiting = false; return WAITING; };
    } });
    const c = x.client();
    // A session of job `n` with its context accepted; `propose(requestId, agreementHash, expectedHash)` sends its proposal with
    // `agreementHash` in the scope and expects `expectedHash`.
    const proposing = async (n) => {
      const s = await openSession(x, c, n);
      await openContext(x.w, s);
      const proposal = await proposalOf(x.w, s);
      return { s, h: proposal.transportIdentity.agreementHash, propose: (requestId, agreementHash, expectedHash) => {
        const body = commandOf(s, { requestId, route: PROPOSALS, payload: proposal, scope: { agreementHash } }), expected = expectedOf(x, s, body);
        return c.command({ body, expected: { ...expected, request: { ...expected.request, agreementHash: expectedHash } } });
      } };
    };
    const first = await proposing(1), { h } = first;
    waiting = true;
    assert.equal((await first.propose('TEST-proposal-1', null, [null, h])).request.agreementHash, null, 'an answer that bound nothing is accepted under the pair');
    assert.equal((await first.propose('TEST-proposal-2', null, [null, h])).request.agreementHash, h, 'an answer that bound the Agreement is accepted under the pair');
    assert.equal((await first.propose('TEST-proposal-3', h, h)).request.agreementHash, h, 'a bound answer to a new request ID is accepted under the bound hash');

    // Another job's answer that bound nothing, its signed request carrying the context scope hash, signed again with the seller's session key.
    const second = await proposing(2), { s } = second;
    waiting = true;
    x.rig.change = async (answer) => {
      const derived = decode(answer.headers[DERIVED]), payload = { ...derived.envelope.payload, agreementHash: s.scope.contextScopeHash };
      const { signature } = x.w.seen.proofOptions.handle.signDelegatedRequest({ jobId: s.jobId, request: payload, generation: s.generation, lease: x.w.spy.signer.at(-1) });
      const peer = await signWireResponse(payload, answer.status, answer.body.toString('utf8'), { signer: { claim: sellerKey.claim, sign: sellerKey.signBytes }, binding: x.binding,
        local: TEST_CONNECTION, purchaseProfile: x.binding.profile, now: x.w.clock.time });
      return { status: answer.status, headers: { [PEER]: peer, [DERIVED]: encode({ ...derived, envelope: { ...derived.envelope, payload, signature } }) }, body: answer.body };
    };
    await refuses(x, second.propose('TEST-proposal-4', null, [null, second.h]), 'seller_command_answer_invalid', 'an answer signed with the context scope hash');
    assertUnanswered(x, 'TEST-proposal-4', UNKNOWN);
    x.rig.change = null;
    // The seller's own answer that bound nothing, repeated to the same request, is refused by a caller expecting the bound hash.
    const unbound = x.rig.relayed.at(-1);
    assert.deepEqual([decode(unbound.headers[DERIVED]).request.agreementHash, decode(unbound.headers[DERIVED]).envelope.payload.agreementHash], [null, second.h]);
    x.rig.gate = () => unbound;
    await refuses(x, second.propose('TEST-proposal-4', null, second.h), 'seller_command_answer_invalid', 'an answer that bound nothing under the bound hash');
    assertUnanswered(x, 'TEST-proposal-4', UNKNOWN);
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

  await t.test('a delegated begin, bootstrap, identity and context command complete without reading the endpoint proof', async (t) => {
    const b = await delegatedBuyerWorld(t), p = b.purchase({ agreementContext: DEM_DELIVERY_CONTEXT_SOURCE });
    await runSteps(b, p);
    await p.call('agreementContextAccept');
    assert.ok(b.sent(COMMANDS).length > 0, 'a context command reached the seller');
    assert.equal(b.endpointProofCalls(), 0, 'the throwing endpoint proof resolver is never called');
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
    await refusal(p.call('agreementIdentity', { address: b.address }), 'seller_delegation_invalid');
    assert.deepEqual([rowBytes(b, p), b.signatures(), b.records(p.id).length, frontCounts(b)], [row, 0, 0, [0, 0, 0, 0]]);
  });

  await t.test('a resolver that is not a function is a TypeError', () => {
    const options = { authority: 'TEST-resolver-check', sessionPolicyFor: () => ({}), endpointProofFor: () => ({}), effectBoundary: { signerFor() {} } };
    assert.doesNotThrow(() => createSourceDemoSellerTransport(options));
    assert.throws(() => createSourceDemoSellerTransport({ ...options, delegatedCommandsFor: { endpoint: 'TEST' } }), TypeError);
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
      b.setEndpoint(() => ({ endpoint: listed, approval: b.reader }));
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
    // The identity step ends with the context challenge command.
    assert.deepEqual(frontCounts(b), [1, 1, 1, 1]);
    const resultOf = { agreementBeginRequest: (r) => r.message, agreementBeginAccept: (r) => r.claim, agreementIdentity: (r) => r.delegation.message,
      agreementDelegation: (r) => r.message, agreementIdentityAccept: (r) => canonicalize(r.operation.state.protocol.sessionCommandCapability) };
    const repeatAll = async (leg) => {
      for (const step of STEPS) assert.equal(resultOf[step](await p.call(step, args[step])), resultOf[step](out[step]), `${leg}: ${step} returns its saved result`);
      assert.deepEqual(frontCounts(b), [1, 1, 1, 1], `${leg}: nothing is sent again`);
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
    await runSteps(b, rival, 'agreementBeginRequest');
    const { approvalSnapshot } = protocolOf(b, rival).sessionBegin;
    b.seedProtocol(rival.id, { sessionBegin: { requestId, scope: claimed.scope, challengeScope: claimed.challengeScope, proofPayload, buyerProofMessage, approvalSnapshot } });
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
});

// ---- The context steps of a delegated purchase ----
/** The commands the front received for Base route `route`, optionally only those under request ID `requestId`. */
const commandsTo = (b, route, requestId) => b.sent(COMMANDS).filter((request) => bodyOf(request).body.route === route && (requestId === undefined || bodyOf(request).requestId === requestId));
const entryOf = (b, p, field) => { const saved = protocolOf(b, p); return saved.delegatedCommandHandoffs[saved[field].requestId]; };
const recordOf = (b, p, field) => b.records(p.id).find(([key]) => key === `session:${protocolOf(b, p)[field].requestId}`)[1];
/** A purchase of `source` (the world's default DEM delivery context) taken through the identity step; returns it and the steps' arguments. */
async function identified(b, source = DEM_DELIVERY_CONTEXT_SOURCE) {
  const p = b.purchase({ agreementContext: source }), { args } = await runSteps(b, p);
  return { p, args };
}
const CLOSED_JOB = () => ({ error: 'context_job_closed', message: 'TEST the context job is closed' });

test('the buyer accepts a delegated seller context through two commands', async (t) => {
  await t.test('the context step takes no signature and sends two closed commands', async (t) => {
    const b = await delegatedBuyerWorld(t), { p } = await identified(b), signatures = b.signatures();
    await p.call('agreementContextAccept');
    assert.equal(b.signatures(), signatures, 'the context step takes no wallet signature');
    const sent = b.sent(COMMANDS).map(bodyOf), saved = protocolOf(b, p);
    assert.deepEqual(sent.map((body) => body.body.route), [CHALLENGE, CONTEXT]);
    assert.deepEqual(sent.map((body) => body.requestId), [saved.contextChallenge.requestId, saved.contextAcceptance.requestId]);
    assert.ok(saved.sessionCommandCapability.expiresAt < saved.sessionBegin.scope.expiresAt, 'the identity answer names a shorter expiry');
    for (const body of sent) {
      assert.deepEqual(Object.keys(body).sort(), ['body', 'bodyHash', 'capability', 'delegation', 'requestId', 'scope']);
      assert.deepEqual(body.body, { route: body.body.route, jobId: saved.sessionBegin.scope.jobId, payload: {} });
      assert.deepEqual(body.scope, { ...saved.sessionBegin.scope, route: body.body.route });
      assert.deepEqual([body.scope.agreementHash, body.scope.expiresAt], [null, saved.sessionBegin.scope.expiresAt]);
      assert.equal(body.bodyHash, sha256Hex(canonicalize(without(body, 'bodyHash'))));
      assert.deepEqual([body.capability, body.delegation], [saved.sessionCommandCapability.token, { payload: saved.sessionDelegation.payload, signature: saved.sessionDelegation.signature }]);
    }
  });

  await t.test('the context answer is accepted without the buyer\'s own provider', async (t) => {
    let providerCalls = 0;
    const operatorContext = { authority: 'test-operator-context', resolve: async () => { providerCalls++; return { disposition: 'absent', reason: 'TEST never asked' }; } };
    const b = await delegatedBuyerWorld(t, { operatorContext }), p = b.purchase({ agreementContext: AGREEMENT_CONTEXT_SOURCE }), beganAt = b.now();
    const { args } = await runSteps(b, p, 'agreementIdentityAccept', { agreementDelegation: () => b.advanceBoth(60_000) });
    await p.call('agreementContextAccept');
    const saved = protocolOf(b, p), { resolved } = saved.contextAcceptance;
    assert.equal(resolved.disposition, 'present', resolved.reason);
    assert.deepEqual(resolved.input.buyer.identityBundle, saved.buyerBundle, 'the presentation the seller stored is the accepted one');
    assert.deepEqual(Object.keys(resolved.scope).sort(), ['buyer', 'buyerBundleHash', 'generatedAt', 'jobId', 'listingPin', 'payee', 'price', 'rail', 'seller', 'source', 'wallet']);
    assert.deepEqual([resolved.scope.buyerBundleHash, resolved.scope.generatedAt, saved.challengeScope.generatedAt], [identityBundleHash(saved.buyerBundle), beganAt, beganAt]);
    await p.call('agreementPlan', { signature: args.agreementIdentityAccept.presentationSignature });
    const planned = protocolOf(b, p);
    assert.deepEqual([providerCalls, planned.stage, planned.agreementContext.authority], [0, 'agreement-signing', b.host.native.sellerKey.claim]);
  });

  await t.test('a changed seller endpoint or a missing capability stops the context commands before anything is sent', async (t) => {
    const b = await delegatedBuyerWorld(t), listed = b.host.native.listing.seller.publicEndpoint;
    const unchanged = async (p, call, code, leg) => {
      const row = rowBytes(b, p), sent = frontCounts(b), records = b.records(p.id).length;
      const error = await refusal(call(), code, leg);
      assert.deepEqual([rowBytes(b, p), frontCounts(b), b.records(p.id).length], [row, sent, records], `${leg}: nothing is recorded, saved or sent`);
      return error;
    };
    const p = (await identified(b)).p;
    b.setEndpoint(() => ({ endpoint: 'https://other-seller.invalid/dacs' }));
    await unchanged(p, () => p.call('agreementContextAccept'), 'seller_agent_changed', 'an endpoint changed after identity');
    assert.equal(protocolOf(b, p).contextAcceptance, undefined);
    b.setEndpoint(() => ({ endpoint: listed, approval: b.reader }));

    // The process stops after the request records admit the challenge command and before its ID is saved; the endpoint then changes.
    const q = b.purchase({ agreementContext: AGREEMENT_CONTEXT_SOURCE }), earlier = await runSteps(b, q, 'agreementDelegation'), signed = STEP_ARGS.agreementIdentityAccept(b, earlier.out);
    b.failWrites(({ event }) => event === 'protocol_seller_command_saved');
    await assert.rejects(q.call('agreementIdentityAccept', signed), /TEST the process stops/);
    b.failWrites(null);
    b.restart();
    b.setEndpoint(() => ({ endpoint: 'https://other-seller.invalid/dacs' }));
    await unchanged(q, () => q.call('agreementIdentityAccept', signed), 'seller_agent_changed', 'a restart after the capability with a changed endpoint');
    assert.deepEqual([typeof protocolOf(b, q).sessionCommandCapability.token, protocolOf(b, q).contextChallenge], ['string', undefined]);
    b.setEndpoint(() => ({ endpoint: listed, approval: b.reader }));
    // The admitted request was never sent: the step completes with one challenge under a new ID.
    const challenges = commandsTo(b, CHALLENGE).length;
    await q.call('agreementIdentityAccept', signed);
    assert.deepEqual([commandsTo(b, CHALLENGE).length - challenges, typeof protocolOf(b, q).contextChallenge.answer], [1, 'object']);

    const r = b.purchase({ agreementContext: AGREEMENT_CONTEXT_SOURCE }), bootstrapped = await runSteps(b, r, 'agreementDelegation'), { identity, challenge } = protocolOf(b, r);
    b.seedProtocol(r.id, { buyerBundle: attachIdentityPresentation(identity, b.walletSign(bootstrapped.out.agreementDelegation.message)), contextChallenge: { answer: challenge } });
    const error = await unchanged(r, () => r.call('agreementContextAccept'), 'invalid_state', 'a row with no capability');
    assert.equal(error.message, 'this purchase has no saved seller capability; nothing was sent');
  });

  await t.test('the context step refuses when buyer access is closed', async (t) => {
    const b = await delegatedBuyerWorld(t), { p } = await identified(b), row = rowBytes(b, p), sent = frontCounts(b);
    b.setBuyerAccessClosed(true);
    await refusal(p.call('agreementContextAccept'), 'buyer_access_closed', 'closed buyer access');
    assert.deepEqual([rowBytes(b, p), frontCounts(b)], [row, sent]);
  });

  // On purchase `p`'s stored row, the unwrapped step refuses `code` under `close()` before any read, write, record or send, and leaves
  // no suspension; under `open()` the same call with the same argument completes with one context send.
  const directGuard = async (b, p, [close, open], code, leg) => {
    const argument = b.stored(p.id), row = rowBytes(b, p), counts = effectCounts(b, p), contexts = commandsTo(b, CONTEXT).length;
    close();
    await refusal(b.internalProtocol.sessionContextAccept(argument), code, leg).finally(open);
    assert.deepEqual([rowBytes(b, p), effectCounts(b, p), protocolOf(b, p).sellerSuspension], [row, counts, undefined], `${leg}: nothing was read, written, recorded or sent`);
    await b.internalProtocol.sessionContextAccept(argument);
    assert.deepEqual([commandsTo(b, CONTEXT).length, protocolOf(b, p).contextAcceptance.resolved.disposition], [contexts + 1, 'present'], `${leg}: the open control completes`);
  };

  await t.test('the context step\'s own buyer-access check refuses a buyer closed after the purchase started', async (t) => {
    const b = await delegatedBuyerWorld(t), { p } = await identified(b);
    await directGuard(b, p, [() => b.setBuyerAccessClosed(true), () => b.setBuyerAccessClosed(false)], 'buyer_access_closed', 'closed buyer access');
  });

  await t.test('the context step\'s own open check refuses a held admission and a stopped host before any read, write or send', async (t) => {
    const b = await delegatedBuyerWorld(t);
    await directGuard(b, (await identified(b)).p, [() => setPurchaseAdmission('held'), () => setPurchaseAdmission('testnet-tp1')], 'profile_not_admitted', 'a held admission');
    await directGuard(b, (await identified(b)).p, [() => b.setStopped(true), () => b.setStopped(false)], 'writes_stopped', 'a stopped host');
  });

  await t.test('the context step refuses before its predecessors and accepts a DEM-delivery purchase', async (t) => {
    const b = await delegatedBuyerWorld(t), early = b.purchase({ agreementContext: AGREEMENT_CONTEXT_SOURCE });
    await runSteps(b, early, 'agreementDelegation');
    const row = rowBytes(b, early), sent = frontCounts(b);
    const before = await refusal(early.call('agreementContextAccept'), 'invalid_state', 'before the identity step');
    assert.deepEqual([before.message, rowBytes(b, early), frontCounts(b)], ['accept the identity presentation first; nothing was sent', row, sent]);

    const { p, args } = await identified(b, DEM_DELIVERY_CONTEXT_SOURCE), contexts = commandsTo(b, CONTEXT).length;
    await p.call('agreementContextAccept');
    const accepted = commandsTo(b, CONTEXT).slice(contexts), { resolved } = protocolOf(b, p).contextAcceptance;
    assert.deepEqual([accepted.length, bodyOf(accepted[0]).body.payload], [1, {}]);
    assert.equal(resolved.disposition, 'present', resolved.reason);
    assert.deepEqual(resolved.input.buyer.identityBundle, protocolOf(b, p).buyerBundle);
    await p.call('agreementPlan', { signature: args.agreementIdentityAccept.presentationSignature });
    const { source, authority } = protocolOf(b, p).agreementContext;
    assert.deepEqual([source, authority, commandsTo(b, CONTEXT).length], [DEM_DELIVERY_CONTEXT_SOURCE, 'TEST-delegated-buyer-context', contexts + 1]);

    const plain = b.purchase();
    await runSteps(b, plain);
    const other = await refusal(plain.call('agreementContextAccept'), 'invalid_state', 'a purchase with no context profile');
    assert.deepEqual([other.message, commandsTo(b, CONTEXT).length], ['this purchase has no seller context step; nothing was sent', contexts + 1]);
  });

  await t.test('a context challenge with another nonce is refused and holds the step', async (t) => {
    const b = await delegatedBuyerWorld(t), p = b.purchase({ agreementContext: AGREEMENT_CONTEXT_SOURCE }), { out } = await runSteps(b, p, 'agreementDelegation');
    const signed = STEP_ARGS.agreementIdentityAccept(b, out), saved = () => protocolOf(b, p);
    const otherNonce = (answer) => ({ ...answer, sessionNonce: answer.sessionNonce.startsWith('a') ? 'b'.repeat(64) : 'a'.repeat(64) });
    b.changeNext(CHALLENGE, resignedAnswer(b, otherNonce));
    const message = 'the seller\'s context challenge differs from the saved challenge; no context was accepted';
    for (const leg of ['the first answer', 'an immediate repeat', 'a repeat after a restart']) {
      if (leg === 'a repeat after a restart') b.restart();
      assert.equal((await refusal(p.call('agreementIdentityAccept', signed), 'seller_challenge_invalid', leg)).message, message);
      assert.deepEqual([commandsTo(b, CHALLENGE).length, saved().contextChallenge.answer], [1, undefined], `${leg}: one send and no saved challenge`);
    }
    const [{ host }] = b.relayed(CHALLENGE), entry = entryOf(b, p, 'contextChallenge');
    assert.equal(json(host.body).result.answer.sessionNonce, saved().challenge.sessionNonce, 'the host answered the saved nonce');
    assert.deepEqual([entry.stage, entry.answer.result.answer], ['answered', otherNonce(json(host.body).result.answer)]);
    const contexts = commandsTo(b, CONTEXT).length, records = b.records(p.id).length;
    assert.equal((await refusal(p.call('agreementContextAccept'), 'invalid_state', 'the held context step')).message, 'accept the identity presentation first; nothing was sent');
    assert.deepEqual([commandsTo(b, CONTEXT).length, b.records(p.id).length, saved().contextAcceptance], [contexts, records, undefined]);
    const control = (await identified(b)).p;
    assert.equal(protocolOf(b, control).contextChallenge.answer.sessionNonce, protocolOf(b, control).challenge.sessionNonce, 'an unchanged answer is saved');
  });

  await t.test('an expired context challenge is refused and holds the step', async (t) => {
    const b = await delegatedBuyerWorld(t), held = async (shift) => {
      const p = b.purchase({ agreementContext: AGREEMENT_CONTEXT_SOURCE }), { out } = await runSteps(b, p, 'agreementDelegation');
      b.changeNext(CHALLENGE, resignedAnswer(b, (answer) => ({ ...answer, expiresAt: b.now() + shift })));
      return { p, signed: STEP_ARGS.agreementIdentityAccept(b, out) };
    };
    const { p, signed } = await held(0), message = 'the seller challenge answer is not a 64-hex nonce with an expiry ahead; nothing was signed';
    assert.equal((await refusal(p.call('agreementIdentityAccept', signed), 'seller_challenge_invalid', 'an expired answer')).message, message);
    assert.deepEqual([protocolOf(b, p).contextChallenge.answer, entryOf(b, p, 'contextChallenge').stage], [undefined, 'answered']);
    const sends = commandsTo(b, CHALLENGE).length;
    b.restart();
    assert.equal((await refusal(p.call('agreementIdentityAccept', signed), 'seller_challenge_invalid', 'a repeat after a restart')).message, message);
    assert.equal(commandsTo(b, CHALLENGE).length, sends, 'the repeat replays the saved answer');
    await refusal(p.call('agreementContextAccept'), 'invalid_state', 'the held context step');
    assert.equal(commandsTo(b, CONTEXT).length, 0);
    const boundary = await held(1);
    await boundary.p.call('agreementIdentityAccept', boundary.signed);
    assert.equal(protocolOf(b, boundary.p).contextChallenge.answer.expiresAt, b.now() + 1, 'an expiry one millisecond ahead is accepted');
  });

  await t.test('the context step refuses a purchase that has moved past the identity step', async (t) => {
    const b = await delegatedBuyerWorld(t), { p, args } = await identified(b);
    await p.call('agreementContextAccept');
    const effects = () => [b.storeCalls().writes, b.sent(COMMANDS).length, b.records(p.id).length], accepted = effects();
    assert.equal((await b.internalProtocol.sessionContextAccept(b.stored(p.id))).operation.id, p.id);
    assert.deepEqual(effects(), accepted, 'the control repeat returns the saved step with nothing written or sent');
    await p.call('agreementPlan', { signature: args.agreementIdentityAccept.presentationSignature });
    assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage], ['agreement_pending', 'agreement-signing']);
    const row = rowBytes(b, p), planned = effects();
    const error = await refusal(b.internalProtocol.sessionContextAccept(b.stored(p.id)), 'invalid_state', 'after planning');
    assert.deepEqual([error.message, rowBytes(b, p), effects()], ['DACS purchase step is agreement-signing', row, planned]);
  });

  await t.test('the context step refuses a wrong token, held admission and a stopped host', async (t) => {
    const b = await delegatedBuyerWorld(t), { p } = await identified(b), wrong = { operationId: p.id, token: `TEST-wrong-token-${'x'.repeat(24)}` };
    const row = rowBytes(b, p), sent = frontCounts(b), records = b.records(p.id).length;
    await assert.rejects(b.service.agreementContextAccept(wrong), 'a wrong token is refused');
    b.setStopped(true);
    await refusal(b.service.agreementContextAccept(wrong), 'writes_stopped', 'a stopped host and a wrong token').finally(() => b.setStopped(false));
    const reads = b.storeCalls().reads;
    setPurchaseAdmission('held');
    await refusal(p.call('agreementContextAccept'), 'profile_not_admitted', 'a held admission').finally(() => setPurchaseAdmission('testnet-tp1'));
    assert.deepEqual([rowBytes(b, p), b.storeCalls().reads], [row, reads], 'a wrong token or a held admission reads and changes nothing');
    const kept = () => canonicalize(['contextChallenge', 'contextAcceptance', 'delegatedCommandHandoffs', 'buyerBundle', 'sessionCommandCapability', 'sessionDelegation'].map((name) => protocolOf(b, p)[name] ?? null));
    const before = kept(), suspended = () => b.events(p.id).filter((event) => event.type === 'seller_suspended');
    b.setStopped(true);
    await refusal(p.call('agreementContextAccept'), 'writes_stopped', 'a stopped host');
    const suspension = protocolOf(b, p).sellerSuspension;
    assert.deepEqual([suspension.cause, suspension.path, suspended().length], ['writes_stopped', null, 1]);
    await refusal(p.call('agreementContextAccept'), 'writes_stopped', 'a second stopped call').finally(() => b.setStopped(false));
    assert.deepEqual([protocolOf(b, p).sellerSuspension.id, suspended().length, kept()], [suspension.id, 1, before], 'the suspension is the only change');
    assert.deepEqual([frontCounts(b), b.records(p.id).length], [sent, records], 'nothing is recorded or sent');
  });

  await t.test('the context commands are sent once and replayed after a restart', async (t) => {
    const b = await delegatedBuyerWorld(t), { p, args } = await identified(b);
    await p.call('agreementContextAccept');
    const results = async () => [canonicalize((await p.call('agreementIdentityAccept', args.agreementIdentityAccept)).operation.state.protocol.contextChallenge),
      canonicalize((await p.call('agreementContextAccept')).operation.state.protocol.contextAcceptance)];
    const first = await results();
    b.restart();
    assert.deepEqual(await results(), first, 'a repeat after a restart returns the saved results');
    assert.deepEqual([commandsTo(b, CHALLENGE).length, commandsTo(b, CONTEXT).length], [1, 1], 'each command was sent once');
    const header = b.relayed(CONTEXT)[0].answer.headers[DERIVED];
    assert.ok(Buffer.byteLength(header) <= 8192, 'the derived request header is within its bound');
    assert.equal(recordOf(b, p, 'contextAcceptance').answer.headers[DERIVED], header, 'the stored answer keeps the whole header');

    const q = b.purchase({ agreementContext: AGREEMENT_CONTEXT_SOURCE }), earlier = await runSteps(b, q, 'agreementDelegation'), signed = STEP_ARGS.agreementIdentityAccept(b, earlier.out);
    b.gate(CHALLENGE, 'lose-answer');
    await assert.rejects(q.call('agreementIdentityAccept', signed), 'a challenge answer that never arrives is refused');
    assert.equal(protocolOf(b, q).contextChallenge.answer, undefined);
    b.restart();
    await q.call('agreementIdentityAccept', signed);
    const [lost, resent, more] = commandsTo(b, CHALLENGE, protocolOf(b, q).contextChallenge.requestId);
    assert.ok(resent && !more && lost.body.equals(resent.body), 'the restart resends the saved challenge once');
    assert.equal(protocolOf(b, q).contextChallenge.answer.sessionNonce, protocolOf(b, q).challenge.sessionNonce);
  });

  await t.test('a signed seller refusal of a context command is saved and replayed without a second send', async (t) => {
    const b = await delegatedBuyerWorld(t);
    for (const source of [AGREEMENT_CONTEXT_SOURCE, DEM_DELIVERY_CONTEXT_SOURCE]) {
      const { p } = await identified(b, source), sends = () => commandsTo(b, CONTEXT, protocolOf(b, p).contextAcceptance.requestId).length;
      b.changeNext(CONTEXT, resignedAnswer(b, CLOSED_JOB, 409));
      for (const leg of [`${source}: the first send`, `${source}: an immediate repeat`, `${source}: a repeat after a restart`]) {
        if (leg.endsWith('a restart')) b.restart();
        const error = await refusal(p.call('agreementContextAccept'), CLOSED_JOB().error, leg);
        assert.deepEqual([error.name, error.message, error.details], ['OperationError', CLOSED_JOB().message, { status: 409 }], `${leg}: the seller's signed refusal is thrown`);
        const entry = entryOf(b, p, 'contextAcceptance');
        assert.deepEqual([entry.stage, entry.refusal, entry.answer.result.answer, protocolOf(b, p).contextAcceptance.resolved, sends()], ['answered', { status: 409, ...CLOSED_JOB() }, CLOSED_JOB(), undefined, 1],
          `${leg}: the refusal is saved on the entry and the command was sent once`);
      }
      assert.equal(typeof recordOf(b, p, 'contextAcceptance').answer, 'object', `${source}: the request records keep the refused answer`);
    }
  });

  // The host's next answer on a route with its result replaced by `replace(answer)`, signed again under `status` by the seller's own key.
  const signedRefusalAnswer = (b, replace, status = 200) => async (answer) => {
    const derived = decode(answer.headers['x-dacs-derived-request']), outer = json(answer.body), { binding } = b.admission, { sellerKey } = b.host.native;
    const text = canonicalize({ ...outer, result: { answer: replace(outer.result.answer) } });
    const peer = await signWireResponse(derived.envelope.payload, status, text, { signer: { claim: sellerKey.claim, sign: (bytes) => sellerKey.sign(bytes) }, binding,
      local: b.admission.currentLocal(), purchaseProfile: binding.profile, now: b.now() });
    return { status, headers: { ...answer.headers, 'x-dacs-seller-peer': peer }, body: Buffer.from(text) };
  };

  for (const route of [CHALLENGE, CONTEXT]) {
    for (const status of [400, 403, 409, 429, 500, 503]) {
      const closed = route === CONTEXT && status === 409;
      const title = closed ? 'a saved 409 context_job_closed ends bootstrap and is replayed without sending'
        : `a saved ${status} answer on ${route} is replayed without sending or ending bootstrap`;
      await t.test(title, async (t) => {
        const b = await delegatedBuyerWorld(t), p = b.purchase({ agreementContext: AGREEMENT_CONTEXT_SOURCE });
        const { out } = await runSteps(b, p, 'agreementDelegation');
        const signed = STEP_ARGS.agreementIdentityAccept(b, out);
        if (route === CONTEXT) await p.call('agreementIdentityAccept', signed);
        const rejected = status >= 500 ? { error: 'seller_effect_pending', message: 'TEST the effect is pending' } : CLOSED_JOB();
        b.changeNext(route, signedRefusalAnswer(b, () => rejected, status));
        const step = route === CHALLENGE ? 'agreementIdentityAccept' : 'agreementContextAccept';
        await refusal(p.call(step, signed), rejected.error, 'the first send');
        const field = route === CHALLENGE ? 'contextChallenge' : 'contextAcceptance';
        const requestId = protocolOf(b, p)[field].requestId, saved = canonicalize(entryOf(b, p, field)), sent = frontCounts(b);
        const signatures = b.signatures();
        for (const restart of [false, true]) {
          if (restart) b.restart();
          await p.call('protocolRecheck');
          const error = await refusal(p.call(step, signed), rejected.error, 'the saved refusal');
          assert.equal(error.details.status, status);
          const row = rowBytes(b, p), asked = route === CONTEXT && status >= 500;
          if (asked) {
            // An unsettled context answer is asked once more by the plan call, under a new ID that records the newest saved one.
            const newest = protocolOf(b, p)[field].requestId;
            b.changeNext(route, signedRefusalAnswer(b, () => rejected, status));
            await refusal(p.call('agreementPlan', { signature: signed.presentationSignature }), 'invalid_state', 'the answer is still unsettled');
            const again = protocolOf(b, p)[field].requestId;
            assert.notEqual(again, newest);
            assert.equal(protocolOf(b, p).delegatedCommandHandoffs[again].reaskOf, newest, 'the new command records the one it asks again');
            assert.deepEqual(frontCounts(b), [sent[0], sent[1], sent[2], sent[3] + 1], 'only the one new command was sent');
            sent[3] += 1;
            assert.equal(commandsTo(b, route, newest).length, 1, 'the saved command was never resent');
          } else {
            await refusal(p.call('agreementPlan', { signature: signed.presentationSignature }), closed ? 'context_job_closed' : 'invalid_state', 'no accepted context');
            assert.equal(rowBytes(b, p), row, 'planning neither sends nor changes the purchase');
            assert.equal(protocolOf(b, p)[field].requestId, requestId);
            assert.equal(commandsTo(b, route, requestId).length, 1, 'the saved command was never resent');
            assert.deepEqual(frontCounts(b), sent, 'no new command or session request was sent');
          }
          const current = protocolOf(b, p);
          assert.equal(canonicalize(current.delegatedCommandHandoffs[requestId]), saved);
          assert.deepEqual([b.stored(p.id).status, current.stage, current.bootstrapEnd, current.planned], closed
            ? ['agreement_rejected', 'bootstrap-failed', { kind: 'failed-bootstrap', code: 'context_job_closed', status: 409 }, undefined]
            : ['agreement_pending', 'identity', undefined, undefined]);
          assert.equal(b.signatures(), signatures, 'no wallet prompt was added');
        }
      });
    }
  }

  await t.test('the capability token appears in no view, event or refusal', async (t) => {
    const b = await delegatedBuyerWorld(t), { p, args } = await identified(b), refusals = [];
    const search = (q, leg) => {
      const row = b.stored(q.id), token = row.state.protocol.sessionCommandCapability.token;
      const shown = JSON.stringify([protocolView(row), diagnosticProtocolView(row), b.events(q.id), refusals.map((error) => [error.message, String(error.cause?.message ?? '')])]);
      for (const form of [token, Buffer.from(token).toString('base64url')]) assert.ok(!shown.includes(form), `${leg}: no view, event or refusal names the token`);
      for (const entry of Object.values(row.state.protocol.delegatedCommandHandoffs)) assert.equal(entry.capabilityRef, sha256Hex(token), `${leg}: the entry names the token by its hash`);
    };
    search(p, 'after the identity step');
    await p.call('agreementContextAccept');
    search(p, 'after the context step');
    await p.call('agreementPlan', { signature: args.agreementIdentityAccept.presentationSignature });
    search(p, 'after planning');
    const early = b.purchase({ agreementContext: AGREEMENT_CONTEXT_SOURCE });
    await runSteps(b, early, 'agreementDelegation');
    refusals.push(await refusal(early.call('agreementContextAccept'), 'invalid_state', 'before the identity step'));
    const { p: q } = await identified(b);
    b.changeNext(CONTEXT, resignedAnswer(b, CLOSED_JOB, 409));
    refusals.push(await refusal(q.call('agreementContextAccept'), CLOSED_JOB().error, 'a signed refusal'));
    search(p, 'after the refusals');
    search(q, 'the refused purchase');
  });

  await t.test('a slow context answer is accepted', async (t) => {
    const b = await delegatedBuyerWorld(t), { p } = await identified(b);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const held = b.holdNext(CONTEXT), call = p.call('agreementContextAccept');
    call.catch(() => {});
    await held.reached;
    t.mock.timers.tick(20000);
    held.release();
    await call;
    assert.equal(protocolOf(b, p).contextAcceptance.resolved.disposition, 'present');
    assert.deepEqual([b.deadlines(CHALLENGE), b.deadlines(CONTEXT)], [[15000], [240000]]);
  });

  await t.test('a changed signed answer is refused before it is kept', async (t) => {
    const b = await delegatedBuyerWorld(t), { p } = await identified(b);
    b.changeNext(CONTEXT, derivedAs(flippedSignature));
    await refusal(p.call('agreementContextAccept'), 'peer_signature_invalid', 'a flipped envelope signature');
    const entry = entryOf(b, p, 'contextAcceptance');
    assert.deepEqual([entry.stage, entry.answer, protocolOf(b, p).contextAcceptance.resolved, recordOf(b, p, 'contextAcceptance').answer], ['pending', undefined, undefined, undefined]);
    await p.call('agreementContextAccept');
    assert.deepEqual([commandsTo(b, CONTEXT, protocolOf(b, p).contextAcceptance.requestId).length, entryOf(b, p, 'contextAcceptance').stage], [2, 'answered'], 'the same request is sent again');
  });

  await t.test('a repeated context step replays an unsettled signed answer without sending the command again', async (t) => {
    const b = await delegatedBuyerWorld(t), { p } = await identified(b);
    b.changeNext(CONTEXT, resignedAnswer(b, () => ({ error: 'seller_effect_pending', message: 'TEST the seller effect is pending' }), 503));
    const send = async (leg) => {
      const error = await refusal(p.call('agreementContextAccept'), 'seller_effect_pending', leg);
      assert.deepEqual([error.message, error.details], ['TEST the seller effect is pending', { status: 503 }], `${leg}: the saved answer is thrown`);
    };
    await send('the first send');
    const requestId = protocolOf(b, p).contextAcceptance.requestId;
    assert.deepEqual([entryOf(b, p, 'contextAcceptance').stage, entryOf(b, p, 'contextAcceptance').answerClass], ['answered', 'unknown'], 'the unsettled answer is kept with its class');
    await send('an immediate repeat');
    b.restart();
    await send('a repeat after a restart');
    assert.equal(commandsTo(b, CONTEXT, requestId).length, 1, 'the saved answer is replayed without a send');
  });
});

test('a delegated command survives a crash on either side of its answer save', async (t) => {
  const answeredEvents = (b, p) => b.events(p.id).filter((event) => event.type === 'protocol_seller_command_answered' && event.data.route === CONTEXT);

  await t.test('cut A: a verified answer lost before its save is fetched again', async (t) => {
    const b = await delegatedBuyerWorld(t), { p } = await identified(b);
    b.failWrites((change) => change.event === 'protocol_seller_command_answered' && change.data.route === CONTEXT);
    await assert.rejects(p.call('agreementContextAccept'), /TEST the process stops/);
    b.failWrites(null);
    b.restart();
    assert.deepEqual([entryOf(b, p, 'contextAcceptance').stage, recordOf(b, p, 'contextAcceptance').answer], ['pending', undefined], 'nothing is saved and no answer is stored');
    await p.call('agreementContextAccept');
    const [lost, resent] = commandsTo(b, CONTEXT, protocolOf(b, p).contextAcceptance.requestId);
    assert.ok(resent && lost.body.equals(resent.body), 'the restart sends the same bytes again');
    assert.deepEqual([answeredEvents(b, p).length, typeof recordOf(b, p, 'contextAcceptance').answer], [1, 'object'], 'one save and one stored answer');
  });

  await t.test('cut B: a saved answer is replayed without a send', async (t) => {
    const b = await delegatedBuyerWorld(t), { p } = await identified(b);
    // The request records' answer store fails, then the process stops before the context result is saved.
    b.failWrites(({ state: { protocol }, event }) => event === 'protocol_seller_context_accepted'
      || protocol.sellerRequests?.[`session:${protocol.contextAcceptance?.requestId}`]?.answer !== undefined);
    await assert.rejects(p.call('agreementContextAccept'), /TEST the process stops/);
    b.failWrites(null);
    b.restart();
    const { attempts } = recordOf(b, p, 'contextAcceptance');
    assert.deepEqual([entryOf(b, p, 'contextAcceptance').stage, recordOf(b, p, 'contextAcceptance').answer], ['answered', undefined]);
    await p.call('agreementContextAccept');
    assert.deepEqual([commandsTo(b, CONTEXT).length, recordOf(b, p, 'contextAcceptance').attempts, answeredEvents(b, p).length], [1, attempts, 1], 'no send and no new attempt');
    assert.equal(protocolOf(b, p).contextAcceptance.resolved.disposition, 'present');
  });

  await t.test('two callers with one context ID leave one entry and one answer', async (t) => {
    const b = await delegatedBuyerWorld(t), { p } = await identified(b), held = b.holdNext(CONTEXT);
    const first = p.call('agreementContextAccept');
    await held.reached;
    await p.call('agreementContextAccept');
    held.release();
    await first;
    const entries = Object.values(protocolOf(b, p).delegatedCommandHandoffs).filter((entry) => entry.route === CONTEXT), [one, two] = commandsTo(b, CONTEXT);
    assert.deepEqual([entries.length, entries[0].stage, answeredEvents(b, p).length], [1, 'answered', 1], 'one entry and one saved answer');
    assert.ok(two && one.body.equals(two.body), 'both callers sent the same stored bytes');
  });
});

test('a handoff row exactly at its 64 MiB total is stored and read back whole after a restart and one more code unit is refused', async (t) => {
  const b = await delegatedBuyerWorld(t), TOTAL = 64 * 1024 * 1024, ANSWER_RESERVE = 524288, FILLER_BODY = 'A'.repeat(1024);
  const shell = canonicalize({ request: null, result: { answer: '' } }).length;
  // A purchase whose handoff entries, with the context command's reserve, total `TOTAL + over` code units once it is admitted.
  const filled = async (over) => {
    const { p } = await identified(b), saved = protocolOf(b, p), entries = saved.delegatedCommandHandoffs;
    const counted = Object.values(entries).reduce((sum, entry) => sum + entry.bodyB64.length + canonicalize(entry.answer).length, 0);
    // The context command is the challenge command with the other route in its scope and its body.
    const contextText = canonicalize(saved.contextChallenge.body).length + 2 * (CONTEXT.length - CHALLENGE.length), reserve = Math.ceil((contextText * 4) / 3) + ANSWER_RESERVE;
    const answer = 'B'.repeat(TOTAL - counted - reserve - FILLER_BODY.length - shell + over);
    b.seedProtocol(p.id, { delegatedCommandHandoffs: { ...entries, 'TEST-filler': { route: CHALLENGE, stage: 'answered', bodyB64: FILLER_BODY, answer: { request: null, result: { answer } } } } });
    return p;
  };
  const p = await filled(0);
  await p.call('agreementContextAccept');
  const { requestId } = protocolOf(b, p).contextAcceptance, written = canonicalize(protocolOf(b, p).delegatedCommandHandoffs);
  assert.ok(b.events(p.id).some((event) => event.type === 'protocol_seller_command_saved' && event.data.requestId === requestId), 'the entry was saved pending');
  assert.deepEqual([commandsTo(b, CONTEXT, requestId).length, entryOf(b, p, 'contextAcceptance').stage], [1, 'answered']);
  b.restart();
  assert.equal(canonicalize(protocolOf(b, p).delegatedCommandHandoffs), written, 'every entry reads back as written');
  await p.call('agreementContextAccept');
  assert.equal(commandsTo(b, CONTEXT, requestId).length, 1, 'a repeat sends nothing');

  const q = await filled(1), row = rowBytes(b, q), records = b.records(q.id).length, sent = b.sent(COMMANDS).length;
  await refusal(q.call('agreementContextAccept'), 'seller_request_limit', 'one code unit over the total');
  assert.deepEqual([rowBytes(b, q), b.records(q.id).length, b.sent(COMMANDS).length], [row, records, sent], 'nothing is recorded, saved or sent');
});

// ---- The Agreement exchange of a delegated purchase ----
/** A purchase taken through its context and plan; returns it, the planned Agreement hash and the Agreement signature `agreementSubmit` takes. */
async function planned(b) {
  const { p, args } = await identified(b);
  await p.call('agreementContextAccept');
  const { request } = await p.call('agreementPlan', { signature: args.agreementIdentityAccept.presentationSignature });
  return { p, h: request.agreementHash, signature: { agreementSignature: b.walletSign(request.agreementMessage) } };
}
/** The `[route, requestId]` of each seller command the front received, from the `from`th on. */
const commandLog = (b, from = 0) => b.sent(COMMANDS).slice(from).map(bodyOf).map((body) => [body.body.route, body.requestId]);
const routeIds = (b, route, from = 0) => commandLog(b, from).filter(([sent]) => sent === route).map(([, requestId]) => requestId);
const handoffsOn = (b, p, route) => Object.entries(protocolOf(b, p).delegatedCommandHandoffs).filter(([, entry]) => entry.route === route);
const savedBody = (entry) => JSON.parse(Buffer.from(entry.bodyB64, 'base64url').toString('utf8'));
const agreementAttempt = (b, p) => protocolOf(b, p).attempts.filter((attempt) => attempt.step === 'agreement').at(-1);
/** The seller's command answer and delegated request signatures so far. */
const sellerSignatures = (b) => [b.host.counts.responseSignatures, b.host.counts.delegatedSignatures];
const grownBy = (now, before) => now.map((count, at) => count - before[at]);
/** The request IDs of the purchase's request records that carry a command on `route`. */
const recordIds = (b, p, route) => b.records(p.id).filter(([, record]) => savedBody(record).body?.route === route).map(([key]) => key.slice('session:'.length));
/** Arms the seller's next Base proposal run to answer `answer()` in place of running; returns how many times it ran. */
function replaceNextProposal(b, answer) {
  const replaced = { runs: 0 };
  b.host.interceptNextBaseCall('receiveProposal', () => { replaced.runs++; return answer(); });
  return replaced;
}

test('the buyer proposes the planned Agreement to a delegated seller', async (t) => {
  await t.test('a delegated proposal is sent once after a buyer crash before or after its entry is saved', async (t) => {
    const b = await delegatedBuyerWorld(t), { counts } = b.host;
    // The process stops after the request records admit the proposal and before its entry is saved.
    const first = await planned(b), from = b.sent(COMMANDS).length;
    b.failWrites(({ event, data }) => event === 'protocol_seller_command_saved' && data.route === PROPOSALS);
    await first.p.call('agreementSubmit', first.signature);
    b.failWrites(null);
    const [orphan] = recordIds(b, first.p, PROPOSALS);
    assert.deepEqual([routeIds(b, PROPOSALS, from), handoffsOn(b, first.p, PROPOSALS).length, typeof orphan], [[], 0, 'string'], 'the admitted proposal was neither saved nor sent');
    b.restart();
    await first.p.call('agreementSubmit');
    const [sent, more] = routeIds(b, PROPOSALS, from);
    assert.ok(sent && !more && sent !== orphan, 'the restart sends one proposal under a new request ID');
    assert.deepEqual([protocolOf(b, first.p).stage, counts.baseCalls.receiveProposal], ['agreement-anchored', 1]);

    // The process stops after the proposal's entry is saved pending and before its first byte is sent.
    const second = await planned(b), signatures = b.signatures(), at = b.sent(COMMANDS).length, reconcile = b.holdNext(STATE);
    const run = second.p.call('agreementSubmit', second.signature);
    await reconcile.reached;
    b.beforeConnect(() => { throw new Error('TEST the process stops before the proposal is sent'); });
    reconcile.release();
    await run;
    const [[saved, entry]] = handoffsOn(b, second.p, PROPOSALS);
    assert.deepEqual([routeIds(b, PROPOSALS, at), entry.stage], [[], 'pending'], 'the saved proposal was not sent');
    b.restart();
    await second.p.call('agreementSubmit');
    assert.deepEqual(routeIds(b, PROPOSALS, at), [saved], 'the restart sends the saved request ID once');
    assert.equal(commandsTo(b, PROPOSALS, saved)[0].body.toString('base64url'), entry.bodyB64, 'with the saved bytes');
    assert.deepEqual([protocolOf(b, second.p).stage, counts.baseCalls.receiveProposal, b.signatures() - signatures], ['agreement-anchored', 2, 0], 'one seller proposal run and no new wallet signature');
  });

  await t.test('a delegated proposal whose answer was lost is recovered under a new request ID that carries the Agreement hash', async (t) => {
    const b = await delegatedBuyerWorld(t), { p, h, signature } = await planned(b), { counts } = b.host;
    const c0 = { log: b.sent(COMMANDS).length, runs: counts.baseCalls.receiveProposal, signatures: sellerSignatures(b) };
    // The seller's hold is armed only once the proposal reaches the front, after the state read before it was answered.
    b.gate(PROPOSALS, 'lose-answer');
    const front = b.holdNext(PROPOSALS), run = p.call('agreementSubmit', signature);
    await front.reached;
    const lost = b.host.holdAfterCompletion();
    front.release();
    await lost.reached;
    const [[x, held]] = handoffsOn(b, p, PROPOSALS), log = commandLog(b, c0.log);
    assert.deepEqual(log.map(([route]) => route), [STATE, PROPOSALS], 'one state read, then the held proposal');
    assert.deepEqual([log[1][1], held.stage], [x, 'pending']);
    assert.deepEqual([counts.baseCalls.receiveProposal - c0.runs, ...grownBy(sellerSignatures(b), c0.signatures)], [1, 2, 2], 'the proposal ran and its answer was signed before the hold');
    lost.release();
    await run;
    const [{ host }] = b.relayed(PROPOSALS);
    assert.deepEqual([host.status, typeof host.headers[PEER]], [200, 'string'], 'the relay dropped a signed answer');
    assert.deepEqual([b.stored(p.id).status, agreementAttempt(b, p).outcome, handoffsOn(b, p, PROPOSALS).length, protocolOf(b, p).agreementBinding], ['agreement_pending', 'indeterminate', 1, undefined]);
    assert.equal(protocolOf(b, p).delegatedCommandHandoffs[x].stage, 'pending');

    await b.host.restart();
    b.restart();
    const c1 = { log: b.sent(COMMANDS).length, signatures: sellerSignatures(b) };
    await p.call('agreementSubmit');
    const [resent, y, more] = routeIds(b, PROPOSALS, c1.log), states = routeIds(b, STATE, c1.log).length, after = protocolOf(b, p);
    assert.deepEqual([resent, typeof y, more], [x, 'string', undefined], 'the old ID is sent once more, then one new ID');
    const [original, retry] = commandsTo(b, PROPOSALS, x);
    assert.deepEqual(retry.body, original.body, 'the saved ID carries the original bytes');
    assert.deepEqual([bodyOf(commandsTo(b, PROPOSALS, x).at(-1)).scope.agreementHash, bodyOf(commandsTo(b, PROPOSALS, y)[0]).scope.agreementHash], [null, h]);
    assert.deepEqual(savedBody(after.delegatedCommandHandoffs[y]).body.payload, savedBody(after.delegatedCommandHandoffs[x]).body.payload, 'the new ID carries the same proposal');
    assert.deepEqual(grownBy(sellerSignatures(b), c1.signatures), [states + 1, states + 1], 'the refused resend signs nothing');
    assert.deepEqual([after.agreementBinding.agreementHash, after.delegatedCommandHandoffs[y].request.agreementHash, after.delegatedCommandHandoffs[x].stage, after.stage],
      [h, h, 'pending', 'agreement-anchored']);
    const [, ...bound] = commandLog(b, c1.log).filter(([route]) => route === STATE);
    assert.ok(bound.length > 0 && bound.every(([, requestId]) => after.delegatedCommandHandoffs[requestId].request.agreementHash === h), 'the state reads after the binding carry the Agreement hash');
    assert.deepEqual([counts.baseCalls.commit, counts.baseCalls.submitDelegatedPayment, counts.buyerTransfers], [0, 0, 0], 'nothing is committed or paid');

    await b.host.restart();
    b.restart();
    await p.call('agreementSubmit');
    assert.deepEqual(routeIds(b, PROPOSALS, c1.log), [x, y], 'the old entry is never sent again once the new one exists');
  });

  await t.test('a bound proposal with an unsigned undecided answer waits five seconds and recovers with its planned Agreement hash', async (t) => {
    const b = await delegatedBuyerWorld(t), { p, h, signature } = await planned(b);
    const front = b.holdNext(PROPOSALS), run = p.call('agreementSubmit', signature);
    await front.reached;
    const completed = b.host.holdAfterCompletion();
    front.release();
    await completed.reached;
    completed.release(new Error('TEST proposal response unavailable'));
    await run;
    const [[id, saved]] = handoffsOn(b, p, PROPOSALS);
    assert.deepEqual([saved.stage, saved.answer, saved.refusal], ['pending', undefined, undefined]);
    const replies = () => b.relayed(PROPOSALS).map(({ host }) => [host.status, json(host.body).error, host.headers[PEER]]);
    assert.deepEqual(replies(), [[503, 'operation_uncertain', undefined]]);
    assert.deepEqual([b.stored(p.id).status, agreementAttempt(b, p).outcome, protocolOf(b, p).agreementBinding],
      ['agreement_pending', 'indeterminate', undefined]);

    await b.host.restart();
    b.restart();
    b.advanceBoth(4_999);
    await p.call('agreementSubmit');
    assert.deepEqual(routeIds(b, PROPOSALS), [id]);
    assert.equal(canonicalize(handoffsOn(b, p, PROPOSALS)), canonicalize([[id, saved]]));
    b.advanceBoth(1);
    await p.call('agreementSubmit');
    const [original, retry, plannedRequest] = commandsTo(b, PROPOSALS);
    const next = bodyOf(plannedRequest).requestId;
    assert.equal(typeof next, 'string');
    assert.notEqual(next, id);
    assert.deepEqual(routeIds(b, PROPOSALS), [id, id, next]);
    assert.deepEqual(retry.body, original.body);
    assert.deepEqual([bodyOf(retry).scope.agreementHash, bodyOf(plannedRequest).scope.agreementHash], [null, h]);
    assert.deepEqual(bodyOf(plannedRequest).body.payload, bodyOf(original).body.payload);
    assert.deepEqual(replies()[1], [403, 'session_scope_refused', undefined]);
    assert.deepEqual([replies()[2][0], typeof replies()[2][2]], [200, 'string']);
    const after = protocolOf(b, p);
    assert.deepEqual([after.agreementBinding.agreementHash, after.stage, b.host.counts.buyerTransfers], [h, 'agreement-anchored', 0]);
  });

  await t.test('an answered delegated proposal is replayed under its original ID after a crash before the purchase stage advances', async (t) => {
    const b = await delegatedBuyerWorld(t), { p, signature } = await planned(b), from = b.sent(COMMANDS).length, replaced = replaceNextProposal(b, () => WAITING);
    // The answer is saved; the process stops at the purchase's own note of the attempt.
    b.failWrites(({ event }) => event === 'protocol_agreement');
    await assert.rejects(p.call('agreementSubmit', signature), /TEST the process stops/);
    b.failWrites(null);
    const [[x, entry]] = handoffsOn(b, p, PROPOSALS), cut = b.sent(COMMANDS).length;
    assert.deepEqual([routeIds(b, PROPOSALS, from), entry.stage, entry.request.agreementHash], [[x], 'answered', null]);
    b.restart();
    await p.call('agreementSubmit');
    assert.deepEqual(commandLog(b, cut).map(([route]) => route), [STATE], 'only the state read is sent after the restart');
    assert.deepEqual([handoffsOn(b, p, PROPOSALS).map(([requestId]) => requestId), replaced.runs, b.host.counts.baseCalls.receiveProposal], [[x], 1, 1], 'no seller effect');
    assert.deepEqual([agreementAttempt(b, p).outcome, agreementAttempt(b, p).reason, protocolOf(b, p).agreementBinding], ['indeterminate', `proposal-publication: ${WAITING.reason}`, undefined],
      'the saved answer was replayed');
  });

  await t.test('a saved proposal answer yields the Agreement binding after a crash before the binding is saved', async (t) => {
    const b = await delegatedBuyerWorld(t), { p, h, signature } = await planned(b), from = b.sent(COMMANDS).length;
    b.failWrites(({ event }) => event === 'protocol_seller_agreement_bound');
    await p.call('agreementSubmit', signature);
    b.failWrites(null);
    const [[x, entry]] = handoffsOn(b, p, PROPOSALS);
    assert.deepEqual([entry.stage, entry.request.agreementHash, protocolOf(b, p).agreementBinding], ['answered', h, undefined], 'the bound answer is saved without its binding');
    b.restart();
    const restarted = b.sent(COMMANDS).length;
    await p.call('agreementSubmit');
    assert.deepEqual(protocolOf(b, p).agreementBinding, { agreementHash: h, generation: entry.request.generation });
    assert.deepEqual(routeIds(b, PROPOSALS, from), [x], 'no proposal is sent again');
    const reads = commandsTo(b, STATE).slice(-routeIds(b, STATE, restarted).length).map(bodyOf);
    assert.ok(reads.length > 0 && reads.every((body) => body.scope.agreementHash === h), 'every state read after the restart carries the Agreement hash');
    assert.equal(protocolOf(b, p).stage, 'agreement-anchored');
  });

  await t.test('a proposal answer that bound nothing is returned and saves no Agreement binding', async (t) => {
    const b = await delegatedBuyerWorld(t), { p, h, signature } = await planned(b), from = b.sent(COMMANDS).length, replaced = replaceNextProposal(b, () => WAITING);
    await p.call('agreementSubmit', signature);
    const [[x, entry]] = handoffsOn(b, p, PROPOSALS), answer = json(b.relayed(PROPOSALS)[0].host.body);
    assert.deepEqual([replaced.runs, entry.stage, entry.request.agreementHash, entry.answer.result.answer, protocolOf(b, p).agreementBinding], [1, 'answered', null, WAITING, undefined]);
    assert.equal(decode(b.relayed(PROPOSALS)[0].host.headers[DERIVED]).envelope.payload.agreementHash, h, 'the seller signed the planned Agreement hash');
    assert.deepEqual([answer.request.agreementHash, routeIds(b, PROPOSALS, from)], [null, [x]]);
    const next = b.sent(COMMANDS).length;
    await p.call('agreementSubmit');
    const [read] = routeIds(b, STATE, next);
    assert.deepEqual([bodyOf(commandsTo(b, STATE, read)[0]).scope.agreementHash, protocolOf(b, p).delegatedCommandHandoffs[read].stage], [null, 'answered'], 'the next state read carries no Agreement hash and is answered');
    b.restart();
    await p.call('agreementSubmit');
    assert.deepEqual([routeIds(b, PROPOSALS, from), protocolOf(b, p).agreementBinding], [[x], undefined], 'a restart sends no proposal and saves no binding');
  });

  await t.test('a repeated proposal with an equal payload returns the saved answer under the same ID without a send', async (t) => {
    const b = await delegatedBuyerWorld(t), { p, signature } = await planned(b), from = b.sent(COMMANDS).length, replaced = replaceNextProposal(b, () => WAITING);
    await p.call('agreementSubmit', signature);
    const [[x, entry]] = handoffsOn(b, p, PROPOSALS);
    for (const repeat of ['the first repeat', 'the second repeat']) {
      const before = b.sent(COMMANDS).length;
      await p.call('agreementSubmit');
      assert.deepEqual(commandLog(b, before).map(([route]) => route), [STATE], `${repeat}: only a state read is sent`);
      assert.equal(agreementAttempt(b, p).reason, `proposal-publication: ${WAITING.reason}`, `${repeat}: the saved answer was replayed`);
    }
    assert.deepEqual([routeIds(b, PROPOSALS, from), canonicalize(handoffsOn(b, p, PROPOSALS)), replaced.runs, b.host.counts.baseCalls.receiveProposal], [[x], canonicalize([[x, entry]]), 1, 1]);
  });

  await t.test('a send the recorder refuses leaves every handoff entry equal to a recorder record', async (t) => {
    const b = await delegatedBuyerWorld(t), { p, signature } = await planned(b), reconcile = b.holdNext(STATE);
    const matched = () => Object.entries(protocolOf(b, p).delegatedCommandHandoffs).every(([requestId, entry]) => b.records(p.id).some(([key, record]) => key === `session:${requestId}` && record.bodyB64 === entry.bodyB64));
    const run = p.call('agreementSubmit', signature);
    await reconcile.reached;
    b.setStopped(true);
    reconcile.release();
    await run;
    b.setStopped(false);
    const saved = Object.keys(protocolOf(b, p).delegatedCommandHandoffs);
    assert.deepEqual([agreementAttempt(b, p).outcome, routeIds(b, PROPOSALS)], ['indeterminate', []], 'the stopped host refused the exchange and no proposal was sent');
    assert.ok(matched(), 'each entry has the request record of its exact command');
    await p.call('agreementSubmit');
    assert.ok(matched() && saved.every((requestId) => Object.hasOwn(protocolOf(b, p).delegatedCommandHandoffs, requestId)), 'a later exchange removes no entry');
  });

  await t.test('two Agreement state reads get distinct request IDs', async (t) => {
    const b = await delegatedBuyerWorld(t), { p, signature } = await planned(b), from = b.sent(COMMANDS).length;
    replaceNextProposal(b, () => WAITING);
    await p.call('agreementSubmit', signature);
    await p.call('agreementSubmit');
    const reads = routeIds(b, STATE, from), saved = protocolOf(b, p).delegatedCommandHandoffs;
    assert.deepEqual([reads.length, new Set(reads).size], [2, 2], 'each read before the binding takes its own request ID');
    assert.ok(reads.every((requestId) => saved[requestId].stage === 'answered' && saved[requestId].answer.result.answer.proposal === null), 'and is answered');
  });

  await t.test('the anchored Agreement carries the identity bundle the buyer presented, byte for byte', async (t) => {
    const b = await delegatedBuyerWorld(t), { p, signature } = await planned(b);
    await p.call('agreementSubmit', signature);
    const saved = protocolOf(b, p), [[, proposal]] = handoffsOn(b, p, PROPOSALS), presented = b.sent(IDENTITY).map(bodyOf);
    const agrees = (bundle, agreement) => {
      const reference = canonicalize(bundle), hash = identityBundleHash(bundle);
      return presented.length === 1 && canonicalize(presented[0].buyerIdentityBundle) === reference && saved.contextAcceptance.resolved.scope.buyerBundleHash === hash
        && canonicalize(savedBody(proposal).body.payload.buyerIdentityBundle) === reference && agreement.parties.find((party) => party.role === 'buyer').bundleHash === hash;
    };
    assert.equal(saved.stage, 'agreement-anchored');
    assert.ok(agrees(saved.buyerBundle, saved.agreement.artifact), 'the saved, presented, proposed and anchored bundles agree');
    const otherAgreement = { ...saved.agreement.artifact, parties: saved.agreement.artifact.parties.map((party) => (party.role === 'buyer' ? { ...party, bundleHash: OTHER_HASH } : party)) };
    assert.ok(!agrees(saved.buyerBundle, otherAgreement), 'another buyer bundle hash in the Agreement differs');
    assert.ok(!agrees({ ...saved.buyerBundle, presentedAt: saved.buyerBundle.presentedAt + 1 }, saved.agreement.artifact), 'another presentation differs');
  });
});

test('an undecided answer to a delegated proposal is not signed, and the buyer reads it as "try again" and never as a refusal of the order', async (t) => {
  const b = await delegatedBuyerWorld(t), { p, h, signature } = await planned(b);
  const replaced = replaceNextProposal(b, () => { throw new Error('TEST the proposal run failed'); });
  const UNDECIDED = [503, 'operation_uncertain'], UNBOUND_SCOPE = [403, 'session_scope_refused'];
  let kept = null, first = null;
  // Each saved ID has one list of unsigned replies in this call. Empty lists keep the pending requests through a wait.
  const checkpoint = async (leg, run, sent) => {
    const before = { log: b.sent(COMMANDS).length, signatures: sellerSignatures(b), asked: b.host.asked.length };
    const relayed = b.relayed(PROPOSALS).length;
    await run();
    const entries = handoffsOn(b, p, PROPOSALS), answers = sent.flat(), { jobId } = protocolOf(b, p).sessionBegin.scope;
    assert.deepEqual(entries.map(([, entry]) => [entry.stage, entry.refusal, entry.answer]), sent.map(() => ['pending', undefined, undefined]), `${leg}: an undecided answer is not signed, and no refusal is saved`);
    assert.deepEqual([protocolOf(b, p).agreementBinding, protocolOf(b, p).agreement], [undefined, undefined], `${leg}: no binding`);
    const reason = answers.length ? 'the seller command answer does not match the saved command'
      : 'the seller has not decided this command yet; a later check asks again and nothing was sent now';
    assert.deepEqual([agreementAttempt(b, p).outcome, agreementAttempt(b, p).reason, b.stored(p.id).status],
      ['indeterminate', `proposal-publication: ${reason}`, 'agreement_pending'], `${leg}: the noted outcome, and the purchase stays open`);
    assert.deepEqual(routeIds(b, PROPOSALS, before.log), sent.flatMap((got, at) => got.map(() => entries[at][0])), `${leg}: the requests sent`);
    assert.deepEqual(b.relayed(PROPOSALS).slice(relayed).map(({ host }) => [host.status, json(host.body).error, host.headers[PEER]]), answers.map((answer) => [...answer, undefined]), `${leg}: the seller's answers`);
    const reads = routeIds(b, STATE, before.log).length;
    assert.deepEqual([commandLog(b, before.log).length, grownBy(sellerSignatures(b), before.signatures)], [reads + answers.length, [reads, reads + (kept === null ? 1 : 0)]], `${leg}: the sends, and the signatures`);
    assert.deepEqual([replaced.runs, b.host.counts.baseCalls.receiveProposal], [1, 1], `${leg}: one seller proposal run`);
    const asks = b.host.asked.slice(before.asked).filter(({ request }) => request.route === PROPOSALS);
    assert.deepEqual(asks.map(({ status }) => status >= 400), answers.filter((answer) => answer === UNDECIDED).map(() => true), `${leg}: the refusals the key was asked to sign`);
    kept ??= asks[0].state;
    first ??= canonicalize(entries[0][1]);
    assert.deepEqual([b.host.order(jobId), canonicalize(entries[0][1])], [kept, first], `${leg}: the order, what is held for it and the wallet number at the seller stay as they are, as does the saved request`);
  };
  await checkpoint('the first send', () => p.call('agreementSubmit', signature), [[UNDECIDED]]);
  const repeat = () => p.call('agreementSubmit');
  await checkpoint('an immediate repeat', repeat, [[]]);
  b.advanceBoth(5_000);
  await checkpoint('the saved request after the first wait', repeat, [[UNDECIDED]]);
  b.advanceBoth(4_999);
  await checkpoint('before the second wait ends', repeat, [[]]);
  b.advanceBoth(1);
  await checkpoint('the planned Agreement after the second wait', repeat, [[], [UNBOUND_SCOPE]]);
  b.restart();
  await checkpoint('a repeat after a restart', repeat, [[], []]);
  b.advanceBoth(5_000);
  await checkpoint('the first request after the scope wait', repeat, [[UNDECIDED], []]);
  const [original, retry, plannedRequest, resumed] = commandsTo(b, PROPOSALS);
  assert.deepEqual([retry.body, resumed.body], [original.body, original.body]);
  assert.deepEqual([bodyOf(original).scope.agreementHash, bodyOf(plannedRequest).scope.agreementHash], [null, h]);
});

// ---- The commitment and payment of a delegated purchase ----
const { commitments: COMMITMENTS, payments: PAYMENTS } = DACS_SELLER_HTTP_PATHS;
const UNBOUND = 'the seller has not confirmed the Agreement binding; nothing was sent';
/** A purchase of a paid world taken through its Agreement and the seller's commitment, which leaves it awaiting the buyer's approval. */
async function committed(b) {
  const { p, h, signature } = await planned(b);
  await p.call('agreementSubmit', signature);
  assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage], ['awaiting_approval', 'seller-committed'], 'the Agreement is anchored and the seller committed');
  assert.deepEqual(b.anchorCalls, { readRetained: 0, verifyReceipt: 0 }, 'the buyer read the commitment from the chain');
  return { p, h };
}
/** A committed purchase of a paid world the buyer approved; the row waits for the wallet's payment. */
async function paidPurchase(b) {
  const { p, h } = await committed(b);
  await b.handOff(p);
  return { p, h };
}
/** The wallet's transfer for purchase `p`, reported through the public wallet-result call; returns the transfer hash. */
async function reportPayment(b, p) {
  const txHash = b.buyerPays(p);
  await p.call('reportWalletResult', { txHash });
  return txHash;
}
const lastAttempt = (b, p, step) => protocolOf(b, p).attempts.filter((attempt) => attempt.step === step).at(-1);
/** The data of the purchase's last stored event of protocol step `step`, which keeps the refusal code. */
const lastEvent = (b, p, step) => b.events(p.id).filter(({ type }) => type === `protocol_${step}`).at(-1)?.data;
const routesOf = (sends) => sends.map(({ route }) => route);
/** What a refused or replayed payment must leave as it was: the payment sends, entries, records and seller payment runs. */
const paymentEffects = (b, p) => ({ sends: b.commandSends(PAYMENTS).length, entries: canonicalize(handoffsOn(b, p, PAYMENTS)), records: recordIds(b, p, PAYMENTS),
  runs: b.host.counts.baseCalls.submitDelegatedPayment, suspension: protocolOf(b, p).sellerSuspension });
/** A planned purchase whose process stopped at the first save after its anchored Agreement, before any commitment; restarted once. */
async function anchoredAtRest(b) {
  const { p, h, signature } = await planned(b), commitments = b.commandSends(COMMITMENTS).length;
  b.failWrites(({ event }) => event === 'protocol_agreement_public_projection_retained');
  await p.call('agreementSubmit', signature);
  b.failWrites(null);
  assert.deepEqual([b.commandSends(COMMITMENTS).length - commitments, protocolOf(b, p).stage], [0, 'agreement-anchored'], 'the process stopped after the anchored Agreement');
  b.restart();
  return { p, h };
}
/**
 * Arms `patch(binding)` on the stored binding of a purchase at rest after its anchored Agreement and runs the public recheck; the
 * edit lands inside the recheck, after its Agreement state read and anchored save and before its commitment. Returns the purchase,
 * the binding before the edit and the counts before the recheck.
 */
async function recheckWithBindingEdit(b, patch) {
  const { p, h } = await anchoredAtRest(b), binding = protocolOf(b, p).agreementBinding;
  const before = { sends: b.commandSends().length, commitments: b.commandSends(COMMITMENTS).length, fired: b.bindingEditFired, runs: b.host.counts.baseCalls.commit };
  b.editBindingAfterAnchor(p.id, patch(binding));
  await p.call('protocolRecheck');
  assert.equal(b.bindingEditFired - before.fired, 1, 'the binding edit fired once');
  const beforeEdit = routesOf(b.commandSends().slice(before.sends, b.bindingEditAt));
  assert.ok(beforeEdit.includes(STATE) && !beforeEdit.includes(COMMITMENTS), 'the recheck read the Agreement state before the edit and sent no commitment before it');
  return { p, h, binding, before };
}
/** Asserts that the commitment of `p` was refused for its binding before anything was admitted or sent. */
function assertCommitmentUnbound(b, p, before, leg) {
  assert.deepEqual([lastAttempt(b, p, 'commit-request')?.outcome, lastAttempt(b, p, 'commit-request')?.reason], ['unavailable', UNBOUND], `${leg}: the refusal is recorded`);
  assert.deepEqual([b.commandSends(COMMITMENTS).length - before.commitments, recordIds(b, p, COMMITMENTS), b.host.counts.baseCalls.commit - before.runs], [0, [], 0],
    `${leg}: no commitment was admitted, sent or run`);
  assert.equal(b.stored(p.id).status, 'agreement_pending', `${leg}: the purchase waits`);
}

test('the paid drive runs identity, context challenge, context, proposal, binding, commitment and payment in that order, and a missing binding stops it before the commitment', async (t) => {
  await t.test('the commands go in order and the seller runs each effect once', async (t) => {
    const b = await delegatedBuyerWorld(t, { paid: true }), { p, h } = await paidPurchase(b);
    await reportPayment(b, p);
    assert.deepEqual(routesOf(b.commandSends()).filter((route) => route !== STATE), [CHALLENGE, CONTEXT, PROPOSALS, COMMITMENTS, PAYMENTS]);
    const { receiveProposal, commit, submitDelegatedPayment } = b.host.counts.baseCalls;
    assert.deepEqual([receiveProposal, commit, submitDelegatedPayment], [1, 1, 1], 'one proposal, commitment and payment effect');
    assert.equal(protocolOf(b, p).agreementBinding.agreementHash, h, 'the binding was saved from the proposal answer');
    for (const route of [COMMITMENTS, PAYMENTS]) assert.equal(bodyOf(commandsTo(b, route)[0]).scope.agreementHash, h, `the ${route} command carries the bound Agreement hash`);
  });

  await t.test('a changed binding stops the commitment before anything is sent', async (t) => {
    const b = await delegatedBuyerWorld(t, { paid: true });
    const { p, before } = await recheckWithBindingEdit(b, (binding) => ({ agreementBinding: { ...binding, agreementHash: OTHER_HASH } }));
    assertCommitmentUnbound(b, p, before, 'changed');
    assert.equal(protocolOf(b, p).agreementBinding.agreementHash, OTHER_HASH, 'the stored binding is the edited one');
  });

  await t.test('a deleted binding stops the commitment before anything is sent', async (t) => {
    const b = await delegatedBuyerWorld(t, { paid: true });
    const { p, before } = await recheckWithBindingEdit(b, () => ({ agreementBinding: undefined }));
    assertCommitmentUnbound(b, p, before, 'deleted');
    assert.equal(protocolOf(b, p).agreementBinding, undefined, 'no recovery restored the binding before the commitment');
  });

  await t.test('with the binding unchanged the same steps send one commitment', async (t) => {
    const b = await delegatedBuyerWorld(t, { paid: true });
    const { p, h, binding, before } = await recheckWithBindingEdit(b, () => ({}));
    assert.deepEqual(protocolOf(b, p).agreementBinding, binding, 'the binding is unchanged');
    assert.deepEqual([b.commandSends(COMMITMENTS).length - before.commitments, b.host.counts.baseCalls.commit - before.runs], [1, 1], 'one commitment was sent and run');
    assert.deepEqual([bodyOf(commandsTo(b, COMMITMENTS).at(-1)).scope.agreementHash, binding.agreementHash], [h, h], 'under the bound and planned Agreement hash');
    assert.equal(b.stored(p.id).status, 'awaiting_approval');
  });
});

test('a payment with another payload is refused while an earlier payment is still pending', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true }), { p } = await paidPurchase(b);
  b.gate(PAYMENTS, 'lose-request');
  await reportPayment(b, p);
  const [[, entry], more] = handoffsOn(b, p, PAYMENTS);
  assert.deepEqual([entry.stage, more, protocolOf(b, p).sellerSuspension, b.commandSends(PAYMENTS).length], ['pending', undefined, undefined, 1], 'the one payment sent has no known outcome');
  const before = paymentEffects(b, p);
  await b.protocol.recheck(b.stored(p.id), { ...b.coordinates(p.id), reportedTxHash: 'e'.repeat(64) }, {});
  assert.deepEqual([lastEvent(b, p, 'native-evidence').outcome, lastEvent(b, p, 'native-evidence').code], ['held', 'stored_request_mismatch'], 'the other payload is refused');
  assert.deepEqual(paymentEffects(b, p), before, 'nothing was admitted, saved or sent');
});

test('a paid delegated purchase asks the wallet for exactly three signatures, in order, and none again after a restart', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true }), p = b.purchase({ agreementContext: DEM_DELIVERY_CONTEXT_SOURCE });
  const { args } = await runSteps(b, p);
  assert.deepEqual([b.signatures(), Object.keys(args).filter((step) => Object.values(args[step]).some((value) => typeof value === 'string' && value !== b.address))],
    [3, ['agreementBeginAccept', 'agreementDelegation', 'agreementIdentityAccept']], 'the begin proof, the delegation and the presentation, once each');
  const session = () => canonicalize(['sessionBegin', 'sessionDelegation', 'sessionCommandCapability'].map((field) => protocolOf(b, p)[field]));
  const saved = JSON.parse(session());
  assert.equal(saved[0].approvalSnapshot.approved, null);
  await p.call('agreementContextAccept');
  const { request } = await p.call('agreementPlan', { signature: args.agreementIdentityAccept.presentationSignature });
  await p.call('agreementSubmit', { agreementSignature: b.walletSign(request.agreementMessage) });
  await b.handOff(p);
  saved[0].approvalSnapshot.approved = firstPair(b, p);
  b.restart();
  await reportPayment(b, p);
  assert.deepEqual([b.commandSends(PAYMENTS).length, b.host.counts.baseCalls.submitDelegatedPayment], [1, 1], 'the payment went after the restart');
  assert.deepEqual([b.signatures() - 1, session()], [3, canonicalize(saved)], 'beside the Agreement signature, no step asked the wallet again');
});

test('the saved payment entries equal the authenticated answers and hold no token', async (t) => {
  // The production reader rejects the seller's fixture Deliverable, so no recheck retains an answer and only the commands' saves are seen.
  const b = await delegatedBuyerWorld(t, { paid: true, fixtureReceipts: false }), { p } = await paidPurchase(b);
  await reportPayment(b, p);
  const saved = protocolOf(b, p), { token } = saved.sessionCommandCapability;
  const answered = b.commandSends().map(({ route }) => route).filter((route, at, all) => all.indexOf(route) === at).flatMap((route) => b.relayed(route).map(({ answer }) => json(answer.body)));
  for (const [requestId, entry] of Object.entries(saved.delegatedCommandHandoffs)) {
    assert.deepEqual([entry.stage, entry.refusal, entry.answer], ['answered', undefined, answered.find((relayed) => relayed.request.requestId === requestId)], `${entry.route}: the saved answer is the authenticated one`);
    assert.ok(entry.capabilityRef === sha256Hex(token) && !JSON.stringify(entry).includes(token), `${entry.route}: the entry names the token by its hash only`);
  }
  const [[, payment]] = handoffsOn(b, p, PAYMENTS), { publicSignedCreates, signedProjection, status, delivery } = payment.answer.result.answer;
  for (const [address, text] of Object.entries(publicSignedCreates)) {
    const create = JSON.parse(text);
    assert.deepEqual([sha256Hex(JSON.stringify(create.content)), typeof create.signature, create.content.data[1].metadata.logicalAddress], [create.hash, 'object', address],
      `${address}: the signed CREATE as its signed text, whose hash covers its content as written`);
  }
  assert.equal(typeof signedProjection, 'string', 'the payment evidence projection is kept as its signed text');
  const { nativeEvidence } = protocolOf(b, p);
  assert.deepEqual([nativeEvidence.sellerStatus, nativeEvidence.delivery, nativeEvidence.nativeReadback], [status, delivery.status, 'present'],
    'the purchase used the unwrapped answer, whose projection read back from the chain');
  assert.equal(protocolOf(b, p).sellerAnswer, undefined, 'no command wrote the seller answer');
});

/**
 * A paid purchase cut after its payment answer was saved and before the purchase retained it: the buyer's first evidence read after
 * the answer fails once, so the purchase holds. Returns the purchase and the transfer hash.
 */
async function paymentAnsweredNotSettled(b) {
  const { p } = await paidPurchase(b), { script } = b.native.node, fault = { fired: 0 };
  b.changeNext(PAYMENTS, (answer) => {
    script.programRead = () => { script.programRead = null; fault.fired++; throw new Error('TEST the node cannot read the storage program'); };
    return answer;
  });
  const txHash = await reportPayment(b, p);
  assert.equal(fault.fired, 1, 'the evidence read after the payment answer failed once');
  const [[, entry], more] = handoffsOn(b, p, PAYMENTS), { answer } = entry.answer.result;
  assert.deepEqual([more, entry.stage, ['delivery-ready', 'delivered'].includes(answer.delivery.status), typeof answer.signedProjection], [undefined, 'answered', true, 'string'],
    'the payment entry is an answered candidate');
  assert.deepEqual([protocolOf(b, p).stage, protocolOf(b, p).sellerAnswer, b.commandSends(PAYMENTS).length, b.host.counts.baseCalls.submitDelegatedPayment],
    ['native-payment-evidence-held', undefined, 1, 1], 'the purchase holds without the seller answer after one payment');
  return { p, txHash, answer };
}

test('no payment is sent while an answered payment candidate exists', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true }), { p, answer } = await paymentAnsweredNotSettled(b), before = paymentEffects(b, p);
  const recheckWith = async (reportedTxHash, leg) => {
    await b.protocol.recheck(b.stored(p.id), { ...b.coordinates(p.id), reportedTxHash }, {});
    const { sellerStatus, delivery } = protocolOf(b, p).nativeEvidence;
    assert.deepEqual([sellerStatus, delivery], [answer.status, answer.delivery.status], `${leg}: the purchase took the candidate's answer`);
    assert.deepEqual(paymentEffects(b, p), before, `${leg}: no payment was admitted, saved or sent`);
  };
  await recheckWith('e'.repeat(64), 'another transfer hash');
  b.restart();
  await recheckWith('d'.repeat(64), 'a third hash after a restart');

  // With the transfer's own payload the saved answer is replayed; the purchase settles, and later rechecks send nothing.
  await p.call('protocolRecheck');
  assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage], ['settled_verified', 'delivered'], 'the evidence read back and the purchase settled');
  await p.call('protocolRecheck');
  b.restart();
  await p.call('protocolRecheck');
  assert.deepEqual(paymentEffects(b, p), before, 'the settled purchase sent nothing more');
});

test('a payment re-ask reads its saved answer before the next linked report and keeps one transfer', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true }), { p } = await paidPurchase(b), { script } = b.native.node;
  // The seller cannot read back its native payment evidence, so its signed payments answer is not final.
  script.programRead = (record) => {
    if (record?.metadata.logicalAddress.startsWith('dacs4:payment:')) throw new Error('TEST node unreachable');
    return record;
  };
  await reportPayment(b, p);
  const payments = () => handoffsOn(b, p, PAYMENTS).sort(([, older], [, newer]) => older.revision - newer.revision);
  const payloadOf = (entry) => canonicalize(savedBody(entry).body.payload);
  const isReady = (entry) => ['delivery-ready', 'delivered'].includes(entry.answer?.result.answer.delivery?.status);
  const [[firstId, first], ...later] = payments(), { status } = first.answer.result.answer;
  assert.deepEqual([later, first.stage, ['held', 'indeterminate'].includes(status), isReady(first)], [[], 'answered', true, false], 'one signed answer whose delivery is not ready');
  assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).delivery ?? null, protocolOf(b, p).stage === 'delivered'], ['settled_verified', null, false],
    'the purchase holds with no Deliverable');
  const signed = b.signatures();

  // The recheck asks again; the seller runs the re-ask and its answer is lost.
  b.gate(PAYMENTS, 'lose-answer');
  await p.call('protocolRecheck');
  assert.equal(payments().length, 2, 'the recheck asked again');
  const [, [lostId, lost]] = payments();
  assert.deepEqual([lost.stage, lost.reaskOf, payloadOf(lost)], ['pending', firstId, payloadOf(first)], 'the re-ask names the first command and carries its payload');

  // A lookup reads the pending command's own answer before a further report.
  script.programRead = null;
  b.restart();
  const delegated = b.host.counts.delegatedSignatures;
  await p.call('protocolRecheck');
  const [report, lookup] = commandsTo(b, PAYMENTS, lostId);
  assert.deepEqual(lookup.body, report.body);
  assert.equal(lookup.headers['x-dacs-replay-only'], '1');
  assert.equal(b.host.counts.delegatedSignatures, delegated);
  const read = payments();
  assert.deepEqual([read.length, read[1][0], read[1][1].stage, isReady(read[1][1])], [2, lostId, 'answered', false]);
  await p.call('protocolRecheck');
  const entries = payments(), [newestId, newest] = entries.at(-1);
  assert.equal(entries.length, 3);
  assert.deepEqual([newestId === lostId, newest.reaskOf, payloadOf(newest), newest.stage, isReady(newest)], [false, firstId, payloadOf(first), 'answered', true],
    'the newest re-ask has a new ID, names the first command, carries its payload and was answered with a ready delivery');
  assert.deepEqual(entries.find(([requestId]) => requestId === lostId), read[1], 'the verified lookup stays saved');
  const sent = b.commandSends(PAYMENTS).map(({ requestId }) => requestId);
  assert.deepEqual(sent, [firstId, lostId, lostId, newestId], 'three payment commands and one lookup');
  assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage], ['settled_verified', 'delivered'], 'the purchase reached its Deliverable');
  assert.equal(b.signatures(), signed, 'no wallet call, so no second transfer');
});

test('a payment is refused while the saved binding is missing or different, after a valid commitment', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true }), { p } = await paidPurchase(b), binding = protocolOf(b, p).agreementBinding, txHash = b.buyerPays(p);
  assert.deepEqual([b.commandSends(COMMITMENTS).length, b.host.counts.baseCalls.commit], [1, 1], 'one commitment was sent and run');
  const before = paymentEffects(b, p);
  const refused = (leg) => {
    const { outcome, code, reason } = lastEvent(b, p, 'native-evidence');
    assert.deepEqual([outcome, code, reason], ['held', 'invalid_state', `paid, delivery not confirmed yet; do not pay again (${UNBOUND})`], `${leg}: the payment is refused`);
    assert.deepEqual(paymentEffects(b, p), before, `${leg}: nothing was admitted, saved or sent`);
  };
  b.seedProtocol(p.id, { agreementBinding: undefined });
  await p.call('reportWalletResult', { txHash });
  refused('missing');
  b.seedProtocol(p.id, { agreementBinding: { ...binding, agreementHash: OTHER_HASH } });
  await p.call('protocolRecheck');
  refused('different');
  b.seedProtocol(p.id, { agreementBinding: binding });
  await p.call('protocolRecheck');
  assert.deepEqual([b.commandSends(PAYMENTS).length, b.host.counts.baseCalls.submitDelegatedPayment], [1, 1], 'with the binding restored one payment is sent and run');
});

test('each delegated command is accepted under its own mapped route', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true }), { p } = await paidPurchase(b);
  await reportPayment(b, p);
  for (const route of [CHALLENGE, CONTEXT, PROPOSALS, COMMITMENTS, PAYMENTS]) {
    const [[requestId, entry]] = handoffsOn(b, p, route);
    assert.deepEqual([entry.request.path, entry.request.route, bodyOf(commandsTo(b, route, requestId)[0]).body.route], [route, route, route], `${route}: the expected request names the route`);
    assert.deepEqual([entry.stage, entry.refusal], ['answered', undefined], `${route}: the seller's answer was accepted and saved`);
  }
});

test('a suspended delegated payment is not sent again until the buyer resumes that suspension', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true }), { p } = await paidPurchase(b), txHash = b.buyerPays(p), from = b.commandSends().length;
  b.beforeConnect(() => b.setStopped(true));
  await p.call('reportWalletResult', { txHash }).catch(() => {});
  const { sellerSuspension } = protocolOf(b, p), [[requestId, entry]] = handoffsOn(b, p, PAYMENTS);
  assert.ok(sellerSuspension?.id, 'the stop seen before the payment left suspends the purchase');
  assert.deepEqual([b.commandSends().length - from, entry.stage], [0, 'pending'], 'the payment was saved and not sent');
  const records = canonicalize(b.records(p.id));
  const unchanged = (leg) => {
    assert.deepEqual([b.commandSends().length - from, protocolOf(b, p).sellerSuspension, canonicalize(b.records(p.id))], [0, sellerSuspension, records], `${leg}: nothing was sent`);
  };
  b.setStopped(false);
  await p.call('protocolRecheck');
  unchanged('a recheck without the suspension');
  b.service.status(b.stored(p.id).accountId, p.id, p.token);
  unchanged('a status read');
  b.restart();
  await p.call('protocolRecheck');
  unchanged('a recheck after a restart');
  await p.call('protocolRecheck', { resumeSuspensionId: `${sellerSuspension.id}-other` });
  unchanged('a resume naming another suspension');
  await p.call('protocolRecheck', { resumeSuspensionId: sellerSuspension.id });
  assert.deepEqual(b.commandSends().slice(from), [{ route: PAYMENTS, requestId }], 'the resume sends the saved payment once');
  assert.equal(commandsTo(b, PAYMENTS, requestId)[0].body.toString('base64url'), entry.bodyB64, 'with the saved bytes');
  assert.equal(b.host.counts.baseCalls.submitDelegatedPayment, 1, 'one seller payment run');
});

test('a delegated commitment is read back from each signed CREATE as its signed text, and a reordered or object CREATE is not taken', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true });
  const rewritten = async (rewrite) => {
    const { p, signature } = await planned(b);
    b.changeNext(COMMITMENTS, resignedAnswer(b, (answer) => ({ ...answer, publicSignedCreates: Object.fromEntries(Object.entries(answer.publicSignedCreates).map(([address, text]) => [address, rewrite(text)])) })));
    await p.call('agreementSubmit', signature);
    return p;
  };
  const exact = await committed(b), [[, entry]] = handoffsOn(b, exact.p, COMMITMENTS);
  for (const text of Object.values(entry.answer.result.answer.publicSignedCreates)) assert.notEqual(text, canonicalize(JSON.parse(text)), 'the signed text is not in canonical order');

  const reordered = await rewritten((text) => canonicalize(JSON.parse(text)));
  assert.deepEqual([b.stored(reordered.id).status, protocolOf(b, reordered).stage], ['agreement_pending', 'agreement-anchored'], 'a reordered CREATE does not read back');
  assert.notEqual(lastAttempt(b, reordered, 'commitment').outcome, 'verified');

  const parsed = await rewritten((text) => JSON.parse(text));
  assert.deepEqual([lastAttempt(b, parsed, 'commit-request').reason, handoffsOn(b, parsed, COMMITMENTS)[0][1].stage],
    ['the seller command answer does not match the saved command', 'pending'], 'a CREATE that is not its signed text is refused and not saved');
  assert.equal(protocolOf(b, parsed).stage, 'agreement-anchored');
});

// ---- The early commitment of a delegated purchase that commits on signature ----
const { commitmentSignature: SIGNATURE } = DACS_SELLER_HTTP_PATHS;
/** Five event-loop turns: enough for the wallet's detached callback to run its gate, send and saves. */
const drain = async () => { for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setImmediate(resolve)); };
const failedCodes = (b, p) => b.events(p.id).filter(({ type }) => type === 'seller_request_failed').map(({ data }) => data.code);
/** What an early commitment that is refused before it is admitted must leave as it was. */
const signatureEffects = (b, p) => ({ sends: b.commandSends(SIGNATURE).length, connections: b.deadlines(SIGNATURE).length, records: b.records(p.id).length,
  entries: Object.keys(protocolOf(b, p).delegatedCommandHandoffs).length, commitments: b.host.counts.signatureCommitments });
const plannedWith = (b, p, agreementHash) => { const { planned } = protocolOf(b, p); return { ...planned, plan: { ...planned.plan, agreementHash } }; };

/**
 * A paid world whose host and buyer commit on signature. The wallet's `onCreateAuthorized(id, notify)` keeps the last `notify` of each
 * purchase in `notifies`, and `adapters` receives each seller adapter an Agreement exchange wraps.
 */
async function signatureWorld(t) {
  const notifies = new Map(), adapters = captureDelegatedAdapters(t);
  const b = await delegatedBuyerWorld(t, { paid: true, paidHost: { commitOnSignature: true },
    configure: (d) => ({ ...d, commitOnSignature: true, walletAgreement: { ...d.walletAgreement, onCreateAuthorized: (id, notify) => notifies.set(id, notify) } }) });
  return { b, notifies, adapters };
}
/**
 * Runs `run({ p, agreement, projection, notify })` on a planned purchase whose Agreement submission waits in its Agreement write,
 * after the wallet's callback was handed its `notify` and the seller took the Agreement in, and before the node write: `agreement` is
 * the Agreement it anchors and `projection` the buyer's signed CREATE of it as the scripted node builds it (keys unsorted). Then the
 * write fails and the submission settles, whatever `run` did.
 */
async function whilePaused({ b, notifies }, run) {
  const { p, signature } = await planned(b), hold = b.holdAgreementWrite();
  const drive = p.call('agreementSubmit', signature).then(() => null, () => null);
  try {
    const { artifact: agreement, logicalAddress } = await hold.reached;
    const projection = b.native.node.create(b.native.buyerKey, { logicalAddress, artifact: agreement, artifactKind: 'Agreement' });
    return await run({ p, agreement, projection, notify: notifies.get(p.id) });
  } finally {
    hold.release(new Error('TEST the leg ends the Agreement write'));
    await drive;
  }
}
/** Notifies `signedProjection` and waits for the saved answer of the early commitment's entry. */
async function answeredSignature(b, notify, signedProjection) {
  const saved = b.whenWritten(({ kind, event }) => kind === 'transition' && event === 'protocol_seller_command_answered');
  notify(signedProjection);
  await saved;
  await drain();
}

/** The gate's refusals through the wallet's callback and through the adapter's entry, then the valid early commitment. */
async function signatureGateLegs({ b, adapters }, { p, agreement, projection, notify }) {
  const stored = protocolOf(b, p), { agreementBinding: binding } = stored, h = stored.planned.plan.agreementHash;
  assert.equal(typeof notify, 'function', 'the wallet\'s callback was handed its notify for this purchase');
  assert.deepEqual([contentHash(agreement), binding.agreementHash], [h, h], 'the anchored Agreement is the planned and bound one');
  const createKeys = Object.keys(projection.content);
  assert.equal(projection.content.from, b.native.buyerKey.address, 'the buyer signed the CREATE');
  assert.notEqual(createKeys.join(), [...createKeys].sort().join(), 'the CREATE keeps its unsorted key order');
  const [adapter] = adapters;
  assert.equal(typeof adapter?.commitOnSignature, 'function', 'the delegated adapter has the early commitment entry');

  // Through the wallet's callback: each edit leaves the genuine CREATE, so only the gate can stop the send.
  const callbackLegs = [['a missing binding', { agreementBinding: undefined }], ['another binding', { agreementBinding: { ...binding, agreementHash: OTHER_HASH } }],
    ['another planned hash', { planned: plannedWith(b, p, OTHER_HASH) }],
    ['another Agreement', { agreementBinding: { ...binding, agreementHash: OTHER_HASH }, planned: plannedWith(b, p, OTHER_HASH) }],
    ['a binding that is not an object', { agreementBinding: 'TEST-binding' }], ['a binding hash that is not a string', { agreementBinding: { ...binding, agreementHash: 7 } }],
    ['no planned hash', { planned: plannedWith(b, p, undefined) }]];
  for (const [leg, edit] of callbackLegs) {
    b.seedProtocol(p.id, edit);
    const before = signatureEffects(b, p), failed = failedCodes(b, p), edited = canonicalize(protocolOf(b, p));
    notify(projection);
    await drain();
    assert.deepEqual(failedCodes(b, p), [...failed, 'invalid_state'], `${leg}: the callback ran and the gate refused`);
    assert.deepEqual(signatureEffects(b, p), before, `${leg}: nothing was admitted, recorded or sent`);
    assert.equal(canonicalize(protocolOf(b, p)), edited, `${leg}: the stored protocol state is as the edit left it`);
    b.seedProtocol(p.id, { agreementBinding: binding, planned: stored.planned });
  }

  // The adapter's entry itself, with what the callback never passes.
  const unhashable = { ...agreement, terms: { ...agreement.terms, amount: 1n } }, moveRow = (accountId) => b.writeStore('UPDATE operations SET account_id = ? WHERE id = ?', accountId, p.id);
  b.writeStore('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)', 'TEST-other-account', 'TEST', 'TEST-other-account', new Date(b.now()).toISOString());
  const directLegs = [['no stored row', agreement, () => moveRow('TEST-other-account'), () => moveRow('TEST-buyer')],
  ['a malformed Agreement', 'TEST-agreement'], ['an Agreement list', [agreement]], ['an Agreement whose hash throws', unhashable],
  ['nothing to compare', unhashable, () => b.seedProtocol(p.id, { agreementBinding: { generation: binding.generation }, planned: plannedWith(b, p, undefined) }),
    () => b.seedProtocol(p.id, { agreementBinding: binding, planned: stored.planned })]];
  for (const [leg, given, edit = () => {}, restore = () => {}] of directLegs) {
    const before = signatureEffects(b, p);
    edit();
    try { await assert.rejects(adapter.commitOnSignature(p.jobId, given, projection), { code: 'invalid_state' }, leg); } finally { restore(); }
    assert.deepEqual(signatureEffects(b, p), before, `${leg}: nothing was admitted, recorded or sent`);
  }

  // The valid early commitment.
  const before = signatureEffects(b, p), failed = failedCodes(b, p);
  await answeredSignature(b, notify, projection);
  const [sent] = commandsTo(b, SIGNATURE), body = bodyOf(sent);
  assert.equal(b.commandSends(SIGNATURE).length - before.sends, 1, 'one early commitment command');
  assert.deepEqual(body.body.payload, { jobId: p.jobId, agreement, signedProjectionText: JSON.stringify(projection) });
  assert.equal(body.body.payload.signedProjectionText, JSON.stringify(projection), 'the CREATE goes as the text the wallet signed, byte for byte');
  assert.equal(body.scope.agreementHash, binding.agreementHash, 'under the stored binding');
  const [[, entry]] = handoffsOn(b, p, SIGNATURE);
  assert.deepEqual([entry.stage, entry.refusal, entry.answer.result.answer.status], ['answered', undefined, 'commitment-held']);
  assert.deepEqual([b.host.counts.signatureCommitments - before.commitments, b.records(p.id).length - before.records, failedCodes(b, p)], [1, 1, failed],
    'the seller committed once, one request was recorded and nothing failed');
}

test('a signature commitment is sent only when the saved binding equals the signed Agreement and the planned hash', async (t) => {
  const w = await signatureWorld(t), unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));
  await whilePaused(w, (paused) => signatureGateLegs(w, paused));
  assert.deepEqual(unhandled, [], 'no unhandled rejection');
});

// Each leg has its own world: the seller holds one early commitment per buyer until that purchase's commitment ends.
test('a repeated signature commitment answers from its saved entry, and one with another projection is refused while the first is unanswered', async (t) => {
  await t.test('answered', async (t) => { const w = await signatureWorld(t), { b } = w; await whilePaused(w, async ({ p, projection, notify }) => {
    await answeredSignature(b, notify, projection);
    assert.equal(handoffsOn(b, p, SIGNATURE)[0][1].answer.result.answer.status, 'commitment-held', 'the first answer is the commitment');
    const before = signatureEffects(b, p), failed = failedCodes(b, p);
    notify(projection);
    await drain();
    assert.deepEqual([signatureEffects(b, p), failedCodes(b, p)], [before, failed], 'nothing more was admitted, recorded or sent');
  }); });

  await t.test('pending', async (t) => { const w = await signatureWorld(t), { b } = w; await whilePaused(w, async ({ p, projection, notify }) => {
    const commitments = b.host.counts.signatureCommitments;
    const lost = b.whenWritten(({ kind, event }) => kind === 'record' && event === 'seller_request_failed');
    b.gate(SIGNATURE, 'lose-request');
    notify(projection);
    await lost;
    const [[requestId, pending]] = handoffsOn(b, p, SIGNATURE);
    assert.deepEqual([pending.stage, b.host.counts.signatureCommitments - commitments], ['pending', 0], 'the entry waits and the seller saw nothing');
    const before = signatureEffects(b, p), refused = b.whenWritten(({ kind, event, data }) => kind === 'record' && event === 'seller_request_failed' && data.code === 'stored_request_mismatch');
    notify({ ...projection, hash: OTHER_HASH });
    await refused;
    await drain();
    assert.deepEqual(signatureEffects(b, p), before, 'another projection is refused with nothing sent');
    await answeredSignature(b, notify, projection);
    const sent = commandsTo(b, SIGNATURE).filter((request) => bodyOf(request).body.jobId === p.jobId);
    assert.deepEqual(sent.map((request) => bodyOf(request).requestId), [requestId, requestId], 'the lost command and its resend, under one request ID');
    assert.equal(sent[1].body.toString('utf8'), sent[0].body.toString('utf8'), 'with the same body bytes');
    const [[, answered]] = handoffsOn(b, p, SIGNATURE);
    assert.deepEqual([answered.stage, answered.answer.result.answer.status, b.host.counts.signatureCommitments - commitments], ['answered', 'commitment-held', 1]);
  }); });
});

test('ordinary delegated commitments retain the signed CREATE text through dispatch and restart', async (t) => {
  for (const retry of [false, true]) await t.test(retry ? 'retained retry' : 'first dispatch', async (t) => {
    const b = await delegatedBuyerWorld(t, { paid: true }), { p, signature } = await planned(b);
    if (retry) b.gate(COMMITMENTS, 'lose-request');
    await p.call('agreementSubmit', signature);
    const projection = protocolOf(b, p).agreement.signedProjection, text = JSON.stringify(projection);
    assert.notEqual(text, canonicalize(projection), 'the wallet CREATE has noncanonical key order');
    const first = commandsTo(b, COMMITMENTS).at(-1);
    assert.deepEqual(bodyOf(first).body.payload, { jobId: p.jobId, signedProjectionText: text });
    if (retry) {
      b.restart();
      await p.call('protocolRecheck');
      const sends = commandsTo(b, COMMITMENTS);
      assert.equal(sends.length, 2, 'the retained commitment is retried once');
      assert.equal(sends[1].body.toString('utf8'), first.body.toString('utf8'), 'retry keeps the original request bytes');
    }
    assert.equal(protocolOf(b, p).stage, 'seller-committed');
  });
});

test('saved command answers stay immutable through commitment replay, payment recheck and restart', async (t) => {
  for (const route of [COMMITMENTS, PAYMENTS]) {
    for (const status of [200, 503]) {
      await t.test(`${route} answered ${status}`, async (t) => {
        const b = await delegatedBuyerWorld(t, { paid: true });
        const { p, signature } = route === COMMITMENTS ? await planned(b) : await paidPurchase(b);
        const answer = status === 503 ? { error: 'seller_effect_pending', message: 'TEST pending effect' } : { status: 'held' };
        b.changeNext(route, resignedAnswer(b, () => answer, status));
        if (route === COMMITMENTS) await p.call('agreementSubmit', signature);
        else await reportPayment(b, p);
        const [[requestId, entry]] = handoffsOn(b, p, route), saved = canonicalize(entry);
        assert.equal(entry.stage, 'answered');
        const signatures = b.signatures();
        for (const restart of [false, true]) {
          if (restart) b.restart();
          if (route === COMMITMENTS) await p.call('agreementSubmit');
          await p.call('protocolRecheck');
          assert.equal(canonicalize(protocolOf(b, p).delegatedCommandHandoffs[requestId]), saved, 'the saved answer is immutable');
          assert.equal(routeIds(b, route).filter((id) => id === requestId).length, 1, 'the answered command is never sent again');
          assert.equal(b.signatures(), signatures, 'replay needs no wallet signature');
          if (route === PAYMENTS && status === 200) assert.ok(handoffsOn(b, p, route).length > 1, 'pending delivery is re-asked under a new ID');
          for (const [id, later] of handoffsOn(b, p, route)) {
            if (id !== requestId) assert.equal(later.reaskOf, requestId, 'a delivery re-ask links to the original command');
          }
        }
      });
    }
  }
});

const withdrawn = { current: false, code: 'approval_withdrawn' };
const withdraw = (b, p) => b.writeStore('INSERT INTO approval_withdrawals VALUES (?,?)', p.id, new Date(b.now()).toISOString());
const beginMethods = (b, p) => b.control.calls.filter(call => call.id === p.id).map(call => call.method);

test('begin checks withdrawal before recording and again before writing', async t => {
  const b = await delegatedBuyerWorld(t, { sessionLifetimeMs: 600_000 }), local = b.admission.currentLocal();
  for (const [point, code, reads] of [
    ['before', 'approval_withdrawn', 1], ['write', 'approval_withdrawn', 2], ['stop', 'writes_stopped', 1],
    ['local', 'tp1_local_binding_changed', 2], ['expiry', 'session_key_expired', 1], ['terminal', 'approval_terminal', 1],
    ['return', 'approval_withdrawn', 3],
  ]) {
    const p = b.purchase(), sent = b.sent(BEGIN).length;
    const run = runSteps(b, p, 'agreementBeginAccept', { agreementBeginAccept() {
      if (point === 'before') withdraw(b, p);
      if (point === 'write') b.beforeConnect(() => withdraw(b, p));
      if (point === 'stop') b.beforeConnect(() => b.setStopped(true));
      if (point === 'local') b.beforeConnect(() => b.setLocal(OTHER_LOCAL));
      if (point === 'expiry') b.advanceBoth(600_000);
      if (point === 'terminal') b.seedProtocol(p.id, { sellerSessionFinalAt: b.now() });
      if (point === 'return') b.control.change = (method, id, answer) => beginMethods(b, p).length === 3 ? withdrawn : answer;
    } });
    const error = await refusal(run, code, point);
    b.setStopped(false);
    b.setLocal(local);
    b.control.change = null;
    const { sessionBegin, sellerRequests, sellerSuspension } = protocolOf(b, p);
    const attempt = sellerRequests?.[`session:${sessionBegin.requestId}`];
    assert.deepEqual(beginMethods(b, p), Array(reads).fill('readBeginState'));
    assert.equal(b.sent(BEGIN).length - sent, Number(point === 'return'));
    assert.equal(sessionBegin.claim, undefined);
    if (point === 'stop') assert.equal(sellerSuspension.cause, code);
    else if (reads === 1) assert.equal(attempt, undefined);
    else if (point === 'return') assert.deepEqual([attempt.lastClass, attempt.answer], [UNKNOWN, undefined]);
    else assert.deepEqual([error.dispatched, attempt.clearAttempts, attempt.lastClass], [false, 1, NOT_SENT]);
  }

  const p = b.purchase(), { args } = await runSteps(b, p, 'agreementBeginAccept');
  const { claim, ...signed } = protocolOf(b, p).sessionBegin, records = b.records(p.id), sent = frontCounts(b);
  assert.equal(beginMethods(b, p).length, 3);
  for (const close of [true, false]) {
    b.seedProtocol(p.id, { sessionBegin: signed });
    let calls = 0;
    b.control.change = (method, id, answer) => ++calls === 2 && close ? withdrawn : answer;
    const replay = p.call('agreementBeginAccept', args.agreementBeginAccept);
    if (close) await assert.rejects(replay, { code: withdrawn.code });
    else await replay;
    assert.deepEqual([calls, frontCounts(b), b.records(p.id), protocolOf(b, p).sessionBegin.claim], [2, sent, records, close ? undefined : claim]);
  }
});

const firstPair = (b, p) => ({ approvedAt: b.now(), approvedAmountOs: b.stored(p.id).terms.price.amountOs });
const snapshotOf = (b, p) => protocolOf(b, p).sessionBegin.approvalSnapshot;
async function bootstrapCall(b) {
  const p = b.purchase(), { out } = await runSteps(b, p, 'agreementIdentity');
  const args = STEP_ARGS.agreementDelegation(b, out);
  return { p, call: () => p.call('agreementDelegation', args) };
}
const changedPair = answer => {
  const signedDelegation = { ...answer.signedDelegation, signature: 'different' };
  return { ...answer, signedDelegation, rev: sha256Hex(canonicalize(signedDelegation)) };
};

for (const gate of ['write', 'return']) {
  test(`bootstrap checks a concurrent approval before ${gate}`, async t => {
    const b = await delegatedBuyerWorld(t), { p, call } = await bootstrapCall(b);
    const pair = firstPair(b, p), endpoint = b.host.native.listing.seller.publicEndpoint;
    const reached = Promise.withResolvers(), release = Promise.withResolvers();
    if (gate === 'write') b.beforeConnect(() => { reached.resolve(); return release.promise; });
    const pause = gate === 'write' ? { reached: reached.promise, release: release.resolve } : b.holdNext(BOOTSTRAP);
    const waiting = call();
    await pause.reached;
    b.setEndpoint(() => ({ endpoint, approval: { ...b.reader, read: id => ({ ...b.reader.read(id), ...pair }) } }));
    const held = b.holdNext(BOOTSTRAP), winner = call();
    await held.reached;
    pause.release();
    try {
      await assert.rejects(waiting, { code: 'approval_scope_changed' });
      assert.equal(b.sent(BOOTSTRAP).length, gate === 'write' ? 1 : 2);
      assert.equal(protocolOf(b, p).identity, undefined);
      assert.deepEqual(snapshotOf(b, p).approved, pair);
    } finally {
      held.release();
      await winner;
    }
  });
}

test('bootstrap saves the signature and revision with its selected reader', async t => {
  const b = await delegatedBuyerWorld(t), { p, call } = await bootstrapCall(b);
  let selections = 0;
  b.setEndpoint(() => ++selections <= 2 ? { endpoint: b.host.native.listing.seller.publicEndpoint, approval: b.reader } : undefined);
  const { message } = await call();
  const { payload, signature } = protocolOf(b, p).sessionDelegation;
  assert.equal(snapshotOf(b, p).signedRev, sha256Hex(canonicalize({ payload, signature })));
  assert.equal(selections, 2);
  b.restart();
  b.setEndpoint(() => ({ endpoint: b.host.native.listing.seller.publicEndpoint, approval: b.reader }));
  assert.equal((await call()).message, message);
  assert.equal(b.sent(BOOTSTRAP).length, 1);
});

test('delegated requests check the selected approval before writing and returning', async t => {
  await t.test('begin selects the reader and bootstrap requires both methods', async t => {
    const b = await delegatedBuyerWorld(t), p = b.purchase();
    const { out } = await runSteps(b, p, 'agreementBeginRequest');
    const calls = alternateBeginReader(b);
    await p.call('agreementBeginAccept', STEP_ARGS.agreementBeginAccept(b, out));
    assert.deepEqual(calls, { selections: 2, wrong: 0 });
    const endpoint = b.host.native.listing.seller.publicEndpoint;
    b.setEndpoint(() => ({ endpoint, approval: b.reader }));
    out.agreementIdentity = await p.call('agreementIdentity', { address: b.address });
    const args = STEP_ARGS.agreementDelegation(b, out);
    for (const missing of ['begin', 'read']) {
      b.setEndpoint(() => ({ endpoint, approval: incompleteReader(b.reader, missing) }));
      await assert.rejects(p.call('agreementDelegation', args), { code: 'seller_agent_unavailable' });
    }
    assert.equal(b.sent(BOOTSTRAP).length, 0);
    assert.equal(snapshotOf(b, p).signedRev, null);
  });

  await t.test('identity checks the retained signature independently of the reader revision', async t => {
    const b = await delegatedBuyerWorld(t), { p, call } = await bootstrapCall(b);
    const { message } = await call(), answer = b.reader.read(p.id);
    const { sessionDelegation } = protocolOf(b, p);
    b.seedProtocol(p.id, { sessionDelegation: { ...sessionDelegation, signature: 'different' } });
    b.control.change = () => answer;
    await assert.rejects(p.call('agreementIdentityAccept', { presentationSignature: b.walletSign(message) }), { code: 'approval_revision_changed' });
    assert.equal(b.sent(IDENTITY).length, 0);
  });

  await t.test('bootstrap stops at exact scope expiry while both approval deadlines are live', async t => {
    const b = await delegatedBuyerWorld(t, { sessionLifetimeMs: 660_000 }), { p, call } = await bootstrapCall(b);
    const { expiresAt, originalDeadline, currentDeadline } = snapshotOf(b, p);
    assert.ok(expiresAt < Math.min(originalDeadline, currentDeadline));
    b.beforeConnect(() => b.advanceBoth(expiresAt - b.now()));
    await assert.rejects(call(), { code: 'session_key_expired' });
    assert.equal(b.sent(BOOTSTRAP).length, 0);
  });

  await t.test('withdrawal after state read stops an explicit payment resume', async t => {
    // This case runs with a seller's own key object, which signs any answer: the key of the seller package signs no suspension, and the
    // buyer reads one a seller's own key signed.
    const b = await delegatedBuyerWorld(t, { paid: true, sendControl: { capabilities: withOwnKeyObject } }), { p } = await paidPurchase(b);
    b.approval.script.push('refuse');
    await reportPayment(b, p);
    const { sellerSuspension } = protocolOf(b, p), sent = b.commandSends(PAYMENTS).length;
    const seen = refuseResumedPayment(b, true);
    await p.call('protocolRecheck', { resumeSuspensionId: sellerSuspension.id });
    assert.deepEqual(seen, { routes: [STATE, PAYMENTS], checks: 1 });
    assert.equal(lastEvent(b, p, 'native-evidence').code, 'approval_withdrawn');
    assert.deepEqual(protocolOf(b, p).sellerSuspension, sellerSuspension);
    assert.equal(b.commandSends(PAYMENTS).length, sent);
  });

  const sentinel = new Error('read failed'), unreadable = 'approval_unreadable';
  for (const begin of [true, false]) {
    const b = await delegatedBuyerWorld(t);
    for (const [change, code = unreadable] of [
      ...['approval_missing', 'approval_withdrawn', 'approval_terminal', unreadable].map(code => [() => ({ current: false, code }), code]),
      [() => { throw sentinel; }], [() => Promise.reject(sentinel)], [() => []], [() => null],
      [() => ({ current: false, code: 'other' })], [() => ({ ...withdrawn, extra: true })],
      [answer => ({ ...answer, extra: true })], [() => ({ current: 1 })], [() => ({})],
    ]) {
      b.control.change = null;
      const { call } = begin ? { call: () => runSteps(b, b.purchase(), 'agreementBeginAccept') } : await bootstrapCall(b);
      const writes = b.control.passed;
      let result;
      b.control.change = (method, id, answer) => {
        if (method !== (begin ? 'readBeginState' : 'read')) return answer;
        try { return result = change(answer); } catch (error) { result = error; throw error; }
      };
      const error = await refusal(call(), code, 'reader result');
      if (code === unreadable && result?.code !== unreadable) assert.equal(error.cause, result);
      assert.equal(error.details, undefined);
      assert.equal(b.control.passed, writes);
    }
  }

  const comparisons = await delegatedBuyerWorld(t);
  const scope = 'approval_scope_changed', deadline = 'approval_deadline_changed', expired = 'session_key_expired';
  for (const [patch, code] of [
    [() => ({ buyer: 'other' }), scope], [() => ({ purchaseId: 'other' }), scope], [a => ({ binding: { ...a.binding } }), scope],
    [() => ({ approvedAt: 1 }), unreadable], [() => ({ approvedAmountOs: '1' }), unreadable],
    [() => ({ approvedAmountOs: '01', approvedAt: 1 }), unreadable], [() => ({ approvedAmountOs: '0', approvedAt: 1 }), scope],
    [a => ({ originalDeadline: a.originalDeadline + 1 }), deadline], [a => ({ currentDeadline: a.currentDeadline + 1 }), deadline],
    [a => ({ signedDelegation: { ...a.signedDelegation, extra: 0 } }), unreadable], [() => ({ rev: 'bad' }), unreadable],
    [() => ({ terminal: true }), unreadable], [() => ({ withdrawn: true }), unreadable], [() => ({ currentDeadline: 1.1 }), unreadable],
    [() => ({ originalDeadline: comparisons.now() }), expired], [a => ({ ...changedPair(a), currentDeadline: comparisons.now() }), expired],
    [a => ({ ...changedPair(a), originalDeadline: a.originalDeadline + 1 }), 'approval_revision_changed'],
    [a => ({ currentDeadline: a.currentDeadline + 1, buyer: 'other' }), deadline],
  ]) {
    const b = comparisons;
    b.control.change = null;
    const { call } = await bootstrapCall(b), writes = b.control.passed;
    b.control.change = (method, id, a) => ({ ...a, ...patch(a) });
    await refusal(call(), code, String(patch));
    assert.equal(b.control.passed, writes);
  }
  const b = await delegatedBuyerWorld(t), endpoint = b.host.native.listing.seller.publicEndpoint;
  const { p, call } = await bootstrapCall(b), original = protocolOf(b, p);
  const approved = firstPair(b, p);
  b.control.change = (method, id, a) => ({ ...a, ...approved });
  b.failWrites(({ event }) => event === 'protocol_seller_approval_saved');
  const sent = frontCounts(b);
  const failed = await refusal(call(), unreadable, 'approval save');
  assert.match(failed.cause.message, /process stops/);
  assert.equal(snapshotOf(b, p).approved, null);
  assert.deepEqual(frontCounts(b), sent);
  b.failWrites(null);
  await call();
  const finished = protocolOf(b, p), records = b.records(p.id), after = frontCounts(b);
  assert.deepEqual(snapshotOf(b, p).approved, approved);
  const restore = { ...original, identity: undefined, challenge: undefined, sessionBegin: finished.sessionBegin,
    sessionDelegation: finished.sessionDelegation, sellerRequests: finished.sellerRequests };
  for (const closed of [true, false]) {
    b.seedProtocol(p.id, restore);
    const count = b.control.calls.length;
    b.control.change = (method, id, a) => closed ? withdrawn : { ...a, ...approved };
    if (closed) await assert.rejects(call(), { code: withdrawn.code });
    else await call();
    assert.deepEqual([b.control.calls.length - count, frontCounts(b), b.records(p.id)], [1, after, records]);
  }

  b.control.change = null;
  const { p: q } = await identified(b), held = b.holdNext(CONTEXT), start = b.commandSends().length;
  let selections = 0, decoys = 0;
  b.setEndpoint(() => ({ endpoint, approval: ++selections === 1 ? { ...b.reader, read() { decoys++; throw sentinel; } } : b.reader }));
  const pending = q.call('agreementContextAccept');
  await held.reached;
  b.control.change = () => withdrawn;
  held.release();
  await refusal(pending, withdrawn.code, 'late close');
  const record = b.records(q.id).at(-1)[1];
  assert.deepEqual([decoys, b.commandSends().length - start, record.lastClass, record.answer, entryOf(b, q, 'contextAcceptance').answer],
    [0, 1, UNKNOWN, undefined, undefined]);
  const recorder = b.requestRecords(q.id), body = bodyOf(commandsTo(b, CONTEXT).at(-1));
  assert.throws(() => recorder.start(COMMANDS, { ...body, bodyHash: '0'.repeat(64) }), { code: 'stored_request_mismatch' });
  const first = recorder.start(COMMANDS, body), winner = recorder.start(COMMANDS, body);
  const latest = b.records(q.id);
  first.finish(NOT_SENT);
  assert.deepEqual(b.records(q.id), latest);
  winner.finish(NOT_SENT);
  assert.equal(b.records(q.id).at(-1)[1].clearAttempts, record.clearAttempts + 1);
  b.setEndpoint(() => ({ endpoint, approval: b.reader }));
  b.control.change = null;

  for (const equal of [true, false]) {
    const { p: rival, call: bootstrap } = await bootstrapCall(b), pair = firstPair(b, rival);
    const before = b.sent(BOOTSTRAP).length;
    b.control.change = (method, id, a) => {
      const sessionBegin = protocolOf(b, rival).sessionBegin;
      if (!sessionBegin.approvalSnapshot.approved) b.seedProtocol(id, { sessionBegin: { ...sessionBegin,
        approvalSnapshot: { ...sessionBegin.approvalSnapshot, approved: pair } } });
      return { ...a, ...pair, approvedAt: pair.approvedAt + Number(!equal) };
    };
    if (equal) await bootstrap();
    else await assert.rejects(bootstrap(), { code: scope });
    assert.deepEqual([snapshotOf(b, rival).approved, b.sent(BOOTSTRAP).length - before], [pair, Number(equal)]);
    b.control.change = null;
  }

  const paid = await delegatedBuyerWorld(t, { paid: true }), { p: payment } = await paidPurchase(paid);
  let route, checked = false;
  paid.control.beforeTransmit = next => { route = next; };
  paid.control.change = (method, id, answer) => {
    if (route === PAYMENTS) checked = true;
    return { ...answer, approvedAt: null, approvedAmountOs: null };
  };
  await reportPayment(paid, payment);
  assert.ok(checked);
  assert.equal(paid.commandSends(PAYMENTS).length, 0);
});

test('reopening a purchase keeps the original approval comparisons', async t => {
  let b, count = 0;
  const scope = 'approval_scope_changed', deadline = 'approval_deadline_changed', revision = 'approval_revision_changed';
  for (const [field, code] of [
    ['unchanged'], ['purchaseId', scope], ['buyer', scope], ['binding', scope], ['approvedAt', scope], ['approvedAmountOs', scope],
    ['lost', scope], ['originalDeadline', deadline], ['currentDeadline', deadline], ['expiresAt', deadline],
    ['bindingDigest', scope], ['signed', revision], ['both', revision], ['missing', 'approval_missing'], ['invalid', 'approval_unreadable'],
  ]) {
    if (count++ % 3 === 0) b = await delegatedBuyerWorld(t);
    b.control.change = null;
    const { p, call } = await bootstrapCall(b), pair = firstPair(b, p);
    b.control.change = (method, id, a) => ({ ...a, ...pair });
    const { message } = await call(), saved = snapshotOf(b, p), reader = b.reader;
    assert.deepEqual(saved.approved, pair);
    b.restart();
    assert.notEqual(b.reader, reader);
    assert.deepEqual(snapshotOf(b, p), saved);
    const { sessionBegin, sessionDelegation } = protocolOf(b, p);
    if (field === 'both') b.seedProtocol(p.id, { sessionDelegation: { ...sessionDelegation, signature: 'different' } });
    if (field === 'expiresAt') b.seedProtocol(p.id, { sessionBegin: { ...sessionBegin, scope: { ...sessionBegin.scope, expiresAt: saved.expiresAt + 1 } } });
    if (['bindingDigest', 'missing', 'invalid'].includes(field)) {
      const altered = { bindingDigest: { ...saved, bindingDigest: '0'.repeat(64) }, invalid: { ...saved, signedRev: 3 } };
      b.seedProtocol(p.id, { sessionBegin: { ...sessionBegin, approvalSnapshot: altered[field] } });
    }
    b.control.change = (method, id, a) => {
      const answer = { ...a, ...pair };
      if (field === 'signed') return changedPair(answer);
      if (field === 'lost') return a;
      if (field === 'binding') return { ...answer, binding: { ...a.binding } };
      if (field in answer) answer[field] += 1;
      return answer;
    };
    const before = b.sent(IDENTITY).length, run = p.call('agreementIdentityAccept', { presentationSignature: b.walletSign(message) });
    if (code) await refusal(run, code, field);
    else await run;
    assert.equal(b.sent(IDENTITY).length - before, Number(!code));
    if (!['bindingDigest', 'missing', 'invalid'].includes(field)) assert.deepEqual(snapshotOf(b, p), saved);
  }
  b.control.change = null;
  await checkApprovalSpace(await delegatedBuyerWorld(t));
});

async function checkApprovalSpace(b) {
  const unit = 1024 * 1024, request = 65536, response = 524288, extension = 256;
  const sample = b.purchase(), initial = b.stored(sample.id).state;
  await runSteps(b, sample, 'agreementBeginRequest');
  const state = b.stored(sample.id).state, { sessionBegin, challengeScope } = state.protocol;
  const size = value => Buffer.byteLength(JSON.stringify(value));
  const reserve = response + 2 * request + extension;
  await runSteps(b, sample, 'agreementBeginAccept');
  const { body } = protocolOf(b, sample).sessionBegin;
  const filled = { sessionBegin: { ...sessionBegin, body, padding: '' }, challengeScope };
  const room = unit - size(filled) - (reserve - request);
  const before = frontCounts(b);
  for (const suffix of ['', 'x', 'é', '"']) {
    const p = b.purchase(), { out } = await runSteps(b, p, 'agreementBeginRequest');
    const begin = protocolOf(b, p).sessionBegin;
    b.seedProtocol(p.id, { sessionBegin: { ...begin, padding: 'x'.repeat(room - Number(suffix === 'é' || suffix === '"')) + suffix } });
    const prior = rowBytes(b, p);
    b.control.change = () => withdrawn;
    await refusal(p.call('agreementBeginAccept', STEP_ARGS.agreementBeginAccept(b, out)), suffix ? 'seller_request_limit' : withdrawn.code, 'signed begin');
    if (suffix) assert.equal(rowBytes(b, p), prior);
    else {
      const bytes = JSON.stringify(b.stored(p.id).state);
      b.restart();
      assert.equal(JSON.stringify(b.stored(p.id).state), bytes);
    }
  }
  b.control.change = null;

  // Fill answers before later requests, then handoff bodies beside one pending response.
  const sellerRequests = {}, delegatedCommandHandoffs = {};
  for (let i = 0; i < 32; i++) sellerRequests[`session:answer-${i}`] = { bodyB64: 'AAAA', answer: { headers: {}, bodyB64: 'A'.repeat(response - 4) } };
  for (let i = 0; i < 256; i++) sellerRequests[`session:request-${i}`] = { bodyB64: 'A'.repeat(request - (i ? 0 : 128)) };
  for (let i = 0; i < 128; i++) delegatedCommandHandoffs[i] = { bodyB64: 'A'.repeat(request), answer: 'A'.repeat(response - request - 2) };
  delegatedCommandHandoffs[0] = { bodyB64: '' };
  const patch = { sellerRequests, delegatedCommandHandoffs, padding: '' };
  const remaining = 128 * unit - size({ ...state, protocol: { ...state.protocol, ...patch } }) - reserve - response - 4096;
  assert.ok(remaining > 0 && size(state) > size(initial));
  for (const suffix of ['', 'x', 'é', '"']) {
    const p = b.purchase();
    b.seedProtocol(p.id, { ...patch, padding: 'x'.repeat(remaining - Number(suffix === 'é' || suffix === '"')) + suffix });
    const digest = () => sha256Hex(JSON.stringify(b.stored(p.id).state));
    const prior = digest(), call = p.call('agreementBeginRequest', { address: b.address });
    if (suffix) {
      await refusal(call, 'seller_request_limit', 'whole state');
      assert.equal(digest(), prior);
    } else {
      await call;
      const saved = digest();
      assert.notEqual(saved, prior);
      b.restart();
      assert.equal(digest(), saved);
    }
  }
  assert.deepEqual(frontCounts(b), before);
}
