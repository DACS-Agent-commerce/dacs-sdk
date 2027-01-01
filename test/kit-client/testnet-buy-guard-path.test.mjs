import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { acquirePaymentGuard } from '../../scripts/testnet-buy/resume.mjs';

test('a missing keystore directory is refused before creating either purchase lock', async t => {
  const parent = await mkdtemp(join(tmpdir(), 'guard-path-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  await assert.rejects(acquirePaymentGuard({
    stateDir: join(parent, 'state'),
    keystore: join(parent, 'missing', 'unused'),
    intent: { terms: { buyer: { wallet: '0x' + 'ab'.repeat(32) } } },
  }), error => {
    assert.equal(error.code, 'keystore_dir_invalid');
    assert.equal(error.message, 'the keystore directory could not be resolved');
    assert.equal(error.cause.code, 'ENOENT');
    return true;
  });
  assert.deepEqual(await readdir(parent), []);
});
