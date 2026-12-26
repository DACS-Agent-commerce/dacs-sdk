// Classifies a purchase SQLite store before statements are prepared, so an empty or partially initialized
// store runs PURCHASE_STATE_SCHEMA before createPurchaseOperations while populated or unreadable stores refuse.

const SCHEMA_TABLES = new Set([
  'dacs_purchase_network',
  'accounts',
  'challenges',
  'operations',
  'operation_events',
  'approvals',
  'write_coordinates',
  'wallet_nonce_consumptions',
]);
const PRE_OPERATIONS_TABLES = new Set(['dacs_purchase_network', 'accounts', 'challenges']);
const PURCHASE_DATA_TABLES = ['operations', 'operation_events', 'approvals', 'write_coordinates', 'wallet_nonce_consumptions'];

/**
 * classifyPurchaseStoreEmptiness(db) returns:
 * - 'no-tables' when no user tables exist or only a schema prefix before `operations` exists,
 * - 'no-operations' when `operations` exists with zero rows and no dependent or unknown tables have rows,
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
