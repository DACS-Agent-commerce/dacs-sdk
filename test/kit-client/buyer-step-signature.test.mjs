import test from 'node:test';
import assert from 'node:assert/strict';
import { world } from './buyer-step-world.mjs';

test('a wallet Vet answer survives restart as exactly one canonical component signature per purchase', async t => {
  let previous;
  for (const jobId of ['01J8N4YV7YVYQ4DB7M8T4C7W0A', '01J8N4YV7YVYQ4DB7M8T4C7W0B']) {
    const w = await world(t, { pending: true, jobId });
    const answer = value => w.protocol.vetStep(w.get(), value);
    const { message } = await answer();
    assert.match(message, /^dacs-composite:v1:[0-9a-f]{64}$/);
    const bytes = w.buyer.signBytes(Buffer.from(message));
    const hex = bytes.toString('hex'), value = bytes.toString('base64url');
    if (previous) await assert.rejects(answer(previous));
    for (const bad of [hex.slice(2), hex + 'aa', 'g' + hex.slice(1), '0x' + hex, ' ' + hex, hex + '\n',
      value + '==', value.slice(0, -1) + 'B', value.slice(0, -1), bytes.subarray(1), Buffer.alloc(65), [...bytes], null]) {
      await assert.rejects(answer(bad));
      assert.equal((await answer()).message, message);
      assert.equal(w.localWrites, undefined);
    }
    await w.reopen();
    assert.equal((await answer()).message, message);
    await answer(hex);
    assert.equal(w.local.jobId, jobId);
    assert.equal(w.local.signature.value, value);
    assert.equal(w.local.signature.value.length, 86);
    await w.reopen();
    assert.equal((await answer(hex)).message, null);
    assert.equal(w.localWrites, 1);
    previous = hex;
  }
});
