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

const withdrawn = { current: false, code: 'approval_withdrawn' };
const withdraw = (b, p) => b.writeStore('INSERT INTO approval_withdrawals VALUES (?,?)', p.id, new Date(b.now()).toISOString());
const beginMethods = (b, p) => b.control.calls.filter(call => call.id === p.id).map(call => call.method);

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




test('session refusals keep the complete answer and display a plain code across restarts', async (t) => {
  const { signSessionAnswer } = await import('../../dacs-seller/src/dacs/seller-session-answer.mjs');
  const b = await delegatedBuyerWorld(t, { paid: true }), { sellerKey, listing } = b.native;
  const session = 'TEST-session-123', hex = 'af01'.repeat(16), encoded = Buffer.from(hex, 'hex').toString('base64url');
  for (const [path, prior, step, saved, error] of [
    [BEGIN, 'agreementBeginRequest', 'agreementBeginAccept', (p) => p.sessionBegin.refusal, session],
    [BOOTSTRAP, 'agreementIdentity', 'agreementDelegation', (p) => p.sessionDelegation.bootstrapRefusal, hex],
    [IDENTITY, 'agreementDelegation', 'agreementIdentityAccept', (p) => p.sessionDelegation.identityRefusal, encoded],
  ]) {
    const p = b.purchase(), { out } = await runSteps(b, p, prior), args = STEP_ARGS[step](b, out);
    const answer = { error, message: [session, hex, encoded].join(' ') }, status = 409;
    b.changeNext(path, async ({ headers }) => {
      const request = b.sent(path).at(-1), body = Buffer.from(canonicalize(answer));
      const proof = await signSessionAnswer({ wire: { signer: sellerKey, readSigner: () => sellerKey }, publicEndpoint: listing.seller.publicEndpoint,
        path, requestId: bodyOf(request).requestId, requestBytes: request.body, status, bodyBytes: body, now: b.now });
      return { status, headers: { ...headers, [PROOF]: proof }, body };
    });
    const check = () => assert.rejects(p.call(step, args), { code: 'seller_refusal_invalid',
      message: 'the seller refused this request: seller_refusal_invalid', details: { status } });
    await check();
    const sent = frontCounts(b);
    b.restart();
    await check();
    assert.deepEqual(frontCounts(b), sent);
    assert.deepEqual(saved(protocolOf(b, p)), { status, ...answer });
    const events = b.events(p.id).filter(({ type }) => type === 'protocol_seller_session_refused');
    assert.deepEqual(events.map(({ data }) => data), [{ stage: protocolOf(b, p).stage, code: 'seller_refusal_invalid', status }]);
  }
});

test('a signed seller refusal of a delegated proposal is saved and replayed without a new send', async (t) => {
  const b = await delegatedBuyerWorld(t), { p, signature } = await planned(b), from = b.sent(COMMANDS).length;
  const replaced = replaceNextProposal(b, () => { throw new Error('TEST the proposal run failed'); });
  let previous = null;
  // `proposals` is how many proposal sends `run` makes; each is signed, as each state read is.
  const checkpoint = async (leg, run, proposals = 0) => {
    const before = { log: b.sent(COMMANDS).length, signatures: sellerSignatures(b) };
    await run();
    const [[x, entry]] = handoffsOn(b, p, PROPOSALS), { refusal } = entry;
    assert.deepEqual([handoffsOn(b, p, PROPOSALS).length, entry.stage, refusal.status, refusal.error, refusal.message], [1, 'answered', 503, 'operation_uncertain', 'the seller refused this request: operation_uncertain'], `${leg}: the refusal is saved`);
    assert.deepEqual([entry.answer.result.answer, protocolOf(b, p).agreementBinding], [json(b.relayed(PROPOSALS)[0].answer.body).result.answer, undefined], `${leg}: as the seller's answer, with no binding`);
    assert.deepEqual([agreementAttempt(b, p).outcome, agreementAttempt(b, p).reason, b.stored(p.id).status], ['indeterminate', `proposal-publication: ${refusal.message}`, 'agreement_pending'], `${leg}: the noted outcome`);
    assert.deepEqual(routeIds(b, PROPOSALS, from), [x], `${leg}: one proposal send`);
    const signedSends = routeIds(b, STATE, before.log).length + proposals;
    assert.deepEqual([commandLog(b, before.log).length, grownBy(sellerSignatures(b), before.signatures)], [signedSends, [signedSends, signedSends]], `${leg}: the sends, each signed`);
    assert.deepEqual([replaced.runs, b.host.counts.baseCalls.receiveProposal], [1, 1], `${leg}: one seller proposal run`);
    if (previous !== null) assert.equal(canonicalize(entry), previous, `${leg}: the saved entry is unchanged`);
    previous = canonicalize(entry);
  };
  await checkpoint('the first send', () => p.call('agreementSubmit', signature), 1);
  await checkpoint('an immediate repeat', () => p.call('agreementSubmit'));
  await checkpoint('a repeat after a restart', async () => { b.restart(); await p.call('agreementSubmit'); });
});

test('a lost answer to a payment re-ask is asked again under a new command ID with the same payload and no second transfer', async (t) => {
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

  // Once the evidence reads again, the lost re-ask is asked again under a new ID and the purchase reaches its Deliverable.
  script.programRead = null;
  await p.call('protocolRecheck');
  const entries = payments(), [newestId, newest] = entries.at(-1);
  assert.equal(entries.length, 3);
  assert.deepEqual([newestId === lostId, newest.reaskOf, payloadOf(newest), newest.stage, isReady(newest)], [false, firstId, payloadOf(first), 'answered', true],
    'the newest re-ask has a new ID, names the first command, carries its payload and was answered with a ready delivery');
  assert.equal(entries.find(([requestId]) => requestId === lostId)[1].stage, 'pending', 'the lost re-ask stays pending');
  const sent = b.commandSends(PAYMENTS).map(({ requestId }) => requestId);
  assert.deepEqual([sent.length, sent.filter((requestId) => requestId === lostId).length], [3, 1], 'three payments commands, the lost one sent once');
  assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage], ['settled_verified', 'delivered'], 'the purchase reached its Deliverable');
  assert.equal(b.signatures(), signed, 'no wallet call, so no second transfer');
});
