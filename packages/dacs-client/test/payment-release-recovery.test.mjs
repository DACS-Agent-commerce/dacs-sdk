await import('../../../test/wire/privateProfile.mjs');
import test from 'node:test';
import assert from 'node:assert/strict';
const { buyer, hash, proof } = await import('./helpers/buyer-payment-reader.mjs');

test('restart after wallet release but before the order proof commits only repairs the receipt', async t => {
  const { open, asks, errors, height, block } = await buyer(t);
  const first = await open();
  first.w.db.exec(`CREATE TEMP TRIGGER interrupt_proof BEFORE INSERT ON operation_events
    WHEN NEW.type = 'payment_in_signed_block' BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
  await assert.rejects(first.prepare(), { code: 'unresolved_payment' });
  assert.deepEqual({ asks, errors, writes: first.w.writes() }, { asks: ['blocks', 'validators', 'result'], errors: [], writes: 2 });
  assert.equal(first.w.event(first.id, proof).length, 0);
  assert.equal(first.w.stats.nonce, 0);

  const resumed = await open();
  const next = await resumed.prepare();
  assert.equal(next.created, true);
  assert.notEqual(next.operation.id, first.id);
  assert.deepEqual(resumed.w.event(first.id, proof).map(e => e.data), [{ txHash: hash, height, hash: block.hash }]);
  assert.equal(resumed.w.writes(), 2);
  assert.equal((await resumed.prepare()).created, false);
  assert.equal(asks.filter(ask => ask === 'result').length, 2);
});
