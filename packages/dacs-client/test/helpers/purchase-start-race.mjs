import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { inTransaction } from './sqlite-engine-floor.mjs';
import { DatabaseSync } from 'node:sqlite';

const [, file, side, root, action, message] = process.argv;
if (action === 'race') registerHooks({ resolve(name, context, next) {
  if (name !== '@kynesyslabs/dacs/wire' || !/\/(buyer-start|seller-start|seller-state-lock|durable-journal)\.mjs$/.test(context.parentURL)) return next(name, context);
  const source = "export * from '" + next(name, context).url + "'; export const TP1_PROFILE_REVISIONS = Object.freeze([]);";
  return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
} });

const { digest, edit, paths, transport, refusal } = await import('./purchase-start-files.mjs');
const { acquireSellerStateLock, SELLER_STATE_LOCK_FILE } = await import('../../../dacs-seller/src/devnet-demo/seller-state-lock.mjs');
const { createCoordinateStore } = await import('../../src/dacs/wallet-transactions.mjs');
const [purchases, journal] = paths(root);
const empty = ['empty', 'create', 'testnet-empty'].includes(side);
const wallet = join(root, 'wallet.journal');

let saved;
function pay() {
  const rival = spawnSync(process.execPath, [file, side, root, 'pay'], { encoding: 'utf8' });
  if (side === 'seller') assert.equal(rival.status, 0, rival.stderr);
  else assert.equal(rival.signal, 'SIGKILL', rival.stderr);
  saved = digest(root);
}

function savePayment(db) {
  const { id, terms } = db.prepare("SELECT id, terms FROM operations WHERE status='agreement_pending'").get();
  const { network, buyer, seller } = JSON.parse(terms);
  createCoordinateStore({ db }).save({ operationId: id, kind: 'payment', network, from: buyer.wallet, target: seller.payee,
    amountOs: '1', nonceFence: 1, expectedNonce: 2, payload: { amount: '1' } });
  process.kill(process.pid, 'SIGKILL');
}

async function openBuyer() {
  const execute = DatabaseSync.prototype.exec;
  let schema = false;
  DatabaseSync.prototype.exec = function (sql) {
    if (sql.includes('CREATE TABLE IF NOT EXISTS accounts')) {
      if (side !== 'create' && side !== 'resume') assert.fail('unexpected schema write');
      assert.equal(inTransaction(this), true);
      schema = true;
    }
    if (side === 'switch' && sql.includes('synchronous=FULL')) pay();
    if (side === 'testnet-empty' && sql === 'BEGIN EXCLUSIVE') {
      fs.writeFileSync(journal, 'TEST');
      saved = digest(root);
    }
    if (side === 'empty' && sql === 'BEGIN EXCLUSIVE') {
      fs.writeFileSync(wallet, 'TEST');
      saved = digest(root);
    }
    const result = execute.call(this, sql);
    if (side === 'testnet' && sql === 'PRAGMA synchronous = EXTRA' || side === 'mode' && sql.includes('synchronous=FULL')) pay();
    if (['create', 'resume'].includes(side) && sql.includes('journal_mode=WAL')) {
      assert.equal(schema, true);
      assert.equal(inTransaction(this), false);
      process.kill(process.pid, 'SIGKILL');
    }
    return result;
  };
  if (side === 'testnet' || side === 'testnet-empty') {
    const { openBuyerState } = await import('../../../../scripts/testnet-buy/buyer.mjs');
    return openBuyerState({ stateDir: root, mode: 'buy', twoSided: true });
  }
  const { readSync } = fs;
  fs.readSync = function (fd, ...args) {
    if (!saved && fd === 3 && side === 'buyer') pay();
    return readSync(fd, ...args);
  };
  syncBuiltinESMExports();
  const { composeBuyer } = await import('../../../../scripts/qualification-client-driver.mjs');
  const { networkIdentityRecord } = await import('../../src/util/network-selection.mjs');
  if (!empty) fs.renameSync(journal, wallet);
  const configPath = join(root, 'config'), publicOrigin = 'https://buyer.test', listingId = 'TEST-listing';
  const trustedNode = { chainIdentity: networkIdentityRecord().chainIdentity, publicKey: Buffer.alloc(32, 7).toString('base64url') };
  fs.writeFileSync(configPath, JSON.stringify({ buyerKeystorePath: join(root, 'unused'), buyerAddress: 'TEST', buyerPassphraseFd: '3',
    durableStoreDir: root, chainRpcOrigin: publicOrigin, directoryOrigin: publicOrigin, publicOrigin, listingId, trustedNode, buyerMandateCapOs: '1', paymentInclusionMarginMs: 180_000 }));
  return composeBuyer({ configPath, stopped: () => false, input: { buyerPublicOrigin: publicOrigin, listing: { listingId },
    // Only a two-sided start asks the start check.
    terms: { protocol: { partyCheck: 'two-sided' } } } });
}

if (side !== 'seller') {
  if (action === 'setup') {
    const { saveBuyer } = await import('./purchase-start-buyer.mjs');
    const { PUBLIC_PROFILE } = await import('../../../dacs-seller/test/helpers/wire-authority-fixture.mjs');
    await saveBuyer(root, ['finished', 'unpaid'], PUBLIC_PROFILE);
    process.kill(process.pid, 'SIGKILL');
  }
  if (action === 'pay') edit(purchases, savePayment);
  await assert.rejects(openBuyer(), { code: refusal.code, message });
  assert.ok(saved);
  assert.deepEqual(digest(root), saved);
  if (empty) assert.equal(fs.existsSync(purchases), false);
  else assert.equal(edit(purchases, db => db.prepare('SELECT count(*) AS n FROM write_coordinates').get().n), 2);
} else if (action === 'pay') {
  const lock = await acquireSellerStateLock(root);
  try {
    edit(transport(root), db => {
      const { job } = db.prepare('SELECT job FROM kit_purchase_profiles').get();
      db.prepare('INSERT INTO kit_payment_transactions VALUES (?,?,?)').run('TEST-transfer', job, 'TEST-payment');
    });
  } finally { lock.release(); }
} else {
  // The clock runs inside the scan's SQLite locks. Compete after that scan, just before lock publication.
  const { openSync } = fs, lock = join(fs.realpathSync(root), SELLER_STATE_LOCK_FILE);
  fs.openSync = function (path, flags, ...args) {
    if (!saved && flags === 'wx' && path.startsWith(lock + '.')) pay();
    return openSync(path, flags, ...args);
  };
  syncBuiltinESMExports();
  await assert.rejects(acquireSellerStateLock(root), { code: refusal.code, message });
  assert.ok(saved);
  assert.deepEqual(digest(root), saved);
  assert.equal(edit(transport(root), db => db.prepare('SELECT count(*) AS n FROM kit_payment_transactions').get().n), 1);
}
