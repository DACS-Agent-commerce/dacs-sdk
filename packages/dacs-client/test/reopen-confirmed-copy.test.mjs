import assert from 'node:assert/strict';
import test from 'node:test';
import { paymentWorld } from './helpers/reopen-payment.mjs';

// dispatchRetained persists the identical signed copy before it persists dispatch-started.
async function stoppedAfterCopy(t, edit = copy => copy, { twoSided = false } = {}) {
  const { w, saveHandoff, grants, restart: reopenStore } = await paymentWorld(t);
  const tx = w.signedTransfer(1), lease = await w.lease();
  saveHandoff(tx, { ordinary: !twoSided });
  await w.confirm(tx);
  await w.release(lease.leaseId);
  const records = await w.records(tx);
  assert.deepEqual(records.map(r => r.state), ['signed', 'confirm-started', 'confirm-acknowledged']);
  const { operationId, lane } = records[0];
  await w.history.append(edit({ ...records[0], passId: 'p2' }));
  assert.equal(await w.journal().get(lane), undefined);
  assert.equal(await w.journal().get('devnet/native-transfer/' + tx.hash), undefined);
  const restart = async () => {
    await reopenStore();
    const transport = w.transport();
    return (signRpc = w.signRpc) => transport.reopenWithheldBroadcast({
      capability: grants.register({ operationId, lane, hash: tx.hash }), signRpc,
    });
  };
  return { w, tx, restart };
}

test('a confirmed payment stopped at its next signed copy reopens once and leaves the next nonce usable', async t => {
  const { w, tx, restart } = await stoppedAfterCopy(t);
  const reopen = await restart();
  assert.equal((await reopen()).result, 200);
  await assert.rejects(reopen(assert.fail), { code: 'outcome_unknown' });
  const again = await restart();
  await assert.rejects(again(assert.fail), { code: 'outcome_unknown' });
  assert.equal(w.node.confirms, 1);
  assert.deepEqual(w.node.broadcasts, [tx.hash]);
  assert.deepEqual(w.node.applied.get(tx.hash), tx);
  const read = await w.transport().binding({ phase: 'readback', address: w.address, hash: tx.hash });
  assert.equal(read.disposition, 'included');
  const next = await w.send(2);
  assert.equal(next.answer.result, 200);
  assert.deepEqual(w.node.broadcasts, [tx.hash, next.tx.hash]);
});

for (const [problem, edit, ordinaryCode] of [
  ['a gap before the copy', r => ({ ...r, passId: 'p3' })],
  ['a changed copy', r => ({ ...r, bytes: Buffer.from('{}').toString('base64') }), 'eb_history_unavailable'],
]) {
  test('ordinary Pay checks the original confirmation at dispatch with ' + problem, async t => {
    const { w, tx, restart } = await stoppedAfterCopy(t, edit);
    const reopen = await restart();
    if (ordinaryCode) {
      await assert.rejects(reopen(), { code: ordinaryCode });
      assert.deepEqual(w.node.broadcasts, []);
      return;
    }
    assert.equal((await reopen()).result, 200);
    assert.deepEqual(w.node.broadcasts, [tx.hash]);
    assert.deepEqual(w.node.applied.get(tx.hash), tx);
  });

  test('a confirmation cannot cover ' + problem, async t => {
    const { w, restart } = await stoppedAfterCopy(t, edit, { twoSided: true });
    const reopen = await restart();
    await assert.rejects(reopen(assert.fail), { code: 'outcome_unknown', eligibility: 'unavailable' });
    assert.deepEqual(w.node.broadcasts, []);
  });
}
