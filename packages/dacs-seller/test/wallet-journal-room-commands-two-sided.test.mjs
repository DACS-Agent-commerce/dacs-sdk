// The room kept in the wallet journals as the seller's commands see it: `listing publish` while the seller is stopped and orders are
// open, and `doctor`'s wallet-journals check. The stores and journals are real files; the node is scripted. The world that builds the
// wallet is imported first, because it installs the client's hooks before any client module links.
import test from 'node:test';
import assert from 'node:assert/strict';

import { journalRows, setJournalLimits } from './helpers/wallet-journal-room-world.mjs';

const { sellerDiagnostic } = await import('../src/seller-diagnostics.mjs');
const { openLiveStore, storeJob } = await import('./helpers/doctor-store-world.mjs');

const { commandWorld } = await import('./helpers/listing-publish-command-world.mjs');

const ORDER_ROWS = 72, LISTING_ROWS = 12;
// A row of the largest size a journal takes, as JSON text of one string.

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
  assert.equal(rest.join('\n'), 'version: 1\n');
  assert.deepEqual([w.signatures.length, w.node.broadcasts.length], [1, 1]);
});

// Doctor over a copy of `from`'s journals and transport store, beside its own seller.json.


