import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalize } from '@kynesyslabs/dacs';
import { BEGIN_PATH, BOOTSTRAP_PATH, beginWorld, jobOf } from './helpers/delegated-session-routes-world.mjs';
import { custodyWorld } from './helpers/delegated-custody-fixture.mjs';
import { LOCAL } from './helpers/seller-key-fixture.mjs';
import { ENDPOINT, signingWorld } from './helpers/session-answer-world.mjs';
import { sellerContextScopeHash } from '../src/dacs/seller-transport-auth.mjs';
import { sellerSessionStore } from '../src/dacs/seller-delegated-keys.mjs';
import { sellerCapabilityStore } from '../src/dacs/seller-delegated-capabilities.mjs';
import { createDelegatedSessionRoutes } from '../src/dacs/seller-delegated-sessions.mjs';

async function setup(t, { twoSided, balanceOs, maxStartsPerHour = 12 }) {
  const order = await beginWorld(t);
  const { wire, binding } = await signingWorld(t);
  const listingPin = order.body().scope.listingPin;
  const now = () => order.clock.time;
  const db = await custodyWorld(t, { listingPin });
  db.clock.time = order.clock.time;
  const { internals, sessions, hostLease } = db.custody;
  let reads = 0, issued = 0;
  const routes = createDelegatedSessionRoutes({
    twoSided,
    listing: order.listing, internals, sessions, store: sellerSessionStore(internals), hostLease, now,
    publicEndpoint: ENDPOINT, capabilityStore: sellerCapabilityStore(internals), maxStartsPerHour,
    wire: { ...wire, binding, now, local: () => LOCAL, store: db.store, bootstrap: { enter: () => ({ end() {} }) } },
    readBalance: async (address) => { reads++; return { address, balanceOs: balanceOs() }; },
    context: { challengeOnWire(_wire, { body, onIssueWithin }) {
      issued++;
      return db.store.challenges.issue(body.scope, sellerContextScopeHash(body.scope), { assertStillLive() {} }, onIssueWithin);
    } },
  });
  const send = (path, body) => routes.handlers[path]({
    body, rawBody: Buffer.from(canonicalize(body)), signal: new AbortController().signal,
  });
  const begin = async (n) => {
    const jobId = jobOf(n);
    const body = order.body({ requestId: 'TEST-l255-' + n, jobId });
    const answer = await send(BEGIN_PATH, body);
    assert.equal(answer.status, 200);
    const { claim } = JSON.parse(answer.bodyBytes);
    const delegation = order.delegation({ claim, jobId, payload: { profile: binding.profile } });
    return { requestId: 'TEST-l255-bootstrap-' + n, scope: body.scope, claim, delegation };
  };
  const places = () => internals.db.prepare('SELECT COUNT(*) AS n FROM kit_challenges').get().n;
  return { begin, ask: (body) => send(BOOTSTRAP_PATH, body), reads: () => reads, issued: () => issued, places };
}

test('ordinary start on a two-sided host checks funding before consuming a challenge place and stays unpaced', async (t) => {
  let balance = '0';
  const w = await setup(t, { twoSided: true, balanceOs: () => balance, maxStartsPerHour: 4 });
  // Unfunded ordinary start is refused 429 and consumes no challenge place.
  const unfunded = await w.begin(1);
  await assert.rejects(w.ask(unfunded), { code: 'context_challenge_limit', status: 429 });
  assert.equal(w.reads(), 1);
  assert.equal(w.issued(), 0);
  assert.equal(w.places(), 0);

  // Funded ordinary starts succeed without the paced burst limit (burst for 4/hr would be 1).
  balance = '10000000000';
  assert.equal((await w.ask(unfunded)).status, 200);
  assert.equal((await w.ask(await w.begin(2))).status, 200);
  assert.equal(w.issued(), 2);
  assert.equal(w.places(), 2);
});

test('ordinary start on a host with two-sided off still skips balance checks and answers as before', async (t) => {
  const w = await setup(t, { twoSided: false, balanceOs: () => '0' });
  const answer = await w.ask(await w.begin(1));
  assert.equal(answer.status, 200);
  assert.equal(w.reads(), 0);
  assert.equal(w.places(), 1);
});
