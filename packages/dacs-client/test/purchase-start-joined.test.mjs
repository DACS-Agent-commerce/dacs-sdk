import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { contentHash, generateCanonicalJobId } from '@kynesyslabs/dacs';
import { buyer as purchaser, seller } from '../../dacs-seller/test/helpers/protocol-fixture.mjs';
import { createTwoSidedStore, startTwoSidedOrder } from '../../dacs-seller/test/helpers/two-sided-order.mjs';
import { FIXTURE_PROFILE } from '../../dacs-seller/test/helpers/wire-authority-fixture.mjs';
import { twoSidedProfile } from './helpers/two-sided-order.mjs';
import { openBuyerState } from '../../../scripts/testnet-buy/buyer.mjs';
import { startSellerHost } from '../../dacs-seller/src/host.mjs';
import { assertBuyerStoreReady, openDurableWalletJournal } from '../src/wallet/durable-journal.mjs';
import { openWorld } from './helpers/completed-purchase-world.mjs';
import { saveBuyer } from './helpers/purchase-start-buyer.mjs';
import { inspectLaterBuyer } from './helpers/later-buyer-start.mjs';
import { digest, directory, edit, inspect, paths, refusal, openBuyerRefusal, transport } from './helpers/purchase-start-files.mjs';

test('joined buyer and seller admit empty stores created by the real programs and restart cleanly', async t => {
  const buyerDir = directory(t);
  const buyer = await openBuyerState({ stateDir: buyerDir, mode: 'buy', validatedPolicy: { handoffTtlMs: 86400000 }, now: Date.now });
  const journal = openDurableWalletJournal({ path: paths(buyerDir)[1], mode: 'create' });
  try {
    assert.ok(buyer.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='operations'").get());
  } finally {
    journal.close();
    buyer.close();
  }
  inspect('buyer', buyerDir);
  const recheck = await assertBuyerStoreReady(...paths(buyerDir));
  const reopenedDb = new DatabaseSync(paths(buyerDir)[0]);
  const reopenedJournal = openDurableWalletJournal({ path: paths(buyerDir)[1], mode: 'open' });
  try { recheck?.()?.(reopenedDb); } finally { reopenedJournal.close(); reopenedDb.close(); }
  inspectLaterBuyer(buyerDir);
  edit(paths(buyerDir)[0], db => db.exec('CREATE TABLE other_work (job TEXT)'));
  assert.throws(() => inspectLaterBuyer(buyerDir), {
    code: 'previous_purchase_open', message: 'Unknown or changed purchase table "other_work". Nothing was changed.',
  });

  const w = await openWorld(t);
  const sellerDir = w.seller.dataDirectory;
  const tables = edit(transport(sellerDir), db => db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name));
  for (const name of ['kit_profile_holds', 'kit_refused_messages']) assert.ok(tables.includes(name), name);
  inspect('seller', sellerDir);

  await w.seller.host.close();
  inspect('seller', sellerDir);

  // Recording a refused message makes SQLite create sqlite_sequence for kit_refused_messages.
  edit(transport(sellerDir), db => db.prepare('INSERT INTO kit_refused_messages (source, at) VALUES (?, ?)').run('connection test', Date.now()));
  assert.ok(edit(transport(sellerDir), db => db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='sqlite_sequence'").get()));
  inspect('seller', sellerDir);

  const restarted = await startSellerHost({ dataDirectory: sellerDir, delegatedSessions: { encryptionKey: w.seller.resources.encryptionKey },
    buildCapabilities: async lease => await w.seller.buildCapabilities(lease) });
  await restarted.close();
  inspect('seller', sellerDir);

  edit(transport(sellerDir), db => db.exec('CREATE TABLE other_work (job TEXT)'));
  // An ordinary store has no startup table check. The same extra table stops a two-sided order.
  assert.deepEqual(inspect('seller', sellerDir), new Set());
  const profile = twoSidedProfile(FIXTURE_PROFILE);
  const store = createTwoSidedStore({ path: transport(sellerDir) });
  try {
    startTwoSidedOrder(store, { jobId: generateCanonicalJobId(), buyer: purchaser.claim, seller: seller.claim,
      listingPin: { contentHash: contentHash({ test: 'listing' }) }, profile }, Date.now());
  } finally { store.close(); }
  const check = () => inspect('seller', sellerDir, Date.now, [profile.revision]);
  assert.throws(check, refusal);
  edit(transport(sellerDir), db => db.exec('DROP TABLE other_work'));
  assert.deepEqual(check(), new Set());
});

test('buyer start admits approval_withdrawals when empty or pointing at checked purchases', async t => {
  const emptyDir = directory(t);
  await saveBuyer(emptyDir, ['unpaid']);
  const [emptyDb] = paths(emptyDir);
  edit(emptyDb, db => db.exec('CREATE TABLE approval_withdrawals(operation_id TEXT PRIMARY KEY REFERENCES operations(id), withdrawn_at TEXT NOT NULL)'));
  inspect('buyer', emptyDir);

  const id = edit(emptyDb, db => db.prepare("SELECT id FROM operations WHERE kind='purchase'").get().id);
  edit(emptyDb, db => db.prepare('INSERT INTO approval_withdrawals (operation_id, withdrawn_at) VALUES (?, ?)').run(id, new Date().toISOString()));
  inspect('buyer', emptyDir);

  const openDir = directory(t);
  await saveBuyer(openDir, ['uncertain']);
  const [openDb] = paths(openDir);
  const expected = edit(openDb, db => {
    db.exec('CREATE TABLE approval_withdrawals(operation_id TEXT PRIMARY KEY REFERENCES operations(id), withdrawn_at TEXT NOT NULL)');
    const { id: openId, terms } = db.prepare("SELECT id, terms FROM operations WHERE kind='purchase'").get();
    db.prepare('INSERT INTO approval_withdrawals (operation_id, withdrawn_at) VALUES (?, ?)').run(openId, new Date().toISOString());
    return openBuyerRefusal(openId, JSON.parse(terms).seller.claim);
  });
  let before = digest(openDir);
  assert.throws(() => inspect('buyer', openDir), expected);
  assert.deepEqual(digest(openDir), before);

  for (const badDate of ['not-a-date', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00.000+00:00', '2026-01-01', ' 2026-01-01T00:00:00.000Z ', '2026-02-30T00:00:00.000Z']) {
    edit(emptyDb, db => db.exec('DELETE FROM approval_withdrawals'));
    edit(emptyDb, db => db.prepare('INSERT INTO approval_withdrawals (operation_id, withdrawn_at) VALUES (?, ?)').run(id, badDate));
    before = digest(emptyDir);
    assert.throws(() => inspect('buyer', emptyDir), refusal, badDate);
    assert.deepEqual(digest(emptyDir), before, badDate);
  }

  const missingDir = directory(t);
  await saveBuyer(missingDir, ['unpaid']);
  edit(paths(missingDir)[0], db => {
    db.exec('CREATE TABLE approval_withdrawals(operation_id TEXT PRIMARY KEY, withdrawn_at TEXT NOT NULL)');
    db.prepare('INSERT INTO approval_withdrawals (operation_id, withdrawn_at) VALUES (?, ?)').run('missing-op', new Date().toISOString());
  });
  before = digest(missingDir);
  assert.throws(() => inspect('buyer', missingDir), refusal);
  assert.deepEqual(digest(missingDir), before);

  const badSchemaDir = directory(t);
  await saveBuyer(badSchemaDir, ['unpaid']);
  edit(paths(badSchemaDir)[0], db => db.exec('CREATE TABLE approval_withdrawals(other TEXT)'));
  before = digest(badSchemaDir);
  assert.throws(() => inspect('buyer', badSchemaDir), refusal);
  assert.deepEqual(digest(badSchemaDir), before);
});
