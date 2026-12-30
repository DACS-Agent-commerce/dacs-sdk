import test from 'node:test';
import assert from 'node:assert/strict';
import { world } from './buyer-step-world.mjs';

for (const method of ['sessionBeginRequest', 'sessionBeginAccept']) {
  test(method + ' holds a saved proof or claim while payment is unknown', async t => {
    const w = await world(t, { identityOnly: true });
    w.openService();
    await new Promise(resolve => setImmediate(resolve));
    w.patch({ sessionBegin: { buyerProofMessage: 'saved', claim: 'saved' } });
    w.unknown = true;
    await assert.rejects(w.protocol[method](w.get(), w.buyer.address), { code: 'payment_state_unknown' });
    w.unknown = false;
    if (method === 'sessionBeginAccept') assert.equal((await w.protocol[method](w.get())).claim, 'saved');
    else await assert.rejects(w.protocol[method](w.get(), w.buyer.address), { code: 'approval_missing' });
  });
}

test('the identity gate precedes verification and saving of the begin signature', async t => {
  const w = await world(t, { identityOnly: true });
  w.openService();
  await new Promise(resolve => setImmediate(resolve));
  w.unknown = true;
  await assert.rejects(w.protocol.sessionBeginAccept(w.get(), 'bad'), { code: 'payment_state_unknown' });
  w.unknown = false;
  await assert.rejects(w.protocol.sessionBeginAccept(w.get(), 'bad'), { code: 'bad_signature' });
  assert.equal(w.get().state.protocol.sessionBegin.body, undefined);
});
