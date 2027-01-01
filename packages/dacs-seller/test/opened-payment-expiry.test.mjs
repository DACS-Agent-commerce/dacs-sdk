import test from 'node:test';
import assert from 'node:assert/strict';
import { wireAuthenticator } from '../src/dacs/seller-wire-requests.mjs';
import { world, PATHS, derive, jobFor } from './helpers/wire-routes-world.mjs';

test('a payment refused between opening and admission still expires before its refusal can be signed', async t => {
  const w = await world(t);
  for (const label of ['first', 'next']) {
    const auth = wireAuthenticator(w.handle.wire, w.agent);
    const payload = w.payloadFor(PATHS.payments, '{}', {
      jobId: jobFor(label), agreementHash: derive(label), expiresAt: w.clock() + 1000,
    });
    let request;
    await assert.rejects(auth.open({
      header: w.headerFor(payload), path: payload.path, method: 'POST', rawBody: Buffer.from('{}'), body: {},
      onOpened(opened) { request = opened; throw new Error('admission stopped'); },
    }), /admission stopped/);
    const refuse = () => auth.sign(request, 503, '{"error":"seller_not_ready"}');
    assert.ok(await refuse());
    w.state.time = payload.expiresAt;
    for (let repeat = 0; repeat < 2; repeat++) await assert.rejects(refuse(), { code: 'peer_expired' });
    w.reopen();
  }
});
