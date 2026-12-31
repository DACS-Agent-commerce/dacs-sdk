import assert from 'node:assert/strict';
import test from 'node:test';
import { paymentWorld } from './helpers/reopen-payment.mjs';
import { walletFacts, walletFactsSync } from '../src/dacs/unpaid-closing.mjs';

const block = { number: 2, hash: 'a'.repeat(64) };
const closing = { block, build: '1.0.0-rc.33' };
const failure = { blockNumber: block.number, blockHash: block.hash, nonceFence: 0, usedByFailure: false };
const shapes = {
  closeUnrun: { closing: { ...closing, stage: 'broadcast-started' }, failure: { blockNumber: 2, nonceFence: 0 }, storageWriteReferenceBlock: 1 },
  unissued: { closing: { block: null }, failure: { unsent: true }, storageWriteReferenceBlock: null },
  failed: { closing, failure },
  superseded: { closing: { ...closing, failure }, failure: { blockNumber: 2, supersededByHash: 'e'.repeat(64) } },
  laneOnly: { closing: { block: null, stage: 'broadcast-started' }, stage: 'broadcast-started' },
  intentOnly: { stage: 'broadcast-started' },
};
for (const [name, shape] of Object.entries(shapes)) {
  test('verified inclusion resolves the retained native payment — ' + name, async t => {
    const { w, lane, seed, restart, next } = await paymentWorld(t);
    const { tx, intent, row, reopen } = await seed(1, { paired: false });
    delete row.failure;
    const retained = { ...row, ...shape };
    if (name !== 'laneOnly') await w.plant(intent, retained);
    if (name !== 'intentOnly') await w.plant(lane, retained);
    const read = () => w.transport().binding({ phase: 'readback', address: w.address, hash: tx.hash });
    if (name.endsWith('Only')) {
      await assert.rejects(reopen(), { code: 'outcome_unknown' });
      assert.equal((await read()).disposition, 'pending');
    }
    w.node.applied.set(tx.hash, tx);
    w.node.nonce = 1;
    const options = { wallet: w.address, claimsKey: 'no-claims', now: Date.now() };
    const clear = { signed: 'none', claim: 'none' };
    for (const attempt of [1, 2, 3]) {
      if (attempt === 3) await restart();
      assert.equal((await read()).disposition, 'included');
      const saved = await w.journal().get(intent);
      assert.equal(saved.stage, 'observed');
      assert.deepEqual(saved.closing, retained.closing);
      assert.equal(saved.storageWriteReferenceBlock, retained.storageWriteReferenceBlock);
      assert.deepEqual(walletFactsSync(w.journal(), options), clear);
      assert.deepEqual(await walletFacts(w.journal(), options), clear);
    }
    await assert.rejects(reopen(), { code: 'outcome_unknown' });
    assert.deepEqual(w.node.broadcasts, []);
    if (name === 'failed') {
      const observed = await w.journal().get(intent);
      for (const damage of [
        { closing: { ...closing, extra: true } }, { closing: { ...closing, stage: 'failed' } },
        { closing: { ...closing, block: { ...block, number: -1 } } }, { storageWriteReferenceBlock: -1 },
        { failure: { ...failure, nonceFence: 1 } }, { failure: { ...failure, blockHash: 'f'.repeat(64) } },
        { failure: { withheld: true } }, { receipt: { ...observed.receipt, hash: 'a'.repeat(64) } },
      ]) {
        await w.plant(intent, { ...observed, ...damage });
        assert.equal(walletFactsSync(w.journal(), options).signed, 'unknown');
      }
      // The included payment keeps no failure, so nothing is left to compare the old closing height with. It decides nothing any more.
      await w.plant(intent, { ...observed, closing: { ...closing, block: { ...block, number: 3 } } });
      assert.deepEqual(walletFactsSync(w.journal(), options), clear);
      await w.plant(intent, observed);
    }
    await next();
  });
}
