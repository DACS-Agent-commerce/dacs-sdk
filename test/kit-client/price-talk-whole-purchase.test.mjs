import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PASSPHRASE } from '../../packages/dacs-client/test/helpers/keystore-world.mjs';
import test from 'node:test';
import { groups, judgeRows, kills, pairs, sides } from './price-talk-stops.mjs';

const walkLimitMs = 60 * 60_000;

async function run(t, installation, plan) {
  const directory = mkdtempSync(join(tmpdir(), 'purchase-fd-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'fixture');
  writeFileSync(path, PASSPHRASE, { mode: 0o600 });
  const fd = openSync(path, 'r');
  let child;
  try {
    child = fork(new URL('./price-talk-whole-purchase.mjs', import.meta.url), [installation, ...(plan ? ['whole', JSON.stringify(plan)] : [])], {
      // Both programs share this process. The second flag only makes Node's own bookkeeping of async calls cheaper.
      execArgv: [...process.execArgv, '--experimental-transform-types', '--experimental-async-context-frame'],
      stdio: ['ignore', 'inherit', 'inherit', fd, 'ipc'],
    });
  } finally { closeSync(fd); }
  let refusal, finished = false, last = 'start';
  child.on('message', message => {
    const { passed, seconds, failed, closing, detail } = message;
    if (message.finished) finished = message.finished === plan?.name;
    else if (closing) last = 'closing after ' + closing;
    else if (detail) t.diagnostic(detail);
    else if (failed) refusal ??= failed;
    else if (passed) t.diagnostic(`passed ${last = passed} at ${seconds} s`);
  });
  const timer = setTimeout(() => {
    refusal ??= 'stopped after 60 minutes, last ' + last;
    child.kill('SIGKILL');
  }, walkLimitMs);
  const [exit] = await once(child, 'close');
  clearTimeout(timer);
  return { exit, refusal, finished };
}

// One walk is one world and one purchase, from the search to the free wallet. Returns why it is red, or undefined.
async function walk(t, plan) {
  const { exit, refusal, finished } = await run(t, 'installed', plan);
  if (refusal || exit !== 0 || !finished) return refusal ?? 'ended early with exit ' + exit;
}

test('range publication without an installed relay is refused', async t => {
  const { exit, refusal } = await run(t, 'shipped');
  assert.equal(exit, 1);
  assert.match(refusal, /^seller start seller_config_invalid packages\/dacs-seller\/src\/cli\/config.mjs:\d+$/);
  t.diagnostic(refusal);
});

test('seller accepts only the configured relay pin in the simulated installation', async t => {
  const { exit, refusal } = await run(t, 'config');
  if (refusal) assert.fail(refusal);
  assert.equal(exit, 0);
});

test('price talk through the testnet buyer and delegated seller', async t => {
  const refusal = await walk(t, { name: 'plain' });
  if (refusal) assert.fail(refusal);
});

for (const name of pairs) {
  test('price talk: ' + name, async t => {
    const refusal = await walk(t, { name });
    if (refusal) assert.fail(refusal);
  });
}

for (const [side, rows] of kills) {
  test(`price talk: the ${side} is killed at ${rows[0]}${rows.length > 1 ? ' and later' : ''}`, async t => {
    const results = await judgeRows(rows, part => walk(t, { name: side, killed: part }));
    for (const [row, refusal] of results) {
      await t.test(side + ' killed / ' + row, () => { if (refusal) assert.fail(refusal); });
    }
  });
}

for (const side of sides) {
  for (const [index, rows] of groups.entries()) {
    test(`price talk: the ${side} closes and starts again, part ${index + 1}`, async t => {
      const results = await judgeRows(rows, part => walk(t, { name: side, rows: part, rounds: rows.includes('seller answer') }));
      for (const [row, refusal] of results) {
        await t.test(side + ' / ' + row, () => { if (refusal) assert.fail(refusal); });
      }
    });
  }
}
