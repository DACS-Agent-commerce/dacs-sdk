// The script reads real SQLite purchase rows. Only the source journal's usage reader is a stand-in.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { PURCHASE_STATE_SCHEMA, createCoordinateStore } from '@kynesyslabs/dacs-client';
import { cancelledPaymentsKey } from '../../packages/dacs-client/src/wallet/devnet-native-transport.mjs';
import { nativePayloadDigest } from '../../packages/dacs-client/src/wallet/payload-helpers.mjs';

const journal = '@kynesyslabs/dacs-client/wallet/durable-journal';
let rows = [];
mock.module(journal, { namedExports: { ...await import(journal), readDurableWalletJournalUsage({ describe }) {
  return { rows: rows.map(([key, value]) => ({ facts: describe(key, value) })) };
} } });
const { acquirePaymentGuard, assertNoUnresolvedPayment } = await import('../../scripts/testnet-buy/resume.mjs');
const wallet = '0x' + 'ab'.repeat(32), payee = '0x' + 'cd'.repeat(32);
const terms = { buyer: { wallet }, seller: { claim: 'seller', payee }, listing: { listingId: 'item', version: 1 },
  protocol: {}, price: { amountOs: '1000000000' }, network: 'testnet', domain: { chainIdentity: 'chain' } };
const intent = { accountId: 'local:' + wallet, terms };
const refused = { code: 'unresolved_payment' };

async function setup(t, status) {
  const root = await fs.mkdtemp(join(tmpdir(), 'dacs-orders-'));
  const dir = join(root, 'first'), next = join(root, 'next');
  await fs.mkdir(dir);
  const db = new DatabaseSync(join(dir, 'purchases.sqlite'));
  t.after(async () => { if (db.isOpen) db.close(); await fs.rm(root, { recursive: true, force: true }); });
  db.exec(PURCHASE_STATE_SCHEMA);
  db.prepare("INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, 'local', ?, 'now')").run(intent.accountId, wallet);
  db.prepare("INSERT INTO operations (id, account_id, kind, idempotency_key, request_hash, status, terms, terms_hash, handoff_token_hash, expires_at, created_at, updated_at) VALUES ('first', ?, 'purchase', 'one', 'request', ?, ?, 'terms', 'token', 'later', 'now', 'now')")
    .run(intent.accountId, status, JSON.stringify(terms));
  const check = (scope = intent) => assertNoUnresolvedPayment(next, fs, scope);
  return { root, dir, db, next, check };
}

test('inspection failures and non-files stop a new buy without claiming a transfer', async (t) => {
  const { next, dir } = await setup(t, 'approved');
  for (const code of ['EIO', 'EACCES']) {
    const failing = { ...fs, async lstat(path) {
      if (path === join(dir, 'purchases.sqlite')) throw Object.assign(new Error('test'), { code });
      return fs.lstat(path);
    } };
    await assert.rejects(assertNoUnresolvedPayment(next, failing, intent), error => {
      assert.equal(error.code, 'unresolved_payment');
      assert.equal(error.cause.code, code);
      assert.match(error.message, /could not be checked/);
      assert.doesNotMatch(error.message, /reports it|Run buy/);
      return true;
    });
  }
  await fs.mkdir(next);
  await fs.mkdir(join(next, 'purchases.sqlite'));
  await assert.rejects(assertNoUnresolvedPayment(next, fs, intent), refused);
});

test('pending payments hold the wallet and open paid orders hold the same seller and Listing across versions', async (t) => {
  const { db, check } = await setup(t, 'payment_handoff');
  const otherItem = { ...intent, terms: { ...terms, listing: { listingId: 'other' } } };
  const otherWallet = '0x' + 'ee'.repeat(32);
  await assert.rejects(check(), refused);
  await assert.rejects(check(otherItem), refused);
  await check({ accountId: 'local:' + otherWallet, terms: { ...terms, buyer: { wallet: otherWallet } } });
  db.exec("UPDATE operations SET status = 'settled_verified'");
  await assert.rejects(check(), refused);
  await assert.rejects(check({ ...intent, terms: { ...terms, listing: { ...terms.listing, version: 2 } } }), refused);
  await check(otherItem);
  db.prepare('UPDATE operations SET state = ?').run(JSON.stringify({ protocol: { stage: 'delivered' } }));
  await check();
});

for (const nonceFence of [4, 0, -1]) {
  test('a prior handoff needs matching history, source refusal and a valid fence: ' + nonceFence,
    t => checkCancellation(t, nonceFence));
}

async function checkCancellation(t, nonceFence) {
  const { db, check } = await setup(t, 'cancelled');
  await assert.rejects(check(), refused);
  const event = db.prepare("INSERT INTO operation_events VALUES ('first', ?, 'now', ?, ?)");
  event.run(1, 'created', JSON.stringify({ status: 'agreement_pending' }));
  event.run(2, 'cancelled', '{}');
  await check();
  db.exec("DELETE FROM operation_events WHERE seq = 2");
  const amount = terms.price.amountOs;
  const expectedNonce = nonceFence + 1;
  const content = { from: wallet, to: payee, nonce: expectedNonce, timestamp: 100, type: 'native', amount, data: ['native', { args: [payee, amount] }] };
  const coords = createCoordinateStore({ db }).save({ operationId: 'first', kind: 'dem-transfer', network: terms.network, from: wallet,
    target: payee, amountOs: amount, nonceFence, expectedNonce, payload: { content } });
  event.run(2, 'payment_handoff', JSON.stringify({ payloadHash: coords.payloadHash, nonceFence, expectedNonce }));
  event.run(3, 'cancelled', JSON.stringify({ nonceFence }));
  await assert.rejects(check(), refused);
  const transfer = { operationId: 'first', cancelledAt: '2026-11-01T12:20:00.000Z', payloadDigest: 'aa'.repeat(32), amountOs: amount, to: payee, nonce: expectedNonce };
  rows = [[cancelledPaymentsKey({ ...terms.domain, network: terms.network }, wallet),
    { cancelledPayments: 'dacs-chatgpt-plugin/cancelled-native-payments/v2', transfers: [transfer] }]];
  t.after(() => { rows = []; });
  await assert.rejects(check(), refused);
  transfer.payloadDigest = await nativePayloadDigest(content);
  if (nonceFence < 0) return assert.rejects(check(), refused);
  await check();
  db.prepare('UPDATE write_coordinates SET reported_tx_hash = ?').run('bb'.repeat(32));
  await assert.rejects(check(), refused);
}

test('the guard rejects a missing state parent and a malformed payer before making a file', async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'buy-guard-inputs-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const keystore = join(root, 'unused');
  const invalid = { ...intent, terms: { ...terms, buyer: { wallet: 'invalid' } } };
  const results = [];
  for (const [dir, order] of [[join(root, 'missing', 'state'), intent], [join(root, 'state'), invalid]]) {
    try {
      const guard = await acquirePaymentGuard({ stateDir: dir, keystore, intent: order });
      guard.release();
      results.push('accepted');
    } catch (error) { results.push(error.code); }
  }
  assert.deepEqual({ results, files: await fs.readdir(root) },
    { results: ['state_dir_invalid', 'wallet_address_invalid'], files: [] });
});

test('the guard rejects a state parent that is a file without making a guard file', async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'buy-guard-parent-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(join(root, 'file'), '');
  await assert.rejects(acquirePaymentGuard({ stateDir: join(root, 'file', 'state'), keystore: join(root, 'unused'), intent }), { code: 'state_dir_invalid' });
  assert.deepEqual(await fs.readdir(root), ['file']);
});

test('an unpaid resume cannot pass a sibling with an unresolved payment', async (t) => {
  const { root, next } = await setup(t, 'payment_uncertain');
  await fs.mkdir(next);
  const old = new DatabaseSync(join(next, 'purchases.sqlite'));
  old.exec(PURCHASE_STATE_SCHEMA);
  old.prepare("INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, 'local', ?, 'now')").run(intent.accountId, wallet);
  old.prepare("INSERT INTO operations (id, account_id, kind, idempotency_key, request_hash, status, terms, terms_hash, handoff_token_hash, expires_at, created_at, updated_at) VALUES ('old', ?, 'purchase', 'one', 'request', 'awaiting_approval', ?, 'terms', 'token', 'later', 'now', 'now')")
    .run(intent.accountId, JSON.stringify(terms));
  old.close();
  await assert.rejects(acquirePaymentGuard({ stateDir: next, keystore: join(root, 'key'), intent }), refused);
});

test('the lock spans approval and a durable handoff holds across state parents after exit', async (t) => {
  const { root, dir, db } = await setup(t, 'approved');
  const home = join(root, 'keys'), other = join(root, 'elsewhere');
  await fs.mkdir(home);
  await fs.mkdir(other);
  const start = stateDir => acquirePaymentGuard({ stateDir, intent, keystore: join(home, 'key') });
  const first = await start(dir);
  t.after(first.release);
  const second = join(other, 'second');
  await assert.rejects(start(second), { code: 'state_dir_busy' });
  first.reserve('first');
  await assert.rejects(start(second), { code: 'state_dir_busy' });
  db.exec("UPDATE operations SET status = 'payment_handoff'");
  first.release();
  await assert.rejects(start(second), refused);
  await assert.rejects(fs.stat(second), { code: 'ENOENT' });
  db.exec("UPDATE operations SET status = 'settled_verified'");
  await assert.rejects(start(second), refused);
  db.prepare('UPDATE operations SET state = ?').run(JSON.stringify({ protocol: { stage: 'delivery-ready' } }));
  const next = await start(second);
  next.release();
  db.close();
  await fs.rm(join(dir, 'purchases.sqlite'));
  await assert.rejects(start(second), refused);
});

test('matching cancellation and handoff copies still need a valid saved nonce fence', async () => {
  const { matchesHandoffNonce } = await import('../../scripts/testnet-buy/paid-orders.mjs');
  const matches = (nonceFence, expectedNonce) => matchesHandoffNonce(
    { nonceFence, expectedNonce }, { nonceFence, expectedNonce }, { nonceFence });
  assert.equal(matches(0, 1), true);
  assert.equal(matches(4, 5), true);
  assert.equal(matches(4, 6), false);
  for (const fence of [null, -1, 0.5, '4', Number.MAX_SAFE_INTEGER]) {
    assert.equal(matches(fence, fence + 1), false);
  }
  assert.equal(matchesHandoffNonce({ nonceFence: 4, expectedNonce: 5 },
    { nonceFence: 4, expectedNonce: 5 }, { nonceFence: 3 }), false);
});
