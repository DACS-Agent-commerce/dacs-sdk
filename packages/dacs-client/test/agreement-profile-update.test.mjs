import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

async function purchase(t, stage, change = 'kept') {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-agreement-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const name of ['data', 'wallet', 'buyer']) mkdirSync(join(directory, name), { mode: 0o700 });
  const start = (step) => once(fork(new URL('./helpers/agreement-update.mjs', import.meta.url), [directory, step, change]), 'exit');
  assert.deepEqual(await start(stage), [null, 'SIGKILL'], stage);
  if (change === 'kept') assert.deepEqual(await start('takeover'), [null, 'SIGKILL'], 'takeover');
  assert.deepEqual(await start('resume'), [0, null], change);
}

test('a signed Agreement continues under its kept profile before the CREATE', (t) => purchase(t, 'signed'));
test('a signed Agreement continues under its kept profile with the CREATE on chain', (t) => purchase(t, 'anchored'));
test('a signed Agreement renews an unproven holder under its kept profile to the signed save', (t) => purchase(t, 'signed', 'renewal'));
for (const change of ['profile removed', 'another holder', 'changed amount', 'approval at its end', 'signature cleared', 'revision changed', 'journal changed']) {
  test(`a signed Agreement stays held across an update with ${change}`, (t) => purchase(t, 'signed', change));
}
