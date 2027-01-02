// The owner's own spending limits for one wallet, and the one count that every paid write of that wallet uses: a fixed price
// and a talked price alike. Both live in one file outside the purchase stores, because each purchase can have its own store.
// Each change is one SQLite write transaction, so two programs with the same file can never go over a limit together.
import { closeSync, constants, fsyncSync, lstatSync, openSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** The day of the day limit: the last 24 hours, so no hour of the day counts twice or not at all. */
export const OWNER_DAY_MS = 86_400_000;
const PAYMENT = 'payment';
const CREATE = 'create:';
const POSITIVE = /^[1-9][0-9]*$/;
const NATURAL = /^(0|[1-9][0-9]*)$/;
const WALLET = /^0x[0-9a-f]{64}$/;
const SCHEMA = `CREATE TABLE IF NOT EXISTS owner_limits (
  wallet TEXT PRIMARY KEY NOT NULL, day_os TEXT NOT NULL, purchase_os TEXT NOT NULL, fee_os TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS owner_spending (
  operation_id TEXT NOT NULL, write_key TEXT NOT NULL, wallet TEXT NOT NULL, amount_os TEXT NOT NULL, fee_os TEXT NOT NULL, at INTEGER NOT NULL,
  PRIMARY KEY (operation_id, write_key)
) STRICT;`;

const refusal = (code, message, cause) => Object.assign(new Error(message, cause && { cause }), { code });
const unreadable = cause => refusal('owner_limits_unreadable', 'The saved spending limits could not be read. Nothing was signed.', cause);

/** The one place of the limits of a keystore wallet: beside the keystore itself, so no command needs to be told where they are. */
export const ownerLimitsFile = keystorePath => realpathSync(keystorePath) + '.limits.sqlite';

function openFile(file) {
  if (typeof file !== 'string' || !isAbsolute(file)) throw new TypeError('owner_limits_file_invalid');
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info) throw refusal('owner_limits_missing', 'No spending limits are saved. Nothing was signed.');
  if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0) throw unreadable();
  let db;
  try {
    db = new DatabaseSync(file);
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA synchronous = EXTRA;');
    return db;
  } catch (cause) { db?.close(); throw unreadable(cause); }
}

function write(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

function checkWallet(wallet) {
  if (typeof wallet !== 'string' || !WALLET.test(wallet)) throw new TypeError('owner_limits_wallet_invalid');
}

/** Saves the three limits of one wallet, each a positive OS amount as text. What was already counted stays counted. */
export function saveOwnerLimits({ file, wallet, dayOs, purchaseOs, feeOs }) {
  checkWallet(wallet);
  if (![dayOs, purchaseOs, feeOs].every(value => typeof value === 'string' && POSITIVE.test(value))
    || BigInt(purchaseOs) > BigInt(dayOs) || BigInt(feeOs) > BigInt(purchaseOs)) {
    throw refusal('owner_limits_invalid', 'Each limit must be more than 0. The fees must fit in the limit for one purchase, and one purchase in the limit for a day.');
  }
  if (typeof file !== 'string' || !isAbsolute(file)) throw new TypeError('owner_limits_file_invalid');
  if (!lstatSync(file, { throwIfNoEntry: false })) {
    closeSync(openSync(file, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600));
    const parent = openSync(dirname(file), 'r');
    try { fsyncSync(parent); } finally { closeSync(parent); }
  }
  const db = openFile(file);
  try {
    write(db, () => {
      db.exec(SCHEMA);
      db.prepare(`INSERT INTO owner_limits (wallet, day_os, purchase_os, fee_os) VALUES (?, ?, ?, ?)
        ON CONFLICT (wallet) DO UPDATE SET day_os = excluded.day_os, purchase_os = excluded.purchase_os, fee_os = excluded.fee_os`)
        .run(wallet, dayOs, purchaseOs, feeOs);
    });
  } finally { db.close(); }
}

/**
 * Opens the saved limits of one wallet. `remaining(operationId)` is what the owner still allows now for this purchase, without the
 * purchase's own payment. `reserve` counts one paid write before it is signed, or throws. `release` frees the payment of a purchase
 * that ended unpaid; the caller has that proof. A missing or unreadable limit throws, here and in every later call.
 */
export function openOwnerLimits({ file, wallet, now = Date.now }) {
  checkWallet(wallet);
  const db = openFile(file);

  function facts(operationId, writeKey) {
    let row, rows, at;
    try {
      row = db.prepare('SELECT day_os, purchase_os, fee_os FROM owner_limits WHERE wallet = ?').get(wallet);
      rows = db.prepare('SELECT operation_id, write_key, amount_os, fee_os, at FROM owner_spending WHERE wallet = ?').all(wallet);
      at = now();
    } catch (cause) { throw unreadable(cause); }
    if (!row) throw refusal('owner_limits_missing', 'No spending limits are saved for this wallet. Nothing was signed.');
    if (!Number.isSafeInteger(at) || at < 0 || !Object.values(row).every(value => POSITIVE.test(value))
      || !rows.every(saved => NATURAL.test(saved.amount_os) && NATURAL.test(saved.fee_os))) throw unreadable();
    let day = 0n, purchase = 0n, fees = 0n;
    for (const saved of rows) {
      const own = saved.operation_id === operationId;
      if (own && saved.write_key === writeKey) continue;
      const fee = BigInt(saved.fee_os), total = BigInt(saved.amount_os) + fee;
      // A clock that went back never frees anything.
      if (saved.at > at - OWNER_DAY_MS) day += total;
      if (own) { purchase += total; fees += fee; }
    }
    const left = (limit, used) => BigInt(limit) > used ? BigInt(limit) - used : 0n;
    return { at, day: left(row.day_os, day), purchase: left(row.purchase_os, purchase), fee: left(row.fee_os, fees) };
  }

  function remaining(operationId) {
    const left = facts(operationId, PAYMENT);
    return { dayRemainingOs: String(left.day), purchaseRemainingOs: String(left.purchase), remainingFeeOs: String(left.fee) };
  }

  function reserve({ operationId, writeKey = PAYMENT, amountOs, feeOs }) {
    if (![operationId, writeKey].every(value => typeof value === 'string' && value) || ![amountOs, feeOs].every(value => typeof value === 'string' && NATURAL.test(value))) {
      throw unreadable();
    }
    return write(db, () => {
      // Upgrade a previous reservation for this address inside the same transaction as the retry.
      if (writeKey.startsWith(CREATE)) {
        const address = writeKey.slice(CREATE.length);
        if (address !== PAYMENT) {
          // Two programs of different versions can have counted this write under both names. Equal counts are one and the same;
          // different ones are not guessed at.
          const counted = key => db.prepare('SELECT wallet, amount_os, fee_os FROM owner_spending WHERE operation_id = ? AND write_key = ?').get(operationId, key);
          const before = counted(address), named = counted(writeKey);
          if (named && before?.wallet === wallet && before.amount_os === '0') {
            if (named.wallet !== wallet || named.amount_os !== '0' || named.fee_os !== before.fee_os) throw unreadable();
            db.prepare('DELETE FROM owner_spending WHERE operation_id = ? AND write_key = ?').run(operationId, address);
          }
          db.prepare("UPDATE owner_spending SET write_key = ? WHERE operation_id = ? AND wallet = ? AND write_key = ? AND amount_os = '0'")
            .run(writeKey, operationId, wallet, address);
        }
      }
      const left = facts(operationId, writeKey), fee = BigInt(feeOs), total = BigInt(amountOs) + fee;
      if (fee > left.fee) throw refusal('owner_limit_fee', 'This would go over your limit for fees. Nothing was signed.');
      if (total > left.purchase) throw refusal('owner_limit_purchase', 'This would go over your limit for one purchase. Nothing was signed.');
      if (total > left.day) throw refusal('owner_limit_day', 'This would go over your limit for a day. Nothing was signed.');
      db.prepare(`INSERT INTO owner_spending (operation_id, write_key, wallet, amount_os, fee_os, at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (operation_id, write_key) DO UPDATE SET amount_os = excluded.amount_os, fee_os = excluded.fee_os, at = excluded.at`)
        .run(operationId, writeKey, wallet, amountOs, feeOs, left.at);
    });
  }

  function release(operationId) {
    write(db, () => db.prepare('DELETE FROM owner_spending WHERE operation_id = ? AND write_key = ? AND wallet = ?').run(operationId, PAYMENT, wallet));
  }

  try { facts(''); } catch (error) { db.close(); throw error; }
  return Object.freeze({ remaining, reserve, release, close: () => { if (db.isOpen) db.close(); } });
}

/** The count of one paid write from the wallet's own preview: a transfer is the payment, anything else is only fees. */
export function writeOf({ content } = {}) {
  const total = content?.debit?.totalOs, transfer = content?.action === 'native DEM transfer', amount = transfer ? content.amountOs : '0';
  if (![total, amount].every(value => typeof value === 'string' && NATURAL.test(value)) || BigInt(total) < BigInt(amount)
    || (!transfer && (typeof content?.logicalAddress !== 'string' || !content.logicalAddress))) throw unreadable();
  return { writeKey: transfer ? PAYMENT : CREATE + content.logicalAddress, amountOs: amount, feeOs: String(BigInt(total) - BigInt(amount)) };
}
