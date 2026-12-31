// The one-time wallet guard of a retained two-sided handoff, and the record of its settled payment.
import './helpers/wire-client-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { contentHash } from '@kynesyslabs/dacs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld, NOW } = await import('./helpers/retained-native-lane-world-two-sided.mjs');
const { bindPaymentStore, timedPayment } = await import('../src/wallet/payment-time.mjs');
const { nativePayloadDigest } = await import('../src/wallet/payload-helpers.mjs');
const { purchaseCommitment } = await import('../src/dacs/retained-native-lane-proof.mjs');
const { checkpoint } = await import('./helpers/payment-proof-world.mjs');
const WINDOW = 900_000, MARGIN = 180_000;
const issued = { code: 'native_payment_already_issued' };

test.beforeEach(t => { t.mock.method(performance, 'now', () => 0); });

// The fixture hands out an ordinary order. Saving the party check makes the handed-out order a two-sided one.
async function handedOut(t, { partyCheck = 'two-sided', ...options } = {}) {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true });
  const p = await w.handOff('TEST-guard', options), { terms } = w.operation(p);
  terms.protocol.partyCheck = partyCheck;
  const hash = contentHash(terms);
  w.db.prepare('UPDATE operations SET terms = ?, terms_hash = ? WHERE id = ?').run(JSON.stringify(terms), hash, p.operationId);
  w.db.prepare('UPDATE approvals SET terms_hash = ? WHERE operation_id = ?').run(hash, p.operationId);
  // Its handoff event names those terms and the start of the payment proof, as a two-sided handoff saves them.
  const { data } = w.history(p).find(e => e.type === 'payment_handoff');
  const own = { ...data, commitment: purchaseCommitment(w.operation(p)), proofStart: checkpoint(100) };
  w.db.prepare("UPDATE operation_events SET data = ? WHERE operation_id = ? AND type = 'payment_handoff'").run(JSON.stringify(own), p.operationId);
  const read = () => w.service.nativePaymentLane(p);
  const guards = () => w.history(p).filter(e => e.type === 'protocol_native_wallet_guard_issued').length;
  const held = () => {
    assert.deepEqual([w.operation(p).status, w.operation(p).state.protocol.nativePaymentLaneIssued, guards(), w.sends()], ['payment_handoff', undefined, 0, 0]);
    assert.ok(w.coordinates.get(p.operationId));
  };
  return { w, p, read, guards, held };
}

test('the go-ahead is given in the last millisecond, once, and not at the end', async t => {
  const last = await handedOut(t);
  last.w.clock = NOW + WINDOW - 1;
  assert.equal((await last.read()).record.hash, last.p.txHash);
  await assert.rejects(last.read(), issued);
  await last.w.restart();
  await assert.rejects(last.read(), issued);
  assert.deepEqual([last.guards(), last.w.sends()], [1, 0]);
  const end = await handedOut(t);
  end.w.clock = NOW + WINDOW;
  await assert.rejects(end.read(), { code: 'pay_time_over' });
  end.held();
  await end.w.restart();
  await assert.rejects(end.read(), { code: 'pay_time_over' });
  end.held();
});

test('an earlier Agreement deadline ends the go-ahead with the time to a block left out', async t => {
  const deadline = NOW + 600_000;
  const last = await handedOut(t, { deadline });
  last.w.clock = deadline - MARGIN - 1;
  assert.equal((await last.read()).record.hash, last.p.txHash);
  const end = await handedOut(t, { deadline });
  end.w.clock = deadline - MARGIN;
  await assert.rejects(end.read(), { code: 'pay_time_over' });
  end.held();
});

test('the guard is not issued once the saved handout is missing or its payment was cancelled', async t => {
  for (const mode of ['ended', 'missing', 'cancelled']) {
    const { w, p, guards } = await handedOut(t), current = w.operation(p), coords = w.coordinates.get(p.operationId);
    if (mode === 'ended') w.ops.transition(p.operationId, current.status, 'cancelled', { event: 'cancelled' });
    if (mode === 'missing') w.db.prepare('DELETE FROM write_coordinates WHERE operation_id = ?').run(p.operationId);
    if (mode === 'cancelled') assert.equal((await w.protocol.cancelNativePayment(current, coords, coords.nonceFence)).cancelled, true);
    await assert.rejects(w.protocol.readNativePaymentLane(current, p.key, () => 10_000), { code: 'native_payment_lane_held' }, mode);
    assert.deepEqual([guards(), w.operation(p).state.protocol.nativePaymentLaneIssued, w.sends()], [0, undefined, 0], mode);
  }
});

test('an order whose saved party check cannot be read gets no go-ahead', async t => {
  const { read, held } = await handedOut(t, { partyCheck: 'damaged' });
  await assert.rejects(read(), { code: 'unresolved_payment' });
  held();
});

test('the wallet gets the time that is left for exactly this payment, only after the go-ahead, also after a restart', async t => {
  const { w, p, read } = await handedOut(t);
  const { from, target: to, amountOs, expectedNonce: nonce, payload } = w.coordinates.get(p.operationId);
  const payloadDigest = await nativePayloadDigest((typeof payload === 'string' ? JSON.parse(payload) : payload).content);
  const left = async (transfer = {}) => {
    const journal = {}, named = { nonce, to, amountOs, payloadDigest, ...transfer };
    bindPaymentStore(journal, w.db);
    const timed = await timedPayment(journal, from, named);
    return timed && timed.read(timed.row, named);
  };
  await assert.rejects(left(), { code: 'native_payment_lane_held' }); // the wallet source gives no lease for an error
  await read();
  const whole = await left();
  assert.ok(whole > 0 && whole <= WINDOW);
  for (const other of [{ amountOs: '1' }, { to: from }]) assert.equal(await left(other), 0);
  assert.equal(await left({ payloadDigest: 'f'.repeat(64) }), false);
  assert.equal(await left({ nonce: nonce + 1 }), null); // no handoff waits at this number
  w.clock += 1000;
  await w.restart();
  assert.equal(await left(), whole - 1000);
  w.clock = NOW + WINDOW;
  assert.equal(await left(), 0);
});

test('a settled payment without its transfer, as a stop between the two saves leaves it, gets it at the next check', async t => {
  const { w, p, read } = await handedOut(t), txHash = 'e'.repeat(64);
  await read();
  w.ops.transition(p.operationId, 'payment_handoff', 'settled_verified', { data: { txHash } });
  const coords = { ...w.coordinates.get(p.operationId), reportedTxHash: txHash, verifiedAt: new Date(NOW).toISOString(),
    observation: { observation: { blockNumber: 7, includedAt: NOW } } };
  assert.equal(w.operation(p).state.protocol.transfer, undefined);
  for (let i = 0; i < 2; i++) {
    await w.protocol.recheck(w.operation(p), coords);
    const { stage, transfer } = w.operation(p).state.protocol;
    assert.deepEqual([stage, transfer], ['payment-observed', { txHash, blockNumber: 7, includedAt: NOW }]);
    assert.equal(w.history(p).filter(e => e.type === 'protocol_native_transfer_observed').length, 1);
  }
  assert.equal(w.sends(), 0);
});
