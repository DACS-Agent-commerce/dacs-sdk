import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { compositeVerificationAddress } from '@kynesyslabs/dacs';
import { readSellerSessionKey } from '../../packages/dacs-seller/src/cli/session-key.mjs';
import { createWireSellerContextRoute as createRoute } from '../../packages/dacs-seller/src/dacs/seller-context-route.mjs';
import { createUnpaidReservation as createReservation } from '../../packages/dacs-seller/src/dacs/unpaid-reservation.mjs';
export * from '../../packages/dacs-seller/src/dacs/seller-context-route.mjs';
export * from '../../packages/dacs-seller/src/dacs/unpaid-reservation.mjs';

let reservation, afterAdmission, sweep;
export function createUnpaidReservation(inputs) {
  reservation = createReservation(inputs);
  return reservation;
}

// Deliver the operator's request at a deterministic boundary, after the
// actual acceptance transaction commits and before either Vet write.
export function createWireSellerContextRoute(input) {
  const original = input.admissionTransaction;
  sweep = () => original.sweep({ startup: false });
  return createRoute({ ...input, admissionTransaction: { ...original, async begin(request) {
    const result = await original.begin(request);
    if (afterAdmission) await afterAdmission(request.jobId);
    return result;
  } } });
}

function saved(world, jobId) {
  const db = new DatabaseSync(join(world.dataDirectory, 'transport', 'transport.sqlite'), { readOnly: true });
  try {
    const row = db.prepare(`SELECT c.record, a.state, a.rev, r.job AS opening, r.admission, p.profile FROM kit_context_admissions c
      JOIN kit_allocations a ON a.jobId = c.jobId
      JOIN kit_purchase_profiles p ON p.job = c.jobId
      LEFT JOIN kit_saved_requests r ON r.job = c.jobId
      WHERE c.jobId = ?`).get(jobId);
    assert.ok(row, 'missing saved profile, admission or allocation');
    return { context: JSON.parse(row.record), allocation: row.state, revision: row.rev,
      profile: JSON.parse(row.profile), opening: row.opening, admission: JSON.parse(row.admission) };
  } finally { db.close(); }
}

async function end(world, jobId, twoSided) {
  if (twoSided) {
    assert.deepEqual(await reservation.end(jobId), {
      ended: true, facts: { commitment: 'none', payment: 'none', attempt: 'none' },
    });
  } else {
    assert.deepEqual(await world.started.abortJob(jobId), { code: 'aborted' });
  }
}

export async function compensate({ world, service, accountId, auth, jobId, twoSided, links }) {
  const before = world.node.broadcasts.map(tx => tx.hash);
  let live, aborted, problem;
  afterAdmission = async id => {
    afterAdmission = null;
    try {
      assert.equal(id, jobId);
      live = saved(world, id);
      assert.equal(live.context.state, 'admitted');
      assert.equal(live.allocation, 'live');
      // Phase 0 keeps the profile alone. A two-sided opening must also
      // carry this buyer's admission for this job.
      assert.equal(live.opening, twoSided ? id : null);
      if (twoSided) {
        assert.equal(live.admission.jobId, id);
        assert.equal(live.admission.party, live.context.buyer);
        assert.equal(live.admission.role, 'buyer');
      } else assert.equal(live.admission, null);
      await end(world, id, twoSided);
      aborted = saved(world, id);
      assert.equal(aborted.context.state, 'aborted');
      assert.equal(aborted.context.compensation.proof, 'no-effect');
      const addresses = [live.context.buyer, world.signer.claim].map(party => compositeVerificationAddress(id, party));
      assert.deepEqual(aborted.context.compensation.evidence.map(e => e.address).sort(), addresses.sort());
      assert.equal(aborted.allocation, 'released');
      assert.equal(aborted.context.cleanup.releasePending, false);
    } catch (error) { problem = error; throw error; }
  };
  const error = await service.agreementContextAccept(auth).then(() => null, cause => cause);
  if (problem) throw problem;
  assert.ok(aborted, 'the seller never admitted this context');
  assert.ok(error, 'an aborted context must not lead to an agreement');
  await end(world, jobId, twoSided);
  assert.deepEqual(saved(world, jobId), aborted);
  if (twoSided) {
    assert.equal((await service.cancel({ accountId, operationId: auth.operationId })).cancelled, true);
  } else {
    // The authenticated phase 0 refusal already ends this purchase. A second
    // cancellation would be invalid (agreement-context-wired.test.mjs).
    assert.equal(error.code, 'context_job_closed');
    const db = new DatabaseSync(join(world.options.stateDir, 'purchases.sqlite'), { readOnly: true });
    try {
      const row = db.prepare('SELECT status, state FROM operations WHERE id = ? AND account_id = ? AND job_id = ?')
        .get(auth.operationId, accountId, jobId);
      assert.equal(row.status, 'agreement_rejected');
      const { protocol } = JSON.parse(row.state);
      assert.equal(protocol.stage, 'bootstrap-failed');
      assert.deepEqual(protocol.bootstrapEnd, { kind: 'failed-bootstrap', code: 'context_job_closed', status: 409 });
      assert.equal(protocol.planned, undefined);
    } finally { db.close(); }
  }
  await world.started.close();
  links?.relink();
  const encryptionKey = await readSellerSessionKey({ dataDirectory: world.dataDirectory,
    filePath: world.config.delegatedSessions.encryptionKeyPath });
  try {
    // The loopback transport retains this object. Point it at the reopened host.
    Object.assign(world.started, await world.start({ delegatedSessions: { encryptionKey } }));
  } finally { encryptionKey.fill(0); }
  await end(world, jobId, twoSided);
  assert.deepEqual(saved(world, jobId), aborted);
  links?.check(world);
  assert.deepEqual(world.node.broadcasts.map(tx => tx.hash), before);
  assert.deepEqual(world.nativeSignatures, []);
}

// Let the real periodic pass see the last millisecond of grace and then its end.
// No operator abort, buyer cancellation or substitute payment reader.
export async function expireReservation({ world, buyer, auth, prepared, restartBuyer }) {
  const { jobId } = prepared.terms.protocol;
  const before = world.node.broadcasts.map(tx => tx.hash);
  let ended, problem;
  const swept = Promise.withResolvers();
  afterAdmission = async id => {
    afterAdmission = null;
    const advance = world.clock.advance;
    world.clock.advance = () => {};
    try {
      assert.equal(id, jobId);
      const live = saved(world, id);
      assert.equal(live.context.state, 'admitted');
      assert.equal(live.allocation, 'live');
      assert.equal(live.admission.jobId, id);
      assert.equal(live.admission.party, live.context.buyer);
      assert.ok(live.context.delegationExpiresAt > Date.now());
      advance(live.context.delegationExpiresAt + 29999 - Date.now());
      await sweep();
      assert.deepEqual(saved(world, id), live);
      advance(1);
      await sweep();
      ended = saved(world, id);
      assert.equal(ended.context.state, 'aborted');
      assert.equal(ended.context.compensation.cause.code, 'context_delegation_grace');
      assert.equal(ended.context.compensation.proof, 'no-effect');
      assert.equal(ended.context.cleanup.releasePending, false);
      assert.equal(ended.allocation, 'released');
      await sweep();
      assert.deepEqual(saved(world, id), ended);
    } catch (error) { problem = error; throw error; }
    finally { world.clock.advance = advance; swept.resolve(); }
  };
  await assert.rejects(buyer.purchaseService.agreementContextAccept(auth));
  // The same clock ends the buyer's own read first; the seller's pass still runs to its end.
  if (afterAdmission === null) await swept.promise;
  if (problem) throw problem;
  assert.ok(ended);
  world.clock.advance(Math.max(0, Date.parse(prepared.expiresAt) - Date.now()));
  const replay = async current => {
    const result = await current.purchaseService.prepare(world.selection(current));
    assert.equal(result.created, false);
    assert.equal(result.operation.id, prepared.id);
    assert.equal(result.operation.status, 'expired');
  };
  await replay(buyer);
  await replay(buyer);
  const { reopen } = await import('./whole-restart-seller.mjs');
  await reopen(world);
  await sweep();
  assert.deepEqual(saved(world, jobId), ended);
  await replay(await restartBuyer());
  const db = new DatabaseSync(join(world.options.stateDir, 'purchases.sqlite'), { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT count(*) AS n FROM operation_events WHERE operation_id = ? AND type = 'expired'").get(prepared.id).n, 1);
  } finally { db.close(); }
  assert.deepEqual(world.node.broadcasts.map(tx => tx.hash), before);
  assert.deepEqual(world.nativeSignatures, []);
}

export async function checkPaid({ world, operation, jobId, txHash, restartBuyer }) {
  const paid = saved(world, jobId);
  assert.equal(paid.context.contextOutcome, 'success');
  const before = world.node.broadcasts.map(tx => tx.hash);
  world.clock.advance(Math.max(Date.parse(operation.expiresAt), paid.context.delegationExpiresAt + 30000) - Date.now() + 1);
  await sweep();
  const { reopen } = await import('./whole-restart-seller.mjs');
  await reopen(world);
  await sweep();
  const current = saved(world, jobId);
  assert.equal(current.context.state, 'settled');
  assert.equal(current.context.contextOutcome, 'success');
  assert.equal(current.context.compensation, null);
  const fresh = await restartBuyer();
  const { operation: retained } = await fresh.purchaseService.prepare({
    ...world.selection(fresh), idempotencyKey: 'TEST-after-compensation',
  });
  assert.equal(retained.id, operation.id);
  assert.equal(retained.status, 'settled_verified');
  assert.equal(retained.state.protocol.paymentEvidence.txHash, txHash);
  assert.deepEqual(world.nativeSignatures, [txHash]);
  assert.deepEqual(world.node.broadcasts.map(tx => tx.hash), before);
}
