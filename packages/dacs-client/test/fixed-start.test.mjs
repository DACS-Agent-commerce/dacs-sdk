import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { startMatrix } from './helpers/fixed-start-matrix.mjs';

// Baseline snapshot generated from the prior fixed-price implementation.
// Write each startMatrix() row joined with tabs, one row per line.
test('ordinary orders retain baseline finished and both whole buyer start decisions', () => {
  const snapshot = new URL('./fixtures/fixed-start-phase1.tsv', import.meta.url);
  const expected = readFileSync(snapshot, 'utf8').trimEnd().split('\n');
  let index = 0;
  for (const row of startMatrix()) {
    assert.deepEqual(row, expected[index++]?.split('\t'), row.slice(0, 2).join(' / '));
  }
  assert.equal(index, expected.length);
});
