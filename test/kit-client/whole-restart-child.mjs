// The real seller owns main-thread state. As in two-sided-whole-purchase,
// isolate each purchase, and supply the fixture passphrase only over fd 3.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PASSPHRASE } from '../../packages/dacs-client/test/helpers/keystore-world.mjs';

export async function wholeRestart(t, mode, point, scenario = point) {
  const dir = mkdtempSync(join(tmpdir(), 'purchase-restart-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'fixture');
  writeFileSync(path, PASSPHRASE, { mode: 0o600 });
  const fd = openSync(path, 'r');
  let child;
  try {
    child = fork(new URL('./whole-purchase.mjs', import.meta.url), [mode, 'early', scenario], {
      execArgv: [...process.execArgv, '--import', new URL('./owner-switch.mjs', import.meta.url).href],
      stdio: ['ignore', 'inherit', 'inherit', fd, 'ipc'],
    });
  } finally { closeSync(fd); }
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill(); });
  let stops, failure, history;
  child.on('message', message => {
    if (message.failed) failure = message.failed;
    if (message.stops) stops = message.stops;
    if (message.history) history = message.history;
    if (message.passed) t.diagnostic('passed ' + message.passed);
  });
  const [exit, signal] = await once(child, 'close');
  assert.ok(stops, signal ?? 'missing purchase summary');
  for (const line of stops) if (!line.endsWith('not reached')) t.diagnostic(line);
  if (failure) assert.fail(failure);
  assert.equal(exit, 0);
  for (const id of ['16', '17', point, '23', '30', '31', '32', '33', '34', '35']) {
    assert.match(stops[Number(id) - 1], new RegExp('^' + id + ' .*: passed$'));
  }
  if (mode === 'counterparty') assert.equal(stops[21], '22 buyer decides: passed');
  else {
    assert.equal(stops[35], '36 saved payment, step not recorded: passed');
    assert.deepEqual(history.executions, Array.from({ length: 8 }, (_, i) => 120248 + i * 2));
    assert.equal(history.head, 120263);
  }
}
