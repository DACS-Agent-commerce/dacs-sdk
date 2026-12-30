import assert from 'node:assert/strict';
import test from 'node:test';
import { proofWorld, handoff, unsigned, doubt } from './helpers/refused-proof-world.mjs';

test('a keyless or relayed handoff cannot use an empty local journal', async t => {
  const { read, restart, source } = proofWorld(t);
  const local = source.rpc;
  delete source.rpc;
  for (const signedLane of [undefined, () => 'unsigned', () => 'signed']) {
    await assert.rejects(read(handoff(), { signedLane }), doubt);
    restart();
    await assert.rejects(read(handoff(), { signedLane }), doubt);
  }
  source.rpc = local;
  for (const signedLane of [() => 'unsigned', () => 'signed']) {
    await assert.rejects(read(handoff(), { signedLane }), doubt);
  }
  assert.equal(await read(handoff('ordinary', 3, false)), null);
  assert.deepEqual(await read(), unsigned);
  assert.deepEqual(await read(handoff('next', 4)), unsigned);
});
