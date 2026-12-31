import test from 'node:test';
import assert from 'node:assert/strict';

await import('../../../test/wire/privateProfile.mjs');
await import('./helpers/wire-client-fixture.mjs');
const { contentHash } = await import('@kynesyslabs/dacs');
const { installRetainedReadbackStandIns } = await import('./helpers/retained-native-readback-stand-ins.mjs');

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('./helpers/retained-native-lane-world-two-sided.mjs');
const { timedLane } = await import('./helpers/two-sided-order.mjs');

test('an unreadable two-sided handoff cannot spend its guard as an ordinary order', async t => {
  t.mock.method(performance, 'now', () => 0);
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true });
  const ordinary = w.seedCommitted;
  await timedLane(w);
  const p = await w.handOff('damaged');
  const { operationId } = p, { terms } = w.operation(p);
  // Keep the row readable on restart. Only the party check is broken, and the
  // saved requirement and credential limits still identify a two-sided order.
  const save = value => w.db.prepare('UPDATE operations SET terms = ?, terms_hash = ? WHERE id = ?')
    .run(JSON.stringify(value), contentHash(value), operationId);
  save({ ...terms, protocol: { ...terms.protocol, partyCheck: 'broken' } });
  for (const restart of [false, true]) {
    if (restart) await w.restart();
    await assert.rejects(w.service.nativePaymentLane(p), { code: 'unresolved_payment' });
    await assert.rejects(w.protocol.readNativePaymentLane(w.operation(p), p.key, () => 1), { code: 'unresolved_payment' });
    assert.equal(w.operation(p).state.protocol.nativePaymentLaneIssued, undefined);
    assert.equal(w.ops.history(operationId).filter(e => e.type === 'protocol_native_wallet_guard_issued').length, 0);
    assert.equal(w.operation(p).status, 'payment_handoff');
    assert.equal(w.sends(), 0);
  }
  save(terms);
  assert.equal((await w.service.nativePaymentLane(p)).record.hash, p.txHash);
  await assert.rejects(w.service.nativePaymentLane(p), { code: 'native_payment_already_issued' });
  const next = await ordinary('next', { createNonce: 3, status: 'approved' });
  assert.equal(w.operation(next).state.protocol.nativePaymentLaneIssued, undefined);
});
