import assert from 'node:assert/strict';
import test from 'node:test';
import { createReplacements } from '../src/dacs/payment-evidence-replacements.mjs';

test('a pending live read defers an earlier complete proof to the rollback handler', async () => {
  const prior = 'a'.repeat(64), live = 'b'.repeat(64);
  const rows = [{ tx_hash: prior, nonce: 1, signed_transaction: 'first', superseded_at: 10, value: 'number-unused' }];
  // Exercise the writer's scheduling decision only. No journal, wallet or clock.
  const db = { prepare(query) {
    assert.match(query, /^SELECT kept\.tx_hash/);
    return { all: () => rows };
  } };
  const replacements = createReplacements({ db, table: 'evidence_creates' });
  let saves = 0;
  const save = () => { saves++; };
  const hint = { read: prior, saves: [save], landed: null, unclear: null };
  const checked = { alive: true, pending: 'live read timed out' };
  const progress = [];
  assert.equal(await replacements.landedAfterAll('order', { txHash: live }, checked, hint,
    { progress, preliminary: true }), null);
  assert.equal(saves, 0, 'a save inside the rejected writer would be rolled back');
  assert.deepEqual(progress, [save]);
  progress[0]();
  assert.equal(saves, 1);
});
