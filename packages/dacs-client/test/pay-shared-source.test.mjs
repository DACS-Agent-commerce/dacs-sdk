import test from 'node:test';
import assert from 'node:assert/strict';
import { BOUND_PIN_VERSION, openPaymentRelay, releasePayment } from './helpers/native-payment-relay.mjs';
import './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';
import { nativePayloadDigest } from '../src/wallet/payload-helpers.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld, NOW } = await import('./helpers/retained-native-lane-world-two-sided.mjs');
const { checkpoint } = await import('./helpers/payment-proof-world.mjs');
const { buildNativeTransferPayload } = await import('../src/dacs/wallet-transactions.mjs');
const { purchaseCommitment, sellerCommitmentWitness } = await import('../src/dacs/retained-native-lane-proof.mjs');
const { HANDED_TO_WALLET } = await import('../src/dacs/unpaid-closing.mjs');

test('a shared journal uses the saved two-sided guard and remaining time, including on restart', async t => {
  t.mock.method(performance, 'now', () => 0);
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true, pinVersion: BOUND_PIN_VERSION });
  const p = await w.seedCommitted('retained', { status: 'approved', twoSided: true });
  const op = w.operation(p);
  const { network, seller, buyer, price } = op.terms;
  const address = buyer.wallet, to = seller.payee, amountOs = price.amountOs, nonce = p.createNonce + 1;
  const payload = buildNativeTransferPayload({ from: address, to, amountOs, nonce, timestamp: NOW, encoding: 'os-string' });
  const transfer = { nonce, to, amountOs, payloadDigest: await nativePayloadDigest(payload.content) };
  w.ops.record(op.id, 'approved', { signer: address, challengeId: op.id });
  const { payloadHash } = w.coordinates.save({ operationId: op.id, kind: 'dem-transfer', network, from: address, target: to,
    nonceFence: p.createNonce, expectedNonce: nonce, amountOs, payload });
  w.ops.transition(op.id, 'approved', 'payment_handoff', {
    state: { protocol: { ...op.state.protocol, paymentRequest: HANDED_TO_WALLET } },
    data: { expectedNonce: nonce, nonceFence: p.createNonce, payloadHash, proofStart: checkpoint(100),
      commitment: purchaseCommitment(op), sellerCommitmentWitness: sellerCommitmentWitness(op.state.protocol.commitment),
      recheck: op.state.preparedVerification.evidence.chainMode },
  });
  for (const restart of [false, true]) {
    if (restart) await w.restart();
    const relay = openPaymentRelay(w.native.source.journal, { nonce: () => w.chainNonce, onWrite: null });
    try {
      const ask = async () => {
        const { binding } = await relay.transport.binding({ phase: 'bind', address });
        return relay.transport.binding({ phase: 'signature', address, binding, transfer });
      };
      if (!restart) {
        await assert.rejects(ask(), { code: 'pay_time_over' });
        w.clock = NOW + 880000;
        assert.equal((await w.service.nativePaymentLane(p)).record.hash, p.txHash);
      } else {
        await assert.rejects(w.service.nativePaymentLane(p), { code: 'native_payment_already_issued' });
      }
      w.clock = NOW + (restart ? 899999 : 890000);
      const lease = await ask();
      assert.equal(lease.signWithinMs, restart ? 1 : 10000);
      await releasePayment(relay, { address }, lease.leaseId);
      if (restart) {
        w.clock++;
        await assert.rejects(ask(), { code: 'pay_time_over' });
        assert.equal(w.operation(p).status, 'payment_handoff');
      }
      assert.equal(w.ops.history(op.id).filter(e => e.type === 'protocol_native_wallet_guard_issued').length, 1);
      assert.equal(w.sends(), 0);
    } finally { await relay.transport.close(); }
  }
});
