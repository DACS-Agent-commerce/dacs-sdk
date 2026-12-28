import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewPriorWrites } from '../src/devnet-demo/prior-source-proofs.mjs';

const key = hash => `devnet/native-transfer/${hash}`;
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
function prior(nonce) {
  const hash = String(nonce).repeat(64);
  const content = { nonce, type: 'storageProgram', data: ['storageProgram', { metadata: { artifactBinding: {} } }] };
  return { hash, nonce, signedTransaction: { hash, content }, stage: 'failed',
    failure: { blockNumber: 40, supersededByHash: 'b'.repeat(64) }, storageWriteTries: { count: 0, lastAt: 0 } };
}
const proof = row => ({ ...row, closing: { build: '1.0.0-rc.33', block: { number: 44, hash: 'c'.repeat(64) } },
  failure: { blockNumber: 44, nonceFence: row.nonce - 1 } });

test('a later proof can be saved while the first write waits and each saved result must match', async () => {
  const a = prior(1), b = prior(2), active = { stage: 'broadcast-started', hash: 'd'.repeat(64) };
  const rows = new Map([[key(a.hash), a], [key(b.hash), b]]), visits = [];
  const source = { get: async name => rows.get(name) };
  let busy = false;
  const read = async hash => {
    assert.equal(busy, false);
    busy = true;
    visits.push(hash);
    await Promise.resolve();
    if (hash === b.hash) rows.set(key(hash), proof(b));
    busy = false;
    return { hash, nonce: hash === a.hash ? 1 : 2, disposition: 'failed', noResend: true, resolved: true, neverExecuted: true };
  };
  const review = () => reviewPriorWrites([a, b, a, active], source, read, fail);
  await assert.rejects(review(), { code: 'indeterminate' });
  assert.deepEqual(visits, [a.hash, b.hash]);
  assert.deepEqual(rows.get(key(b.hash)), proof(b));
  rows.delete(key(a.hash));
  await assert.rejects(review(), { code: 'indeterminate' });
  rows.set(key(a.hash), proof(b));
  await assert.rejects(review(), { code: 'indeterminate' });
  rows.set(key(a.hash), { ...proof(a), closing: { block: proof(a).closing.block } });
  await assert.rejects(review(), { code: 'indeterminate' }, 'the closing block names no build');
  rows.set(key(a.hash), proof(a));
  assert.deepEqual(await review(), [active]);
});
