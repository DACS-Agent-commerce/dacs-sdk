import test from 'node:test';
import assert from 'node:assert/strict';
import { privateModule } from './helpers/private-module.mjs';

const { recoveryRows } = await privateModule(new URL('../src/devnet-demo/unpaid-dispatch.mjs', import.meta.url), ['recoveryRows']);

test('an unpaid replacement reads its recovery intent only from the artifact journal', () => {
  const key = 'demo/recovery/' + 'a'.repeat(64), issued = { stage: 'issued' };
  const lookup = recoveryRows([[key, issued], ['unrelated', issued]], new Map());
  assert.equal(lookup(key), issued);
  assert.equal(lookup('unrelated'), undefined);
  const transport = new Map([[key, issued]]);
  for (const rows of [[], [[key, issued]]]) {
    assert.throws(() => recoveryRows(rows, transport)(key), /conflicting recovery journals/);
  }
});
