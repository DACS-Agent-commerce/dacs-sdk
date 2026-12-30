import assert from 'node:assert/strict';
import test from 'node:test';
import { openDurableWalletJournal } from '../src/wallet/durable-journal.mjs';
import { paymentLane } from '../src/wallet/payment-key-end.mjs';
import { handoff, lane, pins, proofWorld, unsigned, doubt } from './helpers/refused-proof-world.mjs';

test('a second journal owner cannot call the payment key between the snapshot and the decision', async t => {
  const { source, read, restart, path } = proofWorld(t);
  const writer = openDurableWalletJournal({ path, mode: 'open', lockTimeoutMs: 0 });
  t.after(() => writer.close());
  const { key } = paymentLane({ pins }, handoff().coordinates.payload.content);
  const { entries } = source.journal;
  let called = false, blocked = false;
  source.journal.entries = async () => {
    const rows = await entries();
    try {
      await writer.withWalletLock(lane, () => writer.withWalletLock(key, async () => {
        await writer.put(key, { stage: 'key-called' });
        called = true;
      }));
    } catch (error) {
      if (error.code !== 'journal-busy') throw error;
      blocked = true;
    }
    return rows;
  };
  const proof = await read();
  assert.equal(called && proof?.proof === 'nothing-signed', false, 'a key call won but the stale snapshot said nothing-signed');
  assert.equal(blocked, true);
  assert.deepEqual(proof, unsigned);
  restart();
  assert.deepEqual(await read(), unsigned);
  await writer.withWalletLock(lane, () => writer.withWalletLock(key, () => writer.put(key, { stage: 'key-called' })));
  await assert.rejects(read(), doubt);
  restart();
  await assert.rejects(read(), doubt);
  assert.deepEqual(await read(handoff('next', 4)), unsigned);
});
