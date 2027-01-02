import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize } from '@kynesyslabs/dacs';
import { signingWorld, ENDPOINT } from './helpers/session-answer-world.mjs';
import { BEGIN_PATH, beginWorld } from './helpers/delegated-session-routes-world.mjs';
import { custodyWorld } from './helpers/delegated-custody-fixture.mjs';
import { sellerSessionStore } from '../src/dacs/seller-delegated-keys.mjs';
import { sellerCapabilityStore } from '../src/dacs/seller-delegated-capabilities.mjs';
import { createDelegatedSessionRoutes } from '../src/dacs/seller-delegated-sessions.mjs';

// The HTTP handler refuses new text with a long run before it reaches this route; it lets only the bytes of a saved begin through.
for (const twoSided of [false, true]) test(`a ${twoSided ? 'two-sided' : 'saved ordinary'} begin with a long run is ${twoSided ? 'refused as an invalid request' : 'judged by its terms as before'}`, async t => {
  const order = await beginWorld(t), body = order.body({ challengeScope: { payee: '\u0300'.repeat(31) } }), { wire } = await signingWorld(t);
  const w = await custodyWorld(t, { listingPin: body.scope.listingPin });
  const { internals, sessions, hostLease } = w.custody;
  const { handlers } = createDelegatedSessionRoutes({ twoSided, listing: order.listing, wire, internals, sessions, hostLease, now: () => w.clock.time,
    publicEndpoint: ENDPOINT, store: sellerSessionStore(internals), capabilityStore: sellerCapabilityStore(internals), maxStartsPerHour: 12,
    context: { orderRefusal: null } }); // as the host on a deployment with a proven window
  const send = () => handlers[BEGIN_PATH]({ body, rawBody: Buffer.from(canonicalize(body)), signal: new AbortController().signal });
  if (twoSided) await assert.rejects(send(), { status: 400, code: 'seller_session_request_invalid' });
  else {
    const first = await send();
    assert.deepEqual([first.status, JSON.parse(first.bodyBytes).error], [409, 'context_scope_invalid']);
    assert.deepEqual(await send(), first);
  }
});
