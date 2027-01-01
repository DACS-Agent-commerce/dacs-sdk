import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS } from '@kynesyslabs/dacs/wire';
import { createSellerAgentClient, createSellerHttpHandler } from '../src/dacs/seller-http.mjs';
import { createWireContext } from '../src/dacs/seller-wire-requests.mjs';
import { TEST_BINDING, testEffectBoundary } from './helpers/agent-signing.mjs';
import { distinctHeaders } from './helpers/listener-host.mjs';
import { FIXTURE_PROFILE } from './helpers/wire-authority-fixture.mjs';

// P2.3 — Once a parsed reply reaches the session handler, its 409 must not incur a pre-dispatch refusal.
function fixture(profile) {
  const agent = {
    claim: 'seller', retainsPaymentWork: assert.fail, assertSettlementCredit: assert.fail,
    transportAgreementOf: assert.fail, continuationEvidenceOf: assert.fail,
  };
  const binding = profile === undefined ? TEST_BINDING : { ...TEST_BINDING, profile };
  const wire = createWireContext({
    agent, binding, effectBoundary: testEffectBoundary({ binding }).effectBoundary,
    signer: { claim: agent.claim, sign: assert.fail, readOnlyAnswerSigner: assert.fail },
    store: { bind() {}, purchaseProfile: assert.fail, sessionTerminal: assert.fail, reservationAccounting: { reserveAccounted: assert.fail } },
    journal: {}, requireDelegation: false, stopped: () => false, tp1Network: { connection: assert.fail },
    ready: assert.fail, now: Date.now, readCommitmentReceipt: assert.fail,
  });
  const refused = [];
  const context = {
    path: DACS_SELLER_HTTP_PATHS.context, challengePath: DACS_SELLER_HTTP_PATHS.contextChallenge,
    challengeOnWire: assert.fail,
    messageLimit: { enter: assert.fail, refused: address => refused.push(address) },
  };
  return { agent, wire, context, refused };
}

test('a session reply handled with 409 is not charged again by the HTTP listener', async () => {
  const { agent, wire, context, refused } = fixture(FIXTURE_PROFILE);
  const url = DACS_SELLER_SESSION_PATHS.replies;
  const reply = () => ({ status: 409, bodyBytes: '{}', proofHeader: 'test' });
  const handler = createSellerHttpHandler(agent, { wire, context, sessionRoutes: { handlers: { [url]: reply } } });
  const headers = { 'content-type': 'application/json' };
  const req = Object.assign(new PassThrough(), {
    url, method: 'POST', headers, headersDistinct: distinctHeaders(headers),
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' },
  });
  const res = { writeHead(status) { this.statusCode = status; }, end() {}, once() {}, off() {} };
  req.end('{}');
  await handler(req, res);
  assert.equal(res.statusCode, 409);
  assert.deepEqual(refused, [], 'the session handler already took responsibility for this reply');
});

test('an ordinary host returns 404 for replies even when a handler is present', async () => {
  const { agent, wire, context } = fixture();
  const url = DACS_SELLER_SESSION_PATHS.replies;
  const handler = createSellerHttpHandler(agent, { wire, context, sessionRoutes: { handlers: { [url]: assert.fail } } });
  const headers = { 'content-type': 'application/json' };
  const req = Object.assign(new PassThrough(), {
    url, method: 'POST', headers, headersDistinct: distinctHeaders(headers),
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' },
  });
  let body = '';
  const res = { writeHead(status) { this.statusCode = status; }, end(chunk = '') { body += chunk; }, once() {}, off() {} };
  req.end('{}');
  await handler(req, res);
  assert.equal(res.statusCode, 404);
  assert.equal(JSON.parse(body).error, 'not_found');
});

test('ordinary identity uses a mutable JSON body without charging the refusal limiter', async () => {
  const { agent, wire, context, refused } = fixture();
  const url = DACS_SELLER_SESSION_PATHS.identity;
  let received;
  const sessionRoutes = { handlers: { [url]: ({ body }) => {
    received = body;
    return { status: 409, bodyBytes: '{}', proofHeader: 'test' };
  } } };
  assert.doesNotThrow(() => createSellerHttpHandler(agent, { wire, sessionRoutes }));
  const handler = createSellerHttpHandler(agent, { wire, context, sessionRoutes });
  const headers = { 'content-type': 'application/json' };
  const req = Object.assign(new PassThrough(), {
    url, method: 'POST', headers, headersDistinct: distinctHeaders(headers),
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' },
  });
  const res = { writeHead(status) { this.statusCode = status; }, end() {}, once() {}, off() {} };
  req.end('{"nested":{}}');
  await handler(req, res);
  assert.equal(res.statusCode, 409);
  assert.equal(Object.isFrozen(received.nested), false);
  assert.deepEqual(refused, []);
});

test('the ordinary loopback client keeps the refusal code and first 200 message characters', async () => {
  const error = 'canonical.combining_mark_limit', message = 'x'.repeat(205);
  const fetchImpl = async () => Response.json({ error, message }, { status: 400 });
  const client = createSellerAgentClient({ url: 'http://127.0.0.1', fetchImpl });
  await assert.rejects(client.propose({}), { code: error, status: 400, message: message.slice(0, 200) });
});
