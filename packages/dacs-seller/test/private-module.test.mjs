// The test worlds' rewritten modules: a rewrite whose text is not in the source fails instead of leaving the module unchanged.
import assert from 'node:assert/strict';
import test from 'node:test';
import { privateModule } from './helpers/private-module.mjs';

const GUARD = new URL('../src/kit-operation-guard.mjs', import.meta.url);

test('every replacement in a rewritten module must find its text', async () => {
  const named = 'export const KIT_OPERATION_GUARD', renamed = 'export const OTHER_NAME = 1; export const KIT_OPERATION_GUARD';
  assert.equal((await privateModule(GUARD, [], (source) => source.replace(named, renamed))).OTHER_NAME, 1);
  assert.equal((await privateModule(GUARD, [], (source) => source.replace(/export const KIT_OPERATION_GUARD/, renamed))).OTHER_NAME, 1);
  for (const missing of ['TEST text that is not there', /TEST text that is not th.re/]) {
    await assert.rejects(privateModule(GUARD, [], (source) => source.replace(missing, '')), /no longer contains/);
    await assert.rejects(privateModule(GUARD, [], (source) => source.replace(named, renamed).replace(missing, '')), /no longer contains/);
  }
});
