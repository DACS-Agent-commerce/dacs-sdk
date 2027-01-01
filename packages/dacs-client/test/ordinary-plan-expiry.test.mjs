import test from 'node:test';
import assert from 'node:assert/strict';
import { payOnce } from './helpers/ordinary-payment.mjs';
import { agreementCreateWorld } from './helpers/agreement-create-world.mjs';

test('after CREATE and restart, a declined legacy plan expires once and the next purchase can anchor', async t => {
  const w = agreementCreateWorld(t);
  const counts = () => [w.wallet.requests, w.node.broadcasts];
  const first = w.purchase();
  await w.submit(first);
  assert.equal((await w.planOf(first)).stage, 'verified');
  assert.deepEqual(counts(), [1, 1]);
  w.reopen();
  await w.submit(first);
  assert.deepEqual(counts(), [1, 1]);

  w.host.answer = () => false;
  const declined = w.purchase();
  await w.submit(declined);
  assert.equal((await w.planOf(declined)).stage, 'prepared');
  // A pre-upgrade purchase has no paymentRequest property.
  w.db.prepare("UPDATE operations SET state=json_remove(state,'$.protocol.paymentRequest') WHERE id=?").run(declined);
  w.passWindow(declined);
  w.reopen();
  assert.equal(w.row(declined).status, 'agreement_pending');
  w.host.answer = () => true;
  const next = w.purchase();
  await w.submit(next);
  assert.equal(w.row(declined).status, 'expired');
  assert.equal((await w.planOf(declined)).stage, 'denied-unsigned');
  assert.equal((await w.planOf(next)).stage, 'verified');
  w.reopen();
  await w.submit(next);
  assert.equal((await w.planOf(first)).stage, 'verified');
  assert.equal(w.events(declined, 'expired').length, 1);
  assert.deepEqual(counts(), [2, 2]);
  const transfers = await payOnce(w, next);
  assert.deepEqual(counts(), [2, 2]);
  assert.equal(transfers.length, 1);
  assert.equal(w.row(declined).status, 'expired');
  assert.equal(w.row(next).status, 'settled_verified');
});
