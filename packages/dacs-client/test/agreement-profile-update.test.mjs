import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// The program was updated while a two-sided order with a signed Agreement was unpaid. The order is closed and nothing is paid, and its
// Agreement CREATE keeps the wallet's number for as long as it can still land.
async function purchase(t, child, steps, killed) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-agreement-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const name of ['data', 'wallet', 'buyer']) mkdirSync(join(directory, name), { mode: 0o700 });
  for (const step of steps) {
    assert.deepEqual(await once(fork(new URL(child, import.meta.url), [directory, step]), 'exit'), step === killed ? [null, 'SIGKILL'] : [0, null], step);
  }
}
const twoSided = (stop, ...later) => (t) => purchase(t, './helpers/two-sided-update-child.mjs', [stop, ...later], stop);

test('a signed Agreement is closed unpaid by an update before the CREATE, once', twoSided('exchange', 'updated', 'again'));
test('a signed Agreement whose approval window has also passed is closed for the update', twoSided('exchange', 'late'));
test('a signed Agreement is closed unpaid by an update with the CREATE on chain', twoSided('anchored', 'updated'));
test('a claimed CREATE that never left the program frees its number when an update closes the order', twoSided('claimed', 'updated'));
test('a claimed CREATE the wallet was asked for keeps its number after an update closes the order', twoSided('asked', 'updated'));
test('a claimed CREATE with an unknown result keeps its number after an update until it is read back', twoSided('sent', 'updated'));
test('a signed Agreement stays held by the seller across an update with profile removed', (t) => purchase(t, './helpers/agreement-update.mjs', ['signed', 'resume'], 'signed'));
