import assert from 'node:assert/strict';
import test from 'node:test';
import { altered, pendingChallenge, verifiedChallengePeer } from './helpers/saved-challenge.mjs';

test('all nonzero trailing bit patterns in the saved seller signature are refused', async t => {
  const { purchase, accept, sent } = await pendingChallenge(t);
  await accept();
  purchase.reopen();
  await accept();
  const row = purchase.get();
  assert.ok(verifiedChallengePeer(row));
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  for (let bits = 1; bits < 16; bits++) {
    const changed = altered(row, 'seller', peer => {
      const signature = peer.signature;
      peer.signature = signature.slice(0, -1) + alphabet[alphabet.indexOf(signature.at(-1)) | bits];
      assert.notEqual(peer.signature, signature);
      assert.deepEqual(Buffer.from(peer.signature, 'base64url'), Buffer.from(signature, 'base64url'));
    });
    assert.equal(verifiedChallengePeer(changed), null);
  }
  assert.ok(verifiedChallengePeer(purchase.get()));
  assert.equal(sent.length, 1);
  const next = await pendingChallenge(t);
  await next.accept();
  assert.ok(verifiedChallengePeer(next.purchase.get()));
});
