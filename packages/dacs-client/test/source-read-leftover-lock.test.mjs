// The lock that orders the source's reads, left behind by a process of another boot: the next read takes it over by itself. The lock of any
// other holder, and every wallet lock, stays as it is. The real transport and durable journal run against a scripted TEST node; the lock
// rows are written into the journal file. No network, chain or funds.
import './helpers/transport-boundary.mjs'; // first: it installs the purchase-admission hook before any source module loads
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
const { OS_IDENTITY, formatHolderInstance } = await import('../src/wallet/holder-incarnation.mjs');
const { sourceReadWorld } = await import('./helpers/source-read-world.mjs');

const OTHER_BOOT = { ns: '4026531836', boot: '99999999-2222-3333-4444-555555555555', start: '5000' };
const PID = 4242, LEASE = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', NODE_INFO = { method: 'nodeCall', params: [{ message: 'getNetworkInfo', data: {} }] };
const reads = {
  readRpc: w => w.transport.readRpc('/', NODE_INFO),
  observeBinding: w => w.transport.observeBinding(),
  observePassiveTransfer: w => w.transport.chainReader().observePassiveTransfer('a'.repeat(64), { allowUnretained: true }),
};
const outcome = promise => promise.then(() => 'read', error => error.code ?? error.message);

// Leaves a lock row for `key` in the journal file, held by a process that has `namespace`.
function leave(w, key, namespace) {
  const db = new DatabaseSync(w.path), instance = formatHolderInstance(randomBytes(16).toString('hex'), { pid: PID, process: LEASE, namespace });
  try {
    const fence = Number(db.prepare("SELECT value FROM meta WHERE key = 'fence'").get().value) + 1;
    db.prepare('INSERT INTO locks (key, token, instance, pid, fence, acquired_at) VALUES (?, ?, ?, ?, ?, ?)').run(key, randomBytes(16).toString('hex'), instance, PID, fence, new Date().toISOString());
    db.prepare("UPDATE meta SET value = ? WHERE key = 'fence'").run(String(fence));
  } finally { db.close(); }
}
const holders = w => w.journal.inspectLocks().map(({ key, holder }) => [key, holder]);

for (const [name, read] of Object.entries(reads)) {
  test(`${name} goes on after a read lock that a process of another boot left`, async t => {
    const clean = await outcome(read(sourceReadWorld(t))), w = sourceReadWorld(t);
    leave(w, w.lockKey, OTHER_BOOT);
    assert.deepEqual(holders(w), [[w.lockKey, 'other-boot']]);
    assert.equal(await outcome(read(w)), clean);
    assert.deepEqual(holders(w), []);
  });
}

test('a wallet lock that a process of another boot left stays as it is, also while a read takes over the read lock', async t => {
  const w = sourceReadWorld(t), lane = 'devnet/native-wallet/TEST', reservation = 'devnet/signer-reservation/TEST', other = `${w.lockKey}-other`;
  for (const key of [lane, reservation, other, w.lockKey]) leave(w, key, OTHER_BOOT);
  await reads.readRpc(w);
  assert.deepEqual(holders(w), [[lane, 'other-boot'], [reservation, 'other-boot'], [other, 'other-boot']]);
  await assert.rejects(w.journal.withWalletLock(lane, () => {}), { code: 'journal-busy' });
});

test('a read lock whose holder is not of another boot stays held, and the read answers journal-busy', async t => {
  for (const namespace of [null, { ...OS_IDENTITY.self, ns: '1' }]) {
    const w = sourceReadWorld(t);
    leave(w, w.lockKey, namespace);
    assert.equal(await outcome(reads.readRpc(w)), 'journal-busy');
    assert.deepEqual(holders(w), [[w.lockKey, 'no-identity']]);
  }
});

test('two reads that meet the same leftover lock both go on', async t => {
  const w = sourceReadWorld(t);
  leave(w, w.lockKey, OTHER_BOOT);
  assert.deepEqual(await Promise.all([outcome(reads.readRpc(w)), outcome(reads.observeBinding(w))]), ['read', 'read']);
  assert.deepEqual(holders(w), []);
});
