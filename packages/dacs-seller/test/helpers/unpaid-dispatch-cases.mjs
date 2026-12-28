import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDurableWalletJournal } from '../../../dacs-client/src/wallet/durable-journal.mjs';
import { createEffectHistoryReader, nativeWalletLaneKey } from '../../../dacs-client/src/wallet/effect-history.mjs';
import { classifyDispatchHistory, keepsUnsentNumber } from '../../../dacs-client/src/wallet/native-dispatch-history.mjs';
import { saveObservedHistory } from '../../src/devnet-demo/unpaid-dispatch-store.mjs';

const lane = nativeWalletLaneKey({ network: 'test', chainIdentity: 'a'.repeat(64) }, '0x' + 'b'.repeat(64));
const sha = value => createHash('sha256').update(value).digest('hex');
const describe = (key, value) => value.operationId;
const historySize = journal => journal.usage(describe).rows.filter(row => row.history).length;

async function fixture(t, { recovery = false, unknown = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'seller history '));
  const open = (file, mode) => openDurableWalletJournal({ path: join(directory, file), mode });
  const source = open('transport', 'create'), artifacts = open('artifacts', 'create'), reader = open('transport', 'open');
  t.after(() => {
    reader.close();
    artifacts.close();
    source.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const writes = [], keys = [];
  for (const nonce of [1, 2, 3]) {
    const key = 'demo/artifact/' + sha(String(nonce));
    const content = { nonce, reference_block: 50 + nonce, from: '0x' + 'b'.repeat(64) };
    const tx = { hash: sha(JSON.stringify(content)), content }, bytes = Buffer.from(JSON.stringify(tx)), artifactHash = sha(bytes);
    writes.push({ key, tx, blockNumber: 75 });
    const operation = { lane, operationId: key, artifactHash, pinVersion: 'test', kind: 'create', debitOs: '0', paidWrite: true };
    const passes = [['p1', 'confirm'], ['p2', 'dispatch']];
    if (recovery) passes.push(['p3', 'recovery-confirm'], ['p4', 'recovery-dispatch']);
    for (const [passId, stage] of passes) {
      const end = unknown && nonce === 2 && stage === 'dispatch' ? 'dispatch-unknown' : stage + '-acknowledged';
      for (const state of ['signed', stage + '-started', end]) {
        const name = `eb/${encodeURIComponent(lane)}/${artifactHash}/${passId}/${state}`;
        const value = { ...operation, passId, state };
        if (state === 'signed') value.bytes = bytes.toString('base64');
        if (state === 'confirm-acknowledged') {
          value.confirmation = { result: 200, response: { data: { valid: true, transaction: tx } } };
          value.gasOperation = null;
        }
        await source.put(name, value);
        keys.push(name);
      }
    }
    await source.put('devnet/native-transfer/' + tx.hash, { stage: 'observed', signedTransaction: tx });
  }
  const key = writes.at(-1).key;
  await artifacts.put(key, { stage: 'verified' });
  const underCommitment = (current = () => true) => artifacts.withWalletLock(key, () =>
    saveObservedHistory({ source, lane, artifacts, key, current }, () => writes));
  const save = current => source.withWalletLock(lane, () => underCommitment(current));
  return { source, reader, keys, writes, save, open, underCommitment };
}

test('only the holder of the wallet lane can shorten the history', async t => {
  const { reader, underCommitment } = await fixture(t), before = await reader.entries();
  await reader.withWalletLock(lane, () => assert.rejects(underCommitment(), /could not be matched/));
  assert.deepEqual(await reader.entries(), before);
});

test('an unknown dispatch keeps all three writes in full', async t => {
  const { reader, save } = await fixture(t, { unknown: true }), before = await reader.entries();
  assert.equal(await save(), false);
  assert.deepEqual(await reader.entries(), before);
});

test('complete recovery passes keep the original signature and observed outcome', async t => {
  const { reader, save } = await fixture(t, { recovery: true });
  assert.equal(historySize(reader), 36);
  assert.equal(await save(), true);
  assert.equal(historySize(reader), 6);
});

test('a lock on the observed record keeps every pass until the next review', async t => {
  const { reader, keys, save } = await fixture(t), before = await reader.entries();
  await reader.withWalletLock(keys[0].replace(/signed$/, 'observed'), () => assert.rejects(save(), /could not be matched/));
  assert.deepEqual(await reader.entries(), before);
  assert.equal(await save(), true);
});

test('the first signature and observed outcome stay readable on another handle and after reopening', async t => {
  const { source, reader, save, writes, open } = await fixture(t);
  const before = await reader.entries();
  assert.equal(historySize(reader), 18);
  assert.equal(await save(), true);
  assert.equal(historySize(reader), 6);
  assert.equal(await save(), false);
  await source.put('after', { written: true });
  const reopened = open('transport', 'open');
  try {
    const expected = [];
    for (const [key, value] of before) {
      if (!key.startsWith('eb/')) expected.push([key, value]);
      if (!key.endsWith('/p1/signed')) continue;
      expected.push([key, value], [key.replace(/signed$/, 'observed'), observed(value)]);
    }
    assert.deepEqual(await reopened.entries(), [...expected, ['after', { written: true }]]);
    const history = createEffectHistoryReader(reopened);
    for (const { key } of writes) {
      const records = await history.readOperation({ lane, operationId: key });
      assert.equal(classifyDispatchHistory(records).status, 'earlier-possible');
    }
    assert.equal(await keepsUnsentNumber({ journal: reopened, lane, readNonce: assert.fail }), false);
  } finally { reopened.close(); }

  function observed({ bytes, ...operation }) {
    const { hash, content } = JSON.parse(Buffer.from(bytes, 'base64'));
    return { ...operation, state: 'observed', audit: { hash, nonce: content.nonce, referenceBlock: content.reference_block, blockNumber: 75, outcome: 'included' } };
  }
});

test('a withdrawn proof or a competing lock leaves every pass in place', async t => {
  const { reader, keys, save } = await fixture(t), before = await reader.entries();
  assert.equal(await save(() => false), false);
  assert.deepEqual(await reader.entries(), before);
  await reader.withWalletLock(keys.at(-1), () => assert.rejects(save(), /could not be matched/));
  assert.deepEqual(await reader.entries(), before);
});

test('a changed confirmation or an unreadable signature keeps all the history', async t => {
  const { reader, keys, save } = await fixture(t);
  await reader.put(keys[2], { ...await reader.get(keys[2]), confirmation: null });
  const before = await reader.entries();
  assert.equal(await save(), false);
  assert.deepEqual(await reader.entries(), before);
  const db = new DatabaseSync(reader.path);
  try {
    db.prepare("UPDATE records SET digest = 'unreadable' WHERE key = ?").run(keys[0]);
    await assert.rejects(save(), { code: 'journal-integrity' });
    assert.equal(db.prepare('SELECT count(*) AS n FROM records').get().n, before.length);
  } finally { db.close(); }
});
