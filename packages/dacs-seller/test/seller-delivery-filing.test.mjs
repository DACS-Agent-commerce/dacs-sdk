// The seller's wallet journals file completed orders after the retention window.
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { setJournalLimits } from './helpers/wallet-journal-room-world.mjs';

const { SELLER_APPROVAL_LEDGER_FILE } = await import('../src/cli/config.mjs');
const { APPROVAL_LEDGER } = await import('./helpers/seller-wallet-session-world.mjs');
const { fetchAsHost } = await import('./helpers/listener-host.mjs');
const { resumeHostWorld, resumeJob } = await import('./helpers/seller-resume-host-world.mjs');
const { orderRows, checkFiledRows } = await import('./helpers/filed-order-rows.mjs');

test('a delivered order keeps its saved delivery through slot retirement, journal filing and three restarts', async t => {
  t.after(() => setJournalLimits());
  setJournalLimits({ maxRecords: 90 });
  const r = await resumeHostWorld(t), job = resumeJob(1), { dataDirectory } = r.files;
  assert.equal((await r.pay(job)).body.delivery.status, 'delivered');
  copyFileSync(join(dataDirectory, APPROVAL_LEDGER), join(dataDirectory, SELLER_APPROVAL_LEDGER_FILE));
  const ready = async () => (await (await fetchAsHost()(r.world.url + '/ready')).json()).ready;
  assert.equal(await ready(), false);
  const before = orderRows(dataDirectory, [job]);
  assert.ok(before.length && before.every(row => !row.archived));
  r.clock.advance(7_200_000);
  assert.equal(await ready(), true);
  const db = new Database(join(dataDirectory, 'transport', 'transport.sqlite'), { readonly: true });
  try {
    assert.ok(db.prepare('SELECT 1 FROM kit_slot_retirements WHERE job = ? AND job_retired = 1 AND context_retired = 1').get(job));
  } finally { db.close(); }
  for (let i = 0; i < 3; i++) {
    await r.restart();
    checkFiledRows(dataDirectory, [job], before);
    const seller = new Database(join(dataDirectory, 'seller', 'seller-state.sqlite'), { readonly: true });
    try {
      const { value } = seller.prepare('SELECT value FROM seller_jobs WHERE job = ?').get(job);
      assert.ok(JSON.parse(value).payload.body.session.deliveryReady);
    } finally { seller.close(); }
    assert.equal(existsSync(join(dataDirectory, 'seller', 'payments-to-check')), false);
  }
});
