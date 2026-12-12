import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DURABLE_SYNC, syncDirectory, syncFile } from '../src/devnet-demo/durable-file.mjs';

// The Linux kernel refuses fsync on a character device (EINVAL), whose error text does not name the path.
// Other platforms (macOS among them) may let that sync succeed, so the cases that rely on it run on Linux only.
const UNSYNCABLE_PATH = '/dev/null';
const UNSYNCABLE_SKIP = process.platform !== 'linux' && 'fsync on /dev/null is refused with EINVAL only on Linux';

for (const [name, sync] of [['syncFile', syncFile], ['syncDirectory', syncDirectory]]) {
  test(`${name} names the path and keeps the original error as cause when the sync fails`, { skip: UNSYNCABLE_SKIP }, async () => {
    const error = await sync(UNSYNCABLE_PATH).then(() => assert.fail('the sync was expected to fail'), (caught) => caught);
    assert.ok(error.message.includes(UNSYNCABLE_PATH), error.message);
    assert.equal(error.cause?.code, 'EINVAL');
    assert.equal(error.code, 'EINVAL');
  });

  test(`${name} names the path and keeps the original error as cause when the path cannot be opened`, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'durable-file-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const missing = join(directory, 'missing');
    const error = await sync(missing).then(() => assert.fail('the sync was expected to fail'), (caught) => caught);
    assert.ok(error.message.includes(missing), error.message);
    assert.equal(error.cause?.code, 'ENOENT');
    assert.equal(error.code, 'ENOENT');
  });
}

test('DURABLE_SYNC.file names the path and keeps the original error as cause when the handle sync fails', async () => {
  const original = Object.assign(new Error('input/output error'), { code: 'EIO' });
  const handle = {
    sync: async () => {
      throw original;
    },
  };
  const path = join(tmpdir(), 'durable-file-handle');
  const error = await DURABLE_SYNC.file(handle, path).then(() => assert.fail('the sync was expected to fail'), (caught) => caught);
  assert.ok(error.message.includes(path), error.message);
  assert.equal(error.cause, original);
  assert.equal(error.code, 'EIO');
});

test('DURABLE_SYNC.file syncs a file written through a handle', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'durable-file-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'file');
  const handle = await open(path, 'wx');
  try {
    await handle.writeFile('text');
    await DURABLE_SYNC.file(handle, path);
  } finally {
    await handle.close();
  }
});
