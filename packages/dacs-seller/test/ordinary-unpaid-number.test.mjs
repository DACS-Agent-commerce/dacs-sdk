import test from 'node:test';
import assert from 'node:assert/strict';
import { privateModule } from './helpers/private-module.mjs';

const { unpaidNumber } = await privateModule(new URL('../src/devnet-demo/never-signed-line.mjs', import.meta.url), ['unpaidNumber']);

test('only two-sided unpaid proof admits a failed transaction for further checks', async () => {
  const failed = { status: 'failed', hash: 'a'.repeat(64) };
  const calls = [];
  const reads = { transactionAt(...args) { calls.push(args); return failed; } };
  assert.equal(await unpaidNumber(reads, 2, false), null);
  assert.equal(await unpaidNumber(reads, 2, true), failed);
  assert.deepEqual(calls, [[2], [2, undefined, true]]);
});
