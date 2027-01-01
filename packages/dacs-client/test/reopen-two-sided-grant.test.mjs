import test from 'node:test';
import { paymentWorld } from './helpers/reopen-payment.mjs';

for (const change of ['pin', 'bytes']) {
  test('a withheld two-sided row changes before the grant under lock — ' + change, async t => {
    let changed;
    const { w, seed, restart, refused, next } = await paymentWorld(t, (key, row) =>
      changed && key === order.intent ? changed : row);
    const order = await seed(1);
    let acquisitions = 0;
    w.fence.onAcquire = () => {
      if (++acquisitions !== 2) return;
      changed = structuredClone(order.row);
      if (change === 'pin') changed.networkBinding.pinVersion = 'retired';
      else changed.signedTransaction.status = 'changed';
    };
    const code = change === 'pin' ? 'pin_version_retired' : 'outcome_unknown';
    await refused(order, code);
    await refused(order, code);
    await w.plant(order.intent, changed);
    await restart();
    await refused(order, code);
    await next();
  });
}
