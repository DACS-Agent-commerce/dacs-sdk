import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// node:sqlite is not in every supported Node.
const sqlite = await import('node:sqlite').catch(() => null);
const skip = sqlite ? false : 'this Node has no node:sqlite';
const { createSellerDurableState } = sqlite ? await import('../src/dacs/seller-durable-state.mjs') : {};
const JOB = '01J8N4YV7YVYQ4DB7M8T4C7W0A';

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-client-seller-state-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const claim = `did:demos:agent:${publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex')}`;
  return { path: join(dir, 'seller-state.sqlite'), config: { dir, signer: { claim, sign: bytes => sign(null, bytes, privateKey) }, listingPin: { contentHash: 'a'.repeat(64) } } };
}

test('a state file that is not SQLite is corrupt, keeps the cause and leaves no open connection', { skip }, async t => {
  const { path, config } = fixture(t), { close } = sqlite.DatabaseSync.prototype;
  let closed = 0;
  writeFileSync(path, 'TEST not a database '.repeat(100), { mode: 0o600 });
  sqlite.DatabaseSync.prototype.close = function () { closed += 1; return close.call(this); };
  try {
    await assert.rejects(createSellerDurableState(config), error => error.code === 'seller_state_corrupt' && error.cause?.errcode === 26);
  } finally { sqlite.DatabaseSync.prototype.close = close; }
  assert.equal(closed, 1);
});

test('a failure SQLite rolls back itself keeps its own error, and the store stays usable', { skip }, async t => {
  const { path, config } = fixture(t), store = await createSellerDurableState(config), other = new sqlite.DatabaseSync(path);
  t.after(() => { other.close(); store.close(); });
  other.exec("CREATE TRIGGER TEST_rollback BEFORE INSERT ON seller_jobs BEGIN SELECT RAISE(ROLLBACK, 'TEST rolled back by SQLite'); END");
  const save = () => store.withJob(JOB, () => store.saveSession({ jobId: JOB, TEST: 'saved' }));
  await assert.rejects(save(), /TEST rolled back by SQLite/);
  other.exec('DROP TRIGGER TEST_rollback');
  await save();
  assert.equal(store.loadSession(JOB).TEST, 'saved');
});
