import assert from 'node:assert/strict';
import { createPaymentCreateMarkers } from '../../src/dacs/payment-create-markers.mjs';
import { delivered } from './payment-command-store.mjs';

export function retainedCreate({ controls, db, row }, broadcast, mode) {
  const scope = controls.retained(), input = { jobId: row('payment').jobId, logicalAddress: scope.lane };
  const retained = { signedTransaction: 'TEST-retained', txHash: scope.hash }, broadcasts = [];
  if (!broadcast) db.exec('CREATE TABLE journal_meta (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE creates (logical_address TEXT, tx_hash TEXT, superseded_at INTEGER)');
  const markers = createPaymentCreateMarkers({ db, table: 'creates', journalId: scope.operationId });
  if (!broadcast) markers.keepPrepared(input, retained.txHash, mode);
  if (!broadcast) db.prepare('INSERT INTO creates VALUES (?, ?, NULL)').run(scope.lane, retained.txHash);
  controls.retained = () => markers.readWithheldCreateScope({ ...input, expectedJournalId: scope.operationId });
  const signal = new AbortController().signal;
  const send = markers.markedSend({
    activeRig: () => false, network: { assertWrite() {} }, locked: run => run(), approvalWait: signal,
    assertLiveRow: ({ txHash }) => assert.equal(txHash, retained.txHash), readTimeoutMs: 10000,
    withDeadline: run => run(signal), broadcast: broadcast ?? (value => broadcasts.push(value)),
  });
  const deliver = async () => {
    const { marker } = markers.sendDecision(input, { live: retained, applied: false }, scope, 'delegated');
    const answer = await send(retained, () => {}, input, undefined, marker);
    return broadcast ? answer : delivered;
  };
  return { broadcasts, deliver };
}
