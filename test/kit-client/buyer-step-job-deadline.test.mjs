import test from 'node:test';
import assert from 'node:assert/strict';
import { world } from './buyer-step-world.mjs';

test('two proved passes authorize a step only strictly before the saved job deadline', async t => {
  t.mock.method(performance, 'now', () => 0);
  const w = await world(t);
  assert.equal(await w.protocol.refreshCredentials(w.get()), true);
  const deadline = Date.parse(w.get().expiresAt);
  const records = () => w.db.prepare('SELECT key, value FROM directed_vet_rows ORDER BY key').all();
  const saved = records();
  let calls = 0;
  const step = () => w.step(mutual => {
    assert.ok(mutual.buyerAboutSeller.receipt);
    assert.ok(mutual.sellerAboutBuyer.receipt);
    return ++calls;
  });
  w.at = deadline - 1;
  assert.equal(await step(), 1);
  for (const offset of [0, 1]) {
    w.at = deadline + offset;
    await assert.rejects(step(), { code: 'purchase_deadline_passed' });
    assert.equal(calls, 1);
    assert.deepEqual(records(), saved);
    assert.deepEqual([w.signatures, w.claims, w.exchanges, w.writes], [0, 0, 0, 0]);
  }
});
