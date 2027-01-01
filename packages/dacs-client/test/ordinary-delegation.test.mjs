import test from 'node:test';
import assert from 'node:assert/strict';
import { startWorld } from './helpers/wire-client-fixture.mjs';

test('a live ordinary delegation repeats the saved identity message after restart', async t => {
  for (let i = 0; i < 2; i++) {
    const { p, w, start, posts } = await startWorld(t);
    const { delegation } = await start();
    const signature = w.buyer.sign(Buffer.from(delegation.message)).toString('base64url');
    const row = p.get(), message = 'TEST-identity-' + row.id;
    const protocol = { ...row.state.protocol, challenge: { expiresAt: w.state.time + 600000 }, identity: { message } };
    p.ops.transition(row.id, row.status, row.status, { state: { protocol }, event: 'protocol_identity_requested' });
    const delegate = () => p.service.agreementDelegation(p.get(), signature);
    assert.equal((await delegate()).message, message);
    assert.equal((await delegate()).message, message);
    p.reopen();
    assert.equal((await delegate()).message, message);
    assert.equal(posts.length, 0);
  }
});
