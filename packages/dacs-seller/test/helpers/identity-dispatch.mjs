import { createBootstrapScopes } from '../../src/dacs/bootstrap-scope.mjs';
import assert from 'node:assert/strict';
import { canonicalize } from '@kynesyslabs/dacs';
import { createDelegatedSessionRoutes } from '../../src/dacs/seller-delegated-sessions.mjs';
import { sellerSessionStore } from '../../src/dacs/seller-delegated-keys.mjs';
import { sellerCapabilityStore } from '../../src/dacs/seller-delegated-capabilities.mjs';
import { BEGIN_PATH, BOOTSTRAP_PATH, IDENTITY_PATH, beginWorld, jobOf } from './delegated-session-routes-world.mjs';
import { custodyWorld } from './delegated-custody-fixture.mjs';
import { signingWorld, ENDPOINT } from './session-answer-world.mjs';
import { LOCAL } from './seller-key-fixture.mjs';


import { FIXTURE_PROFILE } from './wire-authority-fixture.mjs';

export async function identityDispatch(t, { directed = [] } = {}) {
  const order = await beginWorld(t), keys = await signingWorld(t);
  const pin = order.body().scope.listingPin;
  let w, routes;
  async function open() {
    const dataDirectory = w?.dataDirectory;
    w?.close();
    w = await custodyWorld(t, { dataDirectory, listingPin: pin });
    const { internals, sessions, hostLease } = w.custody;
    const now = () => w.clock.time;
    const bootstrap = createBootstrapScopes({ sellerClaim: order.seller, listingPin: pin, retainedJob: () => null, maxConcurrent: 1 });
    const wire = { ...keys.wire, bootstrap, binding: keys.binding, local: () => LOCAL, now, store: w.store };
    const context = {
      challengeOnWire(_wire, { header, onIssueWithin }) {
        const { jobId, buyer, agreementHash } = JSON.parse(Buffer.from(header, 'base64url')).payload;
        const profile = directed.includes(jobId) ? FIXTURE_PROFILE : keys.binding.profile;
        const evaluationInputs = canonicalize({ jobId, buyer, challengeScopeHash: agreementHash, profile });
        return w.store.challenges.issue({ jobId, buyer }, agreementHash, { evaluationInputs, assertStillLive() {} }, onIssueWithin);
      },
    };
    routes = createDelegatedSessionRoutes({ listing: order.listing, wire, internals, sessions, hostLease, now, publicEndpoint: ENDPOINT,
      store: sellerSessionStore(internals), capabilityStore: sellerCapabilityStore(internals), maxStartsPerHour: 12, readBalance: async address => ({ address, balanceOs: '10000000000' }), context });
  }
  await open();
  const send = async (path, body) => {
    const { status, bodyBytes, proofHeader } = await routes.handlers[path]({ body,
      rawBody: Buffer.from(canonicalize(body)), signal: new AbortController().signal });
    assert.ok(proofHeader);
    return { status, value: JSON.parse(bodyBytes) };
  };
  async function create(n) {
    const jobId = jobOf(n);
    const begin = order.body({ requestId: 'TEST-begin-' + n, jobId });
    const { claim } = (await send(BEGIN_PATH, begin)).value;
    const delegation = order.delegation({ claim, jobId, payload: { profile: keys.binding.profile } });
    const shared = { claim, scope: begin.scope, delegation };
    const { sessionNonce } = (await send(BOOTSTRAP_PATH, { ...shared, requestId: 'TEST-boot-' + n })).value;
    assert.ok(sessionNonce);
    return { ...shared, requestId: 'TEST-answer-' + n, sessionNonce, buyerIdentityBundle: order.bundle({ sessionNonce }) };
  }
  return { order, create, open, send, get store() { return w.store; } };
}
