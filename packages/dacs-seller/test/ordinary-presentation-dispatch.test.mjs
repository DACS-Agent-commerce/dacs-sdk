import test from 'node:test';
import assert from 'node:assert/strict';
import { IDENTITY_PATH } from './helpers/delegated-session-routes-world.mjs';
import { testWallet } from './helpers/protocol-fixture.mjs';
import { identityDispatch } from './helpers/identity-dispatch.mjs';

test('a refused ordinary identity leaves the original bootstrap usable after the session store reopens', async t => {
  const w = await identityDispatch(t);
  const { create, order, open, send } = w;
  const first = await create(1), { sessionNonce } = first;
  const foreign = { ...first, requestId: 'TEST-other', buyerIdentityBundle: order.bundle({ sessionNonce, actor: testWallet(13) }) };
  const denied = await send(IDENTITY_PATH, foreign);
  assert.deepEqual([denied.status, denied.value.error], [409, 'peer_context_mismatch']);
  assert.equal(w.store.challenges.retained(sessionNonce).state, 'issued');
  await open();
  assert.deepEqual(await send(IDENTITY_PATH, foreign), denied);
  assert.equal((await send(IDENTITY_PATH, first)).status, 200);
  assert.equal((await send(IDENTITY_PATH, await create(2))).status, 200);
});
