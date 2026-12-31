import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquirePaymentGuard, formatTokenWindowElapsedMessage } from '../../scripts/testnet-buy/resume.mjs';

const script = name => readFile(new URL('../../scripts/' + name, import.meta.url), 'utf8');

test('the shard notes distinguish the guard estimate from the observed local times', async () => {
  const source = await script('ci-shards.mjs');
  const notes = source.slice(source.indexOf('"testnet-buy-buyer.test.mjs"'), source.indexOf('"testnet-buy-guard.test.mjs"'));
  assert.match(notes, /guard.*estimate/is);
});

test('the result record describes expiry of passive reads without ruling out paid recovery', async () => {
  const guidance = formatTokenWindowElapsedMessage({ status: 'payment_handoff' });
  assert.match(guidance, /Run buy.*same --state-dir/);
  assert.doesNotMatch(formatTokenWindowElapsedMessage({ status: 'approved' }), /Run buy/);
  assert.doesNotMatch(await script('testnet-buy/result-record.mjs'), /can no longer read the purchase/);
});

test('active and passive reads both import the token lifetime from windows.mjs', async () => {
  for (const file of ['buyer', 'steps']) {
    const source = await script('testnet-buy/' + file + '.mjs');
    assert.match(source, /import\s*\{[^}]*\bTOKEN_WINDOW_MS\b[^}]*\}\s*from ['"]\.\/windows\.mjs['"]/);
  }
});

test('a missing keystore parent is reported before creating a guard or exposing the path', async t => {
  const root = await mkdtemp(join(tmpdir(), 'buy-preflight-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const intent = { terms: { buyer: { wallet: '0x' + 'a'.repeat(64) } } };
  await assert.rejects(acquirePaymentGuard({
    stateDir: join(root, 'state'), keystore: join(root, 'missing-private-dir', 'missing'), intent,
  }), error => {
    assert.equal(error.code, 'keystore_dir_invalid');
    assert.doesNotMatch(error.message, /missing-private-dir|ENOENT/);
    return true;
  });
  assert.deepEqual(await readdir(root), []);
});
