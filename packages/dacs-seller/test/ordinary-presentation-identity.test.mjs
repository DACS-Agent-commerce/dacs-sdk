import test from 'node:test';
import assert from 'node:assert/strict';
import { BOOTSTRAP_PATH, IDENTITY_PATH, beginWorld, jobOf } from './helpers/delegated-session-routes-world.mjs';
import { withDatabase } from './helpers/delegated-custody-fixture.mjs';
import { PUBLIC_PROFILE } from './helpers/wire-authority-fixture.mjs';
import { testWallet } from './helpers/protocol-fixture.mjs';

async function challenge(w, n) {
  const jobId = jobOf(n);
  const begin = w.body({ requestId: 'TEST-begin-' + n, jobId });
  const response = await w.post(begin);
  assert.equal(response.status, 200);
  const { claim } = response.json;
  const delegation = w.delegation({ claim, jobId, payload: { profile: PUBLIC_PROFILE } });
  const request = { requestId: 'TEST-bootstrap-' + n, scope: begin.scope, claim, delegation };
  const bootstrap = await w.post(request, { path: BOOTSTRAP_PATH });
  assert.equal(bootstrap.status, 200, bootstrap.json.error);
  const { sessionNonce } = bootstrap.json;
  return { ...request, requestId: 'TEST-present-' + n, sessionNonce, buyerIdentityBundle: w.bundle({ sessionNonce }) };
}

test('ordinary delegated identity refuses another presenter without consuming the buyer challenge', async t => {
  const w = await beginWorld(t);
  await w.start();
  const post = body => w.post(body, { path: IDENTITY_PATH });
  const first = await challenge(w, 1);
  const { sessionNonce } = first;
  const foreign = { ...first, requestId: 'TEST-foreign', buyerIdentityBundle: w.bundle({ sessionNonce, actor: testWallet(13) }) };
  const states = () => withDatabase(w.path, db => ['kit_challenges', 'seller_delegated_challenge_use']
    .map(table => db.prepare('SELECT state FROM ' + table + ' WHERE nonce = ?').get(sessionNonce).state));
  const refused = await post(foreign);
  assert.deepEqual([refused.status, refused.json.error, !!refused.header], [409, 'peer_context_mismatch', true]);
  assert.deepEqual(states(), ['issued', 'issued']);
  await w.running().close();
  await w.start();
  assert.deepEqual((await post(foreign)).bytes, refused.bytes);
  assert.deepEqual(states(), ['issued', 'issued']);
  assert.equal((await post(first)).status, 200);
  assert.deepEqual(states(), ['issued', 'consumed']);
  assert.equal((await post(await challenge(w, 2))).status, 200);
});
