import '../../dacs-seller/test/helpers/kit-guard-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { assertHeldText, committedPurchase, effectsOf, ONE_OF_EACH, protocolOf, recheck } = await import('./helpers/paid-access-world.mjs');

for (const delay of [8, 11, 20]) {
  for (const late of [false, true]) {
    const title = late ? 'a payment included after the approval ended is held for a person and never called unpaid'
      : 'a stop between the payment and its report leads to one delivery after the restart';
    test(`${title}, report after ${delay} minutes`, async t => {
      let block;
      const { b, p, minute } = await committedPurchase(t, { world: { paidHost: { stampedAt: (kind, now) => kind === 'native' ? block : now } } });
      minute(22);
      await b.handOff(p);
      const end = protocolOf(b, p).sessionDelegation.payload.expiresAt;
      block = end + (late ? (delay === 8 ? 0 : 1000) : -1000);
      minute(29);
      const txHash = b.buyerPays(p);
      b.restart();
      minute(29 + delay);
      await p.call('reportWalletResult', { txHash });
      await recheck(b, p);
      assert.equal(b.stored(p.id).status, 'settled_verified');
      assert.equal(protocolOf(b, p).transfer.includedAt, block);
      assert.equal(effectsOf(b, p).transfers, 1);
      if (late) {
        assertHeldText(b, p);
        assert.equal(effectsOf(b, p).deliverable, 0);
      } else assert.deepEqual(effectsOf(b, p), ONE_OF_EACH);
      assert.equal((await p.call('closeBeforePayment')).closed, false);
      assert.equal(b.stored(p.id).status, 'settled_verified');
    });
  }
}
