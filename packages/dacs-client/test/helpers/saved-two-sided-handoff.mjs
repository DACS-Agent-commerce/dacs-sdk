// The public fixture issues an ordinary handoff. For readback of a saved
// two-sided order the terms, approval and handoff must all name that order.
import assert from 'node:assert/strict';
import { contentHash } from '@kynesyslabs/dacs';
import { purchaseCommitment } from '../../src/dacs/retained-native-lane-proof.mjs';

// `extra` holds further members of the handoff event, as the start of the payment proof.
export function savedTwoSidedHandoff(w, p, extra = {}) {
  const { operationId } = p;
  const { terms } = w.operation(p);
  const { data } = w.history(p).find(event => event.type === 'payment_handoff');
  terms.protocol.partyCheck = 'two-sided';
  const hash = contentHash(terms);
  const update = (sql, ...args) => assert.equal(w.db.prepare(sql).run(...args, operationId).changes, 1);
  update('UPDATE operations SET terms = ?, terms_hash = ? WHERE id = ?', JSON.stringify(terms), hash);
  update('UPDATE approvals SET terms_hash = ? WHERE operation_id = ?', hash);
  const commitment = purchaseCommitment(w.operation(p));
  update("UPDATE operation_events SET data = ? WHERE type = 'payment_handoff' AND operation_id = ?", JSON.stringify({ ...data, ...extra, commitment }));
  return p;
}

// No activation height on this fixture network. Use the same rule after restart.
export function readbackService(w) {
  return w.serviceWith(w.protocol, { purchaseChecks: { finalResultFrom: 'not-active' } });
}

// Retain the wallet's pre-inclusion transaction in both rows. Only the
// later node answer can give it a confirmed status and block number.
export async function recordPayment(w, payment) {
  const { issuedTransfer, laneFor, intentFor } = await import('./unpaid-world.mjs');
  const tx = { ...payment, status: '', blockNumber: null };
  const row = issuedTransfer('broadcast-accepted', tx, await w.native.source.observeBinding());
  await w.durable.put(laneFor(row), row);
  await w.durable.put(intentFor(row), row);
  return row;
}
