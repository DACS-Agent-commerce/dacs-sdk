import test from 'node:test';
import { paymentWorld } from './helpers/reopen-payment.mjs';

for (const state of ['signed', 'confirm-withheld']) {
  test('two-sided reopen without either retained row stops before signing after ' + state, async t => {
    const { w, seed, restart, refused, next } = await paymentWorld(t);
    const order = await seed(1, { paired: false });
    if (state === 'confirm-withheld') {
      await w.history.append({ ...order.record, state: 'confirm-started' });
      await w.history.append({ ...order.record, state, cause: { code: 'writes_stopped' } });
    }
    await refused(order);
    await refused(order);
    await restart();
    await refused(order);
    await next();
  });
}