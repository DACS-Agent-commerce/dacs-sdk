// The public keyless effect source constructor: its refusals, the durable history it builds over a reopened journal,
// one connection owner serving two buyers, and the keyless boundary taking a pair only with the binding it was built for.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keylessWorld, createKeylessEffectBoundary, createKeylessEffectSources } from './helpers/keyless-boundary-world.mjs';
import { code } from './helpers/wire-client-fixture.mjs';
// Loaded after the fixtures, which install the admission double.
const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
const { createNodeTransportOwner } = await import('@kynesyslabs/dacs-client/node-wallet');
const { createEffectHistory } = await import('../src/wallet/effect-history.mjs');
const { createEffectFence } = await import('../src/wallet/effect-fence.mjs');
const { OperationError } = await import('../src/client-errors.mjs');

const isRefusal = (expected) => (error) => error instanceof OperationError && error.code === expected;
const historyRecord = (lane) => ({ lane, artifactHash: 'a'.repeat(64), passId: 'TEST-pass', state: 'signed', operationId: 'TEST-operation' });
const flush = () => new Promise((resolve) => setImmediate(resolve));

function journalPath(t) {
  const directory = mkdtempSync(join(tmpdir(), 'keyless-sources-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, 'journal.sqlite');
}
function openJournal(t, path = journalPath(t), options = { mode: 'create' }) {
  const journal = openDurableWalletJournal({ path, ...options });
  t.after(() => journal.close());
  return journal;
}
// The one connection owner of a process; it never reaches the network in these tests.
function connectionOwner(t) {
  const owner = createNodeTransportOwner({ endpoint: 'https://rpc.example.invalid/', transportAuthority: 'vector-authority', fetchImpl: () => { throw new Error('TEST-no-network'); } });
  t.after(() => owner.close());
  return owner;
}
const sourcesFor = (binding, journal, owner) => createKeylessEffectSources({ binding, journal, acquire: owner.acquireConnectionFence, currentLocal: owner.currentLocal });

test('the source constructor returns its own binding, and a history built over the reopened journal reads back the record it appended', async (t) => {
  const path = journalPath(t), owner = connectionOwner(t), buyerA = { buyer: 'TEST-a' }, buyerB = { buyer: 'TEST-b' };
  const first = openDurableWalletJournal({ path, mode: 'create' });
  const sources = sourcesFor(buyerA, first, owner);
  assert.equal(sources.binding, buyerA);
  assert.deepEqual(Object.keys(sources), ['binding', 'history', 'fence']);
  assert.ok(Object.isFrozen(sources));
  assert.deepEqual(await sources.history.append(historyRecord('TEST-lane-a')), { status: 'appended' });
  first.close();
  assert.throws(() => openDurableWalletJournal({ path: `${path}-absent`, mode: 'open' }));
  assert.throws(() => openDurableWalletJournal({ path, mode: 'open', expectedJournalId: 'TEST-other-journal' }));
  const reopened = openJournal(t, path, { mode: 'open', expectedJournalId: first.journalId });
  const again = sourcesFor(buyerA, reopened, owner), other = sourcesFor(buyerB, reopened, owner);
  assert.notEqual(again.history, sources.history);
  const read = await again.history.readOperation({ lane: 'TEST-lane-a', operationId: 'TEST-operation' });
  assert.deepEqual(read.map(({ seq, ...record }) => record), [historyRecord('TEST-lane-a')]);
  // The same reopened journal holds another buyer's lane beside it.
  await other.history.append(historyRecord('TEST-lane-b'));
  assert.equal((await other.history.readLane({ lane: 'TEST-lane-b' })).length, 1);
  assert.equal((await again.history.readLane({ lane: 'TEST-lane-a' })).length, 1);
});

test('each malformed source option refuses keyless_sources_invalid synchronously and builds nothing', (t) => {
  const journal = openJournal(t), binding = { buyer: 'TEST-a' };
  let acquisitions = 0, getterReads = 0;
  const valid = () => ({ binding, journal, acquire: async () => { acquisitions++; return { release() {} }; }, currentLocal: () => ({ TEST: 'local' }) });
  const without = (name) => { const options = valid(); delete options[name]; return options; };
  const cases = [
    undefined, null, 'TEST-options', Object.assign(Object.create({ inherited: true }), valid()),
    { ...valid(), [Symbol('TEST')]: true }, { ...valid(), extra: true },
    Object.defineProperty(valid(), 'binding', { enumerable: true, get: () => { getterReads++; return binding; } }),
    ...['binding', 'journal', 'acquire', 'currentLocal'].map(without),
    ...[null, 'TEST-binding', []].map((value) => ({ ...valid(), binding: value })),
    { ...valid(), acquire: 'TEST-acquire' }, { ...valid(), currentLocal: {} },
    // A copy of a real handle has every method name and is still not a journal openDurableWalletJournal returned.
    ...[undefined, {}, { ...journal }].map((value) => ({ ...valid(), journal: value })),
  ];
  for (const options of cases) assert.throws(() => createKeylessEffectSources(options), isRefusal('keyless_sources_invalid'));
  assert.deepEqual([acquisitions, getterReads], [0, 0]);
});

test('the keyless boundary refuses keyless_source_foreign for a caller-made history or fence, or a pair built for another binding, with no signature or byte', async (t) => {
  const k = await keylessWorld(t), other = structuredClone(k.w.binding);
  const otherSources = createKeylessEffectSources({ binding: other, journal: k.journal, acquire: async () => ({ release() {} }), currentLocal: k.w.admission.currentLocal });
  const ownMade = { history: createEffectHistory({ journal: k.journal }), fence: createEffectFence({ acquire: async () => ({ release() {} }), currentLocal: () => 'TEST-digest' }) };
  const cases = {
    'its own pair with another binding': { binding: other },
    'another buyer\'s pair with its binding': { history: otherSources.history, fence: otherSources.fence },
    'its history with another buyer\'s fence': { fence: otherSources.fence },
    'another buyer\'s history with its fence': { history: otherSources.history },
    'a caller-made history': { history: ownMade.history },
    'a caller-made fence': { fence: ownMade.fence },
  };
  for (const [label, patch] of Object.entries(cases)) assert.throws(() => createKeylessEffectBoundary(k.options(patch)), isRefusal('keyless_source_foreign'), label);
  assert.deepEqual([k.signatures, k.bytes, k.stopCalls], [0, 0, 0]);
  // Each pair works with the binding it was built for.
  assert.equal(typeof createKeylessEffectBoundary(k.options({ binding: other, history: otherSources.history, fence: otherSources.fence })).signerFor, 'function');
  await k.send();
  assert.deepEqual([k.signatures, k.bytes], [1, 1]);
});

test('one connection owner serves two buyers: their fences hold it one at a time, and one buyer\'s connection replacement leaves the other\'s generation unchanged', async (t) => {
  const owner = connectionOwner(t), journal = openJournal(t);
  const buyerA = sourcesFor({ buyer: 'TEST-a' }, journal, owner), buyerB = sourcesFor({ buyer: 'TEST-b' }, journal, owner);
  assert.notEqual(buyerA.history, buyerB.history); assert.notEqual(buyerA.fence, buyerB.fence);
  const order = [];
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const first = buyerA.fence.withFence('TEST-operation-a', async () => { order.push('a starts'); await held; order.push('a ends'); });
  await flush();
  const second = buyerB.fence.withFence('TEST-operation-b', async () => { order.push('b starts'); });
  await flush();
  assert.deepEqual(order, ['a starts'], 'the second buyer waits for the lease');
  release();
  await Promise.all([first, second]);
  assert.deepEqual(order, ['a starts', 'a ends', 'b starts']);
  await buyerA.fence.replaceConnection(async () => {});
  assert.deepEqual([buyerA.fence.connectionGeneration, buyerB.fence.connectionGeneration], [1, 0]);
  owner.close();
  await assert.rejects(buyerB.fence.withFence('TEST-operation-b', async () => {}), code('transport_closed'));
});

test('a history record that does not match its key, or a closed journal, makes the source history unavailable instead of empty', async (t) => {
  const owner = connectionOwner(t), journal = openJournal(t), sources = sourcesFor({ buyer: 'TEST-a' }, journal, owner);
  await journal.put(`eb/${encodeURIComponent('TEST-lane')}/TEST-not-a-record`, { TEST: 'damaged' });
  await assert.rejects(sources.history.readOperation({ lane: 'TEST-lane', operationId: 'TEST-operation' }), code('eb_history_unavailable'));
  journal.close();
  await assert.rejects(sources.history.readOperation({ lane: 'TEST-other-lane', operationId: 'TEST-operation' }), code('eb_history_unavailable'));
});
