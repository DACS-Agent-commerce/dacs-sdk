import test from 'node:test';
import assert from 'node:assert/strict';
import { bindFixture } from './fixtures/tp1-authority-reader.mjs';
import { nativeWorld } from './helpers/native-effect-world.mjs';
import { nativePayloadDigest } from '../src/wallet/payload-helpers.mjs';
import { clearPaymentTime, setPaymentTime } from '../src/wallet/payment-time.mjs';

test('a wallet relay cannot obtain an unnamed native lease under a standalone clock', async t => {
  const w = nativeWorld(t, { bound: await bindFixture(), agreement: true });
  w.open({});
  const { address } = w;
  const wallet = body => w.transport().walletBinding({ address, ...body }, w.authHeaders());
  for (const nonce of [1, 2]) {
    if (nonce === 2) await w.restart({});
    const tx = w.signedTransfer(nonce);
    const transfer = { nonce, to: tx.content.to, amountOs: String(tx.content.amount),
      payloadDigest: await nativePayloadDigest(tx.content) };
    setPaymentTime(w.journal(), address, transfer.payloadDigest, () => 1234);
    const { binding, timedPayment } = await wallet({ phase: 'bind' });
    assert.equal(timedPayment, true);
    const lease = fields => wallet({ phase: 'signature', binding, ...fields });
    const before = w.fence.acquired;
    for (let i = 0; i < 2; i++) await assert.rejects(lease({}), { code: 'pay_time_over' });
    await assert.rejects(lease({ transfer: null }), { code: 'transfer_unreadable' });
    assert.equal(w.fence.acquired, before);

    const storage = await lease({ storageOnly: true });
    try {
      await assert.rejects(w.confirm(tx), { code: 'pay_time_over' });
      assert.equal(w.node.confirms, 0);
      assert.deepEqual(w.node.broadcasts, []);
    } finally { await w.release(storage.leaseId); }

    const named = await lease({ transfer });
    assert.equal(named.signWithinMs, 1234);
    await w.release(named.leaseId);
    clearPaymentTime(w.journal(), address, transfer.payloadDigest);
    const ordinary = await lease({});
    assert.equal(Object.hasOwn(ordinary, 'signWithinMs'), false);
    await w.release(ordinary.leaseId);
  }
});
