import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { jobId, savedBlock, time, world } from './helpers/seller-checks-world.mjs';

const bundleHash = 'e'.repeat(64);
for (const [field, other] of [['jobId', '01ARZ3NDEKTSV4RRFFQ69G5FAW'], ['bundleHash', 'f'.repeat(64)]]) {
  test(`a credential answer with another ${field} holds both the signature and the commitment`, async t => {
    const path = mkdtempSync(join(tmpdir(), 'seller-binding-'));
    const { wire, addBuyer, work, state, close } = world(path, { parts: {
      requiredStanding: (_, read, at) => !read ? 'unknown' : at <= read.countsUntil ? 'current' : 'ended',
      catchUp: ({ save }) => save(savedBlock(100)),
    } });
    t.after(async () => { await close(); rmSync(path, { recursive: true, force: true }); });
    addBuyer();
    await wire.recover();
    await work.drain();
    const held = { code: 'PROFILE-JOB-HELD', status: 503 };
    for (const countsUntil of [time, time - 1]) {
      state.read = { jobId, bundleHash, countsUntil, [field]: other };
      assert.throws(() => wire.agent.beforeSigning(jobId, bundleHash), held);
      assert.throws(() => wire.agent.commitmentStart(jobId, bundleHash), held);
      assert.equal(state.ended, undefined);
    }
    state.read = { jobId, bundleHash, countsUntil: time };
    wire.agent.beforeSigning(jobId, bundleHash);
    assert.equal(wire.agent.commitmentStart(jobId, bundleHash).height, 100);
    state.now++;
    assert.throws(() => wire.agent.commitmentStart(jobId, bundleHash), { code: 'PROFILE-JOB-MISSING', status: 409 });
    assert.deepEqual(state.ended, [jobId, { sign: false }]);
  });
}
