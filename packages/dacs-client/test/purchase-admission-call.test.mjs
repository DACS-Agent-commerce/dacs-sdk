import test from 'node:test';
import assert from 'node:assert/strict';
import { installPurchaseAdmissionHook, loadAdmissionDouble } from './helpers/purchase-admission-hook.mjs';

test('a purchase and a payment opened while admitted both refuse a later hold before signing or sending', async t => {
  installPurchaseAdmissionHook();
  const { setPurchaseAdmission } = await loadAdmissionDouble();
  setPurchaseAdmission('testnet-tp1');
  const { compositionWorld } = await import('./helpers/public-composition-world.mjs');
  const { spiedWorld } = await import('./helpers/node-wallet-signing-spy.mjs');
  const purchase = await compositionWorld(t), payment = await spiedWorld(t);
  assert.equal(purchase.service.actionsAdmitted, true);
  assert.equal(payment.session.wallet.actionsAdmitted, true);

  setPurchaseAdmission('held');
  await assert.rejects(purchase.prepare(), { code: 'profile_not_admitted' });
  await assert.rejects(payment.send(), { code: 'profile_not_admitted' });
  assert.deepEqual([purchase.counters.sellerLookups, purchase.chain.broadcasts, purchase.native.writes.length], [0, 0, 0]);
  assert.deepEqual([payment.innerSigns.length, payment.node.calls.length], [0, 0]);
});
