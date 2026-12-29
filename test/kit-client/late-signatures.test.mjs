import test from 'node:test';
import assert from 'node:assert/strict';
import { assertDeliveredOnce, buyByBlocks } from './block-clock-world.mjs';

const kinds = ['Agreement', 'FinalityCommitmentRecord', 'native', 'SettlementEvidence', 'Deliverable'];
const initial = { round: 2, signatures: { a: 'one', b: 'two' } };

// Keep the usual wallet, host, block clock and retry loop. Only the selected
// block gains a signer. The control keeps the first answer for every read.
for (const target of ['control', ...kinds]) {
  test(`one purchase with a late signature at ${target}`, async (t) => {
    const seen = new Map(), changed = new Set(), problems = [];
    const purchase = await buyByBlocks(t, {
      observeBlock(block, kind) {
        const { number, hash, validation_data: proof } = block;
        Object.assign(proof, structuredClone(initial));
        if (kind !== target) return;
        // The node handler can turn exceptions into transport errors. Keep
        // discrepancies for assertions in the test itself.
        const first = seen.get(number);
        if (!first) seen.set(number, { hash, proof: structuredClone(proof) });
        else {
          if (hash !== first.hash || JSON.stringify(proof) !== JSON.stringify(first.proof)) problems.push(number);
          proof.signatures.c = 'three';
          changed.add(number);
        }
      },
    });
    const { world, record, stage, count, answers } = purchase;
    const sends = kinds.map(count);
    t.diagnostic('OBS ' + JSON.stringify({ target, changed: [...changed], sends, success: record.success, stage,
      stop: record.stop, polls: world.active.length, answers: [...new Set(answers)].slice(-3) }));
    assert.deepEqual(problems, []);
    if (target !== 'control') assert.equal(changed.size, 1, 'the same block was read before and after the addition');
    assert.ok(sends.every(n => n <= 1), 'each transaction was sent at most once');
    assert.ok(world.nativeSignatures.length <= 1, 'at most one native payment signature');
    if (target === 'control' || record.success) assertDeliveredOnce(purchase);
    else assert.equal(record.success, false, 'the bounded purchase stopped without reporting delivery');
  });
}
