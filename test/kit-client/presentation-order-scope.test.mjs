import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openWorld, presentationOf } from '../../packages/dacs-client/test/helpers/buyer-presentation-world.mjs';

test('an unknown sender leaves the nonce open, and an unsupported answer stays refused only on its own order', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'presentation-orders-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let world = await openWorld({ path: join(dir, 'buyer.sqlite') }).present();
  t.after(() => world.close());
  const first = await world.opened();
  const { sessionNonce } = first.challenge;
  const before = world.rows(first);
  assert.equal((await world.answer(first, first.right, { claim: null })).refusal, 'sender-unknown');
  assert.deepEqual(world.rows(first), before);
  assert.equal(world.places(`job ${first.jobId}`), 1);
  assert.equal(world.nonceStanding(first.jobId, sessionNonce), 'open');

  const { seller } = world.parties;
  const unsupported = presentationOf(seller, sessionNonce, {
    presentation: { kind: 'siwd', message: 'TEST sign-in', signature: 'TEST-signature', address: seller.address },
  });
  const refused = { refusal: 'unsupported-kind', reply: { status: 409, code: 'unsupported' } };
  assert.deepEqual(await world.answer(first, unsupported), refused);
  assert.equal(world.status(first), 'cancelled');
  assert.deepEqual(world.states(first), ['unsupported-kind']);
  assert.equal(world.nonceStanding(first.jobId, sessionNonce), 'used-up');
  const closed = world.rows(first);
  assert.deepEqual(await world.answer(first, unsupported), refused);
  world = await world.restart();
  assert.deepEqual(await world.answer(first, unsupported), refused);
  assert.equal((await world.answer(first, first.right)).refusal, 'already-used');
  assert.equal(world.accepted(first.jobId), null);
  assert.deepEqual(world.rows(first), closed);

  const next = await world.opened();
  assert.equal(world.nonceStanding(next.jobId, sessionNonce), 'unknown');
  assert.equal((await world.answer(next, unsupported)).refusal, 'no-issued-nonce');
  assert.deepEqual(world.states(next), ['issued']);
  assert.equal((await world.answer(next, next.right)).refusal, null);
  assert.deepEqual(world.accepted(next.jobId).presented.bundle, next.right);
  assert.deepEqual(world.rows(first), closed);
});
