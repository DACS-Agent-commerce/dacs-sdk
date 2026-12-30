import test from 'node:test';
import assert from 'node:assert/strict';
import { world } from './buyer-step-world.mjs';
const { createProtocolPurchases: protocolFactory } = await import('../../packages/dacs-client/src/dacs/protocol-purchases.mjs');

test('only an open joined order gets the delegated reply client', async t => {
  const w = await world(t, { protocolFactory });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(w.passive().vetClientFor, undefined);
  assert.equal(typeof w.protocol.vetClientFor(w.get()).replies, 'function');
  w.stopped = true;
  assert.throws(() => w.protocol.vetClientFor(w.get()), { code: 'writes_stopped' });
  const plain = await world(t, { ordinary: true, protocolFactory });
  await new Promise(resolve => setImmediate(resolve));
  assert.throws(() => plain.protocol.vetClientFor(plain.get()), { code: 'two_sided_check_off' });
});

test('a joined client requires both pending states on the supplied and stored order', async t => {
  const w = await world(t, { protocolFactory });
  await new Promise(resolve => setImmediate(resolve));
  const pending = w.get();
  const closed = operation => assert.throws(() => w.protocol.vetClientFor(operation), { code: 'purchase_not_open' });
  for (const status of ['cancelled', 'paid']) closed({ ...pending, status });
  for (const session of ['aborted-by-self', 'ready', undefined]) {
    closed({ ...pending, state: { protocol: { ...pending.state.protocol, session } } });
  }
  assert.equal(typeof w.protocol.vetClientFor(w.get()).replies, 'function');
  w.patch({ session: 'aborted-by-self' });
  closed(pending);
  closed(w.get());
  await w.reopen();
  closed(pending);
  closed(w.get());
  w.patch({ session: 'vet-pending' });
  w.ops.transition(w.id, 'agreement_pending', 'cancelled');
  closed(pending);
  closed(w.get());
  const next = await world(t, { protocolFactory });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(typeof next.protocol.vetClientFor(next.get()).replies, 'function');
});
