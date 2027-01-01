import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { jobId, world } from './helpers/seller-checks-world.mjs';

test('the bound host supplies its agent with the saved profile and a job-scoped pair reader', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'TEST-saved-ports-'));
  const policyDigest = 'b'.repeat(64), keys = [];
  const w = world(directory, { provider: { policyDigest, vetStore: {
    read(key) { keys.push(key); return null; },
    entries() { assert.fail('an unrelated context is never eligible'); },
  } } });
  t.after(async () => { await w.close(); await rm(directory, { recursive: true, force: true }); });
  const { agent } = w.wire;
  assert.deepEqual(agent.local, { profile: {}, policyDigest });
  for (const port of ['readVetPair', 'expectedEvaluations', 'ownSide', 'otherSide', 'decidePair']) {
    assert.equal(typeof agent[port], 'function', port);
  }
  for (const id of [jobId, jobId, jobId.slice(0, -1) + 'W']) {
    await assert.rejects(agent.readVetPair({ jobId: id, context: { input: { jobId: id } } },
      { signal: w.stop.signal }), { code: 'PROFILE-JOB-HELD' });
  }
  assert.equal(keys.length, 3);
  assert.equal(keys[0], keys[1]);
  assert.notEqual(keys[0], keys[2]);
});
