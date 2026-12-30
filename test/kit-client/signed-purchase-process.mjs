import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PASSPHRASE } from '../../packages/dacs-client/test/helpers/keystore-world.mjs';

export async function signedPurchase(t, scenario) {
  const directory = mkdtempSync(join(tmpdir(), 'signed-vet-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'fixture');
  writeFileSync(path, PASSPHRASE, { mode: 0o600 });
  const fd = openSync(path, 'r');
  let child;
  try {
    child = fork(new URL('./whole-purchase.mjs', import.meta.url), ['counterparty', scenario], {
      stdio: ['ignore', 'inherit', 'inherit', fd, 'ipc'],
      execArgv: ['--import', new URL('./owner-switch.mjs', import.meta.url).href],
    });
  } finally { closeSync(fd); }
  const steps = [];
  let refusal;
  child.on('message', ({ passed, failed }) => {
    if (passed) steps.push(passed);
    if (failed) refusal = failed;
  });
  const [exit] = await once(child, 'close');
  assert.equal(exit, 0, [refusal, 'last step', steps.at(-1)].join(' '));
  return steps;
}
