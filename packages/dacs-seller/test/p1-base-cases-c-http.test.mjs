import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS } from '@kynesyslabs/dacs/wire';
import { createSellerHttpHandler } from '../src/dacs/seller-http.mjs';
import { createWireContext } from '../src/dacs/seller-wire-requests.mjs';
import { TEST_BINDING, testEffectBoundary } from './helpers/agent-signing.mjs';
import { distinctHeaders } from './helpers/listener-host.mjs';

// P2.3 — Once a parsed reply reaches the session handler, its 409 must not incur a pre-dispatch refusal.
test('a session reply handled with 409 is not charged again by the HTTP listener', async () => {
  const agent = {
    claim: 'seller', retainsPaymentWork: assert.fail, assertSettlementCredit: assert.fail,
    transportAgreementOf: assert.fail, continuationEvidenceOf: assert.fail,
  };
  const wire = createWireContext({
    agent, binding: TEST_BINDING, effectBoundary: testEffectBoundary().effectBoundary,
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
