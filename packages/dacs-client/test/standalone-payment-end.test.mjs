import test from 'node:test';
import assert from 'node:assert/strict';
import { bindFixture } from './fixtures/tp1-authority-reader.mjs';
import { nativeWorld } from './helpers/native-effect-world.mjs';
import { nativePayloadDigest } from '../src/wallet/payload-helpers.mjs';
import { setPaymentTime } from '../src/wallet/payment-time.mjs';

for (const mismatch of [false, true]) {
  const end = mismatch ? 'included after transfer_mismatch' : 'included';
  test(`standalone clock holds unnamed signatures until ${end}, then permits the next purchase`, async t => {
    const w = nativeWorld(t, { bound: await bindFixture(), agreement: true });
    w.open({});
    const { address } = w;
    const wallet = body => w.transport().walletBinding({ address, ...body }, w.authHeaders());
    const read = hash => wallet({ phase: 'readback', hash });
    for (const restart of [false, true]) {
      if (restart) await w.restart({});
      const { binding } = await wallet({ phase: 'bind' });
      const lease = fields => wallet({ phase: 'signature', binding, ...fields });
      const tx = w.signedTransfer(w.node.nonce + 1);
      const { nonce, to, amount } = tx.content;
      const transfer = { nonce, to, amountOs: String(amount), payloadDigest: await nativePayloadDigest(tx.content) };
      let left = 1234;
      setPaymentTime(w.journal(), address, transfer.payloadDigest, () => left);
      const held = () => assert.rejects(lease(), { code: 'pay_time_over' });
      await held();
      await w.release((await lease({ transfer })).leaseId);
      await held();
      const count = w.node.confirms;
      if (mismatch) {
        const first = await lease({ transfer });
        assert.equal(first.signWithinMs, left);
        const wrong = w.signedTransfer(nonce, '2500000001');
        await assert.rejects(w.confirm(wrong), { code: 'transfer_mismatch' });
        await w.release(first.leaseId);
        assert.equal(w.node.confirms, count);
        assert.equal((await wallet({ phase: 'bind' })).timedPayment, true);
        await held();
      }
      const named = await lease({ transfer });
      assert.equal(named.signWithinMs, left);
      const confirmation = await w.confirm(tx);
      await w.prepareBroadcast(named.leaseId, tx.hash);
      await w.broadcast(confirmation);
      await w.release(named.leaseId);
      await held();
      assert.equal((await read(tx.hash)).disposition, 'included');
      for (let i = 0; i < 2; i++) {
        const ordinary = await lease();
        assert.equal(Object.hasOwn(ordinary, 'signWithinMs'), false);
        assert.equal(Object.hasOwn(ordinary, 'timedPayment'), false);
        await w.release(ordinary.leaseId);
      }
      assert.equal(Object.hasOwn(await wallet({ phase: 'bind' }), 'timedPayment'), false);
      left = 0;
      await assert.rejects(lease({ transfer }), { code: 'pay_time_over' });
      const next = await w.send(w.node.nonce + 1);
      assert.equal((await read(next.tx.hash)).disposition, 'included');
      assert.equal(w.node.confirms, count + 2);
      assert.equal(w.node.broadcasts.length, w.node.confirms);
      const later = w.signedTransfer(w.node.nonce + 1);
      setPaymentTime(w.journal(), address, await nativePayloadDigest(later.content), () => 2345);
      assert.equal((await read(next.tx.hash)).disposition, 'included');
      await held();
    }
  });
}
