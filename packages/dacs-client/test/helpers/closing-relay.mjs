// A stand-in for the host's half of a payment that its relay began: one durable row per purchase in the relay file, written when
// the relay takes the first signed step and closed once. `signedLane` reads it and `closePayment` closes and rechecks it, each
// synchronously and with the exact answers the protocol takes; anything out of order throws.

/** The relay takes the first signed step of this purchase's payment. */
export function beginPayment(world, operationId) {
  const db = (world.relayDb?.() ?? world);
  db.exec('CREATE TABLE IF NOT EXISTS TEST_relay (operation_id TEXT PRIMARY KEY, closed INTEGER NOT NULL)');
  db.prepare('INSERT INTO TEST_relay VALUES (?, 0)').run(operationId);
}
const rowOf = (db, operationId) => db.prepare('SELECT * FROM TEST_relay WHERE operation_id = ?').get(operationId);

/** The protocol's relay reader: `signed` from the first signed step on, also once the payment is closed. */
export const signedLane = (world, { operationId }) => (rowOf((world.relayDb?.() ?? world), operationId) ? 'signed' : 'unsigned');

// Whether the caller holds a transaction open: another one cannot begin inside it.
function insideTransaction(db) {
  try { db.exec('BEGIN'); } catch { return true; }
  db.exec('ROLLBACK');
  return false;
}

/** The protocol's close: `close` commits by itself, `finish` runs inside the caller's status transaction. `committed()` runs after the first. */
export function closePayment(world, { step, operationId, ownEntry }, committed = () => {}) {
  if (insideTransaction(world.db ?? world) !== (step === 'finish')) throw new Error('TEST-step-out-of-place');
  const db = (world.relayDb?.() ?? world);
  const closed = rowOf(db, operationId)?.closed === 1;
  if (!closed && (step !== 'close' || ownEntry !== null)) throw new Error('TEST-not-closed');
  if (step === 'finish') return 'checked';
  if (!closed) db.prepare('UPDATE TEST_relay SET closed = 1 WHERE operation_id = ?').run(operationId);
  committed();
  return 'closed';
}
