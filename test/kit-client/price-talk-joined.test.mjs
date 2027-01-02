// The joined price talk: the real buyer and seller programs over the local relay stand-in, up to the point where an
// Agreement would be signed. price-talk-whole-purchase.test.mjs holds the way on into the ordinary purchase.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PASSPHRASE } from '../../packages/dacs-client/test/helpers/keystore-world.mjs';

async function run(t, variant) {
  const directory = mkdtempSync(join(tmpdir(), 'price-talk-fd-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'fixture');
  writeFileSync(path, PASSPHRASE, { mode: 0o600 });
  const fd = openSync(path, 'r');
  let child, refusal;
  try {
    child = fork(new URL('./price-talk-whole-purchase.mjs', import.meta.url), ['installed', variant], {
      execArgv: [...process.execArgv, '--experimental-transform-types'], stdio: ['ignore', 'inherit', 'inherit', fd, 'ipc'],
    });
  } finally { closeSync(fd); }
  child.on('message', ({ passed, failed }) => {
    if (failed) refusal = failed;
    else t.diagnostic(`passed ${passed}`);
  });
  const [exit] = await once(child, 'close');
  if (refusal) assert.fail(refusal);
  assert.equal(exit, 0);
}

test('offer, counter-offer and acceptance lead both sides to the same Agreement text', t => run(t, 'joined'));
test('a buyer killed with its acceptance signed and unsent sends that same acceptance after the restart', t => run(t, 'buyer-killed'));
test('a seller killed with its acceptance signed and unsent sends that same acceptance after the restart', t => run(t, 'seller-killed'));
test('a talk without a deal signs nothing after its end and frees its place for the same buyer, also over a restart', t => run(t, 'no-deal'));
