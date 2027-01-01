import assert from 'node:assert/strict';
import test from 'node:test';
import { altered, pendingChallenge, verifiedChallengePeer } from './helpers/saved-challenge.mjs';

test('a resealed challenge still needs the original session signature on the derived request', async t => {
  const { purchase, accept, sent } = await pendingChallenge(t);
  await accept();
  purchase.reopen();
  await accept();
  const row = purchase.get();
  assert.ok(verifiedChallengePeer(row));
  for (const signature of [Buffer.alloc(64, 1).toString('base64url'), null, 123, 'tampered']) {
    const changed = altered(row, 'derived', envelope => { envelope.signature = signature; });
    assert.equal(verifiedChallengePeer(changed), null);
  }
  assert.ok(verifiedChallengePeer(purchase.get()));
  assert.equal(sent.length, 1);
  const next = await pendingChallenge(t);
  await next.accept();
  assert.ok(verifiedChallengePeer(next.purchase.get()));
});
