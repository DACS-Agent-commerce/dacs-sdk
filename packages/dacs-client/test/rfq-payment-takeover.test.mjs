import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { sent, world } from './helpers/rfq-payment-world.mjs';
import { PAGE, lane, cancel, CANCELLED, report, handed, pageWallet } from './helpers/rfq-page-wallet.mjs';

const { paymentLane, paymentKeyState, REFUSED } = await import('../src/wallet/payment-key-end.mjs');
const { duringPayment, paymentKeyCall } = await import('../src/wallet/payment-key.mjs');
const { canRepeatPayment } = await import('../src/wallet/rfq-payment-reuse.mjs');
const nextJob = '01M5YKPJG0248H248H248H248K';

for (const restartBeforeGuard of [true, false]) test('A replacement reads the old proof again, survives a stop after arming and fences late calls '
  + (restartBeforeGuard ? 'before issue' : 'after issue'), async t => {
  const first = await world(t), { w, request } = await handed(first);
  await lane(first, w);
  const { payload } = request, { key } = paymentLane(w.source, payload.content);
  const purchases = { findByJobId: () => w.read() };
  let late;
  const declined = await duringPayment(w.source, purchases, { method: 'sendTransaction', params: [payload] }, async () => {
    late = AsyncLocalStorage.snapshot();
    return { success: false, data: null, error: { code: 'user_rejected' } };
  });
  assert.equal(declined.error.code, 'user_rejected');
  assert.equal((await w.source.journal.get(key)).stage, 'prepared');
  await report(first, w, { walletError: 'closed', walletErrorCode: 'user_rejected' });
  assert.equal((await cancel(first, w)).cancelled, true);
  assert.deepEqual(await w.step('recover'), CANCELLED);
  const old = w.read(), next = await w.agreeAgain(nextJob), { w: second, request: fresh } = await handed(next);
  const { journal } = second.source, row = await journal.get(key);
  const canRepeat = () => canRepeatPayment(second.source, second, second.read(), fresh.payload);
  assert.equal(await canRepeat(), true);
  assert.equal(row.operationId, old.id, 'a quote and handoff do not yet transfer the key');
  // A preflight must not promise a replacement that arming the key will refuse.
  assert.equal(await canRepeatPayment(second.source, second, second.read(), payload), false, 'same request hash');
  const changedBinding = order => ({ ...order, terms: { ...order.terms, protocol: { ...order.terms.protocol, transportBinding: { ...order.terms.protocol.transportBinding, bindingId: 'other' } } } });
  assert.equal(await canRepeatPayment(second.source, second, changedBinding(second.read()), fresh.payload), false);
  const checkOld = (get, history) => canRepeatPayment(second.source, {
    coordinates: second.coordinates, ops: { get, history },
  }, second.read(), fresh.payload);
  const priorEvents = second.ops.history(old.id);
  assert.equal(await checkOld(() => changedBinding(old), () => priorEvents), false);
  const { CANCELLED_CLOSED } = await import('../src/wallet/payment-proof-lane.mjs');
  const closedEvents = priorEvents.map(event => event.type === 'cancelled'
    ? { ...event, data: { ...event.data, reason: CANCELLED_CLOSED } } : event);
  assert.equal(await checkOld(() => old, () => closedEvents), true);
  const close = closedEvents.find(event => event.type === 'payment_close_checked');
  assert.ok(close);
  for (const change of [{ type: 'other' }, { seq: close.seq - 1 },
    { data: { ...close.data, payloadHash: '0'.repeat(64) } }, { data: { ...close.data, nonceFence: close.data.nonceFence + 1 } }]) {
    const changed = closedEvents.map(event => event === close ? { ...event, ...change } : event);
    assert.equal(await checkOld(() => old, () => changed), false);
  }
  const status = second.db.prepare('UPDATE operations SET status = ? WHERE id = ?');
  status.run('payment_handoff', old.id);
  assert.equal(await canRepeat(), false);
  status.run('cancelled', old.id);
  for (const bad of [{ ...row, stage: 'key-called' }, { ...row, requestHash: '0'.repeat(64) }, { ...row, nonce: row.nonce + 1 }]) {
    await journal.put(key, bad);
    assert.equal(await canRepeat(), false);
    await assert.rejects(lane(next, second));
    assert.deepEqual(await journal.get(key), bad);
  }
  const closed = { ...row, stage: 'key-closed', code: REFUSED, causeCode: 'buyer_cancelled' };
  await journal.put(key, { ...closed, causeCode: 'unknown' });
  assert.equal(await canRepeat(), false);
  await journal.put(key, closed);
  assert.equal(await canRepeat(), true);
  // A failure on the last write must roll back both the cancellation and the archive.
  const interrupted = new DatabaseSync(second.composed.path);
  try {
    interrupted.exec("CREATE TRIGGER stop BEFORE UPDATE ON records WHEN NEW.key LIKE 'devnet/payment-key/%' BEGIN SELECT RAISE(ABORT, 'stop'); END");
    await assert.rejects(lane(next, second));
    assert.deepEqual(await journal.get(key), closed);
    assert.equal(await journal.get('devnet/closed-payment-key/' + old.id), undefined);
    assert.equal(await canRepeat(), true);
    interrupted.exec('DROP TRIGGER stop');
  } finally { interrupted.close(); }
  second.db.exec("CREATE TEMP TRIGGER stop BEFORE INSERT ON operation_events WHEN NEW.type = 'protocol_native_wallet_guard_issued' BEGIN SELECT RAISE(ABORT, 'stop'); END");
  await assert.rejects(lane(next, second));
  assert.equal(second.read().state.protocol.nativePaymentLaneIssued, undefined);
  assert.equal((await journal.get(key)).operationId, next.operationId);
  if (!restartBeforeGuard) {
    second.db.exec('DROP TRIGGER stop');
    await lane(next, second);
  }
  const again = await second.restart(PAGE);
  const history = await again.source.journal.get('devnet/closed-payment-key/' + old.id);
  assert.deepEqual(history.row, closed);
  assert.equal(paymentKeyState(history.row, old, payload), 'uncalled');
  assert.equal(history.cancellation.operationId, old.id);
  if (restartBeforeGuard) {
    await assert.rejects(lane(next, again), { code: 'native_payment_lane_held' });
    assert.equal(again.read().state.protocol.nativePaymentLaneIssued, undefined);
    assert.deepEqual(sent(next), [0, 0, 0]);
    assert.equal((await again.source.journal.get(key)).operationId, next.operationId);
    return;
  }
  await assert.rejects(lane(next, again), { code: 'native_payment_already_issued' });
  const before = await again.source.journal.get(key);
  assert.equal(before.operationId, next.operationId);
  assert.notEqual(before.requestHash, row.requestHash);
  await assert.rejects(late(() => paymentKeyCall(again.source, payload.content, () => {}, () => assert.fail('late call'))),
    { code: 'paid_approval_used' });
  const result = await pageWallet(next, again, request, { guard: false }).catch(error => ({ success: false, error }));
  assert.equal(result.success, false);
  await report(first, again, { walletError: 'closed', walletErrorCode: 'user_rejected' }).catch(() => {});
  assert.deepEqual(await again.source.journal.get(key), before);
  assert.deepEqual(sent(next), [0, 0, 0]);
  const answer = await pageWallet(next, again, fresh, { guard: false });
  assert.equal(answer.success, true, JSON.stringify(answer.error));
  assert.deepEqual(sent(next), [1, 1, 1]);
});
