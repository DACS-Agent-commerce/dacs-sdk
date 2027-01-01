import test from 'node:test';
import assert from 'node:assert/strict';
import { passiveNativeWorld } from './helpers/passive-native-world.mjs';

test('release and readback reject wait options before touching the wallet', async t => {
  const { source, signed, calls, lockKeys, writes } = passiveNativeWorld();
  t.after(() => source.close());
  const address = signed.content.from;
  for (const request of [{ phase: 'release', address, leaseId: 'absent' }, { phase: 'readback', address, hash: signed.hash }]) {
    for (const options of [{}, { signal: new AbortController().signal }, { unknown: true }]) {
      await assert.rejects(source.binding(request, options), { code: 'invalid_params' });
    }
  }
  assert.deepEqual([calls, lockKeys, writes], [[], [], []]);
  assert.deepEqual(await source.binding({ phase: 'release', address, leaseId: 'absent' }), { released: true });
});
