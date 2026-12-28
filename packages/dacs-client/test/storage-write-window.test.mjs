// The search for a retry of the same bytes uses the full window on every build.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withRigRecovery } from '@kynesyslabs/dacs/rig';
import { buildProfile, TWO_BLOCK_BUILD } from '../../../test/rig/build-profile.mjs';
import { storageWriteAbsent } from '../src/devnet-demo/storage-write-recovery.mjs';
import { withSourceReadLock } from '../src/wallet/read-queue.mjs';

const R = 41;
const searched = (through) => [{ result: 404, response: { state: 'unknown', checkedThroughBlock: through }, extra: { reason: 'not_found' }, require_reply: false },
  { result: 404, response: null, extra: { reason: 'not_found', checkedThroughBlock: through }, require_reply: false }];
// The first search height that permits a retry, measured from R.
const firstEnough = () => Array.from({ length: 20 }, (_, index) => index).find((after) => storageWriteAbsent(...searched(R + after), R));

test('a signed record of the legacy build allows a retry of the same bytes after a search through R+11', async (t) => {
  const run = await buildProfile(t, { commit: TWO_BLOCK_BUILD });
  await run(() => {
    assert.equal(firstEnough(), 11);
    for (const through of [R + 2, R + 10, R + 11, R + 12, Number.MAX_SAFE_INTEGER]) {
      assert.equal(storageWriteAbsent(...searched(through), R), through >= R + 11);
    }
    assert.equal(storageWriteAbsent({ result: 200, response: { state: 'unknown' }, extra: null },
      { result: 400, response: 'error', extra: null, require_reply: false }, R), true);
  });
});

test('a signed record of any other build asks for a search through R+11', async (t) => {
  const run = await buildProfile(t);
  await run(() => {
    assert.equal(firstEnough(), 11);
    for (const through of [R + 11, R + 12]) assert.equal(storageWriteAbsent(...searched(through), R), true);
  });
});

test('without a signed record the search goes through R+11', () => {
  assert.equal(firstEnough(), 11);
});

test('a record of a changed build, and a record selected for reading only, ask for the longer search', async (t) => {
  const changed = await buildProfile(t, { commit: TWO_BLOCK_BUILD, dirty: true });
  assert.equal(await changed(firstEnough), 11);
  const known = await buildProfile(t, { commit: TWO_BLOCK_BUILD });
  assert.equal(await known(firstEnough, withRigRecovery), 11);
});

test('both searches cover the higher reference and a numbered reply needs the kept confirmation', () => {
  for (const [confirmed, signed] of [[R, R + 3], [R + 3, R]]) {
    const [status, body] = searched(R + 14);
    assert.equal(storageWriteAbsent(status, body, confirmed, signed), true);
    assert.equal(storageWriteAbsent(searched(R + 13)[0], body, confirmed, signed), false);
    assert.equal(storageWriteAbsent(status, searched(R + 13)[1], confirmed, signed), false);
  }
  assert.equal(storageWriteAbsent(...searched(R + 11), null, R), false);
  assert.equal(storageWriteAbsent(...searched(Number.MAX_SAFE_INTEGER), R, Number.MAX_SAFE_INTEGER), false);
});

test('a passive recovery read takes the connection without touching journal locks', async t => {
  const run = await buildProfile(t);
  const calls = [];
  const journal = { inspectLocks() { calls.push('inspect'); return []; } };
  const acquire = (key, work) => { calls.push(key); return work(); };
  const read = () => withSourceReadLock(journal, 'test', acquire, () => calls.push('read'));
  await run(read, withRigRecovery);
  assert.deepEqual(calls, ['read']);
  await run(read);
  assert.deepEqual(calls.slice(1), ['inspect', 'devnet/source-read/test', 'read']);
});
