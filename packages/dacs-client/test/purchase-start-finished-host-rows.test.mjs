import assert from 'node:assert/strict';
import test from 'node:test';
import { contentHash } from '@kynesyslabs/dacs';
import { PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';
import { PUBLIC_PROFILE } from '../../dacs-seller/test/helpers/wire-authority-fixture.mjs';
import { later } from './helpers/later-buyer-start.mjs';
import { schema } from './helpers/purchase-host-schemas.mjs';
import { saveBuyer } from './helpers/purchase-start-buyer.mjs';
import { directory, edit, inspect, paths } from './helpers/purchase-start-files.mjs';

const leftovers = {
  'an expired relay capability'(db, op, issued, expiry) {
    db.prepare(`INSERT INTO relay_capabilities
      (capability_hash, account_id, operation_id, wallet, phases, expires_at, created_at)
      VALUES (?, ?, ?, ?, '["bind"]', ?, ?)`).run(contentHash({ test: 'relay' }), op.account_id, op.id,
        op.wallet, new Date(expiry).toISOString(), new Date(issued).toISOString());
  },
  'an expired signed grant'(db, op, issued, expiry) {
    db.prepare(`INSERT INTO signed_relay_grants
      (capability_hash, operation_id, account_id, wallet, kind, approved_hash, issuer, expires_at, lane_stage, first_signed_phase, signed_at)
      VALUES (?, ?, ?, ?, 'pay', ?, 'handoff', ?, 'signed', 'bind', ?)`)
      .run(contentHash({ test: 'grant' }), op.id, op.account_id, op.wallet, op.terms_hash, expiry, issued);
  },
  'a wallet report for the settled transaction'(db, op, issued) {
    db.prepare(`INSERT INTO purchase_wallet_reports (operation_id, seq, report_digest, tx_hash, recorded_at)
      VALUES (?, 1, ?, ?, ?)`).run(op.id, contentHash({ txHash: op.txHash }), op.txHash, new Date(issued).toISOString());
  },
};

const openWork = {
  'a stop'(db, op) {
    db.prepare("INSERT INTO stop_suspensions VALUES (?, 'now', 'stop', 'test')").run(op.id);
  },
  'an open recovery'(db, op) {
    db.prepare(`INSERT INTO purchase_session_recovery
      VALUES (?, ?, ?, 'generation', 'digest', 'delivery', 'start', 'recovering', 1, 'now', 'now')`).run(op.id, op.account_id, op.wallet);
  },
  'a returned payment under review'(db, op) {
    db.prepare('INSERT INTO returned_payment_reviews VALUES (?, ?)').run(op.id, op.txHash);
  },
};

async function finishedStore(t) {
  const dir = directory(t), [file] = paths(dir);
  await saveBuyer(dir, ['finished'], PUBLIC_PROFILE);
  const op = edit(file, db => {
    db.exec(schema('web'));
    return db.prepare(`SELECT id, account_id, terms_hash, json_extract(terms, '$.buyer.wallet') AS wallet,
      json_extract(state, '$.protocol.paymentEvidence.txHash') AS txHash FROM operations WHERE status='settled_verified'`).get();
  });
  return { file, op, start: time => inspect('buyer', dir, () => time, [PHASE1_PROFILE_REVISION], later.checkBuyerFiles) };
}
const refused = { code: 'previous_purchase_open' };

for (const [name, add] of Object.entries(openWork)) {
  test('a later revision stays refused while a finished TP-1 purchase has ' + name, async t => {
    const { file, op, start } = await finishedStore(t), issued = Date.now(), time = issued + 365 * 86_400_000;
    start(time);
    edit(file, db => add(db, op, issued, issued + 60_000));
    assert.throws(() => start(time), refused);
  });
}

test('a grant of a finished TP-1 purchase holds the later revision until its own expiry', async t => {
  const { file, op, start } = await finishedStore(t), issued = Date.now(), expiry = issued + 60_000;
  edit(file, db => leftovers['an expired signed grant'](db, op, issued, expiry));
  assert.throws(() => start(expiry - 1), refused);
  start(expiry);
});

for (const [name, add] of Object.entries(leftovers)) {
  test('a later revision can start after a finished TP-1 purchase left ' + name, async t => {
    const dir = directory(t), [file] = paths(dir);
    await saveBuyer(dir, ['finished'], PUBLIC_PROFILE);
    const op = edit(file, db => {
      db.exec(schema('web'));
      return db.prepare(`SELECT id, account_id, terms_hash, json_extract(terms, '$.buyer.wallet') AS wallet,
        json_extract(state, '$.protocol.paymentEvidence.txHash') AS txHash FROM operations WHERE status='settled_verified'`).get();
    });
    const issued = Date.now(), expiry = issued + 60_000;
    const start = time => inspect('buyer', dir, () => time, [PHASE1_PROFILE_REVISION], later.checkBuyerFiles);
    const times = [expiry + 1, expiry + 365 * 86_400_000];
    for (const time of times) start(time); // Completion alone passes at both clocks.
    edit(file, db => add(db, op, issued, expiry));
    const results = times.map(time => {
      try { start(time); return 'admitted'; }
      catch (error) {
        if (error.code !== 'previous_purchase_open') throw error;
        return error.code;
      }
    });
    assert.deepEqual(results, ['admitted', 'admitted']);
  });
}
