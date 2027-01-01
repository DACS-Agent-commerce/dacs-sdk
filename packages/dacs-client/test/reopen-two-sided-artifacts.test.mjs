import test from 'node:test';
import { paymentWorld } from './helpers/reopen-payment.mjs';
import { sha256Hex } from '@kynesyslabs/dacs';

for (const damage of ['null', 'wrong content hash', 'wrong artifact hash',
  'noncanonical', 'orphan start', 'orphan acknowledgement', 'out of order', 'unrelated']) {
  test('two-sided payment lane history — ' + damage, async t => {
    const { w, seed, restart, refused, next } = await paymentWorld(t);
    const order = await seed(1);
    const other = w.signedTransfer(3);
    if (damage === 'wrong content hash') other.hash = '1'.repeat(64);
    const text = damage === 'null' ? 'null' : JSON.stringify(other);
    const record = { ...order.record, operationId: 'other', passId: 'p3',
      artifactHash: damage === 'wrong artifact hash' ? '2'.repeat(64) : sha256Hex(text) };
    const signed = () => w.history.append({ ...record, state: 'signed',
      bytes: Buffer.from(text).toString('base64') + (damage === 'noncanonical' ? ' ' : '') });
    if (!damage.startsWith('orphan') && damage !== 'out of order') await signed();
    if (damage !== 'orphan acknowledgement') await w.history.append({ ...record, state: 'dispatch-started' });
    if (damage !== 'orphan start') await w.history.append({ ...record, state: 'dispatch-acknowledged' });
    if (damage === 'out of order') await signed();
    if (damage === 'unrelated') {
      await order.reopen();
      return;
    }
    await refused(order);
    await refused(order);
    await restart();
    await refused(order);
    await next({ ordinary: true });
  });
}
