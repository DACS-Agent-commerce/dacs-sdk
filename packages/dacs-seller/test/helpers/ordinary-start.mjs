import assert from 'node:assert/strict';
import { canonicalize } from '@kynesyslabs/dacs';
import { BEGIN_PATH, BOOTSTRAP_PATH, beginWorld, jobOf } from './delegated-session-routes-world.mjs';
import { custodyWorld } from './delegated-custody-fixture.mjs';
import { LOCAL } from './seller-key-fixture.mjs';
import { ENDPOINT, signingWorld } from './session-answer-world.mjs';
import { sellerContextScopeHash } from '../../src/dacs/seller-transport-auth.mjs';
import { sellerSessionStore } from '../../src/dacs/seller-delegated-keys.mjs';
import { sellerCapabilityStore } from '../../src/dacs/seller-delegated-capabilities.mjs';
import { createDelegatedSessionRoutes } from '../../src/dacs/seller-delegated-sessions.mjs';

// Real session routes, custody, signature checks and challenge ledger. The
// context port issues directly into SQLite without a network or HTTP journal.
export async function ordinaryStarts(t) {
  const order = await beginWorld(t);
  const { wire, binding } = await signingWorld(t);
  const listingPin = order.body().scope.listingPin;
  const now = () => order.clock.time;
  let db, routes, reads = 0;
  async function reopen() {
    db?.close();
    db = await custodyWorld(t, { dataDirectory: db?.dataDirectory, listingPin });
    db.clock.time = order.clock.time;
    const { internals, sessions, hostLease } = db.custody;
    const store = sellerSessionStore(internals);
    routes = createDelegatedSessionRoutes({
      listing: order.listing, internals, sessions, store, hostLease, now, publicEndpoint: ENDPOINT,
      capabilityStore: sellerCapabilityStore(internals), maxStartsPerHour: 12,
      wire: { ...wire, binding, now, local: () => LOCAL, store: db.store, bootstrap: { enter: () => ({ end() {} }) } },
      readBalance: async address => { reads++; return { address, balanceOs: '0' }; },
      context: { challengeOnWire(_wire, { body, onIssueWithin }) {
        return db.store.challenges.issue(body.scope, sellerContextScopeHash(body.scope),
          { assertStillLive() {} }, onIssueWithin);
      } },
    });
  }
  await reopen();
  const send = (path, body) => routes.handlers[path]({
    body, rawBody: Buffer.from(canonicalize(body)), signal: new AbortController().signal,
  });
  async function begin(n, scope = {}) {
    const jobId = jobOf(n);
    const body = order.body({ requestId: 'TEST-ordinary-' + n, jobId, scope });
    const answer = await send(BEGIN_PATH, body);
    assert.equal(answer.status, 200);
    const { claim } = JSON.parse(answer.bodyBytes);
    const delegation = order.delegation({ claim, jobId, payload: { profile: binding.profile } });
    return { body, bootstrap: { requestId: 'TEST-ordinary-bootstrap-' + n, scope: body.scope, claim, delegation } };
  }
  return { begin, saveProfile(job, profile) {
    db.custody.internals.db.prepare('INSERT INTO kit_purchase_profiles VALUES (?, ?, ?)').run(job, profile, now());
  }, ask: body => send(BOOTSTRAP_PATH, body), reopen, reads: () => reads,
    advance(ms) { order.clock.time += ms; db.clock.time = order.clock.time; },
    sessions: () => db.custody.sessions, row: id => db.custody.internals.db.prepare(
      'SELECT state FROM seller_delegated_answers WHERE requestId = ?').get(id) };
}
