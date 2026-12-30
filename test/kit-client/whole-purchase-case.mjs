import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PASSPHRASE } from '../../packages/dacs-client/test/helpers/keystore-world.mjs';

// Use the early chain and its simulated release, but run the purchase to
// completion. The history test's expected refusal is never a success here.
export async function runCase(t, mode, scenario, ...expected) {
  const directory = mkdtempSync(join(tmpdir(), 'purchase-case-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'fixture');
  writeFileSync(path, PASSPHRASE, { mode: 0o600 });
  const fd = openSync(path, 'r');
  let child;
  try {
    child = fork(new URL('./whole-purchase.mjs', import.meta.url), [mode, 'early', scenario], {
      execArgv: [...process.execArgv, '--import', new URL('./owner-switch.mjs', import.meta.url).href],
      stdio: ['ignore', 'inherit', 'inherit', fd, 'ipc'],
    });
  } finally { closeSync(fd); }
  let stops, failure;
  child.on('message', message => {
    if (message.stops) stops = message.stops;
    if (message.failed) failure = message.failed;
  });
  const [exit, signal] = await once(child, 'close');
  assert.equal(stops?.length, 35, failure ?? signal ?? 'missing purchase summary');
  for (const label of expected) {
    const line = stops[Number(label.slice(0, 2)) - 1];
    assert.equal(line, label + ': passed', failure ?? line);
    t.diagnostic(line);
  }
  assert.ifError(failure);
  assert.equal(exit, 0);
}

/** One two-sided order up to its handed-out payment, with both Vet records passed and saved. Then `scenario` of whole-purchase-after-handout.mjs. */
export const afterHandout = (t, scenario, paid = true) => runCase(t, 'counterparty', scenario,
  '22 buyer decides', '23 agreement', '29 approval', ...(paid ? ['30 native payment'] : []), '12 restart');

export const completion = ['30 native payment', '32 delivery', '34 free slots', '35 completion'];
