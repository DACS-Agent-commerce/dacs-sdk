// The room kept in the wallet journals as the seller's commands see it: `listing publish` while the seller is stopped and orders are
// open, and `doctor`'s wallet-journals check. The stores and journals are real files; the node is scripted. The world that builds the
// wallet is imported first, because it installs the client's hooks before any client module links.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, cpSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_AGE_REPORT } from './helpers/credential-age-report.mjs';
import { journalRows, setJournalLimits } from './helpers/wallet-journal-room-world.mjs';
import { roomShop } from './helpers/wallet-journal-room-shop.mjs';
import { ARTIFACT_JOURNAL, COMPOSITION_JOURNAL } from './helpers/seller-node-wallet-world.mjs';

const { openDurableWalletJournal } = await import('../../dacs-client/src/wallet/durable-journal.mjs');
const { runDoctor } = await import('../src/cli/doctor.mjs');
const { sellerDiagnostic } = await import('../src/seller-diagnostics.mjs');
const { openLiveStore, storeJob } = await import('./helpers/doctor-store-world.mjs');
const { countingSignatures, doctorWorld, runDoctorWith } = await import('./helpers/doctor-world.mjs');
const { identityDouble } = await import('./helpers/init-identity-fixture.mjs');
const { commandWorld } = await import('./helpers/listing-publish-command-world.mjs');
const { SELLER_SEED, directorySnapshot } = await import('./helpers/listing-publish-world.mjs');

const ORDER_ROWS = 72, LISTING_ROWS = 12;
// A row of the largest size a journal takes, as JSON text of one string.
const LARGEST_ROW = 'x'.repeat(256 * 1024 - 2);

test('listing publish of a stopped seller takes no room kept for an open order, signs no CREATE without room, and publishes once there is room', async (t) => {
  t.after(() => setJournalLimits());
  const w = await commandWorld(t);
  const live = openLiveStore(w.dataDirectory, { clock: { now: Date.now() }, maxRecords: 10_000 });
  try { live.allocate(storeJob(1)); } finally { live.close(); }
  setJournalLimits({ maxRecords: ORDER_ROWS + LISTING_ROWS - 1 });
  const refusal = await w.run().then(() => null, (error) => error);
  assert.deepEqual(sellerDiagnostic(refusal?.code, refusal), { code: 'seller_wallet_journal_full' }, 'what the operator reads');
  assert.deepEqual([w.signatures.length, w.node.confirms.length, w.node.broadcasts.length, w.asked.length], [0, 0, 0, 0], 'nothing was signed, sent or asked');
  assert.deepEqual(journalRows(w.dataDirectory), { history: [], native: [], artifact: [] });
  setJournalLimits({ maxRecords: ORDER_ROWS + LISTING_ROWS });
  const [first, ...rest] = (await w.run()).split('\n');
  assert.match(first, /^listing: dacs1:[^\n]+$/);
  assert.equal(rest.join('\n'), `version: 1\nThis Listing asks buyers for no credential.\n${DEFAULT_AGE_REPORT}`);
  assert.deepEqual([w.signatures.length, w.node.broadcasts.length], [1, 1]);
});

test('listing publish refuses before it opens anything when the store of open orders cannot be read', async (t) => {
  const w = await commandWorld(t);
  const live = openLiveStore(w.dataDirectory, { clock: { now: Date.now() }, maxRecords: 10_000 });
  try { live.allocate(storeJob(1)); live.db.prepare("UPDATE kit_allocations SET record = 'TEST-not-json'").run(); } finally { live.close(); }
  await assert.rejects(w.run(), { code: 'seller_not_ready' });
  assert.deepEqual([w.signatures.length, w.keySignatures.presentation, w.node.broadcasts.length], [0, 0, 0]);
});

// Doctor over a copy of `from`'s journals and transport store, beside its own seller.json.
async function doctorOver(t, from) {
  const world = await doctorWorld(t);
  for (const name of readdirSync(from).filter((entry) => entry.startsWith(COMPOSITION_JOURNAL) || entry.startsWith(ARTIFACT_JOURNAL) || entry === 'transport')) {
    cpSync(join(from, name), join(world.dataDirectory, name), { recursive: true });
    // Node 22 gives a copied directory the process's default mode, and the doctor reads only a private one.
    if (name === 'transport') chmodSync(join(world.dataDirectory, name), 0o700);
  }
  return { ...world, check: async () => {
    const { result: run, signatures } = await countingSignatures(() => runDoctorWith({ dataDirectory: world.dataDirectory, identity: identityDouble(SELLER_SEED), runDoctor }));
    assert.equal(signatures(), 0);
    return { ...run.check('wallet-journals'), output: run.output, passed: run.passed };
  } };
}
const withoutDisk = ({ stores, ordersFit, short }) => ({ stores, ordersFit, short });

test('doctor shows what the wallet journals hold and keep as the running and the stopped seller counts it, and changes nothing', async (t) => {
  const shop = await roomShop(t);
  shop.accept(1);
  await shop.prepare(1);
  shop.accept(2);
  await shop.missingListing();
  const running = shop.report();
  assert.deepEqual(running.stores.map(({ rowsUsed, rowsSetAside, rowsFree, rowsLimit }) => rowsUsed + rowsSetAside + rowsFree === rowsLimit), [true, true, true]);
  const copy = await doctorOver(t, shop.world.directory), before = readdirSync(copy.dataDirectory);
  const { status, code, evidence, output } = await copy.check();
  assert.deepEqual([status, code], ['PASS', undefined]);
  assert.deepEqual(withoutDisk({ ...evidence, stores: evidence.item }), withoutDisk(running), 'while the seller runs');
  assert.ok(Number.isSafeInteger(evidence.freeDisk) && evidence.freeDisk > 0);
  assert.deepEqual(readdirSync(copy.dataDirectory), before);
  const [history] = running.stores;
  assert.match(output, new RegExp(`\\nwallet-journals: PASS ordersFit=${running.ordersFit} short=${running.short} freeDisk=[0-9]+\\n  item: store=history rowsUsed=${history.rowsUsed} `
    + `rowsSetAside=${history.rowsSetAside} rowsFree=${history.rowsFree} rowsLimit=4096 bytesUsed=${history.bytesUsed} bytesSetAside=${history.bytesSetAside} `
    + `bytesFree=${history.bytesFree} bytesLimit=33554432\\n  item: store=native [^\\n]*\\n  item: store=artifact [^\\n]*\\nserved-certificate: `));

  await shop.world.stages.close();
  const stopped = await doctorOver(t, shop.world.directory), files = directorySnapshot(stopped.dataDirectory);
  const after = await stopped.check();
  assert.deepEqual(withoutDisk({ ...after.evidence, stores: after.evidence.item }), withoutDisk(running), 'after the seller stopped');
  assert.deepEqual(directorySnapshot(stopped.dataDirectory), files, 'no file was made or changed');
});

test('doctor passes with its own code while fewer than ten whole orders fit, fails when none fits, and names the store that is short', async (t) => {
  const { dataDirectory, check } = await doctorOver(t, (await doctorWorld(t)).dataDirectory);
  assert.deepEqual(await check().then(({ status, code }) => [status, code]), ['NOT-APPLICABLE-YET', 'journals_not_initialized']);
  const [transport, artifacts] = [COMPOSITION_JOURNAL, ARTIFACT_JOURNAL].map((name) => openDurableWalletJournal({ path: join(dataDirectory, name), mode: 'create' }));
  t.after(() => { transport.close(); artifacts.close(); });
  let rows = 0;
  const fill = async (count) => { for (const end = rows + count; rows < end; rows += 1) await transport.put(`eb/TEST-other/${rows}`, LARGEST_ROW); };
  const levels = [];
  for (const count of [80, 20, 27]) {
    await fill(count);
    const { status, code, evidence } = await check();
    levels.push([status, code, evidence.short, evidence.ordersFit >= 10 ? 'ten or more' : evidence.ordersFit > 0 ? 'fewer than ten' : 'none']);
  }
  assert.deepEqual(levels, [['PASS', undefined, 'history', 'ten or more'], ['PASS', 'few_new_orders_fit', 'history', 'fewer than ten'],
    ['FAIL', 'not_accepting_new_orders', 'history', 'none']]);
});

test('doctor fails its wallet-journals check when a journal or the open orders cannot be read', async (t) => {
  const { dataDirectory, check } = await doctorOver(t, (await doctorWorld(t)).dataDirectory);
  openDurableWalletJournal({ path: join(dataDirectory, COMPOSITION_JOURNAL), mode: 'create' }).close();
  const shown = async () => { const { status, code, detail } = await check(); return [status, code, detail]; };
  assert.deepEqual(await shown(), ['FAIL', 'wallet_journals_unreadable', 'journal-absent'], 'one journal alone');
  writeFileSync(join(dataDirectory, ARTIFACT_JOURNAL), 'TEST not a database', { mode: 0o600 });
  assert.deepEqual(await shown(), ['FAIL', 'wallet_journals_unreadable', 'journal-integrity']);
  const live = openLiveStore(dataDirectory, { clock: { now: Date.now() }, maxRecords: 10_000 });
  try { live.allocate(storeJob(1)); live.db.prepare("UPDATE kit_allocations SET record = 'TEST-not-json'").run(); } finally { live.close(); }
  assert.deepEqual(await shown(), ['FAIL', 'open_orders_unavailable', 'store_row_invalid']);
});
