import test from 'node:test';
import { paymentWorld } from './helpers/reopen-payment.mjs';
import { sha256Hex } from '@kynesyslabs/dacs';

for (const damage of ['same artifact', 'same hash']) {
  test('a second operation holds the ' + damage, async t => {
    const { w, seed, restart, refused, next } = await paymentWorld(t);
    const order = await seed(1);
    const other = structuredClone(order.tx);
    if (damage === 'same hash') other.signature.data = '0'.repeat(128);
    const text = JSON.stringify(other);
    const record = { ...order.record, operationId: 'other', passId: 'p3', artifactHash: sha256Hex(text) };
    await w.history.append({ ...record, state: 'signed', bytes: Buffer.from(text).toString('base64') });
    await w.history.append({ ...record, state: 'dispatch-started' });
    await w.history.append({ ...record, state: 'dispatch-acknowledged' });
    await refused(order);
    await refused(order);
    await restart();
    await refused(order);
    await next({ ordinary: true });
  });
}
