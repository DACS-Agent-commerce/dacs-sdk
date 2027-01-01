import test from 'node:test';
import assert from 'node:assert/strict';
import { IDENTITY_PATH, jobOf } from './helpers/delegated-session-routes-world.mjs';
import { testWallet } from './helpers/protocol-fixture.mjs';
import { identityDispatch } from './helpers/identity-dispatch.mjs';

test('a different presenter consumes only the two-sided challenge on a shared seller', async t => {
  const w = await identityDispatch(t, { directed: [jobOf(2)] });
  const first = await w.create(1), other = await w.create(2);
  const send = body => w.send(IDENTITY_PATH, body);
  const wrong = body => ({ ...body, requestId: body.requestId + '-wrong',
    buyerIdentityBundle: w.order.bundle({ sessionNonce: body.sessionNonce, actor: testWallet(13) }) });
  const a = wrong(first), b = wrong(other);
  const refused = await send(b);
  assert.equal(refused.value.error, 'peer_context_mismatch');
  assert.equal((await send(a)).value.error, refused.value.error);
  const states = () => [first, other].map(({ sessionNonce }) => w.store.challenges.retained(sessionNonce).state);
  assert.deepEqual(states(), ['issued', 'failed']);
  await w.open();
  assert.deepEqual(await send(b), refused);
  assert.deepEqual(states(), ['issued', 'failed']);
  assert.equal((await send(other)).value.error, 'seller_session_request_conflict');
  assert.equal((await send(first)).status, 200);
  assert.equal((await send(await w.create(3))).status, 200);
});
