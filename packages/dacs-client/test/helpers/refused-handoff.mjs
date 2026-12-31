import assert from 'node:assert/strict';
import './wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './retained-native-readback-stand-ins.mjs';
import { nativeSendEdits, signedTransaction } from '../../../../test/helpers/node-transaction-answer.mjs';

export const standIns = installRetainedReadbackStandIns();
const { overtakenWorld, NUMBER } = await import('./overtaken-purchase-world-two-sided.mjs');
const { HANDED_TO_WALLET } = await import('./unpaid-world.mjs');
const { BLOCKS_PURCHASE } = await import('../../src/purchases.mjs');
const { paymentLane } = await import('../../src/wallet/payment-key-end.mjs');
const { requestHashOf } = await import('../../src/client-errors.mjs');

export async function refused(t, twoSided = true) {
  const s = await overtakenWorld(t, standIns), { w, node } = s;
  const twin = await s.reserve('TEST-cancelled', { status: 'cancelled' });
  const { purchase: p } = await w.seedApproval('TEST-refused', { status: 'approved', createNonce: NUMBER - 1, amountOs: twin.content.amount, twoSided });
  const { operationId, txHash: createHash } = p, { payload } = twin;
  const { payloadHash, expectedNonce, nonceFence } = w.coordinates.get(twin.operationId);
  const { protocol } = w.ops.get(w.accountId, operationId).state, requestHash = requestHashOf(payload);
  const { from, to: target, amount: amountOs } = twin.content;
  w.coordinates.save({ operationId, kind: 'dem-transfer', network: 'testnet', from, target, amountOs, nonceFence, expectedNonce, payload });
  w.ops.transition(operationId, 'approved', 'payment_handoff', { state: { protocol: { ...protocol, paymentRequest: HANDED_TO_WALLET,
    nativePaymentRequestHash: requestHash } }, data: { payloadHash, expectedNonce, nonceFence } });
  const one = await s.open(), { key } = paymentLane(one.source, payload.content);
  const prepared = { operationId, createHash, requestHash, nonce: NUMBER, stage: 'prepared' };
  await w.durable.put(key, prepared);
  await one.keepCancelled(twin);
  await assert.rejects(one.lease(payload), { code: 'payment_cancelled' });
  assert.equal((await one.reportRefused(p)).operation.status, 'payment_handoff');
  const other = signedTransaction({ ...twin.content, amount: '7',
    gcr_edits: nativeSendEdits({ payer: from, payee: target, amount: '7' }),
    data: ['native', { nativeOperation: 'send', args: [target, '7'] }] }, w.wallet.signHex);
  const retain = async (tx = other) => {
    await s.retain(tx.hash, tx.content, { stage: 'observed' });
    node.nonce = NUMBER;
  };
  const land = (state = 'included') => node.lands(other.hash, other.content, state);
  const blocking = client => client.coordinates.unresolvedForSender(from, '', BLOCKS_PURCHASE).map(row => row.operationId);
  return { ...s, p, twin, key, prepared, one, other, retain, land, blocking };
}

export async function endsOnce(s, client) {
  const { p, other, node, blocking } = s;
  const result = await client.cancel(p);
  assert.deepEqual([result.cancelled, result.operation.status], [true, 'cancelled']);
  const next = await s.open();
  await assert.rejects(next.cancel(p), { code: 'invalid_state' });
  assert.deepEqual(next.events(p, 'cancelled').map(e => e.data.confirmedConsumption), [{
    txHash: other.hash, payer: other.content.from, nonce: NUMBER, network: 'testnet', chainIdentity: client.source.pins.chainIdentity,
  }]);
  assert.deepEqual(blocking(next), []);
  await next.release(await next.lease((await s.reserve('TEST-next', { nonce: NUMBER + 1 })).payload));
  assert.deepEqual(node.broadcasts, []);
}

export async function held(s, status = 'payment_handoff') {
  const { cancelled, operation } = await s.one.cancel(s.p);
  assert.deepEqual([cancelled, operation.status], [false, status]);
  assert.deepEqual(s.one.events(s.p, 'cancelled'), []);
  assert.deepEqual(s.blocking(s.one), [s.p.operationId]);
  assert.deepEqual(s.node.broadcasts, []);
}
