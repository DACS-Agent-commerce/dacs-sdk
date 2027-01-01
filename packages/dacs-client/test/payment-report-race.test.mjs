import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const privateBuild = new URL('../../../test/wire/privateProfile.mjs', import.meta.url).href;
await import(privateBuild);
await import('./helpers/wire-client-fixture.mjs');
const { installRetainedReadbackStandIns } = await import('./helpers/retained-native-readback-stand-ins.mjs');

const standIns = installRetainedReadbackStandIns();
const { timedLane } = await import('./helpers/two-sided-order.mjs');
const { retainedLaneWorld } = await import('./helpers/retained-native-lane-world-two-sided.mjs');

// A second buyer process reports the first hash again while the first process checks the saved signature.
async function race(t, twoSided) {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true });
  if (twoSided) await timedLane(w);
  const p = await w.handOff(['TEST', 'report'].join('-')), other = 'a1'.repeat(32);
  const { hash } = await w.sendRecorded(p);
  const report = (cut = 'pending') => {
    const child = fileURLToPath(new URL('./fixtures/release-readback-child.mjs', import.meta.url));
    const { signal, stderr } = spawnSync(process.execPath, ['--import', privateBuild, child, w.directory, w.wallet.address, p.operationId, hash, cut, other], { encoding: 'utf8' });
    assert.equal(signal, 'SIGKILL', stderr);
  };
  report();
  await w.restart();
  w.coordinates.clearRejectedPointer(p.operationId, other);
  const pointer = () => w.coordinates.get(p.operationId);
  assert.deepEqual([pointer().reportedTxHash, pointer().observation.txHash], [null, other]);
  w.node.set(p, { hash, mode: 'pending' });
  const hold = w.holdEntries(), pending = w.reportPortal(p, hash);
  await hold.reached;
  try { report(); } finally { hold.release(); }
  return { w, p, hash, other, pointer, pending, report };
}

test('a report saved during a journal read stays in place until the signed payment settles', async t => {
  const { w, p, hash, other, pointer, pending, report } = await race(t, true);
  await assert.rejects(pending, { code: 'hash_conflict' });
  await w.restart();
  assert.deepEqual([pointer().reportedTxHash, pointer().verifiedAt, w.operation(p).status], [other, null, 'broadcast_reported']);
  const replacements = () => w.history(p).filter(e => e.type === 'reported_hash_replaced');
  assert.equal(replacements().length, 0);
  report('after-commit');
  await w.restart();
  assert.deepEqual([pointer().reportedTxHash, w.operation(p).status], [hash, 'settled_verified']);
  w.node.set(p, { hash });
  assert.equal((await w.reportPortal(p, hash)).operation.status, 'settled_verified');
  assert.deepEqual(replacements().map(e => e.data.previous), [other]);
  assert.equal(w.sends(), 0);
});

test('an ordinary payment returns a stale readback when the other report wins', async t => {
  const { w, p, hash, other, pointer, pending } = await race(t, false);
  assert.deepEqual((await pending).verification, { outcome: 'stale_readback', txHash: hash, retainedTxHash: other });
  assert.deepEqual([pointer().reportedTxHash, pointer().verifiedAt, w.operation(p).status], [other, null, 'broadcast_reported']);
  assert.equal(w.sends(), 0);
});
