// The buyer's own Vet record about the seller, kept in the purchase database.
import { types } from 'node:util';
import { OperationError } from '../client-errors.mjs';
import { purchaseStore } from '../seams/purchase-store-not-wired.mjs';

export const DIRECTED_VET_TABLE = `CREATE TABLE IF NOT EXISTS directed_vet_rows (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL CHECK (json_valid(value))
) STRICT;`;
// The one new column of `operations`: the operation id of the record, kept a second time.
export const DIRECTED_VET_MARK = 'vet_operation_id TEXT';
const SAVE_ROW = 'INSERT INTO directed_vet_rows (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value';
// This reads the status only. A purchase with `withdrawn_at` set is still `agreement_pending`: `purchaseOpen` refuses it.
const KEEP_ID = `UPDATE operations SET vet_operation_id = ? WHERE job_id = ? AND status = 'agreement_pending'
  AND vet_operation_id IS NULL`;

// Reserve null for an absent row. An empty object fails the core's row comparison even without a kept id.
function parseRow(value) {
  try { return JSON.parse(value) ?? {}; }
  catch { return {}; }
}

export function directedVetRows(db, store) {
  const read = (key) => {
    const row = db.prepare('SELECT value FROM directed_vet_rows WHERE key = ?').get(key);
    return row === undefined ? null : parseRow(row.value);
  };
  return Object.freeze({
    read,
    update: (key, change) => store.transaction(db, () => {
      const saved = read(key), next = change(saved);
      if (next === undefined) return saved;
      db.prepare(SAVE_ROW).run(key, JSON.stringify(next));
      return read(key);
    }),
    entries: () => db.prepare('SELECT key, value FROM directed_vet_rows ORDER BY key').all()
      .map(({ key, value }) => [key, parseRow(value)]),
  });
}

export function directedVetMark(db) {
  return Object.freeze({
    read(jobId) {
      const row = db.prepare('SELECT vet_operation_id AS kept FROM operations WHERE job_id = ?').get(jobId);
      // A missing purchase is an error. It never says that no record was made.
      if (row === undefined) throw new OperationError('not_found', 'the purchase of this Vet record is missing');
      return row.kept;
    },
    keep(jobId, operationId) {
      const { changes } = db.prepare(KEEP_ID).run(operationId, jobId);
      if (changes !== 1) throw new OperationError('invalid_state', 'the purchase takes no Vet record now');
    },
  });
}

// Only an answer of nothing is a yes. The rejection of a promise is taken here, so that it can't end the process.
function yes(answer) {
  if (answer === undefined) return;
  if (types.isPromise(answer)) Promise.prototype.then.call(answer, undefined, () => {});
  throw new TypeError('purchaseOpen and admitted say yes by returning nothing, and no by throwing');
}

// `purchaseOpen` and `admitted` say no, or that they can't tell, by throwing.
// `purchaseOpen` must also refuse a purchase whose `withdrawn_at` is set. A paid purchase gets the same "not open" as a
// closed one, so the caller never reads that error as "ended": it reads the purchase itself.
export function createBuyerDirectedVet({ createOwnRecord, db, store, purchaseOpen, admitted, sign, write, signatures, now }) {
  if (typeof admitted !== 'function') throw new TypeError('the buyer needs its own list to sign a Vet record');
  if ([store?.transaction, sign, write].some((port) => typeof port !== 'function')) {
    throw new TypeError('the buyer needs its store, its signer and its writer to make a Vet record');
  }
  const { transaction } = purchaseStore(store);
  return createOwnRecord('buyerAboutSeller', {
    rows: directedVetRows(db, { transaction }),
    mark: directedVetMark(db),
    jobOpen: (jobId) => yes(purchaseOpen(db, jobId)),
    allowed: (jobId) => yes(transaction(db, () => admitted(db, jobId))),
    sign, write, signatures, now,
  });
}
