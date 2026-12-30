import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld, NOW } = await import('./helpers/retained-native-lane-world-two-sided.mjs');
const { buildNativeTransferPayload } = await import('../src/dacs/wallet-transactions.mjs');
const { HANDED_TO_WALLET } = await import('../src/dacs/unpaid-closing.mjs');

test('an unreadable two-sided handoff cannot spend its guard as an ordinary order', async t => {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true });
  const p = await w.seedCommitted('damaged', { twoSided: true, status: 'approved' });
  const { operationId, createNonce } = p, row = w.operation(p);
  const { buyer, seller, price, network } = row.terms, nonce = createNonce + 1;
  const payload = buildNativeTransferPayload({ from: buyer.wallet, to: seller.payee, amountOs: price.amountOs,
    timestamp: NOW, nonce, encoding: 'os-string' });
  const { payloadHash } = w.coordinates.save({ operationId, kind: 'dem-transfer', network, from: buyer.wallet,
    target: seller.payee, amountOs: price.amountOs, nonceFence: createNonce, expectedNonce: nonce, payload });
  w.ops.transition(operationId, 'approved', 'payment_handoff', {
    state: { protocol: { ...row.state.protocol, paymentRequest: HANDED_TO_WALLET } },
    data: { expectedNonce: nonce, nonceFence: createNonce, payloadHash },
  });
  w.db.prepare("UPDATE operations SET terms = json_set(terms, '$.protocol.partyCheck', 'broken') WHERE id = ?").run(operationId);
  for (const restart of [false, true]) {
    if (restart) await w.restart();
    await assert.rejects(w.service.nativePaymentLane(p), { code: 'unresolved_payment' });
    await assert.rejects(w.protocol.readNativePaymentLane(w.operation(p), p.key, () => 1), { code: 'unresolved_payment' });
    assert.equal(w.operation(p).state.protocol.nativePaymentLaneIssued, undefined);
    assert.equal(w.ops.history(operationId).filter(e => e.type === 'protocol_native_wallet_guard_issued').length, 0);
    assert.equal(w.operation(p).status, 'payment_handoff');
    assert.equal(w.sends(), 0);
  }
  w.db.prepare('UPDATE operations SET terms=? WHERE id=?').run(JSON.stringify(row.terms), operationId);
  assert.equal((await w.service.nativePaymentLane(p)).record.hash, p.txHash);
  await assert.rejects(w.service.nativePaymentLane(p), { code: 'native_payment_already_issued' });
  const next = await w.seedCommitted('next', { createNonce: 3, status: 'approved' });
  assert.equal(w.operation(next).state.protocol.nativePaymentLaneIssued, undefined);
});
