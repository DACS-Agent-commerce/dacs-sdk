// Classifies a purchase SQLite store before statements are prepared, so an empty or partially initialized
// store runs PURCHASE_STATE_SCHEMA before createPurchaseOperations while populated or unreadable stores refuse,
// and verifies the directory's wallet journal holds no signed, issued or sent transaction before treating a store as empty.
import * as nodeFs from 'node:fs/promises';
import { join } from 'node:path';
import { readDurableWalletJournalUsage } from '@kynesyslabs/dacs-client/wallet/durable-journal';

const JOURNAL_FILE = 'wallet-journal.sqlite';
const PRE_OPERATIONS_TABLES = new Set(['dacs_purchase_network', 'accounts', 'challenges']);
const PURCHASE_DATA_TABLES = [
  'operations', 'operation_events', 'approvals', 'write_coordinates', 'wallet_nonce_consumptions',
  'directed_vet_rows', 'identity_challenges', 'identity_refusals', 'credential_reads',
  'credential_passes', 'checked_record_starts', 'checked_record_proofs', 'own_list', 'credential_ages',
];
// Public chain data of the background block reading. Its rows say nothing about a purchase.
const CHAIN_DATA_TABLES = ['checked_blocks', 'block_catch_up', 'checked_block_refresh'];
const SCHEMA_TABLES = new Set([...PRE_OPERATIONS_TABLES, ...PURCHASE_DATA_TABLES, ...CHAIN_DATA_TABLES]);
const ISSUED_OR_SENT_PREFIXES = ['devnet/native-transfer/', 'devnet/native-wallet/', 'sr2/wallet/', 'sr2/adapter/', 'eb/'];

const refusal = (code, message, options) => Object.assign(new Error(message, options), { code });

/**
 * classifyPurchaseStoreEmptiness(db) returns:
 * - 'no-tables' when no user tables exist or only a schema prefix before `operations` exists,
 * - 'no-operations' when `operations` exists with zero rows, no dependent table has rows and every table is known (rows of
 *   public chain data do not count),
 * - 'non-empty' when any purchase row, dependent row, unknown table, or non-prefix table set exists.
 * SQLite read errors propagate so an unreadable store is never treated as empty.
 */
export function classifyPurchaseStoreEmptiness(db) {
  const tables = db.prepare("SELECT name FROM main.sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map((row) => row.name);
  if (tables.length === 0) return 'no-tables';
  if (tables.some((name) => !SCHEMA_TABLES.has(name))) return 'non-empty';
  if (!tables.includes('operations')) {
    return tables.every((name) => PRE_OPERATIONS_TABLES.has(name)) ? 'no-tables' : 'non-empty';
  }
  for (const name of PURCHASE_DATA_TABLES) {
    if (!tables.includes(name)) continue;
    if (db.prepare(`SELECT 1 FROM main.${name} LIMIT 1`).get() !== undefined) return 'non-empty';
  }
  return 'no-operations';
}

function rowHasTransactionEvidence(key, value) {
  if (typeof key !== 'string') return true;
  if (key.startsWith('devnet/signer-reservation/')) {
    if (value === null || typeof value !== 'object') return true;
    const hasActive = value.active !== null && value.active !== undefined;
    const hasClosed = value.closedBlocks !== null && value.closedBlocks !== undefined
      && typeof value.closedBlocks === 'object' && Object.keys(value.closedBlocks).length > 0;
    const hasFloor = typeof value.floor === 'number' && value.floor > 0;
    return hasActive || hasClosed || hasFloor;
  }
  if (ISSUED_OR_SENT_PREFIXES.some((prefix) => key.startsWith(prefix))) return true;
  if (value !== null && typeof value === 'object') {
    if ('signedTransaction' in value || 'signed' in value || 'txHash' in value) return true;
    if (typeof value.stage === 'string' && value.stage !== 'none') return true;
  }
  return true;
}

const unreadableJournalRefusal = (cause) => refusal(
  'wallet_journal_unreadable',
  'The wallet journal cannot be read while the purchase database is empty; a payment may already have been sent. Check the wallet\'s payments before starting any new purchase.',
  cause === undefined ? undefined : { cause },
);

/**
 * assertWalletJournalAllowsEmptyStore(stateDir, fsOps) reads `<stateDir>/wallet-journal.sqlite` without modifying it
 * and throws `wallet_journal_not_empty` or `wallet_journal_unreadable` (both noting that a payment may
 * have been sent and naming the wallet's payments) unless the journal is absent or cleanly readable with no signed, issued or sent transaction.
 */
export async function assertWalletJournalAllowsEmptyStore(stateDir, fsOps = nodeFs) {
  const journalPath = join(stateDir, JOURNAL_FILE);
  const lstat = fsOps.lstat ?? nodeFs.lstat;
  let info;
  try {
    info = await lstat(journalPath);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw unreadableJournalRefusal(error);
    try {
      await lstat(`${journalPath}-wal`);
    } catch (walError) {
      if (walError?.code === 'ENOENT') return;
      throw unreadableJournalRefusal(walError);
    }
    throw unreadableJournalRefusal();
  }
  if (!info.isFile()) throw unreadableJournalRefusal();
  let usage;
  try {
    usage = readDurableWalletJournalUsage({ path: journalPath, describe: rowHasTransactionEvidence });
  } catch (cause) {
    throw unreadableJournalRefusal(cause);
  }
  if (!Array.isArray(usage?.rows)) throw unreadableJournalRefusal();
  if (usage.rows.some((row) => row.facts === true)) {
    throw refusal(
      'wallet_journal_not_empty',
      'The wallet journal holds a signed, issued or sent transaction while the purchase database is empty; a payment may already have been sent. Check the wallet\'s payments before starting any new purchase.',
    );
  }
}
