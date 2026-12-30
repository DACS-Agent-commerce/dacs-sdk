import { withCommitmentOnSignature } from './helpers/signature-commitment-host.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { DACS_SELLER_HTTP_PATHS as paths, completeWireEffect, inspectWireOperation, openWireRequestJournal, resumeAcceptedRequest } from '@kynesyslabs/dacs/wire';
import { PAST_LEASE_MS, resumeHostWorld, resumeJob } from './helpers/seller-resume-host-world.mjs';

const { agreementCreateProjection } = await import('./helpers/agreement-create-projection.mjs');
const { manualApprovalFor } = await import('./helpers/seller-wallet-session-world.mjs');
const { expiredAgreement } = await import('../src/devnet-demo/commitment-close.mjs');

test('an answered commitment keeps delivery room until the seller can account for its answer', t =>
  answeredCommitment(t, paths.commitments));

test('an answered commitment on signature keeps delivery room through repeated checks', t => {
  withCommitmentOnSignature(t);
  return answeredCommitment(t, paths.commitmentSignature);
});

async function answeredCommitment(t, path) {
  const every = globalThis.setInterval;
  let tick, artifacts, pending, ended = false;
  t.mock.method(globalThis, 'setInterval', (callback, ms, ...args) => {
    const timer = every(callback, ms, ...args);
    if (ms === 60_000) { tick = callback; clearInterval(timer); }
    return timer;
  });
  const jobId = resumeJob(609);
  const r = await resumeHostWorld(t, {
    deadlineSecAfterCommit: 1800,
    contextSessionState: () => ended ? 'settle-failed' : null,
    operator: async ({ request }) => {
      if (request.content.artifactKind === 'FinalityCommitmentRecord') {
        pending = request;
        throw new Error('TEST awaiting approval');
      }
      return true;
    },
    afterFinalize: ({ session }, members) => { artifacts = session.artifactJournal; return members; },
  });
  const { agreementHash, agreement } = await r.agree(jobId);
  const body = path === paths.commitmentSignature ? { jobId, agreement, signedProjection: agreementCreateProjection(agreement) } : { jobId };
  const { wire, http } = r.world.driver;
  const request = await wire.signRequest(path, body, { jobId, agreementHash });
  const answer = await http.post(path, request);
  assert.deepEqual([answer.status, answer.body.error], [503, 'operation_uncertain']);
  // Record the operator's later refusal for the exact unanswered request.
  const { exact } = manualApprovalFor({ t, directory: r.files.dataDirectory, now: r.clock.now, operator: async () => false });
  assert.ok(pending);
  assert.equal(await exact(pending), false);
  assert.ok(r.approvals().some(line => line.decision === 'rejected' && line.requestBytes === JSON.stringify(pending)));
  const journal = openWireRequestJournal(join(r.files.dataDirectory, 'wire-journal'), { leaseMs: PAST_LEASE_MS - 1, clock: r.clock.now });
  const db = new Database(join(r.files.dataDirectory, 'transport', 'transport.sqlite'), { readonly: true });
  t.after(() => db.close());
  const room = () => {
    const { state, record } = db.prepare('SELECT state, record FROM kit_allocations WHERE jobId = ?').get(jobId);
    return [state, JSON.parse(record).slots[paths.payments]];
  };
  assert.deepEqual(room(), ['live', 'open']);
  r.clock.advance(PAST_LEASE_MS);
  const accepted = resumeAcceptedRequest(journal, request.payload, r.clock.now());
  completeWireEffect(journal, accepted.reserve(), { status: 200, text: '{"status":"committed"}' });
  assert.equal(inspectWireOperation(journal, request.payload).state, 'completed');
  ended = true;
  r.clock.advance(3_600_000);
  await tick();
  assert.equal(expiredAgreement(artifacts, jobId), agreementHash);
  assert.deepEqual(room(), ['live', 'open']);
  await tick();
  assert.deepEqual(room(), ['live', 'open']);
  assert.deepEqual(r.broadcasts(jobId), []);
}
