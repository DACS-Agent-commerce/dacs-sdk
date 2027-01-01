import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld, NOW } = await import('./helpers/retained-native-lane-world-two-sided.mjs');
const { buildNativeTransferPayload } = await import('../src/dacs/wallet-transactions.mjs');
const { HANDED_TO_WALLET } = await import('../src/dacs/unpaid-closing.mjs');

// Open a previously handed-out order in the real service with new two-sided purchases off.
async function saved(t, deadline = NOW + 1800000) {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true });
  const p = await w.seedCommitted('saved', { twoSided: true, status: 'approved', deadline });
  const { operationId, createNonce } = p;
  const row = () => w.ops.get(w.accountId, operationId);
  const { buyer, seller, price, network } = row().terms;
  const nonce = createNonce + 1;
  const payload = buildNativeTransferPayload({ from: buyer.wallet, to: seller.payee, amountOs: price.amountOs,
    timestamp: NOW, nonce, encoding: 'os-string' });
  const { payloadHash } = w.coordinates.save({ operationId, kind: 'dem-transfer', network, from: buyer.wallet,
    target: seller.payee, amountOs: price.amountOs, nonceFence: createNonce, expectedNonce: nonce, payload });
  w.ops.transition(operationId, 'approved', 'payment_handoff', {
    state: { protocol: { ...row().state.protocol, paymentRequest: HANDED_TO_WALLET } },
    data: { expectedNonce: nonce, nonceFence: createNonce, payloadHash },
  });
  const read = () => w.service.nativePaymentLane(p);
  const guards = () => w.ops.history(operationId).filter(e => e.type === 'protocol_native_wallet_guard_issued').length;
  function held() {
    assert.equal(guards(), 0);
    assert.equal(row().status, 'payment_handoff');
    assert.equal(row().state.protocol.nativePaymentLaneIssued, undefined);
    assert.equal(w.coordinates.get(operationId).handoffs, 1);
    assert.equal(w.sends(), 0);
  }
  return { w, p, read, guards, held };
}

test('the wallet gets no go-ahead after the 15 minutes, and the purchase stays open for a check', async t => {
  t.mock.method(performance, 'now', () => 0);
  const last = await saved(t);
  last.w.clock = NOW + 899999;
  assert.equal((await last.read()).record.hash, last.p.txHash);
  await last.w.restart();
  await assert.rejects(last.read(), { code: 'native_payment_already_issued' });
  assert.equal(last.guards(), 1);
  const end = await saved(t);
  end.w.clock = NOW + 900000;
  await assert.rejects(end.read(), { code: 'pay_time_over' });
  end.held();
  await end.w.restart();
  await assert.rejects(end.read(), { code: 'pay_time_over' });
  end.held();
});

test('the time is read after the last wait before the one-time go-ahead', async t => {
  t.mock.method(performance, 'now', () => 0);
  const { w, read, held } = await saved(t);
  const wait = w.holdJournalGet();
  const result = read();
  await wait.reached;
  w.clock = NOW + 900000;
  wait.release();
  await assert.rejects(result, { code: 'pay_time_over' });
  held();
});

test('the saved Agreement end includes the measured block margin', async t => {
  t.mock.method(performance, 'now', () => 0);
  for (const left of [180001, 180000]) {
    const { w, read, held, p } = await saved(t, NOW + 600000);
    w.clock = NOW + 600000 - left;
    if (left > 180000) assert.equal((await read()).record.hash, p.txHash);
    else {
      await assert.rejects(read(), { code: 'pay_time_over' });
      held();
    }
  }
});
