// A two-sided purchase whose buyer is changed on the seller's own list, and what the simulated node was asked meanwhile.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createOwnListStore } from '../../packages/dacs-seller/src/dacs/own-list-store.mjs';

const QUESTION = 'getParticipantEnrollmentProof';

/** How often the node was asked for an enrollment. */
export const enrollmentQuestions = world => world.node.calls.filter(row => row.body?.params?.[0]?.message === QUESTION).length;

/** The operator's changes of `buyer` on the list of the running seller, each from a connection of its own. */
export function sellerList(world, buyer) {
  const change = work => {
    const db = new DatabaseSync(join(world.dataDirectory, 'transport', 'transport.sqlite'));
    try { return work(createOwnListStore({ db }), db); } finally { db.close(); }
  };
  const list = {
    add: () => change(own => own.add(buyer, Date.now())),
    remove: () => change(own => own.remove(buyer)),
    twice: () => change((_own, db) => db.prepare("INSERT INTO own_list (party, pin, added_at) SELECT party || '?v=1', pin, added_at FROM own_list WHERE party = ?").run(buyer)),
    otherRevision: () => change((_own, db) => db.prepare("UPDATE own_list SET pin = json_set(pin, '$.revision', 'TEST-other') WHERE party = ?").run(buyer)),
    unreadable: () => change((_own, db) => db.prepare("UPDATE own_list SET pin = 'TEST-damaged' WHERE party = ?").run(buyer)),
  };
  return list;
}

/** Whether `scenario` changes the list before the buyer's first request, and how. */
export const BEFORE_OPENING = Object.freeze({
  'list-none': 'remove', 'list-twice': 'twice', 'list-other-revision': 'otherRevision', 'list-unreadable': 'unreadable',
});

/** Nothing of an agreement or a payment was signed or written, and the node was not asked for an enrollment. */
export function assertNothingPaid(world, assertNotWritten) {
  assertNotWritten(world, ['Agreement', 'FinalityCommitmentRecord', 'native', 'SettlementEvidence', 'Deliverable']);
  assert.deepEqual(world.nativeSignatures, []);
  assert.equal(enrollmentQuestions(world), 0);
}

/**
 * The buyer's payment is on the chain. The seller reads it once while its result is not proven yet, so it records the payment and
 * delivers nothing. Then the operator removes the buyer. With `reported` false the operator removes the buyer before that report.
 */
export async function removeAfterPayment({ world, service, auth, txHash, list, reported, assertNotWritten }) {
  const prior = world.node.intercept;
  world.node.intercept = async row => {
    const call = row.body?.params?.[0];
    if (call?.message !== 'getTransactionProof' || call.data.hash !== txHash) return prior(row);
    return Response.json({ result: 409, response: { error: 'not_yet_committed' } }, { status: 409 });
  };
  if (!reported) list.remove();
  const report = service.reportWalletResult({ ...auth, txHash });
  const held = await report.catch(error => ({ error }));
  assert.notEqual(held.operation?.status, 'settled_verified');
  if (reported) list.remove();
  assertNotWritten(world, ['SettlementEvidence', 'Deliverable']);
  world.node.intercept = prior;
}
