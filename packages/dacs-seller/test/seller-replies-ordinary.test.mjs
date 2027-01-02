import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize } from '@kynesyslabs/dacs';
import { verifySessionAnswer } from '../../dacs-client/src/dacs/session-answer-proof.mjs';
import { ENDPOINT, signingWorld } from './helpers/session-answer-world.mjs';
import { BEGIN_PATH, beginWorld } from './helpers/delegated-session-routes-world.mjs';
import { custodyWorld } from './helpers/delegated-custody-fixture.mjs';
import { sellerSessionStore } from '../src/dacs/seller-delegated-keys.mjs';
import { sellerCapabilityStore } from '../src/dacs/seller-delegated-capabilities.mjs';
import { createDelegatedSessionRoutes } from '../src/dacs/seller-delegated-sessions.mjs';

test('ordinary delegated begin and exact replay leave replies empty while two-sided orders are off', async t => {
  const order = await beginWorld(t);
  const body = order.body(), { wire, roles } = await signingWorld(t);
  const w = await custodyWorld(t, { listingPin: body.scope.listingPin });
  const { internals, sessions, hostLease } = w.custody;
  const now = () => w.clock.time;
  const routes = createDelegatedSessionRoutes({
    twoSided: false, listing: order.listing, wire, internals, sessions, hostLease, now, publicEndpoint: ENDPOINT,
    store: sellerSessionStore(internals), capabilityStore: sellerCapabilityStore(internals), maxStartsPerHour: 12,
    context: { orderRefusal: null }, // as the host on a deployment with a proven window
  });
  const send = body => routes.handlers[BEGIN_PATH]({
    body, rawBody: Buffer.from(canonicalize(body)), signal: new AbortController().signal,
  });
  assert.equal(routes.nextStartFreeInMs, undefined);
  await assert.rejects(send({ ...body, partyCheck: 'two-sided' }), { code: 'seller_session_request_invalid', status: 400 });
  assert.equal(internals.readSession(body.scope.jobId), null);
  assert.equal(roles.counts.readOnly, 0);
  const first = await send(body);
  assert.equal(first.status, 200);
  verifySessionAnswer({ header: first.proofHeader, status: first.status, bodyBytes: first.bodyBytes, path: BEGIN_PATH,
    requestBytes: Buffer.from(canonicalize(body)), requestId: body.requestId, seller: order.seller, endpoint: ENDPOINT, now });
  assert.equal(roles.counts.readOnly, 1);
  const beforeReplay = roles.counts.readOnly;
  const replay = await send(body);
  assert.deepEqual(replay.bodyBytes, first.bodyBytes);
  assert.equal(replay.proofHeader, first.proofHeader);
  assert.equal(roles.counts.readOnly - beforeReplay, 0);
  assert.equal(roles.counts.effect, 0);
  assert.deepEqual(internals.db.prepare('SELECT * FROM seller_replies').all(), []);
});
