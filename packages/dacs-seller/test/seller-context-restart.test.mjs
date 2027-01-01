import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createOwnRecord, expectedEvaluations, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, wireOperationBinding, wireOperationId, wireRequestHash } from '@kynesyslabs/dacs/wire';
import { createContextRestart } from '../src/dacs/seller-context-restart.mjs';
import { requestNonceKey } from '../src/dacs/refused-payment-reports.mjs';
import { buyer as customer, seller as host, NOW, JOB as jobId } from './helpers/protocol-fixture.mjs';
import { inCodeSessionRegistry } from './helpers/session-registry-fixture.mjs';
import { FIXTURE_PROFILE } from './helpers/wire-authority-fixture.mjs';
import { receiptFor } from './helpers/vet-receipt.mjs';

test('a restarted context needs proof of no write and finishes only its saved decision once', async t => {
  const seller = host.claim, buyer = customer.claim, path = DACS_SELLER_HTTP_PATHS.context;
  const session = { job: jobId, parties: { seller, buyer }, profile: sha256Hex('profile'), chain: sha256Hex('chain') };
  const did = { requirementVersion: '1', required: [{ scheme: 'did', verificationRequired: false }], primaryClaimSelector: 'did' };
  const requirements = { sellerAboutBuyer: did, buyerAboutSeller: did };
  const bundle = { bundleVersion: '1', presentedBy: buyer, presentedAt: NOW, sessionNonce: sha256Hex('nonce'),
    claims: [{ ref: buyer }], presentation: { kind: 'per-claim', signatures: [{ ref: buyer, signature: 'A'.repeat(86) }] } };
  let mark = null, row = null, unsigned = false;
  const calls = [];
  let finality = null;
  const writtenReceipt = ({ logicalAddress, record }) => finality && { ...receiptFor(record), logicalAddress, state: finality };
  const open = () => createOwnRecord('sellerAboutBuyer', {
    rows: { update: (_key, change) => (row = change(row) ?? row) },
    mark: { read: () => mark, keep: (_job, id) => { mark = id; } },
    now: () => NOW, allowed() {}, jobOpen() {},
    signatures: { resolvePublicKey: () => seller, verify: () => true },
    sign({ operationId, lastCheck }) { lastCheck(); calls.push(operationId); return new Uint8Array(64); },
    write({ record }) { calls.push(record.jobId); return null; }, recover: writtenReceipt,
  });
  const { row: original } = await open().decide({ session, requirements, registry: await inCodeSessionRegistry(jobId),
    presented: { for: expectedEvaluations(session, requirements).evaluations.sellerAboutBuyer, challenge: sha256Hex('challenge'), bundle } });
  assert.equal(original.body.overallDecision, 'pass');
  const request = { version: '1', kind: 'request', method: 'POST', path, buyer, seller, jobId, profile: FIXTURE_PROFILE,
    listingPin: { listingId: 'test', version: 1, contentHash: sha256Hex('listing') }, agreementHash: sha256Hex('scope'),
    bodyHash: sha256Hex('body'), nonce: 'A'.repeat(43), expiresAt: NOW + 1000 };
  const view = { state: 'pending', attempt: 0, binding: wireOperationBinding(request), requestHash: wireRequestHash(request) };
  const admission = { jobId, seller, buyer, state: 'running', rev: 3, contextBinding: view.binding, delegationExpiresAt: NOW + 1000,
    attempt: 0, attemptFence: 'effect-authorized', vetOperationId: mark };
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE kit_context_admissions(jobId, state, rev, record); CREATE TABLE kit_reservations(key, jobId, buyer, route, operationId, requestHash, rev, state)');
  db.prepare("INSERT INTO kit_context_admissions VALUES (?, 'running', 3, ?)").run(jobId, JSON.stringify(admission));
  db.prepare("INSERT INTO kit_reservations VALUES (?, ?, ?, ?, ?, ?, 2, 'new')")
    .run(requestNonceKey(request), jobId, buyer, path, wireOperationId(request), view.requestHash);
  const directedVet = open();
  const restart = () => createContextRestart({ db, directedVet, checkUnsigned: () => unsigned });
  const retry = restart();
  const admitted = { delegationExpiresAt: NOW + 1000, restoreContext: attempt => ({ state: 'recover', attempt }) };
  const held = { code: 'PROFILE-JOB-HELD', status: 503, message: /order is on hold/ };
  await assert.rejects(retry(request, admitted, view), held);
  unsigned = true;
  await assert.rejects(retry(request, admitted, { ...view, attempt: 1 }), held);
  const fence = attemptFence => db.prepare('UPDATE kit_context_admissions SET record = ? WHERE jobId = ?')
    .run(JSON.stringify({ ...admission, attemptFence }), jobId);
  fence('null-ended');
  await assert.rejects(retry(request, admitted, view), held);
  // Stopped before the attempt was first allowed to sign: the saved rows prove the same absence.
  fence('open');
  assert.deepEqual(await restart()(request, admitted, view), { state: 'recover', attempt: 0 });
  fence('effect-authorized');
  assert.deepEqual(calls, []);
  assert.deepEqual(await retry(request, admitted, view), { state: 'recover', attempt: 0 });
  assert.equal(await retry(request, admitted, view), null);
  assert.deepEqual((await directedVet.finish(seller, jobId)).body, original.body);
  await assert.rejects(restart()(request, admitted, view), held);
  assert.deepEqual(calls, [original.operationId, jobId]);
  // Written, but its receipt is not final: held. Once the receipt is final the order goes on, with no second signature or write.
  finality = 'included';
  assert.equal((await directedVet.finish(seller, jobId)).receipt, null);
  await assert.rejects(restart()(request, admitted, view), held);
  finality = 'finalized';
  assert.equal((await directedVet.finish(seller, jobId)).receipt.state, finality);
  assert.deepEqual(await restart()(request, admitted, view), { state: 'recover', attempt: 0 });
  assert.deepEqual(calls, [original.operationId, jobId]);
});
