import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { privateDataDirectory } from './helpers/seller-node-wallet-world.mjs';

const { createResumeProofLedger } = await import('../src/dacs/resume-proof-ledger.mjs');
const { DEFAULT_HISTORY_IO } = await import('../src/dacs/effect-history.mjs');

const KEY = 'a'.repeat(64), OTHER = 'b'.repeat(64);
const T = 1_780_000_000_000, EXPIRES = T + 30_000;

test('the proof ledger answers false for an existing claim even with identical contents, keeps a consumed proof across restart and past its expiry, and refuses a malformed key', async (t) => {
  const dataDirectory = privateDataDirectory(t);
  const ledger = createResumeProofLedger({ dataDirectory });
  await ledger.init();
  assert.deepEqual(readdirSync(join(dataDirectory, 'resume-proofs')), [], 'init makes the empty directory');
  assert.equal(await ledger.claim(KEY, EXPIRES, T), true, 'a new proof is claimed');
  assert.equal(await ledger.claim(KEY, EXPIRES, T), false, 'the same claim with identical contents is refused');
  assert.deepEqual(JSON.parse(readFileSync(join(dataDirectory, 'resume-proofs', KEY), 'utf8')), { key: KEY, expiresAt: EXPIRES, claimedAt: T });

  const restarted = createResumeProofLedger({ dataDirectory });
  await restarted.init();
  assert.equal(await restarted.claim(KEY, EXPIRES, T + 1), false, 'a new process keeps the consumed proof');
  assert.equal(await restarted.claim(KEY, EXPIRES + 3_600_000, EXPIRES + 3_600_000 - 1), false, 'past its expiry the proof stays consumed');
  assert.equal(await restarted.claim(OTHER, EXPIRES, T), true, 'another proof is still claimable');

  for (const key of ['A'.repeat(64), 'a'.repeat(63), `${'a'.repeat(63)}g`, '../escape', 7, null]) {
    await assert.rejects(restarted.claim(key, EXPIRES, T), TypeError, `${String(key)} is refused`);
  }
  assert.deepEqual(readdirSync(join(dataDirectory, 'resume-proofs')).sort(), [KEY, OTHER], 'nothing was ever removed and no malformed key was written');

  // A claim whose file was linked but whose directory sync then failed stays consumed: the claim syncs the directory once before
  // the link (initHistory) and once after it (the publish), and the second one fails.
  let directorySyncs = 0;
  const failingSync = { ...DEFAULT_HISTORY_IO, sync: { ...DEFAULT_HISTORY_IO.sync, directory: async (path) => {
    if (path.endsWith('resume-proofs') && ++directorySyncs === 2) throw Object.assign(new Error('TEST sync failed'), { code: 'EIO' });
    return DEFAULT_HISTORY_IO.sync.directory(path);
  } } };
  const third = 'c'.repeat(64);
  await assert.rejects(createResumeProofLedger({ dataDirectory, io: failingSync }).claim(third, EXPIRES, T), /TEST sync failed/, 'a failed directory sync after the link rejects the claim');
  assert.equal(await createResumeProofLedger({ dataDirectory }).claim(third, EXPIRES, T), false, 'the linked file stays: the proof is consumed');
});
