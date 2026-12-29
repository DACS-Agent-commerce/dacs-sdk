import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDurableWalletJournal } from '../../packages/dacs-client/src/wallet/durable-journal.mjs';
import { privateModule } from '../../packages/dacs-seller/test/helpers/private-module.mjs';

const wallet = new URL('../../packages/dacs-client/src/wallet/', import.meta.url);
const { sendCommitment } = await privateModule(new URL('devnet-native-transport.mjs', wallet), ['sendCommitment']);
const hash = 'a'.repeat(64);

function tryMark(path) {
  const script = `
    import { openDurableWalletJournal } from ${JSON.stringify(new URL('durable-journal.mjs', wallet).href)};
    const journal = openDurableWalletJournal({ path: process.argv[1], mode: 'open', lockTimeoutMs: 0 });
    try {
      await journal.withWalletLock('devnet/commitment-send/${hash}', () => journal.put('mark', { hash: '${hash}' }));
    } catch (error) {
      if (error.code !== 'journal-busy') throw error;
    } finally { journal.close(); }`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, path], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
}

test('a second process waits to mark a commitment until a timed-out send settles', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'commitment-send-'));
  const path = join(directory, 'journal.sqlite');
  const journal = openDurableWalletJournal({ path, mode: 'create' });
  t.after(() => { journal.close(); rmSync(directory, { recursive: true, force: true }); });
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  try {
    await assert.rejects(sendCommitment(journal, hash, () => pending, async send => {
      send();
      throw new Error('TEST timeout');
    }), /TEST timeout/);
    tryMark(path);
    assert.equal(await journal.get('mark'), undefined);
  } finally {
    finish();
    await journal.withWalletLock(`devnet/commitment-send/${hash}`, () => {});
  }
  tryMark(path);
  assert.deepEqual(await journal.get('mark'), { hash });
});
