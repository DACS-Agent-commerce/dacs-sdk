// The buyer's permission between the acceptance and the commitment, with the real buyer and seller programs.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PASSPHRASE } from '../../packages/dacs-client/test/helpers/keystore-world.mjs';

test('the permission lasts past the last start, for the adopted purchase and after Go on, and ends with the session', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'price-talk-fd-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'fixture');
  writeFileSync(path, PASSPHRASE, { mode: 0o600 });
  const fd = openSync(path, 'r'), passed = [];
  let child, refusal;
  try {
    child = fork(new URL('./price-talk-whole-purchase.mjs', import.meta.url), ['installed', 'permission'], {
      execArgv: [...process.execArgv, '--experimental-transform-types'], stdio: ['ignore', 'inherit', 'inherit', fd, 'ipc'],
    });
  } finally { closeSync(fd); }
  child.on('message', message => {
    if (message.failed) refusal = message.failed;
    else if (message.passed) { passed.push(message.passed); t.diagnostic(`passed ${message.passed}`); }
  });
  const [exit] = await once(child, 'close');
  if (refusal) assert.fail(refusal);
  assert.equal(exit, 0);
  assert.deepEqual(passed.slice(-4), ['permission past the last start time', 'permission for the adopted purchase',
    'Go on after a restart', 'permission ends with the session']);
});
