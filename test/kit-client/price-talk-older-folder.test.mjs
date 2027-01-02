// A person puts back an older copy of the whole state directory of a talk. The command, its approval, the owner's limits and the note beside
// the keystore are real. The purchase service is a stand-in that counts the payments, so no seller, key or network is needed.
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { PURCHASE_STATE_SCHEMA } from '@kynesyslabs/dacs-client';
import { openOwnerLimits, ownerLimitsFile, saveOwnerLimits } from '../../packages/dacs-client/src/host/owner-limits.mjs';
import { createApproval, createTalk, guardTalkPayment, savedPurchase } from '../../scripts/testnet-buy/talk.mjs';

const NOW = Date.now(), END = new Date(NOW + 3_600_000).toISOString(), WALLET = '0x' + 'a'.repeat(64), DEM = 1_000_000_000n;
const HELD = /^Do not pay again: the note beside the keystore says .*"state".*put its newest copy back/;
const transfer = { method: 'sendTransaction', content: { action: 'native DEM transfer', amountOs: '2400000000', nonce: 5, feeCeilingOs: '1000000000', debit: { totalOs: '3400000000' } } };

function world(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'talk-older-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, 'state'), keystore = join(root, 'keys', 'wallet.json'), copies = [];
  mkdirSync(join(root, 'keys'));
  mkdirSync(stateDir);
  writeFileSync(keystore, 'not a wallet', { mode: 0o600 });
  saveOwnerLimits({ file: ownerLimitsFile(keystore), wallet: WALLET, dayOs: String(90n * DEM), purchaseOs: String(40n * DEM), feeOs: String(20n * DEM) });
  const open = (work, name = 'purchases.sqlite') => { const db = new DatabaseSync(join(stateDir, name)); try { return work(db); } finally { db.close(); } };
  open(db => db.exec(PURCHASE_STATE_SCHEMA + '; CREATE TABLE buyer_talks (job_id, talk, lifecycle); CREATE TABLE buyer_payments (operation_id, payment)'));
  const w = { payments: 0, stateDir };
  const intentOf = seller => ({ accountId: 'account', terms: { buyer: { wallet: WALLET }, seller: { claim: seller }, listing: { listingId: 'item' } } });
  const guard = (db, seller, id) => guardTalkPayment({ stateDir, keystore, db, intent: intentOf(seller) }, id);
  // A saved talk whose price both sides have signed, after the first start of the command.
  w.agreed = async (id, seller, status = 'awaiting_approval') => {
    await guard(null, seller);
    const terms = { ...intentOf(seller).terms, listing: { listingId: 'item', version: 1 }, network: 'testnet', preparedAt: new Date().toISOString(), approvalExpiresAt: END, price: { amount: '2.4', amountOs: '2400000000', currency: 'DEM' },
      protocol: { substrate: 'source-pinned-native-rfq', jobId: id } };
    open(db => {
      db.exec('PRAGMA foreign_keys = OFF');
      db.prepare(`INSERT INTO operations (id, account_id, kind, idempotency_key, request_hash, status, terms, terms_hash, handoff_token_hash, state, expires_at, created_at, updated_at)
        VALUES (?, 'account', 'purchase', ?, 'hash', ?, ?, 'hash', ?, ?, ?, ?, '2027')`).run(id, id, status, JSON.stringify(terms), id, JSON.stringify({ protocol: { listing: { pricing: { kind: 'negotiable' } } } }), END, new Date().toISOString());
      db.prepare('INSERT INTO buyer_talks VALUES (?, ?, NULL)').run(id, JSON.stringify({ limits: { topPrice: '2.45' }, end: NOW + 3_600_000 }));
    });
  };
  w.status = (id, status) => open(db => db.prepare('UPDATE operations SET status = ? WHERE id = ?').run(status, id));
  w.copy = () => { const to = join(root, 'copy' + copies.length); copies.push(to); cpSync(stateDir, to, { recursive: true }); return to; };
  w.putBack = from => { rmSync(stateDir, { recursive: true }); cpSync(from, stateDir, { recursive: true }); };
  // One start of the command on its saved purchase. `change` can spoil the guard.
  w.start = async (id, seller, { change = one => one } = {}) => {
    const db = new DatabaseSync(join(stateDir, 'purchases.sqlite')), limits = openOwnerLimits({ file: ownerLimitsFile(keystore), wallet: WALLET }), lines = [], shared = { texts: new Set() };
    const say = text => lines.push(text), get = () => { const row = db.prepare('SELECT * FROM operations WHERE id = ?').get(id); return { ...row, expiresAt: row.expires_at, terms: JSON.parse(row.terms), state: JSON.parse(row.state) }; };
    const move = (status, type) => {
      db.prepare('UPDATE operations SET status = ? WHERE id = ?').run(status, id);
      if (type) db.prepare("INSERT INTO operation_events (operation_id, seq, type, data, at) SELECT ?, count(*) + 1, ?, '{}', '2027' FROM operation_events").run(id, type);
    };
    const approve = createApproval({ terminal: { promptExact: async () => true, approve: async () => true }, limits, shared, say, now: Date.now });
    const service = { async talkStep({ action }) {
      if (action === 'offer') return { ok: true, value: { feeOs: '1000000000', termsHash: 'terms' }, approval: { message: 'pay', challengeId: 'one', expiresAt: END, approvalHash: 'hash' } };
      if (action === 'recover') return { ok: false, code: 'unknown' };
      move('payment_handoff', 'payment_handoff');
      if (!(await approve(transfer))) { move('awaiting_approval'); return { ok: false, code: 'denied' }; }
      w.payments += 1;
      return { ok: true };
    } };
    const answers = ['yes'];
    const talk = createTalk({ limits, shared, say, now: Date.now, latch: { stopped: () => false }, pause: async () => {}, ask: async () => answers.shift() ?? 'no', leaseMs: 0, choice: {},
      chosen: { listing: { offering: { title: 'Report' } }, seller, listingId: 'item' }, guardPayment: async one => change(await guard(db, seller, one)),
      buyer: { db, ops: { get, history: () => db.prepare('SELECT type, data FROM operation_events WHERE operation_id = ?').all(id).map(e => ({ type: e.type, data: JSON.parse(e.data) })) },
        purchase: { purchaseService: service, accountId: 'account', handoffTokenFor: () => 'token', wallet: { getPublicAccount: () => ({ address: WALLET }), request: async () => ({ success: true, data: { signature: 'ab' } }) } } } });
    try { await talk.run(savedPurchase(stateDir)); } finally { talk.release(); db.close(); limits.close(); }
    return lines;
  };
  return w;
}

for (const status of ['awaiting_approval', 'approved']) {
  test(`an older copy of a paid talk, saved as ${status}, is put back: held twice in a row, and one payment was made`, async t => {
    const w = world(t);
    await w.agreed('order', 'seller');
    if (status === 'approved') {
      // The approval was saved and the person did not confirm the transfer.
      const refuse = one => ({ ...one, handOut() { throw new Error('TEST no note'); } });
      await w.start('order', 'seller', { change: refuse });
      assert.equal(w.payments, 0, 'without the note the wallet is not asked');
      w.status('order', 'approved');
    }
    const copy = w.copy();
    await w.start('order', 'seller');
    assert.equal(w.payments, 1);
    w.putBack(copy);
    for (const round of ['first', 'second']) {
      const lines = await w.start('order', 'seller');
      assert.equal(w.payments, 1, round);
      assert.ok(lines.some(line => HELD.test(line)), lines.join('\n'));
      assert.doesNotMatch(lines.slice(lines.findIndex(line => HELD.test(line))).join('\n'), /Nothing was paid/);
      assert.equal(savedPurchase(w.stateDir).status, status);
    }
  });
}

test('an ordinary restart before the payment goes on and pays once', async t => {
  const w = world(t);
  await w.agreed('order', 'seller');
  await w.start('order', 'seller', { change: one => ({ ...one, handOut() { throw new Error('TEST no note'); } }) });
  await w.start('order', 'seller');
  assert.equal(w.payments, 1);
});

test('the next talk in the same directory, with another seller, pays after the first one ended unpaid', async t => {
  const w = world(t);
  await w.agreed('first', 'seller');
  await w.start('first', 'seller', { change: one => ({ ...one, handOut() { throw new Error('TEST no note'); } }) });
  w.status('first', 'expired');
  await w.agreed('second', 'other');
  await w.start('second', 'other');
  assert.equal(w.payments, 1);
});
