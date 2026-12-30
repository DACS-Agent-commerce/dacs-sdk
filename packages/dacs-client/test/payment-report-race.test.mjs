import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('./helpers/retained-native-lane-world-two-sided.mjs');

// A second buyer process reports the first hash again while the first process checks the saved signature.
test('a report saved during a journal read stays in place until the signed payment settles', async t => {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true });
  const p = await w.handOff(['TEST', 'report'].join('-')), other = 'a1'.repeat(32);
  const { hash } = await w.sendRecorded(p);
  const report = (cut = 'pending') => {
    const child = fileURLToPath(new URL('./fixtures/release-readback-child.mjs', import.meta.url));
    const { signal, stderr } = spawnSync(process.execPath, [child, w.directory, w.wallet.address, p.operationId, hash, cut, other], { encoding: 'utf8' });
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
