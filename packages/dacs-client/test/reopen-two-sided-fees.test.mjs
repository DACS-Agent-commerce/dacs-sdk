import test from 'node:test';
import { paymentWorld } from './helpers/reopen-payment.mjs';

for (const damage of ['disagrees', 'unsigned fee', 'different transaction']) {
  test('two-sided reopen refuses before RPC signing when the recorded confirmation has ' + damage, async t => {
    const { w, seed, restart, refused, next } = await paymentWorld(t);
    const order = await seed(1);
    const record = { ...order.record, passId: 'p2' };
    const gasOperation = { fees: { network_fee: '9', rpc_fee: '0', additional_fee: '0' } };
    const transaction = damage === 'different transaction' ? w.signedTransfer(2) : order.tx;
    const confirmation = { result: 200, response: { data: { valid: true, transaction,
      gas_operation: damage === 'unsigned fee' ? gasOperation : null } } };
    await w.history.append({ ...record, state: 'signed', bytes: Buffer.from(JSON.stringify(order.tx)).toString('base64') });
    await w.history.append({ ...record, state: 'confirm-started' });
    await w.history.append({ ...record, state: 'confirm-acknowledged', confirmation,
      gasOperation: damage === 'different transaction' ? null : gasOperation });
    await refused(order);
    await refused(order);
    await restart();
    await refused(order);
    await next();
  });
}
