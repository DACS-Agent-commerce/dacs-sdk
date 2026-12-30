import assert from 'node:assert/strict';
import test from 'node:test';
import { bindFixture } from './fixtures/tp1-authority-reader.mjs';
import { nativeWorld } from './helpers/native-effect-world.mjs';

test('P1.2 A previous lease cannot carry payment signing time across a journal restart', async t => {
  const w = nativeWorld(t, { bound: await bindFixture(), agreement: true });
  w.open({});
  const transfer = { nonce: 1, to: '0x' + '7'.repeat(64), amountOs: '100', payloadDigest: 'a'.repeat(64) };
  const { leaseId } = await w.signature(await w.bind(), w.address, transfer);
  await w.release(leaseId);

  await w.restart({});
  const binding = await w.bind();
  // Call the transport directly because the signature helper grants fresh signing time.
  await assert.rejects(w.transport().binding({ phase: 'signature', address: w.address, binding, transfer }),
    { code: 'pay_time_over' });
  assert.equal(w.fence.released, w.fence.acquired);
});
