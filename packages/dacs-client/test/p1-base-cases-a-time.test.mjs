import { paymentStore } from './helpers/two-sided-order.mjs';
import { bindPaymentStore, registerPaymentClock } from '../src/wallet/payment-time.mjs';
import { nativePayloadDigest } from '../src/wallet/payload-helpers.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { bindFixture } from './fixtures/tp1-authority-reader.mjs';
import { nativeWorld } from './helpers/native-effect-world.mjs';

test('P1.2 A previous lease cannot carry payment signing time across a journal restart', async t => {
  const w = nativeWorld(t, { bound: await bindFixture(), agreement: true });
  w.open({});
  const { content } = w.signedTransfer(1);
  const { db, save } = await paymentStore(t);
  save('own', content, 'payment_handoff', true);
  bindPaymentStore(w.journal(), db);
  registerPaymentClock(db, () => 30_000);
  const transfer = { nonce: 1, to: content.to, amountOs: String(content.amount), payloadDigest: await nativePayloadDigest(content) };
  const { leaseId } = await w.signature(await w.bind(), w.address, transfer);
  await w.release(leaseId);

  await w.restart({});
  bindPaymentStore(w.journal(), db);
  registerPaymentClock(db, () => 0);
  const binding = await w.bind();
  // Call the transport directly because the signature helper grants fresh signing time.
  await assert.rejects(w.transport().binding({ phase: 'signature', address: w.address, binding, transfer }),
    { code: 'pay_time_over' });
  assert.equal(w.fence.released, w.fence.acquired);
});
