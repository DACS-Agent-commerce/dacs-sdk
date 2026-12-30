import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { proofWorld, handoff, lane, unsigned, doubt } from './helpers/refused-proof-world.mjs';

test('a concurrent wallet writer cannot leave an unsigned answer from stale entries', { timeout: 15000 }, async t => {
  const { source, read, restart, path } = proofWorld(t);
  const writer = fork(new URL('./helpers/refused-lane-worker.mjs', import.meta.url), [path, lane]);
  t.after(() => { if (writer.connected) writer.kill(); });
  const exit = once(writer, 'exit');
  assert.equal((await once(writer, 'message'))[0], 'locked');
  const { entries } = source.journal;
  let committed = false;
  const commit = async () => {
    if (!committed) writer.send(handoff().coordinates.payload.content);
    committed = true;
    assert.deepEqual(await exit, [0, null]);
  };
  source.journal.entries = async () => {
    const snapshot = await entries();
    await commit();
    return snapshot;
  };
  const result = await read().catch(error => error.code);
  await commit();
  assert.ok(['payment_recovery_uncertain', 'journal-busy'].includes(result), JSON.stringify(result));
  source.journal.entries = entries;
  await assert.rejects(read(), doubt);
  restart();
  await assert.rejects(read(), doubt);
  assert.deepEqual(await read(handoff('next', 4)), unsigned);
});
