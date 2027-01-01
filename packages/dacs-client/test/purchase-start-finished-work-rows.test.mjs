import assert from 'node:assert/strict';
import test from 'node:test';
import { PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';
import { PUBLIC_PROFILE } from '../../dacs-seller/test/helpers/wire-authority-fixture.mjs';
import { inspectLaterBuyer } from './helpers/later-buyer-start.mjs';
import { schema } from './helpers/purchase-host-schemas.mjs';
import { saveBuyer } from './helpers/purchase-start-buyer.mjs';
import { directory, edit, paths } from './helpers/purchase-start-files.mjs';

const start = dir => inspectLaterBuyer(dir, [PHASE1_PROFILE_REVISION]);
const rows = {
  web(db, id) {
    db.prepare(`INSERT INTO agreement_create_deliveries
      (delivery_id, operation_id, account_id, wallet, terms_hash, kind, request_bytes, request_hash, fee_ceiling_os, state, created_at)
      VALUES (?, ?, 'account', 'wallet', 'terms', 'create', X'01', 'request', '1', 'issued', 'now')`).run('delivery ' + id, id);
    db.prepare("INSERT INTO agreement_create_events VALUES (?, 1, 'pass', '{}', 'now')").run('delivery ' + id);
  },
  desktop(db, id) {
    db.prepare("INSERT INTO stdio_saved_purchases VALUES (?, 1, '{}')").run(id);
    db.prepare("INSERT INTO stdio_purchase_charges VALUES (?, '1')").run(id);
  },
};

for (const [host, add] of Object.entries(rows)) {
  async function store(t) {
    const dir = directory(t), [file] = paths(dir);
    await saveBuyer(dir, ['finished', 'unpaid'], PUBLIC_PROFILE);
    const ids = edit(file, db => {
      db.exec(schema(host));
      return Object.fromEntries(db.prepare('SELECT status, id FROM operations').all().map(row => [row.status, row.id]));
    });
    start(dir); // Both purchases pass their own proof before the host has rows.
    return { dir, ids, write: id => edit(file, db => add(db, id)) };
  }

  test(host + ' rows of a finished TP-1 purchase let the later revision start', async t => {
    const { dir, ids, write } = await store(t);
    write(ids.settled_verified);
    start(dir);
  });

  test(host + ' rows of an unfinished or unknown purchase stay refused beside a finished one', async t => {
    for (const name of ['agreement_pending', 'missing']) {
      const { dir, ids, write } = await store(t);
      write(ids.settled_verified);
      write(ids[name] ?? 'missing');
      assert.throws(() => start(dir), { code: 'previous_purchase_open' });
    }
  });
}
