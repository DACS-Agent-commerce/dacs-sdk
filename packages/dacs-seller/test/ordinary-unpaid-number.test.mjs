import test from 'node:test';
import assert from 'node:assert/strict';
import { privateModule } from './helpers/private-module.mjs';

const { buildOf, failureKeepsNumber, unpaidNumber } = await privateModule(new URL('../src/devnet-demo/never-signed-line.mjs', import.meta.url), ['buildOf', 'failureKeepsNumber', 'unpaidNumber']);

test('the build of a closing block is named as before on rc.33 and with its commit on rc.35, also beside an unknown window fork', () => {
  const active = { activated: true, activationHeight: 4 }, forks = { referenceBlockRoom10: active, nonceEnforcement: active }, states = ' [[true,4],[true,4]]';
  const version = '1.0.0-rc.35', commit = '6efbaae1d337adc89009955b59585dc25bee568a';
  for (const more of [{}, { referenceBlockRoom12: { activated: true } }]) {
    assert.equal(buildOf({ nodeVersion: { version: '1.0.0-rc.33', commit, dirty: false }, forks: { ...forks, ...more } }), '1.0.0-rc.33' + states);
    assert.equal(buildOf({ nodeVersion: { version, commit, dirty: false }, forks: { ...forks, ...more } }), version + '@' + commit + states);
  }
});

test('a failed transaction uses its number on the clean rc.35 build as on rc.33, and on no other rc.35 build', () => {
  const active = { activated: true, activationHeight: 4 }, forks = { nonceIntegrity: active, nonceEnforcement: active };
  const version = '1.0.0-rc.35', commit = '6efbaae1d337adc89009955b59585dc25bee568a';
  for (const [nodeVersion, known] of [[{ version: '1.0.0-rc.33' }, true], [{ version, commit, dirty: false }, true], [{ version: '0.9.8' }, false],
    [{ version, commit: '0'.repeat(40), dirty: false }, false], [{ version, commit, dirty: true }, false], [{ version, dirty: false }, false], [undefined, false]]) {
    assert.deepEqual([4, 5].map(block => failureKeepsNumber({ nodeVersion, forks }, block)), [false, known], JSON.stringify(nodeVersion));
  }
});

test('only two-sided unpaid proof admits a failed transaction for further checks', async () => {
  const failed = { status: 'failed', hash: 'a'.repeat(64) };
  const calls = [];
  const reads = { transactionAt(...args) { calls.push(args); return failed; } };
  assert.equal(await unpaidNumber(reads, 2, false), null);
  assert.equal(await unpaidNumber(reads, 2, true), failed);
  assert.deepEqual(calls, [[2], [2, undefined, true]]);
});
