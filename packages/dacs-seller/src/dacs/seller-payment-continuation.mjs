// Only the exact request returned to the seller's payment pass carries its predecessor.
// A buyer's request follows ordinary nonce accounting, including on a retry.
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { inspectWireOperation, wireOperationId } from '@kynesyslabs/dacs/wire';
import { SellerTransportError } from './seller-transport-auth.mjs';

const prepared = new WeakMap();
const unpublished = JSON.stringify({ kind: 'not-published' });
const replay = () => { throw new SellerTransportError('peer_request_replayed', 409); };

export const sellerPayment = Object.freeze({
  prepare(request, wire, view, commands, ready) {
    prepared.set(request, { accounting: wire.store?.reservationAccounting, journal: wire.journal, view, commands, ready });
  },
  boundTo(request, directory) {
    return directory !== undefined && prepared.get(request)?.journal.directory === directory;
  },
  owns(request, accounting) {
    return prepared.get(request)?.accounting === accounting && accounting !== undefined;
  },

  // Under the operation mutex and BEGIN IMMEDIATE. Preserve the charge and its timestamp.
  // Startup can also have classified an unfinished charge at its second revision.
  continueWithin(store, input, key, requestHash, at, maxRecords) {
    const { get, run, ledger } = store;
    const { payload, route, operationId, paymentTx, checkCapacityWithin } = input;
    const { journal, view, commands, ready } = prepared.get(payload);
    // The first report of this hash can be another job's. The exact reservation belongs to this job.
    const row = get(`SELECT r.state, r.rev, x.result, t.jobId, t.operationId FROM kit_reservations r
      LEFT JOIN kit_reservation_results x ON x.key = r.key
      JOIN kit_payment_transactions t ON t.tx = ?
      WHERE r.key = ? AND r.requestHash = ? AND r.jobId = ? AND r.operationId = ? AND r.route = ?
        AND r.buyer = ? AND r.class = 'general' AND r.allocationId IS NULL
        AND NOT EXISTS (SELECT 1 FROM kit_payment_attempts WHERE key = r.key)`,
    paymentTx, key, requestHash, payload.jobId, operationId, route, payload.buyer);
    if (!row || row.operationId !== wireOperationId({ ...payload, jobId: row.jobId })) replay();
    const classified = row.state === 'reserving' && row.rev === 2 && row.result === unpublished;
    if (!classified && !(row.result === null && ((row.state === 'reserving' && row.rev === 1) ||
        (row.state === 'refused' && row.rev === 2)))) replay();
    if (commands.ofJob(payload.jobId).some(({ envelope }) => JSON.parse(envelope).payload.nonce === payload.nonce)) replay();
    if (!ready()) throw new SellerTransportError('seller_effect_pending', 503);
    if (lstatSync(join(journal.directory, `k-${key}`), { throwIfNoEntry: false }) !== undefined) replay();
    const current = inspectWireOperation(journal, payload);
    if (current.state !== view.state || current.attempt !== view.attempt || current.requestHash !== view.requestHash ||
        current.binding !== view.binding || current.leaseUntil !== view.leaseUntil) replay();

    // A refused row can have aged out of general capacity. Its return must still fit.
    if (!ledger.reservationCountedWithin(key, at)) {
      if (ledger.recordCountWithin(at) >= maxRecords || checkCapacityWithin({ get, run, payload, route, operationId, at }).class !== 'general') {
        throw new SellerTransportError('peer_store_capacity', 503);
      }
    }
    if (classified) run('DELETE FROM kit_reservation_results WHERE key = ? AND result = ?', key, unpublished);
    const reset = run(`UPDATE kit_reservations SET state = 'reserving', code = NULL, rev = 1
      WHERE key = ? AND state = ? AND rev = ?`, key, row.state, row.rev);
    if (reset.changes !== 1) throw new SellerTransportError('peer_reconciliation_conflict', 503);
  },
});
