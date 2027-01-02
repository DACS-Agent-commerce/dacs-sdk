import assert from 'node:assert/strict';
import test from 'node:test';
import { driverPayment, FIRST, END } from './testnet-buy-guard-fixture.mjs';

for (const [problem, reply] of [
  ['missing', () => null],
  ['contradicted', block => ({ ...block, hash: 'd'.repeat(64) })],
]) {
  test('an intact key call stays held when the saved closing block is ' + problem, async t => {
    const p = await driverPayment(t, 'after-key', undefined, { rc35: true });
    assert.equal(await p.cancel(FIRST), false);
    const [, saved] = await p.keyRow();
    assert.equal(saved.hash, p.signatures[0]);
    assert.equal(saved.closing.block.number, FIRST);
    await p.restart();
    let reads = 0;
    const cancelled = await p.cancel(END, block => {
      if (block.number !== FIRST) return block;
      reads++;
      return reply(block);
    });
    assert.ok(reads > 0);
    assert.equal(cancelled, false);
    assert.notEqual(p.current().status, 'cancelled');
    assert.equal((await p.keyRow())[1].closing.proof, undefined);
    assert.deepEqual(p.counts(), { requests: 1, guards: 1, signatures: 1, sends: 0, payments: 0 });
  });
}
