import test from 'node:test';
import assert from 'node:assert/strict';
import { IDENTITY_PATH } from './helpers/delegated-session-routes-world.mjs';
import { testWallet } from './helpers/protocol-fixture.mjs';
import { identityDispatch } from './helpers/identity-dispatch.mjs';

test('ordinary identity rejects additional claims and unsupported kinds without consuming either nonce', async t => {
  const w = await identityDispatch(t);
  const send = body => w.send(IDENTITY_PATH, body);
  const first = await w.create(1);
  const { sessionNonce } = first, actor = testWallet(13);
  const claims = [...first.buyerIdentityBundle.claims, { ref: actor.claim }];
  const other = { ...first, requestId: 'TEST-wrong', buyerIdentityBundle: w.order.bundle({ sessionNonce, actor }) };
  const denial = await send(other);
  assert.equal(denial.value.error, 'peer_context_mismatch');
  assert.equal(w.store.challenges.retained(sessionNonce).state, 'issued');
  const augmented = { ...first, requestId: 'TEST-claims', buyerIdentityBundle: w.order.bundle({ sessionNonce, change: { claims } }) };
  await assert.rejects(send(augmented), { code: 'buyer_bundle_unauthenticated', status: 409 });
  await w.open();
  assert.deepEqual(await send(other), denial);
  assert.equal((await send(first)).status, 200);
  const second = await w.create(2);
  const proof = { kind: 'siwd', message: 'm', signature: 's', address: 'a' };
  const unsupported = { ...second, requestId: 'TEST-kind', buyerIdentityBundle: { ...second.buyerIdentityBundle, presentation: proof } };
  await assert.rejects(send(unsupported), { code: 'buyer_bundle_unauthenticated', status: 409 });
  assert.equal(w.store.challenges.retained(second.sessionNonce).state, 'issued');
  assert.equal((await send(second)).status, 200);
});
