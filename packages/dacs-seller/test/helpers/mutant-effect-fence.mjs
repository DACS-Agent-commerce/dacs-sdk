// Unshipped child test of mutant-helper-verdicts.test.mjs, which runs it with node --test (it is not in the seller test list):
// with the operation guard off, the seller effect boundary refuses at its own guard before it calls any callback it was given.
// The public `start` refuses at its own guard first, so only a direct pass reaches this one. The guard is switched off through the
// guard fixture's setter, which the seller test loader provides.
import test from 'node:test';
import assert from 'node:assert/strict';

const guard = await import('../../src/kit-operation-guard.mjs');
const { createEffectBoundary } = await import('../../src/dacs/effect-boundary.mjs');

test('seller effect boundary refuses with operation guard off before any effect callback', async (t) => {
  guard.setKitOperationGuardForTest('off');
  t.after(() => guard.setKitOperationGuardForTest('testnet-tp1'));
  const calls = { stopped: 0, history: 0, suspensions: 0, signer: 0, sender: 0 };
  const count = (name, answer) => () => { calls[name] += 1; return answer; };
  const boundary = createEffectBoundary({ assertLocalEffectAdmission: () => {}, stopped: count('stopped', false), currentLocal: () => ({}),
    binding: { profile: { pinVersion: 'probe' }, localDigest: 'probe' }, clock: { now: () => 0, after: () => () => {} },
    history: { read: async () => count('history', [])(), append: async () => count('history')() },
    suspensions: { latest: async () => count('suspensions', null)(), suspend: async () => count('suspensions')(), resumeIfLatest: async () => count('suspensions', null)() } });
  await assert.rejects(boundary.pass({}, count('signer'), count('sender')),
    (error) => error instanceof guard.KitOperationGuardError && error.entry === 'effectBoundary', 'the boundary\'s own guard refuses');
  assert.deepEqual(calls, { stopped: 0, history: 0, suspensions: 0, signer: 0, sender: 0 }, 'before any callback');
});
