import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';
import { passContext, runInPassContext } from '../src/wallet/pass-context.mjs';
import { signerReservationKey } from '../src/wallet/signer-reservation.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('./helpers/retained-native-lane-world.mjs');

async function sentPayment(t, id) {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true });
  const p = await w.issue(id, { createNonce: 1 });
  const { hash } = w.signedTransfer(p), { address } = w.wallet;
  await w.sendRecorded(p, { stage: 'broadcast-accepted', hash });
  w.node.set(p, { hash, mode: 'executed' });
  const key = signerReservationKey(w.native.source.pins, address);
  const settledOnce = () => {
    assert.deepEqual([w.operation(p).status, w.coordinates.get(p.operationId).reportedTxHash, w.sends()], ['settled_verified', hash, 0]);
    assert.equal(w.history(p).filter(event => event.type === 'settled_verified').length, 1);
  };
  return { w, p, hash, key, settledOnce, read: () => w.native.source.binding({ phase: 'readback', address, hash }) };
}

// Baseline fixed-price answers for the same steps.
test('an ordinary payment read back under its own signer reservation refuses until release and settles once after', async t => {
  const { w, p, hash, key, settledOnce, read } = await sentPayment(t, 'TEST-own-reservation');
  const saved = await w.durable.get(key);
  await w.durable.withWalletLock(key, async () => {
    await assert.rejects(read(), { code: 'journal-reentrant' });
    const result = await w.reportPortal(p, hash);
    assert.deepEqual([result.operation.status, result.verification.outcome, w.sends()], ['broadcast_reported', 'chain_unavailable', 0]);
  });
  assert.deepEqual(await w.durable.get(key), saved);
  const result = await w.recheck(p);
  assert.deepEqual([result.operation.status, result.verification.outcome], ['settled_verified', 'verified']);
  settledOnce();
});

test('the ordinary wallet report after release settles at once', async t => {
  const { w, p, hash, key, settledOnce } = await sentPayment(t, 'TEST-after-release');
  await w.durable.withWalletLock(key, () => {});
  const result = await w.reportPortal(p, hash);
  assert.deepEqual([result.operation.status, result.verification.outcome], ['settled_verified', 'verified']);
  settledOnce();
});

test('only the work of a talked price reads back under its own signer reservation', async t => {
  const { w, key, read } = await sentPayment(t, 'TEST-talked-readback');
  await w.durable.withWalletLock(key, async () => {
    await assert.rejects(runInPassContext(passContext(), read), { code: 'journal-reentrant' });
    const found = await runInPassContext(passContext({ talked: true }), read);
    assert.deepEqual([found.disposition, found.noResend], ['included', true]);
    await assert.rejects(w.durable.withWalletLock(key, () => assert.fail('released early')), { code: 'journal-reentrant' });
  });
  assert.equal(w.sends(), 0);
});
